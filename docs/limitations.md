# Limitations

The inspector shows only what the agents log. This page lists what that leaves out, where Codex differs from Claude Code, and which agent releases each feature needs. The versions the inspector was tested with are under [Status](../README.md#status) in the README.

## What is and isn't captured

The inspector shows the events that Claude Code sends to it over OTLP, and nothing else. In particular:

- **Start the inspector before Claude Code.** If the inspector is not running, Claude Code cannot deliver its events and they are lost. In file mode, Claude Code still writes the request and response files to `data/raw-bodies/`, plus a line in `data/raw-bodies/index.jsonl`. The inspector does not read these at startup, so those calls stay missing from the page even after a restart. Recovering them from `index.jsonl` is possible but not built.
- **Response bodies exist only for successful calls.** A failed call appears as an `api_error` event (status, error, attempt count) with no response body. A refusal arrives as an `api_refusal` event, and its body (when bodies are logged) carries `stop_details`.
- **Extended thinking is redacted** by Claude Code in both request and response bodies, so the thinking text is not available.
- **Some content needs its flag:** prompts need `OTEL_LOG_USER_PROMPTS`, assistant text needs `OTEL_LOG_ASSISTANT_RESPONSES`, tool arguments need `OTEL_LOG_TOOL_DETAILS`, and bodies need `OTEL_LOG_RAW_API_BODIES`. The Claude Code launchers (`claude-with-inspector.sh` and `.cmd`) set all four (see [Configuration](configuration.md)).
- **Tool kinds and command targets are the inspector's guesses.** Claude Code doesn't say whether a call reads files, writes them or goes to the web. The [visual view](ui-guide.md#visual-view) decides from lists built into the inspector: tool names for the tool icons, and programs and their options for the files and URLs a terminal command names. These lists can be incomplete or out of date, so a call can land in the wrong group or a target can be missed or mislabelled.
- **Claude Code logs no error when it discards a response.** When a response stream is cut off mid-response, for example because the computer went to sleep or the network dropped, Claude Code still logs a normal `api_request` (with cost and tokens) and a response body holding what arrived. It then shows you an API error, or retries by itself, and goes on without that response. The inspector infers the discard from the agent's next request (see **discarded** under [Session list](ui-guide.md#session-list)), so it can't show the error text or say what cut the stream. The last call of a session can't be judged until another request of the same agent follows. Compaction stays in the same session and also starts the conversation over without earlier responses, but it is not counted as a discard. Sessions captured before this inspector version are never flagged, because their bodies were summarized without the content keys the check needs.
- **A background task's end is logged only when it starts a turn.** When a background task (a terminal command with `run_in_background`, a Monitor, a background subagent) ends while the agent is idle, Claude Code logs its task notification as a prompt. When it ends while the agent is working, Claude Code logs nothing for it and hands the notification to the agent inside its next request. The inspector then reads the end from that request's body, so it needs `OTEL_LOG_RAW_API_BODIES`, and the end time shown is when that request was sent. Without bodies, or in sessions captured before this inspector version, such a task shows as running until its session goes quiet or exits.
- **Claude Code logs nothing for an attempt it sends again.** When a response stream fails before anything usable arrived (it is cut off before any content or in the middle of a lone tool call, or ends in an error after only thinking), Claude Code logs no `api_request`, `api_error` or response body for the attempt, and after a short wait sends the identical request again (seen in Claude Code 2.1.340, alike on the Anthropic API, Vertex AI and Microsoft Foundry). The inspector shows such an attempt as *no response logged (the same request was sent again)*. Its tokens are unknown. Claude Code adds its cost to the `cost_usd` of the retry that succeeds, so the totals include it, but that call's cost can be higher than its tokens suggest. When part of a response did arrive, Claude Code keeps it and asks the model to resume. That call shows as an ordinary call, without a mark that it was cut off.
- **Claude Code logs nothing when you cancel a request.** If you press Esc before a reply arrives, Claude Code withdraws the request and logs nothing more for it: no `api_request`, `api_error`, response body or span (seen in Claude Code 2.1.340; its transcript records no interruption either). Only the request body was logged. The inspector infers the cancellation from what follows: once you send a new prompt and Claude Code its next request of the same kind, the earlier request is shown as *no response logged (you sent a new prompt: likely cancelled)* rather than in flight. Its tokens and cost are unknown and count in no total, but it still counts as a call of its model. This applies to the main session only; a request you cancel and never follow with another prompt waits until the session exits.
- **Claude Code logs no session end.** The only signs are `/exit` (or `/quit`) and `/clear`, logged as prompts. After `/clear`, the conversation continues as a new session. After either, the session is no longer marked active, and calls and background tasks that never logged an end show as ended by the exit. A later event, such as a `/restart` or a resumed session, makes the session live again. A session that ends without either, for example when the terminal is closed, stays **● active** in its header for 2 minutes after its last event. In the [visual view](ui-guide.md#visual-view), its open calls and background tasks show as running for 10 minutes after its last event. In the list, calls with no end keep waiting.
- **Metrics are accepted but not shown.**

See [Claude Code monitoring](https://code.claude.com/docs/en/monitoring-usage) for the full list of events.

## Codex

Codex sessions are shown the same way as Claude Code's (see the [UI guide](ui-guide.md#codex-sessions)), but Codex logs different things, so some parts differ:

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

See [Codex's OpenTelemetry settings](https://developers.openai.com/codex/config-advanced#observability-and-telemetry) for what it can export.

## Supported versions

The inspector follows the latest Claude Code and Codex CLI releases, and keeps reading what a few earlier releases log. When a release changes how it logs something, the inspector reads the new form as well as the old one, so updating the inspector never requires updating Claude Code or Codex. The features below depend on the agent's release. An older release still works, without that one detail:

| Agent | Feature | Release |
| --- | --- | --- |
| Claude Code | Subagent ids (`agent_id`, `parent_agent_id`), which tell subagents of the same type apart | v2.1.310 or later. Earlier releases group subagents by type. |
| Claude Code | Subagent hand-backs: a subagent's report, shown in the flow's result block | Seen in v2.1.337, where a subagent ends with a `SubagentHandback` call whose report reaches its parent as an `<agent-message>`. Earlier releases return the report as the Agent call's result, which the result block doesn't show. |
| Claude Code | The end of a background task that finished while its agent was working, read from the next request body | Seen in v2.1.339, where such notifications reach the agent as a `system` message in the request. A release that hands them on another way leaves the task running until its session goes quiet or exits. |

No Codex feature is known to need a particular release.
