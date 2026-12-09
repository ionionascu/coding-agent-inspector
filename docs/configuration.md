# Configuration

The inspector receives the OpenTelemetry events the agent exports. Something has to tell the agent to export them, with full content, to the inspector. The launchers do that for one process; the settings below do it by hand or for every session. The server prints the same settings at startup, and the **Setup** button in the page shows them too.

## Launchers

Each release archive and source checkout has two launchers, next to the executable. [Install](install.md) shows how to run them.

| Agent | macOS / Linux | Windows |
| --- | --- | --- |
| Claude Code | `claude-with-inspector.sh` | `claude-with-inspector.cmd` |
| Codex CLI | `codex-with-inspector.sh` | `codex-with-inspector.cmd` |

A launcher applies the settings below to that one agent process only, then starts the agent in the current directory and passes your arguments on to it. Your Claude Code and Codex configuration files are left as they are. The Claude Code launcher has Claude write raw API bodies to `data/raw-bodies` next to the launcher, which is where the inspector reads them when started from that folder. Two environment variables override the defaults:

- `INSPECTOR_OTLP` (both launchers): the inspector's OTLP endpoint (default `http://127.0.0.1:4318`).
- `INSPECTOR_DATA_DIR` (Claude Code launcher): the data folder (default `data` next to the launcher). Start the inspector with the same `--data-dir`.

## Configure Claude Code manually

To connect without a launcher, set the variables in the shell that starts Claude:

```sh
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_METRICS_EXPORTER=none
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf      # http/json also works; grpc does not
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_LOGS_EXPORT_INTERVAL=1000
export OTEL_LOG_USER_PROMPTS=1
export OTEL_LOG_ASSISTANT_RESPONSES=1
export OTEL_LOG_TOOL_DETAILS=1
export OTEL_LOG_RAW_API_BODIES=file:/absolute/path/to/data/raw-bodies
```

`OTEL_LOG_RAW_API_BODIES=file:<dir>` writes complete request and response bodies to files. `=1` sends them inside the events instead, but cuts each one off at 60 KB, and full requests are usually larger than that.

Optional: `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1 OTEL_TRACES_EXPORTER=otlp OTEL_LOG_TOOL_CONTENT=1` also sends trace spans, including tool output. The UI attaches each span to its API call or tool row. To list spans that belong to no row, tick **spans**.

### Enable it for every Claude Code session

The launcher and the `export` lines above affect only one Claude process. To send every session to the inspector, put the same variables in the `env` block of your Claude Code **user settings** file:

| OS | User settings file |
| --- | --- |
| macOS / Linux | `~/.claude/settings.json` |
| Windows | `%USERPROFILE%\.claude\settings.json` |

If you set `CLAUDE_CONFIG_DIR`, the file is `settings.json` in that folder instead. Use user settings, not project settings (`.claude/settings.json` in a repository): Claude Code ignores `OTEL_LOG_RAW_API_BODIES` in project settings.

Create the file if it doesn't exist. If it already has an `env` block, add these keys to it rather than adding a second block. Settings files don't expand `~`, `$HOME` or `%USERPROFILE%`, so write the raw-bodies folder as an absolute path. It must be the folder the inspector reads, which is `data/raw-bodies` under the folder you start the inspector from (the server prints the exact line at startup). For a release install (for a [source build](install.md#build-from-source), use `coding-agent-inspector-src` in place of `coding-agent-inspector`):

**macOS / Linux** (replace `/Users/you` with your home folder, for example `/home/you` on Linux):

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_METRICS_EXPORTER": "none",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:4318",
    "OTEL_LOGS_EXPORT_INTERVAL": "1000",
    "OTEL_LOG_USER_PROMPTS": "1",
    "OTEL_LOG_ASSISTANT_RESPONSES": "1",
    "OTEL_LOG_TOOL_DETAILS": "1",
    "OTEL_LOG_RAW_API_BODIES": "file:/Users/you/coding-agent-inspector/data/raw-bodies"
  }
}
```

**Windows** (same keys; in JSON each backslash is written twice):

```json
    "OTEL_LOG_RAW_API_BODIES": "file:C:\\Users\\you\\coding-agent-inspector\\data\\raw-bodies"
```

The settings apply to Claude processes started after you save the file. Run plain `claude`; the launcher is no longer needed. Keep in mind:

- **Every session is captured**, in every project, with full prompts, responses, tool arguments and API bodies. Treat the data folder as private (see [SECURITY.md](../SECURITY.md)).
- **Start the inspector first, every time.** While it isn't running, Claude Code can't deliver events and they are lost, but it still writes raw body files to the folder above (see [Limitations](limitations.md#what-is-and-isnt-captured)).
- **These settings win over the launcher and the shell.** A key in the `env` block replaces the same variable set in the shell that starts Claude, so the launcher's `INSPECTOR_OTLP` and `INSPECTOR_DATA_DIR` have no effect on it. With the block above, every session goes to port 4318 and writes bodies to the folder it names, even when started through the launcher for a second inspector. Variables the block doesn't set, such as the optional trace settings, still come from the shell. Seen in Claude Code 2.1.340.
- **To turn it off**, remove these keys from the `env` block and restart Claude Code.

## Configure Codex

The Codex launcher sets Codex's `otel` settings for that one process with `-c`. To set them yourself, pass the same `-c` options, which the server prints at startup and **Setup** shows. To capture every Codex session, put them in `~/.codex/config.toml` (`%USERPROFILE%\.codex\config.toml` on Windows). An existing `[otel]` table takes these keys rather than a second table:

```toml
[otel]
exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/logs", protocol = "binary" } }
log_user_prompt = true
log_agent_responses = true
log_sse_deltas = false

[otel.tool_result]
max_bytes = 65536
```

`log_agent_responses` adds the agent's answers to its model calls. `otel.tool_result.max_bytes` sets how much tool output is kept (Codex's default is 2048 bytes). Trace spans are left off: see [Limitations](limitations.md#codex). See [Codex's OpenTelemetry settings](https://developers.openai.com/codex/config-advanced#observability-and-telemetry) for what it can export.

## Server options

Run the executable with `--help` for the full list.

| Option | Default | |
| --- | --- | --- |
| `--ui-port` | `7070` | The web page. |
| `--otlp-port` | `4318` | The OTLP/HTTP receiver the agents send to. |
| `--host` | `127.0.0.1` | The address both servers bind to. |
| `--allow-host` | | An extra `Host` name to accept (`name` or `name:port`, repeatable), for example when binding to a LAN address. |
| `--data-dir` | `./data` | Where received events are stored, and loaded from on start. |
| `--raw-bodies-dir` | `<data-dir>/raw-bodies` | The folder Claude Code writes raw API bodies to. |

Binding to anything but loopback exposes your sessions to the network: read [SECURITY.md](../SECURITY.md) first.
