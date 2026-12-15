#!/usr/bin/env bash
# Copy the canonical industry-context libs (libs/industry-context/<lang>) into
# every service that needs them. Same vendoring pattern as fault-agent: Docker
# build contexts are per service, so the code is copied, not imported, and CI
# runs `--check` to fail on any drift.
#
#   scripts/sync-industry-context.sh          # write the copies
#   scripts/sync-industry-context.sh --check  # exit 1 if any copy differs
#   scripts/sync-industry-context.sh --lang=java|node|go|python
#
# The industry travels as the X-Meridian-Industry header (FR-3). Every service
# reads it into a request-scoped context, forwards it on outbound HTTP, and sets
# it as a Kafka message header on every produce.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIB="$ROOT/libs/industry-context"
CHECK=0
ONLY=""
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --lang=*) ONLY="${arg#--lang=}" ;;
    *) echo "usage: $0 [--check] [--lang=java|node|go|python]" >&2; exit 2 ;;
  esac
done
want() { [ -z "$ONLY" ] || [ "$ONLY" = "$1" ]; }

JAVA_SERVICES=(entity-engine identity-service journey-service workflow-service transaction-service routing-service)
# routing-service has no spring-kafka on its classpath: it gets the context +
# filter + RestTemplate wiring, but not the Kafka interceptor classes.
JAVA_KAFKA_SERVICES=(entity-engine identity-service journey-service workflow-service transaction-service)
# api-gateway is deliberately absent: it carries its own industry authority
# (registry + 400-on-unknown validation) in src/app.js, not a passive context.
NODE_SERVICES=(notification-service news-ticker-service weather-service traffic-bot)
GO_SERVICES=(iot-simulator movement-service)
PY_SERVICES=("ai-service:ai_service" "analytics-service:analytics_service")

drift=0
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

header() { # <comment-prefix> <relative source path>
  printf '%s GENERATED from %s -- edit there, then run scripts/sync-industry-context.sh\n' "$1" "$2"
}

sync_file() { # <src> <dst> <comment-prefix>
  local src="$1" dst="$2" prefix="$3" rel="${1#"$ROOT"/}"
  { header "$prefix" "$rel"; cat "$src"; } > "$tmp/out"
  if [ $CHECK -eq 1 ]; then
    if ! cmp -s "$tmp/out" "$dst"; then
      echo "DRIFT: ${dst#"$ROOT"/} differs from $rel" >&2
      drift=1
    fi
  fi
}

write_or_check() { # <src> <dst> <prefix>
  local src="$1" dst="$2" prefix="$3"
  sync_file "$src" "$dst" "$prefix"
  if [ $CHECK -eq 0 ]; then
    mkdir -p "$(dirname "$dst")"
    cp "$tmp/out" "$dst"
  fi
}

if want java; then
  for svc in "${JAVA_SERVICES[@]}"; do
    is_kafka=0
    for k in "${JAVA_KAFKA_SERVICES[@]}"; do [ "$svc" = "$k" ] && is_kafka=1; done
    for f in "$LIB"/java/src/main/java/com/meridian/industry/*.java; do
      base="$(basename "$f")"
      # Kafka-dependent classes only go to services with spring-kafka.
      case "$base" in
        IndustryProducerInterceptor.java|IndustryConsumerRecordInterceptor.java)
          [ $is_kafka -eq 1 ] || continue
          ;;
      esac
      write_or_check "$f" "$ROOT/services/$svc/src/main/java/com/meridian/industry/$base" "//"
    done
    if [ $is_kafka -eq 1 ]; then
      for f in "$LIB"/java/src/test/java/com/meridian/industry/*.java; do
        [ -f "$f" ] || continue
        write_or_check "$f" "$ROOT/services/$svc/src/test/java/com/meridian/industry/$(basename "$f")" "//"
      done
    fi
  done
fi

if want node; then
  for svc in "${NODE_SERVICES[@]}"; do
    write_or_check "$LIB/node/industryContext.js" "$ROOT/services/$svc/src/industryContext.js" "//"
    if [ -f "$LIB/node/industryContext.test.js" ]; then
      write_or_check "$LIB/node/industryContext.test.js" "$ROOT/services/$svc/test/industryContext.test.js" "//"
    fi
    # FR-4.3 feed client (demo-config polling) -- same module for every Node service.
    write_or_check "$LIB/node/industryConfigFeed.js" "$ROOT/services/$svc/src/industryConfigFeed.js" "//"
    if [ -f "$LIB/node/industryConfigFeed.test.js" ]; then
      write_or_check "$LIB/node/industryConfigFeed.test.js" "$ROOT/services/$svc/test/industryConfigFeed.test.js" "//"
    fi
  done
fi

if want go; then
  for svc in "${GO_SERVICES[@]}"; do
    write_or_check "$LIB/go/industryctx/industryctx.go" "$ROOT/services/$svc/internal/industryctx/industryctx.go" "//"
    if [ -f "$LIB/go/industryctx/industryctx_test.go" ]; then
      write_or_check "$LIB/go/industryctx/industryctx_test.go" "$ROOT/services/$svc/internal/industryctx/industryctx_test.go" "//"
    fi
    # FR-4.3 feed client (demo-config polling) -- same package for every Go service.
    for f in "$LIB"/go/industryfeed/*.go; do
      [ -f "$f" ] || continue
      write_or_check "$f" "$ROOT/services/$svc/internal/industryfeed/$(basename "$f")" "//"
    done
  done
fi

if want python; then
  for entry in "${PY_SERVICES[@]}"; do
    IFS=':' read -r svc pkg <<< "$entry"
    write_or_check "$LIB/python/industry_context/__init__.py" "$ROOT/services/$svc/$pkg/industry_context.py" "#"
    # FR-4.3 feed client (demo-config polling) -- same module for every Python service.
    write_or_check "$LIB/python/industry_config_feed.py" "$ROOT/services/$svc/$pkg/industry_config_feed.py" "#"
    # FR-4.3 per-industry config resolver (feed + file boot seed).
    write_or_check "$LIB/python/industry_configs.py" "$ROOT/services/$svc/$pkg/industry_configs.py" "#"
    if [ -f "$LIB/python/tests/test_industry_context.py" ]; then
      write_or_check "$LIB/python/tests/test_industry_context.py" "$ROOT/services/$svc/tests/test_industry_context.py" "#"
    fi
    if [ -f "$LIB/python/tests/test_industry_config_feed.py" ]; then
      write_or_check "$LIB/python/tests/test_industry_config_feed.py" "$ROOT/services/$svc/tests/test_industry_config_feed.py" "#"
    fi
    if [ -f "$LIB/python/tests/test_industry_configs.py" ]; then
      write_or_check "$LIB/python/tests/test_industry_configs.py" "$ROOT/services/$svc/tests/test_industry_configs.py" "#"
    fi
  done
fi

if [ $CHECK -eq 1 ]; then
  if [ $drift -ne 0 ]; then
    echo "industry-context copies are out of sync -- edit libs/industry-context and run scripts/sync-industry-context.sh" >&2
    exit 1
  fi
  echo "industry-context copies are in sync"
else
  echo "industry-context synced into ${#JAVA_SERVICES[@]} Java, ${#NODE_SERVICES[@]} Node, ${#GO_SERVICES[@]} Go, ${#PY_SERVICES[@]} Python services"
fi