# Failures: config-driven problem injection for demos

Demo Control's **Failures** panel triggers real problems that Dynatrace detects
and explains: slowdowns, 5xx spikes, exceptions with stack traces, failing
database calls, memory leaks, slow LLM calls, IoT telemetry anomalies, and
business-flow exceptions.

Every failure is **declared in the industry config**. The industry-neutral
defaults live in `helm/values.yaml`. An overlay (`values-<industry>.yaml`) adds
its own failures, which usually tell that industry's story, and can drop
defaults it doesn't want.

## How it works

```
ops-dashboard ─► api-gateway ─► demo-control-api (failure orchestrator)
                                   │ PUT /admin/faults {lease_seconds, faults[]}
                                   ▼
          every backend's fault agent (libs/fault-agent): HTTP / DB / memory / IoT / business faults
```

**Start, stop and auto-clear.** demo-control-api pushes the *complete* desired
fault set to each affected service when a failure starts, stops, reaches its
next timed step, or auto-clears. Every 15 seconds it re-pushes the set to
targets that have active faults, so a restarted pod gets its faults back.

**Lease.** The agents drop everything if they get no refresh for 60 seconds.
A crashed demo-control-api therefore can't leave a fault switched on.

**Concurrency.** Several failures can run at once. Starting one that overlaps
an active failure is rejected with 409. Overlap means the same service, fault
type and match. For business exceptions it means the same exception name, or
`"*"` on either side.

**Availability.** A failure whose target isn't deployed is shown as
unavailable with the reason. So is one that names a business exception the
industry doesn't have, or an IoT failure in an industry with IoT turned off.
None of these fail at runtime.

## Out-of-the-box failures

These are in `helm/values.yaml` and work with any overlay:

| id | What happens | Tunable |
|---|---|---|
| `backend-slowdown` | Added latency on a chosen service. Response time climbs and Davis opens a slowdown problem. | service, latency, % of requests |
| `backend-error-spike` | The service answers a share of requests with HTTP 503. | service, % |
| `backend-exceptions` | A real exception is thrown in a share of requests, with stack traces on the spans. | service, % |
| `database-errors` | DB calls fail with a **real Postgres error** (42P01). | DB-backed service, % |
| `database-outage` | Connection acquisition times out for 30% of requests, then for 100% after a minute. Also sends a configuration-change event. | DB-backed service, timeout |
| `business-exceptions` | A share of flows takes the business-exception step instead of the success step, for every exception in the industry. | % of flows |
| `memory-leak` | Retained memory ramps up to a cap, then is released when the failure stops. | service, cap MB, ramp time |
| `llm-latency` | The assistant's LLM calls slow down, inside the `meridian.chat` span. | added latency |
| `iot-sensor-anomaly` | One device type's readings shift out of their normal range. | device type, shift %, % of readings |

The base file also has a city-only composite, `payment-processor-degradation`.
Overlays null it out. The airport overlay adds `baggage-system-outage` and the
NHVR overlay adds `council-portal-outage`.

## Business exceptions

A business exception is a Dynatrace business-flow exception. In the flow, an
exception step such as *Bag Lost* replaces the success step *Bag Claimed*.

You declare one on a transition, **before** its success sibling:

```yaml
entities:
  luggage:
    states:
      claimed:  { label: "Claimed", terminal: true, isKpi: true }
      bag_lost: { label: "Bag Lost", terminal: true, isError: true }   # must be isError
    transitions:
      - from: sorted
        to: bag_lost
        exception: bag-lost          # unique name across the industry
        timer: { minSeconds: 120, maxSeconds: 600 }
      - from: sorted
        to: claimed
        timer: { minSeconds: 120, maxSeconds: 600 }   # same timer as its exception sibling
```

The engine schedules a state's next move from the **first** auto transition
declared from it, so the exception's timer paces the success path as well.
Give sibling transitions the same timer.

How an exception behaves:
- **With no failure active it never fires**, so the baseline is 0% and every
  flow succeeds.
- While a `business_exception` failure targets it at N%, N% of flow instances
  take the exception step.
- Selection is deterministic per flow instance, from a hash of the entity id
  and the failure id. A selected flow fails at every targeted step it reaches,
  and the rest stay fully successful.
- `exception:` can be combined with a `when:` condition. Both must pass.
- `when.faultGate` has been removed. The validator rejects it. Use
  `exception:` for error outcomes, and a plain `when: { probability: … }` for
  realistic non-error branching such as drop-offs.

## Authoring a failure

