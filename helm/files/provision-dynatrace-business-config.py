#!/usr/bin/env python3
"""Provision (or deprovision) Meridian Dynatrace business-observability config.

MULTI-TENANCY: every object this script creates is PER-INSTANCE so that many SEs
can run concurrent Meridian installs against the SAME shared tenant without
colliding. The per-instance hash (DT_INSTANCE_HASH, e.g. "a1b2") is folded into
the bizevent provider, the OpenPipeline customId/displayName, the Business Flow
title prefix, and the routing matcher (which keys on the instance's k8s namespace).

Provision (DT_ACTION=provision, the default) creates idempotently — safe to re-run
on every deploy:
  1. An OpenPipeline custom logs pipeline (customId = meridian-<hash>-business-events)
     that parses the `BusinessEvents` JSON log lines and extracts them as business
     events (`event.provider` = the per-instance provider, e.g. meridian-a1b2.<industry.id>,
     `event.type` = the business event type) with all correlation fields carried over.
  2. A routing entry that sends THIS instance's `BusinessEvents` logs (matched by
     k8s.namespace.name) into that pipeline — merged into the single shared
     logs-routing object, keyed by this instance's pipeline name so concurrent
     instances each own exactly one entry and never overwrite each other's.
  3. Five Business Flows (one per /analytics business process), titled
     "[Meridian <hash>] ...", wired to the extracted bizevents on one correlation id.

Deprovision (DT_ACTION=delete) removes ONLY this instance's objects — its pipeline,
its routing entry, and its five flows — leaving every other instance's objects (and
the shared routing object itself) intact. Used by the chart's pre-delete hook on
`helm uninstall` / scripts/teardown.sh.

Targets the Dynatrace Settings API via the modern platform endpoint with a
platform token. Matches existing objects by a stable per-instance key so re-runs
update in place rather than duplicating.

Env:
  DT_APPS_URL         e.g. https://<env>.apps.dynatrace.com   (required)
  DT_PLATFORM_TOKEN   dt0s16... with settings:objects:read/write, settings:schemas:read (required)
  DT_EVENT_PROVIDER   per-instance bizevent provider (default: derived from hash)
  DT_LOG_NAMESPACE    k8s namespace the services run in (default: meridian)
  DT_INSTANCE_HASH    short per-instance hash, e.g. "a1b2" (default: "" = legacy single-instance)
  DT_ACTION           provision | delete   (default: provision)
  DT_SCOPE            instance | industry   (default: instance). 'industry' runs the
                       per-industry path (FR-2): Business Flows + Filter Segment +
                       RUM frontend for ONE industry, named meridian(<hash>)-<id>.
  DT_INDUSTRY_ID      required with DT_SCOPE=industry (the config's industry.id).
  DT_INDUSTRY_CONFIG_URL  where the industry-scope Job fetches the uploaded
                       `industry:` block (demo-control-api's in-cluster
                       /internal/provisioning/industries/<id>/config). Preferred
                       over DT_INDUSTRY_CONFIG: a single env var is capped at
                       128 KiB by Linux, and uploads may be up to 2 MiB.
  DT_INDUSTRY_CONFIG  JSON of the uploaded `industry:` block — same entities shape
                       as DT_ENTITY_CONFIG, so flow derivation is reused verbatim.
  DT_RUM_FRONTEND_IDS comma-separated frontend ids to delete (DT_SCOPE=industry
                       delete path): RUM frontends cannot be listed (collection GET
                       is 405), so ids must come from the industry records.
  DT_ENTITY_CONFIG    JSON industry.entities block (generic-entity-engine initiative, Stage 5) --
                       the SAME payload entity-engine/movement-service read. Each entity type's
                       own Business Flow spec (steps/correlation/KPI) is DERIVED from its
                       states/transitions rather than hand-maintained here, and its
                       correlation id field (and any ref-field's target type's id) is added to
                       the extraction DQL automatically -- see derive_flow_specs_from_entity_config()
                       and _build_dql_script(). Verified against real Grail data (see
                       docs/regression-baseline-2026-07-23.md-style checks) that Dynatrace's
                       OpenPipeline fieldsAdd is a strict allowlist -- an un-added field is
                       silently dropped, never promoted to a bizevent attribute by
                       fieldExtraction:includeAll on its own -- so this generation step is load-
                       bearing, not cosmetic. Derived specs are UNIONED with the hand-written
                       FLOW_SPECS below (additive) so City/Airport's existing flows keep working
                       until their entity types are actually expressed via DT_ENTITY_CONFIG.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

APPS = os.environ["DT_APPS_URL"].rstrip("/")
TOKEN = os.environ["DT_PLATFORM_TOKEN"]
NAMESPACE = os.environ.get("DT_LOG_NAMESPACE", "meridian")
HASH = os.environ.get("DT_INSTANCE_HASH", "").strip()
ACTION = os.environ.get("DT_ACTION", "provision").strip().lower()
# FR-2.4: DT_SCOPE=industry runs the per-industry path (Business Flows + Filter
# Segment + RUM frontend for ONE industry, config passed as JSON env); the
# default 'instance' keeps today's install-time behaviour.
SCOPE = os.environ.get("DT_SCOPE", "instance").strip().lower()
INDUSTRY_ID = os.environ.get("DT_INDUSTRY_ID", "").strip()
# FR-2.5 (E2): where the industry-scope Job reports its outcome to
# demo-control-api. Captured at import time like every other setting, so the
# value survives env restoration in tests and never depends on call ordering.
RESULT_URL = os.environ.get("DT_RESULT_URL", "").strip()
# Review issue 1: demo-control-api's in-cluster base URL (e.g.
# http://demo-control-api:3001). When set, the instance-scope deprovision sweep
# collects RUM frontend ids from its /internal/provisioning/rum-frontends
# endpoint before the
# database goes away — frontends cannot be listed on the tenant side (405).
DEMO_CONTROL_URL = os.environ.get("DT_DEMO_CONTROL_URL", "").strip().rstrip("/")
# The industry-scope Job fetches its config from here (see the Env docs above).
INDUSTRY_CONFIG_URL = os.environ.get("DT_INDUSTRY_CONFIG_URL", "").strip()
CONFIG_FETCH_ATTEMPTS = int(os.environ.get("DT_CONFIG_FETCH_ATTEMPTS", "5"))
CONFIG_FETCH_RETRY_DELAY_S = int(os.environ.get("DT_CONFIG_FETCH_RETRY_DELAY_S", "5"))
# Probe 002 (2026-12-12, live tenant): the RUM frontend lifecycle has a ~20s
# Smartscape/indexing lag — DELETE right after CREATE 404s until the frontend
# is indexed, and a deleted frontendName stays occupied ("must be unique")
# for ~20s. These delays span that window; the unit tests set them to 0.
FRONTEND_DELETE_ATTEMPTS = int(os.environ.get("DT_FRONTEND_DELETE_ATTEMPTS", "4"))
FRONTEND_DELETE_RETRY_DELAY_S = int(os.environ.get("DT_FRONTEND_DELETE_RETRY_DELAY_S", "15"))
FRONTEND_REUSE_WAIT_S = int(os.environ.get("DT_FRONTEND_REUSE_WAIT_S", "25"))
# FR-7.6: fetching the agentless tag settings for a freshly created frontend can
# hit the same Smartscape indexing window as the delete path above; bounded
# attempts x delay, best-effort (an empty tag just means no runtime RUM agent).
RUM_TAG_FETCH_ATTEMPTS = int(os.environ.get("DT_RUM_TAG_FETCH_ATTEMPTS", "4"))
RUM_TAG_FETCH_RETRY_DELAY_S = int(os.environ.get("DT_RUM_TAG_FETCH_RETRY_DELAY_S", "15"))
# Review issue 4: cleanup DELETEs during industry deletion can hit transient
# 429/5xx — same bounded attempts x delay treatment as the frontend path above.
CLEANUP_DELETE_ATTEMPTS = int(os.environ.get("DT_CLEANUP_DELETE_ATTEMPTS", "4"))
CLEANUP_DELETE_RETRY_DELAY_S = int(os.environ.get("DT_CLEANUP_DELETE_RETRY_DELAY_S", "15"))
BASE = APPS + "/platform/classic/environment-api/v2/settings"


def _load_json_env(name):
    """Parse a JSON-object env var; empty/malformed => {} (fall back to defaults)."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except ValueError as e:
        print("WARN: %s is not valid JSON (%s) — ignoring" % (name, e))
        return {}


