@echo off
setlocal
rem Run Claude Code with telemetry sent to Coding Agent Inspector.
rem INSPECTOR_PROXY=1 also sends the model calls through the inspector's proxy (started with --proxy,
rem see docs/proxy.md), at http://127.0.0.1:4320/anthropic; any other value is the base URL to use.
if not defined INSPECTOR_DATA_DIR set "INSPECTOR_DATA_DIR=%USERPROFILE%\.coding-agent-inspector"
if not defined INSPECTOR_OTLP set "INSPECTOR_OTLP=http://127.0.0.1:4318"
for %%D in ("%INSPECTOR_DATA_DIR%\raw-bodies") do set "RAW_BODIES=%%~fD"
if not exist "%RAW_BODIES%\" mkdir "%RAW_BODIES%" || exit /b 1

set "CLAUDE_CODE_ENABLE_TELEMETRY=1"
set "OTEL_LOGS_EXPORTER=otlp"
set "OTEL_METRICS_EXPORTER=none"
set "OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf"
set "OTEL_EXPORTER_OTLP_ENDPOINT=%INSPECTOR_OTLP%"
if "%INSPECTOR_OTLP:~-1%"=="/" (
    set "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=%INSPECTOR_OTLP%v1/logs"
) else (
    set "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=%INSPECTOR_OTLP%/v1/logs"
)
set "OTEL_LOGS_EXPORT_INTERVAL=1000"
set "OTEL_LOG_USER_PROMPTS=1"
set "OTEL_LOG_ASSISTANT_RESPONSES=1"
set "OTEL_LOG_TOOL_DETAILS=1"
set "OTEL_LOG_RAW_API_BODIES=file:%RAW_BODIES%"

if not defined INSPECTOR_PROXY goto run
if "%INSPECTOR_PROXY%"=="0" goto run
if not "%INSPECTOR_PROXY%"=="1" goto proxy
set "INSPECTOR_PROXY=http://127.0.0.1:4320/anthropic"
if not defined ANTHROPIC_BASE_URL goto proxy
if "%ANTHROPIC_BASE_URL%"=="%INSPECTOR_PROXY%" goto proxy
if "%ANTHROPIC_BASE_URL%"=="%INSPECTOR_PROXY%/" goto proxy
if "%ANTHROPIC_BASE_URL%"=="https://api.anthropic.com" goto proxy
if "%ANTHROPIC_BASE_URL%"=="https://api.anthropic.com/" goto proxy
rem Its key is for that provider, not for Anthropic.
echo ANTHROPIC_BASE_URL is already set, to another provider. Start the inspector with 1>&2
echo --proxy --proxy-upstream NAME=URL, and set INSPECTOR_PROXY=http://127.0.0.1:4320/NAME. 1>&2
exit /b 1
:proxy
set "ANTHROPIC_BASE_URL=%INSPECTOR_PROXY%"
:run
claude %*
