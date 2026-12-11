# Phase 0 findings — Dynatrace Segments spike (2026-12-11)

Workstream: meridian-runtime-industry · Plan: docs/requirements-single-instance-multi-industry.md (§16 Phase 0)
Branch: phase0/segment-spike · Tenant: kyw96254 · Instance: meridian-58u0

## Verdict

The plan's riskiest assumption — that Segments can split OneAgent traces by a
request header — **holds**. All three P0 mechanisms were verified live against
the shared tenant, and both scope-gated write probes (Filter Segment create,
RUM frontend create) passed on the rotated platform token on 2026-12-11.
Phase 0 is mechanism-complete: see "Write probes — rotated token" below. The
remaining work is Phase 1 implementation, not verification.

| Spike | Result | Evidence |
|---|---|---|
| P0-A header → request attribute → span field | **PROVEN** | `request_attribute.meridian.industry` on gateway root spans: 30 phase0a / 30 phase0b / 30 null-control |
| P0-A Segment filters spans at query time, variables bind | **PROVEN** | query:execute + segment GYk90oQwT65: `$namespace=meridian-58u0` → 90 records; `$namespace=no-such-ns` → 0 |
| P0-A Segment filters bizevents at query time | **PROVEN** | same segment on `fetch bizevents`: `$namespace=meridian-58u0` → 184; `$namespace=no-such-ns` → 0 — the plan's G0 gate ("Segment filters traces + bizevents") is met |
| P0-B bizevent provider from a field splits per industry | **PROVEN** | `bizevents` dataset: event.provider = meridian-58u0.phase0a (44) / meridian-58u0.phase0b (43) vs production constant meridian-58u0.gtaa (1904) |
| P0-C RUM frontend endpoint + scopes | **PROVEN** | create 201 + delete 204 on the rotated token (`rum:frontends:write`/`:delete` present); frontend id returned |
| Segment coverage of RUM (user.events) | **PROVEN** | probe segment applied via query:execute `filterSegments`: user.events 5 records → 0 — Filter Segments apply server-side to RUM data |
| Filter Segment API write scopes | **PROVEN** | create 201 with isPublic=true (needs write+share — both present), delete 204 |

## P0-A — request attribute capture (mechanism proven)

- RA rule created via `POST https://kyw96254.live.dynatrace.com/api/config/v1/service/requestAttributes`
  with the **platform token** (Bearer scheme): name `meridian.industry`, dataType STRING,
  aggregation FIRST, one data source `REQUEST_HEADER` / parameterName `X-Meridian-Industry` /
  `CAPTURE_AND_STORE_ON_SERVER`, scope `processGroup: PROCESS_GROUP-2A0F083DF2284DCB` (api-gateway).
  → 201, id b5ecb5a8-e28a-4717-8ec4-897cf54472d5. **The platform token covers the classic
  requestAttributes API** — Phase 1 does not need a classic token for this.
- A dotted RA name works; the Grail field is `` `request_attribute.meridian.industry` `` (backtick-quoted).
- Capture latency: rule effective within ~5 min of creation (first traffic batch after that was fully captured).
- Traffic: 90 requests through api-gateway (30 per header value + 30 no-header control) →
  summarize by the RA field returned exactly 30/30/30 (control = null).
- **Classic token finding**: the `dynatrace.apiToken` in values-custom.yaml (dt0c01…) fails classic
  API auth ("Access Token is invalid") but is valid for OTLP log ingestion (logs flow with
  `dt.auth.origin` = that token). Not a demo blocker; flagged for the user since they own tokens.

## P0-A — Segment application (mechanism proven)

- Grail DQL Query API: `POST https://kyw96254.apps.dynatrace.com/platform/storage/query/v1/query:execute`,
  body `{query, filterSegments: [{id, variables: [{name, values}]}], maxResultRecords, requestTimeoutMilliseconds}`.
  Response nests records under `result.records` (top-level `records` is absent — easy parsing trap).
