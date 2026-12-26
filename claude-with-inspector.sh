#!/usr/bin/env bash
# Run Claude Code with telemetry sent to Coding Agent Inspector.
# Usage: ./claude-with-inspector.sh [claude args...]
# Override with INSPECTOR_OTLP (default http://127.0.0.1:4318) and INSPECTOR_DATA_DIR
# (default .coding-agent-inspector in your home folder, as the inspector's own).
# INSPECTOR_PROXY=1 also sends the model calls through the inspector's proxy (started with --proxy,
# see docs/proxy.md), at http://127.0.0.1:4320/anthropic; any other value is the base URL to use.
set -e
DATA_DIR="${INSPECTOR_DATA_DIR:-$HOME/.coding-agent-inspector}"
mkdir -p "$DATA_DIR/raw-bodies"

export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_METRICS_EXPORTER=none
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT="${INSPECTOR_OTLP:-http://127.0.0.1:4318}"
export OTEL_EXPORTER_OTLP_LOGS_ENDPOINT="${OTEL_EXPORTER_OTLP_ENDPOINT%/}/v1/logs"
export OTEL_LOGS_EXPORT_INTERVAL=1000
export OTEL_LOG_USER_PROMPTS=1
export OTEL_LOG_ASSISTANT_RESPONSES=1
export OTEL_LOG_TOOL_DETAILS=1
DATA_DIR="$(cd "$DATA_DIR" && pwd)"
export OTEL_LOG_RAW_API_BODIES="file:$DATA_DIR/raw-bodies"

if [ -n "${INSPECTOR_PROXY:-}" ] && [ "$INSPECTOR_PROXY" != 0 ]; then
  PROXY="$INSPECTOR_PROXY"
  if [ "$PROXY" = 1 ]; then
    PROXY=http://127.0.0.1:4320/anthropic
    # Its key is for that provider, not for Anthropic.
    if [ -n "${ANTHROPIC_BASE_URL:-}" ] && [ "${ANTHROPIC_BASE_URL%/}" != "$PROXY" ] && [ "${ANTHROPIC_BASE_URL%/}" != https://api.anthropic.com ]; then
      echo "ANTHROPIC_BASE_URL is already set, to another provider. Start the inspector with" >&2
      echo "--proxy --proxy-upstream NAME=<that URL>, and set INSPECTOR_PROXY=http://127.0.0.1:4320/NAME." >&2
      exit 1
    fi
  fi
  export ANTHROPIC_BASE_URL="$PROXY"
fi

exec claude "$@"
