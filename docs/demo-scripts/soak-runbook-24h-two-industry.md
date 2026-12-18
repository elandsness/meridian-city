# Soak runbook — 24 h two-industry load (Phase 4)

**Status: NOT RUN.** This is the runbook the operator executes; nothing here has
been executed by the docs pass. Caps referenced (`demoConfig.maxIndustries: 5`,
`demoConfig.maxActiveEntities: 1000`) are provisional (Q8) — this soak is what
confirms or revises them; record observations in
`docs/demo-scripts/soak-results-<date>.md` (create it at T-0) and fold them into
`docs/capacity-guide.md`.

## Configuration under test

- **One instance** (`meridian-<hash>` namespace) on the **shared tenant**
  (kyw96254) — the multi-tenant-normal case, not a special one.
- **Two industries loaded simultaneously:**
  1. the **boot default** — the chart's built-in "Meridian City" block, uploaded
     by the install bootstrap hook (FR-2.8);
  2. **one uploaded industry** — recommended pair: install with the built-in
     city base, then upload `helm/values-airport.yaml` (id `airport`: flights,
     passengers, moving fleet + IoT — exercises movement-service, iot-simulator,
     journey-service and the iot fault gates). Alternative: `values-bank.yaml`
     (id `bank`). Pick ONE pair and keep it for the whole soak; the other
     overlays (shipping, nhvr, investment-bank, electric-utility) are for later
     soaks.
- Do **not** upload the boot industry's own id as the second industry — that
  would be a replace (AC-5), not an addition; the replace test happens
  mid-soak on the uploaded industry instead.

## T-0 · Deploy

```bash
gcloud container clusters get-credentials <cluster> --zone <zone>   # or your context
kubectl config current-context                                        # record it
./scripts/deploy.sh repos                                               # one-time per machine
./scripts/deploy.sh install -f helm/values-custom.yaml
```

`deploy.sh install` creates the per-install hash, the shared operators (CNPG,
Strimzi — installed once cluster-wide, never by this release), the namespace, the
app workloads, the bootstrap industry (city → default) and the admin credentials.
**The generated admin password is printed once** (FR-9.2) — capture it into the
results file. No `-f helm/values-<industry>.yaml` is needed for the city base;
the built-in block is what bootstraps.

### Which checkout deploys the soak, and which images it runs

`deploy.sh` derives the image tag from the **current branch** (`branch-<safe-ref>`)
on any non-main checkout, so only branches CI has actually built are deployable.
This soak runs the **epic branch**: merge the phase PR into
`epic/single-instance-multi-industry`, let CI finish, and deploy from an
`epic/single-instance-multi-industry` checkout — never from a phase branch
(nothing has ever built `branch-phase4-soak-docs`; every pod would fail image pull).

**Pin the images for the 24 h.** The floating `branch-epic-single-instance-multi-industry`
tag with `imagePullPolicy: Always` means any later epic build lands on the next pod
restart — mid-soak. deploy.sh appends your flags after its own, so yours win:

```bash
git fetch origin && git checkout epic/single-instance-multi-industry && git pull
EPIC_SHA=$(git rev-parse origin/epic/single-instance-multi-industry)
./scripts/deploy.sh upgrade \
  --set global.imageTag=branch-epic-single-instance-multi-industry-$EPIC_SHA \
  --set global.imagePullPolicy=IfNotPresent \
  --set opsDashboard.portalBaseUrl=https://<portal-external-origin>
```