# Per-industry Dynatrace overrides (empty = no naming rules).
SERVICE_NAMES = _load_json_env("DT_SERVICE_NAMES")  # {k8s deployment name: service display name}
FLOW_LABELS = _load_json_env("DT_FLOW_LABELS")      # {flow key: Business Flow display name}
# DT_FLOWS can be either:
#   - Array of flow keys (backward compatible): ["service-request", "account-creation"]
#   - Array of full flow definitions: [{key, name, correlationID, kpiLabel, kpi, kpiCalculation, kpiEventName, steps}, ...]
FLOW_KEYS_OR_SPECS = _load_json_env("DT_FLOWS")      # [flow key | flow spec, ...]
ENTITY_CONFIG = _load_json_env("DT_ENTITY_CONFIG")  # {entity type id: {fields,states,transitions,...}}
# Industry scope: the uploaded config's `industry:` block as JSON (FR-2.4) —
# same entities shape as DT_ENTITY_CONFIG, so the derivation below is reused.
INDUSTRY_CONFIG = _load_json_env("DT_INDUSTRY_CONFIG")  # {industry block: {...entities...}}
FLOWS_CONFIG = _load_json_env("DT_FLOWS_CONFIG")      # {flow_id: {entityType, stages}}

# Per-instance identity. With a hash, every name carries it so concurrent installs
# on the shared tenant stay isolated; without one we keep the legacy single-instance
# names (backwards compatible).
# Helm always passes DT_EVENT_PROVIDER (meridian.dynatrace.eventProvider:
# "<release>.<industry.id>"); the fallback mirrors it from DT_INDUSTRY_ID.
_INDUSTRY_ID = os.environ.get("DT_INDUSTRY_ID", "").strip()
_BASE = "meridian-%s" % HASH if HASH else "meridian"
PROVIDER = os.environ.get("DT_EVENT_PROVIDER") or (
    "%s.%s" % (_BASE, _INDUSTRY_ID) if _INDUSTRY_ID else _BASE)
_SUFFIX = " (%s)" % HASH if HASH else ""
if HASH:
    FLOW_TITLE_PREFIX = "[Meridian %s] " % HASH
    PIPE_CUSTOM_ID = "meridian-%s-business-events" % HASH
else:
    # Shared-tenant marker even in the legacy case: flow titles are prefixed so
    # Meridian's flows are distinguishable from other teams' on the same tenant.
    FLOW_TITLE_PREFIX = "[Meridian] "
    PIPE_CUSTOM_ID = "meridian-business-events"
PIPE_NAME = "Meridian — Business Events" + _SUFFIX
# This instance's routing entry is keyed by its description (= PIPE_NAME). Also
# match the pre-rename "Meridian City — ..." name so an in-place upgrade replaces
# (and teardown removes) an entry written by an older chart instead of orphaning it.
OWN_ROUTING_DESCRIPTIONS = {PIPE_NAME, "Meridian City — Business Events" + _SUFFIX}

PIPELINE_SCHEMA = "builtin:openpipeline.logs.pipelines"
ROUTING_SCHEMA = "builtin:openpipeline.logs.routing"
FLOW_SCHEMA = "app:dynatrace.biz.flow:biz-flow-settings"
NAMING_SCHEMA = "builtin:naming.services"

# Stable namespace for deterministic step UUIDs (so re-runs produce identical ids).
# The hash is folded into the seed so two instances' flow objects never share step ids.
_NS = uuid.UUID("a1b2c3d4-e5f6-4000-8000-000000000001")
_SEED_PREFIX = (HASH + "/") if HASH else ""


def api(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + TOKEN)
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read().decode()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw


