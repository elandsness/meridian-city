#!/usr/bin/env python3
"""Phase 0 spike P0-A traffic generator.

Sends requests to the api-gateway with an X-Meridian-Industry header so the
OneAgent request attribute rule (meridian.industry, REQUEST_HEADER capture,
scoped to the api-gateway process group) captures it on request root spans.

Run from inside the cluster, e.g.:
  kubectl exec -n meridian-58u0 deploy/ai-service -- python3 - < traffic-gen.py

The RA rule must exist first (POST /api/config/v1/service/requestAttributes).
Give OneAgent config propagation a few minutes before the first batch.
"""
import json
import sys
import time
import urllib.request
import urllib.error

GATEWAY = "http://api-gateway:3000"
PATH = "/api/v1/industries"  # any gateway path works; 404 is fine for capture
VALUES = ["phase0a", "phase0b", None]  # None = control (no header)
PER_VALUE = int(sys.argv[1]) if len(sys.argv) > 1 else 30
DELAY = float(sys.argv[2]) if len(sys.argv) > 2 else 1.0

counts = {}
for value in VALUES:
    ok = 0
    for i in range(PER_VALUE):
        req = urllib.request.Request(GATEWAY + PATH)
        if value:
            req.add_header("X-Meridian-Industry", value)
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                r.read(64)
            ok += 1
        except urllib.error.HTTPError:
            ok += 1  # 4xx/5xx still reaches OneAgent and is captured
        except Exception:
            pass
        time.sleep(DELAY)
    counts[value or "(none)"] = ok
print(json.dumps(counts))