#!/usr/bin/env bash
# Run Codex with its logs sent to Coding Agent Inspector.
# Usage: ./codex-with-inspector.sh [codex args...]   (e.g. exec "…", resume --last)
# Override with INSPECTOR_OTLP (default http://127.0.0.1:4318).
# The settings apply to this Codex process only; ~/.codex/config.toml is left as it is.
set -e
ENDPOINT="${INSPECTOR_OTLP:-http://127.0.0.1:4318}"
ENDPOINT="${ENDPOINT%/}"

exec codex \
  -c "otel.exporter={otlp-http={endpoint=\"$ENDPOINT/v1/logs\",protocol=\"binary\"}}" \
  -c 'otel.log_user_prompt=true' \
  -c 'otel.log_agent_responses=true' \
  -c 'otel.log_sse_deltas=false' \
  -c 'otel.tool_result.max_bytes=65536' \
  "$@"
