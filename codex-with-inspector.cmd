@echo off
setlocal
rem Run Codex with its logs sent to Coding Agent Inspector.
rem Usage: codex-with-inspector.cmd [codex args...]   Override with INSPECTOR_OTLP (default http://127.0.0.1:4318).
rem The settings apply to this Codex process only; %USERPROFILE%\.codex\config.toml is left as it is.
if not defined INSPECTOR_OTLP set "INSPECTOR_OTLP=http://127.0.0.1:4318"
set "ENDPOINT=%INSPECTOR_OTLP%"
if "%ENDPOINT:~-1%"=="/" set "ENDPOINT=%ENDPOINT:~0,-1%"

codex -c "otel.exporter={otlp-http={endpoint=\"%ENDPOINT%/v1/logs\",protocol=\"binary\"}}" -c "otel.log_user_prompt=true" -c "otel.log_agent_responses=true" -c "otel.log_sse_deltas=false" -c "otel.tool_result.max_bytes=65536" %*
