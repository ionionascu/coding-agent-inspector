# Coding Agent Inspector

By **Ion Ionascu** · [GitHub](https://github.com/ionionascu) · [LinkedIn](https://www.linkedin.com/in/ionionascu/)

*An independent project, not affiliated with or endorsed by Anthropic or OpenAI. Claude and Claude Code are trademarks of Anthropic. OpenAI and Codex are trademarks of OpenAI.*

See what your coding agent is doing, live in your browser: every prompt you type, every call it makes to a model, every tool it runs and every subagent it starts, with their tokens and cost. **It supports Claude Code and Codex.** The inspector runs on your own computer and reads the OpenTelemetry events the agent sends it. Codex logs less than Claude Code (no request or response bodies, no cost; see [Codex](#codex)), but its sessions are shown the same way.

![Session graph, auto-arranged: Claude Code with your prompts and its replies, its calls to Opus 5.5, its Terminal, Read files, Search files and Write / edit files tools, and a general-purpose subagent that wrote the tests.](docs/images/session-graph.png)

*The **graph** shows who talks to whom. In this Claude Code session, Claude Code wrote the code while a general-purpose subagent, below, wrote its tests. Both called Opus 5.5 and the same tools, and each arrow counts the tokens or calls that went along it. Grey arrows lead from the Terminal to the files its commands name.*

![Session flow, top to bottom: your prompt, Claude Code's first model call asking for three Agent calls and two reads, then four lanes side by side. Claude Code's own lane reads README.md and pyproject.toml and runs the tests, and three general-purpose subagents each read and review one file of the package. The lanes meet at a join circle above a block with the three subagents' results, followed by Claude Code's summary.](docs/images/session-flow.png)

*The **flow** shows what happened when, top to bottom. This Claude Code session started three general-purpose subagents at once, each reviewing one file of the package for thread safety, while it read two files and ran the tests itself. Each subagent runs in its own dashed lane beside Claude Code's, and all four meet at one join circle before the result block. Two reads in a row merge into one block, marked ×2.*

![Session list: Claude Code and Codex sessions on a small Python project, newest first, each marked with its agent. The Codex session that added retry_after() is expanded and lists its prompt, its model calls to gpt-6.2-astra with their tokens and duration, the subagent it spawned and the shell commands it ran, one of which failed.](docs/images/session-list.png)

*The **session list** shows every session, newest first, marked with its agent: Claude Code (✻) or Codex (`>_`). Here the Codex session is expanded. Each model call shows the model, the tools it asked for, its tokens (cache in brackets) and duration. Tool rows show the command, whether it was approved, and its result: the `cat` of a file that didn't exist yet failed with exit code 1. Click a row to open its details, such as a model call's full request and response. Codex logs no cost, so its sessions say **no cost**.*

![Session graph of a Codex session, auto-arranged: Codex with your prompt and its reply, its calls to the gpt-6.2-astra model, the Terminal, Code mode scripts, Write / edit files and send_message tools, and a boundary_review subagent it spawned, marked done.](docs/images/session-graph-codex.png)

*A **Codex** session in the graph. Codex spawned a `boundary_review` subagent to review its change while it worked, and both agents called the same GPT model. Code mode scripts run several tool calls at once, and the red counts are commands that exited non-zero.*

**Alpha preview.** I’ve personally tested this application only on my Mac running **macOS 27.2.1**, using **Claude Code 2.1.337**, **Codex CLI 0.174.0** and **Firefox 161.0.1**. Expect bugs. There are no guarantees of compatibility, stability, or accuracy.

If you [report an issue](https://github.com/ionionascu/coding-agent-inspector/issues), include your OS, browser, Claude Code or Codex version, and inspector version. Use synthetic examples when sharing prompts, tool output, or screenshots.

## Run your first session

You need the Claude Code CLI, a browser, and two terminals. Use the latest Claude Code release (a few earlier releases also work: see [Supported versions](#supported-versions)). For a native installation, run `claude update`, then `claude --version`. If you installed Claude Code through a package manager, update it there. If the command is missing or you use the stable channel, see [Claude Code installation and updates](https://code.claude.com/docs/en/setup).

**Download the inspector.** Open the [official GitHub Releases page](https://github.com/ionionascu/coding-agent-inspector/releases). Choose the newest published version, including a **Pre-release** if you want the latest alpha. Under **Assets**, download **SHA256SUMS** and the archive for your computer into a new folder named `inspector` in Downloads. The executable and launcher are inside the archive. If the release list is empty, use [Build from source](#build-from-source).

| Computer | Choose the asset ending in |
| --- | --- |
| Mac with an Apple M-series chip | `-aarch64-apple-darwin.tar.gz` |
| Windows PC with an Intel or AMD 64-bit processor | `-x86_64-pc-windows-msvc.zip` |
| Linux PC with an Intel or AMD 64-bit processor and glibc (built on Ubuntu 24.04) | `-x86_64-unknown-linux-gnu.tar.gz` |

On a Mac, **Apple menu → About This Mac** shows the chip or processor. Keep the downloaded archive intact for the checksum step. If your browser automatically extracts it, download it again with automatic extraction turned off.

### macOS or Linux

1. Open **Terminal** and run the block for your OS. Compare the hash on the first output line with the entry for your archive in `SHA256SUMS`. If they differ, discard that download.

   **macOS**

   ```sh
   cd "$HOME/Downloads/inspector"
   shasum -a 256 coding-agent-inspector-*.tar.gz
   cat SHA256SUMS
   ```

   **Linux**

   ```sh
   cd "$HOME/Downloads/inspector"
   sha256sum coding-agent-inspector-*.tar.gz
   cat SHA256SUMS
   ```

2. Extract the inspector into your home folder and start it. Leave this terminal running.

   ```sh
   tar -xzf coding-agent-inspector-*.tar.gz -C "$HOME"
   cd "$HOME/coding-agent-inspector"
   ./coding-agent-inspector
   ```

   **On macOS**, the release workflow signs the executable with Developer ID and submits it to Apple for notarization. Connect to the internet on first launch so Gatekeeper can retrieve the ticket. Start the inspector and launcher from Terminal as shown. The download is a command-line tool, not an app, so double-clicking it in Finder shows an "Apple could not verify" warning even though it is notarized. Earlier releases and development CI downloads can still trigger an unidentified-developer warning. [Apple’s guide to opening downloaded apps](https://support.apple.com/en-us/102445).

3. Open <http://127.0.0.1:7070> in your browser. In a **second terminal**, change into the project you want Claude to work on, then run the launcher by its full path. It keeps Claude in your project directory.

   ```sh
   "$HOME/coding-agent-inspector/claude-with-inspector.sh"
   ```

### Windows

1. In **PowerShell**, check the download. Compare the printed hash with the entry for the same ZIP filename in `SHA256SUMS` (letter case does not matter). If it differs, discard that download.

   ```powershell
   Set-Location "$HOME/Downloads/inspector"
   (Get-FileHash .\coding-agent-inspector-*.zip -Algorithm SHA256).Hash
   Get-Content .\SHA256SUMS
   ```

2. Extract the inspector into your user folder and start it. Leave this PowerShell window running.

   ```powershell
   Expand-Archive -Path .\coding-agent-inspector-*.zip -DestinationPath $HOME
   Set-Location "$HOME/coding-agent-inspector"
   .\coding-agent-inspector.exe
   ```

   The executable has no Windows publisher signature. SmartScreen may warn about the download, and Smart App Control or your organization’s policy may block it. If blocked, use a locally permitted build from source or ask your administrator for an approved build. [Microsoft’s Smart App Control guide](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions).

3. Open <http://127.0.0.1:7070> in your browser. Open a **second PowerShell window** in the project you want to work on and run the included launcher.

   ```powershell
   & "$HOME/coding-agent-inspector/claude-with-inspector.cmd"
   ```

### See your first call

Give Claude a prompt such as `Reply with the word hello.` A session should appear in the browser. Click its **api** row to see the request, response, tokens, and cost. Both launchers accept Claude arguments such as `--resume`. If the page stays empty, check that it says **live**, that you started the inspector first, and that you started a fresh Claude process using the launcher.

The launcher enables full prompt, response and tool-detail capture for that Claude process. The commands above keep it under `coding-agent-inspector/data` in your home folder. Treat it as private. Keep both services on loopback on a trusted computer. Exit the launched Claude session to stop writing raw body files. Then press **Ctrl+C** in the inspector terminal to finish pending writes and stop the server. To use it again, start the inspector from the same folder and launch Claude in a second terminal. To capture every Claude session without the launcher, see [Enable it for every Claude Code session](#enable-it-for-every-claude-code-session).

## Build from source

Build the inspector yourself if no release fits your computer, your system blocks the downloaded executable, or you want the latest code. These steps assume nothing is installed yet. You also need the Claude Code CLI (see [Run your first session](#run-your-first-session)). The UI is embedded in the binary, so the build produces a single executable.

### 1. Install Git and Rust

Building needs Git to download the source, a C linker, and the latest stable Rust toolchain. If you already have Git and Rust, run `rustup update stable` and go to step 2.

**macOS**: in **Terminal**, install Apple's Command Line Tools, which include Git and the linker. Click **Install** in the window that opens and wait until it finishes. If it reports they are already installed, carry on.

```sh
xcode-select --install
```

Then install Rust. Press **Enter** to accept the default installation.

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

**Linux** (Debian or Ubuntu; on Fedora replace the first line with `sudo dnf install -y gcc curl git`): install the compiler tools, curl and Git, then Rust. Press **Enter** to accept the default installation.

```sh
sudo apt update && sudo apt install -y build-essential curl git
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

**Windows**: in **PowerShell**, install Git:

```powershell
winget install --id Git.Git -e
```

Then download **rustup-init.exe** (64-bit) from <https://rustup.rs> and run it. When it says the Visual Studio C++ prerequisites are missing, choose **1** (quick install), let the Visual Studio Installer finish, then press **Enter** to accept the default Rust installation.

On every OS, **close the terminal and open a new one** so it finds the new tools. Check that `cargo --version` and `git --version` both print a version.

### 2. Download and build

The source goes into `coding-agent-inspector-src` in your home folder, apart from a release install. The first build downloads dependencies, so it needs the internet and takes a few minutes.

**macOS or Linux**

```sh
git clone https://github.com/ionionascu/coding-agent-inspector.git "$HOME/coding-agent-inspector-src"
cd "$HOME/coding-agent-inspector-src"
cargo build --release --locked
```

**Windows (PowerShell)**

```powershell
git clone https://github.com/ionionascu/coding-agent-inspector.git "$HOME/coding-agent-inspector-src"
Set-Location "$HOME/coding-agent-inspector-src"
cargo build --release --locked
```

To build a published version instead of the latest code, run `git checkout <tag>` before `cargo build`, using the tag shown on the [Releases page](https://github.com/ionionascu/coding-agent-inspector/releases).

### 3. Start it

From the same folder, start the inspector and leave this terminal running:

```sh
./target/release/coding-agent-inspector          # macOS or Linux
```

```powershell
.\target\release\coding-agent-inspector.exe      # Windows PowerShell
```

Open <http://127.0.0.1:7070>. In a **second terminal**, change into the project you want Claude to work on and run the launcher from the source folder by its full path:

```sh
"$HOME/coding-agent-inspector-src/claude-with-inspector.sh"            # macOS or Linux
```

```powershell
& "$HOME/coding-agent-inspector-src/claude-with-inspector.cmd"         # Windows PowerShell
```

For Codex, run `codex-with-inspector.sh` (or `.cmd`) from the same folder instead (see [Codex](#codex)). Then continue with [See your first call](#see-your-first-call). Captured data goes to `data/` in the source folder, which Git ignores. For server options, pass `--help` to the executable.

### Update a source build

Stop the inspector with **Ctrl+C** first (Windows can't replace a running executable), then fetch the latest code, rebuild and start it again:

```sh
cd "$HOME/coding-agent-inspector-src"
git pull
cargo build --release --locked
```

On Windows, use `Set-Location` instead of `cd`. Your `data/` folder is kept.

### Ports and files

Both ports listen on 127.0.0.1 and accept only `Host: 127.0.0.1`, `localhost` or `[::1]` (add others with `--allow-host`). The WebSocket accepts only the inspector's own page as `Origin`. The OTLP port refuses browser requests (any `Origin` header) and content types other than `application/x-protobuf` and `application/json`. It also refuses bodies over 512 MiB, before or after decompression. Raw body files are only read from inside the raw-bodies folder (`--raw-bodies-dir`, default `data/raw-bodies`), and references to them are stored relative to that folder.

## Configure Claude Code manually

To connect without a launcher, set the variables in the shell that starts Claude. The server prints them at startup, and the **Setup** button in the UI shows them too:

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

Create the file if it doesn't exist. If it already has an `env` block, add these keys to it rather than adding a second block. Settings files don't expand `~`, `$HOME` or `%USERPROFILE%`, so write the raw-bodies folder as an absolute path. It must be the folder the inspector reads, which is `data/raw-bodies` under the folder you start the inspector from (the server prints the exact line at startup). For the install in [Run your first session](#run-your-first-session) (for a [source build](#build-from-source), use `coding-agent-inspector-src` in place of `coding-agent-inspector`):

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

- **Every session is captured**, in every project, with full prompts, responses, tool arguments and API bodies. Treat the data folder as private.
- **Start the inspector first, every time.** While it isn't running, Claude Code can't deliver events and they are lost, but it still writes raw body files to the folder above (see [What is and isn't captured](#what-is-and-isnt-captured)).
- **To turn it off**, remove these keys from the `env` block and restart Claude Code.

## Codex

The inspector also shows [Codex CLI](https://developers.openai.com/codex/cli) sessions, from the events Codex exports with its `otel` settings. Start the inspector as above, then in a second terminal, in your project, run the Codex launcher from the inspector folder (it passes your arguments on to `codex`):

```sh
"$HOME/coding-agent-inspector/codex-with-inspector.sh"            # macOS or Linux
```

```powershell
& "$HOME/coding-agent-inspector/codex-with-inspector.cmd"         # Windows PowerShell
```

The launcher sets Codex's settings for that one process with `-c`. To set them yourself, pass the same `-c` options, which the server prints at startup and **Setup** shows. To capture every Codex session, put them in `~/.codex/config.toml` (`%USERPROFILE%\.codex\config.toml` on Windows). An existing `[otel]` table takes these keys rather than a second table:

```toml
[otel]
exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/logs", protocol = "binary" } }
log_user_prompt = true
log_agent_responses = true
log_sse_deltas = false

[otel.tool_result]
max_bytes = 65536
```

Codex sessions are shown the same way as Claude Code's: the same rows, details and diagram, with Codex's `>_` mark in the list and on its icons, its icon in the diagram in Codex's colour rather than Claude Code's orange, and **gpt** on the icons of GPT models (see the last screenshot at the top).

Codex logs different things, so some parts differ:

- **No request or response bodies, so no Request or Response tabs.** A model call shows its model, tokens, duration, the tools it asked for and the agent's answer (`log_agent_responses`). Calls whose response Codex discarded can't be detected.
- **No cost.** Codex logs tokens but no price, so its sessions show **no cost** rather than a guess or `$0`, and the total at the top counts them apart (for example *$0.500 + 1 session with no cost logged*). A cost is shown only if Codex logs one (`usage.estimated_usd`).
- **Tokens:** OpenAI counts cached tokens as part of the input. The inspector shows them as cache reads, apart from the uncached input, as for Claude Code.
- **Logs only.** Codex's trace spans describe its internals, and many carry no conversation id, so the launcher leaves them off. Spans sent anyway are stored, and those with a conversation id are listed when you tick **spans**.
- **Subagents** run in threads of their own. The page shows each one inside the conversation that started it, under the agent that spawned it, paired with its `spawn_agent` call. The messages between agents are encrypted, so the subagent is named by its task name.
- **Code mode:** when the model runs a script (`exec`), the script is one call under **Code mode scripts**, and each tool it calls is a call of its own.
- **Warm-up:** Codex sends a small request when a conversation starts. Its row is marked `warmup`.
- **Interrupted calls:** a request with no logged end is shown as interrupted once its thread sends a new one, even if that one fails.
- **Failed commands:** Codex logs a terminal command that exits non-zero as a success. The inspector counts it as failed, showing the exit code, including when `write_stdin` reports the exit of a command that was still running.
- **Tool output** is cut to `otel.tool_result.max_bytes` (Codex's default is 2048 bytes; the launcher sets 64 KiB).
- **No session end.** Codex logs no exit, so a session is active until 2 minutes after its last event.

Codex's own start-up and connection events, and events that belong to no conversation, are minor events, hidden until you tick **minor events**. See [Codex's OpenTelemetry settings](https://developers.openai.com/codex/config-advanced#observability-and-telemetry) for what it can export.

## Data

Captured events and raw bodies can contain source code, file paths, shell commands, or credentials from a session. Git ignores the default `data/` directory. If you set `--data-dir` or `--raw-bodies-dir`, keep those paths outside the checkout or add them to your local Git excludes.

- `data/events/<session-id>.jsonl` holds every received event, one JSON line each. The app loads these files when it starts.
- `data/raw-bodies/` holds the raw API request and response files written by Claude Code (file mode).

To clear the data, stop the app and delete the contents of `data/`. Deleting while it runs also works, but the UI still shows the old data until you restart.

### Export a session

`scripts/export-session.mjs` writes one captured session as a JSON timeline of its model calls, for example to have another model review how the agent behaved. Each call lists its request, then its responses or why it has none, with the tool calls it asked for. It reads `data/` directly, so the inspector need not run, and judges calls with the page's own code in `assets/`. It therefore runs from a source checkout ([Build from source](#build-from-source)) with Node 22 or later, and is not included in the release archives.

```sh
node scripts/export-session.mjs <session id or a unique prefix> --out session.json
```

`--data-dir` and `--raw-bodies-dir` point at other folders. `--tool-names-only`, `--max-chars <n>` and `--compact` make the export smaller, and `--full-messages` sends every request's whole conversation instead of only what is new in it. The export holds whatever the capture holds, including prompts, code, file paths and any credentials in them.

## What is and isn't captured

The inspector shows the events that Claude Code sends to it over OTLP, and nothing else. In particular:

- **Start the inspector before Claude Code.** If the inspector is not running, Claude Code cannot deliver its events and they are lost. In file mode, Claude Code still writes the request and response files to `data/raw-bodies/`, plus a line in `data/raw-bodies/index.jsonl`. The inspector does not read these at startup, so those calls stay missing from the page even after a restart. Recovering them from `index.jsonl` is possible but not built.
- **Response bodies exist only for successful calls.** A failed call appears as an `api_error` event (status, error, attempt count) with no response body. A refusal arrives as an `api_refusal` event, and its body (when bodies are logged) carries `stop_details`.
- **Extended thinking is redacted** by Claude Code in both request and response bodies, so the thinking text is not available.
- **Some content needs its flag:** prompts need `OTEL_LOG_USER_PROMPTS`, assistant text needs `OTEL_LOG_ASSISTANT_RESPONSES`, tool arguments need `OTEL_LOG_TOOL_DETAILS`, and bodies need `OTEL_LOG_RAW_API_BODIES`. `claude-with-inspector.sh` sets all four.
- **Tool kinds and command targets are the inspector's guesses.** Claude Code doesn't say whether a call reads files, writes them or goes to the web. The [visual view](#visual-view) decides from lists built into the inspector: tool names for the tool icons, and programs and their options for the files and URLs a terminal command names. These lists can be incomplete or out of date, so a call can land in the wrong group or a target can be missed or mislabelled.
- **Claude Code logs no error when it discards a response.** When a response stream is cut off mid-response, for example because the computer went to sleep or the network dropped, Claude Code still logs a normal `api_request` (with cost and tokens) and a response body holding what arrived. It then shows you an API error, or retries by itself, and goes on without that response. The inspector infers the discard from the agent's next request (see **discarded** under [UI](#ui)), so it can't show the error text or say what cut the stream. The last call of a session can't be judged until another request of the same agent follows. Compaction stays in the same session and also starts the conversation over without earlier responses, but it is not counted as a discard. Sessions captured before this inspector version are never flagged, because their bodies were summarized without the content keys the check needs.
- **Claude Code logs no session end.** The only signs are `/exit` (or `/quit`) and `/clear`, logged as prompts. After `/clear`, the conversation continues as a new session. After either, the session is no longer marked active, and calls and background tasks that never logged an end show as ended by the exit. A later event, such as a `/restart` or a resumed session, makes the session live again. A session that ends without either, for example when the terminal is closed, stays **● active** in its header for 2 minutes after its last event. In the [visual view](#visual-view), its open calls and background tasks show as running for 10 minutes after its last event. In the list, calls with no end keep waiting.
- **Metrics are accepted but not shown.**

See [Claude Code monitoring](https://code.claude.com/docs/en/monitoring-usage) for the full list of events. For Codex, see [Codex](#codex).

## Supported versions

The inspector follows the latest Claude Code and Codex CLI releases, and keeps reading what a few earlier releases log. When a release changes how it logs something, the inspector reads the new form as well as the old one, so updating the inspector never requires updating Claude Code or Codex. The features below depend on the agent's release. An older release still works, without that one detail:

| Agent | Feature | Release |
| --- | --- | --- |
| Claude Code | Subagent ids (`agent_id`, `parent_agent_id`), which tell subagents of the same type apart | v2.1.310 or later. Earlier releases group subagents by type. |
| Claude Code | Subagent hand-backs: a subagent's report, shown in the flow's result block | Seen in v2.1.337, where a subagent ends with a `SubagentHandback` call whose report reaches its parent as an `<agent-message>`. Earlier releases return the report as the Agent call's result, which the result block doesn't show. |

No Codex feature is known to need a particular release.

## UI

- The most recent session is at the top; inside a session, the newest row is at the bottom.
- The list shows the 20 most recent sessions. **Show more** below the list adds 20 more, and **Show all** lists every one. With a filter, the limit counts the sessions that match.
- Each row is one of these:
  - **prompt**: a prompt you typed.
  - **api**: one model call. Its request body, response body, `api_request` event (tokens, cost, duration) and `assistant_response` event are merged into one row.
  - **tool**: one tool call, merging its `tool_decision` and `tool_result` events.
  - **refused** (filled red badge, red edge): a model call that ended in a refusal (`api_refusal`, or `stop_reason: "refusal"` in the response body or span). The row shows the model that refused, the category, the explanation, and the model the API recommends retrying on (`stop_details.recommended_model`) when the body has them. Without raw bodies, only the category is logged, and only with `OTEL_LOG_TOOL_DETAILS=1`.
  - **fallback** (yellow badge, yellow edge): a model refused and the API's server-side fallback had another model answer (`api_refusal` with `server_fallback_hop=true`, a `fallback` content block, a `fallback_message` attempt in `usage.iterations`, or a response model other than the one requested). The row reads "X refused → answered by Y". A `subagent_completed` event with `model_swapped=true` is marked the same way.
  - **discarded** (dashed red badge, faint red edge): a model call whose response Claude Code discarded, usually because the stream was cut off mid-response (see [What is and isn't captured](#what-is-and-isnt-captured)). Claude Code logs no error for it, so the inspector infers it from the next request of the same agent and query source. That request doesn't build on the response: either a `continue` request builds on an earlier message, or a `create` request resends the conversation up to the call's last message (its tool results or prompt) without any part of the response. Calls followed by a compaction, and side calls whose responses never join a conversation of their own (prompt suggestions, session titles), are not judged. Needs raw API bodies. The row shows what arrived of the response after the explanation, the Overview names the request that left it out, and its tokens and cost still count in every total. A refused call or an API error keeps its own badge.
  - Other events, such as compaction or errors.
- Click a row to see the details: **Overview** (all attributes), **Request** (system prompt, tools and messages), **Response** (content blocks) and **Raw JSON**.
- The session header counts refused, fallback and discarded calls. Type `refused`, `fallback` or `discarded` in the filter to list them.
- Low-level plugin, MCP, hook and settings events are hidden until you tick **minor events**.
- **Setup** opens by itself while there is no data, and closes by itself when the first session arrives, unless you opened or closed it yourself.

### Visual view

Each session header has a **◎ Visual** link (Cmd/Ctrl-click opens it in a new tab). It draws the session as a diagram and updates live while the session runs. **Graph | Flow** in the view's bar switches between two diagrams of the same session, and the link opens the one you viewed last.

The **Graph** (`#/graph/<session id>`) shows who talks to whom:

- **Claude Code** (or **Codex**) in the middle, **You** on its left in the same row, so your prompts run straight across (prompts in, replies out). You is the only solid icon: a blue disc with a faint ring.
- One icon per **model**. Each agent has a pair of arrows to it: tokens sent (uncached input + cache read + cache write) and tokens received (output), summed over all its calls. Hover an arrow for the breakdown and cost. Refusals are counted apart from errors: *🚫 N refused* (the call ended in a refusal) and *↪ N to fallback* (another model answered), on the model that refused. So are responses Claude Code discarded: *⚠ N discarded*, on the model and on the arrow of the agent that made the call (see **discarded** under [UI](#ui)). A subagent served by more than one model shows *↪ switched model*. Click a model icon to list its calls, newest first (the latest 40, with **Show more** for the rest). Each shows the agent that made it, its query source, tokens, cost, duration, stop reason and a preview of the response and of the last user message. Errors, refusals, discarded responses and calls still waiting for a response are listed too. Click a call, or press Enter or Space on it, to open the same Overview, Request, Response and Raw JSON tabs that its row has in the list. What you expand or scroll in an open call stays as it is while new events arrive. Only scroll positions are lost when newer calls push the call behind **Show more**.
- One icon per **subagent**, placed under the agent that started it, with a *spawn* arrow and a *result* arrow (dashed while it still runs). Finished subagents stay, marked ✓. A subagent is finished when its `subagent_completed` event is newer than its latest activity, so a subagent resumed under the same id (for example by `SendMessage`) runs again. It stays under the agent that started it, even when another agent resumes it (Claude Code's `parent_agent_id` then names the resumer). The resume shows as that agent's message arrow. A background launch returns its Agent call at once, so that result doesn't count as the subagent finishing.
- A subagent's hand-back (`SubagentHandback`) is its result arrow, not a tool icon, and the message that brings its report to its parent isn't counted as your prompt.
- `SendMessage` to a subagent, addressed by its id or by the `name` its Agent call gave it, or to the main session (`to: "main"`), adds a message to the arrow between the two agents. A message to the agent that started the sender is counted on the sender's result arrow.
- **Tools** grouped: Terminal (Bash and similar), Read files, Write / edit files, Search files, Web, Tasks / todos, Skills, Plan / questions, and one icon per **MCP server**. Claude Code doesn't log what kind of tool a call is, only its name, so the grouping comes from a list of tool names built into the inspector (for example `WebFetch` → Web, `Read` → Read files). A tool missing from the list gets its own icon under its name, and a tool that Claude Code renames or changes may land in the wrong group until the list is updated. All the calls between one agent and one tool icon share one arrow to the icon, labelled with the number of calls, and one arrow back with the number of results (tinted red when some failed). Hover an arrow to see its latest calls; click the icon for all of them. A call listed there with no result says why it no longer runs: its agent has already sent its next request, the session exited (or was cleared), or no result came within 10 minutes.
- **Terminal commands that name files** add grey arrows from the Terminal icon to Read files, Write / edit files, Search files and Web, labelled *read target*, *write target*, *search target* or *URL target* with the number of commands and the files they name. Claude Code logs only the command text (`full_command`, needs `OTEL_LOG_TOOL_DETAILS=1`), not the files a command opened. So the view reads the text: redirections (`> out.log`, `< in.txt`, here-documents), the operands and file options of well-known programs (`cat`, `head`, `sed`/`sed -i`, `awk`, `jq`, `sort -o`, `tee`, `cp`, `mv`, `rm`, `touch`, `grep`/`rg`, `find`/`ls`, `curl -o` …), commands inside `$( … )` and backticks (quoted or not), URLs, and for PowerShell the usual cmdlets and aliases (`Get-Content`, `Set-Content`, `Out-File`, `Copy-Item`, `Remove-Item`, `Select-String`, `Get-ChildItem`, `Invoke-WebRequest -OutFile` …). These are guesses from built-in lists of programs and their options, not facts. A program the lists don't know is skipped, and an unusual option or syntax can make the view call a file a read when it was written, mistake an argument for a file, or miss one. A command may also not have reached a target (`true || touch x`, an earlier failure). A command still waiting for its result is drawn as a separate dashed arrow. Commands longer than the websocket preview are read from the stored event. Files opened by a program or script itself (`python x.py`, `cargo build`, `git`) are not seen, and variables and globs stay as written. Click the Terminal icon for a table of every file named and how.
- Between two icons there are at most two arrows in each direction: a solid one for finished calls and, while some are still in flight, a dashed moving one beside it with their count. In flight means a model request whose response hasn't arrived, or a tool call with no result yet. After `/exit` or `/clear`, nothing is in flight (see [What is and isn't captured](#what-is-and-isnt-captured)). An arrow flashes when its numbers change.
- Drag icons to move them (positions are kept per session in the browser), drag the background to pan, scroll to zoom, click an icon for details. **Reset layout** forgets the positions.
- **Auto-arrange** (next to **Fit**) is a switch. While it is on, the view places the icons on a grid so that arrows cross as little as possible and don't run through icons or their labels, and the labels on the arrows don't cover icons or each other, keeping the drawing compact. It arranges again whenever a new icon or link appears, moving only the icons it has to. **You** always stays in the grid cell just left of Claude Code, including after **Reset layout** or when you turn the switch back on. Dense sessions, where many agents use the same tools, can't always reach zero crossings. Arranging runs in the page, so each arrangement stops after a fixed amount of work (about a second and a half on a recent laptop): a very large session may stay more tangled, and arranging it again may still move some icons. Dragging an icon turns the switch off, so your layout stays. The browser remembers the switch for all sessions.

The **Flow** (`#/flow/<session id>`) shows what happened when, as a vertical block diagram centred in the view, with an arrow from each step to the next (see the second screenshot at the top).

- Your first prompt is on top. Under it, in the order they happened: **thinking** blocks (model calls, labelled with the agent and model), **action** blocks (tool calls, in the same groups as the graph's tool icons), **questions to you** (`AskUserQuestion`, a plan for approval), **subagents** and, after `/exit`, `/quit` or `/clear`, the **end** of the session. Files show only when the agent read or wrote them with its own tools, not when the view guesses them from a terminal command.
- Steps in a row that do the same merge into one block, marked ×N: three terminal commands one after another, or turns of the agent's loop that repeat (thinking → terminal → thinking → terminal reads as thinking ×2 → terminal ×2).
- Steps that ran at the same time (tool calls whose run times overlap, or model calls) stand side by side and meet again at a join circle. More than four merge by kind, one branch per kind; more than four of one kind spread over four branches. Tools that ran while their model's response was still streaming go below it, side by side if they ran at the same time.
- A subagent runs in a lane of its own (dashed outline) beside the agent that started it, which shows what it did meanwhile, or a dotted line while it waits. The lane joins back at a **result** block. Subagents running at the same time share one result block. A background subagent joins when its task notification arrives. Click the result block for a line per subagent: its task and, when it handed one back, its report.
- Messages from other agents aren't your prompts. A subagent's hand-back (its `SubagentHandback` call and the `<agent-message>` that brings its report to its parent) is shown only as its result, and a `SendMessage` as an action of its sender.
- Steps still running glow, and the line into them moves. Click a block, or press Enter or Space on it, to list its calls.
- **Side calls** shows the model calls Claude Code makes on its own (session titles, prompt suggestions, web page summaries). Compactions always show.
- The view never scrolls by itself: new steps appear below without moving what you are looking at. Opening a session, also again after the list, starts at the top.

Claude Code's events don't say which Agent tool call started which subagent, so the view pairs them. The call must come from the same calling agent and come first, and its prompt and `subagent_type` must not contradict the subagent's first prompt (needs raw API bodies) or its type (known once one of its model calls ends). The view pairs a call whose prompt matches. Otherwise, once the type is known, it pairs the oldest call of that type. Otherwise it pairs a call only if just one fits. Until then, the subagent and the call's placeholder are shown apart, so a subagent never takes another call's description. Subagent ids (`agent_id`, `parent_agent_id`) need Claude Code v2.1.310 or later; older versions are grouped by subagent type. MCP server names need `OTEL_LOG_TOOL_DETAILS=1`. When only a trace span records a model call, tool call or prompt, the view uses the span (spans carry tokens but no cost). The same goes for the session totals and the list, where such a call gets its own API or tool row.

## Tests

```sh
cargo test                          # Rust unit tests, and end-to-end tests against the built binary
node --test tests/js/*.test.mjs               # the page's row and graph logic (Node 22 or later, no packages)
cargo build && node --test tests/e2e/*.test.mjs   # the page in headless Chrome (skipped without Chrome; set CHROME)
```

The tests start their own instances on free ports with scratch data folders, so they leave a running inspector and its `data/` alone. Coverage: `cargo llvm-cov --summary-only` and `node --test --experimental-test-coverage tests/js/*.test.mjs`.

For pull requests and bug reports, see [Contributing](CONTRIBUTING.md). For a confidential vulnerability report, see [Security](SECURITY.md).

## License

Copyright © 2026 Ion Ionascu. Coding Agent Inspector is distributed under the [MIT License](LICENSE) and is provided without warranty.
