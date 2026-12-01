# fault-agent

The uniform fault agent that every Meridian backend embeds. demo-control-api's
failure orchestrator drives it. There is one canonical implementation per
language here, and `scripts/sync-fault-agent.sh` vendors a copy into each
service. Docker build contexts are per service, so the services can't import
from this directory directly.

**Edit the code here, then run the sync script.** Every copy carries a
`GENERATED` header, and CI (`fault-agent-sync`) fails if any copy drifts.

```bash
scripts/sync-fault-agent.sh            # write all copies
scripts/sync-fault-agent.sh --check    # what CI runs
scripts/sync-fault-agent.sh --lang=go  # one language
```

| Language | Source | Copied to |
|---|---|---|
| Java (Spring MVC) | `java/src/{main,test}/java/com/meridian/faultagent/` | entity-engine, identity, journey, workflow, transaction, routing (`src/{main,test}/java/com/meridian/faultagent/`). Enabled with `@Import(FaultAgentConfiguration.class)`. |
| Python (ASGI) | `python/fault_agent/`, `python/tests/` | ai-service, analytics-service (`<pkg>/fault_agent/`, `tests/`). Call `agent.install(app, ...)` in `api.py`. |
| Node (Express/Fastify) | `node/faultAgent.js`, `node/faultAgent.test.js` | api-gateway, notification, news-ticker, weather (`src/`, `test/`). Use `createFaultAgent(...)`. |
| Go (net/http) | `go/faultagent/` | iot-simulator, movement-service (`internal/faultagent/`). Use `faultagent.New(...).Middleware(mux)`. |

## Contract (identical in every language)

`/admin/faults` is served on the service's existing port. It is
cluster-internal and not routed by api-gateway.

- **`PUT`** `{ "lease_seconds": 60, "faults": [ { "id", "failure_id", "type", "rate", "match", "params" } ] }`
  replaces the **whole** desired set. It responds with `{ applied: [ids], rejected: [{id, reason}] }`.
  A type the agent doesn't support is rejected without failing the call.
- **`GET`** returns `{ service, capabilities, lease_expires_at, faults, memory_leak_retained_mb }`.
- **`DELETE`** clears everything immediately.
- **Lease.** If the agent gets no refresh before the lease runs out, it drops
  everything, so a dead orchestrator can never leave a fault switched on.
  demo-control-api re-pushes the desired set every 15 seconds.

### Matching

| Field | Behaviour |
|---|---|
| `match.route` | Glob on the request path. `*` matches one segment and `**` matches any depth, including none. Anchored, and the query string is ignored. |
| `match.method` | Optional. |
| `match.entity_type` | Matches `/entities/<type>/…` request paths. In entity-engine it also matches background work for that entity type (`FaultContext.runAs`). |
| `rate` | Rolled **once per unit of work**: one HTTP request, or one background unit. A DB fault at 0.4 therefore fails about 40% of requests, not every query in a request that makes several. |

A spec with a `route` or `method` never applies to background work.
`/admin`, `/health` and `/actuator` are never faulted.

### Fault types

| Type | Params (defaults) | Effect |
|---|---|---|
| `latency` | `delay_ms` (1000), `jitter_ms` (0) | Sleeps inside the request span. Python and Node never block the event loop. |
| `http_error` | `status` (503), `message` | Short-circuits with `{error, status, fault_injected: true}`. |
| `exception` | `message` | Raises a real exception from the handler path. Java throws `FaultInjectedException` from a `HandlerInterceptor`, Python raises, Node calls `next(err)` or throws, and Go returns a 500. |
| `db_error` | — | Runs `SELECT 1 FROM meridian_fault_injected_relation` on the real connection, so Postgres itself raises 42P01 and the real statement is skipped. |
| `db_unavailable` | `timeout_ms` (3000) | Connection acquisition waits for the timeout, then fails the way an exhausted pool does. |
| `memory_leak` | `cap_mb` (512), `ramp_seconds` (180) | Retained memory grows linearly to the cap and is released when the spec goes away. |
| `llm_latency` | `delay_ms` (10000) | ai-service only, inside the `meridian.chat` span. |
| `iot_anomaly` | `device_type`, `metric`, `magnitude: {type: percent\|absolute\|setValue, value}` | iot-simulator only. `rate` is per device per tick. |
| `business_exception` | `exceptions` (list or `"*"`), `salt` | entity-engine only, plugged in as a `FaultSpecHandler`. The selected share of flows take their exception step. |

DB types are advertised only where a database is actually attached:
- Java: a DataSource bean exists and was wrapped.
- Python: `install(..., database=True)`.
- Node: `database: true` plus `wrapPgPool`.