def platform_api(method, path, body=None):
    """Platform API (Grail filter-segments, RUM frontends) — a different base
    than the classic settings objects api() targets. Same bearer token."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(APPS + "/platform" + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + TOKEN)
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read().decode()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw


def platform_api_raw(method, path):
    """Like platform_api but returns the raw response body as text. The
    manual-insertion-tag endpoints answer 200 with content-type application/json
    yet the body is the raw <script> tag itself, not JSON (probe 2026-12-16),
    so json.loads would raise — this variant keeps the text."""
    req = urllib.request.Request(APPS + "/platform" + path, method=method)
    req.add_header("Authorization", "Bearer " + TOKEN)
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")
    except Exception as e:  # network-level failure — caller decides retry policy
        return 0, str(e)


def list_objects(schema):
    status, body = api("GET", "/objects?schemaIds=%s&fields=objectId,value&pageSize=500" % schema)
    if status != 200:
        sys.exit("FATAL: list %s failed: %s %s" % (schema, status, body))
    return body.get("items", [])


def _delete_with_retry(desc, do_delete):
    """do_delete() -> (status, body); DELETE is idempotent (404 = already gone).
    Review issue 4: mirrors _delete_frontend_with_retry — bounded attempts with a
    fixed delay, retrying only transient failures (408/429/5xx and transport
    errors). Returns True on success, False when attempts run out or the failure
    is permanent (4xx other than 408/429)."""
    attempts = max(1, CLEANUP_DELETE_ATTEMPTS)
    for attempt in range(1, attempts + 1):
        try:
            status, body = do_delete()
        except Exception as e:
            status, body = 0, str(e)
        if status in (200, 204, 404):
            return True
        if (status == 0 or status in (408, 429) or status >= 500) and attempt < attempts:
            print("  cleanup %s failed (%s) — retry %d/%d in %ds"
                  % (desc, status, attempt, attempts, CLEANUP_DELETE_RETRY_DELAY_S))
            time.sleep(CLEANUP_DELETE_RETRY_DELAY_S)
            continue
        print("  WARN: cleanup %s failed: %s %s" % (desc, status, body))
        return False


def _collect_frontend_ids():
    """Review issue 1: RUM frontends cannot be listed on the tenant side (the
    platform collection GET is 405 — spike 002 Q2), so demo-control-api's
    records are the only durable source of frontend ids. Collect them from its
    internal endpoint before `helm uninstall` takes the database away.
    Best-effort: any failure warns and yields [] — orphans are the pre-existing
    behavior, and the deprovision hook must never fail the uninstall."""
    if not DEMO_CONTROL_URL:
        return []
    try:
        req = urllib.request.Request(DEMO_CONTROL_URL + "/internal/provisioning/rum-frontends")
        with urllib.request.urlopen(req, timeout=10) as r:
            body = json.loads(r.read().decode() or "{}")
    except Exception as e:
        print("  WARN: frontend-id collection from demo-control-api failed: %s" % e)
        return []
    ids = []
    for item in body.get("items") or []:
        fid = (item.get("rum_frontend_id") or "").strip()
        if fid and fid not in ids:
            ids.append(fid)
    print("  collected %d RUM frontend id(s) from demo-control-api" % len(ids))
    return ids


def delete_object(schema, oid):
    # 200/204 = deleted; 404 = already gone (idempotent). Transient failures are
    # retried (review issue 4); a permanent failure is still fatal.
    if not _delete_with_retry("settings object %s/%s" % (schema.split(":")[-1], oid),
                              lambda: api("DELETE", "/objects/" + oid)):
        sys.exit("FATAL: delete %s %s failed" % (schema.split(":")[-1], oid))
    print("  deleted: %s -> %s" % (schema.split(":")[-1], oid))


def upsert(schema, value, matches):
    """Create or update a settings object; `matches(value)` finds an existing one."""
    existing = next((o for o in list_objects(schema) if matches(o["value"])), None)
    if existing:
        status, body = api("PUT", "/objects/" + existing["objectId"], {"value": value})
        action, oid = "updated", existing["objectId"]
    else:
        status, body = api("POST", "/objects",
                           [{"schemaId": schema, "scope": "environment", "value": value}])
        action = "created"
        oid = body[0]["objectId"] if isinstance(body, list) and body and "objectId" in body[0] else None
    if status not in (200, 201):
        sys.exit("FATAL: %s %s failed: %s %s" % (action, schema, status, body))
    print("  %s: %s -> %s" % (action, schema.split(":")[-1], oid))
    return oid


# --------------------------------------------------------------------------- #
# 1. OpenPipeline logs pipeline (parse + bizevent extraction)
# --------------------------------------------------------------------------- #
#: Hand-written correlation keys for flows not yet expressed via DT_ENTITY_CONFIG
#: (City's 5 + Airport's 2 + the generic-services backend's identity/journey ids).
#: Verified against live Grail data (2026-07-24) that OpenPipeline's fieldsAdd is a
#: strict allowlist: a JSON key inside `bizjson["event.type"] that is never named here stays
#: buried in `bizjson["event.type"], which is removed below, so fieldExtraction:includeAll
#: downstream never sees it -- e.g. `citizen.email` and `flight.gate` are present
#: in every raw log line but confirmed ABSENT from the resulting bizevent's fields
#: precisely because nothing here names them.
EXTRA_CORRELATION_KEYS = [k.strip() for k in os.environ.get("DT_EXTRA_CORRELATION_KEYS", "").split(",") if k.strip()]


def _entity_correlation_keys():
    """Every entity type's own fields (id, state, from_state, and all business fields),
    plus any ref-field's target type's <type>.id (so a linked entity's id -- e.g.
    an inspection's linked probe -- is also extractable), derived from DT_ENTITY_CONFIG.
    """
    keys = set()
    for entity_type, definition in ENTITY_CONFIG.items():
        # Core lifecycle fields emitted by EntityEventLogger
        keys.add("%s.id" % entity_type)
        keys.add("%s.state" % entity_type)
        keys.add("%s.from_state" % entity_type)
        
        # Business fields defined in the entity config
        for field_name, field_def in (definition.get("fields") or {}).items():
            keys.add("%s.%s" % (entity_type, field_name))
            # Also extract the ID of the target entity if this is a reference
            if field_def.get("type") == "ref" and field_def.get("entity"):
                keys.add("%s.id" % field_def["entity"])
    return keys


def _build_dql_script():
    keys = sorted(set(EXTRA_CORRELATION_KEYS) | _entity_correlation_keys())
    field_adds = ", ".join("`%s` = bizjson[`%s`]" % (k, k) for k in keys)
    return (
        'parse content, "JSON:bizjson"\n'
        "| fieldsAdd `meridian.event_type` = bizjson[`event.type`]\n"
        "| fieldsAdd %s\n"
        "| fieldsRemove bizjson"
    ) % field_adds


DQL_SCRIPT = _build_dql_script()


def pipeline_value():
    empty = lambda: {"processors": []}
    return {
        "metadataList": [],
        "customId": PIPE_CUSTOM_ID,
        "displayName": PIPE_NAME,
        "processing": {"processors": [{
            "id": "processor_meridian_parse",
            "type": "dql",
            "matcher": "true",
            "description": "Parse Meridian BusinessEvents JSON log content into fields",
            "enabled": True,
            "dql": {"script": DQL_SCRIPT},
        }]},
        "securityContext": empty(),
        "costAllocation": empty(),
        "productAllocation": empty(),
        "storage": empty(),
        "smartscapeNodeExtraction": empty(),
        "smartscapeEdgeExtraction": empty(),
        "metricExtraction": empty(),
        "davis": empty(),
        "dataExtraction": {"processors": [{
            "id": "processor_meridian_bizevent",
            "type": "bizevent",
            "matcher": "isNotNull(`meridian.event_type`)",
            "description": "Extract Meridian business events from parsed BusinessEvents logs",
            "enabled": True,
            "bizevent": {
                "eventType": {"type": "field", "field": {"sourceFieldName": "meridian.event_type"}},
                "eventProvider": {"type": "constant", "constant": PROVIDER},
                "fieldExtraction": {"type": "includeAll"},
            },
        }]},
    }


def routing_entry(pipeline_object_id):
    matcher = ('matchesValue(k8s.namespace.name, "%s") AND '
               'matchesPhrase(content, "\\"logger_name\\":\\"BusinessEvents\\"")' % NAMESPACE)
    return {
        "enabled": True,
        "pipelineType": "custom",
        "pipelineId": pipeline_object_id,
        "matcher": matcher,
        "description": PIPE_NAME,
    }


# --------------------------------------------------------------------------- #
# 2. Business Flows — one per /analytics business process
# --------------------------------------------------------------------------- #
# Each step is (name, happy_event_type[, [error_event_type, ...]]). The optional third
# element lists business-exception event types attached to that step as isError events, so
# the flow renders an error branch + conversion drop-off at that step. These error events
# are emitted only when an SE turns on the matching demo-control scenario (default off), so
# the happy-path funnels stay clean otherwise. No DQL/pipeline change is needed: every error
# event carries a correlation id already surfaced by DQL_SCRIPT (request.id / citizen.id /
# work_order.id / incident.id / cart.id / order.id / bill.id / flight.id / passenger.id) and
# auto-extracts as a bizevent via the includeAll + isNotNull(meridian.event_type) extraction.
FLOW_SPECS = []
# Legacy flows are currently disabled or moved to derived specs.
# City default flow set (used when DT_FLOWS is unset). Industry overlays (e.g. airport)
# pass DT_FLOWS to select a different subset; provision()'s stale-flow cleanup removes any
# of this instance's flows that drop out of the active set on an in-place upgrade.
DEFAULT_FLOW_KEYS = []


def _topo_walk(initial, states, transitions):
    """Reachable non-error states from `initial`, in first-visited order (BFS
    over declared transitions) -- the flow's step order. Error states are
    walked (so unreachable-from-error branches still get visited) but excluded
    from the returned step list; they're attached to their predecessor step
    instead (see _error_events_from).

    States marked externallyTriggered:true are appended after the BFS result:
    they are reachable but via a cross-entity effect (e.g. a work_order cascade
    driving its parent incident to "resolved"), so no transition declares them
    as a target within this entity type's own graph. They may be terminal (a
    closing kpi step) or non-terminal (a mid-flow stage another entity advances,
    e.g. trade_order.clearing). externallyTriggered isError states are skipped
    here and, having no local incoming transition, are not attached by
    _error_events_from either."""
    adjacency = {}
    for t in transitions:
        adjacency.setdefault(t.get("from"), []).append(t.get("to"))
    visited, seen, queue = [], set(), [initial]
    while queue:
        current = queue.pop(0)
        if current in seen or current not in states:
            continue
        seen.add(current)
        if not states[current].get("isError"):
            visited.append(current)
        queue.extend(adjacency.get(current, []))
    # Append externallyTriggered non-error states in declaration order (steps
    # with no incoming local transition: a mid-flow stage or the closing kpi step).
    for state_id, state_def in states.items():
        if state_def.get("externallyTriggered") and state_id not in seen and not state_def.get("isError"):
            visited.append(state_id)
    return visited


def _error_events_from(state_id, entity_type, states, transitions):
    return ["%s.%s" % (entity_type, t["to"]) for t in transitions
            if t.get("from") == state_id and states.get(t["to"], {}).get("isError")]


def derive_flow_specs_from_entity_config(entity_config=None):
    """One Business Flow spec per entity type in DT_ENTITY_CONFIG, structurally
    identical in shape to a hand-written FLOW_SPECS entry -- states/transitions/
    isKpi/isError fully describe a flow's steps/correlation/KPI, so nothing here
    is entity-type-specific. Skips any entity type with no `states`/`initial`
    (nothing to build a flow from)."""
    source = ENTITY_CONFIG if entity_config is None else entity_config
    specs = []
    for entity_type, definition in sorted(source.items()):
        states = definition.get("states") or {}
        transitions = definition.get("transitions") or []
        initial = definition.get("initial")
        if not states or not initial or initial not in states:
            continue
        ordered = _topo_walk(initial, states, transitions)
        if not ordered:
            continue

        # Use the LAST isKpi state (the terminal success step) as the flow
        # endpoint, not the first. The first isKpi state may be an intermediate
        # waypoint (e.g. service_request.in_progress, bill.outstanding, cart.placed)
        # whereas the flow's KPI metric should track completion.
        kpi_candidates = [s for s in ordered if states[s].get("isKpi")]
        kpi_state = kpi_candidates[-1] if kpi_candidates else ordered[-1]

        # Non-terminal states are always waypoints (sequential steps on the path to
        # completion). Terminal non-kpi states (abandoned, verified_only, ...) are
        # silent dropout points -- visible as drop-off in the funnel but not listed
        # as a step in their own right. The kpi_state is always included regardless.
        #
        # The old "has_outgoing" proxy is insufficient for externallyTriggered states
        # (e.g. incident.open has no outgoing transition in its own config but IS a
        # real intermediate waypoint resolved by a cross-entity effect).
        steps = []
        for state_id in ordered:
            is_non_terminal = not states[state_id].get("terminal")
            if not is_non_terminal and state_id != kpi_state:
                continue
            label = states[state_id].get("label", state_id)
            event_type = "%s.%s" % (entity_type, state_id)
            errors = _error_events_from(state_id, entity_type, states, transitions)
            steps.append((label, event_type, errors) if errors else (label, event_type))

        if not steps:
            continue

        display_name = definition.get("displayName", entity_type)

        # If the kpi_state declares a kpiField, aggregate it as a sum KPI
        # (e.g. bill.amount_cents, cart.total_cents). Otherwise count completions.
        kpi_field = states[kpi_state].get("kpiField")
        if kpi_field:
            kpi = "%s.%s" % (entity_type, kpi_field)
            kpi_calc = "sum"
            kpi_label = "%s total" % display_name
        else:
            kpi = "%s.id" % entity_type
            kpi_calc = "lastEvent"
            kpi_label = "%s completed" % display_name

        specs.append({
            "key": entity_type,
            "name": display_name,
            "correlationID": "%s.id" % entity_type,
            "kpiLabel": kpi_label,
            "kpi": kpi,
            "kpiCalculation": kpi_calc,
            "kpiEventName": "%s.%s" % (entity_type, kpi_state),
            "steps": steps,
        })
    return specs


# DT_FLOWS (FLOW_KEYS_OR_SPECS) supports two formats:
#   1. Array of flow keys (backward compatible): ["service-request", "account-creation"]
#   2. Array of full flow definitions: [{key, name, correlationID, ...steps, ...}]
# Format 2 lets a new industry define fully custom flows (steps/correlation/KPI)
# with zero code changes, alongside the legacy hand-written flows and every
# flow auto-derived from DT_ENTITY_CONFIG below.
def _flow_keys_from_env():
    if not FLOW_KEYS_OR_SPECS:
        return None
    first = FLOW_KEYS_OR_SPECS[0]
    if isinstance(first, dict) and "id" in first:
        return [s["id"] for s in FLOW_KEYS_OR_SPECS]
    return FLOW_KEYS_OR_SPECS


def _custom_flow_specs_from_env():
    if FLOW_KEYS_OR_SPECS and isinstance(FLOW_KEYS_OR_SPECS[0], dict) and "key" in FLOW_KEYS_OR_SPECS[0]:
        return FLOW_KEYS_OR_SPECS
    return []


_ACTIVE_KEYS = _flow_keys_from_env()

# Legacy hand-written flows (subset selected the existing way), every derived
# entity-type flow, and any fully custom flow specs passed via DT_FLOWS --
# unioned. A derived flow is active when DT_FLOWS is unset (a synthetic/new
# industry has no legacy default list to fall back to) or when its entity-type
# key is explicitly listed in DT_FLOWS (so a mixed deployment -- some legacy
# flows, some entity-config-derived ones, some fully custom -- can select
# precisely).
DERIVED_FLOW_SPECS = derive_flow_specs_from_entity_config()
_LEGACY_ACTIVE = []
for s in FLOW_SPECS:
    if s["key"] in (_ACTIVE_KEYS or DEFAULT_FLOW_KEYS):
        spec = s.copy()
        if isinstance(FLOW_KEYS_OR_SPECS, list):
            override = next((o for o in FLOW_KEYS_OR_SPECS if isinstance(o, dict) and o.get("id") == s["key"]), None)
            if override and "correlationID" in override:
                spec["correlationID"] = override["correlationID"]
        _LEGACY_ACTIVE.append(spec)

_DERIVED_ACTIVE = []
for s in DERIVED_FLOW_SPECS:
    if not _ACTIVE_KEYS or s["key"] in _ACTIVE_KEYS:
        spec = s.copy()
        if isinstance(FLOW_KEYS_OR_SPECS, list):
            override = next((o for o in FLOW_KEYS_OR_SPECS if isinstance(o, dict) and o.get("id") == s["key"]), None)
            if override and "correlationID" in override:
                spec["correlationID"] = override["correlationID"]
        _DERIVED_ACTIVE.append(spec)

_CUSTOM_ACTIVE = _custom_flow_specs_from_env()
ACTIVE_FLOW_SPECS = _LEGACY_ACTIVE + _DERIVED_ACTIVE + _CUSTOM_ACTIVE


def _event(event_type, is_error=False, provider=None):
    provider = PROVIDER if provider is None else provider
    return {"id": "provider:%s-event:%s" % (provider, event_type), "name": event_type,
            "provider": provider, "isError": is_error, "isDisabled": False}


def flow_value(spec, title_prefix=None, provider=None, seed_prefix=None):
    title_prefix = FLOW_TITLE_PREFIX if title_prefix is None else title_prefix
    provider = PROVIDER if provider is None else provider
    seed_prefix = _SEED_PREFIX if seed_prefix is None else seed_prefix
    steps, ids = [], []
    for i, step_spec in enumerate(spec.get("steps", [])):
        name, event_type = step_spec[0], step_spec[1]
        error_types = step_spec[2] if len(step_spec) > 2 else []
        sid = str(uuid.uuid5(_NS, seed_prefix + spec.get("key", "unknown") + "/" + name))
        ids.append(sid)
        events = [_event(event_type, provider=provider)] + [_event(et, is_error=True, provider=provider) for et in error_types]
        step = {"name": name, "id": sid, "events": events}
        if i == 0:
            step["isRoot"] = True
        steps.append(step)
    connections = [{"id": "%s__%s" % (a, b), "source": a, "target": b}
                   for a, b in zip(ids, ids[1:])]
    return {
        "name": title_prefix + FLOW_LABELS.get(spec.get("key", ""), spec.get("name", "Unknown Flow")), "version": 1, "steps": steps, "connections": connections,
        "correlationID": spec.get("correlationID", "unknown"), "analysisType": "conversion",
        "analysisCustomLabel": "Conversions", "isSmartscapeTopologyEnabled": False,
        "isDefaultQueryLimitIgnored": False, "kpiLabel": spec.get("kpiLabel", "Unknown KPI"),
        "kpi": spec.get("kpi", "unknown"), "kpiCalculation": spec.get("kpiCalculation", "lastEvent"),
        "kpiEvent": {"name": spec.get("kpiEventName", "unknown"), "provider": provider},
    }


# --------------------------------------------------------------------------- #
# 3. Service naming rules (Path A) — rename the service map per industry, each rule
#    scoped to THIS instance's namespace + deployment so other tenants' services on
#    the shared environment are never affected. Applies to OneAgent-detected services;
#    OTel services are renamed via OTEL_SERVICE_NAME instead. Resilient: any failure
#    warns and continues (the schema payload is tenant-verified at deploy) so it can
#    never abort the pipeline/routing/flows provisioned above.
# --------------------------------------------------------------------------- #
def _naming_rule_value(deployment, display_name):
    return {
        "enabled": True,
        "nameFormat": display_name,
        "rules": [{
            "conditions": [
                {"attribute": "k8s.namespace.name",
                 "comparisonInfo": {"type": "EQUALS", "value": NAMESPACE}},
                {"attribute": "k8s.deployment.name",
                 "comparisonInfo": {"type": "EQUALS", "value": deployment}},
            ],
        }],
    }


def _rule_targets(value, deployment=None):
    """True if the object has a rule scoped to our namespace (and deployment, if given)."""
    for rule in value.get("rules", []):
        conds = rule.get("conditions", [])
        ns_ok = any(c.get("attribute") == "k8s.namespace.name"
                    and c.get("comparisonInfo", {}).get("value") == NAMESPACE for c in conds)
        if not ns_ok:
            continue
        if deployment is None:
            return True
        if any(c.get("attribute") == "k8s.deployment.name"
               and c.get("comparisonInfo", {}).get("value") == deployment for c in conds):
            return True
    return False


def _list_naming():
    status, body = api("GET",
                       "/objects?schemaIds=%s&fields=objectId,value&pageSize=500" % NAMING_SCHEMA)
    if status != 200:
        raise RuntimeError("list %s -> %s %s" % (NAMING_SCHEMA, status, body))
    return body.get("items", [])


def provision_service_names():
    if not SERVICE_NAMES:
        return
    print("- Service naming rules (%d, namespace-scoped)" % len(SERVICE_NAMES))
    try:
        existing = _list_naming()
    except Exception as e:
        print("  WARN: cannot list naming rules (%s) — skipping" % e)
        return
    for deployment, display_name in SERVICE_NAMES.items():
        try:
            match = next((o for o in existing if _rule_targets(o["value"], deployment)), None)
            value = _naming_rule_value(deployment, display_name)
            if match:
                st, bd = api("PUT", "/objects/" + match["objectId"], {"value": value})
                act, oid = "updated", match["objectId"]
            else:
                st, bd = api("POST", "/objects",
                             [{"schemaId": NAMING_SCHEMA, "scope": "environment", "value": value}])
                act = "created"
                oid = bd[0]["objectId"] if isinstance(bd, list) and bd and "objectId" in bd[0] else None
            if st in (200, 201):
                print("  %s: %s -> %r" % (act, deployment, display_name))
            else:
                print("  WARN: naming rule for %s failed: %s %s" % (deployment, st, bd))
        except Exception as e:
            print("  WARN: naming rule for %s errored: %s" % (deployment, e))


def deprovision_service_names():
    print("- Service naming rules (remove this namespace's)")
    try:
        objs = _list_naming()
    except Exception as e:
        print("  WARN: cannot list naming rules (%s) — skipping" % e)
        return
    for o in objs:
        if _rule_targets(o["value"]):
            try:
                api("DELETE", "/objects/" + o["objectId"])
                print("  deleted naming rule -> %s" % o["objectId"])
            except Exception as e:
                print("  WARN: delete naming rule %s failed: %s" % (o["objectId"], e))


# --------------------------------------------------------------------------- #
def provision():
    print("Provisioning Meridian business observability "
          "(instance=%s, provider=%s, namespace=%s)" % (HASH or "(legacy)", PROVIDER, NAMESPACE))

    print("- OpenPipeline extraction pipeline")
    pipe_oid = upsert(PIPELINE_SCHEMA, pipeline_value(),
                      lambda v: v.get("customId") == PIPE_CUSTOM_ID)

    print("- Logs routing entry (merge into shared object)")
    routing = list_objects(ROUTING_SCHEMA)
    if not routing:
        print("  creating missing routing object")
        status, body = api("POST", "/objects", [{"schemaId": ROUTING_SCHEMA, "scope": "environment", "value": {"routingEntries": []}}])
        if status not in (200, 201) or not isinstance(body, list) or not body:
            sys.exit("FATAL: create routing failed: %s %s" % (status, body))
        robj = body[0]
        rvalue = robj.get("value", {}) if isinstance(robj, dict) else {}
    else:
        robj = routing[0]
        rvalue = robj.get("value", {}) if isinstance(robj, dict) else {}
    # Key this instance's entry by its (per-instance) pipeline name so concurrent
    # instances each own exactly one entry.
    entries = [e for e in rvalue.get("routingEntries", []) if e.get("description") not in OWN_ROUTING_DESCRIPTIONS]
    entries.append(routing_entry(pipe_oid))
    rvalue["routingEntries"] = entries
    status, body = api("PUT", "/objects/" + robj["objectId"], {"value": rvalue})
    if status != 200:
        sys.exit("FATAL: routing PUT failed: %s %s" % (status, body))
    print("  merged routing entry -> %s (%d total)" % (robj["objectId"], len(entries)))

    print("- Business Flows")
    wanted_names = set()
    for spec in ACTIVE_FLOW_SPECS:
        value = flow_value(spec)
        wanted_names.add(value["name"])
        upsert(FLOW_SCHEMA, value, lambda v, name=value["name"]: v.get("name") == name)
    # Clean up this instance's stale flows whose label changed (e.g. City -> Airport
    # on an in-place upgrade) so relabeling never leaves duplicates behind.
    for o in list_objects(FLOW_SCHEMA):
        nm = o["value"].get("name", "")
        if nm.startswith(FLOW_TITLE_PREFIX) and nm not in wanted_names:
            delete_object(FLOW_SCHEMA, o["objectId"])

    provision_service_names()

    print("Done.")


def deprovision():
    """Remove ONLY this instance's objects; leave other instances' intact."""
    print("Deprovisioning Meridian business observability "
          "(instance=%s, provider=%s, namespace=%s)" % (HASH or "(legacy)", PROVIDER, NAMESPACE))

    # 1. Drop this instance's routing entry from the shared routing object first
    #    (so it stops referencing the pipeline we are about to delete). Never delete
    #    the shared routing object itself — other instances have entries in it.
    print("- Logs routing entry (remove from shared object)")
    routing = list_objects(ROUTING_SCHEMA)
    if routing:
        robj = routing[0]
        rvalue = robj["value"]
        before = rvalue.get("routingEntries", [])
        entries = [e for e in before if e.get("description") not in OWN_ROUTING_DESCRIPTIONS]
        if len(entries) != len(before):
            rvalue["routingEntries"] = entries
            status, body = api("PUT", "/objects/" + robj["objectId"], {"value": rvalue})
            if status != 200:
                sys.exit("FATAL: routing PUT failed: %s %s" % (status, body))
            print("  removed routing entry -> %s (%d remain)" % (robj["objectId"], len(entries)))
        else:
            print("  no routing entry for this instance (already removed)")

    # 2. Delete this instance's OpenPipeline pipeline (matched by per-instance customId).
    print("- OpenPipeline extraction pipeline")
    for o in list_objects(PIPELINE_SCHEMA):
        if o["value"].get("customId") == PIPE_CUSTOM_ID:
            delete_object(PIPELINE_SCHEMA, o["objectId"])

    # 3. Delete this instance's five Business Flows (matched by per-instance title).
    print("- Business Flows")
    # Match any flow carrying this instance's prefix, so all our flows are removed
    # regardless of per-industry label changes across upgrades.
    for o in list_objects(FLOW_SCHEMA):
        if o["value"].get("name", "").startswith(FLOW_TITLE_PREFIX):
            delete_object(FLOW_SCHEMA, o["objectId"])

    deprovision_service_names()

    # FR-2.7/AC-8: industry-scoped objects for this instance's hash too,
    # matched by key (no database).
    deprovision_industry_objects()

    print("Done.")


# --------------------------------------------------------------------------- #
# 6. Industry scope (FR-2) — per-industry Business Flows, Filter Segment and
#    RUM frontend, run as Jobs that demo-control-api starts (FR-2.4). Every
#    object is named meridian(<hash>)-<industry_id>[-suffix] (FR-2.10) so an
#    industry's objects are findable and deletable by key without a database
#    (FR-2.7). The industry config arrives as DT_INDUSTRY_CONFIG JSON (the
#    uploaded `industry:` block; same entities shape as DT_ENTITY_CONFIG, so
#    the derivation is reused). Provider is meridian-<hash>.<industry_id>
#    (FR-2.1/FR-2.2) — the per-industry key flows are matched on.
# --------------------------------------------------------------------------- #
def _industry_flow_prefix():
    return "meridian(%s)-%s-" % (HASH, INDUSTRY_ID)


def _industry_object_name():
    return "meridian(%s)-%s" % (HASH, INDUSTRY_ID)


def _industry_provider():
    return "meridian-%s.%s" % (HASH, INDUSTRY_ID)


def build_filter_ast(key, value):
    """Stringified JSON AST for `key = 'value'` — the Filter Segments API
    requires the FilterField syntax tree, not DQL (plain DQL yields 400
    "malformed"). Shape mirrors the Phase 0 write probe / SDK docs."""
    dql = "%s = '%s'" % (key, value)
    return json.dumps({
        "type": "Group",
        "range": {"from": 0, "to": len(dql)},
        "logicalOperator": "AND",
        "explicit": False,
        "children": [{
            "type": "Statement",
            "range": {"from": 0, "to": len(dql)},
            "key": {"type": "Key", "textValue": key, "value": key,
                    "range": {"from": 0, "to": len(key)}},
            "operator": {"type": "ComparisonOperator", "textValue": "=",
                         "value": "=", "range": {"from": len(key) + 1, "to": len(key) + 2}},
            "value": {"type": "String", "textValue": json.dumps(value),
                      "value": value, "range": {"from": len(key) + 3, "to": len(dql)},
                      "isEscaped": True},
        }],
    }, separators=(",", ":"))


def industry_segment_filter():
    """The industry field under BOTH names it appears in: spans carry
    request_attribute.meridian.industry (OneAgent request attribute), logs and
    business events carry meridian.industry (pipeline fieldsAdd). A record
    carries exactly one of the two, so they are OR-combined; that OR group is
    AND-combined with this instance's k8s namespace so the same industry loaded
    by another SE on the shared tenant is excluded (FR-3). Spike 002 Q1 proved
    k8s.namespace.name is the namespace field on spans and logs and that literal
    conditions are enforced server-side. dataObject _all_data_object applies the
    whole tree to every data object."""
    def statement(key, value):
        return {
            "type": "Statement",
            "range": {"from": 0, "to": len(key) + 3},
            "key": {"type": "Key", "textValue": key, "value": key,
                    "range": {"from": 0, "to": len(key)}},
            "operator": {"type": "ComparisonOperator", "textValue": "=",
                         "value": "=", "range": {"from": len(key) + 1, "to": len(key) + 2}},
            "value": {"type": "String", "textValue": json.dumps(value),
                      "value": value, "range": {"from": len(key) + 3, "to": len(key) + 3},
                      "isEscaped": True},
        }
    industry_or = {
        "type": "Group",
        "range": {"from": 0, "to": 10},
        "logicalOperator": "OR",
        "explicit": False,
        "children": [statement("request_attribute.meridian.industry", INDUSTRY_ID),
                     statement("meridian.industry", INDUSTRY_ID)],
    }
    return json.dumps({
        "type": "Group",
        "range": {"from": 0, "to": 10},
        "logicalOperator": "AND",
        "explicit": False,
        "children": [industry_or, statement("k8s.namespace.name", NAMESPACE)],
    }, separators=(",", ":"))


def list_filter_segments():
    status, body = platform_api("GET", "/storage/filter-segments/v1/filter-segments")
    if status != 200:
        sys.exit("FATAL: list filter-segments failed: %s %s" % (status, body))
    return body.get("filterSegments", []) if isinstance(body, dict) else []


def provision_industry_segment():
    """FR-2.3: one shared Segment per industry, named meridian(<hash>)-<id>.
    Segment names are unique per environment, so re-running removes the old one
    first (create-or-recreate; the update endpoint is not confirmed — open
    question). Returns the segment name (reported to demo-control for the
    Admin table's Segment column, FR-1.7/FR-1.8)."""
    name = _industry_object_name()
    for existing in list_filter_segments():
        if existing.get("name") == name:
            uid = existing.get("uid") or existing.get("id")
            if not _delete_with_retry("stale filter segment %s" % uid,
                                      lambda u=uid: platform_api("DELETE", "/storage/filter-segments/v1/filter-segments/%s" % u)):
                sys.exit("FATAL: delete stale segment %s failed" % uid)
            print("  deleted stale segment %s (%s)" % (name, uid))
    payload = {
        "name": name,
        "isPublic": True,
        "description": "Meridian industry segment: %s (instance %s)" % (INDUSTRY_ID, HASH),
        "includes": [{"dataObject": "_all_data_object", "filter": industry_segment_filter()}],
    }
    status, body = platform_api("POST", "/storage/filter-segments/v1/filter-segments", payload)
    if status not in (200, 201):
        sys.exit("FATAL: create segment %s failed: %s %s" % (name, status, body))
    uid = body.get("uid") if isinstance(body, dict) else None
    print("  created segment %s%s" % (name, (" -> " + str(uid)) if uid else ""))
    return name


def provision_industry_rum_frontend():
    """FR-2.9: one agentless RUM frontend per industry, named
    meridian(<hash>)-<id>. frontendName must be unique across the environment;
    probe 002 established the unique-violation 400 is the transient post-delete
    reuse window (~20s), so a single wait-and-retry spans it. A POST under an
    established frontendName is an upsert (same id back), so replace-uploads
    never hit the 400 path."""
    frontend_name = _industry_object_name()
    payload = {
        "displayName": "Meridian %s %s" % (HASH, INDUSTRY_ID),
        "frontendName": frontend_name,
        "type": "WEB_AGENTLESS",
        "enableRum": True,
    }
    status, body = None, None
    for attempt in (1, 2):
        status, body = platform_api("POST", "/rum/v1/frontends", payload)
        if status in (200, 201):
            fid = None
            if isinstance(body, dict):
                fid = body.get("frontendId") or body.get("id") or body.get("entityId")
            print("  created RUM frontend %s%s" % (frontend_name, (" -> " + str(fid)) if fid else ""))
            return fid
        if status == 400 and attempt == 1:
            # Probe 002: the unique-violation 400 is the post-delete reuse
            # window (~20s) — wait it out and retry once. (A POST under an
            # ESTABLISHED frontendName is an upsert returning the same id, so
            # replace-uploads never hit this path.)
            print("  RUM frontend %s name still occupied (400 unique) — waiting %ds for the reuse window"
                  % (frontend_name, FRONTEND_REUSE_WAIT_S))
            time.sleep(FRONTEND_REUSE_WAIT_S)
            continue
        break
    if status == 400:
        print("  WARN: RUM frontend %s already exists (frontendName must be unique) — keeping the existing one" % frontend_name)
    else:
        print("  WARN: RUM frontend create %s failed: %s %s" % (frontend_name, status, body))
    return None


def _fetch_rum_tag(fid):
    """FR-7.6: fetch the agentless tag settings for a frontend right after it
    exists. The platform manual-insertion-tag endpoint answers 200 with the raw
    <script> tag as the body (content-type application/json is a lie — the body
    is not JSON, hence platform_api_raw). Smartscape indexing lag can 404 a
    just-created frontend id, so retries span the window; best-effort — an empty
    tag simply means the portal renders without a RUM agent until the next
    provision. Returns the tag text (stripped) or "" when unavailable."""
    if not fid:
        return ""
    attempts = max(1, RUM_TAG_FETCH_ATTEMPTS)
    path = "/rum/v1/manualInsertionTags/javaScriptTag/%s" % fid
    last = None
    for attempt in range(1, attempts + 1):
        status, body = platform_api_raw("GET", path)
        if status == 200 and isinstance(body, str) and body.strip():
            return body.strip()
        last = ("HTTP %s" % status) if status else str(body)
        if attempt < attempts and RUM_TAG_FETCH_RETRY_DELAY_S > 0:
            time.sleep(RUM_TAG_FETCH_RETRY_DELAY_S)
    print("  WARN: RUM tag fetch for %s failed after %d attempt(s) (%s) — reporting empty tag"
          % (fid, attempts, last))
    return ""


def _delete_frontend_with_retry(fid):
    """DELETE /rum/v1/frontends/<id> with retries. Probe 002: a frontend
    deleted within the Smartscape indexing window 404s until it is indexed
    (~20s); an already-gone id answers 204 (the delete is idempotent).
    Without the retry, an uninstall right after creation would orphan it."""
    for attempt in range(1, FRONTEND_DELETE_ATTEMPTS + 1):
        status, body = platform_api("DELETE", "/rum/v1/frontends/%s" % fid)
        if status in (200, 204):
            print("  deleted RUM frontend %s" % fid)
            return True
        if status == 404 and attempt < FRONTEND_DELETE_ATTEMPTS:
            print("  RUM frontend %s not yet indexed (404) — retry %d/%d in %ds"
                  % (fid, attempt, FRONTEND_DELETE_ATTEMPTS, FRONTEND_DELETE_RETRY_DELAY_S))
            time.sleep(FRONTEND_DELETE_RETRY_DELAY_S)
            continue
        print("  WARN: delete RUM frontend %s failed: %s %s" % (fid, status, body))
        return False


def deprovision_industry_objects():
    """Remove industry-scoped objects by key — no database (FR-2.7). With
    DT_INDUSTRY_ID set: only that industry (flows matched on their exact
    per-industry provider AND the FR-2.10 name prefix, so neither a slug that
    is a prefix of another slug — 'airport' vs 'airport-x' — nor the
    instance-scope legacy flows sharing the provider when the ids coincide can
    be over-deleted). Unset (the instance uninstall sweep): every industry
    object of this instance's hash."""
    removed_flows = 0
    for o in list_objects(FLOW_SCHEMA):
        value = o.get("value") or {}
        nm = value.get("name", "")
        if INDUSTRY_ID:
            match = ((value.get("kpiEvent") or {}).get("provider") == _industry_provider()
                     and nm.startswith(_industry_flow_prefix()))
        else:
            match = nm.startswith("meridian(%s)-" % HASH)
        if match:
            delete_object(FLOW_SCHEMA, o["objectId"])
            removed_flows += 1
    print("  removed %d industry Business Flow(s)" % removed_flows)

    removed_segs = 0
    for s in list_filter_segments():
        nm = s.get("name", "")
        if INDUSTRY_ID:
            match = nm == _industry_object_name()
        else:
            match = nm.startswith("meridian(%s)-" % HASH)
        if match:
            uid = s.get("uid") or s.get("id")
            if _delete_with_retry("filter segment %s" % uid,
                                  lambda u=uid: platform_api("DELETE", "/storage/filter-segments/v1/filter-segments/%s" % u)):
                removed_segs += 1
    print("  removed %d Filter Segment(s)" % removed_segs)

    # RUM frontends cannot be listed (the collection GET is 405 — Phase 0), so
    # their ids must be supplied (DT_RUM_FRONTEND_IDS, comma-separated); the
    # industry records hold them. Review issue 1: when none are supplied on an
    # instance-scope teardown, collect them from demo-control-api's records
    # before its database goes away (industry scope never collects — that would
    # delete other industries' frontends; its ids come from the DELETE route).
    ids = [x.strip() for x in os.environ.get("DT_RUM_FRONTEND_IDS", "").split(",") if x.strip()]
    if not ids and not INDUSTRY_ID:
        ids = _collect_frontend_ids()
    for fid in ids:
        _delete_frontend_with_retry(fid)
    if not ids:
        print("  WARN: no RUM frontend ids available — frontends for this scope may remain")


def _report_result(payload):
    """FR-2.5: best-effort structured report to demo-control-api's internal
    result endpoint (RESULT_URL, captured at import time). Never fatal: the
    Job's stdout log is the fallback record — demo-control-api also polls the
    Job itself."""
    if not RESULT_URL:
        return
    try:
        data = json.dumps(payload).encode()
        req = urllib.request.Request(RESULT_URL, data=data, method="POST")
        req.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(req, timeout=10) as r:
            r.read()
        print("  reported result -> %s" % RESULT_URL)
    except Exception as e:
        print("  WARN: result report failed: %s" % e)


def _load_industry_config():
    """The uploaded industry block: fetched from DT_INDUSTRY_CONFIG_URL when
    set (no size limit — a single env var tops out at 128 KiB), else the
    DT_INDUSTRY_CONFIG env JSON. A fetch that never succeeds is fatal: flows
    derived from an empty config would delete every existing flow of this
    industry as "stale"."""
    if not INDUSTRY_CONFIG_URL:
        return INDUSTRY_CONFIG
    last = None
    for attempt in range(1, max(1, CONFIG_FETCH_ATTEMPTS) + 1):
        try:
            with urllib.request.urlopen(urllib.request.Request(INDUSTRY_CONFIG_URL), timeout=15) as r:
                body = json.loads(r.read().decode() or "{}")
            if not isinstance(body, dict) or not body:
                sys.exit("FATAL: industry config from %s is empty" % INDUSTRY_CONFIG_URL)
            print("  fetched industry config from demo-control-api")
            return body
        except urllib.error.HTTPError as e:
            if 400 <= e.code < 500:
                # 404: removed or being removed since the Job was created.
                sys.exit("FATAL: industry config fetch refused: HTTP %s" % e.code)
            last = "HTTP %s" % e.code
        except Exception as e:  # connection refused / timeout
            last = str(e)
        if attempt < CONFIG_FETCH_ATTEMPTS:
            print("  industry config fetch failed (%s) — retry %d/%d in %ds"
                  % (last, attempt, CONFIG_FETCH_ATTEMPTS, CONFIG_FETCH_RETRY_DELAY_S))
            time.sleep(CONFIG_FETCH_RETRY_DELAY_S)
    sys.exit("FATAL: industry config fetch failed: %s" % last)


def provision_industry():
    if not INDUSTRY_ID:
        sys.exit("FATAL: DT_SCOPE=industry requires DT_INDUSTRY_ID")
    if not HASH:
        sys.exit("FATAL: DT_SCOPE=industry requires DT_INSTANCE_HASH")
    provider = _industry_provider()
    print("Provisioning industry scope (industry=%s, instance=%s, provider=%s)"
          % (INDUSTRY_ID, HASH, provider))
    entity_config = _load_industry_config().get("entities") or {}
    specs = derive_flow_specs_from_entity_config(entity_config)
    title_prefix = _industry_flow_prefix()
    seed_prefix = "%s/%s/" % (HASH, INDUSTRY_ID)
    wanted = set()
    for spec in specs:
        value = flow_value(spec, title_prefix=title_prefix, provider=provider, seed_prefix=seed_prefix)
        wanted.add(value["name"])
        upsert(FLOW_SCHEMA, value, lambda v, name=value["name"]: v.get("name") == name)
    # FR-2.6: drop this industry's stale flows (relabelled/removed entities).
    # Matched on the per-industry provider AND the FR-2.10 name prefix: the
    # provider alone is not unique — when this industry's id equals the Helm
    # built-in industry's id (the bootstrap hook uploads that very block), the
    # instance-scope legacy flows "[Meridian <hash>] ..." carry the identical
    # provider, and a provider-only match would delete them on every upgrade
    # (review issue 2). The name prefix is what marks a flow as industry scope.
    industry_prefix = _industry_flow_prefix()
    for o in list_objects(FLOW_SCHEMA):
        value = o.get("value") or {}
        if ((value.get("kpiEvent") or {}).get("provider") == provider
                and value.get("name", "").startswith(industry_prefix)
                and value.get("name") not in wanted):
            delete_object(FLOW_SCHEMA, o["objectId"])
    segment_name = provision_industry_segment()
    rum_frontend_id = provision_industry_rum_frontend()
    # FR-7.6: capture the agentless tag settings while the frontend is fresh so
    # they ride the result report -> demo-control store -> config feed -> gateway
    # browser config, and the portal loads its RUM agent at runtime.
    rum_tag = _fetch_rum_tag(rum_frontend_id)
    _report_result({
        "status": "active",
        "industry_id": INDUSTRY_ID,
        "rum_frontend_id": rum_frontend_id or "",
        "rum_tag": rum_tag,
        # FR-1.7/FR-1.8: the Admin table's Segment column (with copy button).
        "segment_name": segment_name,
        "log_tail": "industry scope provisioned (flows=%d, segment created)" % len(wanted),
    })
    print("Done.")


def deprovision_industry():
    if not INDUSTRY_ID:
        sys.exit("FATAL: DT_SCOPE=industry requires DT_INDUSTRY_ID")
    print("Deprovisioning industry scope (industry=%s, instance=%s)" % (INDUSTRY_ID, HASH))
    deprovision_industry_objects()
    print("Done.")


def main():
    if SCOPE not in ("instance", "industry"):
        sys.exit("FATAL: unknown DT_SCOPE=%r (expected instance|industry)" % SCOPE)
    if SCOPE == "industry":
        if ACTION == "delete":
            deprovision_industry()
        elif ACTION == "provision":
            provision_industry()
        else:
            sys.exit("FATAL: unknown DT_ACTION=%r (expected provision|delete)" % ACTION)
        return
    if ACTION == "delete":
        deprovision()
    elif ACTION == "provision":
        provision()
    else:
        sys.exit("FATAL: unknown DT_ACTION=%r (expected provision|delete)" % ACTION)


if __name__ == "__main__":
    main()