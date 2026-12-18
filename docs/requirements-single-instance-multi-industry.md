# Requirements: Single-Instance Multi-Industry Demos (v3.0.0)

**Project:** meridian-city, branch `main` · **Author:** elandsness · **Date:** 2026-12-09 · **Status:** approved 2026-12-10, implementation starts with Phase 0

One Meridian instance hosts every industry an SE has loaded. The install's admin adds and removes industries in the **Industries** tab (the Demo Config Manager) of a new admin-only **Admin** area in the ops dashboard, with no Helm operations. The industry an install is deployed with is its **default**, shown whenever a URL names no industry or a removed one. Dynatrace separation is done entirely with **Segments**, and each industry's UI is opened with `?industry=<id>`.

- **Upload:** the SE generates a config exactly as today (authoring kit → `values-<industry>.yaml`), then uploads it in the Demo Config Manager. Upload validates the file, stores it, provisions its Dynatrace business config (Business Flows, Segment), and starts its generators.
- **Remove:** removing a config stops its generators, deletes its data, and deletes only that industry's Dynatrace objects.
- **Browse:** every loaded config has *Open portal* and *Open command center* links that carry `?industry=<id>`; the SE picks the matching Segment in Dynatrace.

## 1. Background

Today industry is a deploy-time property: one Helm release (`meridian-<hash>`) serves one industry. The `industry:` block of `values-<industry>.yaml` is rendered into ConfigMaps that services read once at startup. The Dynatrace business config is created by Helm hook Jobs (`provision-dynatrace-business-config.py`, `provision-branding-job.yaml`).

So every new industry, or any change to one, needs a Helm install or upgrade. Showing three industries means running three full stacks. That triples the infrastructure, cost and admin work, even though the workloads are identical and only the config differs.

## 2. Goals

- **G1. Upload, don't deploy.** Adding, replacing or removing an industry config is done in the ops dashboard and never needs a Helm operation, pod restart or image rebuild.
- **G2. Same Dynatrace result as a deploy.** Uploading a config creates the same Dynatrace business config a deploy creates today (bizevent extraction, Business Flows derived from state machines), plus a Segment for the industry. Removing a config deletes only those objects.
- **G3. One instance, all industries at once.** One running instance generates coherent data for every loaded industry at the same time.
- **G4. Segments split the data.** An SE picks an industry's Segment in Dynatrace, and traces, logs, business events, Business Flows and RUM filter to that industry.
- **G5. Browse by URL.** `?industry=<id>` selects which industry the portal and ops dashboard render, per browser tab. The Demo Config Manager provides those links.

## 3. Non-goals and accepted trade-offs

Segments filter data by field value. Anything Dynatrace models per process, workload or service entity is shared by all industries and is not split. All of the following are accepted.

- **NG1. Kubernetes, hosts and vulnerabilities** show the shared platform: one namespace, one set of workloads.
- **NG2. Service names and the service map.** `dynatrace.serviceNames` naming rules key on `k8s.deployment.name`, so one deployment has one name for every industry. Services keep neutral names (their deployment names, e.g. `customer-entity-service`) for every industry (Q5). No service naming rules are created, at install or upload; a `dynatrace.serviceNames` block in a config is accepted but ignored, with an upload warning.
- **NG3. Davis problems** are raised per service, not per industry. A fault injected while demoing industry A opens a problem on a shared service. The failing requests still filter to industry A by Segment.
- **NG4. Per-industry fault scoping.** Demo Control faults hit the shared platform in v1. This is accepted for v1 (Q3); scoping faults to one industry is a possible follow-up.
- **NG5. Per-industry RUM for the ops dashboard.** Only `public-portal` gets a RUM frontend per industry (FR-2.9). The ops dashboard is used by SEs, not demo customers, and keeps its single instance-level RUM app as today. Its sessions are deliberately not attributed to an industry: it sets no `industry` property.
- **NG6. Config revision history.** Re-uploading an `industry.id` replaces that config. Rollback means re-uploading the earlier file, which the SE already keeps.
- **NG7. Retiring the Helm path.** `deploy.sh install` with a `values-<industry>.yaml` keeps working and becomes the instance's first loaded config. Existing installs are unaffected.
- **NG8. Purging Grail data.** Removing a config does not delete telemetry already ingested; Grail retention handles it.

## 4. Solution overview

The upload is the deploy. One file upload stores the config, provisions its Dynatrace objects, and every service picks it up on its next poll. From then on, one header carries the industry through every request.

```mermaid
flowchart LR
    subgraph Config path
        A["Authoring kit<br/>SE generates values-&lt;industry&gt;.yaml"] -->|upload| B["Admin › Industries<br/>Demo Config Manager, admin only<br/>upload · open links · remove"]
        B --> C["demo-control-api<br/>validate · store · assets<br/>provision Job · purge"]
        C -->|store| D["Postgres<br/>demo_config.industries<br/>config_version"]
        C -->|start Job| E["Provisioner Job<br/>same script as Helm deploy<br/>per industry: flows, Segment"]
    end
    subgraph Request path
        F["Browser tab<br/>portal ?industry=&lt;id&gt;<br/>header on every API call"] -->|API calls| G["api-gateway<br/>forwards X-Meridian-Industry<br/>missing: default · unknown: 400"]
        G --> H["Services + generators<br/>reload on version change<br/>one loop set per industry<br/>pass header on HTTP + Kafka"]
    end
    B -->|Open portal link| F
    D -->|poll configs| H
    H -->|telemetry with meridian.industry| I["Dynatrace tenant<br/>spans, logs, bizevents, RUM<br/>SE selects the Segment"]
    E -->|flows + Segment| I
```

