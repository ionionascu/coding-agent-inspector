@echo off
setlocal
rem Run Codex with its logs sent to Coding Agent Inspector.
rem Usage: codex-with-inspector.cmd [codex args...]   Override with INSPECTOR_OTLP (default http://127.0.0.1:4318).
rem INSPECTOR_PROXY=1 also sends the model calls through the inspector's proxy (started with --proxy,
rem see docs/proxy.md), at http://127.0.0.1:4320/codex; any other value is the base URL to use.
rem The settings apply to this Codex process only; %USERPROFILE%\.codex\config.toml is left as it is.
if not defined INSPECTOR_OTLP set "INSPECTOR_OTLP=http://127.0.0.1:4318"
set "ENDPOINT=%INSPECTOR_OTLP%"
if "%ENDPOINT:~-1%"=="/" set "ENDPOINT=%ENDPOINT:~0,-1%"
set "PROXY_ARGS="
if not defined INSPECTOR_PROXY goto run
if "%INSPECTOR_PROXY%"=="0" goto run
if "%INSPECTOR_PROXY%"=="1" set "INSPECTOR_PROXY=http://127.0.0.1:4320/codex"
set PROXY_ARGS=-c "openai_base_url=\"%INSPECTOR_PROXY%\""
:run
codex -c "otel.exporter={otlp-http={endpoint=\"%ENDPOINT%/v1/logs\",protocol=\"binary\"}}" -c "otel.log_user_prompt=true" -c "otel.log_agent_responses=true" -c "otel.log_sse_deltas=false" -c "otel.tool_result.max_bytes=65536" %PROXY_ARGS% %*