```yaml
failures:
  catalog:
    baggage-system-outage:                 # kebab-case id
      name: "Baggage System Outage"        # user-facing, industry wording
      description: "Baggage DB errors, then bags start going missing."
      category: database                   # application | database | business | infrastructure | iot
      params:                              # what the operator can tune at demo time
        - { name: rate, label: "Lost bags", type: number, min: 5, max: 100, step: 5, default: 20, unit: "%" }
        - { name: target, label: "Service", type: select, optionsFrom: services, default: ops-entity-service }
      clear: { mode: auto, minutes: 10, min: 1, max: 60 }   # auto-clear, or manual
      steps:                               # staged in time (seconds after start, ascending)
        - at: 0
          actions:
            - { type: db_error, target: "$target", rate: 0.5, match: { entity_type: luggage } }
        - at: 90
          actions:
            - type: business_exception     # routed to the service that owns the exception
              rate: "$rate"
              params: { exceptions: [bag-lost] }
      dtEvents:                            # optional Dynatrace events
        - phase: start                     # start | stop  (not `on:` -- YAML reads it as true)
          event_type: CUSTOM_DEPLOYMENT    # CUSTOM_DEPLOYMENT | CUSTOM_CONFIGURATION | CUSTOM_INFO | CUSTOM_ANNOTATION
          target: ops-entity-service
          title: "Baggage handling DB schema migration v4.2"
    memory-leak: null                      # drop an out-of-the-box failure
```

**Params.**
- An action field whose value is exactly `"$<name>"` is replaced by that
  param's value.
- A param with `unit: "%"` is substituted as a **fraction**, so 30 becomes 0.3.
  Use such params only for `rate`.
- A `select` param needs `options` or `optionsFrom`. `optionsFrom` takes one of:
  - `services`: deployed services that support the action's fault type
  - `iotDeviceTypes`
  - `exceptions`

**Actions.**

| Field | Meaning |
|---|---|
| `type` | The fault type (table below). |
| `target` | A service name, or `"$param"`. Not needed for `business_exception` or `iot_anomaly`, which are routed automatically. |
| `rate` | 0 to 1, rolled once per request or unit of work. |
| `match.route` | Glob: `*` matches one segment, `**` matches any depth. HTTP requests only. |
| `match.method` | HTTP method. HTTP requests only. |
| `match.entity_type` | entity-engine services only. Matches `/entities/<type>/...` requests **and** that type's background work (generator creates and scheduled transitions), so a DB fault also slows or stalls that flow itself. |
| `params` | Depend on the type. |

| type | params (defaults) | Supported by |
|---|---|---|
| `latency` | `delay_ms` (1000), `jitter_ms` (0) | every service |
| `http_error` | `status` (503), `message` | every service |
| `exception` | `message` | every service |
| `db_error` | — | DB-backed services |
| `db_unavailable` | `timeout_ms` (3000) | DB-backed services |
| `memory_leak` | `cap_mb` (512), `ramp_seconds` (180) | every service |
| `llm_latency` | `delay_ms` (10000) | ai-service |
| `iot_anomaly` | `device_type`, `metric` (optional), `magnitude: {type: percent\|absolute\|setValue, value}` | iot-simulator |
| `business_exception` | `exceptions`: list of names or `"*"` | customer-/ops-entity-service |

Exactly which service supports which type is listed in
`helm/files/fault-capabilities.json`. The validator checks every target
against it.

**Validate** before deploying:

```bash
cd scripts && node validate-industry-config.mjs ../helm/values-<industry>.yaml
```

The validator checks:
- targets and capabilities
- `$param` references and `%` usage
- exception names
- step order
- duplicate actions within a step
- exception transitions point at isError states and come first
- `dtEvents` shape

## API (demo-control-api, via the gateway at `/api/v1/demo-control/...`)

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/failures` | Catalog with resolved params and availability. |
| `GET /api/v1/failures/active` | Active failures with step progress, `expires_at` and per-target status (`applied` / `rejected` / `unreachable` / `pending`). |
| `POST /api/v1/failures/:id/start` | Body `{ "params": {...}, "clear_mode": "auto", "clear_minutes": 10 }`. Returns 201. Errors: 404 unknown id, 409 conflict, 422 invalid or unavailable, 502 unreachable. |
| `DELETE /api/v1/failures/active/:id` | Stop one failure. |
| `POST /api/v1/failures/reset-all` | Stop everything and clear every service's agent. |
| `GET /api/v1/failures/targets` | Debug: each agent's own `GET /admin/faults`. |

For the agent contract and its implementations, see `libs/fault-agent/README.md`.