The SE generates a config as today, then uploads it in the Demo Config Manager. `demo-control-api` validates and stores it, and starts the provisioner Job that creates the industry's Business Flows and Segment. Services and generators reload within seconds. Browser tabs opened from the Config Manager's links send `X-Meridian-Industry`, and every span, log, business event and RUM event carries `meridian.industry`, which the Segment filters on.

## 5. FR-1 Demo Config Manager (Admin › Industries)

The ops dashboard gets a new **Admin** area, visible and usable only by the install's admin (FR-9). Its **Industries** tab is the Demo Config Manager, the only place industries are added, replaced or removed.

**Upload**

- **FR-1.1** The SE uploads the `values-<industry>.yaml` file the authoring kit produces today, unchanged, by file picker or drag-and-drop.
- **FR-1.2** The server reads the `industry:` block and the optional per-industry `trafficBot:` block (as in `values-shipping.yaml`). Any other top-level key (`global`, `postgresql`, `kafka`, ...) is rejected with a message that infrastructure settings belong in Helm.
- **FR-1.3** Validation runs on the server, using the same rules as `scripts/validate-industry-config.mjs` and `docs/industry-config.schema.json`. Errors appear inline with the field path. Nothing is stored or provisioned if validation fails.
- **FR-1.4** Extra checks for shared hosting: `industry.id` is a URL-safe slug and is not the reserved id `global` (FR-2.10), and the number of loaded configs stays under a Helm-set cap (`demoConfig.maxIndustries`, default 5). Unreachable asset URLs produce a warning, not an error.
- **FR-1.5** Uploading an `industry.id` that is already loaded asks for confirmation, then replaces it. Dynatrace objects are updated in place, using the provisioner's existing upsert and stale-flow cleanup. Generators pick up the new config. Live entities whose state no longer exists are ended.
- **FR-1.6** Upload returns at once. Each config then shows a status: `validating` → `provisioning` → `active`, or `provisioning_failed` with the Dynatrace error and a **Retry** button.

**List and browse**

- **FR-1.7** A table lists every loaded config with: display name (`industry.company`), `industry.id`, entity type and flow counts, generator state with live entity count, Dynatrace status, Segment name, and who uploaded it and when.
- **FR-1.8 The list is the picker.** Each industry's display name is a link that opens the portal with `?industry=<id>`. Each row also has an **Open command center** link and a copy button for the Segment name. There is no separate picker screen.
- **FR-1.9 Default.** Exactly one config is the **default**, enforced in the database (a unique index on the default flag). At install it is the industry `deploy.sh` was run with (FR-2.8). The default is what a URL with no `?industry=`, or with a removed or unknown id, shows (FR-7.2). The admin can make any loaded config the default, which takes the flag off the previous one in the same transaction.
- **FR-1.10** Each row has a **Download** action that returns the stored YAML.

**Remove**

- **FR-1.11** **Remove** asks for confirmation, then: stops the industry's generators; deletes its Dynatrace objects (FR-2); deletes its rows from every industry-scoped table; and drops it from the list and the industry switcher; tabs still showing it fall back to the default (FR-7.2). Customer accounts are kept (FR-5.11).
- **FR-1.12** The default config cannot be removed; the **Remove** action is disabled on its row, and the API refuses it with 409. To remove it, the admin first makes another config the default. Since the default always exists, an instance never has zero configs.

