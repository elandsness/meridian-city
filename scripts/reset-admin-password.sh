#!/usr/bin/env bash
# FR-9.8: reset the install's admin password. There is no email reset flow:
# whoever owns the cluster has kubectl, so this always works. It sets a new
# random password (or the one given with --password) through demo-control-api's
# internal endpoint via kubectl exec — the request never goes through the
# gateway, so no admin JWT is needed. The service increments the session
# version, which signs out every other admin session immediately.
#
# Usage:
#   scripts/reset-admin-password.sh [-n namespace] [--password NEW_PASSWORD]
#
#   -n, --namespace NS   target namespace (default: current kubectl context)
#   --password PW         use this password instead of generating one
#                         (the service enforces the 12-char minimum)
#
# Prints the new password once. After a reset the in-cluster Secret still holds
# only the INITIAL password — this script does not update it (FR-9.2: the
# Secret is the bootstrap value, the database is the source of truth).
set -euo pipefail

usage() {
  cat >&2 <<EOF
Usage: ${0##*/} [-n namespace] [--password NEW_PASSWORD]

Resets the admin password for a Meridian install (FR-9.8).
  -n, --namespace NS   target namespace (default: current kubectl context)
  --password PW         use this password instead of generating one
EOF
  exit 2
}

NAMESPACE=""
PW=
while [[ $# -gt 0 ]]; do
  case "$1" in
    -n|--namespace) NAMESPACE="${2:?}"; shift 2 ;;
    --password) PW="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

if [[ -z "$NAMESPACE" ]]; then
  NAMESPACE=$(kubectl config view --minify -o jsonpath='{..namespace}' 2>/dev/null || true)
fi
if [[ -z "$NAMESPACE" ]]; then
  echo "error: no namespace — pass -n or set a kubectl context with one" >&2
  exit 1
fi

POD=$(kubectl get pods -n "$NAMESPACE" -l app=demo-control-api \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [[ -z "$POD" ]]; then
  echo "error: no demo-control-api pod in namespace ${NAMESPACE}" >&2
  exit 1
fi

# Build the request body WITHOUT putting a password in argv (process listings):
# printf -> stdin of kubectl exec. JSON-escape backslashes and quotes in pure
# bash (3.2-compatible parameter expansion).
BODY='{}'
if [[ -n "$PW" ]]; then
  esc=${PW//\\/\\\\}
  esc=${esc//\"/\\\"}
  BODY="{\"password\": \"$esc\"}"
fi

RESP=$(printf '%s' "$BODY" | kubectl exec -i -n "$NAMESPACE" "$POD" -- node -e '
let buf = ""
process.stdin.on("data", (c) => { buf += c })
process.stdin.on("end", async () => {
  let body = {}
  try { body = buf.trim() ? JSON.parse(buf) : {} } catch (e) { body = {} }
  try {
    const res = await fetch("http://localhost:3001/internal/admin/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    if (!res.ok) {
      console.error("reset failed: HTTP " + res.status + " " + text)
      process.exit(1)
    }
    process.stdout.write(text)
  } catch (err) {
    console.error("reset failed: " + err.message)
    process.exit(1)
  }
})
')

# Pull the password field out of the JSON response (no jq dependency).
NEW_PW=$(printf '%s' "$RESP" | grep -o '"password":[^}]*' | sed 's/"password":[[:space:]]*"//; s/"$//' || true)
if [[ -n "$NEW_PW" ]]; then
  echo ""
  echo "Admin password reset (session version incremented — every other admin session is signed out):"
  echo "  username: admin"
  echo "  password: ${NEW_PW}"
  echo ""
  echo "The in-cluster Secret still holds the INITIAL password (FR-9.2 bootstrap value);"
  echo "the database is now the source of truth."
else
  echo "$RESP"
fi
