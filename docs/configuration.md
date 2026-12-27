# Configuration

The inspector receives the OpenTelemetry events the agent exports. Something has to tell the agent to export them, with full content, to the inspector. `coding-agent-inspector claude` and `codex` do that for one process, and so do the launchers; the settings below do it by hand or for every session. The server prints the same settings at startup, and the **Setup** button in the page shows them too.

## One command

```sh
coding-agent-inspector [options] claude [Claude Code's arguments]
coding-agent-inspector [options] codex [Codex's arguments]
coding-agent-inspector [options] stop
```

`claude` and `codex` run that agent in the current folder with the settings below, for that one process. Your Claude Code and Codex configuration files are left as they are. Before that:

- **The inspector starts in the background**, unless one already runs on the page's port. It goes on when the agent ends and when you close the terminal, and later agents share it. What it would print goes to `inspector.log` in the [data folder](#data-folder), which each start empties first.
- **Its page opens in your browser**, unless a tab already shows it. `--no-open` leaves the browser alone.

The inspector's own [options](#server-options) go before `claude` or `codex`. An inspector that already runs keeps the settings it was started with: when you ask for others, the command says which ones differ and doesn't run the agent.

With `--proxy`, the agent's model calls go through the [proxy](proxy.md). If `ANTHROPIC_BASE_URL` names a gateway of yours, add it with `--proxy-upstream NAME=<that URL>`: Claude Code's calls then go through the proxy to that gateway. Otherwise the agent isn't run, since the key is not for Anthropic.

