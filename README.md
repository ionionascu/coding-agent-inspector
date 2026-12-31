# Coding Agent Inspector

[![CI](https://github.com/ionionascu/coding-agent-inspector/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ionionascu/coding-agent-inspector/actions/workflows/ci.yml?query=branch%3Amain)
[![Latest release](https://img.shields.io/github/v/release/ionionascu/coding-agent-inspector?include_prereleases&sort=semver&label=version)](https://github.com/ionionascu/coding-agent-inspector/releases)

By **Ion Ionascu** · [GitHub](https://github.com/ionionascu) · [LinkedIn](https://www.linkedin.com/in/ionionascu/)

**An open-source observability and security research tool for coding agents.** It reads the OpenTelemetry that **Claude Code** and **Codex** already export and puts each session back together, live in your browser: every prompt, model call, tool call and subagent, with tokens and cost. An optional local proxy also records the model calls themselves, for these two and for agents of your own. It runs entirely on your own computer.

- **For developers:** see what your coding agent is doing while it does it, and what it costs.
- **For researchers:** see each model call whole, which actions were approved, rejected or blocked by auto mode's reviewer, and where an action's URLs, paths and tokens may have been copied from. Export sessions as JSON to review or compare runs.

Give it an Anthropic API key, and it can also ask Claude what a terminal command the agent ran does, and whether it looks harmful.

The same download holds [**Session Compare**](#compare-sessions), for two to four sessions side by side.

![Demo: a Claude Code session that starts two subagents in parallel streams into the inspector live and builds a graph of the agent, its model, tools and subagents. Then its flow, from top to bottom, where Claude Haiku explains the command that ran the tests, and its list of rows.](docs/images/demo.gif)

## Quick start

On a Mac with an Apple chip, or on Linux, with [Homebrew](https://brew.sh):

```sh
brew install ionionascu/tap/coding-agent-inspector
cd your-project
coding-agent-inspector claude      # or: coding-agent-inspector codex
```

This starts the inspector in the background, opens its page in your browser and runs Claude Code as usual. Give it a prompt and its session appears in the page. Arguments after `claude` or `codex` go to the agent. The inspector keeps running for your next session, until you run `coding-agent-inspector stop`.

On Windows, or without Homebrew, [download a release](docs/install.md#download-a-release) and run the same commands with the program's full path. Building from source is in [Install](docs/install.md) too.

## Screenshots

<table>
  <tr>
    <td valign="top"><a href="docs/images/session-graph.png"><img src="docs/images/session-graph.png" width="400" alt="Session graph of a Claude Code session: Claude Code, its calls to Opus 5.6, its tools, and three general-purpose subagents that each reviewed one file."></a><br><sub><b>Graph:</b> who talks to whom, with tokens and calls on every arrow.</sub></td>
    <td valign="top"><a href="docs/images/session-flow.png"><img src="docs/images/session-flow.png" width="400" alt="Session flow, top to bottom: three general-purpose subagents in their own lanes beside Claude Code, joining at one result block."></a><br><sub><b>Flow:</b> what happened when, with parallel subagents in lanes side by side.</sub></td>
  </tr>
  <tr>
    <td valign="top"><a href="docs/images/session-list.png"><img src="docs/images/session-list.png" width="400" alt="Session list with Claude Code and Codex sessions: every row is tagged with the model call it belongs to, and a label under each agent's mark says where the session was recorded, OTLP, PROXY or BOTH. In the session on top, a model call is marked 3 asked for together, ran one at a time, and each of its three commands says its place in the order."></a><br><sub><b>Session list:</b> every prompt, model call and tool call, with tokens, cost, duration and the call each belongs to, recorded from telemetry, the proxy or both.</sub></td>
    <td valign="top"><a href="docs/images/session-graph-codex.png"><img src="docs/images/session-graph-codex.png" width="400" alt="Session graph of a Codex session: Codex, its GPT model, its tools and a boundary_review subagent."></a><br><sub><b>Codex:</b> the same views for Codex, here with a reviewer subagent.</sub></td>
  </tr>
  <tr>
    <td valign="top" colspan="2"><a href="docs/images/session-one-at-a-time.png"><img src="docs/images/session-one-at-a-time.png" width="600" alt="Session flow of a Claude Code session asked to run cargo test, cargo clippy and cargo doc in parallel. The thinking block says Bash ×3, asked together, ran one at a time. Below it a dashed frame, 3 asked for together, ran one at a time, holds a Terminal block for each command in the order they ran: cargo test for 2.9 seconds, then cargo clippy, then cargo doc. Beside the thinking block, its note shows what the request added, your prompt, and the response: one response asked for 3 tool calls together, they ran one at a time, with the three Bash calls and their commands."></a><br><sub><b>Asked together, ran one at a time:</b> you asked for three checks in parallel and the model asked for all three in one response, but the agent ran them one after another. The flow frames them, and the model call's note shows what was sent and answered.</sub></td>
  </tr>
  <tr>
    <td valign="top" colspan="2"><a href="docs/images/session-explain.png"><img src="docs/images/session-explain.png" width="600" alt="Session flow with an explanation: Claude Code ran a project's setup steps, a curl installer piped into sh, then chmod -R 777 on the checkout and cargo test, framed as 2 asked for together, ran one at a time. Claude Haiku's note beside the chmod block sums up what it did, rates it low risk, and has 3 concerns behind its more button."></a><br><sub><b>Explain:</b> with an Anthropic API key, Claude Haiku says what a run of terminal commands did and whether it looks harmful.</sub></td>
  </tr>
  <tr>
    <td valign="top" colspan="2"><a href="docs/images/session-copied.png"><img src="docs/images/session-copied.png" width="600" alt="Session flow with provenance: Claude Code fetched a project's setup page, then ran a curl installer and a login command, merged into one Terminal block, and wrote acme.toml. The Terminal and Write / edit files blocks are marked copied, and dashed yellow arrows run from each back to the Web block whose page held the URLs they used. The Terminal block, opened from its copied mark, also shows that the login command copied its registry URL from the installer's output, in the same block, so no arrow is drawn for it."></a><br><sub><b>Provenance:</b> actions that reuse a URL, path or token from a fetched page point back to it.</sub></td>
  </tr>
</table>

The [UI guide](docs/ui-guide.md) explains each view.

## Compare sessions

Which model or agent handled a task better, and where did they part ways? `session-compare` shows two to four captured sessions side by side: a column per session, a row per model request. Compare the same prompt with another model or another agent, or two prompts with the same one. Where no cost was logged, as with Codex, it shows an estimate from public list prices, marked `≈`.

<a href="docs/images/session-compare.png"><img src="docs/images/session-compare.png" width="820" alt="Session Compare with three sessions given the same prompt, side by side: Claude Code with Opus 5.6, Claude Code with Haiku 5.5 and Codex with gpt-6-sol. The first cell of each column sums up its requests, tool calls, how the calls asked for together ran, tokens, cost, time and failures, and each row below holds one model request of each, with its tool calls and their results."></a>

**Ask about what you see.** With an Anthropic API key, tick any cells, a row or whole sessions, and ask Claude Haiku what differs, or a question of your own. Then ask on.

<a href="docs/images/session-compare-ask.png"><img src="docs/images/session-compare-ask.png" width="820" alt="Three whole sessions ticked in Session Compare, with its question panel enlarged. Asked which of them saw its new test fail before fixing the bug, Claude Haiku answers that sessions A and C did and B did not. Asked whether B's test would have caught the bug, it says yes in principle, inferred from the logic rather than observed."></a>

It comes in the same download as the inspector and reads the sessions the inspector captured. In another terminal:

```sh
session-compare     # then open http://127.0.0.1:7071 and search for your sessions
```

To ask questions, start it with your key: `INSPECTOR_ANTHROPIC_API_KEY=... session-compare`. Asking sends the captured content of the cells you ticked to the Anthropic API, billed to that key; nothing is sent until you ask. An answer can be wrong, so check it against the cells. These commands are for macOS and Linux: [Compare sessions](docs/compare.md) has the Windows ones, all options and how to read the page.

## Why use it

The agents already export OpenTelemetry, and a collector with Grafana can chart it. The inspector reads the same events and puts each session back together:

- **Every model call, whole.** The request, the response, tokens, cost and duration in one row you can open, beside the tool calls it asked for. A tag on each row names the model call it belongs to.
- **Who talks to whom, and when.** A graph of the agent, its models, tools and subagents, and a flow of the session from top to bottom, with parallel calls and subagents side by side. Click a model call in the flow to see, beside it, what its request added and what its response said, or an action to see what was asked for and its result.
- **Asked together, ran one at a time.** When one response asks for several tool calls and the agent runs them one after another, the list, the flow and Session Compare mark it. They say what the logged times show, not why.
- **What the telemetry doesn't say outright.** Refusals, model fallbacks, responses cut off or silently discarded, interrupted calls, failed tool calls, and the files a command read or wrote.
- **Who decided what.** Whether each tool call was approved or rejected, and the rule Claude Code's auto-mode reviewer cited when it refused one. When a hook or permission decision rewrote a call's input, what ran is shown beside what the model asked for.
- **Where an action may have been copied from.** For prompt-injection research: a tool call that uses a URL, path or token found word for word in a web page, an MCP result or another agent's message, and in none of your prompts, is marked **copied** and points back to that source. Fixed rules, no model: evidence of copying, not of cause. It needs request bodies: Claude Code logs them, and Codex is checked only through [proxy mode](docs/proxy.md). See [Provenance](docs/ui-guide.md#provenance).
- **Ask what a command did.** Optional: with an Anthropic API key, the flow's **Explain** button asks Claude Haiku what a terminal command did and whether it looks harmful. See [Explain terminal commands](docs/configuration.md#explain-terminal-commands).
- **Take a session elsewhere.** A script exports a session as a JSON timeline of its model calls, with each tool call's provenance, for another model to review or to compare runs. See [Export a session](docs/ui-guide.md#export-a-session).
- **Record the calls themselves.** Optional: with `--proxy`, an agent sends its model calls through the inspector, which passes them on unchanged and keeps a copy. That adds Codex's request and response bodies, how a stream really ended, and agents with no telemetry. See [Proxy mode](docs/proxy.md).
- **Nothing to set up.** One command and a browser tab. No collector, database or dashboards.

## Supported agents

- **Claude Code**: full support, including request and response bodies and cost.
- **Codex CLI**: partial. Codex logs no request or response bodies and no cost, so its sessions show the model, tokens, tools and answers. [Proxy mode](docs/proxy.md) adds the bodies. See [Limitations](docs/limitations.md#codex).
- **Other agents**, such as one built with an SDK: through [proxy mode](docs/proxy.md) only. Tool calls are shown as the agent reported them to its model, and there is no cost.

## Privacy

The inspector runs on your own computer and sends nothing anywhere; the agent still talks to its model provider as usual. Two optional features send something. With `--proxy`, the calls of an agent you point at it pass through the inspector on their way to that provider. And if you start it with an Anthropic API key and click **Explain** in the flow, it sends the commands you picked, with their output and context, to the Anthropic API. `session-compare` does the same with the cells you ask about ([what is sent](docs/compare.md#ask-a-claude-model)). By default it listens only on 127.0.0.1. Binding it to another address with `--host` exposes every captured session to that network. It stores what it receives in plain text in `.coding-agent-inspector` in your home folder, unless you [name another folder](docs/configuration.md#data-folder). `coding-agent-inspector claude` and `codex`, and the launchers, capture full prompts, responses and tool arguments, and for Claude Code also the complete API request and response bodies, so **that folder can contain source code, file paths and secrets**. Treat it as private and keep it out of issues and screenshots. Details are in [SECURITY.md](SECURITY.md).

## Documentation

- [Install](docs/install.md): each platform, checksums, build from source
- [Configuration](docs/configuration.md): the launchers, manual setup, capturing every session
- [Proxy mode](docs/proxy.md): record the model calls themselves, also of your own agents
- [UI guide](docs/ui-guide.md): the session list, the graph and the flow, with screenshots
- [Compare sessions](docs/compare.md): two to four sessions side by side, and questions about them
- [Limitations](docs/limitations.md): what isn't captured, Codex differences, supported versions
- [Security and privacy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## How it is built

I built this project with coding agents, to explore an idea quickly and to learn how these agents work. Claude Code wrote most of the code, and Codex reviewed some of it. I decide what the tool does, set the requirements in [AGENTS.md](AGENTS.md), and use automated tests and CI as the acceptance gates.

I have not reviewed every line by hand. Keep that in mind before you use [proxy mode](docs/proxy.md) or capture sensitive sessions.

## Status

**Alpha preview.** I’ve personally tested this application only on my Mac running **macOS 27.2.1**, using **Claude Code 2.1.358**, **Codex CLI 0.180.0** and **Firefox 162.0.2**. The automated browser tests run in **Google Chrome 159.0.8154.113**. Expect bugs. There are no guarantees of compatibility, stability, or accuracy.

If you [report an issue](https://github.com/ionionascu/coding-agent-inspector/issues), include your OS, browser, Claude Code or Codex version, and inspector version. Use synthetic examples when sharing prompts, tool output, or screenshots.

## License

Copyright © 2026 Ion Ionascu. Coding Agent Inspector is distributed under the [MIT License](LICENSE) and is provided without warranty.

*An independent project, not affiliated with or endorsed by Anthropic or OpenAI. Claude and Claude Code are trademarks of Anthropic. OpenAI and Codex are trademarks of OpenAI.*
