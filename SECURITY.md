# Security and privacy

## Report a vulnerability

Report vulnerabilities privately using **Security → Report a vulnerability** on the upstream repository. Include the affected version, OS, impact and steps to reproduce using synthetic data. [Submit a private report](https://github.com/ionionascu/coding-agent-inspector/security/advisories/new). Security fixes target the current release.

## What stays on your machine

The inspector is intended for local use on a trusted computer. It runs entirely on that computer: it receives events from the agent on a local port, stores them on disk and serves the page from another local port. It sends nothing to any other service, and the page loads nothing from the internet. The agent itself still talks to its model provider as usual.

## What it stores

The launchers turn on full capture for the agent process they start: your prompts, the model's responses, tool arguments and output and, for Claude Code, the complete API request and response bodies. These can contain source code, file paths, shell commands, environment variables, tokens and other credentials from the session. The inspector stores all of it in plain text:

- `data/events/<session-id>.jsonl` holds every received event, one JSON line each. The app loads these files when it starts.
- `data/raw-bodies/` holds the raw API request and response files written by Claude Code (file mode).

`data/` is under the folder you start the inspector from. Treat it as private:

- Use a private data directory on a trusted computer, and keep captures out of public issues, attachments and screenshots. Use synthetic sessions when reporting bugs.
- Git ignores the default `data/` directory. If you set `--data-dir` or `--raw-bodies-dir`, keep those paths outside any checkout or add them to your local Git excludes.
- If you enable capture for every Claude Code or Codex session in your user settings, every session in every project is recorded. Claude Code also keeps writing raw body files to the configured folder while the inspector is not running.
- A session exported with `scripts/export-session.mjs` holds whatever the capture holds, including any credentials in it.

To clear the data, stop the app and delete the contents of `data/`. Deleting while it runs also works, but the page still shows the old data until you restart.

## Network exposure

Keep the default loopback bindings. Both ports listen on 127.0.0.1 and accept only `Host: 127.0.0.1`, `localhost` or `[::1]` (add others with `--allow-host`). Anyone who can reach the ports can read every captured session, so binding to another address (`--host`) exposes them to that network.

- The WebSocket accepts only the inspector's own page as `Origin`.
- The OTLP port refuses browser requests (any `Origin` header) and content types other than `application/x-protobuf` and `application/json`. It also refuses bodies over 512 MiB, before or after decompression.
- Raw body files are only read from inside the raw-bodies folder (`--raw-bodies-dir`, default `data/raw-bodies`), after resolving symlinks, and references to them are stored relative to that folder.

See [Install](docs/install.md) and [Configuration](docs/configuration.md) for setting it up.
