# AGENTS.md

## Scope

Target the latest Claude Code release. Its OpenTelemetry export is the only data source. Verify event names and fields in the [official monitoring docs](https://code.claude.com/docs/en/monitoring-usage). Use the latest stable Rust and keep the toolchain current.

Prioritize the model, request data and prompt on requests, and content, tool calls, tokens and cost on responses. Unlogged data is out of scope, including redacted extended thinking and calls made while the inspector was stopped. See the [README](README.md) for capture gaps.

## Storage and ingestion

- Write each OTLP batch to disk before acknowledging it or showing its events in the UI. Return HTTP 503 on storage failure. Drain queued writes on shutdown.
- Deduplicate exporter retries on disk and in live totals.
- Support manual deletion of `data/` even while running. On startup, load what remains. Recover all valid records from damaged session files, including files with invalid UTF-8 or a truncated last line.
- Store body references relative to the raw-bodies folder. Resolve symlinks before checking that a file to be read is inside that folder.
- Validate `Host` on both ports and `Origin` on the WebSocket. Reject OTLP requests with any `Origin` header or an unexpected content type. Enforce the 512 MiB OTLP limit on both the transmitted and decompressed body.

## Session list and graph

- Show sessions newest first, initially at most 20, with a way to show more. Within each session, show rows oldest first. Update live over the WebSocket without a reload or restart.
- Show key facts in each row. Clicking toggles its full details independently. Key API rows by `request_body_id`/`request_id` and tool rows by `tool_use_id`. Tool events also carry the parent call’s `request_id`.
- Normalize labeled span IDs in both `agent_id` and `parent_agent_id` (e.g. `acompact-3f2c…` → `a3f2c…`). Combine logs and traces into one icon and one set of totals per agent.
- Set a subagent’s parent from its **earliest own event**. An absent `parent_agent_id` means the main session. A later event can name the agent that resumed it. Draw that agent’s message arrow and keep the original icon and parent.
- Place the **You** icon in Claude Code’s row, to its left, so the prompt arrow runs horizontally. This holds in the default layout, after **Reset layout**, and whenever auto-arrange runs, including when it is turned back on. Auto-arrange keeps You in the grid cell just left of Claude Code and moves the two together. Other icons may sit further left.
- Give each auto-arrangement one work budget shared by all its searches, including the settling rounds, so opening a session, **Reset layout** or turning auto-arrange back on cannot freeze the page.

## Call correlation

- **Model retries.** Compare the full request `fingerprint` (model, system prompt, tools and all messages). Parallel requests sharing only their last user message stay in flight independently.
- **Missing model end.** Retire the call when the same agent and query source **finishes** a later-sent call from a different conversation position. Use `previous_message_id` for a continue request when available, otherwise the message count. Parallel calls at the same position stay in flight.
- **Dropped prompt suggestion.** Claude Code logs no end when it drops a `prompt_suggestion` call. Retire such a call once a user prompt (the `user_prompt` log or the `claude_code.interaction` span) is logged after the call was sent.
- **Session exit.** Claude Code logs no session end, only `/exit` (or `/quit`) as a `user_prompt` with that built-in `command_name`. `/clear` ends the session the same way: the conversation continues under a new session id. The session has exited if no log follows it: `/restart` and resume log start-up events again. Once exited, show nothing as in flight, running or active, and label calls without an end as ended by the exit. Otherwise, fall back to the time windows.
- **Discarded response.** Claude Code logs no error when it drops a response it had started to receive (a stream cut off mid-response). It logs a normal `api_request` and response body, then shows an API error or retries by itself. Mark the call discarded when the **first** request that the same agent sends for the same query source after the call ended doesn't build on the response, and the call ended with a response body that has content keys. That request either continues from another message, or holds the call's anchor (its last user message: tool result ids, or else its prompt text) but no key of the response (tool ids, thinking signatures, texts). Don't judge a query source until one of its requests has kept an earlier response of the same agent and query source, which excludes prompt suggestions and titles. Don't judge across a compaction (the `compaction` event or a `compact` call by the same agent in between) or across sessions. Judge only a follow-up of thread type `continue` or `create`, or one without a thread, which sends the whole conversation. Order calls and compactions as logs are ordered (`ts_ms`, then `event.sequence`). Take the caller from any event of the request, as the graph does. Never judge without the keys, including old summaries. Keep its cost and tokens in every total.
- **Missing tool result.** Retire the tool call when the same agent **sends** a later model request for the query source of the call that requested the tool. That agent can advance that query only after all its tool results arrive.
- **Logs and spans.** Fill missing tool fields from spans. When a logged `tool_decision` lacks a logged `tool_result`, take the result from the ended `claude_code.tool` span and its `claude_code.tool.execution` child. The logged decision and `tool_parameters` take precedence.

## Development and tests

Rebuild after editing the embedded UI in `assets/index.html` or `assets/graph.js` (graph route `#/graph/<session id>`). For manual checks, run a separate instance on unused ports with a scratch directory, e.g. `--ui-port 17171 --otlp-port 14419 --data-dir <tmp>`. Leave existing instances and captures alone.

Every change ships with tests. Cover each product requirement and invariant, including normal, edge and error paths for new behavior. Start bug fixes with a failing regression test. Verify each new test detects its intended breakage by reverting the fix or disabling the relevant check once. Preserve existing assertions unless the requirement changes.

| Test location | What to exercise |
| --- | --- |
| End of each `src/*.rs` in `#[cfg(test)] mod tests` | Decoding, summaries, storage, paths and header checks. Use `src/test_util.rs` for scratch folders. |
| `tests/server.rs` | Reproduce reported backend scenarios with real OTLP POSTs. Use the binary and real WebSockets for HTTP, disk and process behavior, including retries, restarts and shutdown. |
| `tests/js/*.test.mjs` | Cover new page logic with Node’s built-in runner and `tests/js/harness.mjs`. Keep row builders and graph functions callable from the harness and export needed functions from `Graph`. |
| `tests/e2e/browser.test.mjs` | Verify UI changes in headless Chrome through the DevTools protocol. Automate checks for live updates, row order and toggles, routes, SVG rendering and DOM handlers. |

Use synthetic data only, free ports and scratch directories. Clean up after tests. Poll for expected state with a deadline. Use a fixed clock in JS tests (`load({ now })`).

Run the full [contributor checks](CONTRIBUTING.md) and report results. Set `CHROME` if Chrome is installed but undiscovered. Report any browser skip explicitly.

Measure Rust and page-logic coverage with the commands below. Neither may drop. Rust line coverage must also stay at or above 95%.

```sh
cargo llvm-cov --locked --summary-only --fail-under-lines 95
node --test --experimental-test-coverage tests/js/*.test.mjs
```
