#!/usr/bin/env python3
"""Phase 1 follow-up probes — resolve what probe_phase1.py left ambiguous.

A. Q1 enforcement control + field discovery (result.records parsing):
   - non-matching namespace condition must yield 0 records (proves the
     records in the matching case came from enforcement, not absence).
   - discover the real field names on spans / logs / user.events.
B. Q3 delete semantics: create -> delete -> delete again -> recreate, with
   delays; plus the upsert hypothesis (create same frontendName twice, no
   delete in between — same id or a second object?).
C. Q2 is settled by probe 1 (no list mechanism: collection GET 405, per-id
   GET 405, /applications 404) — re-confirmed here only as a sanity row.

Token: never printed; only length + sha256[:16] fingerprint.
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


def read_active_token():
    active = []
    for line in VALUES.open():
        if re.match(r"\s*platformToken\s*:", line):
            val = line.split(":", 1)[1].strip().strip('"').strip("'")
            val = val.split("#")[0].strip()
            if val:
                active.append(val)
    if len(active) != 1:
        sys.exit(f"expected exactly 1 active platformToken line, found {len(active)}")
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


def run_query(token, query, segments=None, max_records=50):
    body = {"query": query, "maxResultRecords": max_records,
            "requestTimeoutMilliseconds": 30000}
    if segments:
        body["filterSegments"] = segments
    st, txt = call(QUERY_URL, method="POST", body=body, token=token, timeout=90)
    return st, txt


def records_of(txt):
    try:
        doc = json.loads(txt)
        res = doc.get("result") if isinstance(doc, dict) else None
        recs = res.get("records") if isinstance(res, dict) else None
        return recs if isinstance(recs, list) else None
    except Exception:
        return None


def main():
    token = read_active_token()
    print(f"token: len={len(token)} sha256[:16]={hashlib.sha256(token.encode()).hexdigest()[:16]}")

    # ------------------------------------------------ A. discovery + control
    print("\n=== A. field discovery (result.records parsing) ===")
    for ds in ("spans", "logs", "user.events"):
        st, txt = run_query(token, f"fetch {ds} | limit 3", max_records=3)
        recs = records_of(txt)
        print(f"\n[discover] fetch {ds}: HTTP {st}, records parsed: {len(recs) if recs is not None else 'n/a'}")
        if recs:
            keys = sorted(recs[0].keys())
            interesting = [k for k in keys if re.search(r"namespace|industry|application|frontend|rum|service|container|pod|k8s", k, re.I)]
            print(f"  total fields: {len(keys)}")
            print(f"  interesting: {interesting}")
        else:
            print(f"  body[:200]: {txt[:200]}")

    print("\n=== A2. enforcement control (non-matching condition must yield 0) ===")
    for key, value in [("k8s.namespace.name", "no-such-namespace-xyz"),
                       ("k8s.namespace.name", "meridian-58u0")]:
        name = f"meridian-58u0-phase1-ctl-{RUN}"
        payload = {
            "name": f"{name}-{re.sub(r'[^a-z0-9]+', '-', value.lower())}",
            "isPublic": True,
            "description": "Phase 1 control probe",
            "includes": [{"dataObject": "_all_data_object", "filter": filter_ast(key, value)}],
        }
        st, txt = call(SEGMENTS_URL, method="POST", body=payload, token=token, timeout=60)
        uid = None
        if st == 201:
            uid = json.loads(txt).get("uid")
        st2, txt2 = run_query(token, "fetch spans | limit 5", segments=[{"id": uid, "variables": []}]) if uid else (0, "")
        recs = records_of(txt2)
        print(f"condition {key} = {value}: create {st}, apply spans -> {len(recs) if recs is not None else 'n/a'} records")
        if uid:
            st_d, txt_d = call(SEGMENTS_URL + "/" + uid, method="DELETE", token=token, timeout=60)
            print(f"  cleanup delete segment: HTTP {st_d}")

    # ------------------------------------------------ B. Q3 delete semantics
    print("\n=== B. Q3: frontend delete/recreate semantics ===")
    fname = f"meridian-58u0-phase1-q3-{RUN}"

    def create(tag):
        payload = {"displayName": f"Phase1 Q3 {tag} ({RUN})", "frontendName": fname,
                   "type": "WEB_AGENTLESS", "enableRum": True}
        st, txt = call(RUM_FRONTENDS_URL, method="POST", body=payload, token=token, timeout=60)
        fid = None
        if st in (200, 201):
            try:
                fid = json.loads(txt).get("id")
            except Exception:
                pass
        print(f"[create {tag}] HTTP {st} id={fid} {'' if st in (200,201) else txt[:160]}")
        return st, fid

    # B1: upsert hypothesis — create twice, no delete between.
    st1, id1 = create("first")
    time.sleep(2)
    st2, id2 = create("second-no-delete")
    print(f"B1 same-id upsert? id1={id1} id2={id2} -> {'YES (same id)' if id1 and id1 == id2 else 'NO / different'}")

    # B2: delete semantics — delete, then delete again, then recreate.
    if id1:
        st_d1, txt_d1 = call(RUM_FRONTENDS_URL + "/" + str(id1), method="DELETE", token=token, timeout=60)
        print(f"B2 delete #1: HTTP {st_d1} {txt_d1[:120]}")
        time.sleep(3)
        st_d2, txt_d2 = call(RUM_FRONTENDS_URL + "/" + str(id1), method="DELETE", token=token, timeout=60)
        print(f"B2 delete #2 (same id): HTTP {st_d2} {txt_d2[:120]}")
        time.sleep(5)
        st3, id3 = create("after-delete")
        print(f"B2 recreate after delete: HTTP {st3} id={id3} same-as-before={id3 == id1 if id1 else 'n/a'}")
        # B3: if a frontend exists now, clean it up.
        if id3 or id1:
            target = id3 or id1
            st_dc, _ = call(RUM_FRONTENDS_URL + "/" + str(target), method="DELETE", token=token, timeout=60)
            print(f"B3 cleanup delete {target}: HTTP {st_dc}")
            time.sleep(2)
            st_dc2, _ = call(RUM_FRONTENDS_URL + "/" + str(target), method="DELETE", token=token, timeout=60)
            print(f"B3 cleanup delete again: HTTP {st_dc2}")

    # ------------------------------------------------ C. Q2 sanity
    print("\n=== C. Q2 sanity: no list mechanism ===")
    for label, url, method in [
        ("collection GET", RUM_FRONTENDS_URL, "GET"),
        ("by-id GET", RUM_FRONTENDS_URL + "/FRONTEND-0000000000000000", "GET"),
    ]:
        st, txt = call(url, method=method, token=token, timeout=60)
        print(f"[Q2] {label}: HTTP {st} {txt[:120]}")

    print("\n=== done ===")


if __name__ == "__main__":
    main()