- Existing tenant segment `GYk90oQwT65` ("ks namespace", another SE's) is spans-scoped with a
  `$namespace` variable. Applying it to a meridian-58u0 spans query:
  - variable `namespace=meridian-58u0` → 90 records (all spike traffic visible)
  - variable `namespace=no-such-ns` → 0 records (segment excludes everything)
  - segment applied without required variable → 400 `FILTER_SEGMENT_REQUIRES_VARIABLE`
- **Segments are enforced server-side at query execution**; variable bindings decide the result.
  This is exactly the isolation mechanism the plan assumes (FR-2.3/FR-3), and someone already
  uses the variable pattern on this tenant — a working template.
- The same segment also filters `fetch bizevents` queries (184 records with the matching
  variable, 0 with a non-matching one) — so one segment definition can cover spans AND
  business events; the plan's G0 gate is met with an existing segment, before any scope work.
- Filter Segments management API (read works with the platform token):
  `GET/POST /platform/storage/filter-segments/v1/filter-segments` (+ `/filter-segments-entity-model`).
  Create payload: `{name, isPublic, description, includes: [{dataObject, filter}]}` —
  POST was 403 "Required permissions not met" on the pre-rotation token; on the
  rotated token it returns **201** (the include `filter` must be a stringified
  JSON AST — see "Write probes — rotated token" below).

## P0-B — field-derived event provider (mechanism proven)

Spike pipeline `meridian-58u0-phase0-spike` (created via settings API, cloned from the live
production pipeline): DQL processor
```
parse content, "JSON:bizjson"
| fieldsAdd `meridian.event_type` = bizjson[`event.type`]
| fieldsAdd `meridian.industry` = bizjson[`meridian.industry`]
| fieldsAdd `meridian.provider` = concat("meridian-58u0.", bizjson[`meridian.industry`])
| fieldsRemove bizjson
```
bizevent processor: `eventProvider: {type: field, field: {sourceFieldName: meridian.provider}}`.
Routing entry cloned from the live 58u0 entry, phrase swapped to `"logger_name":"Phase0Spike"`.

- Result in the `bizevents` Grail dataset: providers split per event's industry field —
  meridian-58u0.phase0a / meridian-58u0.phase0b (44/43 events) alongside the production
  constant-provider events (1904). **Field-derived provider works; the concat() composition
  of meridian-<hash>.<industry> works.**
- **Stored log records carry the fieldsAdd fields** (`meridian.industry`, `meridian.provider`,
  `meridian.event_type` visible as first-class Grail fields on logs) — segments can filter logs
  on the industry field, as the plan's coverage table assumes.
- DQL gotchas learned: string concatenation is `concat(a, b)` — `||` is logical OR and is
  rejected inside fieldsAdd; `fieldsAdd` is a strict allowlist (as the provisioner docstring says);
  OpenPipeline routing matcher phrases must match the **exact compact JSON** the app emits
  (python `json.dumps` default separators add spaces and break `matchesPhrase` — the emitter
  must use `separators=(",", ":")` like LogstashEncoder).

## P0-C — RUM frontend API (endpoint + scopes identified)

- `POST https://kyw96254.apps.dynatrace.com/platform/rum/v1/frontends` exists (GET → 405
  "expected one of [POST, OPTIONS]"). Create needs platform scope `rum:frontends:write`;
  delete needs `rum:frontends:delete` (403 messages name them exactly).
- **Exercised 2026-12-11 on the rotated token: create 201, delete 204** (see "Write
  probes — rotated token" below). Plan FR-2.9's expected endpoint is confirmed.
- Segment coverage of RUM data: **PROVEN** — a probe segment applied via query:execute
  filtered `user.events` (5 records → 0). RUM isolation remains per-frontend (FR-2.9).

## Token scope requirements (user owns tokens)

Platform token currently has: storage:filter-segments:read, Grail query read scopes
(spans/logs/bizevents via query:execute), classic settings objects (pipelines/routing),
classic requestAttributes (create worked).

Needed for the remaining Phase 0/1 verifications and the production feature set:
- `storage:filter-segments:write` — create segments (FR-2.3). Currently 403.
- `storage:filter-segments:delete` — deprovision cleanup. Currently 403 (error doesn't name it; SDK docs do).
- `rum:frontends:write` + `rum:frontends:delete` — FR-2.9 RUM frontend lifecycle. Currently 403.
- Note: the plan says filter-segment scopes read/write/share; the Dynatrace SDK documents
  read/write/delete. No "share" scope appears in the SDK — reconcile against the tenant's
  scope list when adding.

**Empirical retest (2026-12-11, after user confirmed scopes were added):** the token in
the cluster secret (`dt0s16…`, 80 chars, sha256 fingerprint `c20546347937…`) is identical
in the cluster secret, the Hermes MCP config, and values-custom.yaml — and both write probes
still 403 after ~6 minutes of retries (segment POST: "Required permissions not met";
RUM POST: "OAuth token is missing required scope. Use one of: [rum:frontends:write]").
Read-side scopes on the same token work (filter-segments list 200, query:execute 200,
routing PUT 200, requestAttributes create 201). So the scope edit did not land on this
token string — user to confirm which token was scoped; if a new token was created, it must
replace this one in the secret/config.

**Resolved 2026-12-11:** the user rotated the platform token; the new token
(80 chars, sha256[:16] `054f7a9228356184`) carries the full set —
filter-segments read/write/share/delete and RUM frontend write/delete, all
verified empirically. The cluster secret and MCP config were synced to it the
same day. See "Write probes — rotated token" below.

## Write probes — rotated token (2026-12-11)

The user rotated the provisioner platform token: the active `platformToken` in
values-custom.yaml is 80 chars, sha256[:16] `054f7a9228356184`; the old token
(`c205463479370e63`) is commented out in the same file. Both pending write
probes ran via `write-probe.py` (this directory) and passed:

- **Filter Segment create: 201.** `storage:filter-segments:write` is present.
  The probe segment `76DmiyRfj4g` (`meridian-58u0-phase0-write-probe`) was
  created with `isPublic: true` — per the API reference that additionally
  requires `storage:filter-segments:share`, so **the share scope is present
  too** (this settles the scope-list reconciliation above: the platform API
  docs added the conditional share scope on 2026-12-08; the plan's
  read/write/share list is right, the SDK docs page is incomplete).
  The probe segment was deleted in the same run: **DELETE 204** →
  `storage:filter-segments:delete` is present as well.
- **RUM frontend create: 201.** `rum:frontends:write` works; the response
  returns the Smartscape FRONTEND id (probe: `FRONTEND-BAF1A396E95A924E`,
  type `WEB_AGENTLESS`, body `{displayName, frontendName, type, enableRum}`).
  **DELETE 204** → `rum:frontends:delete` works. Note: `frontendName` must be
  unique across the environment; an immediate re-create under the same name
  returned 400 "must be unique" — name reuse after delete is either delayed or
  disallowed. **Open for Phase 1:** if the FR-1.5 replace path must
  delete+recreate frontends, test delayed name reuse first; otherwise prefer
  updating an existing frontend in place.
- **The include `filter` field must be a stringified JSON AST** (the
  FilterField syntax tree), not a plain DQL string — plain DQL yields 400
  "The filter provided in the filter-segment as include is malformed" (the same
  trap Dynatrace's own dtctl hit, issue #132). Working node shape (mirrors the
  SDK docs example): top-level `Group` node (`logicalOperator: AND`) with
  `children: [Statement]`; each Statement has `key` (Key), `operator`
  (ComparisonOperator) and `value` (String); nodes carry `textValue`, `value`
  and character `range`s. `write-probe.py:filter_ast()` builds it — the Phase 1
  provisioner needs the same constructor for FR-2.3 segments.
- **Segment coverage of RUM data: PROVEN.** Applying the probe segment via
  `filterSegments` on query:execute took `fetch user.events` from 5 records to
  0 — Filter Segments apply server-side to RUM data objects. Caveat: the probe
  filter referenced the spans-only field `request_attribute.meridian.industry`,
  which RUM events do not carry, so everything was excluded. The plan's RUM
  isolation mechanism remains the per-industry RUM frontend (FR-2.9/FR-7.6);
  segments covering RUM is an additional layer, not a replacement.
- **API shapes confirmed for Phase 1:** segment create body `{name, isPublic,
  description?, includes: [{dataObject, filter}]}`; `dataObject:
  _all_data_object` applies the filter to all data objects; the list endpoint
  returns `{"filterSegments": [...]}` without includes unless requested.
- **Token scope status after rotation:** filter-segments read/write/share/delete
  and RUM frontend write/delete all verified. The rotated token also covers the
  classic settings objects (cleanup.py's routing PUT 200 / pipeline DELETE 204
  ran with it) and Grail query read (MCP DQL queries succeeded post-rotation).
- **Cluster secret + MCP synced:** the cluster secret
  `meridian-58u0-dt-business-config` was patched to the new token and the
  readback fingerprint matches values-custom.yaml (verified independently,
  fingerprint-only, never displaying the value). The Dynatrace MCP DQL tools
  query successfully post-rotation.

## Environment notes

- Shared tenant hosts 6 other Meridian instances (val1, g2re, 0xsa, 4ak5, hfb1, ghi5) plus
  unrelated apps (astroshop). Spike artifacts are clearly named (phase0-spike / meridian-58u0-phase0-spike)
  and scoped: the RA rule targets only this instance's gateway process group.
- `dt.smartscape.service` is NOT a valid spans field on this Grail version (the dt-obs-tracing
  skill reference is ahead of the tenant); use `dt.entity.process_group` / `dt.service.name`.
- query:execute with `from:now() - 5m` windows: keep windows ≥10m while verifying recent traffic.

## Cleanup

`cleanup.py` removes the spike artifacts: test pod, spike pipeline, routing entry.
The RA rule `meridian.industry` is intentionally kept — it is the Phase 1 production
mechanism (the provisioner will upsert it by name). Run: `python3 cleanup.py`

**Ran 2026-12-11** with the rotated token (read from the cluster secret): pod
deleted, routing entry removed (PUT 200), spike pipeline DELETE 204. The probe
filter segment and probe RUM frontend were created and deleted within the probe
runs; no spike artifacts remain on the tenant.