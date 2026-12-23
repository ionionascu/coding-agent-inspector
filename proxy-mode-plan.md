# Proxy mode: record any agent's OpenAI and Anthropic calls, merged with its OTel

**Your choices:** observe only, base URL only, one app, off until `--proxy`. Reads Anthropic Messages, OpenAI Responses (HTTP and WebSocket) and Chat Completions. Sessions group automatically, with an override. Forwarding continues if saving fails. Cost is never estimated.

**Checked today** with Claude Code 2.1.356 and Codex 0.179.0 against a local stand-in server:
- Both send their OTel session ID in request headers, so sessions merge exactly.
- Claude Code logs the relayed `request-id` as its OTel `request_id`, so calls merge exactly too.
- Codex logs no request ID. Its calls can only be matched by thread, order, time and token counts.

## Steps
1. **Relay** (`src/proxy/`, port 4320). Pass requests, streamed bytes and errors through unchanged, and stop the upstream call when the agent disconnects. Forward only to upstreams fixed at startup: Anthropic, OpenAI, ChatGPT login, plus `--proxy-upstream name=url` for OpenRouter, Ollama and others.
2. **Recording.** Copy each exchange without delaying it. Save the request when it is sent and the ending as seen: complete, cut off, cancelled or HTTP error. Bodies go in `data/proxy-bodies/`; `--proxy-no-bodies` keeps only sizes, tokens and timing. If saving fails, warn and mark the gap.
3. **One internal format.** Convert the three APIs to the block format the inspector already reads, so rows, graph, flow, provenance, compare and export share one path. Raw JSON still shows the original.
4. **Proxy-only sessions.** Build tool rows from the model's tool call plus the result in the next request. Label them "reported by the agent", with no approval or run time, because the proxy can't see either.
5. **Merging.** Keep both records on disk and join them when read, whichever arrives first and after a restart. The proxy supplies bodies and stream endings; OTel supplies prompts, decisions, tool runs and cost. Count usage once, label each fact's source and show disagreements.
6. **Uncertain Codex matches** stay separate, marked "possibly the same call", and are left out of totals.
7. **Other agents' sessions.** Use an ID the agent sends, then an `x-inspector-session` header or `/s/<name>/` in the base URL, then matching history. Label the last as inferred. Remove inspector headers before forwarding.
8. **WebSocket for Codex.** Relay frames unchanged. Where a request names only an earlier response, rebuild its history if captured, otherwise show it as unknown.
9. **Launchers and docs.** Add an opt-in proxy setting to both launchers, a `docs/proxy.md` with SDK examples, and a per-session capture report. Update the OTel-only scope in `AGENTS.md`, and the README, limitations and SECURITY.

## Safeguards
- Store only allowlisted headers, never credentials, and redact keys in URLs. Bodies can still contain secrets.
- Listen on 127.0.0.1, with the existing `Host` check, and refuse browser requests.
- Document that a custom base URL changes some Claude Code defaults, such as fine-grained tool streaming. Record which settings were used.

## Tests
- Fake providers cover all three APIs, plus parallel calls, cut streams, cancellation, compression, a full disk and restarts.
- Run the same synthetic session as OTel only, proxy only and both. Merged totals must equal the OTel totals.
- Finish with real Claude Code and Codex runs, the full contributor checks and coverage.

## Please check
- **Order:** steps 1–5 for Anthropic first, then OpenAI over HTTP, then WebSocket. Each is a usable pull request.
- **Branch:** `proxy-mode` from `session-compare`, since compare has to read proxy calls too.
- **Main risk:** Codex with a ChatGPT login through a custom base URL is untested. I'd check it first, using your login for one short prompt.