**API** (proxied through `/api/v1/demo-control/`, snake_case per `docs/API_CONVENTIONS.md`)

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/v1/demo-control/industries` | Upload or replace a config (YAML body) |
| GET | `/api/v1/demo-control/industries` | List configs with status |
| GET | `/api/v1/demo-control/industries/{id}` | Full record and the provisioning log |
| GET | `/api/v1/demo-control/industries/{id}/source` | Download the YAML |
| POST | `/api/v1/demo-control/industries/{id}/default` | Make default |
| POST | `/api/v1/demo-control/industries/{id}/reprovision` | Retry Dynatrace provisioning |
| DELETE | `/api/v1/demo-control/industries/{id}` | Remove the config and its Dynatrace objects |
| GET | `/api/v1/industries` | Public: loaded industries (id, display name) and which is default, for the switcher |
| GET | `/api/v1/industries/{id}/config` | Public: the browser-safe config for the SPAs (same projection as today's `config.json`) |

## 6. FR-2 Dynatrace provisioning on upload and removal

Upload and removal run the same provisioner that deploys use today, `helm/files/provision-dynatrace-business-config.py`, split into an instance scope and an industry scope.

| Object | Scope | Created | Deleted | Key |
| --- | --- | --- | --- | --- |
| OpenPipeline logs pipeline + routing entry | Instance | Helm install (hook, as today) | `helm uninstall` | `meridian-<hash>` |
| Account Creation flow (`global`) | Instance | Helm install | `helm uninstall` | `(hash, global)` |
| Global Segment | Instance | Helm install | `helm uninstall` | `(hash, global)` |
| Business Flows (one per entity type with a state machine) | Industry | Config upload | Config removal | `(hash, industry_id, entity_type)` |
| Segment | Industry | Config upload | Config removal | `(hash, industry_id)` |
| RUM frontend for `public-portal` | Industry | Config upload | Config removal | `(hash, industry_id)` |

- **FR-2.1 Provider per industry.** The instance pipeline sets `event.provider` from each event's industry field, as `meridian-<hash>.<industry_id>`, instead of the one constant it uses today. This keeps today's provider shape, and the pipeline does not change when industries are added.
- **FR-2.2 Flows per industry.** On upload, flows are derived from the uploaded `industry.entities` state machines with the existing logic (`derive_flow_specs_from_entity_config`). Steps keep the name `<entity_type>.<state>`, and each flow filters on that industry's provider, so repeated entity type names across industries never mix. Titles follow FR-2.10: `meridian(<hash>)-<industry_id>-<flow label>`.
- **FR-2.3 Segment per industry.** On upload, a Segment named `meridian(<hash>)-<industry_id>` is created (FR-2.10). It matches the industry field on spans, logs and business events, plus the industry's RUM frontend (FR-2.9), **and** this instance's namespace, so the same industry loaded by another SE on the shared tenant is excluded (FR-3). The Segment is created **shared**, so every SE on the tenant can select it, not only the provisioner token's owner. The provisioner's platform token needs `storage:filter-segments:read`, `storage:filter-segments:write` and `storage:filter-segments:share` ([API reference](https://docs.dynatrace.com/docs/dynatrace-api/platform-api/platform-storage-filter-segments-v1)).
- **FR-2.4 How it runs.** `demo-control-api` starts a Kubernetes Job from the existing provisioner image, with `DT_ACTION=provision|delete`, `DT_SCOPE=industry`, and the industry's config passed in. The platform token stays in the existing `meridian.dynatraceTokensSecret` and is mounted only into the Job, never into `demo-control-api`. `demo-control-api` needs a namespaced Role to create and read Jobs.
- **FR-2.5 Status.** The Job's outcome and log tail are saved on the industry record and shown in the Demo Config Manager (FR-1.6). A failed provision leaves the config loaded and generating, marked `provisioning_failed`, and can be retried.
- **FR-2.6 Idempotent.** Re-running provision for an industry updates its objects in place and deletes any of its flows that no longer exist in the config. Delete removes only objects carrying that `(hash, industry_id)` key.
- **FR-2.7 Uninstall.** The pre-delete hook deletes every industry-scoped object for this instance's hash (matched by key prefix, so it does not need the database), then the instance objects. Other instances' objects and the shared logs-routing object are left alone, as today.
- **FR-2.8 Install bootstrap.** `deploy.sh install` still accepts an industry overlay (`values-<industry>.yaml`), or uses the chart's built-in industry if none is given. It loads that `industry:` block as the first config, marks it default, and provisions it through the same industry-scope path. On `helm upgrade` the deployed overlay is re-loaded (replaced in place, as FR-1.5) but the default flag is not moved: if the admin has made another config the default, it stays.
- **FR-2.9 RUM frontend per industry.** On upload, the provisioner creates or updates one RUM frontend for the industry through the Dynatrace platform RUM API (expected `POST /platform/rum/v1/frontends`; Phase 0 confirms the endpoint and its token scopes, Q1). It is named `meridian(<hash>)-<industry_id>` (FR-2.10). Its frontend id and agentless tag settings are saved on the industry record and returned in the browser config, so `public-portal` loads the right tag (FR-7.6). Removal deletes the frontend, and uninstall deletes every frontend with this instance's key prefix (FR-2.7). The industry cap (`maxIndustries`, 5) bounds the number of frontends per instance.
- **FR-2.10 Naming.** Every Dynatrace object follows one pattern, built from `industry.id` (short and stable) rather than the company name, so an instance's objects sort together, group by industry, and can be found and deleted by prefix.

    | Object | Name | Example |
    | --- | --- | --- |
    | Business Flow | `meridian(<hash>)-<industry_id>-<flow label>` | `meridian(a1b2)-airport-Passenger Journey` |
    | Segment | `meridian(<hash>)-<industry_id>` | `meridian(a1b2)-airport` |
    | RUM frontend | `meridian(<hash>)-<industry_id>` | `meridian(a1b2)-airport` |
    | Account Creation flow | `meridian(<hash>)-global-Account Creation` | `meridian(a1b2)-global-Account Creation` |
    | Global Segment | `meridian(<hash>)-global` | `meridian(a1b2)-global` |

    `global` is a reserved industry id for the shared customer pool (FR-5.12). Uploads using it are rejected (FR-1.4).
- **FR-2.11 Account Creation flow.** At Helm install the provisioner creates one instance-scope flow, `meridian(<hash>)-global-Account Creation`, filtered on provider `meridian-<hash>.global` and correlated on `identity.id`. Accounts are not an entity type, so the flow has a fixed definition in the provisioner rather than being derived from config. Its steps are the events `identity-service` already emits: `account.registration_started` → `account.details_submitted` → `account.verification_sent` → `account.verified` → `account.activated`. Upload and removal never touch it; uninstall deletes it.
- **FR-2.12 Global Segment.** At Helm install the provisioner also creates a shared Segment `meridian(<hash>)-global` that matches `meridian.industry = global` in this instance's namespace, so an SE can filter to account activity the same way as to an industry.

## 7. FR-3 Industry tagging and Segments

Every request carries its industry from end to end, and every record it produces carries a `meridian.industry` field that Segments filter on. Industry is a per-request attribute, **not** a resource attribute: resource attributes belong to the whole process, and one process now serves every industry.

**Propagation**

- **FR-3.1** SPAs send `X-Meridian-Industry: <id>` on every API call (FR-7.3). Generators send it on every call they start.
- **FR-3.2** `api-gateway` forwards the header. A missing header becomes the default industry. An unknown value gets a 400 with a clear message. The public industry routes (`GET /api/v1/industries`, `/api/v1/industries/{id}/config`) and `/industry-assets/` skip this check, since they are what a tab uses to find a valid industry. `GET /api/v1/industries/{id}/config` returns 404 for an unknown or removed id, which tells the SPA to fall back to the default (FR-7.2).
- **FR-3.3** Every service forwards the header on outbound HTTP calls, and sets it as a Kafka message header on every produce. Consumers restore it into the request context before doing any work.
- **FR-3.4** The instance stays identifiable by `k8s.namespace.name` and the existing `service.namespace` resource attribute (the `meridian.commonEnv` helper's `OTEL_RESOURCE_ATTRIBUTES` emits `deployment.environment`, `k8s.cluster.name`, and `service.namespace` = `meridian-<hash>`), as today. No new instance-scope attribute is added; `meridian.industry` is strictly a request attribute.

**Tagging per signal**

| Signal | Source | How industry is attached |
| --- | --- | --- |
| Spans, Java and Node services | OneAgent | A request attribute `meridian.industry` captured from the `X-Meridian-Industry` header, defined once per instance |
| Spans, Python and Go services | OTel SDK | Middleware reads the header and sets the span attribute `meridian.industry` |
| Logs | Log Module, JSON stdout | Every log line includes `meridian.industry` from the request context (MDC or the language equivalent) |
| Business events | OpenPipeline extraction | `BusinessEvents` lines include `meridian.industry`; the provider is derived from it (FR-2.1) |
| RUM | Agentless RUM JS | `public-portal` loads the industry's own RUM frontend tag (FR-2.9), so every session belongs to that industry's frontend |
| GenAI spans | OpenLLMetry in `ai-service` | Span attribute `meridian.industry` |
| IoT and generator metrics | OTel SDK | Dimension `meridian.industry` |

**Segment coverage.** The SE selects the industry's Segment, and most screens filter to it.

| Screen | Filters by Segment |
| --- | --- |
| Distributed Tracing, Logs | Yes |
| Business Flows, business-event notebooks and dashboards | Yes (flows are per industry anyway) |
| Experience Vitals / RUM sessions | Split by RUM frontend (FR-2.9), which is the mechanism. The Segment also filters RUM only if the Filter Segments API covers RUM data; Phase 0 checks this |
| AI Observability | Yes |
| Services app RED charts | To be confirmed in the Phase 0 spike: only if they are built from span fields |
| Kubernetes, Smartscape, Problems, Vulnerabilities | No, shared (NG1–NG3) |

## 8. FR-4 Runtime config store and hot-load

Configs live in Postgres, owned by `demo-control-api`. Every consumer polls a single version number and reloads when it changes, so nothing restarts.

- **FR-4.1 Store.** A `demo_config.industries` table holds one row per `industry_id`: source YAML, parsed config, browser-safe projection, `is_default`, RUM frontend id and tag settings, status, provisioning log, uploader and time. A single-row `demo_config.state` holds `config_version`, which is incremented in the same transaction as every upload, replace, remove or default change.
- **FR-4.2 Assets.** At upload, `demo-control-api` downloads remote theme images (hero, logo, favicon, status-map backgrounds), generates the fallback logo the branding Job makes today, and serves them at `/industry-assets/<industry_id>/...`. The browser projection rewrites URLs exactly as `industry-configmap.yaml` does today. This replaces the `public-portal` init container and the branding hook for uploaded configs.
- **FR-4.3 Distribution.** Services read configs from an internal endpoint on `demo-control-api` (`GET /internal/industries?since_version=`), not from its tables. They poll every 10 s and fetch only when the version has changed. The internal endpoint is not exposed through the gateway and is restricted to in-cluster callers by a Kubernetes NetworkPolicy.
- **FR-4.4 Snapshots.** Each consumer holds an immutable map of `industry_id` → config and swaps it atomically. Each request, and each generator tick, uses one snapshot from start to finish.
- **FR-4.5 Latency.** A completed upload produces its first generated telemetry within 60 s. A removal stops new generation within 30 s.
- **FR-4.6 Startup.** Services load every config at boot and retry until `demo-control-api` answers. After that they keep the last good snapshot if a poll fails.
- **FR-4.7 Consumers to convert** (each reads its config once at startup today): `entity-engine` ×2 (`EntityConfigLoader`), `api-gateway` (domain routing in `proxy.js`), `journey-service`, `traffic-bot`, `iot-simulator`, `movement-service`, `workflow-service` (`ConfigService`), `routing-service` (`RoutingEngine`), `notification-service`, `analytics-service`, `ai-service`, the `demo-control-api` failure catalog, and both SPAs (FR-7).

## 9. FR-5 Data model

Every business table gets an `industry_id` column, and every query is scoped by it.

- **FR-5.1 Columns.** Flyway migrations add `industry_id VARCHAR(64) NOT NULL` to the business tables in the `entities`, `workflow`, `journey` and `transaction` schemas, including `entities.entity_event`. The `identity` schema stays global (see Global customer pool below). Existing rows are backfilled with the install-time `industry.id`.
- **FR-5.2 Indexes.** Existing indexes are rebuilt with `industry_id` first, for example `(industry_id, entity_type, state, next_transition_at)`.
- **FR-5.3 Scoping.** Every read and write is scoped by the industry in the request context. Unscoped queries are allowed only in the purge path (FR-5.6).
- **FR-5.4 Routing.** The gateway and `entity-engine` resolve the owning service by `(industry_id, entity_type)` → `domain`. Two industries can use the same entity type name with different owners.
- **FR-5.5 IDs.** New entity IDs are globally unique, so two industries cannot collide on the primary key.
- **FR-5.6 Seed and purge.** After provisioning, the existing seed logic runs for that industry only and is idempotent. On removal, `demo-control-api` calls an internal purge endpoint on each data-owning service (`DELETE ... WHERE industry_id = ?`). Purge is idempotent and retried until every service confirms — where "every service" means every industry-scoped schema service **this instance actually runs**: the chart declares them (`INDUSTRY_DATA_SERVICES`, rendered from the `<service>.enabled` flags, e.g. `meridian.industryDataServices`), targets that are not deployed are never enqueued, and a stale queue row for a target that is no longer deployed is dropped on the next sweep rather than retried forever.

**Global customer pool**

All industries share one pool of customer accounts, held in the `identity` schema. An account belongs to the platform, not to an industry: any customer can log in to any loaded industry, and every industry's generators can use any customer. Only the business data a customer produces (requests, orders, journeys, entities) is scoped per industry.

This is deliberate. The demo loop is: show a use case, get the prospect's feedback, adjust the config, upload it, and show the difference. With one pool, the same customer logs in before and after the change and in every industry, so the SE never has to manage industry-specific dummy users, re-seed accounts after an upload, or remember which login belongs to which skin. Removing or replacing an industry never touches the people in the demo, only that industry's data.

- **FR-5.7 No industry on accounts.** `identity.identities`, `identity.accounts` and `identity.identity_events` get no `industry_id` column. Nothing records which industry an account was created in, and nothing needs to.
- **FR-5.8 Login anywhere.** A customer who logs in under `?industry=a` gets the same JWT and identity id as under `?industry=b`. What they see is decided only by the request's `X-Meridian-Industry` header (FR-7.8).
- **FR-5.9 Generators share the pool.** Every industry's generators pick owners from the same pool, so one customer can own entities in several industries at once. Each entity carries its own `industry_id`; the customer does not.
- **FR-5.10 Customer refs cross industries.** A customer reference is the one link allowed to resolve outside an industry (the exception to FR-6.5). Every other link stays inside its industry.
- **FR-5.11 Accounts outlive industries.** Removing an industry never deletes or changes accounts, including any created while that industry was being demoed. Its purge (FR-5.6) deletes only rows carrying its `industry_id`, which never includes `identity`.
- **FR-5.12 Account telemetry is `global`.** Account events (signup, verification, activation, login) describe the shared pool, so `identity-service` always tags their business events and `BusinessEvents` log lines `meridian.industry = global`, whatever industry the request came from. Its spans and other logs follow the request context like every other service, so a login under `?industry=a` is still part of industry A's trace (AC-3). Their provider is `meridian-<hash>.global` (FR-2.1). They feed the Account Creation flow (FR-2.11) and the global Segment (FR-2.12), and appear in no industry's Segment. The customer's industry-scoped actions (a request, an order, a journey) carry their industry as usual.

## 10. FR-6 Concurrent multi-industry generation

Each generator runs one loop set per loaded industry, started and stopped on config reload.

- **FR-6.1 Generators in scope:** `entity-engine` (`TransitionScheduler` spawns and advances entities), `journey-service`, `traffic-bot`, `iot-simulator` and `movement-service`.
- **FR-6.2 Context.** Every loop runs with its industry in context, so the calls, logs and Kafka messages it produces are tagged (FR-3).
- **FR-6.3 Budgets.** The existing per-entity-type `generator` settings (`maxActive`, `intervalMs`, `strategy`) apply per industry. An instance-wide cap, `demoConfig.maxActiveEntities` (default 1000), limits the total. The largest shipped config (airport) totals 180 live entities across its generated types, so 1000 fits five of the larger configs with headroom. The Config Manager shows current usage against it and warns at upload if the new config would exceed it.
- **FR-6.4 Fairness.** Loops are scheduled round-robin across industries. While total demand is under the cap, every industry reaches at least 90% of its configured spawn rate.
- **FR-6.5 Coherence.** Links, refs and lookups resolve only within the same industry, except customer references, which use the global pool (FR-5.10).
- **FR-6.6 Replace and remove.** On replace, live entities continue if their state still exists and are ended if it does not. On remove, spawning stops at the next poll and live entities are deleted by the purge (FR-5.6). No generation loop outlives its industry.

## 11. FR-7 QSP-based UI browsing

`?industry=<id>` alone decides which industry a browser tab renders. There is no server-side or cookie state.

- **FR-7.1 Config fetch.** Both SPAs read `industry` from the URL and fetch `/api/v1/industries/{id}/config` in place of `/config.json`. The react-query key is `(industry_id, config_version)`, so a replaced config shows on the next load.
- **FR-7.2 Fallback to the default.** With no QSP, the SPA loads the default industry. With an unknown or removed id it also loads the default: it rewrites the QSP to the default's id and shows a dismissible notice ("‹id› isn't loaded; showing ‹default›"), never an error page. A tab that is open when its industry is removed does the same on its next API call that gets the gateway's unknown-industry 400 (FR-3.2). The public portal intentionally has no switcher: other industries are reached through the `?industry=` links in the admin's Industries list (FR-1.8) or by editing the URL. The ops-dashboard header switcher (FR-7.7) is the only in-app switcher.
- **FR-7.3 Header.** The shared fetch client adds `X-Meridian-Industry` to every API call. The QSP itself never reaches a backend.
- **FR-7.4 Navigation.** The router keeps `?industry=` on every route change, so deep links and refreshes are stable and two tabs can show two industries.
- **FR-7.5 Full skin at runtime.** Theme, terminology, navigation and screens come from the fetched config, as `ConfigContext` does today. Document title and favicon are set from it.
- **FR-7.6 RUM.** `public-portal` reads its industry's RUM tag settings from the fetched config and loads the RUM script at runtime, before rendering. nginx no longer injects a static RUM snippet into `public-portal`. The tag loads after the config fetch, so the first page load may be timed from when the tag starts rather than from navigation start; this is accepted for demos.
- **FR-7.7 Ops dashboard.** Command Center and Demo Control render the QSP industry. The Demo Config Manager tab is the same for every industry. A header switcher, available to operators as well as the admin, lists the loaded industries and changes the QSP only. It is how operators move between industries, since the Industries tab is admin-only.
- **FR-7.8 Login.** Operator credentials (`demo`/`dynatrace`) work in every industry. Customer accounts are global: one account can log in to any loaded industry, and what it sees is that industry's data (FR-5.8).

## 12. FR-8 Security and operations

- **FR-8.1 Role checks.** The gateway's `authenticateOps` only verifies the JWT signature today, so a customer JWT can already call `/api/v1/demo-control/*`. It must check the role on every route, per FR-9.5, before the config endpoints ship.
- **FR-8.2 Upload limits.** Max 2 MB, safe YAML parsing (no custom tags), and nothing stored outside the schema.
- **FR-8.3 Asset fetch guard.** Asset downloads accept only `https`, with size and time limits, and refuse private and cluster-internal addresses. The uploaded file controls these URLs, and the fetch runs inside the cluster.
- **FR-8.4 Audit.** Each upload, replace, remove and default change, each admin login (success or failure), and each password change or reset writes a structured log line: who, `industry_id` and file SHA-256 where relevant, result. Passwords and tokens are never logged.
- **FR-8.5 Status.** `GET /api/v1/demo-control/industries` reports, per industry: generator state, live entity counts per type, last reload time and Dynatrace status.
- **FR-8.6 Capacity guide.** The docs give Postgres, Kafka and pod sizing for 1, 3 and 5 loaded industries.

## 13. FR-9 Ops panel authentication and Admin area

Uploading and removing industries, and injecting faults that reach every industry, need more than the shared `demo`/`dynatrace` login. Each install gets one admin account, created at deploy, and changes to the install require it. The shared login keeps working as today for everything else, so a first-time user's experience is unchanged.

There is one admin per install: the SE who owns it, or the person who owns a partner lab. There are no invitations or user management.

**Signing secret**

- **FR-9.1 Per-install signing secret.** Today Helm never sets `JWT_SECRET`, so every install signs logins with the code's built-in default (`meridian-demo-secret-change-me`). That default is public in the repo, so anyone can create an operator token, and a token from one install works on every other. `deploy.sh install` generates a random 256-bit secret into a per-install Kubernetes Secret (a `meridian.*` helper, per the multi-tenancy rules). `api-gateway` reads it and refuses to start if it is missing or equals the built-in default; the startup error names the fix (`run deploy.sh upgrade`). `deploy.sh` creates the Secret create-if-missing / preserve-if-exist on every install and upgrade, before the new gateway pods roll: an existing install has no such Secret until its first upgrade, and the gateway fail-fasts without it. A plain `helm upgrade` that skips `deploy.sh` creates no Secret: the new gateway pods fail to start while Kubernetes keeps the old ones serving, so it is not an outage, but the upgrade does not complete until `deploy.sh upgrade` is run. Upgrades keep the existing secret. This ships first in Phase 1, before any admin endpoint exists.

**Admin account**

- **FR-9.2 Generated at deploy.** `deploy.sh install` generates a strong random admin password (at least 20 characters) and stores it in the same Secret, never in Helm values, because Helm keeps values in its release history. The end of the install prints the username (`admin`), the password, and the `kubectl` command to read the initial password again. `helm upgrade` and re-runs of `deploy.sh` never regenerate it. An install that predates FR-9 gets its admin password on its first `deploy.sh upgrade`, which generates it into the Secret and prints it the same way.
- **FR-9.3 Stored hashed.** On first start, `demo-control-api` saves a bcrypt hash of the initial password in a single-row admin table in its `demo_config` schema. From then on the database is the source of truth, so a password change needs no restart (G1). The admin account is separate from the global customer pool and from `identity-service`. After a change, the Secret holds only the initial password, and the `kubectl` command says so.
- **FR-9.4 Login.** The login screen is unchanged. The gateway's `/api/v1/auth/login` dispatcher gains a case: username `admin` is checked against `demo-control-api` and, on success, gets a JWT with `role: 'admin'`. `demo` still gets `role: 'operator'`, and anything else is still treated as a customer email. `admin` is reserved and can never be a customer email.

**Roles**

- **FR-9.5 What each role can do.** Checked on the server by the gateway on every route, not only hidden in the UI.

    | Route | Customer | Operator (`demo`) | Admin |
    | --- | --- | --- | --- |
    | Portal and customer APIs | Yes | Yes | Yes |
    | Command Center, Demo Control scenarios and faults | No | Yes | Yes |
    | Admin endpoints: industry upload, replace, remove, default, reprovision, source download; account | No | No | Yes |

    The `x-demo-api-key` credential is not a JWT role: it authenticates external automation on scenario routes only and never unlocks admin endpoints (AC-9).

**Admin area**

- **FR-9.6 One Admin area.** The ops dashboard gets one **Admin** area, shown only to the admin, with two tabs: **Industries** (the Demo Config Manager, FR-1) and **Account**. Command Center and Demo Control are unchanged. Later admin tools, such as the demo API key or the audit log, go here too.
- **FR-9.7 Account tab.** The admin changes the password by entering the current one and a new one (at least 12 characters). A change signs out every other admin session: admin JWTs carry a session version that `demo-control-api` checks against the stored one on admin routes — it owns the table, so the version check lives there and the gateway only checks role (FR-9.5). Because it trusts the version claim, `demo-control-api` verifies the JWT signature itself, with the same signing secret mounted from the FR-9.1 Secret; it never relies on the gateway having checked it. A change increments the version, and the change response returns a freshly signed JWT with the new version, so the changing session stays valid.

**Recovery**

- **FR-9.8 Reset script.** There is no email reset. `scripts/reset-admin-password.sh` (namespace taken from `kubectl config` or `-n`) sets a new random password, or one given with `--password`, through an internal `demo-control-api` endpoint reached with `kubectl exec`, so it never goes through the gateway. It prints the new password once and increments the session version. Whoever owns the cluster already has `kubectl`, so this always works.
- **FR-9.9 Login screen help.** The login screen gets a **Forgot password?** link that shows the reset command. It sends nothing.
- **FR-9.10 Brute-force limits.** Failed admin logins are rate-limited per client address (for example 5 per minute, then 429), and every attempt is audited (FR-8.4). The limiter is scoped to the `admin` branch of the login dispatcher only — customer and operator logins are not rate-limited (existing behavior); a global per-IP limit would 429 demo customers who all log in from one conference NAT address. The gateway sets Fastify's `trustProxy` for the cluster's ingress or load balancer, so the limit applies to the real client address from `X-Forwarded-For`; without it, every request appears to come from the load balancer and the limit becomes one shared bucket that anyone could use to lock the admin out. The limit is a short window (minutes), never an account lockout.

## 14. Component impact

| Component | Change |
| --- | --- |
| `demo-control-api` | Admin account (hashed password, session version), admin login check and password change, own JWT signature and session-version check on admin routes (FR-9); config store, upload/list/remove/default API, validator, asset fetch and serving, provisioning Job launcher, purge orchestration, internal config endpoint, audit log |
| `ops-dashboard` | Admin area (Industries tab = Demo Config Manager, Account tab), shown only to the admin; "Forgot password?" help on the login screen; QSP industry context; switcher; header injection; runtime config fetch |
| `public-portal` | QSP config fetch, fallback to the default with a notice, header injection, router QSP preservation, runtime loading of the industry's RUM tag |
| `api-gateway` | Per-install signing secret, refusing the built-in default (FR-9.1); `admin` login dispatch and rate limit, with `trustProxy` so it applies per real client (FR-9.10); role checks per FR-9.5; forward and validate `X-Meridian-Industry` (400 on unknown industry, except the public `/api/v1/industries*` routes and `/industry-assets/`, FR-3.2); per-request domain routing; routes for `GET /api/v1/industries`, `/api/v1/industries/{id}/config` and `/industry-assets/` |
| `entity-engine` ×2 | Reloadable per-industry definitions; per-industry scheduler loops; `industry_id` scoping; purge endpoint |
| `identity-service` | No schema change (global pool, FR-5.7); header propagation; account events always tagged `global` (FR-5.12) |
| `workflow-`, `transaction-`, `journey-service` | `industry_id` columns and scoping; header propagation; purge endpoint |
| `routing-`, `movement-`, `notification-service` | Per-industry config reload; header propagation |
| `journey-service`, `traffic-bot`, `iot-simulator` | Per-industry generator loops |
| `analytics-service`, `ai-service` | Per-industry KPIs, funnels and chat prompts; `meridian.industry` span attribute |
| `provision-dynatrace-business-config.py` | Split into instance and industry scope; provider from field; per-industry flows, Segments and RUM frontends named per FR-2.10; fixed `global` Account Creation flow and global Segment at install (FR-2.11, FR-2.12), replacing the leftover `account-creation` flow key in `values.yaml`; prefix-based uninstall cleanup |
| Helm chart, `deploy.sh`, scripts | Per-install Secret with the signing secret and initial admin password, generated once and kept across upgrades (FR-9.1, FR-9.2); `scripts/reset-admin-password.sh` (FR-9.8); install with an industry overlay as the default (FR-2.8); RBAC for `demo-control-api` Jobs; `demoConfig.*` values; install bootstrap of first config; OneAgent request attribute for the header; `storage:filter-segments:read/write/share` and the RUM frontend API scopes on the provisioner token; no static RUM snippet for `public-portal` |

## 15. Acceptance criteria

- **AC-1 Upload.** Upload a newly generated `values-<industry>.yaml` in the Demo Config Manager. Within 60 s its status is `active`, its Business Flows and Segment exist in Dynatrace, its *Open portal* link renders the full skin, and generators produce entities and traces. No pod restarts or Helm operations.
- **AC-2 Invalid upload.** A file failing validation shows field-level errors, and nothing is stored or created in Dynatrace.
- **AC-3 Separation.** With two industries loaded for 24 h, selecting either Segment shows only that industry in Distributed Tracing, Logs, Business Flows and AI Observability, and each industry's RUM frontend holds only its own sessions. A trace started in industry A has `meridian.industry = A` on every service entry span.
- **AC-4 Shared tenant.** With a second SE instance loading the same industry id on the same tenant, each instance's Segment shows only its own data.
- **AC-5 Replace.** Re-uploading a changed config updates the skin on next load, adds and removes flows to match, and new telemetry reflects the change.
- **AC-6 Remove.** Removing a config stops its generation within 30 s, deletes its flows and Segment, deletes its rows, and leaves the other industry unaffected. The default config cannot be removed until another config is made default.
- **AC-7 Browse.** Two tabs with different `?industry=` values each keep their industry through navigation and refresh. A URL with no QSP shows the default industry. A URL with an unknown or removed id shows the default with a notice, and a tab open on an industry when it is removed switches to the default.
- **AC-8 Uninstall.** `helm uninstall` removes every Dynatrace object for this instance, across all its industries, and nothing belonging to other instances.
- **AC-9 Roles.** A customer JWT gets 403 on every `/api/v1/demo-control/` endpoint. The shared operator login (`demo`/`dynatrace`) can use Command Center, Demo Control and faults but gets 403 on every admin endpoint (FR-9.5), and the Admin area is not shown to it. `x-demo-api-key` works only on the scenario routes.
- **AC-10 RUM.** Sessions from `?industry=a` land in industry A's RUM frontend and sessions from `?industry=b` in B's. Removing an industry deletes its frontend.
- **AC-11 Global pool.** One customer logs in under two industries and sees only that industry's data in each. Both industries' generators create entities owned by that customer. Removing one industry leaves the account and the other industry's data intact. The customer's signup steps appear in `meridian(<hash>)-global-Account Creation` and under the global Segment, and in no industry's Segment.
- **AC-12 Install credentials.** A fresh install prints the admin password once and the command to read it again. A token signed with the code's built-in default secret, or by another install, is rejected. The gateway refuses to start without a per-install secret. `helm upgrade` keeps the secret and the admin password.
- **AC-13 Password change and reset.** Changing the password in the Account tab needs the current one; afterwards the old password fails and other admin sessions are signed out. `scripts/reset-admin-password.sh` sets a new password without the old one, prints it once, and has the same effect. Repeated failed admin logins are rate-limited.

## 16. Rollout

Phase 0 proves the riskiest assumption, that Segments can split OneAgent traces by a request header, before any other work starts.

```mermaid
flowchart TB
    P0["<b>Phase 0 · Spike</b><br/>Header → OneAgent request attribute → span field → Segment<br/>Bizevent provider from a field, with two hardcoded industries<br/>RUM frontend endpoint, its scopes, and whether Segments cover RUM data"] --> G0{{"Segment filters<br/>traces + bizevents"}}
    G0 --> P1["<b>Phase 1 · Config Manager and provisioning</b><br/>Config store, upload / list / remove API and tab, server-side validator<br/>Provisioner split into scopes, run as a Job; Segment create and delete<br/>Per-install signing secret, admin account, Admin area, role checks, reset script<br/>Helm install bootstraps the default config"] --> G1{{"AC-2, AC-8, AC-9, AC-12, AC-13"}}
    G1 --> P2["<b>Phase 2 · Multi-industry runtime</b><br/>industry_id columns and scoping; hot-load in every consumer<br/>Per-industry generator loops; header propagation; purge on remove"] --> G2{{"AC-4, AC-5, AC-6, AC-11"}}
    G1 --> P3["<b>Phase 3 · QSP UI</b><br/>Runtime config fetch, default fallback, router QSP, per-industry RUM tag, switcher<br/>Starts alongside Phase 2 once the FR-1 API is frozen"] --> G3{{"AC-1, AC-7"}}
    G2 --> P4["<b>Phase 4 · Soak and docs</b><br/>24 h two-industry soak on the shared tenant<br/>Authoring kit and dynatrace-config-guide updated for the upload flow"]
    G3 --> P4
    P4 --> G4{{"AC-3; release"}}
```

Phases 0 to 2 can be tested with curl and the Dynatrace UI alone. Phase 3 runs in parallel with Phase 2.

## 17. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| OneAgent request attribute on the header does not surface as a span field Segments can filter | Phase 0 spike proves it before other work; fallback is a span attribute set in code by the Java and Node services |
| A service drops the header on one hop, so part of a trace is unattributed | Shared client interceptors per language; AC-3 checks every service entry span |
| A replaced config breaks live entities mid-demo | Snapshots per tick (FR-4.4); entities in removed states are ended; UI copy warns against replacing during a live demo |
| Many industries exhaust generators, Postgres or Kafka | `maxIndustries` and `maxActiveEntities` caps; capacity guide (FR-8.6) |
| A provisioning Job fails and leaves partial Dynatrace config | Idempotent re-run with Retry; delete works by key so partial objects are still removed |
| Uploaded asset URLs used to reach internal hosts | Fetch guard (FR-8.3) |
| The RUM frontend API differs from what FR-2.9 expects | Phase 0 confirms the endpoint, request shape and scopes before Phase 1 builds on it |
| The Helm install path and the upload path drift apart | One provisioner and one validator serve both; install bootstraps through the upload path (FR-2.8) |

## 18. Open questions

- [x] **Q1 Segments API and scopes.** Resolved: the Filter Segments platform API with `storage:filter-segments:read`, `:write` and `:share` (FR-2.3). Still open: the scopes the RUM frontend API needs (FR-2.9).
- [x] **Q2 Customer identities.** Resolved: one global customer pool shared by all industries; accounts are kept when an industry is removed (FR-5.7 to FR-5.12). Account activity is tagged `global` and has its own flow and Segment (FR-2.10 to FR-2.12).
- [x] **Q3 Fault scoping.** Resolved: platform-wide fault injection is acceptable for v1 (NG4).
- [x] **Q4 Picker exposure.** Resolved: acceptable. Every loaded industry is listed in the ops-dashboard switcher; an unknown or removed id now falls back to the default instead of showing a picker (FR-7.2). The public portal has no switcher by design — it relies on the QSP, the default industry, and the `?industry=` links from the admin's Industries list (FR-1.8).
- [x] **Q5 Service names.** Resolved: neutral names; no service naming rules are provisioned (NG2).
- [x] **Q6 Branch and CI.** Resolved: non-issue. CI can be run manually for any branch, and the v3 work merges to `main` before this lands.
- [x] **Q7 RUM property setup.** Resolved: the provisioner creates/updates the RUM frontend via the platform RUM API on upload (FR-2.9), which is industry-scope provisioning.
- [x] **Q8 Caps.** Resolved, provisionally: `maxIndustries` 5 and `maxActiveEntities` 1000. Both are Helm values; revisit with the Phase 4 soak and the capacity guide (FR-8.6).
- [x] **Q9 Ops panel access.** Resolved: one generated admin per install with a per-install signing secret; recovery by reset script only, no email; faults stay with the operator role; the shared `demo`/`dynatrace` login keeps today's behavior (FR-9).
- [x] **Q10 Default industry.** Resolved: the industry an install is deployed with is the default; exactly one default at a time; the default cannot be removed; unknown or removed ids fall back to it (FR-1.9, FR-1.12, FR-2.8, FR-7.2).