`upgrade` is the rolling path for an existing release; on a fresh cluster use
`install` with the same `--set` flags. The pinned tag is the CI-built
`branch-<safe-ref>-<full-sha>` for the merged epic head — record it in the results
file. **`opsDashboard.portalBaseUrl` defaults to empty**, which renders the Admin ›
Industries "Open portal" links inert — AC-1 ("its Open portal link renders the
skin") cannot be checked without setting it to the public portal's external origin.

Verify the instance is up:

```bash
./scripts/deploy.sh status          # all deployments available, 0 unexpected restarts
./scripts/seed-data.sh --check      # seeded counts
```

## T-0 · Pre-soak acceptance checks (the quick ACs)

Run these before starting the clock; each maps to an AC in the table below.

1. **AC-1 upload:** Admin › Industries › upload `helm/values-airport.yaml`.
   Within 60 s the row is `active`; its Business Flows + Segment
   `meridian(<hash>)-airport` exist in Dynatrace; the *Open portal* link renders
   the airport skin; generators produce entities. Record wall-clock time.
2. **AC-2 invalid upload:** upload a deliberately broken file (e.g. delete the
   top-level `industry:` wrapper, or point an entity transition at a nonexistent
   state). Expect **400 with field-level errors**, nothing stored, no Dynatrace
   objects created.
3. **AC-9 roles:** with a customer JWT (log into the portal as a seeded
   customer), every `/api/v1/demo-control/` admin endpoint answers 403; the
   shared operator login (`demo`/`dynatrace`) reaches Command Center + faults but
   gets 403 on admin endpoints and never sees the Admin area.
4. **AC-12 install credentials:** a token signed with the built-in default
   secret (or minted by another install) is rejected; the gateway refuses to
   start without the per-install secret (already fail-fasting by design).
5. **AC-13 password change/reset (optional at T-0, repeatable mid-soak):**
   change the admin password in the Account tab (needs the current one; old
   password fails; other admin sessions sign out), then exercise
   `scripts/reset-admin-password.sh` once and confirm it prints the new password
   exactly once.
6. **AC-7 browse baseline:** two tabs, `?industry=airport` and no QSP (default);
   navigation + refresh keep each tab's industry; an unknown id falls back to the
   default with a notice.
7. **Baseline record (results file):** `kubectl get pods -n meridian-<hash>`
   restart counts, node count, `GET /api/v1/demo-control/industries` per-industry
   live entity counts + `config_version`, tenant ingest baseline.

## During the 24 h soak

Keep demo traffic on (traffic-bot, generators, journey lifecycle). Check hourly
for the first 2 h, then at least T+12 h and T+24 h:

- **Pod restarts:** `kubectl get pods -n meridian-<hash>` — expect **0**
  restarts beyond intentional rollouts; any restart is a finding (the whole point
  of G1 is that industry churn never restarts pods).
- **Per-industry entity counts:** `GET /api/v1/demo-control/industries`
  (FR-8.5: generator state, live counts per type, last reload, Dynatrace status)
  + the Admin table. Both industries should hold steady, bounded counts — watch
  the **sum** against `maxActiveEntities` (cap validation below).
- **Separation (AC-3):** in Dynatrace, select each industry's Segment
  (`meridian(<hash>)-airport`, and the city/global one) — each shows only its own
  industry in Distributed Tracing, Logs, Business Flows and AI Observability;
  each industry's RUM frontend holds only its own sessions (AC-10). A trace
  started under `?industry=airport` carries `meridian.industry = airport` on
  every service entry span.
- **Expected noise (not a finding):** an `iot_anomaly` injected under one
  industry also hits the other industry's devices of the same device type —
  the fault agent's iot_anomaly specs match on `device_type`/`metric` only,
  with no industry dimension. Do not log this as an AC-3 separation failure.
- **Error rates:** Grail log query filtered per industry, e.g.
  `fetch logs | filter meridian.industry == "airport" | summarize count()` —
  the business attribute is `meridian.industry` (a Grail record field, filtered
  directly; the double-quoted `bizjson["event.type"]` form is for dot-qualified
  keys INSIDE the OpenPipeline log content, not this filter). Record the rate per
  industry; a rising divergence between industries is a finding, not noise.
- **Bizevent flow:** Business Analytics funnels per industry fill and track their
  state machines (scenario-5 style).
- **AC-11 global pool:** one customer logs in under both industries (two tabs);
  each sees only that industry's data; their account events (signup/verification/
  login) are tagged `meridian.industry = global`, provider `meridian-<hash>.global`,
  and appear in the global Segment — and in no industry Segment.
