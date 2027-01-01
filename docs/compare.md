# Compare sessions

`session-compare` shows two to four captured sessions side by side: a column per session, a row per model request. Use it to see how the same prompt went with another model or another agent, how two prompts went with the same one, or how agents of your own differ.

It is a program apart from the inspector, in the same download. It reads the inspector's [data folder](configuration.md#data-folder), never writes to it, and works whether or not the inspector is running.

![Session Compare with three sessions given the same prompt, side by side: Claude Code with Opus 5.6, Claude Code with Haiku 5.5 and Codex with gpt-6-sol. The first cell of each column sums up its requests, tool calls, how the calls asked for together ran, tokens, cost, time and failures, and each row below holds one model request of each, with its tool calls and their results.](images/session-compare.png)

*Three real runs of one prompt on a small demo project with a planted bug. Project paths were shortened for the screenshot.*

## Start it

Capture at least two sessions with the inspector first ([Install](install.md)). Then start `session-compare`. It finds the sessions in the inspector's data folder; if you start the inspector with `--data-dir`, give it the same one. The inspector can keep running.

**macOS or Linux**

```sh
cd ~/coding-agent-inspector
./session-compare
```

**Windows (PowerShell)**

```powershell
Set-Location "$HOME/coding-agent-inspector"
.\session-compare.exe
```