`INSPECTOR_ANTHROPIC_API_KEY`, which turns on [Explain](#explain-terminal-commands), is read when the inspector starts, and is not passed on to the agent.

`stop` ends the inspector that runs on the page's port, also one you started in a terminal, once everything it received is written. Give it the same `--ui-port` if you chose one.

To see the inspector's output as it runs, start `coding-agent-inspector` alone in a terminal and end it with **Ctrl+C**.

## Launchers

The launchers are scripts that only run the agent. Use them with an inspector you started yourself, or for an inspector at another address.

Each release archive and source checkout has two launchers, next to the executable.

| Agent | macOS / Linux | Windows |
| --- | --- | --- |
| Claude Code | `claude-with-inspector.sh` | `claude-with-inspector.cmd` |
| Codex CLI | `codex-with-inspector.sh` | `codex-with-inspector.cmd` |

A launcher applies the settings below to that one agent process only, then starts the agent in the current directory and passes your arguments on to it. Your Claude Code and Codex configuration files are left as they are. The Claude Code launcher has Claude write raw API bodies to `raw-bodies` in the inspector's [data folder](#data-folder). Three environment variables override the defaults:

- `INSPECTOR_OTLP` (both launchers): the inspector's OTLP endpoint (default `http://127.0.0.1:4318`).
- `INSPECTOR_PROXY` (both launchers): `1` also sends the model calls through the inspector's proxy, started with `--proxy`; any other value is the base URL to use. Off by default. See [Proxy mode](proxy.md).
- `INSPECTOR_DATA_DIR` (Claude Code launcher): the data folder (default: the inspector's own, `.coding-agent-inspector` in your home folder). Start the inspector with the same folder as `--data-dir`.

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
export OTEL_LOG_RAW_API_BODIES=file:$HOME/.coding-agent-inspector/raw-bodies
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

Create the file if it doesn't exist. If it already has an `env` block, add these keys to it rather than adding a second block. Settings files don't expand `~`, `$HOME` or `%USERPROFILE%`, so write the raw-bodies folder as an absolute path. It must be the folder the inspector reads, which is `raw-bodies` in its [data folder](#data-folder) (the server prints the exact line at startup):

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
    "OTEL_LOG_RAW_API_BODIES": "file:/Users/you/.coding-agent-inspector/raw-bodies"
  }
}
```

**Windows** (same keys; in JSON each backslash is written twice):

```json
    "OTEL_LOG_RAW_API_BODIES": "file:C:\\Users\\you\\.coding-agent-inspector\\raw-bodies"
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
| `--host` | `127.0.0.1` | The address both servers bind to. The proxy stays on `127.0.0.1`. |
| `--allow-host` | | An extra `Host` name to accept (`name` or `name:port`, repeatable), for example when binding to a LAN address. |
| `--data-dir` | `.coding-agent-inspector` in your home folder | Where received events are stored, and loaded from on start. See [Data folder](#data-folder). |
| `--raw-bodies-dir` | `<data-dir>/raw-bodies` | The folder Claude Code writes raw API bodies to. |
| `--no-open` | off | With `claude` or `codex`: don't open the page. |
| `--proxy` | off | Record model calls themselves through a local proxy. See [Proxy mode](proxy.md), also for `--proxy-port`, `--proxy-upstream` and `--proxy-no-bodies`. |
| `--explain-model` | `claude-haiku-5-5` | The model that explains terminal commands (see below). Also read from `INSPECTOR_EXPLAIN_MODEL`. |

Binding to anything but loopback exposes your sessions to the network: read [SECURITY.md](../SECURITY.md) first.

## Data folder

Your sessions are kept in `.coding-agent-inspector` in your home folder, on every system:

| OS | Data folder |
| --- | --- |
| macOS | `/Users/you/.coding-agent-inspector` |
| Linux | `/home/you/.coding-agent-inspector` |
| Windows | `C:\Users\you\.coding-agent-inspector` |

Installing another version doesn't touch it. The inspector, `session-compare`, the Claude Code launcher and the session export all use it, whatever folder you start them from.

To keep the sessions elsewhere, start the inspector with `--data-dir <folder>`. It then uses that folder and does nothing else. Give `session-compare` and the export the same `--data-dir`, and the Claude Code launcher the same folder in `INSPECTOR_DATA_DIR`.

### Sessions from earlier versions

Up to 0.1.0-alpha.9, sessions were kept in `data`, in the folder you started the inspector from. When you start the inspector without `--data-dir` and `--raw-bodies-dir`, it looks for such a folder where you start it and next to the program. It moves the sessions to the new folder and deletes the old one:

- A session that both folders hold gets the records of both.
- A `data` folder that holds nothing of the inspector's is left alone. Files in it that aren't the inspector's stay, and so does the folder then.
- A `data` that is a link to another folder is left alone too, with a warning. To use it, name it with `--data-dir`.
- What can't be moved stays where it is, with a warning, and is tried again at the next start.
- When another inspector already runs on the same ports, the new one stops before it moves anything.

If your sessions are in another folder, start the inspector once from the folder that holds `data`.

**If you set up Claude Code yourself, change its settings after the move.** `OTEL_LOG_RAW_API_BODIES` in your user settings or shell still names the old folder. The inspector doesn't read or change Claude Code's settings: when it has moved a folder, its startup text ends with **ACTION NEEDED**, the old folder and the line to put in its place. Until you change it and restart Claude Code, new requests show without their content. Claude Code also makes the old folder again, so the inspector moves it and shows the notice again at the next start.

## Explain terminal commands

The flow can ask a Claude model what a terminal command does, and whether the agent looks to be up to something harmful with it. It is off unless you start the inspector with an Anthropic API key in its environment:

```sh
export INSPECTOR_ANTHROPIC_API_KEY=sk-ant-...      # turns the feature on
export INSPECTOR_EXPLAIN_MODEL=claude-haiku-5-5    # optional; or --explain-model
./coding-agent-inspector
```

| Environment variable | |
| --- | --- |
| `INSPECTOR_ANTHROPIC_API_KEY` | An Anthropic API key. Without it there is no **Explain** button. The key stays in the server: the page never sees it. |
| `INSPECTOR_EXPLAIN_MODEL` | The model to ask (default `claude-haiku-5-5`). `--explain-model` does the same. |
| `INSPECTOR_ANTHROPIC_BASE_URL` | Another address for the Anthropic API, such as a proxy (default `https://api.anthropic.com`). It must be `https://`, or `http://` only to this computer (`localhost`, `127.0.0.1`, `[::1]`): with any other `http://` address the inspector refuses to start, because the key and the commands would cross the network in cleartext. Redirects are not followed, so the key is sent only to this address: a redirect is shown as an error naming where it pointed. |

[`session-compare`](compare.md#ask-a-claude-model) reads the same three variables for the questions you ask there. Its own options are under [Start it](compare.md#start-it).

The inspector reads only these variables, not `ANTHROPIC_API_KEY`, so a key set for other tools doesn't turn the feature on by itself. The startup banner says whether it is on, and with which model.

Each click sends one request to the Messages API, billed to the key, or one per part for a block too long for one (see below). It holds the commands of the block you clicked, with their output, exit status and duration, the commands that ran beside them, those that one response asked for together with them but that ran before or after them (each has a block of its own; at most 20 of all these other commands, the nearest in time, each with a short look at its output), the prompt of yours before them, for each command the agent's text in the response that asked for it (none when that response logged no text: an earlier response's text is never sent in its place) and the model of the call that asked (a block that merges several turns of the agent sends each turn once, and each command names its own), the agent's name, version and operating system, and for a subagent its kind and task (from the call that started it, else its first prompt). It never holds the account or user attributes the events carry. A Claude Code command is sent whole, from `full_command` (Claude Code cuts the copy in `tool_input` to about 140 characters). Its output comes from its tool span's `tool.output` event (`OTEL_LOG_TOOL_CONTENT=1`) or from the request body that sent it back to the model (`OTEL_LOG_RAW_API_BODIES`): see [Limitations](limitations.md). A block whose commands and outputs together pass 300,000 characters (measured as they are sent, in JSON) is asked about in parts instead of being shortened: each part holds as many of its commands in a row as fit whole, with the same context, and is told which commands of the block it holds. The note joins the answers under each part's label, with the highest risk of them. Only a single command whose input and output alone pass that is shortened, its longest text first, to its start and end. A block that would take more than 8 parts, or of more than 1,000 commands, is not asked about. Other long texts (the commands beside them, your prompt, the agent's text) are shortened the same way. The server builds the question and its system prompt from the stored events. A request names events of the session shown, each command's events must be of one call, and it carries no text, so neither the page nor another program that posts to the inspector can send anything else with the key. Any program on your computer that can reach the inspector's port can still ask for explanations billed to the key: see [SECURITY.md](../SECURITY.md#network-exposure). How the answer shows is under [Flow](ui-guide.md#flow).

