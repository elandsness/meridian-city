# Phase 1 findings — empirical probes (2026-12-12)

Branch: phase1/config-manager · Tenant: kyw96254 · Token: len=80,
sha256[:16]=054f7a9228356184 (fingerprint only — values never printed).

Probes: `probe_phase1.py` (Q1 conditions + Q2 list mechanisms + Q3 first
pass), `probe_phase1b.py` (field discovery, enforcement control, upsert/
delete semantics), `probe_phase1c.py` (delete/reuse timing with delays).
Raw outputs: `probe_output.log`, `probe1b_output.log`, `probe1c_output.log`.
All probe artifacts were cleaned up (every created frontend/segment deleted;
the last orphan was confirmed gone — delete is idempotent, see Q3).

## Q1 — Segment filter conditions: namespace / RUM frontend (FR-2.3)

**Answer: literal conditions are enforced server-side at query time; the
namespace field is `k8s.namespace.name` (spans AND logs); RUM events carry
`dt.rum.application.id` / `frontend.name` / `frontend.type`, and conditions
on such fields are accepted at create time.**

Evidence:
- Field discovery (`fetch <ds> | limit 3` via query:execute):
  - spans: 88 fields incl. `k8s.namespace.name`, `k8s.pod.name`,
    `service.name`, `dt.smartscape.k8s_namespace`.
  - logs: 49 fields incl. `k8s.namespace.name`, `k8s.deployment.name`.
  - user.events: 113 fields incl. `dt.rum.application.id`, `frontend.name`,
    `frontend.type`, `dt.rum.session.id`.
- Enforcement control (segments applied via `filterSegments` on
  `fetch spans | limit 5`): condition `k8s.namespace.name = 'no-such-ns'`
  → **0 records**; `k8s.namespace.name = 'meridian-58u0'` → **5 records**.
  Literal (non-variable) conditions filter exactly like the Phase 0
  variable-bound ones.
- Condition acceptance: segments filtering on `k8s.namespace.name`,
  `namespace`, `application.id`, `request_attribute.meridian.industry`
  all created 201 (isPublic/shared). A bare `namespace` field matches
  nothing on spans (0 records) — the correct field is `k8s.namespace.name`.

Design consequence: the industry Filter Segment can carry a namespace
condition (`k8s.namespace.name = meridian-<hash>`) so the same industry
loaded by another SE on the shared tenant is excluded (FR-3), and RUM-side
isolation remains per-frontend (FR-2.9) with `dt.rum.application.id`
available should a segment ever need it. Phase 0 already proved segments
apply to user.events at query time.

## Q2 — RUM frontend list mechanism (FR-2.7 uninstall)

**Answer: there is NONE in the platform RUM API. Frontend ids cannot be
discovered by listing — they must be persisted by the consumer.**

Evidence (all with the same platform token):
- `GET /platform/rum/v1/frontends` → 405 "expected one of [POST, OPTIONS]".
- `GET /platform/rum/v1/frontends/<id>` → 405 "expected one of [DELETE,
  OPTIONS]" (the by-id route only supports DELETE; a path segment like
  `query` is treated as an id, not a sub-resource).
- `GET /platform/rum/v1/applications` → 404.
- `POST /platform/rum/v1/frontends {}` → 400 with constraint violations
  naming the required fields (`type`, `frontendName`, `displayName`).

Design consequence: prefix-based uninstall of RUM frontends is impossible
from the tenant side alone. The ids live in demo-control's industry records
(`rum_frontend_id`, exposed on the list API). **Teardown must collect the
ids from demo-control (GET /api/v1/demo-control/industries) BEFORE the
database goes away** — recorded as an action item for `scripts/teardown.sh`.

## Q3 — frontendName reuse timing after delete (FR-2.9)

**Answer: ~20 seconds — the limit is Smartscape/indexing propagation, not a
permanent ban. The frontend id is deterministic per frontendName (re-create
after delete returns the SAME id).**

Evidence (probe1c controlled sequence, name `meridian-58u0-phase1-reuse-*`):
- create → 201 (id FRONTEND-B89EDEC14C817E0B).
- DELETE immediately → **404** "FRONTEND for SmartscapeID … not found"
  (the entity is not resolvable yet); DELETE at t+21s → **204**.
- create with the same frontendName immediately after the successful
  delete → **400** "The frontend name must be unique across the
  environment."; at t+20s later → **201 with the SAME id**.
- Earlier orphans from the same day deleted with 204 immediately once they
  had aged (≥ minutes) — the 404 window is about seconds-since-create.
- POST under an ESTABLISHED frontendName (no delete between) → 201 with the
  same id: **create is an upsert by frontendName** (probe1b B1).
- DELETE of an already-gone (indexed) frontend → 204: **delete is
  idempotent**; the 404 specifically means "not yet indexed".

Design consequence (implemented in this commit):
- `provision_industry_rum_frontend`: the unique-violation 400 is the
  transient post-delete reuse window — wait `DT_FRONTEND_REUSE_WAIT_S`
  (default 25s) and retry once before warning.
- `_delete_frontend_with_retry`: DELETE 404s until Smartscape indexes the
  frontend — retry `DT_FRONTEND_DELETE_ATTEMPTS` (4) ×
  `DT_FRONTEND_DELETE_RETRY_DELAY_S` (15s) so an uninstall right after
  creation cannot orphan a frontend.
- demo-control already persists `rum_frontend_id` per industry (E2), which
  is the only durable source of ids (Q2).
