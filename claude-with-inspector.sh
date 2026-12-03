#!/usr/bin/env bash
# Run Claude Code with telemetry sent to Coding Agent Inspector.
# Usage: ./claude-with-inspector.sh [claude args...]
# Override with INSPECTOR_OTLP (default http://127.0.0.1:4318) and INSPECTOR_DATA_DIR (default ./data next to this script).
set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${INSPECTOR_DATA_DIR:-$DIR/data}"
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

exec claude "$@"