- **AC-5 replace (T+12 h):** re-upload the airport file with a changed theme
  color or a renamed entity label; the skin updates on next load, flows are added/
  removed to match, new telemetry reflects the change. No restarts.
- **AC-6 remove mechanics (T+24 h, before teardown):** remove the airport
  industry — generation stops within 30 s, its flows + Segment are deleted, its
  rows go, the city industry is unaffected; the **default cannot be removed**
  (409) until another config becomes default. Removing airport also deletes its
  RUM frontend (AC-10 tail).

## Cap validation (Q8 revisit)

Record for the soak: peak per-industry and **summed** live entity counts vs
`maxActiveEntities: 1000`; the cap pause is **silent** in entity-engine (the
tick loop just skips spawning — observe it as live counts plateauing at the cap,
not as a log line); upload 409s (none expected at N=2 vs cap 5);
Postgres/Kafka/pod CPU during both industries generating. Then:

- If summed active entities never approach 1000 with N=2 at default generator
  rates, the cap has headroom at N≤5 — confirm 5/1000 provisionally or adjust.
- If generation pauses or contention shows up, revise the cap (or the per-
  industry `generator.maxActive` values) and note the evidence.
- Write the outcome into `docs/capacity-guide.md` (fill the TBD-soak cells) and
  flip the Q8 line in `docs/requirements-single-instance-multi-industry.md`.

## Teardown (T+24 h, after recording)

```bash
./scripts/teardown.sh meridian-<hash>     # full teardown of THIS instance only
```

Verifies **AC-8**: every Dynatrace object for this instance (pipeline, routing
entry, flows, Segments, RUM frontends — ids collected via the internal
endpoint before the DB goes away) is removed; other instances' objects and the
shared routing object survive. Do **not** pass `--with-shared-operators` unless
no Meridian instances remain on the cluster. Post-teardown spot-check: the
tenant still holds other instances' Segments/pipelines (if any), and this
instance's namespace/PVCs are gone (or preserved with `--soft`).

## AC mapping

| AC | How the soak validates it | When |
|----|---------------------------|------|
| AC-1 upload | pre-soak check 1 (60 s to active, flows+Segment, skin, no restarts) | T-0 |
| AC-2 invalid upload | pre-soak check 2 (field-level 400, nothing stored) | T-0 |
| AC-3 separation | 24 h: Segment-scoped Tracing/Logs/Flows/AI per industry; `meridian.industry` on entry spans | hourly → T+24 h |
| AC-4 shared tenant | **out of scope** for this single-instance soak — needs a second concurrent install loading the same industry id; run a dedicated two-instance soak if required | — |
| AC-5 replace | mid-soak re-upload (T+12 h) | T+12 h |
| AC-6 remove | pre-teardown removal (30 s stop, objects deleted, other industry intact, default protected) | T+24 h |
| AC-7 browse | two-tab QSP persistence, unknown-id fallback + notice | T-0 + ongoing |
| AC-8 uninstall | teardown verifies only this instance's tenant objects are removed | teardown |
| AC-9 roles | pre-soak check 3 (customer 403s, operator blocked from admin) | T-0 |
| AC-10 RUM | sessions per `?industry=` land in that industry's frontend; removal deletes it | ongoing → T+24 h |
| AC-11 global pool | one customer under two industries; account events tagged `global` | ongoing |
| AC-12 install credentials | pre-soak check 4 (printed once; foreign/default-secret tokens rejected) | T-0 |
| AC-13 password change/reset | pre-soak check 5 (+ reset script once) | T-0 |

## Findings log

Append every anomaly to `docs/demo-scripts/soak-results-<date>.md` with a
timestamp, the industry affected, and the AC it maps to. The soak passes when
all mapped ACs hold for the full 24 h with zero unexplained pod restarts.