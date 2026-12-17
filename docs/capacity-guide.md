# Capacity Guide — loaded industries (FR-8.6)

**Status: PROVISIONAL.** The caps and the sizing table below are starting points
for the Phase 4 soak (see the soak runbook in `docs/demo-scripts/`); cells marked
`TBD-soak` get filled with observed values, and the caps get confirmed or revised
afterwards (Q8). Environment assumed for the skeleton: one Meridian instance per
namespace on a shared tenant (kyw96254), CNPG + Strimzi cluster-singletons,
GKE Autopilot or a local kind/Rancher cluster — check `kubectl config
current-context` before a soak, the cluster moves between environments.

## What scales with the number of loaded industries — and what doesn't

The multi-industry runtime loads industries as **config rows, not workloads**
(G1). That is the central capacity fact:

| Dimension | Scales with loaded industries N? | Notes |
|---|---|---|
| Kubernetes pods / Deployments | **No** — fixed set (~19 Deployment templates; `entity-engine` renders as separate customer/ops deployments) | Industry count never adds pods; only `replicaCount` values change load |
| Kafka topics | **No** (platform topics are fixed plumbing) | An industry config that declares `triggers.kafka[]` topics provisions them via the KafkaTopic CRDs — count those only if an overlay declares them |
| Postgres tables / connections | **No** for schema; **mildly yes** for rows | `demo_config.industries` holds ≤ `maxIndustries` rows (config JSONB ≤ 2 MiB each); entity rows scale with *active entities*, which is capped instance-wide (below) |
| Feed payload per poll | **Yes, linearly but tiny** | `GET /internal/industries?since_version=` returns all N rows; each consumer polls every ~10 s. N ≤ 5 keeps this negligible |
| Generator throughput (entities/s) | **Bounded, not linear** | `demoConfig.maxActiveEntities` is an **instance-wide** cap: 5 industries *share* one budget of live entities. Adding industries splits the same budget rather than multiplying load — `TransitionScheduler` pauses generation when the instance active total reaches the cap |
| Dynatrace ingest (bizevents, RUM, traces) | **Bounded by the same cap** | bizevent rate ∝ transition rate across all industries; RUM sessions ∝ portal views, per-industry frontend |
| Upload-time provisioning | **Per upload only** | Each upload/removal fires one Job (`prov-<id>`/`deprov-<id>`); transient, not steady-state |

## Provisional caps (Q8) and their knobs

| Cap | Helm value | Env var | Enforced at | Provisional value |
|---|---|---|---|---|
| Loaded industry configs | `demoConfig.maxIndustries` | `MAX_INDUSTRIES` (demo-control-api) | `IndustryStore.upload` → **409** past the cap | **5** |
| Instance-wide live entities | `demoConfig.maxActiveEntities` | `DEMO_CONFIG_MAX_ACTIVE_ENTITIES` (demo-control-api + all entity-engine deployments) | upload response **warning** when declared budgets total above it; `TransitionScheduler` pauses generation at it | **1000** |
| Journey/passenger generators | `journeyService.generator.maxActive` / `passengerMaxActive` | `JOURNEY_GENERATOR_MAX_ACTIVE` / `PASSENGER_GENERATOR_MAX_ACTIVE` | journey-service generator targets | 24 / 60 |
| IoT fleet sizes | per-industry `iot.deviceTypes[].count` (uploaded config) + `iot-simulator` resources | — | iot-simulator spawn loops | per overlay |

**How to change a cap:** edit `helm/values-custom.yaml` (or pass `--set`) and run
`./scripts/deploy.sh upgrade`. These are Helm-values-only changes — no image
rebuild, no CI dependency. Remember caps are per *instance*: each concurrent
install on the shared cluster carries its own.

Two honest caveats:

1. `maxActiveEntities` bounds *live* entities, not event *rate*. A 20 s tick over
   1000 live entities is a very different Kafka/ingest load than a 2 h tick — the
   soak should record transition intervals per overlay, not just counts.
2. The upload warning compares *declared* `maxActive` budgets across loaded
   configs against the cap; declared budgets are advisory (generation still pauses
   at the cap), so N industries each declaring 1000 will contend, not crash.

## Sizing table skeleton (fill with soak observations)

Steady-state, demo traffic on (traffic-bot + generators), N loaded industries:

| N | Postgres (CNPG) CPU/mem | Postgres storage | Kafka broker CPU/mem + storage | App pods total requests (CPU/mem) | Node count | Dynatrace ingest (events/min) | p95 gateway latency | Pod restarts / 24 h |
|---|---|---|---|---|---|---|---|---|
| 1 | TBD-soak (defaults: 250m/384Mi req, 1/1Gi lim) | 10Gi (default) | TBD-soak (defaults: 250m/512Mi req, 1/2Gi lim, 8Gi) | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak |
| 3 | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak |
| 5 | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak | TBD-soak |

How each cell is measured is in the soak runbook (DQL queries for per-industry
entity counts and error rates; `kubectl top` for pods; Dynatrace ingest metrics
for bizevent rate). `max_connections: 300` on the CNPG Cluster CR was already
raised ahead of service growth (observed ~96/100 of the old default with 8 Java
services) — watch it during a 5-industry soak since each Java service holds a
HikariCP pool (~10 connections) and old pod generations linger during rollouts.

## When to raise a cap

- **409 on upload** ("industry cap reached") → raise `demoConfig.maxIndustries`,
  or remove an industry first. The cap exists to keep the feed payload, contention
  and ingest bounded — raising it past 5 without soak data is not advised.
- **Generation pauses** in entity-engine logs at the instance active total →
  raise `demoConfig.maxActiveEntities` only after confirming CPU/memory headroom
  (the cap is what keeps the 5-industry load bounded; raising it raises Kafka,
  Postgres and Dynatrace ingest together).
- **Pending pods / evictions** during a soak → node count or per-service
  `resources` in `helm/values.yaml`, not the industry caps.

Teardown notes: removing an industry purges its Dynatrace objects and fault gates
but leaves ingested telemetry in place (NG8) — a soak's Grail consumption is
cumulative across industry churn; factor that into tenant storage questions, not
into the pod/DB sizing above.