#!/usr/bin/env python3
"""Phase 0 spike cleanup: remove the spike artifacts from the shared tenant/cluster.

Removes:
  1. k8s pod phase0-spike-58u0 (BusinessEvents emitter)
  2. OpenPipeline routing entry "Meridian — Phase0 Spike (58u0)" (shared routing object)
  3. OpenPipeline pipeline meridian-58u0-phase0-spike

Keeps:
  - request attribute "meridian.industry" (classic API) — it is the Phase 1 production
    mechanism; the provisioner upserts it by name. Delete manually via
    DELETE /api/config/v1/service/requestAttributes/{id} if ever wanted.

Token: read from the cluster secret (never hardcoded).
"""
import json
import subprocess
import sys
import urllib.request
import urllib.error

NS = "meridian-58u0"
ENV = "kyw96254"
APPS = f"https://{ENV}.apps.dynatrace.com"
BASE = APPS + "/platform/classic/environment-api/v2/settings"
PIPE_CUSTOM_ID = "meridian-58u0-phase0-spike"
ROUTING_DESC = "Meridian — Phase0 Spike (58u0)"


def get_token():
    r = subprocess.run(
        ["kubectl", "get", "secret", f"{NS}-dt-business-config", "-n", NS,
         "-o", "jsonpath={.data.platform-token}"],
        capture_output=True, text=True, check=True)
    import base64
    return base64.b64decode(r.stdout.strip()).decode().strip()


TOKEN = get_token()


def call(url, method="GET", body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + TOKEN)
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read(900).decode(errors="replace")


def main():
    # 1. test pod
    r = subprocess.run(["kubectl", "delete", "pod", "phase0-spike-58u0", "-n", NS,
                        "--ignore-not-found"], capture_output=True, text=True)
    print("pod:", (r.stdout or r.stderr).strip())

    # 2. routing entry
    st, body = call(BASE + "/objects?schemaIds=builtin:openpipeline.logs.routing&fields=objectId,value&pageSize=50")
    items = json.loads(body).get("items", []) if st == 200 else []
    removed = 0
    for it in items:
        v = it.get("value", {})
        entries = v.get("routingEntries", [])
        keep = [e for e in entries if e.get("description") != ROUTING_DESC]
        if len(keep) != len(entries):
            removed += len(entries) - len(keep)
            v["routingEntries"] = keep
            st2, body2 = call(BASE + "/objects/" + it["objectId"], "PUT", {"value": v})
            print(f"routing object {it['objectId'][:30]}…: PUT {st2} ({len(entries) - len(keep)} entry removed)")
    print("routing entries removed:", removed)

    # 3. spike pipeline
    st, body = call(BASE + "/objects?schemaIds=builtin:openpipeline.logs.pipelines&fields=objectId,value&pageSize=500")
    items = json.loads(body).get("items", []) if st == 200 else []
    for it in items:
        if it.get("value", {}).get("customId") == PIPE_CUSTOM_ID:
            st2, body2 = call(BASE + "/objects/" + it["objectId"], "DELETE")
            print(f"pipeline {PIPE_CUSTOM_ID}: DELETE {st2} {body2[:120]}")
            break
    else:
        print("pipeline not found (already gone?)")


if __name__ == "__main__":
    sys.exit(main())