# Proxy mode

Telemetry says what an agent chose to log. In proxy mode the inspector also records the model calls themselves: the agent sends them to a port on your own computer, and the inspector passes each one on to its provider, unchanged, while it keeps a copy.

Use it to:

- see request and response bodies that the agent doesn't log (Codex logs none);
- see how a response really ended: complete, cut off (also when it was empty), cancelled or an error;
- inspect an agent that has no telemetry, such as one you built with an SDK.

It only observes. It never changes, blocks, retries or answers a call itself, and calls go on when they can't be saved.

## Start it

The proxy is off until you ask for it:

```sh
./coding-agent-inspector --proxy
```

It listens on `http://127.0.0.1:4320`, never on another address, also with `--host`. The first part of the path names the provider ("upstream") that gets the call:

| Base URL | Goes to |
| --- | --- |
| `http://127.0.0.1:4320/anthropic` | `https://api.anthropic.com` |
| `http://127.0.0.1:4320/openai/v1` | `https://api.openai.com/v1` |
| `http://127.0.0.1:4320/codex` | For Codex: ChatGPT when you signed in with ChatGPT, else the OpenAI API |

| Option | Meaning |
| --- | --- |
| `--proxy` | Run the proxy. |
| `--proxy-port <port>` | Its port (default 4320). |
| `--proxy-upstream <name>=<url>` | Another provider, repeatable. A name you give replaces a built-in one. |
| `--proxy-no-bodies` | Keep sizes, tokens, models and timing only, nothing that was said: no bodies, prompts, tool calls or error messages. |

Upstreams are fixed when the inspector starts: a request can't name another address. `http://` is accepted only for your own computer. For example:

```sh
./coding-agent-inspector --proxy \
  --proxy-upstream openrouter=https://openrouter.ai/api/v1 \
  --proxy-upstream ollama=http://127.0.0.1:11434/v1
```

## Connect an agent

The proxy reads three APIs: Anthropic Messages, OpenAI Responses (over HTTP and WebSocket) and OpenAI Chat Completions. Any other request under an upstream, such as a list of models, is passed on and not recorded.

### Claude Code and Codex

