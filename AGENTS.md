# AGENTS.md

## Scope

Target the latest Claude Code and Codex CLI releases. Their OpenTelemetry exports are the only data sources. Verify event names and fields in the [Claude Code monitoring docs](https://code.claude.com/docs/en/monitoring-usage) and [Codex's OTel settings](https://developers.openai.com/codex/config-advanced#observability-and-telemetry), and against a real `codex exec` capture, since Codex documents few of its event fields. Use the latest stable Rust and keep the toolchain current.

Also keep reading what a few earlier Claude Code and Codex releases log. When a release changes or adds an event format, read the new form beside the old one, never instead of it, and note in a code comment the release it was seen in. Avoid features that need a newer release. When one cannot be avoided, list it with its minimum release under **Supported versions** in [docs/limitations.md](docs/limitations.md#supported-versions), and say so in the change's description.

Prioritize the model, request data and prompt on requests, and content, tool calls, tokens and cost on responses. Unlogged data is out of scope, including redacted extended thinking and calls made while the inspector was stopped. See [docs/limitations.md](docs/limitations.md) for capture gaps.

## Storage and ingestion

- Write each OTLP batch to disk before acknowledging it or showing its events in the UI. Return HTTP 503 on storage failure. Drain queued writes on shutdown.
- Deduplicate exporter retries on disk and in live totals.
- Number events in the order they are stored (`ingest_seq`, kept on disk), and publish batches to the WebSocket in that order, also when several OTLP requests are in flight.
- Support manual deletion of `data/` even while running. On startup, load what remains. Recover all valid records from damaged session files, including files with invalid UTF-8 or a truncated last line.
- Store body references relative to the raw-bodies folder. Resolve symlinks before checking that a file to be read is inside that folder.
- Validate `Host` on both ports and `Origin` on the WebSocket. Reject OTLP requests with any `Origin` header or an unexpected content type. Enforce the 512 MiB OTLP limit on both the transmitted and decompressed body.

## Session list and graph

- Show sessions newest first, initially at most 20, with a way to show more. Within each session, show rows oldest first. Update live over the WebSocket without a reload or restart.
- Make the coding agent behind each session (Claude Code, Codex, …) easy to identify at a glance. Mark it at the left of the session line, based on the telemetry's `service.name`. Show an unknown agent as unknown rather than guessing.
- Show key facts in each row, and redraw a row when what it shows changes, also when only other rows' events changed it (an interrupted call, a tool added to a call). Clicking toggles its full details independently. Key API rows by `request_body_id`/`request_id` and tool rows by `tool_use_id`. Tool events also carry the parent call’s `request_id`.
- Normalize labeled span IDs in both `agent_id` and `parent_agent_id` (e.g. `acompact-3f2c…` → `a3f2c…`). Combine logs and traces into one icon and one set of totals per agent.
- Set a subagent’s parent from its **earliest own event**. An absent `parent_agent_id` means the main session. A later event can name the agent that resumed it. Draw that agent’s message arrow and keep the original icon and parent.
- Place the **You** icon in Claude Code’s row, to its left, so the prompt arrow runs horizontally. This holds in the default layout, after **Reset layout**, and whenever auto-arrange runs, including when it is turned back on. Auto-arrange keeps You in the grid cell just left of Claude Code and moves the two together. Other icons may sit further left.
- Give each auto-arrangement one work budget shared by all its searches, including the settling rounds, so opening a session, **Reset layout** or turning auto-arrange back on cannot freeze the page.

## Flow view

- The visual view has two diagrams, switched in its bar: the graph (`#/graph/<session id>`) and the flow (`#/flow/<session id>`). **◎ Visual** opens the one viewed last.
- The flow is a vertical block diagram, centred, read top to bottom in time, with an arrow into each step: your prompts, model calls (thinking), tool calls (actions, only the files the agent's own tools read or wrote), questions to you, subagents and, once the session exited, its end. Build it from the graph's model (`Graph.buildGraph(s).facts`), not from events read anew.
- Merge steps in a row that do the same, and repeated turns of the loop (thinking → action of one kind). Put steps whose run times overlap (model calls with model calls, tool calls with tool calls) side by side, joined at a circle: a tool's own run time counts, also when it ran while its response streamed. A tool goes after the model call that asked for it. A group of one kind wider than the branch limit still spreads over the branches.
- Draw each subagent as a lane beside the agent that started it, from its Agent call to its end, joined back at a result block. Overlapping subagents share one group and one result block.
- A message from another agent (a `user_prompt` that starts `<agent-message from="…">`) is not your prompt, in the flow or the graph. A subagent's `SubagentHandback` call is its result, not an action or a tool icon: show its report (the call's `message`, else the text of the last message it sent, not an update on the way) in the result block's details. A question with no answer logged does not read as answered. A rejected hand-back stays an action.
- Never scroll the flow by itself: keep the scroll position across live updates, and open a session at the top, also when coming back to it from the list or the graph. Keep a block's id while its steps go on, also a Codex call's from its request to its end, so an open block stays open.

## Call correlation

- **Model retries.** Compare the full request `fingerprint` (model, system prompt, tools and all messages). Parallel requests sharing only their last user message stay in flight independently. Claude Code logs nothing for an attempt whose stream failed before anything usable arrived, then sends the identical request again (seen in Claude Code 2.1.340). Show an earlier attempt with no end as sent again, before the cancelled and superseded rules, in the list, graph and flow, unless a prompt of yours was logged between two main-session requests: you then cancelled the first and sent the same prompt again.
- **Missing model end.** Retire the call when the same agent and query source **finishes** a later-sent call from a different conversation position. Use `previous_message_id` for a continue request when available, otherwise the message count. Parallel calls at the same position stay in flight.
- **Dropped prompt suggestion.** Claude Code logs no end when it drops a `prompt_suggestion` call. Retire such a call once a user prompt (the `user_prompt` log or the `claude_code.interaction` span) is logged after the call was sent.
- **Cancelled request.** Claude Code logs nothing for a request you cancel (Esc) before its reply: no `api_request`, `api_error`, response body or span, only its body (seen in Claude Code 2.1.340). Retire a main-session call (no `agent_id`) with no end once, after it was sent, a prompt of yours is logged (the `user_prompt` log or the `claude_code.interaction` span; not an `<agent-message>`, a task notification or a subagent's prompt, named by `agent_id` or, in older releases, `agent.name`) and the same agent then sends a later request for the same query source. Order the request bodies and prompt logs as logs are ordered (`ts_ms`, then `event.sequence`). Its main loop runs one request at a time and logs a call's end before the next request. Show it as likely cancelled, not in flight or waiting, in the list, graph and flow. Subagents get no prompts of yours; Codex keeps its own rule.
- **Session exit.** Claude Code logs no session end, only `/exit` (or `/quit`) as a `user_prompt` with that built-in `command_name`. `/clear` ends the session the same way: the conversation continues under a new session id. The session has exited if no log follows it: `/restart` and resume log start-up events again. Once exited, show nothing as in flight, running or active, and label calls without an end as ended by the exit. Otherwise, fall back to the time windows.
- **Discarded response.** Claude Code logs no error when it drops a response it had started to receive (a stream cut off mid-response). It logs a normal `api_request` and response body, then shows an API error or retries by itself. Mark the call discarded when the **first** request that the same agent sends for the same query source after the call ended doesn't build on the response, and the call ended with a response body that has content keys. That request either continues from another message, or holds the call's anchor (its last user message: tool result ids, or else its prompt text) but no key of the response (tool ids, thinking signatures, texts). Don't judge a query source until one of its requests has kept an earlier response of the same agent and query source, which excludes prompt suggestions and titles. Don't judge across a compaction (the `compaction` event or a `compact` call by the same agent in between) or across sessions. Judge only a follow-up of thread type `continue` or `create`, or one without a thread, which sends the whole conversation. Order calls and compactions as logs are ordered (`ts_ms`, then `event.sequence`). Take the caller from any event of the request, as the graph does. Never judge without the keys, including old summaries. Keep its cost and tokens in every total.
- **Calls without an end.** A sent request is a call of its model even without an end. Once one is retired by any of these rules (or the time window), still draw its model's icon and arrow, counted as calls with no response logged, also in the flow and the header's model list. Never invent tokens or cost for it.
- **Missing tool result.** Retire the tool call when the same agent **sends** a later model request for the query source of the call that requested the tool. That agent can advance that query only after all its tool results arrive. Codex logs no query source: each Codex thread runs one query.
- **Background task end.** A `<task-notification>` naming the call's `tool_use_id` ends a background task (a terminal command with `run_in_background`, a Monitor, a background subagent in the flow). Claude Code logs it as a `user_prompt` only when it starts a turn. One that arrives mid-turn reaches the agent only in its next request: read it from the request body (its summary's `task_notices`, from non-assistant text where it starts a line, never from tool results). The first notification with an end status wins; repeats in later requests change nothing. A task its agent stops (a successful `TaskStop`) gets no notification (seen in Claude Code 2.1.340): the stop ends it, as stopped, not failed. `TaskStop` names the task id, which only the launch's result tells: read it from the request body (its summary's `task_launches`, from a successful tool result's line that starts with the launch wording); the first call named for an id wins. When no body names the id, end the agent's only background task running at the stop; with several, end none.
- **Logs and spans.** Fill missing tool fields from spans. When a logged `tool_decision` lacks a logged `tool_result`, take the result from the ended `claude_code.tool` span and its `claude_code.tool.execution` child. The logged decision and `tool_parameters` take precedence.

## Terminal command targets

- The server reads what a terminal command names (files read or written, places searched, URLs, code run) from its whole text, with the rules in `rules/shell.toml`, `rules/powershell.toml` and `rules/code.toml` (`src/rules.rs`, `src/effects.rs`, `src/shell.rs`). It sends the result with each event that carries the command (`command_effects` in `Event::lite_json`) and never stores it, so stored sessions are read again with the current rules. The page draws the Terminal icon's arrows from it and never reads command text itself.
- Keep program knowledge in the rules files, where contributors can change it without Rust: a new kind of argument is a new key there, and only what no key can describe is a `handler` in Rust, for that part alone: the program's other keys still apply. Keep shell syntax in Rust. Reading a command must stay bounded: the server reads it while it takes in the batch, so every loop, expansion and nesting it follows has a limit, and work grows in proportion to what it builds. A command that reaches a limit is not read at all, never in part: it is listed in `runs` as unread.
- Every rules entry, subcommands included, has at least one example, and `cargo test` checks all of them. Report a target only when the text names it. Read inline code only with patterns for literal names, and list the code a command runs (script, module, inline code) in `runs`.

## Codex

- Map Codex's events (`codex.*`) onto the Claude Code vocabulary in `assets/codex.js`, so the rows, details and graph treat both agents alike. Keep the original name and attributes for the Overview and Raw JSON tabs. Leave Claude Code events untouched.
- File a Codex event under its thread: `conversation.id`, else `sender_thread_id`, else `thread_id`. Never use the `session.id` of a Codex span: it names a code-mode sandbox. File a message receive (`agent_communication` with only a `communication_id`) under the session of its send, also after a restart and whatever their order within a batch. A receive stored before its send stays under no session on disk; the page moves it to its send's conversation once the send arrives. A receive is not activity of the sending agent: it must not make a finished subagent run again.
- Codex logs have no `event.sequence`. Deduplicate them by name, exporter timestamp in nanoseconds and content, not by session: a receive resent after its send arrived is filed under another session. Keep this fallback to Codex: other exporters' logs without a sequence are not deduplicated.
- Show a subagent thread inside the conversation that spawned it, however late the link arrives (a `spawn` message, or `parent.conversation.id`). The first link to arrive wins, by arrival (`received_ms`, then `ingest_seq`, the order the store accepted events in, kept on disk), so a restart keeps the parent; ignore links that would make a cycle. The list and the graph use the same accepted links.
- A call starts with `codex.websocket_request` (or an HTTP `/responses` request) and ends with the `response.completed` stream event, which carries the tokens. Show the request's model while it waits. Show cached tokens as cache reads, apart from the uncached input. Attach a tool to the call still streaming, else to the last one ended. A new request of the same thread, sent or failed, interrupts a call with no end.
- Codex logs no cost. Show "no cost" rather than estimating or `$0`, unless an event carries one, also before any call has ended and in the header total. Track whether a cost was reported apart from the sum.
- Long arguments and output reach the browser cut off. For a cut Codex tool result, send what the page needs from the whole event (output size, parsed arguments, patched files) as its summary. Rows read the parsed arguments; Raw JSON shows what Codex logged.
- Count a terminal command that exits non-zero as failed, including an exit code that `write_stdin` reports for a command still running. Mark Codex's own start-up and connection events, its debug logs, and every Codex event outside a conversation (any severity) as minor, and treat a row all of whose events are minor as minor. Hide a session of nothing but minor events, also from searches, until minor events are shown. Know a session as Codex's by its `service.name` as well as by its events.
- Mark Codex's main and subagent icons with its `>_`, and draw its main icon in its own colour, both as in the session list. Label a GPT model's icon `gpt`.

## Development and tests

Rebuild after editing the embedded UI in `assets/index.html`, `assets/graph.js` (graph route `#/graph/<session id>`) or `assets/flow.js` (flow route `#/flow/<session id>`), or the rules in `rules/*.toml`. For manual checks, run a separate instance on unused ports with a scratch directory, e.g. `--ui-port 17171 --otlp-port 14419 --data-dir <tmp>`. Leave existing instances and captures alone.

Every change ships with tests. Cover each product requirement and invariant, including normal, edge and error paths for new behavior. Start bug fixes with a failing regression test. Verify each new test detects its intended breakage by reverting the fix or disabling the relevant check once. Preserve existing assertions unless the requirement changes.

| Test location | What to exercise |
| --- | --- |
| End of each `src/*.rs` in `#[cfg(test)] mod tests` | Decoding, summaries, storage, paths and header checks, and shell syntax. Use `src/test_util.rs` for scratch folders. |
| `examples` in `rules/*.toml` | What a command names, per program, cmdlet or language: one example at least for each entry, checked by `cargo test`. |
| `tests/server.rs` | Reproduce reported backend scenarios with real OTLP POSTs. Use the binary and real WebSockets for HTTP, disk and process behavior, including retries, restarts and shutdown. |
| `tests/js/*.test.mjs` | Cover new page logic with Node’s built-in runner and `tests/js/harness.mjs`. Keep row builders and graph functions callable from the harness and export needed functions from `Graph`. |
| `tests/e2e/browser.test.mjs` | Verify UI changes in headless Chrome through the DevTools protocol. Automate checks for live updates, row order and toggles, routes, SVG rendering and DOM handlers. |

Use synthetic data only, free ports and scratch directories. Clean up after tests. Poll for expected state with a deadline. Use a fixed clock in JS tests (`load({ now })`).

Keep the versions the README says the app was tested with (macOS, Claude Code, Codex CLI, browser) current: with every change, check the installed versions (`claude --version`, `codex --version`, `sw_vers`, the browser's) and the latest releases, and update the README to the most recent ones the change was checked with.

Run the full [contributor checks](CONTRIBUTING.md) and report results. Set `CHROME` if Chrome is installed but undiscovered. Report any browser skip explicitly.

Measure Rust and page-logic coverage with the commands below. Neither may drop. Rust line coverage must also stay at or above 95%.

```sh
cargo llvm-cov --locked --summary-only --fail-under-lines 95
node --test --experimental-test-coverage tests/js/*.test.mjs
```

## Scheduled cleanups

Check this list against today's date at the start of a task. When an item is due, tell the user and offer to do it.

- **Due 2027-02-09: drop subagents named only by `agent.name`.** Claude Code before v2.1.310 names a subagent by its type (`agent.name`) without an `agent_id`. The page falls back to `name:<agent.name>` as the subagent's identity in the graph's `agentId`, the list's `whoOf` (`assets/index.html`) and its main-session check, and `userPromptTimes`. If no release the README or [Supported versions](docs/limitations.md#supported-versions) still promises needs it, remove the fallback with its tests, and update the subagent ids row of that table. Keep Codex's `agent.name`, which `assets/codex.js` sets beside an `agent_id`.
