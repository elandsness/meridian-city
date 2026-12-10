#!/usr/bin/env bash
# Copy the canonical fault agent (libs/fault-agent/<lang>) into every service of
# that language. Docker build contexts are per service (services/<name>), so the
# code can't be imported from a shared directory -- it's vendored instead, and
# CI runs `--check` to fail on any drift.
#
#   scripts/sync-fault-agent.sh          # write the copies
#   scripts/sync-fault-agent.sh --check  # exit 1 if any copy differs / is missing / is stale
#   scripts/sync-fault-agent.sh --lang=java   # limit to one language
#
# Every copied file starts with a GENERATED header. Edit libs/fault-agent, then re-run.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIB="$ROOT/libs/fault-agent"
CHECK=0
ONLY=""
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --lang=*) ONLY="${arg#--lang=}" ;;   # java | python | node | go (default: all)
    *) echo "usage: $0 [--check] [--lang=java|python|node|go]" >&2; exit 2 ;;
  esac
done
want() { [ -z "$ONLY" ] || [ "$ONLY" = "$1" ]; }

JAVA_SERVICES=(entity-engine identity-service journey-service workflow-service transaction-service routing-service)
PY_SERVICES=("ai-service:ai_service" "analytics-service:analytics_service")
NODE_SERVICES=(api-gateway notification-service news-ticker-service weather-service)
GO_SERVICES=(iot-simulator movement-service)

drift=0
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

header() { # <comment-prefix> <relative source path>
  printf '%s GENERATED from %s -- edit there, then run scripts/sync-fault-agent.sh\n' "$1" "$2"
}

# sync_dir <src dir> <dest dir> <comment prefix> <file glob>
# The dest dir is wholly owned by the agent: stale files in it are removed / reported.
sync_dir() {
  local src="$1" dst="$2" prefix="$3" glob="$4"
  local expected=()
  for f in "$src"/$glob; do
    [ -f "$f" ] || continue
    local name rel
    name="$(basename "$f")"
    rel="${f#"$ROOT"/}"
    expected+=("$name")
    { header "$prefix" "$rel"; cat "$f"; } > "$tmp/out"
    if [ $CHECK -eq 1 ]; then
      if ! cmp -s "$tmp/out" "$dst/$name"; then
        echo "DRIFT: ${dst#"$ROOT"/}/$name differs from $rel" >&2
        drift=1
      fi
    else
      mkdir -p "$dst"
      cp "$tmp/out" "$dst/$name"
    fi
  done
  if [ -d "$dst" ]; then
    for existing in "$dst"/$glob; do
      [ -f "$existing" ] || continue
      local n
      n="$(basename "$existing")"
      if [[ ! " ${expected[*]} " == *" $n "* ]]; then
        if [ $CHECK -eq 1 ]; then
          echo "STALE: ${existing#"$ROOT"/} is not in libs/fault-agent" >&2
          drift=1
        else
          rm -f "$existing"
        fi
      fi
    done
  fi
}

# sync_file <src file> <dest file> <comment prefix>
sync_file() {
  local src="$1" dst="$2" prefix="$3" rel="${1#"$ROOT"/}"
  { header "$prefix" "$rel"; cat "$src"; } > "$tmp/out"
  if [ $CHECK -eq 1 ]; then
    if ! cmp -s "$tmp/out" "$dst"; then
      echo "DRIFT: ${dst#"$ROOT"/} differs from $rel" >&2
      drift=1
    fi
  else
    mkdir -p "$(dirname "$dst")"
    cp "$tmp/out" "$dst"
  fi
}

want java && for svc in "${JAVA_SERVICES[@]}"; do
  sync_dir "$LIB/java/src/main/java/com/meridian/faultagent" "$ROOT/services/$svc/src/main/java/com/meridian/faultagent" "//" "*.java"
  sync_dir "$LIB/java/src/test/java/com/meridian/faultagent" "$ROOT/services/$svc/src/test/java/com/meridian/faultagent" "//" "*.java"
done

want python && for entry in "${PY_SERVICES[@]}"; do
  svc="${entry%%:*}"; pkg="${entry##*:}"
  sync_dir "$LIB/python/fault_agent" "$ROOT/services/$svc/$pkg/fault_agent" "#" "*.py"
  sync_file "$LIB/python/tests/test_fault_agent.py" "$ROOT/services/$svc/tests/test_fault_agent.py" "#"
done

want node && for svc in "${NODE_SERVICES[@]}"; do
  sync_file "$LIB/node/faultAgent.js" "$ROOT/services/$svc/src/faultAgent.js" "//"
  sync_file "$LIB/node/faultAgent.test.js" "$ROOT/services/$svc/test/faultAgent.test.js" "//"
done

want go && for svc in "${GO_SERVICES[@]}"; do
  sync_dir "$LIB/go/faultagent" "$ROOT/services/$svc/internal/faultagent" "//" "*.go"
done

if [ $CHECK -eq 1 ]; then
  if [ $drift -ne 0 ]; then
    echo "Fault-agent copies are out of sync -- edit libs/fault-agent and run scripts/sync-fault-agent.sh" >&2
    exit 1
  fi
  echo "fault-agent copies are in sync"
else
  echo "fault-agent synced into ${#JAVA_SERVICES[@]} Java, ${#PY_SERVICES[@]} Python, ${#NODE_SERVICES[@]} Node, ${#GO_SERVICES[@]} Go services"
fi
