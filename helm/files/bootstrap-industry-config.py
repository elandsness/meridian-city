#!/usr/bin/env python3
"""FR-2.8: install/upgrade bootstrap — load the deployed industry overlay into
demo-control-api as the instance's industry config.

Runs as a post-install,post-upgrade Helm hook Job (industry-bootstrap-job.yaml).
It self-signs a short-lived admin JWT with the per-install signing secret
(BOOTSTRAP_JWT_SECRET, mounted via secretKeyRef — the same Secret the gateway
and demo-control-api verify against) and POSTs the overlay YAML raw to
demo-control's upload endpoint:

    POST {BOOTSTRAP_URL}/api/v1/industries   (Content-Type: text/yaml)

Server semantics do the rest (FR-1.5/FR-1.9): the first config ever loaded
becomes the default; an upgrade re-loads the deployed overlay as an in-place
replace that never moves the default flag. A successful upload fires the
industry-scope provisioning Job (FR-2.4) — this script's work ends at a 2xx.

Failure policy: 4xx is the overlay's problem — fail loudly, no retry (AC-2).
5xx / connection errors mean demo-control-api is still starting (install races
the Deployment) — retry until BOOTSTRAP_TIMEOUT_S, then fail.

Stdlib only: HS256 signing is hmac+hashlib+base64. The JWT is never printed.
"""
import base64
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request

URL = os.environ.get("BOOTSTRAP_URL", "").rstrip("/")
SECRET = os.environ.get("BOOTSTRAP_JWT_SECRET", "")
INDUSTRY_FILE = os.environ.get("BOOTSTRAP_INDUSTRY_FILE", "/config/industry.yaml")
TIMEOUT_S = int(os.environ.get("BOOTSTRAP_TIMEOUT_S", "300"))
RETRY_S = float(os.environ.get("BOOTSTRAP_RETRY_S", "5"))


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def sign_admin_jwt(secret: str, ttl_s: int = 300) -> str:
    """HS256 bootstrap JWT. The hook cannot know the admin session version
    (FR-9.7 — it lives in the database), so demo-control-api accepts this token
    only as purpose=helm-bootstrap, on the upload route alone, and only with a
    lifetime of at most 600 s (routes/industries.js requireAdmin)."""
    header = _b64(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    now = int(time.time())
    payload = _b64(json.dumps(
        {"sub": "helm-bootstrap", "role": "admin", "purpose": "helm-bootstrap",
         "iat": now, "exp": now + ttl_s},
        separators=(",", ":"),
    ).encode())
    signing_input = f"{header}.{payload}".encode()
    sig = _b64(hmac.new(secret.encode(), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def main() -> int:
    if not URL or not SECRET:
        print("FATAL: BOOTSTRAP_URL and BOOTSTRAP_JWT_SECRET are required")
        return 1
    try:
        with open(INDUSTRY_FILE, encoding="utf-8") as f:
            overlay = f.read()
    except OSError as e:
        print(f"FATAL: cannot read {INDUSTRY_FILE}: {e}")
        return 1
    if not overlay.strip():
        print("FATAL: industry overlay is empty")
        return 1

    deadline = time.time() + TIMEOUT_S
    attempt = 0
    while True:
        attempt += 1
        # Re-sign per attempt: the retry window can outlive a short TTL.
        token = sign_admin_jwt(SECRET)
        req = urllib.request.Request(URL + "/api/v1/industries", data=overlay.encode(), method="POST")
        req.add_header("Authorization", "Bearer " + token)
        req.add_header("Content-Type", "text/yaml")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read().decode(errors="replace")
            print(f"bootstrap upload: HTTP {r.status} {body[:400]}")
            return 0
        except urllib.error.HTTPError as e:
            err = e.read().decode(errors="replace")
            if 400 <= e.code < 500:
                # The overlay (or the policy around it) is the problem — fail loudly.
                print(f"FATAL: upload rejected HTTP {e.code}: {err[:400]}")
                return 1
            print(f"attempt {attempt}: HTTP {e.code} {err[:200]}")
        except Exception as e:  # connection refused / timeout while demo-control starts
            print(f"attempt {attempt}: {e}")
        if time.time() >= deadline:
            print(f"FATAL: demo-control-api not usable within {TIMEOUT_S}s")
            return 1
        time.sleep(RETRY_S)


if __name__ == "__main__":
    sys.exit(main())