Put `--proxy` before the agent. This starts the inspector with the proxy, and the agent with its model calls sent through it ([One command](configuration.md#one-command)):

```sh
coding-agent-inspector --proxy claude
coding-agent-inspector --proxy codex
```

If an inspector already runs without the proxy, stop it first with `coding-agent-inspector stop`.

With the launchers, set `INSPECTOR_PROXY=1`. Either way the telemetry stays on too, which is what you want: [the two are joined](#with-telemetry).

```sh
INSPECTOR_PROXY=1 ./claude-with-inspector.sh
INSPECTOR_PROXY=1 ./codex-with-inspector.sh
```

In Windows PowerShell, run `$env:INSPECTOR_PROXY = "1"` first. Any other value is used as the base URL, for another port, upstream or session name. If `ANTHROPIC_BASE_URL` already points to a gateway of yours, the Claude Code launcher stops and says how to add that gateway as an upstream, since its key is not for Anthropic.

Without a launcher:

```sh
export ANTHROPIC_BASE_URL=http://127.0.0.1:4320/anthropic        # Claude Code
codex -c 'openai_base_url="http://127.0.0.1:4320/codex"'         # Codex
```

A value in the `env` block of Claude Code's `settings.json` wins over the shell and the launcher. Codex reads `openai_base_url` from your user configuration or `-c`, and ignores it in a project's.

When the inspector is not running, an agent set up this way can't reach its model. Prefer `--proxy` with one command, or the launcher, over a permanent setting.

### SDKs and your own agents

Only the base URL changes. The key stays where it is.

```python
from anthropic import Anthropic
client = Anthropic(base_url="http://127.0.0.1:4320/anthropic")

from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:4320/openai/v1")
local = OpenAI(base_url="http://127.0.0.1:4320/ollama", api_key="ollama")   # with --proxy-upstream ollama=…
```

```js
import Anthropic from '@anthropic-ai/sdk';
const client = new Anthropic({ baseURL: 'http://127.0.0.1:4320/anthropic' });

import OpenAI from 'openai';
const openai = new OpenAI({ baseURL: 'http://127.0.0.1:4320/openai/v1' });
```

### Which session a call belongs to

Calls are grouped by the first of these that applies:

1. An id the agent sends: Claude Code's session, Codex's thread, or an `x-session-id` header.
2. The name you give, in an `x-inspector-session` header or in the base URL: `http://127.0.0.1:4320/s/my-run/openai/v1`. Inspector headers are removed before the call is passed on.
3. The earlier response a request names (`previous_response_id`).
4. The conversation it repeats and goes on from. This is a guess, and the session says **session inferred**.

Otherwise the call starts a session of its own. Give two runs that open with the same words a name each. A subagent of your own agent is a session of its own too, unless you give it the same name.

## What you see

![Details of a Codex model call that telemetry and the proxy both recorded. The Overview opens with a box, Joined from telemetry and the proxy: the bodies and how the call ended (complete) come from the proxy, the tokens from telemetry, and the cost was not logged. It was sent over a WebSocket. Below are the call's tokens, the spawn_agent call it asked for, its response text and your prompt, and beside Overview are the Request, Response and Raw JSON tabs.](images/session-proxy.png)

*A **Codex** call seen by both. The box at the top says which source each fact comes from. The **Request** and **Response** tabs are there only because of the proxy: Codex logs no bodies.*

Each session with recorded calls has a **Capture** line above its rows. Open it for how many calls each source saw, how they ended, how the session was found, which upstream and API were used, gaps, and where the two sources disagree.

- **proxy only** / **telemetry only**: just one of the two has this call.
- **reported by the agent**, on a tool call: the model asked for it, and the agent sent back a result. No telemetry says whether you approved it, how long it ran, or whether it ran as asked.
- **read from the request**, on a prompt: taken from what the agent sent, as no prompt was logged. What Claude Code asks beside its work (a session title, a prompt suggestion) is no prompt of yours: it is told by what it asks (seen in Claude Code 2.1.356) and labelled as its telemetry labels it.
- **≠ sources disagree**: open the row to see both values. Totals use telemetry's. How a call ended is the proxy's word, when it saw the end.
- **possibly the same call**: see [below](#with-telemetry).

A session the proxy alone recorded shows **no cost**, also before its first call ended or when all of them failed. The proxy sees tokens, not prices, and the inspector never works a cost out. [Session compare](compare.md#estimated-costs) does, from public list prices, and marks it as an estimate.

All three APIs are shown in one format, so the list, graph, flow, provenance, [session compare](compare.md) and [export](ui-guide.md#export-a-session) work the same way for each. The **Raw JSON** tab shows each body as it was sent. A request that sends only what is new, as Codex's do over WebSocket, shows the earlier conversation rebuilt from the calls recorded before it, and says where that ends if one was missed.

### With telemetry

The session list labels each session, under its agent's mark, with where it was recorded: **OTLP**, **PROXY** or **BOTH**.

When an agent also sends telemetry, both records stay on disk as they came, and are joined when read. It doesn't matter which arrives first. The proxy supplies the bodies and how a call ended. Telemetry supplies prompts, decisions, tool runs and cost. Each call counts once.

- **Claude Code**: both name the provider's request id, so the match is exact. Until telemetry logs that id, a call is matched by its whole request. With `--proxy-no-bodies` there is no request to compare, so a call can show twice until its end is logged.
- **Codex** logs no request id. A call is matched by its thread, model, the start time its request carries, its tokens and its tool calls. If more than one call fits, it stays a row of its own, marked **possibly the same call**, and is left out of the totals and diagrams, with the tools it asked for. A call that started at another time, or asked for other tools, is another call and counts. [`session-compare`](compare.md) names it in a note, and sends nothing of it with a question.

## What a custom base URL changes

The proxy changes nothing in a call, but some agents behave differently when their base URL is not their provider's. For Claude Code, as [documented](https://code.claude.com/docs/en/llm-gateway-protocol) in December 2026:

- Fine-grained tool streaming is off by default, so a long tool input arrives in one piece. Set `CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=1` to turn it on.
- Remote Control is not available.
- `/status` says that the organization policy was not fetched.
- Trace context is not passed on unless you set `CLAUDE_CODE_PROPAGATE_TRACEPARENT=1`.

The list can change with each release. The Capture line shows whether calls used fine-grained tool streaming and which beta features they asked for, so you can tell runs with different settings apart. For a study of an agent's normal behavior, telemetry alone leaves its connection as it is.

Bedrock, Vertex AI and Foundry have endpoints and signatures of their own, and are not supported.

## What is stored

Events go to `events/` in the [data folder](configuration.md#data-folder) with the others, and bodies to `proxy-bodies/`, decompressed.

- **Credentials are never stored.** Only the headers on a fixed list are kept, and none that carries a key, a cookie or an account id. Values in a URL's query are left out, except `beta` and `api-version`.
- **Bodies can still contain secrets**: whatever the agent read or was told. Treat the data folder as private, or use `--proxy-no-bodies`.
- A body over 64 MiB is passed on in full but not kept, and so is one that arrives while 256 MiB wait to be written. The call says so.
- If saving fails, for example on a full disk, the inspector prints a warning, calls go on, and the session shows a gap once saving works again.

## Limits

- It sees calls, not what happens on the computer. Commands that Codex runs inside one tool call of its code mode, for example, are only in its telemetry.
- Thinking is recorded as the provider sends it: for Claude Code that is often no text at all.
- How a call ended is not known when the inspector stopped unexpectedly while it ran. The call says **end unknown**, and counts as neither complete nor cut off.
- The proxy speaks HTTP/1.1 to agents and providers.

See [Security and privacy](../SECURITY.md) for who can reach the port.
