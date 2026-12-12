#!/usr/bin/env python3
"""Phase 1 empirical probes — the three open questions from the epic plan.

Q1 (FR-2.3): can Filter Segment filter conditions match (a) the Kubernetes
   namespace and (b) the RUM frontend, on spans / logs / user events?
Q2 (FR-2.7): is there ANY list mechanism for RUM frontends (the collection
   GET is 405)? Prefix-based uninstall needs ids from somewhere.
Q3 (FR-2.9): how long after a RUM frontend delete can its frontendName be
   reused? (Phase 0 saw an immediate re-create rejected as "must be unique".)

Token source: the ACTIVE (non-commented) platformToken line in
helm/values-custom.yaml. The token value is NEVER printed — only its length
and sha256[:16] fingerprint. All probe artifacts are cleaned up at the end.

Usage: python3 probe_phase1.py 2>&1 | tee probe_output.log
"""
import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VALUES = ROOT / "helm" / "values-custom.yaml"
ENV = "kyw96254"
APPS = f"https://{ENV}.apps.dynatrace.com"
SEGMENTS_URL = APPS + "/platform/storage/filter-segments/v1/filter-segments"
RUM_FRONTENDS_URL = APPS + "/platform/rum/v1/frontends"
QUERY_URL = APPS + "/platform/storage/query/v1/query:execute"

RUN = time.strftime("%H%M%S")
PROBE_SEGMENT = f"meridian-58u0-phase1-probe-{RUN}"
PROBE_FRONTEND = f"meridian-58u0-phase1-probe-{RUN}"


def read_active_token():
    active = []
    for line in VALUES.open():
        if re.match(r"\s*platformToken\s*:", line):
            val = line.split(":", 1)[1].strip().strip('"').strip("'")
            val = val.split("#")[0].strip()
            if val:
                active.append(val)
    if len(active) != 1:
        sys.exit(f"expected exactly 1 active platformToken line in {VALUES}, found {len(active)}")
    return active[0]


def call(url, method="GET", body=None, token=None, timeout=60):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token)
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")
    except urllib.error.URLError as e:
        return 0, f"URLError: {e.reason}"


def filter_ast(key: str, value: str) -> str:
    """Stringified JSON AST for `key = 'value'` (Phase 0 shape)."""
    dql = f"{key} = '{value}'"
    ast = {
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
    }
    return json.dumps(ast, separators=(",", ":"))


def and_ast(*conditions):
    """Group(AND) over single-condition groups — conditions: list of (key, value)."""
    dql = " and ".join(f"{k} = '{v}'" for k, v in conditions)
    children = []
    # Offsets are cosmetic for the API (Phase 0 proved acceptance with the
    # minimal shape); keep them sequential anyway.
    pos = 0
    for key, value in conditions:
        seg_len = len(f"{key} = '{value}'")
        children.append({
            "type": "Statement",
            "range": {"from": pos, "to": pos + seg_len},
            "key": {"type": "Key", "textValue": key, "value": key,
                    "range": {"from": pos, "to": pos + len(key)}},
            "operator": {"type": "ComparisonOperator", "textValue": "=",
                         "value": "=", "range": {"from": pos + len(key) + 1, "to": pos + len(key) + 2}},
            "value": {"type": "String", "textValue": json.dumps(value),
                      "value": value, "range": {"from": pos + len(key) + 3, "to": pos + seg_len},
                      "isEscaped": True},
        })
        pos += seg_len + 5
    return json.dumps({
        "type": "Group",
        "range": {"from": 0, "to": len(dql)},
        "logicalOperator": "AND",
        "explicit": False,
        "children": children,
    }, separators=(",", ":"))


def run_query(token, query, segments=None, max_records=50):
    body = {"query": query, "maxResultRecords": max_records,
            "requestTimeoutMilliseconds": 30000}
    if segments:
        body["filterSegments"] = segments
    st, txt = call(QUERY_URL, method="POST", body=body, token=token, timeout=60)
    return st, txt


