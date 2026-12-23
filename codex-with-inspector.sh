#!/usr/bin/env bash
# Run Codex with its logs sent to Coding Agent Inspector.
# Usage: ./codex-with-inspector.sh [codex args...]   (e.g. exec "…", resume --last)
# Override with INSPECTOR_OTLP (default http://127.0.0.1:4318).
# INSPECTOR_PROXY=1 also sends the model calls through the inspector's proxy (started with --proxy,
# see docs/proxy.md), at http://127.0.0.1:4320/codex; any other value is the base URL to use.
# The settings apply to this Codex process only; ~/.codex/config.toml is left as it is.
set -e
ENDPOINT="${INSPECTOR_OTLP:-http://127.0.0.1:4318}"
ENDPOINT="${ENDPOINT%/}"
if [ -n "${INSPECTOR_PROXY:-}" ] && [ "$INSPECTOR_PROXY" != 0 ]; then
  PROXY="$INSPECTOR_PROXY"
  [ "$PROXY" != 1 ] || PROXY=http://127.0.0.1:4320/codex
  set -- -c "openai_base_url=\"$PROXY\"" "$@"
fi

exec codex \
  -c "otel.exporter={otlp-http={endpoint=\"$ENDPOINT/v1/logs\",protocol=\"binary\"}}" \
  -c 'otel.log_user_prompt=true' \
  -c 'otel.log_agent_responses=true' \
  -c 'otel.log_sse_deltas=false' \
  -c 'otel.tool_result.max_bytes=65536' \
  "$@"