In a [source build](install.md#build-from-source), `cargo build --release --locked` builds it beside the inspector: run `./target/release/session-compare` from the source folder.

Open the link it prints, <http://127.0.0.1:7071>. Add sessions there by id, or by searching their title, agent or model. The title is the one its agent asked for, else the first prompt, as in the inspector. The address names the sessions and the view, so a comparison can be bookmarked. Press **Ctrl+C** in its terminal to stop it.

You can also name the sessions when you start it. The start of an id is enough when no other session's id starts the same way:

```sh
./session-compare <session id> <session id> [<session id> [<session id>]]
```

| Option | Default | What it does |
| --- | --- | --- |
| `--data-dir` | `.coding-agent-inspector` in your home folder | The inspector's data folder |
| `--raw-bodies-dir` | `<data-dir>/raw-bodies` | Folder of the raw API bodies, if the inspector uses another one |
| `--port`, `--host` | `7071`, `127.0.0.1` | Where the page is served |
| `--allow-host` | | Another host name to accept |
| `--explain-model` | `claude-haiku-5-5` | The Claude model that answers questions |
| `--web-dir` | | Serve the page's files from this folder, see [Change the page](#change-the-page) |

## Read the page

- **OTLP**, **PROXY** or **BOTH** at the top of each column, and in the search, says where the session was recorded, as in the inspector. Compare sessions recorded differently with care: the proxy sees no approvals, no cost (see [Estimated costs](#estimated-costs)) and no run time of a tool, and misses what Codex runs inside one tool call, so such a session can show fewer tool calls and failures than the same work logged by telemetry.
- **The first cell** of a column describes the session: its id, title, first prompt, agent, models, requests, tool calls, tokens, cost, time, what went wrong, and its subagents. Sessions given the same first prompt are marked. The whole prompts are compared, from the log or else the request body, and spacing counts, since code indented otherwise is another program. When neither was captured, nothing is marked. A prompt that was logged hidden or not at all is read from the body of its request.
- **Cyber access** in the first cell tells which safeguards for security work the calls ran under, when at least one of the sessions has it captured. For OpenAI's models it is the Daybreak program each request asked for and each answer names, which only [the proxy](proxy.md) records. For Claude it is what the API says when it refuses a request for cyber reasons: the account's tier in the Cyber Verification Program, or that you can apply for it. A session without any of this says *not logged*, which doesn't mean that it had no such access ([limits](limitations.md#what-is-and-isnt-captured)).
- **Each next cell** is one model request, in time order: what it was given (your prompt, or a subagent's task), what the model answered, its tool calls with the start of each result, then when it was sent, how long it took, its tokens and its cost. Refused, failed, cut off, discarded and cancelled requests are marked, as are failed, rejected and blocked tool calls, by the same [rules](limitations.md) as in the inspector. When the end of a tool call was not logged, the result a later request gave the model tells how it ended. *Returned* means that its output was captured but not whether it succeeded.
- **⇣ one at a time** on a request means that its response asked for several tool calls together, but the agent ran them one after another (*partly*: some of them). **⇣** also stands before each call that waited while another one ran, and the request's details list the order, with what each call ran and when. **Several tools** in the first cell counts the session's requests that asked for several tool calls together: how many ran them one at a time, partly so, at the same time, and for how many the times don't tell. For Codex they are *likely* asked for together, since it doesn't log which response asked for a tool call. This can explain why one session took longer than another. No mark means that they ran at the same time, or that the logged times don't tell, as in a session that the proxy alone recorded ([limits](limitations.md#what-is-and-isnt-captured)).
- **All cells of a row are equally high.** They show the start of long texts. Click a cell for everything captured of that request. A tool call that a hook or a permission decision rewrote shows both what ran and what the model asked for. **S**, **M** and **L** set how high rows may get.
- **Subagents** have a colour and their name on each of their requests, which stand in time order among those of the main agent. Turn off **Subagents** to compare only the main agents.
- **A tool call whose own request was not captured** (its log was lost, say) takes no row, so that the requests after it stay beside those of the other sessions. It shows as *request not captured* with the next request of the same agent, or in the column's last cell, which then opens too. It counts among the tool calls, and a question names it apart from what that request asked for.
- **Calls recorded by [the proxy](proxy.md)** have the same cells, also for agents without telemetry. A call that is *possibly the same* as one telemetry logged takes no row and counts in no total: the next cell notes it. Where the two records of a call disagree, its details show both values (**≠**). Calls that the proxy could not save are noted where they are missing, and in the first cell. In a session of Claude Code that the proxy alone recorded, titles and suggestions are told by what they ask, and are side calls too.
- **By request** puts the nth request of each session on row n. **By prompt** starts each of your prompts on the same row in every session, so that a longer turn in one doesn't shift the rest. A prompt you sent while the agent was still working shows with the turn it starts, as in the inspector. One that no request answered shows in the column's last cell.
- **Side calls** are requests an agent makes on its own, such as session titles and prompt suggestions. They are hidden at first, but count in the totals. For an agent the inspector doesn't know, only titles and suggestions as Claude Code names them count as side calls: every other request shows.
- An agent the inspector doesn't know can log events of its own. They show with the next request, and those after the last request in the column's last cell.

Columns share the width of the window. When that leaves too little for each, they keep a readable width and the grid scrolls sideways. The page doesn't update by itself: **Reload** reads the sessions again.

## Estimated costs

Codex logs no cost, and neither does a session that the proxy alone recorded. Where a request has tokens and no logged cost, the page estimates one from public list prices, so that such a session can be compared with one of Claude Code. An estimate always starts with **≈** and says *estimated* (*est.* in a cell). It is never added to a logged cost: a session with both shows them side by side. The inspector itself, and the export, show only logged costs.

- **What it is:** the request's tokens (input, cache reads, cache writes, output) at the prices Anthropic and OpenAI publish, copied into [`rules/prices.toml`](../rules/prices.toml). The page says on which day they were last checked. Nothing is fetched. Prices for long prompts and for faster or slower service tiers are taken into account.
- **What it is not:** your bill. A Claude or ChatGPT subscription isn't billed by the token, and discounts, other providers of the same model, and what is billed beside tokens (web searches, for example) are left out. A session from before a price change is estimated at the later price.
- **What it assumes** is listed in the request's details. Codex's telemetry doesn't log the service tier, so the standard one is assumed: in Codex's fast mode, the real price is twice as high or more. The proxy records the tier and the kind of cache write in the response body. Without that body (`--proxy-no-bodies`), the standard tier and the cheaper cache writes are assumed. For a response that ended early, only the output counted until then is known.
- **What gets none:** a request without logged tokens, and one whose price isn't in the table: another model (such as `codex-auto-review`), a tier or region priced apart, or an answer by a fallback model, whose attempts are billed one by one. The same goes for a request with a step that is billed but left out of its logged tokens (the API compacted the conversation, or another model advised), and for one whose tokens are the sum of several steps where the price depends on the length of each prompt. Only the response body tells of these steps. A failed attempt gets none either when Claude Code sent the same request again and logged a cost for that: before Claude Code 2.1.349, that cost includes the failed attempts', so an estimate could count them twice. The first cell counts them and says why.

To add a model or correct a price, see [CONTRIBUTING.md](../CONTRIBUTING.md#teach-the-inspector-a-command).

## Ask a Claude model

With an Anthropic API key, you can ask Claude Haiku (or the model set with `--explain-model`) about what you see. Start `session-compare` with the key in its environment:

```sh
INSPECTOR_ANTHROPIC_API_KEY=... ./session-compare           # macOS or Linux
```

```powershell
$env:INSPECTOR_ANTHROPIC_API_KEY = "..."; .\session-compare.exe      # Windows PowerShell
```

![Three whole sessions ticked in Session Compare, with its question panel enlarged. Asked which of them saw its new test fail before fixing the bug, Claude Haiku answers that sessions A and C did and B did not. Asked whether B's test would have caught the bug, it says yes in principle, inferred from the logic rather than observed.](images/session-compare-ask.png)

*The panel on the right, enlarged in front: three whole sessions are selected, and a second question builds on the first answer.*

Click a cell to have it explained. To compare, tick cells, or select a whole row with **⇄** beside its number. Tick a column's first cell to ask about the whole session: all its requests, also the side calls and subagents the grid hides. Closing the panel keeps what you selected: a bar at the bottom opens it again or clears the selection. On a small screen, where the panel covers the grid, ticking a cell shows only that bar. Type a question or leave it empty, and ask on below the answer.

**What is sent.** Asking sends the captured content of the selected cells to the Anthropic API, billed to your key: prompts, answers, thinking, tool inputs and results, tokens and costs, with estimated costs named as estimates. That can include source code and secrets that the session saw. What recorded each session goes with it, so that a fact the proxy cannot see is not taken for a difference. So does which tool calls ran one after another though asked for together. Account attributes such as your email are left out, unless a captured text contains them. Nothing is sent until you ask. The key stays in the server. When a selection is too long for one question, every text is shortened to the same length, and long sessions may keep only their first and last requests. The page says when that happened.

An answer is a model's reading of the evidence and can be wrong. Sessions that differ in model, agent and prompt at once don't show which of these made the difference, and neither does a single run of each.

## Change the page

The page is plain HTML, CSS and JavaScript modules in [`assets/compare/`](../assets/compare), with no build step. The server never makes a page for a comparison: the browser fetches the sessions as JSON and draws them. To change the page without rebuilding, serve its files from the checkout and reload the browser:

```sh
cargo run --bin session-compare -- --web-dir assets/compare
```

`sizes.js` sets the sizes, `cells.js` turns a session into cells and lines columns up, `app.js` draws them. `logic.js` hands the page the inspector's own page logic, built into the binary: rebuild after changing that.