def main():
    token = read_active_token()
    print(f"token: len={len(token)} sha256[:16]={hashlib.sha256(token.encode()).hexdigest()[:16]}")
    print(f"env: {ENV}  run: {RUN}")

    results = {}

    # ---------------------------------------------------------------- Q1a
    print("\n=== Q1: segment filter conditions (namespace / RUM frontend) ===")

    # Field discovery: what does a span record actually carry?
    for ds in ("spans", "logs", "user.events"):
        st, txt = run_query(token, f"fetch {ds} | limit 2", max_records=2)
        print(f"\n[discover] fetch {ds}: HTTP {st}")
        if st == 200:
            try:
                recs = json.loads(txt)
                recs = recs.get("records", recs) if isinstance(recs, dict) else recs
                print(f"  records: {len(recs) if isinstance(recs, list) else '?'}")
                if isinstance(recs, list) and recs:
                    keys = sorted(recs[0].keys()) if isinstance(recs[0], dict) else []
                    interesting = [k for k in keys if re.search(r"namespace|industry|application|frontend|rum|service", k, re.I)]
                    print(f"  field count: {len(keys)}")
                    print(f"  interesting fields: {interesting[:25]}")
                    results[f"discover_{ds}"] = {"status": st, "fields": interesting[:40]}
                else:
                    results[f"discover_{ds}"] = {"status": st, "records": 0}
            except Exception as e:
                print(f"  parse error: {e}; body[:300]: {txt[:300]}")
                results[f"discover_{ds}"] = {"status": st, "error": str(e)}
        else:
            print(f"  body[:300]: {txt[:300]}")
            results[f"discover_{ds}"] = {"status": st, "body": txt[:300]}

    # Segment-creation acceptance for candidate condition fields (even if we
    # cannot match live data yet, acceptance tells us the filter grammar allows
    # the field).
    candidate_conditions = [
        ("k8s.namespace.name", "meridian-58u0"),
        ("namespace", "meridian-58u0"),
        ("application.id", "probe-app-id"),
        ("request_attribute.meridian.industry", "probe"),
    ]
    for key, value in candidate_conditions:
        payload = {
            "name": f"{PROBE_SEGMENT}-{re.sub(r'[^a-z0-9]', '-', key.lower())}",
            "isPublic": True,
            "description": "Phase 1 probe: condition acceptance for " + key,
            "includes": [{"dataObject": "_all_data_object", "filter": filter_ast(key, value)}],
        }
        st, txt = call(SEGMENTS_URL, method="POST", body=payload, token=token, timeout=60)
        print(f"\n[condition] create segment filtering `{key} = '{value}'`: HTTP {st}")
        print("  " + txt[:300])
        results[f"condition_{key}"] = {"status": st, "body": txt[:400]}
        seg_uid = None
        if st == 201:
            try:
                seg_uid = json.loads(txt).get("uid")
            except Exception:
                pass
            # Apply it to a matching query and see if the condition is enforced.
            st2, txt2 = run_query(token, "fetch spans | limit 5",
                                   segments=[{"id": seg_uid, "variables": []}])
            print(f"  apply to `fetch spans`: HTTP {st2} body[:200]: {txt2[:200]}")
            results[f"condition_{key}"]["apply_spans"] = {"status": st2}
        time.sleep(0.5)

    # Clean up the acceptance probe segments.
    st, txt = call(SEGMENTS_URL, token=token, timeout=60)
    if st == 200:
        try:
            segs = json.loads(txt).get("filterSegments", [])
            for s in segs:
                if s.get("name", "").startswith(PROBE_SEGMENT):
                    uid = s.get("uid") or s.get("id")
                    st_d, txt_d = call(SEGMENTS_URL + "/" + str(uid), method="DELETE", token=token, timeout=60)
                    print(f"[cleanup] delete probe segment {s.get('name')}: HTTP {st_d}")
        except Exception as e:
            print(f"[cleanup] segment list error: {e}")

    # ---------------------------------------------------------------- Q2
    print("\n=== Q2: RUM frontend list mechanism ===")
    probes = [
        ("GET  /platform/rum/v1/frontends", RUM_FRONTENDS_URL, "GET", None),
        ("GET  /platform/rum/v1/frontends/ (trailing)", RUM_FRONTENDS_URL + "/", "GET", None),
        ("POST /platform/rum/v1/frontends {} (schema probe)", RUM_FRONTENDS_URL, "POST", {}),
        ("GET  /platform/rum/v1/applications", APPS + "/platform/rum/v1/applications", "GET", None),
        ("GET  /platform/rum/v1/frontends/query", RUM_FRONTENDS_URL + "/query", "GET", None),
    ]
    for label, url, method, body in probes:
        st, txt = call(url, method=method, body=body, token=token, timeout=60)
        print(f"\n[Q2] {label}: HTTP {st}")
        print("  " + txt[:300])
        results["q2_" + re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")] = {"status": st, "body": txt[:400]}

    # ---------------------------------------------------------------- Q3
    print("\n=== Q3: frontendName reuse timing after delete ===")
    create_payload = {
        "displayName": f"Meridian Phase 1 Reuse Probe ({RUN})",
        "frontendName": PROBE_FRONTEND,
        "type": "WEB_AGENTLESS",
        "enableRum": True,
    }
    st, txt = call(RUM_FRONTENDS_URL, method="POST", body=create_payload, token=token, timeout=60)
    print(f"\n[Q3] create frontend {PROBE_FRONTEND}: HTTP {st}")
    frontend_id = None
    if st in (200, 201):
        try:
            frontend_id = json.loads(txt).get("id") or json.loads(txt).get("frontendId")
        except Exception:
            pass
        print(f"  id: {frontend_id}")
    else:
        print("  " + txt[:300])

    if frontend_id:
        # Read-by-id (also answers part of Q2: is there a GET-by-id?)
        st, txt = call(RUM_FRONTENDS_URL + "/" + str(frontend_id), token=token, timeout=60)
        print(f"[Q2+] GET /frontends/<id>: HTTP {st} body[:200]: {txt[:200]}")
        results["q2_get_by_id"] = {"status": st}

        st, txt = call(RUM_FRONTENDS_URL + "/" + str(frontend_id), method="DELETE", token=token, timeout=60)
        print(f"[Q3] delete frontend: HTTP {st}")
        t0 = time.time()
        reuse_ok_at = None
        attempt = 0
        while time.time() - t0 < 330:  # up to ~5.5 minutes
            attempt += 1
            st, txt = call(RUM_FRONTENDS_URL, method="POST", body=create_payload, token=token, timeout=60)
            elapsed = time.time() - t0
            print(f"[Q3] reuse attempt {attempt} at t+{elapsed:.1f}s: HTTP {st} {txt[:160]}")
            if st in (200, 201):
                reuse_ok_at = elapsed
                # Clean up the re-created frontend.
                try:
                    nid = json.loads(txt).get("id") or json.loads(txt).get("frontendId")
                except Exception:
                    nid = None
                if nid:
                    call(RUM_FRONTENDS_URL + "/" + str(nid), method="DELETE", token=token, timeout=60)
                break
            time.sleep(10)
        results["q3_reuse_ok_after_seconds"] = reuse_ok_at
        print(f"\n[Q3] RESULT: frontendName reusable after: {reuse_ok_at}s ({attempt} attempts)")
    else:
        print("[Q3] no frontend id — cannot probe reuse timing")
        results["q3"] = "skipped: create failed"

    print("\n=== done ===")
    print(json.dumps({k: v for k, v in results.items()}, indent=1, default=str)[:2000])


if __name__ == "__main__":
    main()
