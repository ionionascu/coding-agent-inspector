# Security and privacy

## Report a vulnerability

Report vulnerabilities privately using **Security → Report a vulnerability** on the upstream repository. Include the affected version, OS, impact and steps to reproduce using synthetic data. [Submit a private report](https://github.com/ionionascu/coding-agent-inspector/security/advisories/new). Security fixes target the current release.

## What stays on your machine

The inspector is intended for local use on a trusted computer. It runs entirely on that computer: it receives events from the agent on a local port, stores them on disk and serves the page from another local port. It sends nothing to any other service, and the page loads nothing from the internet. The agent itself still talks to its model provider as usual.

Two features are optional and send something.

With `--proxy`, an agent you point at it sends its model calls to the inspector, which passes each one, with the agent's own credentials, to the provider named in the path. Providers are fixed at startup (Anthropic, OpenAI, ChatGPT and those you add with `--proxy-upstream`), over HTTPS unless they run on this computer. Nothing is sent anywhere else, and the inspector makes no calls of its own there. See [Proxy mode](docs/proxy.md).

When the inspector was started with `INSPECTOR_ANTHROPIC_API_KEY`, each click on **Explain** in the flow sends one request to the Anthropic API (or `INSPECTOR_ANTHROPIC_BASE_URL`), or, for a block too long for one, one per part, at most 8. It holds the commands you picked, with their output, which can include secrets the commands printed, and their context: other commands that ran beside them or were asked for together with them, your prompt before them, the agent's text and the agent's name, version and OS. See [Explain terminal commands](docs/configuration.md#explain-terminal-commands). The page sends nothing without a click, answers are not stored, and the key stays in the server process. A program on your computer can also ask, without a click: see [Network exposure](#network-exposure).

`session-compare`, a program of its own in the same download ([Compare sessions](docs/compare.md)), only reads the capture. Started with the same key, it sends a question only when you ask one: the captured content of the cells you selected (prompts, answers, thinking, tool inputs and results), which can include source code and secrets, with your question and the answers before it.

## What it stores

`coding-agent-inspector claude` and `codex`, and the launchers, turn on full capture for the agent process they start: your prompts, the model's responses, tool arguments and output and, for Claude Code, the complete API request and response bodies. These can contain source code, file paths, shell commands, environment variables, tokens and other credentials from the session. The inspector stores all of it in plain text, in `.coding-agent-inspector` in your home folder or the folder you name with `--data-dir`:

- `events/<session-id>.jsonl` holds every received event, one JSON line each. The app loads these files when it starts.
- `raw-bodies/` holds the raw API request and response files written by Claude Code (file mode).
- `proxy-bodies/` holds the bodies of the calls recorded with `--proxy`. API keys, tokens, cookies and account ids sent in headers are never stored, and URLs are stored without the values in their query, except `beta` and `api-version`. The bodies themselves are stored whole and can contain secrets. `--proxy-no-bodies` stores no bodies and nothing that was said.
- `inspector.log` holds what an inspector in the background printed since it started: its addresses, folders and warnings, no captured content.

Started without `--data-dir` and `--raw-bodies-dir`, the inspector also moves what earlier versions kept in a local `data` folder there, and deletes that folder ([Sessions from earlier versions](docs/configuration.md#sessions-from-earlier-versions)). Treat the data folder as private:

- Use a private data directory on a trusted computer, and keep captures out of public issues, attachments and screenshots. Use synthetic sessions when reporting bugs.
- If you set `--data-dir` or `--raw-bodies-dir`, keep those paths outside any checkout or add them to your local Git excludes.
- If you enable capture for every Claude Code or Codex session in your user settings, every session in every project is recorded. Claude Code also keeps writing raw body files to the configured folder while the inspector is not running.
- A session exported with `scripts/export-session.mjs` holds whatever the capture holds, including any credentials in it.

To clear the data, stop the app and delete the contents of the data folder. Deleting while it runs also works, but the page still shows the old data until you restart.

## Running in the background

`coding-agent-inspector claude` and `codex` leave the inspector running after the agent ends and after you close the terminal, with its ports open, until you run `coding-agent-inspector stop` or shut down the computer. The agent they start doesn't get `INSPECTOR_ANTHROPIC_API_KEY`.

## Network exposure

Keep the default loopback bindings. Both ports listen on 127.0.0.1 and accept only `Host: 127.0.0.1`, `localhost` or `[::1]` (add others with `--allow-host`). Anyone who can reach the ports can read every captured session, so binding to another address (`--host`) exposes them to that network.

- `POST /api/stop`, which `coding-agent-inspector stop` uses, takes requests from this computer only, also with `--host`, and none that a browser marks (`Origin` or `Sec-Fetch-Site`), so no web page can stop the inspector. Any program on the computer can, the agents you monitor included. What happens while it is stopped is not recorded.
- The WebSocket accepts only the inspector's own page as `Origin`.
- `POST /api/explain`, which spends the API key, accepts only JSON with the inspector's own page as `Origin`, which keeps other web pages out. `Origin` is no password: any program on the computer that can reach the port, the agents you monitor included, can send it, and so can ask for explanations billed to the key. What it can ask is limited. The server writes the whole prompt from stored events. A request names events of one session, each command's events must be of one call of a terminal tool (no file read or edit, subagent or MCP tool), and it carries no text (only event ids, each command's outcome as a fixed word, and numbers). One request to the inspector asks at most 8 questions (the parts of a block too long for one), and at most 4 questions run at once.
- The proxy (`--proxy`, port 4320) listens on 127.0.0.1 only, also with `--host`, with the same `Host` check. It refuses requests a browser marks as its own (`Origin` or `Sec-Fetch-Site`), so a web page can't use it, and it never adds a credential: a call works only with the key its sender has. Any program on the computer can send calls through it, which are then recorded as a session.
- `session-compare` listens on a port of its own (7071), also on 127.0.0.1 only and with the same `Host` check, and anyone who can reach it can read every captured session. Its `POST /api/ask`, which spends the API key, accepts only JSON with its own page as `Origin`, with the same limits to what that keeps out. Unlike `/api/explain`, it takes a question in free text, and texts given as earlier answers. The evidence comes from the capture. A question holds at most 200,000 characters of it, and at most 4 run at once.
- The OTLP port refuses browser requests (any `Origin` header) and content types other than `application/x-protobuf` and `application/json`. It also refuses bodies over 512 MiB, before or after decompression.
- Raw body files are only read from inside the raw-bodies folder (`--raw-bodies-dir`, default `raw-bodies` in the data folder), after resolving symlinks, and references to them are stored relative to that folder.

See [Install](docs/install.md) and [Configuration](docs/configuration.md) for setting it up.
