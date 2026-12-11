#!/usr/bin/env python3
"""Phase 0 write probes: Filter Segment create + RUM frontend create.

Closes the scope-gated rows of FINDINGS.md:
  1. POST /platform/storage/filter-segments/v1/filter-segments
     (needs storage:filter-segments:write; isPublic=true also needs :share)
  2. POST /platform/rum/v1/frontends
     (needs rum:frontends:write)
  3. DELETE probes for both (storage:filter-segments:delete /
     rum:frontends:delete) — leaves artifacts in place if scope is missing.
  4. Empirical check: does applying a Filter Segment to query:execute also
     filter `user.events` (RUM) data? (plan coverage table, FR-3)

Key spike finding encoded here: the include `filter` field must be a
STRINGIFIED JSON AST (FilterField syntax tree), not a plain DQL string —
plain DQL yields HTTP 400 "filter ... malformed". Node shape mirrors the
example in the Dynatrace SDK docs (client-filter-segment-management).

Token source: the ACTIVE (non-commented) `platformToken` line in
helm/values-custom.yaml. The token value is NEVER printed — only its
length and sha256[:16] fingerprint. Response bodies are printed verbatim
(they contain no token material).

Usage:
  python3 write-probe.py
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

PROBE_SEGMENT_NAME = "meridian-58u0-phase0-write-probe"
PROBE_FRONTEND_NAME = "meridian-58u0-phase0-write-probe"


def read_active_token():
    """Return the single active (non-commented) platformToken value."""
    active = []
    for line in VALUES.open():
        if re.match(r"\s*platformToken\s*:", line):
            val = line.split(":", 1)[1].strip().strip('"').strip("'")
            val = val.split("#")[0].strip()  # strip trailing comment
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
    """Stringified JSON AST for `key = 'value'` — the shape the Filter
    Segments API requires for includes[].filter (node offsets mirror the
    Dynatrace SDK docs example)."""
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


def main():
    token = read_active_token()
    print(f"token: len={len(token)} sha256[:16]={hashlib.sha256(token.encode()).hexdigest()[:16]}")

    # --- read sanity with the new token ---
    st, body = call(SEGMENTS_URL, token=token)
    print(f"\n[read] GET filter-segments list: {st} "
          f"({len(json.loads(body).get('filterSegments', [])) if st == 200 else '?'} segments visible)")

    # --- write probe 1: Filter Segment create (AST filter, isPublic=true) ---
    seg_payload = {
        "name": PROBE_SEGMENT_NAME,
        "isPublic": True,
        "description": ("Phase 0 spike probe — verifies storage:filter-segments write/share "
                        "scopes on the rotated platform token (2026-12-11). Safe to delete."),
        "includes": [{"dataObject": "_all_data_object",
                      "filter": filter_ast("request_attribute.meridian.industry", "phase0a")}],
    }
    st, body = call(SEGMENTS_URL, method="POST", body=seg_payload, token=token)
    print(f"\n[write 1/2] POST filter-segments (isPublic=true, AST filter): {st}")
    print("  " + body[:700])
    seg_uid = None
    if st == 201:
        seg_uid = json.loads(body).get("uid")
    elif st == 403:
        seg_payload["isPublic"] = False
        st, body = call(SEGMENTS_URL, method="POST", body=seg_payload, token=token)
        print(f"[write 1/2 retry] POST filter-segments (isPublic=false): {st}")
        print("  " + body[:700])
        if st == 201:
            seg_uid = json.loads(body).get("uid")

    # --- write probe 2: RUM frontend create ---
    rum_payload = {
        "displayName": "Meridian Phase 0 Write Probe (58u0)",
        "frontendName": PROBE_FRONTEND_NAME,
        "type": "WEB_AGENTLESS",
        "enableRum": True,
    }
    st, body = call(RUM_FRONTENDS_URL, method="POST", body=rum_payload, token=token)
    print(f"\n[write 2/2] POST rum/v1/frontends (WEB_AGENTLESS): {st}")
    print("  " + body[:700])
    frontend_id = None
    if st == 201:
        frontend_id = json.loads(body).get("id")

    # --- RUM coverage check: does a filter segment apply to user.events? ---
    if seg_uid:
        base_q = {"query": "fetch user.events | limit 5", "maxResultRecords": 5,
                  "requestTimeoutMilliseconds": 30000}
        st, body = call(QUERY_URL, method="POST", body=base_q, token=token)
        n_plain = None
        if st == 200:
            recs = json.loads(body).get("result", {}).get("records", [])
            n_plain = len(recs)
        print(f"\n[coverage] user.events WITHOUT segment: {st} records={n_plain} "
              f"{'' if st == 200 else body[:200]}")
        q_seg = {"query": base_q["query"], "maxResultRecords": base_q["maxResultRecords"],
                 "requestTimeoutMilliseconds": base_q["requestTimeoutMilliseconds"],
                 "filterSegments": [{"id": seg_uid}]}
        st, body = call(QUERY_URL, method="POST", body=q_seg, token=token)
        n_seg = None
        if st == 200:
            recs = json.loads(body).get("result", {}).get("records", [])
            n_seg = len(recs)
        print(f"[coverage] user.events WITH segment {seg_uid}: {st} records={n_seg} "
              f"{'' if st == 200 else body[:300]}")
        time.sleep(1)

    # --- delete-scope probes ---
    if seg_uid:
        st, body = call(f"{SEGMENTS_URL}/{seg_uid}", method="DELETE", token=token)
        print(f"\n[delete] filter-segment {seg_uid}: {st} {body[:200]}")
    if frontend_id:
        st, body = call(f"{RUM_FRONTENDS_URL}/{frontend_id}", method="DELETE", token=token)
        print(f"[delete] rum frontend {frontend_id}: {st} {body[:200]}")

    return 0


if __name__ == "__main__":
    sys.exit(main())