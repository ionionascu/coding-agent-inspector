'use strict';
// Flow view of one session (route #/flow/<session id>): the session as a vertical block diagram,
// read top to bottom in time. Your first prompt is on top; under it come the steps the agent took:
// its model calls (thinking blocks), its tool calls (action blocks), the questions it put to you,
// its subagents and, once the session exited, its end. Steps that follow each other and do the same
// thing merge into one block. Steps that ran at the same time stand side by side and meet again at
// a join circle. A subagent runs in a lane of its own beside the agent that started it, and joins
// it again at a result block.
//
// Three stages, each callable from the tests (tests/js/flow.test.mjs):
//   build(session) → a tree of sequences ({type: 'seq'}), blocks ({type: 'block'}) and parallel
//                    groups ({type: 'par'}, one sequence per branch, or a 'wait' branch for an
//                    agent that waits for its subagents), and frames ({type: 'frame'}) around tool
//                    calls that one response asked for together and that ran one after another
//   layout(tree)   → where each block, line, join circle and lane goes; no DOM involved
//   render(list, sid) draws the layout as HTML blocks over an SVG of lines, in a scroll area that
//                    keeps its place as the diagram grows: new steps never scroll it.
// The session is read through the graph view's model (Graph.buildGraph(s).facts), which already
// tells who made each call, which calls and subagents still run, and which Agent call started each
// subagent. Uses the helpers and state defined in index.html (S, el, num, fmtTok, fmtCost, …).
//
// Explanations: when the inspector was started with an API key (S.explain, from /api/info), an
// action block of terminal commands has an Explain button. The server asks a model what the
// block's commands do and whether the agent was up to something harmful (POST /api/explain, see
// src/explain.rs). The answer shows as a note in a column right of the diagram, level with its
// block, so the diagram itself never moves. Notes live in this page only, per session.
//
// Model calls: an open block of model calls has a note in the same column, with what one of its
// calls sent and what came back (see `callNote`), read from the bodies by the server
// (GET /api/digest/<event id>, see src/digest.rs). It closes with its block.
//
// Actions: an open block of tool calls, or of questions to you, has such a note too, with what one of
// its calls was asked to do and what came back (see `actionNote`), read by the server
// (GET /api/action, see src/action.rs): the start of each text, and a long one whole once you open it.

const Flow = (() => {
  const MAIN = 'main';
  // A parallel group wider than this many branches merges its steps by kind, one branch per kind.
  const MAX_BRANCHES = 4;
  // Block details list at most this many of a block's calls. What was copied into a block's calls
  // (⧉ copied, opened on its own) lists at most MAX_PROV_DETAIL lines.
  const MAX_DETAIL = 30, MAX_PROV_DETAIL = 200;
  // Of a block's details, the lines that fit in `max`: a group per call ({ copied, lines }), lines
  // a text or { text, tip }. When they don't all fit, the lines of calls marked copied go first, so
  // the evidence behind the block's mark is never left out for other calls, then the rest, all in
  // time order; a last line says how many were left out.
  function fitDetail(groups, max) {
    const all = groups.reduce((n, g) => n + g.lines.length, 0);
    if (all <= max) return groups.flatMap(g => g.lines);
    const take = new Map();
    let room = max;
    for (const copied of [true, false]) for (const g of groups) if (!!g.copied === copied && room > 0) {
      const n = Math.min(g.lines.length, room);
      take.set(g, n);
      room -= n;
    }
    const out = groups.flatMap(g => g.lines.slice(0, take.get(g) || 0));
    const hidden = groups.filter(g => g.copied && (take.get(g) || 0) < g.lines.length).length;
    out.push(`… ${all - out.length} more` + (hidden ? ` (${plural(hidden, 'copied call')} among them: click ⧉ copied to list what was copied)` : ''));
    return out;
  }
  // Detail lines as drawn: their texts, and each one's full text when it has more (`tip`).
  const lineText = d => typeof d === 'string' ? d : d.text;
  const lineTip = d => typeof d === 'string' ? d : d.tip || d.text;
  const EXIT_COMMANDS = new Set(['exit', 'quit', 'clear']);
  // Tools that put a question to you, and how their block is titled.
  const ASK = { AskUserQuestion: 'Question to you', ExitPlanMode: 'Plan for your approval', request_user_input: 'Question to you' };
  // Geometry, in CSS pixels. BW: block width; HEAD, LH: header and text line heights; BPAD: block
  // padding; CHARS: characters per text line, to tell how many lines a text needs; VGAP: between
  // steps; HGAP: between branches; FORK, JOIN: room for lines to split and meet; JR: join circle
  // radius; LANE: margin of a subagent's lane around its blocks; WAIT: room for the line of an agent
  // that waits for its subagents; FRAME: margin of a frame around its blocks, below its title.
  const L = { BW: 300, PAD: 24, VGAP: 28, HGAP: 40, FORK: 16, JOIN: 16, JR: 7, HEAD: 20, LH: 17, BPAD: 8, CHARS: 44, CORNER: 8, LANE: 10, WAIT: 60, FRAME: 10 };
  const SIDE_KEY = 'ccv.flow.side';   // whether side model calls are shown, for every session

  // Model calls of an agent's own loop: Claude Code's main thread and its subagents' (agent:…), the
  // SDK's, and Codex's (which names none). The rest are side calls Claude Code makes on its own:
  // session titles, prompt suggestions, web page summaries, Codex's warm-up. Compaction is a side
  // call too, but it changes the conversation, so it is always shown.
  const MAIN_SOURCES = new Set(['repl_main_thread', 'main', 'sdk']);
  const RANK = { prompt: 0, model: 1, compact: 1, tool: 2, ask: 2, spawn: 2, end: 3 };
  const isSide = q => q != null && q !== '' && !MAIN_SOURCES.has(q) && !String(q).startsWith('agent:');
  const plural = (n, w, pl = w + 's') => `${n.toLocaleString()} ${n === 1 ? w : pl}`;
  const sum = (list, f) => list.reduce((t, x) => t + (f(x) || 0), 0);
  const uniq = list => [...new Set(list)];
  const $ = id => document.getElementById(id);

  // ------------------------------------------------------------ steps
  // Every step of the session, one per call, filed under the lane of the agent that took it ('main'
  // or 'agent:<id>', as the graph keys its icons). Each has a kind (prompt, model, compact, tool,
  // ask, spawn, end), an id that stays the same as the step goes on, its start and end, and `sort`,
  // where it goes in its lane: a tool call never goes before the model call that asked for it,
  // even when Claude Code started the tool while the response was still streaming.
  function steps(s, { side = false } = {}) {
    const g = Graph.buildGraph(s), f = g.facts;
    const lanes = new Map(), agents = new Map();
    const add = it => { if (!lanes.has(it.lane)) lanes.set(it.lane, []); lanes.get(it.lane).push(it); return it; };

    // Prompts. A background task's notification is not yours: it tells when the task (a subagent
    // launched in the background, say) ended. Nor is a message from another agent: a subagent's
    // hand-back (its report, shown in its result block) or a SendMessage (an action of its sender).
    // /exit, /quit and /clear end the session (see below). An agent's report is the last message it
    // sent (logs come in time order): an earlier one was an update on the way ("still investigating").
    // A notification that reached its agent mid-turn was logged as no prompt: its request body tells.
    const notices = new Map(), reports = new Map();
    const notice = (tn, e) => { if (tn.toolUseId && tn.end && !notices.has(tn.toolUseId)) notices.set(tn.toolUseId, { ts: e.ts_ms, ok: /^completed$/i.test(tn.status) }); };
    let exit = null;
    for (const e of f.evs) {
      for (const tn of Graph.bodyNotices(e)) notice(tn, e);
      if (e.name !== 'user_prompt') continue;
      const a = e.attrs || {}, p = a.prompt ?? a.prompt_text;
      const tn = Graph.taskNotice(p);
      if (tn) { notice(tn, e); continue; }
      const msg = Graph.agentMessage(p);
      if (msg) { if (msg.from && msg.text) reports.set(f.keyOf(msg.from), msg.text); continue; }
      if (EXIT_COMMANDS.has(a.command_name) && (a.command_source ?? 'builtin') === 'builtin') { exit = e; continue; }
      add({ kind: 'prompt', lane: f.keyOf(f.agentId(e)), id: 'p:' + e.id, start: e.ts_ms, end: e.ts_ms, sort: e.ts_ms,
        text: p, length: a.prompt_length, command: a.command_name, codex: !!e.rawName });
    }

    // Model calls: those that ended (api_request, or api_error), those still in flight, and those
    // over without an end logged (a request you cancelled, say: no tokens or cost are known). A call
    // keeps its id from when it is sent to when it ends: its request body's id when there is one,
    // else its request id (Codex logs no body id; its start already carries the request id).
    const rq2rb = new Map([...f.rb2rq].map(([rb, rq]) => [rq, rb]));
    const resp = new Map(), rqEnd = new Map(), asked = new Map(), askedIds = new Map();
    for (const e of f.evs) if (e.name === 'api_response_body' && e.attrs?.request_id) resp.set(e.attrs.request_id, e.summary || {});
    // The tools a response asked for: from its body, or else the tool calls that name its request.
    for (const c of f.calls) { const rq = c.a.request_id; if (rq) { if (!asked.has(rq)) asked.set(rq, []); asked.get(rq).push(c.label || c.name); } }
    for (const c of f.calls) { const rq = c.a.request_id; if (rq && !Codex.scripted(c.id)) { if (!askedIds.has(rq)) askedIds.set(rq, []); askedIds.get(rq).push(c.id); } }
    const model = (e, who, running, id, lost = null) => {
      const a = e.attrs || {}, q = a.query_source;
      if (isSide(q) && q !== 'compact' && !side) return;
      const rs = resp.get(a.request_id) || {};
      // How Claude Code says the call ended early (request_status, 2.1.349 and later): cut off or stopped.
      const early = e.name === 'api_request' ? Graph.requestStatus(a) : null;
      // Refused by its model (Graph.refusedCalls): ended in the refusal, or answered by a fallback.
      const rf = f.refused?.get(a.request_id) || null;
      const start = running ? e.ts_ms : Graph.sentAt(e) ?? e.ts_ms, end = running ? Math.max(f.now, start) : Math.max(e.ts_ms, start);
      add({ kind: q === 'compact' ? 'compact' : 'model', lane: who, id, rq: a.request_id, start, end, sort: start,
        model: a.model || e.summary?.model || rs.model || '', side: isSide(q), qsrc: q, running, noResult: !!lost, why: lost?.reason ?? null,
        failed: e.name === 'api_error', error: e.name === 'api_error' ? `${a.status_code ?? ''} ${a.error ?? ''}`.trim() || 'error' : null,
        tin: (num(a.input_tokens) || 0) + (num(a.cache_read_tokens) || 0) + (num(a.cache_creation_tokens) || 0), tout: num(a.output_tokens) || 0,
        cost: num(a.cost_usd), dur: running || lost ? null : end - start, text: rs.text || '', tools: rs.tool_uses ? rs.tool_uses.map(t => t.name) : asked.get(a.request_id) || [],
        // The calls its agent was to run. What the provider ran itself (srvtoolu_…) had its result within the response.
        asks: rs.tool_uses ? rs.tool_uses.map(t => t.id).filter(id => id && !String(id).startsWith('srvtoolu_')) : askedIds.get(a.request_id) || [],
        cut: early === 'failed', stopped: early === 'cancelled', unseen: e.name === 'api_request' && Graph.endUnknown(a), discarded: !early && f.discarded.has(a.request_id),
        refused: rf?.kind === 'refused', fallback: rf?.kind === 'fallback', refusal: rf,
        // The inspector found the block indices of its saved stream discontinuous.
        gap: rs.stream_integrity?.status === 'incomplete' });
    };
    for (const { e, who } of f.ends) {
      const rq = e.attrs?.request_id;
      if (rq) rqEnd.set(rq, Math.max(rqEnd.get(rq) ?? -Infinity, e.ts_ms));
      model(e, who, false, 'm:' + (rq2rb.get(rq) ?? rq ?? 'ev' + e.id));
    }
    for (const b of f.inflight) { const a = b.e.attrs; model(b.e, b.who, true, 'm:' + (a.request_body_id ?? a.request_id ?? b.id)); }
    for (const b of f.lost) { const a = b.e.attrs; model(b.e, b.who, false, 'm:' + (a.request_body_id ?? a.request_id ?? b.id), b); }

    // Tool calls. An Agent call starts a subagent, drawn as the subagent's lane (below), unless it
    // was rejected. A subagent's hand-back is its report, shown in its result block: its input
    // (needs OTEL_LOG_TOOL_DETAILS) rather than the message that quotes it. A task left running in
    // the background ends its call when the call returns: the call's block says it still runs, but
    // later steps don't run beside it.
    const handed = new Map();
    // What each tool call worked on, to name the calls provenance gives as sources.
    const callPreview = new Map();
    // The call behind each running session of a Codex thread. Calls come in time order, so a
    // write_stdin finds the last command started under its session's id.
    const sessions = new Map();
    // What a call did to a call or subagent started earlier (`how`, see BACK), and which one: `call`, or
    // `agent` (its key), neither when that is not known. null for a call that did nothing of the kind.
    const backOf = c => {
      if (c.stops || (c.name === 'TaskStop' && c.ok && !c.rejected)) return { how: c.stops?.idle ? 'idle' : 'stop', ...c.stops };
      // One that failed without an exit code never reached its command ("Unknown process id 7", seen in
      // Codex 0.180.0). With one, the command ended, whatever its code.
      const w = c.ok || c.a.exit_code != null ? Codex.stdinOf(c.name, c.a.tool_input) : null;
      return w && { how: w.how, call: sessions.get(c.who + ' ' + w.session) };
    };
    for (const c of f.calls) {
      callPreview.set(c.id, toolParamsPreview(c.a));
      const opened = Codex.commandTool(c.name) ? Codex.sessionOf(c.a.output) : null;
      if (opened) sessions.set(c.who + ' ' + opened, c.id);
      if (Graph.AGENT_TOOLS.has(c.name) && !c.rejected) continue;
      if (Graph.HANDBACK_TOOLS.has(c.name) && !c.rejected) {
        const m = Graph.field(c.a.tool_input, 'message');
        if (m != null && String(m).trim()) handed.set(c.who, String(m).trim());
        continue;
      }
      const dur = num(c.a.duration_ms);
      const start = c.decision?.ts_ms ?? (c.result ? c.result.ts_ms - (dur || 0) : c.ts);
      const running = !!c.running;
      const end = c.result ? Math.max(start, c.result.ts_ms) : running && !c.bg ? Math.max(start, f.now) : start;
      const after = rqEnd.get(c.a.request_id), sort = after != null ? Math.max(start, after) : start;
      const ask = ASK[c.name];
      // start and end are where the step goes (after its response); run is when it actually ran.
      add({ kind: ask ? 'ask' : 'tool', lane: c.who, id: 't:' + c.id, start, end: Math.max(end, sort), sort, run: [start, end], name: c.label,
        cat: ask ? { key: 'ask:' + c.name, label: ask } : Graph.toolGroup(c.name, c.params), running, bg: !!c.bg,
        failed: !!c.rejected || c.ok === false, rejected: !!c.rejected, noResult: !c.result && !running && !c.rejected,
        // Refused by auto mode's reviewer (reviewerBlock in index.html): its label, else ''.
        blocked: reviewerBlock(c.decision),
        // Known only from the bodies the proxy recorded: asked for, and what the agent sent back.
        reported: !!(c.decision ?? c.result)?.reported,
        preview: ask ? question(c) : toolParamsPreview(c.a), dur: c.result ? dur : null,
        // What the list found it copied from untrusted content (toolProvenance in index.html).
        prov: s.provByTool?.get(c.id) ?? null, ran: s.ranByTool?.get(c.id) ?? null, back: backOf(c) });
    }
    // A call provenance checks that only the response asking for it lists, with no tool event (the
    // list's row of it, buildSession in index.html): an action whose run is unknown, with what was
    // found copied into what its model asked for.
    for (const r of s.rows.filter(r => r.proposal && !r.maybe)) {
      const e = r.proposal.resp, id = r.key.slice(5), name = r.view.tool, preview = r.view.l1;
      const start = e.ts_ms, sort = Math.max(start, rqEnd.get(e.attrs.request_id) ?? start);
      callPreview.set(id, preview);
      add({ kind: 'tool', lane: f.keyOf(f.agentId(e)), id: 't:' + id, start, end: sort, sort, run: [start, start], name,
        cat: Graph.toolGroup(name, {}), running: false, bg: false, failed: false, rejected: false, noResult: true, unknown: true,
        blocked: '', preview, dur: null, prov: r.prov, ran: s.ranByTool?.get(id) ?? null });
    }

    // Subagents: each starts where its Agent call was made (or at its first event) and joins its
    // parent again when it ends: its subagent_completed, the end of a foreground Agent call, or the
    // notification of a background one. One still running has not joined yet. The graph does not
    // read a background subagent's notification (it waits for subagent_completed); here it ends the
    // run, as the parent hears of it then.
    for (const n of g.nodes.values()) {
      if (n.kind !== 'agent') continue;
      const r = n.rec, c = r.call, notice = c ? notices.get(c.id) : null;
      const status = notice && n.status === 'running' ? (notice.ok ? 'done' : 'failed') : n.status;
      const start = Math.min(r.first, c ? c.ts : Infinity);
      const bg = truthy(Graph.field(c?.a?.tool_input, 'run_in_background'));
      const ends = [r.completed?.ts_ms, bg ? null : c?.result?.ts_ms, n.stop ? n.stop.ts_ms : notice?.ts, r.noEvents ? null : r.last].filter(Number.isFinite);
      const join = status === 'running' ? Infinity : Math.max(start, ...ends);
      agents.set(n.key, add({ kind: 'spawn', lane: n.parentKey, id: 'a:' + (c ? c.id : r.id), start, end: join, sort: start, join, key: n.key, node: n, status,
        running: status === 'running', failed: status === 'failed', stopped: status === 'stopped' && !n.stop, halted: !!n.stop, bg, ran: c ? s.ranByTool?.get(c.id) ?? null : null, report: handed.get(n.key) ?? reports.get(n.key) ?? null }));
    }

    // The end of the session: /exit, /quit or /clear with nothing logged after it.
    const exitTs = Graph.exitedAt(s.cevents ?? s.events);
    if (exitTs != null) add({ kind: 'end', lane: MAIN, id: 'end', start: exitTs, end: exitTs, sort: Infinity, command: exit?.attrs?.command_name });

    // Which calls one response asked for together, and how its agent ran them: one after another as the
    // list judges it (`apart`, ranApart in index.html), or at the same time (`atOnce`).
    const stepOf = new Map(), callRows = new Map();
    for (const r of s.rows) if (r.type === 'api' && !r.maybe) for (const k of r.aliases) callRows.set(k, r);
    for (const list of lanes.values()) for (const it of list) if (it.kind === 'tool' || it.kind === 'ask' || it.kind === 'spawn') stepOf.set(it.id.slice(2), it);
    for (const list of lanes.values()) for (const it of list) if (it.asks?.length > 1) {
      const its = it.asks.map(id => stepOf.get(id)).filter(Boolean);
      const row = callRows.get('api:rq:' + it.rq);
      it.likely = !!row?.several?.likely; it.apart = row?.ran?.ran ?? null; it.atOnce = atOnce(its);
      for (const x of its) x.askedBy = it;
    }

    // At the same time, a prompt goes before the thinking it starts, and thinking before its actions.
    for (const list of lanes.values()) list.sort((x, y) => x.sort - y.sort || RANK[x.kind] - RANK[y.kind] || x.start - y.start);
    return { s, g, f, lanes, agents, noCost: !!s.noCost, callPreview };
  }

  // How many of these steps of tool calls ran at the same time, when all whose run is known did (at one
  // moment), else 0. A call that was rejected never ran, one with no result logged or known from bodies
  // alone tells no run time, and one in the background returned before its task ended.
  function atOnce(its) {
    const runs = its.filter(i => i.kind === 'spawn' ? !i.stopped : !i.rejected && !i.noResult && !i.reported && !i.bg).map(i => i.run ?? [i.start, i.join]);
    return runs.length > 1 && Math.max(...runs.map(r => r[0])) < Math.min(...runs.map(r => r[1])) ? runs.length : 0;
  }
  const AT_ONCE = 'ran at the same time';
  // What the last line of a block of tool calls says of them: that they ran apart from others asked for
  // with them (`apart`), else whether one response asked for several of them, and that they ran at the same time.
  function ranFoot(its) {
    const own = apart(its);
    if (own || its.length < 2) return own;
    const by = its.map(i => i.askedBy).filter(Boolean), kinds = new Set(by).size;
    const asked = by.length === its.length && kinds === 1 ? 'asked together' : kinds < by.length ? 'some asked together' : '';
    const n = atOnce(its);
    return [asked && (by.some(m => m.likely) ? 'likely ' : '') + asked, n ? (n < its.length ? `${n} ` : '') + AT_ONCE : ''].filter(Boolean).join(', ');
  }
  // The tools a model call asked for, whether together, and how they ran.
  function askedFor(i) {
    if (i.asks.length < 2) return `→ ${counted(i.tools)}`;
    const how = i.apart ? RAN[i.apart.kind] : i.atOnce === i.asks.length ? AT_ONCE : '';
    return `→ ${counted(i.tools)} · ${i.likely ? 'likely ' : ''}asked together${how ? `, ${how}` : ''}`;
  }

  // The question an AskUserQuestion (or a plan an ExitPlanMode) put to you.
  function question(c) {
    const input = tryJson(c.a.tool_input);
    const q = Array.isArray(input?.questions) ? input.questions.map(x => x?.question).filter(Boolean).join(' · ') : '';
    return q || Graph.field(c.a.tool_input, 'question') || Graph.field(c.a.tool_input, 'plan') || toolParamsPreview(c.a);
  }

  // ------------------------------------------------------------ tree
  // Steps that may run side by side: model calls with model calls, tool calls with tool calls.
  const CLASS = { model: 'model', compact: 'model', tool: 'tool', ask: 'tool' };
  // Steps with the same key that follow each other merge into one block.
  const mergeKey = it => it.kind === 'tool' ? 'tool|' + it.cat.key : it.kind === 'model' ? 'model|' + (it.side ? it.qsrc : '')
    : it.kind === 'compact' ? 'compact' : null;
  const block = items => ({ type: 'block', id: items[0].id, kind: items[0].kind, lane: items[0].lane, items });
  const seq = (items, lane) => ({ type: 'seq', items, ...(lane ? { lane } : {}) });

  // The tree of a session: its main lane, with its subagents' lanes inside.
  function build(s, opts = {}) {
    const ctx = steps(s, opts);
    ctx.seen = new Set([MAIN]);
    const root = seq(laneItems(MAIN, ctx));
    // A lane the main lane does not lead to (subagents that name each other as parent) still shows,
    // after the main lane, with the lanes it leads to.
    for (const key of ctx.lanes.keys()) if (!ctx.seen.has(key)) { ctx.seen.add(key); root.items.push(...laneItems(key, ctx)); }
    walk(root, b => describe(b, ctx));
    copiedFrom(root, ctx);
    goesBack(root);
    let blocks = 0, stepsN = 0;
    walk(root, b => { blocks++; if (b.kind !== 'merge' && b.kind !== 'agent') stepsN += b.items.length; });
    const out = { root, blocks, steps: stepsN, agents: ctx.agents.size, noCost: ctx.noCost };
    Object.defineProperty(out, 'ctx', { value: ctx });
    Object.defineProperty(out, 'sid', { value: s.id });
    // The session's events as stored, spans and request bodies included (see `outputSources`).
    Object.defineProperty(out, 'events', { value: s.events });
    return out;
  }

  function walk(node, fn) {
    if (node.type === 'block') fn(node);
    else if (node.type === 'seq' || node.type === 'frame') for (const x of node.items) walk(x, fn);
    else if (node.type === 'par') for (const b of node.branches) walk(b, fn);
  }

  // The items of one lane: its steps, with a parallel group for each stretch of time in which
  // subagents it started were running.
  function laneItems(key, ctx) {
    const all = ctx.lanes.get(key) || [];
    const spawns = all.filter(i => i.kind === 'spawn').sort((x, y) => x.start - y.start);
    const rest = all.filter(i => i.kind !== 'spawn');
    // Subagents whose runs overlap share one parallel group, and join at one result block.
    const regions = [];
    for (const sp of spawns) {
      const last = regions[regions.length - 1];
      if (last && sp.start <= last.end) { last.end = Math.max(last.end, sp.join); last.spawns.push(sp); }
      else regions.push({ start: sp.start, end: sp.join, spawns: [sp] });
    }
    const out = [];
    let i = 0;
    for (const r of regions) {
      const before = [], inside = [];
      while (i < rest.length && rest[i].sort < r.start) before.push(rest[i++]);
      while (i < rest.length && rest[i].sort <= r.end) inside.push(rest[i++]);
      out.push(...units(before), ...region(r, inside, ctx));
    }
    out.push(...units(rest.slice(i)));
    return out;
  }

  // Subagents running at the same time, beside what their parent did meanwhile (or a line, while it
  // waits for them), then the block where their results come back.
  function region(r, inside, ctx) {
    const running = r.spawns.some(sp => sp.running), first = r.spawns[0];
    const branches = [inside.length ? seq(units(inside)) : { type: 'wait', id: 'w:' + first.id, running }];
    for (const sp of r.spawns) {
      const head = { type: 'block', id: 'h:' + sp.id, kind: 'agent', lane: sp.key, items: [sp] };
      let inner = [];
      if (!ctx.seen.has(sp.key)) { ctx.seen.add(sp.key); inner = laneItems(sp.key, ctx); }
      branches.push(seq([head, ...inner], sp.key));
    }
    return [{ type: 'par', kind: 'agents', id: 'j:' + first.id, branches, running },
      { type: 'block', id: 'r:' + first.id, kind: 'merge', lane: first.lane, items: r.spawns }];
  }

  // A run of steps without subagents: groups of steps that ran at the same time, then merged.
  // Tool calls that one response asked for together and that ran one after another (`ran`, ranApart
  // in index.html) go in a frame, a block each: merged, they would read like calls of several responses.
  function units(items) {
    const out = [];
    for (const g of cluster(items)) {
      const u = g.length === 1 ? block(g) : parallel(g), ran = g[0].ran?.ran, last = out[out.length - 1];
      if (!ran || g.some(i => i.ran?.ran !== ran)) out.push(u);
      else if (last?.ran === ran) last.items.push(u);
      else out.push({ type: 'frame', id: 'f:' + g[0].id, ran, items: [u] });
    }
    // Subagents beside them can leave one alone: its block then says it (see `apart`).
    return mergeUnits(out.map(u => {
      if (u.type !== 'frame') return u;
      if (u.items.length < 2) return u.items[0];
      walk(u, b => { for (const i of b.items) i.framed = true; });
      return u;
    }));
  }
  // What a block says of its calls that one response asked for together with others, when no frame
  // around them says so.
  const isApart = i => !!i.ran && !i.framed;
  const apart = its => {
    const own = its.filter(isApart), rans = own.map(i => i.ran.ran);
    return own.length ? `⇣ ${own.length < its.length ? own.length + ' ' : ''}${rans.some(r => r.likely) ? 'likely ' : ''}asked for with others, ${RAN[rans.every(r => r.kind === 'one') ? 'one' : 'partly']}` : '';
  };

  // Steps that overlap in time, consecutive and of the same class, form one group; any other step
  // is a group of its own. A step still running overlaps everything after it of its class. Tools
  // that ran while their response still streamed all go after it, where they would look like steps
  // of no length: their own run times tell whether they ran at the same time.
  function cluster(items) {
    const out = [];
    let cur = null, end = -Infinity, lo = Infinity, hi = -Infinity;
    for (const it of items) {
      const cls = CLASS[it.kind], [r0, r1] = it.run ?? [it.start, it.end];
      if (cur && cls && cur.cls === cls && (it.sort < end || (r0 < hi && r1 > lo))) {
        cur.items.push(it); end = Math.max(end, it.end); lo = Math.min(lo, r0); hi = Math.max(hi, r1);
        continue;
      }
      cur = { cls, items: [it] }; out.push(cur);
      end = cls ? it.end : -Infinity; lo = r0; hi = r1;
    }
    return out.map(c => c.items);
  }

  // Steps that ran at the same time, a branch each. Wider than MAX_BRANCHES, the steps merge by
  // kind (all reads in one branch, all terminal commands in another …), and the kinds past the
  // last branch share it. Steps all of one kind spread over the branches in order, so they still
  // stand side by side.
  function parallel(group) {
    let parts = group.map(it => [it]);
    if (parts.length > MAX_BRANCHES) {
      const by = new Map();
      for (const it of group) { const k = mergeKey(it) ?? it.id; if (!by.has(k)) by.set(k, []); by.get(k).push(it); }
      parts = [...by.values()];
      const n = group.length, k = MAX_BRANCHES;
      if (parts.length === 1) parts = Array.from({ length: k }, (_, i) => group.slice(Math.floor(i * n / k), Math.floor((i + 1) * n / k)));
      else if (parts.length > k) parts = [...parts.slice(0, k - 1), parts.slice(k - 1).flat()];
    }
    return { type: 'par', kind: 'parallel', id: 'j:' + group[0].id, branches: parts.map(p => seq([block(p)])), running: group.some(i => i.running) };
  }

  // Merges steps that follow each other: blocks of the same kind (three terminal commands in a
  // row), and turns of the agent's loop that do the same (thinking → terminal → thinking → terminal
  // reads as thinking ×2 → terminal ×2). Not a call that says of itself that it was asked for with others
  // (see `apart`): merged, it would say so of the other calls too.
  function mergeUnits(list) {
    const isBlock = u => u?.type === 'block';
    // A stop stays out of the block of what it stopped, so that its arrow shows.
    const stops = (b, a) => b.items.some(i => i.back?.call && BACK[i.back.how].arrow === 'stop' && a.items.some(x => x.id === 't:' + i.back.call));
    const same = (a, b) => isBlock(a) && isBlock(b) && !stops(b, a) && a.lane === b.lane && ![...a.items, ...b.items].some(isApart) && mergeKey(a.items[0]) != null && mergeKey(a.items[0]) === mergeKey(b.items[0]);
    const adjacent = us => {
      const out = [];
      for (const u of us) { const last = out[out.length - 1]; if (same(last, u)) last.items.push(...u.items); else out.push(u); }
      return out;
    };
    const out = adjacent(list);
    const thinking = u => isBlock(u) && u.kind === 'model' && !u.items[0].side, action = u => isBlock(u) && u.kind === 'tool';
    for (let i = 0; i + 3 < out.length;) {
      const [a, b, c, d] = out.slice(i, i + 4);
      if (thinking(a) && action(b) && same(a, c) && same(b, d)) { a.items.push(...c.items); b.items.push(...d.items); out.splice(i + 2, 2); }
      else i++;
    }
    return adjacent(out);
  }

  // ------------------------------------------------------------ text of a block
  // view: chip (what kind of step), title, text (wrapped over a few lines), foot (one line of
  // figures), detail (one line per call, shown when the block is opened), tip and status
  // (running, failed: all of its calls failed, warn: some did, done).
  const laneName = (lane, ctx) => lane === MAIN ? ctx.f.agentName : ctx.agents.get(lane)?.node.type || 'subagent';
  const base = p => /^[~.]?\//.test(String(p)) ? String(p).split('/').filter(Boolean).pop() || p : oneLine(p, 60);
  const mark = i => i.running ? '⏳' : i.rejected ? '⊘' : i.failed ? '✗' : i.refused ? '🚫' : i.cut ? '✂' : i.stopped ? '■' : i.unknown || i.unseen ? '?' : i.noResult ? '·' : '✓';
  const money = (c, ctx) => ctx.noCost ? '' : fmtCost(c);
  // Names with how often each occurs, in order of first occurrence: "Read ×2, Bash".
  const counted = names => { const m = new Map(); for (const x of names) m.set(x, (m.get(x) || 0) + 1); return [...m].map(([k, n]) => n > 1 ? `${k} ×${n}` : k).join(', '); };
  const lanesModels = (lane, ctx) => uniq((ctx.lanes.get(lane) || []).filter(i => i.kind === 'model' && !i.side && i.model).map(i => Graph.modelShort(i.model)));

  function describe(b, ctx) {
    const its = b.items, last = its[its.length - 1], n = its.length;
    const nFailed = its.filter(i => i.failed).length;
    let v;
    switch (b.kind) {
      case 'prompt': {
        const hidden = last.text == null || last.text === '<REDACTED>';
        const hint = last.codex ? 'set otel.log_user_prompt = true' : 'set OTEL_LOG_USER_PROMPTS=1';
        v = { chip: 'prompt', title: last.command ? `You · /${last.command}` : 'You',
          text: hidden ? `(prompt hidden, ${last.length ?? '?'} chars: ${hint})` : stripReminders(last.text) || String(last.text),
          foot: fmtTime(last.start), detail: [] };
        break;
      }
      case 'model': case 'compact': {
        const models = uniq(its.map(i => Graph.modelShort(i.model)));
        const who = laneName(b.lane, ctx);
        const tools = its.flatMap(i => i.tools);
        const running = its.filter(i => i.running).length;
        // Calls their model refused: a block of only those reads as refused, at a glance.
        const refused = its.filter(i => i.refused).length, fellBack = its.filter(i => i.fallback).length;
        const chip = b.kind === 'compact' ? 'compact' : refused === n ? 'refused' : last.side ? String(last.qsrc).replace(/_/g, ' ') : 'thinking';
        const title = b.kind === 'compact' ? `Compact conversation · ${models.join(' + ')}` : `${who} · ${models.join(' + ')}`;
        const text = last.running ? '⏳ waiting for the response…' : last.noResult ? `∅ no response logged (${last.why})` : last.failed ? `✗ ${last.error}`
          : last.refusal ? Graph.refusalText(last.refusal, 600) + (last.text ? ' · ' + oneLine(last.text, 300) : '')
          : last.text ? oneLine(last.text, 600) : tools.length ? (n === 1 ? askedFor(last) : `→ ${counted(tools)} · over ${plural(its.filter(i => i.tools.length).length, 'response')}`) : last.unseen ? '? how it ended is not known' : '';
        // Calls without a response logged have no tokens or cost: a block of only those shows none.
        const lost = its.filter(i => i.noResult).length, known = lost < n;
        const cost = known ? money(sum(its, i => i.cost), ctx) : '', dur = sum(its, i => i.dur), discarded = its.filter(i => i.discarded).length;
        const cut = its.filter(i => i.cut).length, stopped = its.filter(i => i.stopped).length, unseen = its.filter(i => i.unseen).length, gaps = its.filter(i => i.gap).length;
        const foot = [plural(n, 'call'), known ? `${fmtTok(sum(its, i => i.tin))} in / ${fmtTok(sum(its, i => i.tout))} out` : '', cost,
          dur ? fmtDur(dur) : '', n === 1 && last.text && last.asks.length > 1 ? `${last.asks.length} tools ${last.likely ? 'likely ' : ''}asked together` : '', running ? `${running} in flight` : '', nFailed ? `${nFailed} failed` : '', cut ? `${cut} cut off` : '', stopped ? `${stopped} stopped` : '', unseen ? `${unseen} end unknown` : '', discarded ? `${discarded} discarded` : '',
          refused ? `🚫 ${refused} refused` : '', fellBack ? `↪ ${fellBack} to fallback` : '', gaps ? plural(gaps, 'incomplete stream') : '',
          lost ? (known ? `${lost} without response` : 'no response logged') : ''].filter(Boolean).join(' · ');
        const detail = its.map(i => `${fmtTime(i.start)} ${mark(i)} ${Graph.modelShort(i.model)} · `
          + (i.noResult ? `no response logged (${i.why})` : `${fmtTok(i.tin)} in / ${fmtTok(i.tout)} out`)
          + (i.dur != null ? ` · ${fmtDur(i.dur)}` : '') + (i.failed ? ` · ${i.error}` : i.refusal ? ` · ${Graph.refusalText(i.refusal, 200)}`
            : i.text ? ` · ${oneLine(i.text, 100)}` : i.tools.length ? ` · ${askedFor(i)}` : '')
          + (i.gap ? ' · ⚠ incomplete response stream (block indices discontinuous)' : ''));
        v = { chip, title, text, foot, detail, refused };
        break;
      }
      case 'tool': {
        const labels = uniq(its.map(i => i.cat.label));
        // Calls with fragments copied from untrusted content: a mark on the block, and under each
        // call in its details, what was copied from where. A call rewritten before it ran (a hook
        // or a permission decision) was checked as it ran and as its model asked for it.
        const isCopied = p => p?.status === 'copied';
        const copied = its.filter(i => isCopied(i.prov) || isCopied(i.prov?.proposed)).length;
        // Each source is a call of its own (the server lists each once): named by what it worked
        // on, so that two fetches stay two. Two calls that worked on the same thing (two fetches
        // of one page) are told apart by their ids, in the line and in its tip. A source only in
        // the history the call's request builds on is marked inherited (direct ones are in that
        // request itself).
        const what = x => ctx.callPreview?.get(x.tool_use_id) || x.tool_use_id;
        const ids = new Map();   // a label as drawn -> the calls it names
        for (const i of its) for (const p of [i.prov, i.prov?.proposed]) if (isCopied(p)) {
          for (const m of p.matches) for (const x of m.sources || []) if (!isAgentMessage(x) && x.tool_use_id) {
            for (const label of [`${x.tool} (${oneLine(what(x), 60)})`, `${x.tool} (${what(x)})`]) {
              if (!ids.has(label)) ids.set(label, new Set());
              ids.get(label).add(x.tool_use_id);
            }
          }
        }
        const named = (x, w) => { const label = `${x.tool} (${w})`; return ids.get(label)?.size > 1 && w !== x.tool_use_id ? `${x.tool} (${w} · ${x.tool_use_id})` : label; };
        const origin = x => (x.origin === 'inherited' ? ' [inherited]' : '');
        // A message from another agent by its kind; a tool's result whose call id was not logged
        // by its tool alone.
        const unnamed = x => (isAgentMessage(x) ? `a message from ${x.agent || 'another agent'}` : !x.tool_use_id ? `${x.tool} (${NO_SOURCE_ID})` : null);
        const src = x => (unnamed(x) ?? named(x, oneLine(what(x), 60))) + origin(x);
        // Each line is cut to fit the block; its tip holds the whole fragment and sources.
        const srcFull = x => (unnamed(x) ?? named(x, what(x))) + origin(x);
        // Sources left out: how many, and of which origin when the answer counts them.
        const matchLine = (m, which, frag, from) => `    ⧉ ${frag}${which} copied from ${(m.sources || []).map(from).join(', ')}`
          + (m.more_sources ? ` and ${m.more_sources} more` + (provMoreSources(m) ? ` sources (${provMoreSources(m)})` : '') : '')
          + (m.also_in?.length ? ` (also appears in ${provAlso(m.also_in, b.lane !== MAIN).join(', ')})` : '');
        // A check that left part unread: the matches hold, but others may be missing.
        const partial = (p, which) => p.completeness !== 'partial' ? []
          : [`    ⚠ partial check${which}: ${p.gaps.map(g => PROV_GAP[g] || g).join(', ')}; other copies may be missing`];
        // A call not checked says why: no match is not
        // claimed, and no copied mark either. The tip holds the whole reason.
        const unchecked = (p, which) => [{ text: `    ⚠ not checked${which}: ${provWhy(p).map(g => PROV_GAP[g] || g).join(', ')}`,
          tip: `Not checked${which}: ${provWhy(p).map(g => PROV_REASON[g] || g).join('; ')}.` }];
        // Matches left out: how many were found, listed and of which origins, right after the
        // call's line, so a block's details cut short still say it; and the origins of those left
        // out on the last line. An older answer without counts says only how many more.
        const counts = (p, which) => {
          const c = provMatchCounts(p);
          return c ? [{ text: `    ⧉ ${c.total} fragments copied${which}, ${c.shown} listed: ${c.split}`,
            tip: `${c.total} fragments copied${which}, ${c.shown} listed. By origin: ${c.split}. Not listed: ${c.left}. ${PROV_ORIGINS_TIP}` }] : [];
        };
        const moreLine = (p, which) => {
          const c = provMatchCounts(p);
          return `    … and ${plural(p.more, 'more fragment')} copied${which}` + (c ? `: ${c.left}` : '');
        };
        const matchLines = (p, which) => p?.status === 'not_checked' ? unchecked(p, which) : !isCopied(p) ? [] : [
          ...partial(p, which), ...counts(p, which),
          ...p.matches.map(m => ({ text: matchLine(m, which, oneLine(m.fragment, 100), src), tip: matchLine(m, which, m.fragment, srcFull) })),
          ...(p.more ? [moreLine(p, which)] : [])];
        const provLines = i => !i.prov?.proposed ? matchLines(i.prov, '')
          : ['    ↻ ran with another input than its model asked for (a hook or a permission decision rewrote it)',
            ...matchLines(i.prov, ' (in what ran)'), ...matchLines(i.prov.proposed, ' (in what its model asked for)')];
        const groups = its.map(i => ({ copied: isCopied(i.prov) || isCopied(i.prov?.proposed),
          lines: [`${fmtTime(i.start)} ${mark(i)} ${i.name}: ${oneLine(i.preview, 160)}${i.blocked ? ' · ' + i.blocked : ''}`, ...backLines(i, ctx), ...provLines(i)] }));
        const running = its.filter(i => i.running).length, bg = its.filter(i => i.running && i.bg).length, rejected = its.filter(i => i.rejected).length;
        // Of the rejected, those auto mode's reviewer blocked: said so in the foot and in each detail line.
        const blocked = its.filter(i => i.blocked).length;
        // Calls only their response lists: asked for, with no event that tells their run.
        const unknown = its.filter(i => i.unknown).length;
        const reported = its.filter(i => i.reported).length;
        const dur = sum(its, i => i.dur);
        v = { chip: 'action', title: labels.join(' + '),
          text: n === 1 ? oneLine(last.preview, 600) : its.map(i => base(i.preview)).filter(Boolean).join(' · '),
          foot: [plural(n, 'call'), running - bg ? `${running - bg} running` : '', bg ? `${bg} in background` : '', rejected - blocked ? `${rejected - blocked} rejected` : '',
            blocked ? `${blocked} blocked by auto-mode reviewer` : '', nFailed - rejected ? `${nFailed - rejected} failed` : '',
            unknown ? `${unknown} with no tool event logged (run unknown)` : '',
            reported ? `${reported === n ? '' : reported + ' '}reported by the agent` : '', dur ? fmtDur(dur) : '', its.some(i => i.back?.likely) ? 'which task it stopped is inferred' : '', ranFoot(its)].filter(Boolean).join(' · '),
          detail: fitDetail(groups, MAX_DETAIL), fitted: true };
        if (copied) {
          v.prov = copied; v.foot = [v.foot, `${copied} copied from untrusted content`].join(' · ');
          // Opened from its mark: the copied calls alone, each with all that was copied.
          v.provDetail = fitDetail(groups.filter(g => g.copied).map(g => ({ lines: g.lines })), MAX_PROV_DETAIL);
        }
        break;
      }
      case 'ask':
        v = { chip: 'to you', title: last.cat.label, text: oneLine(last.preview, 600),
          foot: last.running ? 'waiting for your answer' : last.rejected ? 'declined' : last.failed ? 'failed' : last.noResult ? 'no answer logged' : 'answered', detail: [] };
        break;
      case 'agent': {
        const sp = last, nd = sp.node, models = lanesModels(sp.key, ctx);
        const status = { running: '● running', done: '✓ done', failed: '✗ failed', stopped: sp.halted ? '■ stopped by an agent' : 'no end event' }[sp.status];
        v = { chip: 'subagent', title: nd.type + (sp.bg ? ' (background)' : ''), text: nd.desc || oneLine(nd.prompt || '', 300),
          foot: [models.join(' + ') || 'model not known yet', status, apart(its)].filter(Boolean).join(' · '), detail: [] };
        break;
      }
      case 'merge': {
        const running = its.filter(i => i.running).length;
        const who = sp => `${sp.running ? '⏳' : sp.failed ? '✗' : sp.halted ? '■' : sp.stopped ? '·' : '✓'} ${sp.node.type}`;
        const line = sp => who(sp) + (sp.node.duration != null ? ` · ${fmtDur(sp.node.duration)}` : '');
        // Opened, one line per subagent: what it was asked to do, and the report it handed back.
        const detail = its.map(sp => who(sp) + (sp.node.desc ? ` · ${oneLine(sp.node.desc, 80)}` : '') + (sp.report ? `: ${oneLine(sp.report, 300)}` : ''));
        v = { chip: 'result', title: n > 1 ? `${n} subagent results` : `Result of ${last.node.type}`, text: its.map(line).join('   '),
          foot: running ? `waiting for ${plural(running, 'subagent')}…` : nFailed ? `${nFailed} failed` : '', detail };
        break;
      }
      case 'end':
        v = { chip: 'end', title: 'Session ended', text: `/${last.command}`, foot: fmtTime(last.start), detail: [] };
        break;
    }
    const running = its.some(i => i.running);
    v.status = running ? 'running' : nFailed && nFailed === n ? 'failed' : nFailed ? 'warn' : 'done';
    // Model calls a model refused: red when all of the block's calls were, else a warning.
    if (v.refused && !running) v.status = v.refused === n ? 'refused' : v.status === 'done' ? 'warn' : v.status;
    delete v.refused;
    v.badge = n > 1 && b.kind !== 'merge' ? '×' + n : '';
    // A block of terminal commands can be explained: how many there are, and which, so that a note
    // can tell when its block changed after it was asked for.
    if (isTerminal(b)) { v.explain = n; v.acts = its.map(i => i.id); }
    if (!v.fitted && v.detail.length > MAX_DETAIL) v.detail = [...v.detail.slice(0, MAX_DETAIL), `… ${v.detail.length - MAX_DETAIL} more`];
    delete v.fitted;
    // Lines with a longer text to show on hover keep it apart: `detail` stays the lines' texts.
    for (const k of ['detail', 'provDetail']) if (v[k]?.some(d => typeof d !== 'string')) {
      v[k + 'Tips'] = v[k].map(lineTip);
      v[k] = v[k].map(lineText);
    }
    v.tip = [v.title, v.text, v.foot].filter(Boolean).join('\n');
    b.view = v;
  }

  // ------------------------------------------------------------ where copies came from
  // A block of calls found copied from untrusted content (provenance) points back at the blocks
  // of their sources: a source call's own block or, for a message from a subagent (or what an
  // Agent call returned), the result block that brings it back. A source in the copying block
  // itself gets no arrow: merged with it, the block's details already name it. Nor does a source
  // the flow doesn't show. Sets `view.from`: the ids of those blocks, in the diagram's order.
  function copiedFrom(root, ctx) {
    const where = new Map(), order = new Map();
    walk(root, b => {
      order.set(b.id, order.size);
      if (b.kind === 'tool' || b.kind === 'ask') for (const i of b.items) where.set(i.id, b.id);
      if (b.kind === 'merge') for (const sp of b.items) { where.set(sp.id, b.id); where.set(sp.key, b.id); }
    });
    const blockOf = x => x.tool_use_id ? where.get('t:' + x.tool_use_id) ?? where.get('a:' + x.tool_use_id)
      : isAgentMessage(x) && x.agent ? where.get(ctx.f.keyOf(x.agent)) : undefined;
    walk(root, b => {
      if (!b.view?.prov) return;
      const from = new Set();
      for (const i of b.items) for (const p of [i.prov, i.prov?.proposed]) if (p?.status === 'copied') {
        for (const m of p.matches) for (const x of m.sources || []) {
          const id = blockOf(x);
          if (id != null && id !== b.id) from.add(id);
        }
      }
      if (from.size) b.view.from = [...from].sort((x, y) => order.get(x) - order.get(y));
    });
  }

  // ------------------------------------------------------------ stops and checks
  // What a call can do to one started earlier: its mark and words, and the arrow back (`stop`, `check` or,
  // for a stop of a subagent that was no longer running, none).
  const BACK = { stop: { text: '■ stopped', arrow: 'stop' }, interrupt: { text: '■ sent Ctrl+C to', arrow: 'stop' },
    input: { text: '↩ typed into', arrow: 'check' }, check: { text: '↩ checked on', arrow: 'check' }, idle: { text: '· asked to stop' } };
  // The line under a call in its block's details that names what it stopped, typed into or checked on.
  function backLines(i, ctx) {
    if (!i.back) return [];
    const { how, call, agent, likely } = i.back, nd = (agent ? ctx.agents.get(agent) : (how === 'stop' || how === 'idle') && [...ctx.agents.values()].find(sp => sp.id === 'a:' + call))?.node;
    const what = nd ? `subagent ${nd.type}${nd.desc && nd.desc !== nd.type ? ` (${nd.desc})` : ''}` : call ? ctx.callPreview.get(call) || call : null;
    const line = w => `    ${BACK[how].text}${likely ? ' (likely)' : ''} ${w}${how === 'idle' ? ', which was no longer running' : ''}`;
    return what ? [{ text: line(oneLine(what, 100)), tip: line(what) }] : [line(`${how === 'stop' || how === 'idle' ? 'a task' : 'a command'} whose start is not known`)];
  }
  // A block that stopped or checked on what another block started points back at that block: a
  // command's own, or the first one of a subagent's lane. None for one started in the block itself,
  // whose details name it. Sets `view.back`: [{ id, arrow }], in the order of the block's calls, one
  // for each block, a stop's when it was also checked on.
  function goesBack(root) {
    const where = new Map();
    walk(root, b => { if (b.kind !== 'merge') for (const i of b.items) { where.set(i.id, b.id); if (b.kind === 'agent') where.set(i.key, b.id); } });
    walk(root, b => {
      if (b.kind !== 'tool') return;
      const to = new Map();
      for (const { back } of b.items) if (back && BACK[back.how].arrow) {
        const id = where.get(back.agent ?? 't:' + back.call) ?? where.get('a:' + back.call), { arrow } = BACK[back.how];
        if (id != null && id !== b.id && to.get(id) !== 'stop') to.set(id, arrow);
      }
      if (to.size) b.view.back = [...to].map(([id, arrow]) => ({ id, arrow }));
    });
  }

  // ------------------------------------------------------------ layout
  // How many lines a block's text takes: as many as it needs, up to 3 for a prompt and 2 for the
  // rest, or 10 when the block is open.
  function textLines(b, open) {
    const t = b.view.text;
    if (!t) return 0;
    return Math.min(open ? 10 : b.kind === 'prompt' ? 3 : 2, Math.ceil(t.length / L.CHARS));
  }
  // `detail`: the lines it shows open (its details, or what was copied when opened from its mark).
  function blockHeight(b, open, detail = b.view.detail) {
    const v = b.view;
    return L.BPAD * 2 + L.HEAD + textLines(b, open) * L.LH + (v.foot ? L.LH : 0) + (open && detail.length ? detail.length * L.LH + 4 : 0);
  }

  // A line from p down to q, turning at height midY with rounded corners when they are not in line.
  function elbow(p, q, midY) {
    if (Math.abs(p.x - q.x) < 0.5) return `M${p.x} ${p.y}V${q.y}`;
    const sx = Math.sign(q.x - p.x);
    const r = Math.min(L.CORNER, Math.abs(q.x - p.x) / 2, Math.max(0, midY - p.y), Math.max(0, q.y - midY));
    return `M${p.x} ${p.y}V${midY - r}Q${p.x} ${midY} ${p.x + sx * r} ${midY}H${q.x - sx * r}Q${q.x} ${midY} ${q.x} ${midY + r}V${q.y}`;
  }

  // Where everything goes. The diagram is centred: each sequence runs down one axis, and a parallel
  // group spreads its branches evenly to both sides of it, then joins them at a circle back on the
  // axis. The lines between steps end in arrows. Returns { w, h, blocks: [{id, kind, x, y, w, h,
  // lines, open, prov, detail, tips, view}], edges: [{d, kind, live}], joins: [{id, x, y, r, live}],
  // lanes: [{id, x, y, w, h}], frames: [{id, x, y, w, h, title, note}] (only when there are any), copies and
  // backs: [{from, to, track, d}] (only when there are any; backs also have `arrow`) }. An edge
  // is live (drawn moving) while the step it leads to runs. A copy arrow runs from a block of
  // copied calls (`from`) back to a block they copied from (`to`), a back arrow from a block that
  // stopped or checked on something (see goesBack) to where that started, each on a track of a gutter
  // left of the diagram (see gutterArrows).
  // `open`: the blocks open; `provOpen`: those opened from their ⧉ copied mark, which show only
  // what was copied (`prov`).
  function layout(root, open = new Set(), provOpen = new Set()) {
    const out = { blocks: [], edges: [], joins: [], lanes: [], w: 0, h: 0 };
    const A = L.BW / 2;
    const edge = (d, kind, live) => out.edges.push({ d, kind, live: !!live });
    // How far each node reaches to the left (l) and right (r) of its axis.
    const ext = new Map();
    function measure(node) {
      let e;
      if (node.type === 'block') e = { l: A, r: A };
      else if (node.type === 'wait') e = { l: L.WAIT / 2, r: L.WAIT / 2 };
      else if (node.type === 'seq' || node.type === 'frame') {
        const m = node.type === 'frame' ? L.FRAME : 0;
        e = { l: 0, r: 0 };
        for (const it of node.items) { const x = measure(it); e.l = Math.max(e.l, x.l + m); e.r = Math.max(e.r, x.r + m); }
      } else {
        const total = node.branches.reduce((t, br) => { const x = measure(br); return t + x.l + x.r; }, 0) + L.HGAP * (node.branches.length - 1);
        e = { l: total / 2, r: total / 2 };
      }
      ext.set(node, e);
      return e;
    }
    // Places a node on axis ax from height y. Returns its top anchors (where lines into it end),
    // `out` (where the line from it starts), its bottom, and whether its last step still runs.
    function place(node, ax, y) {
      if (node.type === 'block') {
        const v = node.view, prov = provOpen.has(node.id) && !!v.provDetail, isOpen = prov || open.has(node.id);
        const detail = !isOpen ? [] : prov ? v.provDetail : v.detail, tips = prov ? v.provDetailTips : v.detailTips;
        const h = blockHeight(node, isOpen, detail), live = v.status === 'running';
        out.blocks.push({ id: node.id, kind: node.kind, x: ax - A, y, w: L.BW, h, lines: textLines(node, isOpen), open: isOpen, prov, detail,
          tips: detail.length ? tips : undefined, view: v });
        return { tops: [{ x: ax, y, live }], out: { x: ax, y: y + h }, bottom: y + h, running: live };
      }
      if (node.type === 'wait') return { tops: [{ x: ax, y, live: node.running }], out: { x: ax, y }, bottom: y, running: node.running, wait: true };
      if (node.type === 'seq') {
        let cy = y, first = null, prev = null;
        for (const it of node.items) {
          const r = place(it, ax, cy);
          if (prev) for (const t of r.tops) edge(elbow(prev.out, t, prev.out.y + Math.round(L.VGAP / 2)), 'seq', t.live);
          first ||= r; prev = r;
          cy = r.bottom + L.VGAP;
        }
        return { tops: first.tops, out: prev.out, bottom: prev.bottom, running: prev.running };
      }
      // A frame: its title, and its steps down the same axis. Lines lead to the frame and from it.
      if (node.type === 'frame') {
        const r = place(seq(node.items), ax, y + L.HEAD + L.FRAME), e = ext.get(node), h = r.bottom + L.FRAME - y;
        (out.frames ||= []).push({ id: node.id, x: ax - e.l, y, w: e.l + e.r, h, title: ranTitle(node.ran), note: ranNote(node.ran) });
        return { tops: [{ x: ax, y, live: r.tops.some(t => t.live) }], out: { x: ax, y: y + h }, bottom: y + h, running: r.running };
      }
      // A parallel group: branches side by side under the fork, lines down to the join circle.
      const by = y + L.FORK, placed = [];
      let left = ax - ext.get(node).l;
      for (const br of node.branches) {
        const e = ext.get(br), bax = left + e.l;
        placed.push({ r: place(br, bax, by), br, e, bax });
        left += e.l + e.r + L.HGAP;
      }
      const maxB = Math.max(...placed.map(p => p.r.bottom));
      const c = { x: ax, y: maxB + L.JOIN + L.JR };
      for (const { r } of placed) {
        const b = r.out, sx = Math.sign(c.x - b.x);
        const d = Math.abs(b.x - c.x) < 0.5 ? `M${b.x} ${b.y}V${c.y - L.JR}`
          : `M${b.x} ${b.y}V${c.y - L.CORNER}Q${b.x} ${c.y} ${b.x + sx * L.CORNER} ${c.y}H${c.x - sx * L.JR}`;
        edge(d, r.wait ? 'wait' : 'join', r.running);
      }
      out.joins.push({ id: node.id, x: c.x, y: c.y, r: L.JR, live: !!node.running });
      for (const { r, br, e, bax } of placed) {
        if (br.lane) out.lanes.push({ id: 'l:' + br.lane, x: bax - e.l - L.LANE, y: by - L.LANE, w: e.l + e.r + 2 * L.LANE, h: r.bottom - by + 2 * L.LANE });
      }
      return { tops: placed.flatMap(p => p.r.tops), out: { x: c.x, y: c.y + L.JR }, bottom: c.y + L.JR, running: !!node.running };
    }
    if (root.items.length) {
      const e = measure(root);
      // Placed again, right of a gutter, when arrows back need one: the arrows' heights, and so
      // their tracks, don't depend on where across the diagram goes.
      const run = shift => {
        Object.assign(out, { blocks: [], edges: [], joins: [], lanes: [] });
        delete out.frames;
        return place(root, L.PAD + shift + e.l, L.PAD);
      };
      let r = run(0), arrows = gutterArrows(out.blocks, leftOf(out.blocks)), shift = 0;
      if (arrows.length) {
        const n = Math.max(...arrows.map(c => c.track)) + 1;
        shift = COPY.GAP + (n - 1) * COPY.TRACK;
        r = run(shift);
        const left = leftOf(out.blocks);
        arrows = gutterArrows(out.blocks, left);
        for (const c of arrows) {
          (c.arrow ? out.backs ||= [] : out.copies ||= []).push({ from: c.from.id, to: c.to.id, track: c.track, ...(c.arrow && { arrow: c.arrow }),
            d: rounded(copyRoute(c, L.PAD + (n - 1 - c.track) * COPY.TRACK, left), COPY.R) });
        }
      }
      out.w = e.l + e.r + 2 * L.PAD + shift;
      out.h = r.bottom + L.PAD;
    }
    return out;
  }

  // Copy arrows (see copiedFrom), and those of stops and checks (see goesBack): each leaves its
  // block on the left, runs up (or down) a track of a gutter left of the diagram to its source's
  // height, and ends at its source's left side, the head there. An end whose side something else
  // stands left of (a block of another branch) is met at its top instead, from the gap above it. TRACK: between two tracks; GAP:
  // from the innermost track to the diagram; MAX: tracks at most (more arrows share the
  // outermost); IN, OUT: where an arrow meets a block's side, from its top, as head and as tail;
  // TOP_IN, TOP_OUT: where one meets its top, from its left edge; RISE_IN, RISE_OUT: how far above
  // the block it turns; R: corner radius. BACK_AT, BACK_RISE: how much further along a side or a top,
  // and above it, a stop's or a check's arrow meets a block, clear of a copy's.
  const COPY = { TRACK: 10, GAP: 18, MAX: 8, IN: 14, OUT: 30, TOP_IN: 18, TOP_OUT: 30, RISE_IN: 10, RISE_OUT: 5, R: 6, BACK_AT: 8, BACK_RISE: 3 };
  // Whether another of the placed `blocks` stands left of block b at height y. It looks only at the
  // blocks near that height: a long session has thousands, and as many arrows.
  function leftOf(blocks) {
    const down = [...blocks].sort((p, q) => p.y - q.y), tallest = blocks.reduce((h, b) => Math.max(h, b.h), 0);
    return (b, y) => {
      let lo = 0, hi = down.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (down[mid].y - COPY.RISE_IN <= y) lo = mid + 1; else hi = mid; }
      for (let i = lo - 1; i >= 0 && down[i].y + tallest + COPY.RISE_IN >= y; i--) {
        const o = down[i];
        if (o !== b && o.x + o.w <= b.x && y <= o.y + o.h + COPY.RISE_IN) return true;
      }
      return false;
    };
  }
  // Where an arrow meets block b, as its head or its tail. `left`: see leftOf.
  function copyEnd(b, left, head, arrow) {
    const at = arrow ? COPY.BACK_AT : 0, rise = arrow ? COPY.BACK_RISE : 0;
    const y = b.y + Math.min((head ? COPY.IN : COPY.OUT) + at, b.h - 4);
    return !left(b, y) ? { x: b.x, y, turn: y, side: true }
      : { x: b.x + (head ? COPY.TOP_IN : COPY.TOP_OUT) + at, y: b.y, turn: b.y - (head ? COPY.RISE_IN : COPY.RISE_OUT) - rise, side: false };
  }
  // The arrows between placed blocks, each on a track (0 nearest the diagram). The shortest go
  // nearest, and arrows share a track when the stretches of it they run along don't overlap.
  function gutterArrows(blocks, left) {
    const at = new Map(blocks.map(b => [b.id, b])), list = [];
    for (const b of blocks) for (const { id, arrow } of [...(b.view?.from || []).map(id => ({ id })), ...(b.view?.back || [])]) {
      const s = at.get(id);
      if (!s) continue;
      const ys = [copyEnd(b, left, false, arrow).turn, copyEnd(s, left, true, arrow).turn];
      list.push({ from: b, to: s, arrow, lo: Math.min(...ys), hi: Math.max(...ys), track: 0 });
    }
    const used = [];
    for (const c of [...list].sort((x, y) => (x.hi - x.lo) - (y.hi - y.lo))) {
      let k = 0;
      while (k < COPY.MAX - 1 && (used[k] || []).some(u => c.lo <= u.hi + 6 && u.lo <= c.hi + 6)) k++;
      (used[k] ||= []).push(c);
      c.track = k;
    }
    return list;
  }
  // The corners of arrow c on the track at x.
  function copyRoute(c, x, left) {
    const t = copyEnd(c.from, left, false, c.arrow), h = copyEnd(c.to, left, true, c.arrow);
    return [[t.x, t.y], ...(t.side ? [] : [[t.x, t.turn]]), [x, t.turn], [x, h.turn], ...(h.side ? [] : [[h.x, h.turn]]), [h.x, h.y]];
  }
  // A line through points joined by straight lines across and down, its corners rounded.
  function rounded(points, r) {
    const p = points.filter((q, i) => i === 0 || q[0] !== points[i - 1][0] || q[1] !== points[i - 1][1]);
    let d = `M${p[0][0]} ${p[0][1]}`;
    for (let i = 1; i < p.length - 1; i++) {
      const [ax, ay] = p[i - 1], [x, y] = p[i], [bx, by] = p[i + 1];
      const a = Math.min(r, Math.hypot(x - ax, y - ay) / 2, Math.hypot(bx - x, by - y) / 2);
      d += `L${x - Math.sign(x - ax) * a} ${y - Math.sign(y - ay) * a}Q${x} ${y} ${x + Math.sign(bx - x) * a} ${y + Math.sign(by - y) * a}`;
    }
    const [lx, ly] = p[p.length - 1];
    return d + `L${lx} ${ly}`;
  }

  // ------------------------------------------------------------ explanations
  // NOTE: the note column's geometry. W: note width; GAP: from the diagram's right edge to the
  // column; BAND: the column's margin around its notes; STACK: between two notes; LINK: where the
  // line to a note leaves its block and enters the note, from their tops; LINES: lines of text
  // (summary and explanation together) a closed note shows, at LINE pixels each; CHARS: characters
  // in a line, for estimates before the browser lays the note out. A closed note offers "more"
  // when its text overflows those lines, or it has concerns, which only an open note lists.
  const NOTE = { W: 320, GAP: 56, BAND: 12, STACK: 10, LINK: 14, LINES: 5, LINE: 17, CHARS: 48 };
  // The height a closed note's text is clipped to: its lines, and the gap between summary and
  // explanation (.fn-x's margin), so that whole lines show whichever of the two they belong to.
  const NOTE_CLIP = NOTE.LINES * NOTE.LINE + 4;
  // Limits of one request (the server's, see src/explain.rs). What one question to the model
  // holds is measured by size on the server, which asks about a block too long for one in parts
  // that together cover every command. `actions` only bounds the request: a block of more
  // commands is not asked about at all, as an answer must cover every command of the block.
  // Only the context (the commands around them) is cut to fit, to those nearest in time.
  const ASK_MAX = { actions: 1000, around: 20 };
  // The events of a call that tell its model and its response.
  const TURN_EVENTS = new Set(['api_request', 'api_error', 'api_response_body', 'assistant_response']);
  const isTerminal = b => b?.type === 'block' && b.kind === 'tool' && b.items.length > 0 && b.items.every(i => i.cat?.icon === 'terminal');
  function findBlock(node, id) {
    let hit = null;
    walk(node, b => { if (b.id === id) hit = b; });
    return hit;
  }
  // The terminal blocks that ran at the same time as block `id`: the other branches of its
  // parallel group (only the blocks the branches start with: those are the steps that overlapped).
  function peers(root, id) {
    let found = [];
    const top = br => br.type === 'block' ? br : br.type === 'seq' && br.items[0]?.type === 'block' ? br.items[0] : null;
    (function visit(node) {
      if (node.type === 'seq' || node.type === 'frame') node.items.forEach(visit);
      else if (node.type === 'par') {
        if (node.kind === 'parallel') {
          const tops = node.branches.map(top).filter(Boolean);
          if (tops.some(x => x.id === id)) found = tops.filter(x => x.id !== id && isTerminal(x));
        }
        node.branches.forEach(visit);
      }
    })(root);
    return found;
  }
  // A command's outcome, as one of the fixed words the server puts in words of its own (`Status`
  // in src/explain.rs).
  function statusOf(it) {
    if (it.running) return it.bg ? 'running_in_background' : 'running';
    if (it.rejected) return 'rejected';
    if (it.failed) return 'failed';
    if (it.noResult) return 'no_result';
    // Without a log of its run, that it gave a result is all that is known.
    if (it.reported) return 'returned';
    return it.bg ? 'succeeded_then_background' : 'succeeded';
  }
  // A call's exit code as a whole number (Claude Code logs attributes as strings), else null.
  const exitCode = c => {
    const v = c.a.exit_code, n = v == null || v === '' ? NaN : Number(v);
    return Number.isSafeInteger(n) ? n : null;
  };
  // What the page sends to POST /api/explain for block `id` of flow model `m`: the session shown,
  // the stored events (by id) that the server reads in full, every command of the block with
  // those beside it, and what only the page knows of each command: its outcome (a fixed word),
  // exit code and duration. No text: the server reads the agent, its task, the models and every
  // text from the events, and refuses events of other sessions or calls. Null when the block holds
  // no terminal commands, or one whose call is not known.
  // A block can merge several turns of the loop (thinking → command), each asked for by its own
  // call: every command names its turn (`turn`, an index into `turns`), and a turn that several
  // commands share is sent once.
  // Commands that one response asked for together but that ran one after another have a block each: those
  // of the other blocks go along as context (`before`, `after`), since one can prepare what the next runs.
  function askFor(m, id) {
    const b = findBlock(m.root, id);
    if (!isTerminal(b)) return null;
    const ctx = m.ctx, f = ctx.f, evs = f.evs;
    const calls = new Map(f.calls.map(c => [c.id, c]));
    const callOf = it => calls.get(it.id.slice(2));
    const action = it => {
      const c = callOf(it);
      if (!c) return null;
      return { events: uniq([c.decision?.id, c.result?.id].filter(x => x != null)), status: statusOf(it), exit_code: exitCode(c),
        duration_ms: it.dur ?? null, background: !!it.bg };
    };
    const items = b.items, actions = items.map(action);
    if (actions.some(a => !a)) return null;
    const before = Math.min(...items.map(i => i.start));
    // The events of the calls that asked, by request id, read in one pass: the first of each name.
    const rqs = new Set(items.map(i => callOf(i).a.request_id).filter(Boolean)), byRq = new Map();
    for (const e of evs) {
      const rq = e.attrs?.request_id;
      if (!rqs.has(rq) || !TURN_EVENTS.has(e.name)) continue;
      if (!byRq.has(rq)) byRq.set(rq, {});
      byRq.get(rq)[e.name] ??= e;
    }
    const lane = e => f.keyOf(f.agentId(e));
    const laneModels = (ctx.lanes.get(b.lane) || []).filter(i => i.kind === 'model' && !i.side);
    const laneCalls = laneModels.filter(i => i.model);
    // The turn that asked for command `it`: the model of its call (from the call's end, else its
    // response body, else the call itself, else the lane's last call before the command) and the
    // response that asked (its logged text, else its body). Else the agent's last text before
    // the command, only when it can be that call's: logged since the lane's last call before the
    // command was sent (the call that asked: an agent's loop sends one at a time), and naming no
    // other request (Codex logs its text while the call streams, before the page knows its
    // request). An earlier call's text would pass for the reason the agent ran this command:
    // none is sent then, nor when no call is known. Only the response is sent; the model tells
    // turns apart, and the server reads it from the events.
    const turnOf = it => {
      const c = callOf(it), rq = c.a.request_id, r = byRq.get(rq) || {};
      const end = r.api_request || r.api_error, body = r.api_response_body;
      const asking = laneModels.findLast(i => i.start <= it.start);
      const resp = r.assistant_response || body || (asking
        ? evs.findLast(e => e.name === 'assistant_response' && lane(e) === b.lane && e.ts_ms >= asking.start && e.ts_ms <= it.start
          && (!rq || !e.attrs?.request_id || e.attrs.request_id === rq))
        : null);
      const model = end?.attrs?.model || body?.summary?.model || c.a.model || laneCalls.findLast(i => i.start <= it.start)?.model || '';
      return { model, response_event: resp?.id ?? null };
    };
    const turns = [], seen = new Map();
    items.forEach((it, i) => {
      const t = turnOf(it);
      if (!t.model && t.response_event == null) { actions[i].turn = null; return; }
      const key = JSON.stringify([t.model, t.response_event]);
      if (!seen.has(key)) { seen.set(key, turns.length); turns.push({ response_event: t.response_event }); }
      actions[i].turn = seen.get(key);
    });
    // Your last prompt before them, as the main session logged it: not a task notification, a
    // message from another agent or a subagent's prompt (the server reads that as its task).
    const prompt = evs.findLast(e => e.name === 'user_prompt' && e.ts_ms <= before && Graph.yourPrompt(e));
    const sp = b.lane === MAIN ? null : ctx.agents.get(b.lane), spawn = sp?.node.rec?.call;
    const beside = peers(m.root, id).flatMap(x => x.items), mine = new Set([...items, ...beside]), together = new Set(items.map(i => i.ran?.ran).filter(Boolean)), others = [];
    if (together.size) walk(m.root, x => { if (isTerminal(x)) others.push(...x.items.filter(i => together.has(i.ran?.ran) && !mine.has(i))); });
    others.sort((x, y) => x.start - y.start);
    // The nearest first, so that a limit leaves out the farthest.
    const alongside = beside.map(action).filter(Boolean).slice(0, ASK_MAX.around), isBefore = i => i.start < before;
    const gap = i => (isBefore(i) ? before - i.start : i.start - Math.max(...items.map(x => x.start)));
    const near = new Set([...others].sort((x, y) => gap(x) - gap(y)).slice(0, ASK_MAX.around - alongside.length));
    const around = f => others.filter(i => near.has(i) && f(i)).map(action).filter(Boolean), earlier = around(isBefore), later = around(i => !isBefore(i));
    const left = beside.length + others.length - alongside.length - earlier.length - later.length;
    return {
      session: m.sid ?? null,
      // The call that started the subagent: the server reads its task and kind from it.
      task_event: spawn ? (spawn.result ?? spawn.decision)?.id ?? null : null,
      prompt_event: prompt?.reported ? null : prompt?.id ?? null,   // one read from a request is no event of its own
      turns,
      actions,
      alongside, ...(earlier.length && { before: earlier }), ...(later.length && { after: later }), ...(left && { left_out: left }),
    };
  }
  const notesOf = sid => { if (!F.notes.has(sid)) F.notes.set(sid, new Map()); return F.notes.get(sid); };
  // The evidence an answer for block `id` of flow model `m` rests on: the question the page sends
  // for it, as one string (its events, each command's outcome, exit code and duration, the turns,
  // the prompt and the commands around them), and where the server reads each command's output
  // (`outputSources`). A command still running when asked about keeps its id once it ends, but
  // its output, exit code or failure changes this, as does an output logged later on its tool
  // span or in a request body. Null when nothing can be asked for the block.
  function evidence(m, id) {
    const ask = m && askFor(m, id);
    return ask ? JSON.stringify({ ask, outputs: outputSources(m, ask) }) : null;
  }
  // FNV-1a (64 bits) of a text's UTF-8 bytes, in hex: `fnv64` in src/model.rs.
  function fnv64(text) {
    let h = 0xcbf29ce484222325n;
    const byte = b => { h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn; };
    for (const ch of String(text)) {
      const c = ch.codePointAt(0);
      if (c < 0x80) byte(c);
      else if (c < 0x800) { byte(0xc0 | c >> 6); byte(0x80 | c & 63); }
      else if (c < 0x10000) { byte(0xe0 | c >> 12); byte(0x80 | c >> 6 & 63); byte(0x80 | c & 63); }
      else { byte(0xf0 | c >> 18); byte(0x80 | c >> 12 & 63); byte(0x80 | c >> 6 & 63); byte(0x80 | c & 63); }
    }
    return h.toString(16).padStart(16, '0');
  }
  // The key a request body's summary lists for the result of tool call `id`: `tool_result_key`
  // in src/model.rs.
  const resultKey = id => fnv64('r:' + id);
  const flagOn = v => v === true || v === 'true';
  // Per flow model, its tool spans that carry an output, its request bodies, and by tool call the
  // response bodies that list it, read once.
  const outputIndex = new WeakMap();
  function outputsOf(m) {
    let ix = outputIndex.get(m);
    if (ix) return ix;
    ix = { byId: new Map(), spans: new Map(), bodies: [], asking: new Map() };
    for (const e of m.events) {
      ix.byId.set(e.id, e);
      const a = e.attrs;
      if (e.kind === 'span' && e.name === 'claude_code.tool') {
        const tid = a.tool_use_id || a['gen_ai.tool.call.id'];
        const out = (e.span?.events || []).find(x => x?.name === 'tool.output' && typeof x.attrs?.output === 'string');
        if (tid && out) {
          if (!ix.spans.has(tid)) ix.spans.set(tid, []);
          ix.spans.get(tid).push({ e, whole: !flagOn(out.attrs.output_truncated) });
        }
      } else if (e.name === 'api_request_body' && e.has_payload !== false && e.summary?.unparsed !== true) {
        ix.bodies.push(e);
      } else if (e.name === 'api_response_body') {
        for (const t of e.summary?.tool_uses || []) ix.asking.set(t.id, [...(ix.asking.get(t.id) ?? []), e.id]);
      }
    }
    const order = (x, y) => x.ts_ms - y.ts_ms || x.id - y.id;
    for (const l of ix.spans.values()) l.sort((x, y) => order(x.e, y.e));
    ix.bodies.sort(order);
    outputIndex.set(m, ix);
    return ix;
  }
  // Where the server reads each asked command's output from, beside the command's own events
  // (`output` in src/explain.rs), so that one logged after a note was asked for makes it stale:
  // for a Claude Code command (whose own events carry no output), the first tool span of its
  // session with a `tool.output` event, and, unless that output is whole, the first request body
  // of its session from the command's start whose summary lists the result's key, or lists no
  // keys (then only reading it tells). The ids of those events, in the order of the commands;
  // none for a command whose output its own events carry (Codex's).
  function outputSources(m, ask) {
    const ix = outputsOf(m);
    return [...ask.actions, ...ask.alongside, ...(ask.before ?? []), ...(ask.after ?? [])].map(act => {
      const evs = act.events.map(id => ix.byId.get(id)).filter(Boolean);
      const a = evs.map(e => e.attrs);
      const tid = a.map(x => x.tool_use_id || x['gen_ai.tool.call.id'] || x.call_id).find(Boolean);
      if (!evs.length || !tid || a.some(x => typeof x.output === 'string' && x.output !== '')) return null;
      const sid = evs[0].session_id, from = Math.min(...evs.map(e => e.ts_ms));
      const span = (ix.spans.get(tid) || []).find(x => x.e.session_id === sid);
      if (span?.whole) return [span.e.id, null];
      const key = resultKey(tid);
      const body = ix.bodies.find(e => e.session_id === sid && e.ts_ms >= from
        && (!Array.isArray(e.summary?.keys) || e.summary.keys.includes(key)));
      return [span?.e.id ?? null, body?.id ?? null];
    });
  }
  // How a note's commands (`acts`, the ids of the block's commands when it was asked for) compare
  // with its block's now (`now`, the block view's `acts`). A block keeps its id while it grows, so
  // a note can sit beside commands it never judged. Null while they are the same; else how many
  // of the block's commands the note covers, of how many. With the same commands, an answer whose
  // evidence (`n.ev`, see `evidence`) differs from the block's now (`ev`) is stale: what was
  // logged of them changed after it was asked for.
  function coverage(n, now, ev) {
    if (!n?.acts || !now || n.state === 'busy') return null;
    const had = new Set(n.acts), kept = now.filter(x => had.has(x)).length;
    if (kept !== now.length || n.acts.length !== now.length) return { kept, of: now.length };
    return n.state === 'done' && n.ev != null && ev != null && n.ev !== ev ? { kept, of: now.length, stale: true } : null;
  }
  const changedText = c => c.stale
    ? `What was logged of ${c.of === 1 ? 'this command' : 'these commands'} changed after you asked (an output, exit code or failure came in): this judged what was logged before. Ask again to judge ${c.of === 1 ? 'it' : 'them'} as logged now.`
    : `The block changed after you asked: this covers ${c.kept.toLocaleString()} of its ${plural(c.of, 'command')}. Ask again to cover ${c.of === 1 ? 'it' : 'them all'}.`;
  // Whether `d` has the fields a note shows, in the form POST /api/explain answers them (see
  // `answer` in src/explain.rs): a summary or an explanation, a risk it can label, and concerns
  // as a list of texts.
  const RISKS = new Set(['none', 'insufficient', 'low', 'medium', 'high', 'unknown']);
  // A risk as its label says it.
  const riskText = r => ({ none: 'no concerns', insufficient: 'insufficient evidence' })[r] || `${r} risk`;
  // What was left out of the question the answer `d` came from, as short labels for the note's
  // footer and as sentences for its title: texts the inspector shortened, outputs the agent's
  // telemetry cut, outputs not logged or not looked up.
  function gaps(d) {
    const g = [];
    if (d.cut) g.push(['some text shortened', 'Some long texts were shortened to fit the question.']);
    if (d.outputs_cut) g.push(['some output cut by telemetry', `The agent's telemetry cut the output of ${plural(d.outputs_cut, 'command')}: only its start was logged.`]);
    if (d.outputs_missing) g.push(['some output not logged', `The output of ${plural(d.outputs_missing, 'command')} was not logged.`]);
    if (d.outputs_unread) g.push(['some output not looked up', `The output of ${plural(d.outputs_unread, 'command')} was not found before the inspector's lookup limit: it may have been logged.`]);
    return g;
  }
  // How an answer was asked, when a block was too long for one question: in parts of commands
  // in a row (see `combine` in src/explain.rs), as a label for the note's footer and a sentence
  // for its title. Null for one question.
  function partsNote(d) {
    const n = Array.isArray(d.parts) ? d.parts.length : 0;
    return n > 1 ? [`asked in ${n} parts`, `These commands were too long for one question, so they were asked about in ${n} parts of commands in a row, each explained under its label. The risk shown is the highest of the parts'.`] : null;
  }
  const isAnswer = d => !!d && typeof d === 'object' && !Array.isArray(d)
    && typeof d.summary === 'string' && typeof d.explanation === 'string' && !!(d.summary || d.explanation)
    && RISKS.has(d.risk) && Array.isArray(d.concerns) && d.concerns.every(c => typeof c === 'string');
  // Asks for the explanation of block `id` of the session shown. Its note shows the answer, or
  // what went wrong; asking again replaces it. A block of more commands than one question holds
  // gets a note that says so, and no request: never a verdict on part of the block. The note
  // keeps the ids of the commands asked about, and the evidence sent, to show when the block or
  // what was logged of it changes after.
  async function explain(id) {
    const sid = F.sid, m = F.model, ask = m && askFor(m, id);
    if (!ask?.actions.length) return;
    const notes = notesOf(sid);
    if (notes.get(id)?.state === 'busy') return;
    const acts = findBlock(m.root, id).items.map(i => i.id);
    if (ask.actions.length > ASK_MAX.actions) {
      notes.set(id, { state: 'error', open: false, model: S.explain?.model || '', acts,
        error: `This block holds ${plural(ask.actions.length, 'command')}, and one explanation covers at most ${ASK_MAX.actions.toLocaleString()}. Nothing was asked, so none of them was judged.` });
      scheduleRender();
      return;
    }
    const note = { state: 'busy', open: false, model: S.explain?.model || '', acts, ev: evidence(m, id) };
    notes.set(id, note);
    scheduleRender();
    let r;
    try {
      const res = await fetch('/api/explain', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ask) });
      // The body can still break off after the headers: an answer read in part is no answer.
      // A failed status says what went wrong even without a readable body.
      let body, read = true, cut;
      try { body = await res.json(); } catch (e) { read = false; cut = e; }
      const error = body && typeof body === 'object' && typeof body.error === 'string' && body.error;
      if (!res.ok || error) r = { state: 'error', error: error || `The inspector answered HTTP ${res.status}.` };
      else if (!read) r = { state: 'error', error: `The answer broke off before it was read in full: ${cut?.message || cut}` };
      else if (!isAnswer(body)) r = { state: 'error', error: `The inspector answered HTTP ${res.status}, but not with an explanation.` };
      else r = { state: 'done', data: body };
    } catch (e) {
      r = { state: 'error', error: `Network error: ${e?.message || e}` };
    }
    if (notes.get(id) !== note) return;   // dismissed meanwhile
    Object.assign(note, r);
    scheduleRender();
  }
  function dismiss(id) { notesOf(F.sid).delete(id); scheduleRender(); }
  function toggleNote(id) { const n = notesOf(F.sid).get(id); if (n) { n.open = !n.open; scheduleRender(); } }
  // Estimated lines of text `t` in a note; pre: its line breaks show (white-space: pre-wrap).
  const noteLines = (t, pre) => (pre ? String(t || '').split('\n') : [String(t || '')])
    .reduce((n, p) => n + Math.max(1, Math.ceil(p.length / NOTE.CHARS)), 0);
  // Estimated height of a note's text (summary and explanation), whole and closed.
  function noteText(d) {
    const s = noteLines(d.summary);
    if (!d.explanation) return { full: s * NOTE.LINE, closed: Math.min(s, NOTE.LINES) * NOTE.LINE };
    const full = s * NOTE.LINE + 4 + noteLines(d.explanation, true) * NOTE.LINE;
    return { full, closed: Math.min(full, NOTE_CLIP) };
  }
  // Whether a closed note would offer "more", before the browser lays it out (and in the tests,
  // which have no layout): concerns, or text past its lines. In the page, the note's rendered
  // overflow decides (see `fit` in noteEl).
  const needsMore = d => !!d && ((d.concerns || []).length > 0 || noteText(d).full > noteText(d).closed);
  // How tall a note is, before the browser measures it (and in the tests, which have no layout).
  // now: the ids of its block's commands now; ev: the evidence for them now.
  function noteHeight(n, now, ev) {
    if (n.call) return callHeight(n);
    const lines = noteLines, L1 = NOTE.LINE;
    let h = 16 + 20 + 18;   // padding, header, footer
    if (n.state === 'busy') return h + L1;
    const c = coverage(n, now, ev);
    if (c) h += lines(changedText(c)) * L1 + 4;
    if (n.state === 'error') return h + lines(n.error, true) * L1;
    const d = n.data, t = noteText(d), concerns = d.concerns || [];
    h += 2 + (n.open ? t.full : t.closed);   // .fn-t's margin, and the text
    if (n.open && concerns.length) h += concerns.reduce((s, c) => s + lines('⚠ ' + c) * L1, 4);
    return h;
  }
  // Where the notes go: in a column right of the diagram, each level with its block, pushed down
  // only as far as needed to clear the note above. heights: id -> measured height. Returns
  // { x, w, h, notes: [{id, x, y, h, link}] }, or null without notes for blocks in view.
  // `notes`: explanations by the id of their block, and notes of what was captured by `ownNote` of
  // it. A block with both has its explanation below.
  const ownNote = id => id + '#';
  function placeNotes(lay, notes, heights = new Map()) {
    const shown = [...lay.blocks].sort((a, b) => a.y - b.y || a.x - b.x).flatMap(b => [ownNote(b.id), b.id].filter(k => notes.has(k)).map(k => ({ b, k })));
    if (!shown.length) return null;
    const x = lay.w - L.PAD + NOTE.GAP;
    let bottom = -Infinity;
    const out = [];
    for (const { b, k } of shown) {
      const h = heights.get(k) ?? noteHeight(notes.get(k), b.view?.acts, b.view?.ev);
      const y = Math.max(b.y, bottom + NOTE.STACK);
      const p = { x: b.x + b.w, y: b.y + NOTE.LINK }, q = { x, y: y + NOTE.LINK };
      out.push({ id: k, x, y, h, link: `M${p.x} ${p.y}C${p.x + 28} ${p.y} ${q.x - 28} ${q.y} ${q.x} ${q.y}` });
      bottom = y + h;
    }
    return { x, w: x + NOTE.W + L.PAD, h: Math.max(lay.h, bottom + L.PAD), notes: out };
  }
  // now: the ids of its block's commands now; ev: the evidence for them now. A note whose block
  // changed after it was asked for says so above its answer, and its risk label is marked as
  // covering part of the block, or, when only what was logged of it changed, as outdated.
  function noteEl(id, n, now, ev) {
    const d = n.data, model = d?.model || n.model, c = coverage(n, now, ev);
    const left = d && n.state === 'done' ? gaps(d) : [];
    const risk = d && n.state === 'done' ? el('span', { class: `fn-risk r-${d.risk}${c ? ' was' : ''}`,
      title: (c?.stale ? `The model's judgement of this block before what was logged of it changed`
        : c ? `The model's judgement of ${plural(c.kept, 'command')} of this block's ${c.of.toLocaleString()}, before it changed`
        : d.risk === 'insufficient' ? 'The model found nothing concerning in what it was given, but what was left out could change that'
        : 'How likely the commands were harmful, in the model\'s judgement')
        + (left.length && d.risk !== 'insufficient' ? ', from incomplete evidence (see below)' : ''),
      text: riskText(d.risk) + (c?.stale ? ' · outdated' : c ? ` · ${c.kept.toLocaleString()} of ${c.of.toLocaleString()}` : '') }) : null;
    const changed = c ? el('div', { class: 'fn-chg', role: 'status', text: changedText(c) }) : null;
    const x = el('button', { class: 'fn-close', title: 'Dismiss this explanation', 'aria-label': 'Dismiss', text: '✕' });
    x.addEventListener('click', ev => { ev.stopPropagation(); dismiss(id); });
    const again = n.state !== 'busy' ? el('button', { class: 'fn-again', text: 'Ask again' }) : null;
    again?.addEventListener('click', ev => { ev.stopPropagation(); explain(id); });
    let body, foot = [], fit = null;
    if (n.state === 'busy') body = [el('div', { class: 'fn-busy' }, el('span', { class: 'spin', 'aria-hidden': 'true' }), ` Asking ${model}…`)];
    else if (n.state === 'error') body = [changed, el('div', { class: 'fn-err', role: 'alert', text: n.error })];
    else {
      // A closed note clips its whole text, summary and explanation, to NOTE.LINES lines. Whether
      // it offers "more" is first estimated, then, once in the page, read from what overflowed.
      const concerns = d.concerns || [];
      const s = el('div', { class: 'fn-s', style: n.open ? null : `max-height:${NOTE.LINES * NOTE.LINE}px`, text: d.summary });
      const text = el('div', { class: 'fn-t' + (n.open ? '' : ' clip'), style: n.open ? null : `max-height:${NOTE_CLIP}px` },
        s, d.explanation ? el('div', { class: 'fn-x', text: d.explanation }) : null);
      body = [changed, text, n.open && concerns.length ? el('ul', { class: 'fn-c' }, concerns.map(c => el('li', { text: c }))) : null];
      const t = el('button', { class: 'fn-more', 'aria-expanded': String(!!n.open), hidden: !needsMore(d),
        text: n.open ? 'less' : concerns.length ? `more · ${plural(concerns.length, 'concern')}` : 'more…' });
      t.addEventListener('click', ev => { ev.stopPropagation(); toggleNote(id); });
      foot.push(t);
      fit = () => {
        const full = Number(text.scrollHeight) || 0;
        if (!full) return;   // not laid out: the estimate stands
        const over = n.open ? full > NOTE_CLIP + 1 : full > text.clientHeight + 1 || s.scrollHeight > s.clientHeight + 1;
        text.classList.toggle('over', over && !n.open);
        t.hidden = !(over || concerns.length);
      };
      const u = d.usage || {};
      const meta = [partsNote(d), ...left].filter(Boolean);
      foot.push(el('span', { class: 'fn-meta', title: meta.map(g => g[1]).join(' ') || null,
        text: [`${fmtTok(u.input_tokens || 0)} in / ${fmtTok(u.output_tokens || 0)} out`, ...meta.map(g => g[0])].join(' · ') }));
    }
    const e = el('div', { class: `fn st-${n.state}${n.open ? ' open' : ''}${c ? ' changed' : ''}`, 'data-note': id, role: 'note' },
      el('div', { class: 'fn-h' }, el('span', { class: 'fn-chip', text: { busy: '✦ asking', error: '✦ failed' }[n.state] || '✦ explained' }), el('span', { class: 'fn-m', text: model, title: `Explained by ${model}` }), risk, x),
      body, el('div', { class: 'fn-f' }, foot, again));
    e.fit = fit;   // called by drawNotes once the note is in the page
    return e;
  }

  // ------------------------------------------------------------ notes of model calls
  const isModel = b => b.kind === 'model' || b.kind === 'compact';
  // Why a body's part can't be shown, by the code the server gives (`Reason` in src/provenance.rs).
  const UNREAD = { body_missing: 'its body is no longer in the data folder', too_large: 'its body is too large to read here',
    unparsed: 'its body could not be read (it was logged cut short, for example)' };
  // What the body of event `e` says: { busy }, { error } or { data } (`for_page` in src/digest.rs),
  // asked once. Null when no record of it holds a body. Of a call with two records, the one whose
  // body the page shows elsewhere too.
  function saidOf(e) {
    const from = e && Relay.bodySource(e);
    if (!from) return null;
    const id = ((from === 'proxy' ? e.relayed : e.logged) ?? e).id;
    let r = S.said.get(id);
    if (!r) {
      r = { busy: true };
      S.said.set(id, r);
      const done = v => { delete r.busy; Object.assign(r, v); scheduleRender(); };
      fetch('/api/digest/' + id).then(async res => {
        if (!res.ok) throw new Error(`the inspector answered HTTP ${res.status}`);
        const data = await res.json();
        done(data.error ? { error: UNREAD[data.error] || data.error } : { data });
      }).catch(err => done({ error: `it could not be fetched: ${err.message}`, retry: true }));
    }
    return r;
  }
  // A failed fetch is tried again at the next click on a note or its block, and so is an action
  // whose result was not found.
  function retrySaid() {
    for (const [id, r] of S.said) if (r.retry) S.said.delete(id);
    for (const r of S.done.values()) if (r.error || r.data?.missing) r.seen = null;
  }
  // One text of a note: `more` counts the characters left out at its end.
  const PART_CHARS = 4000;   // of a text the page has whole; the server cuts its own alike
  const part = (key, label, t, o = {}) => ({ key, label, text: t.text, more: t.chars - [...t.text].length, ...o });
  const logged = s => { const c = [...String(s)]; return { text: c.slice(0, PART_CHARS).join(''), chars: c.length }; };
  // Why no body of a call was captured, and what would capture it.
  const noBody = (e, row, codex) => row?.events.some(x => Relay.isRelayed(x.relayed ?? x)) ? 'the proxy recorded no body of it'
    : codex ? "Codex's telemetry holds no request or response bodies: the proxy (--proxy) can record them"
    : e ? 'its body did not arrive with it' : 'needs OTEL_LOG_RAW_API_BODIES (see Setup)';

  // What a call's request added to the conversation since its model's last answer, and what else it
  // sent along, by its row in the list: { parts, lines }.
  function sentOf(row, codex, names) {
    const e = row && first(row, 'api_request_body'), r = saidOf(e);
    if (!r) return { parts: [], lines: [`Not logged: ${noBody(e, row, codex)}.`] };
    if (r.busy) return { parts: [], lines: ['Loading…'] };
    if (r.error) return { parts: [], lines: [`Not shown: ${r.error}.`] };
    const d = r.data, sum = e.summary || {};
    const parts = [...d.texts.map((t, i) => part('s' + i, 'text', t)),
      ...d.results.map((t, i) => part('r' + i, `${t.error ? '✗ failed: ' : ''}result of ${names(t.id)}`, t, { mono: true, bad: t.error }))];
    const lines = [];
    const left = (d.more_texts || 0) + (d.more_results || 0);
    if (left) lines.push(`… and ${plural(left, 'more text or result', 'more texts or results')}`);
    if (d.others.length) lines.push(`Also new, not shown: ${counted(d.others)}${d.more_others ? ` and ${d.more_others} more` : ''}`);
    if (!parts.length && !d.others.length) lines.push('No new text or tool result.');
    const along = [sum.system_chars ? 'the system prompt' : '', sum.n_tools ? plural(sum.n_tools, 'tool definition') : '',
      d.before ? plural(d.before, 'earlier message') : '', d.left_out ? `${plural(d.left_out, 'note')} of the agent's own` : ''].filter(Boolean);
    if (along.length) lines.push(`Sent along: ${along.join(', ')}.`);
    if (sum.thread === 'continue') lines.push('It goes on from an earlier response, without sending the conversation before it.');
    return { parts, lines };
  }
  // Said above the calls one response asked for together: the model asked without waiting for a
  // result; how they then ran is its agent's doing. Calls that ran apart, in the list's words.
  function askedTogether(it) {
    const n = it.asks.length;
    if (n < 2) return null;
    if (it.apart) return ranNote(it.apart);
    return `${it.likely ? 'Likely asked' : 'Asked'} for ${n.toLocaleString()} tool calls together, in one response, without waiting for a result.`
      + (it.atOnce ? ` The agent ran ${it.atOnce < n ? `${it.atOnce} of them` : 'them'} at the same time.` : '');
  }
  // What came back: { parts, lines }, how the call ended first (`state`). Without a body, the text
  // its agent logged and the tool calls that name its request.
  function gotOf(it, row, codex, calls) {
    const state = [it.running ? '⏳ waiting for the response…' : it.noResult ? `∅ no response logged (${it.why})` : it.failed ? `✗ ${it.error}` : '',
      it.refusal ? Graph.refusalText(it.refusal, 600) : '', row?.view.ending, it.discarded ? DISCARDED_LINE : '',
      it.gap ? '⚠ incomplete response stream (block indices discontinuous)' : ''].filter(Boolean);
    const e = row && first(row, 'api_response_body'), r = saidOf(e);
    if (r?.busy) return { state, parts: [], lines: ['Loading…'] };
    if (r?.data) {
      const d = r.data;
      const parts = [d.thinking.chars ? part('think', 'thinking', d.thinking) : null, d.text.chars ? part('text', 'text', d.text) : null,
        ...d.tools.map((t, i) => part('t' + i, `→ ${t.name}`, t, { mono: true, ...(i === 0 && { head: askedTogether(it) }) }))].filter(Boolean);
      const lines = [];
      if (d.more_tools) lines.push(`… and ${plural(d.more_tools, 'more tool call')}`);
      if (d.others.length) lines.push(`Not shown: ${counted(d.others)}${d.more_others ? ` and ${d.more_others} more` : ''}`);
      if (d.thinking_hidden) lines.push('It holds thinking whose text was not logged.');
      if (d.stop_reason && !['end_turn', 'tool_use'].includes(d.stop_reason)) lines.push(`Stop reason: ${d.stop_reason}`);
      if (!parts.length && !lines.length) lines.push('An empty response.');
      return { state, parts, lines };
    }
    const evs = row?.events ?? [];
    const texts = evs.filter(x => x.name === 'assistant_response' && x.kind === 'log')
      .map(x => ((x.truncated && Graph.fullAttrs(x)) || x.attrs).response).filter(t => t && t !== '<REDACTED>');
    const rqs = new Set(evs.map(x => x.attrs?.request_id).filter(Boolean));
    const asked = calls.filter(c => rqs.has(c.a.request_id));
    const parts = [...texts.map((t, i) => part('text' + i, 'text', logged(t))),
      ...asked.slice(0, MAX_DETAIL).map((c, i) => part('c:' + c.id, `→ ${c.label || c.name}`, logged(toolParamsPreview(c.a)), { mono: true, ...(i === 0 && { head: askedTogether(it) }) }))];
    const lines = asked.length > MAX_DETAIL ? [`… and ${plural(asked.length - MAX_DETAIL, 'more tool call')}`] : [];
    const why = r?.error || noBody(e, row, codex);
    if (parts.length) lines.push(`From the agent's logs, which may hold less than the response: ${why}.`);
    else if (r?.error) lines.push(`Not shown: ${why}.`);
    else if (!(it.running || it.noResult || it.failed)) lines.push(`Not logged: ${why}.`);
    return { state, parts, lines };
  }

  // ------------------------------------------------------------ notes of actions
  const isAction = b => b.kind === 'tool' || b.kind === 'ask';
  const askAction = (session, id, more = '') => fetch(`/api/action?session=${encodeURIComponent(session)}&call=${encodeURIComponent(id)}${more}`)
    .then(async res => {
      if (!res.ok) throw new Error(`the inspector answered HTTP ${res.status}`);
      return { data: await res.json() };
    }).catch(err => ({ error: `it could not be fetched: ${err.message}` }));
  // What tool call `id`, shown in the list as `row`, was asked to do and what came back:
  // { session, busy, error, data, whole }, `data` as src/action.rs gives it (`preview`). Asked for
  // again once something that can change the answer was logged: an event of the call, a response that
  // lists it or, until its result is known whole, any request of its session. A request can hold the
  // result in its history alone, when the one that first brought it back was not captured or can't be read.
  function doneOf(m, row, id) {
    const session = (row.events[0] ?? row.proposal.resp).session_id, key = JSON.stringify([session, id]);
    let r = S.done.get(key);
    if (!r) S.done.set(key, r = { session, whole: {}, sent: 0 });
    if (r.busy) return r;
    const ix = outputsOf(m), got = r.data?.result;
    // An output Codex cut is read from its own event, whatever a request holds.
    if (!got || (got.note && !row.events.some(e => e.rawName))) r.sent = ix.bodies.filter(e => e.session_id === session).length;
    const seen = JSON.stringify([row.events.map(e => e.id), ix.asking.get(id), r.sent]);
    if (r.seen === seen) return r;
    r.seen = seen; r.busy = true;
    askAction(session, id).then(v => { r.busy = false; r.error = null; Object.assign(r, v); scheduleRender(); });
    return r;
  }
  // Text `key` of an action whole, asked for when you open it. `t`: its start, as the page has it. One
  // whose start or length changed is another text. `left`: the characters past the limit of what is
  // shown whole, counted once, as the text can be long.
  function wholeOf(r, id, key, t) {
    const of = t.chars + ':' + t.text;
    let w = r.whole[key];
    if (w?.of !== of) {
      const asked = w = r.whole[key] = { of };
      askAction(r.session, id, '&whole=' + key).then(({ data, error }) => {
        Object.assign(asked, { error, text: data?.text, left: data && data.chars - [...data.text].length });
        scheduleRender();
      });
    }
    F.wholes.add(w);
    return w;
  }
  // Lets go of the whole texts that no open note shows: opened again, one is loaded again.
  function dropWholes() {
    for (const r of S.done.values()) for (const [k, w] of Object.entries(r.whole)) if (!F.wholes.has(w)) delete r.whole[k];
  }
  // Why an action's result is not shown, by the code the server gives (`missing` in src/action.rs).
  function noResult(why, m, codex) {
    if (why === 'not_read') return "Not looked up: it was not found before the inspector's lookup limit, so it may have been logged.";
    if (why !== 'not_logged') return `Not shown: a request that may hold it could not be read (${UNREAD[why] || why}).`;
    if (codex) return "Not logged: Codex's telemetry holds no output of it.";
    return outputsOf(m).bodies.length ? 'Not logged: no request captured so far holds it.' : 'Not logged: needs OTEL_LOG_RAW_API_BODIES (see Setup).';
  }
  // The note of one action `it` (its tool call, and its row in the list): what was asked for, what ran
  // when that differs, and the result, after the outcome in the list's words. `open`: its texts open.
  function actionNote(m, it, row, open) {
    const id = it.id.slice(2), sent = { parts: [], lines: [] };
    const got = { state: [{ text: [row?.view.l2, it.running && it.bg ? '⏳ still running in the background' : ''].filter(Boolean).join(' · '), bad: !!row?.view.failed }], parts: [], lines: [] };
    const shown = { titles: ['Action requested', 'Result'], sent, got };
    if (!row) {
      sent.parts.push(part('asked', 'input', logged(it.preview || '')));
      got.lines.push('Not shown: its events name no call.');
      return shown;
    }
    const r = doneOf(m, row, id), d = r.data, codex = row.events.some(e => e.rawName);
    if (!d) {
      const why = r.error ? `Not shown: ${r.error}.` : 'Loading…';
      sent.lines.push(why); got.lines.push(why);
      return shown;
    }
    const text = (key, label, t, o) => {
      const p = { key, label, text: t.text, more: 0, mono: true, ...o };
      if (t.chars > [...t.text].length) {
        p.long = t.chars;
        if (open.has(key)) {
          const w = wholeOf(r, id, key, t);
          if (w.text != null) {
            p.left = w.left;
            // Kept out of the note's plain data, which each redraw compares.
            Object.defineProperty(p, 'whole', { value: w.text });
          } else p.wait = w.error ? `The rest is not shown: ${w.error}.` : 'Loading the rest…';
        }
      }
      return p;
    };
    // A rejected call never ran, whatever its events name.
    const ran = it.rejected ? null : d.ran;
    if (d.asked) sent.parts.push(text('asked', ran ? 'asked for' : 'input', d.asked));
    else sent.lines.push(`Not logged: ${codex ? "Codex's telemetry holds no input of it" : 'needs OTEL_LOG_TOOL_DETAILS or OTEL_LOG_RAW_API_BODIES (see Setup)'}.`);
    if (d.asked && !d.from_response && !codex) sent.lines.push("From the agent's logs, which cut long values.");
    if (ran) {
      sent.parts.push(text('ran', 'what ran', ran, { head: '↻ It ran with another input than its model asked for (a hook or a permission decision rewrote it).' }));
      if (d.ran_cut.length) sent.lines.push(`Of what ran, not logged whole: ${d.ran_cut.join(', ')}.`);
    }
    // What a rejected call gave back is the denial, no output of its tool or answer of yours.
    if (d.result?.chars) got.parts.push(text('result', it.rejected ? 'what its model was told instead' : it.kind === 'ask' ? 'answer' : 'output', d.result, { bad: d.result.error }));
    else if (d.result) got.lines.push('An empty result.');
    else if (!it.running) got.lines.push(noResult(d.missing, m, codex));
    if (d.result?.note) got.lines.push(`${d.result.note}.`);
    if (r.error) got.lines.push(`What was logged since is not shown: ${r.error}.`);
    return shown;
  }

  // The notes of the open blocks of model calls and actions of flow model `m`, by block id. Each shows
  // one call of its block: the latest when the block was opened, then the one stepped to (F.calls), also
  // while more calls join the block. Plain data, so that a note is drawn again when it changes.
  function callNotes(m) {
    const out = new Map(), blocks = [];
    walk(m.root, b => { if ((isModel(b) || isAction(b)) && F.open.has(b.id)) blocks.push(b); });
    if (!blocks.length) return out;
    const rows = new Map(), calls = m.ctx.f.calls, byId = new Map(calls.map(c => [c.id, c]));
    for (const r of m.ctx.s.rows) if (r.type === 'api' && !r.maybe) {
      for (const k of r.aliases) rows.set(k, r);
      for (const e of r.events) rows.set('ev' + e.id, r);
    } else if (r.type === 'tool' && !r.maybe) rows.set(r.key, r);
    const names = id => { const c = byId.get(id), what = c && oneLine(toolParamsPreview(c.a), 80); return c ? `${c.label || c.name}${what ? ` · ${what}` : ''}` : id || 'a tool call'; };
    for (const b of blocks) {
      if (!F.calls.has(b.id)) F.calls.set(b.id, { at: null, open: new Set(), scroll: {} });
      const st = F.calls.get(b.id), n = b.items.length;
      let i = b.items.findIndex(x => x.id === st.at);
      if (i < 0) { i = n - 1; st.at = b.items[i].id; }
      const it = b.items[i], id = it.id.slice(2);
      const note = { call: true, kind: b.kind, i, n, chip: b.view.chip, open: [...st.open], prev: b.items[i - 1]?.id ?? null, next: b.items[i + 1]?.id ?? null };
      if (isAction(b)) {
        out.set(b.id, { ...note, model: it.name, ...actionNote(m, it, rows.get('tool:' + id), st.open),
          foot: [fmtTime(it.start), it.dur != null ? fmtDur(it.dur) : ''].filter(Boolean).join(' · ') });
        continue;
      }
      const row = rows.get('api:rb:' + id) ?? rows.get('api:rq:' + id) ?? rows.get(id) ?? null;
      const codex = !!row?.events.some(e => e.rawName);
      const known = !it.running && !it.noResult;
      out.set(b.id, { ...note, model: Graph.modelShort(it.model), titles: ['Request: what is new', 'Response'], sent: sentOf(row, codex, names), got: gotOf(it, row, codex, calls),
        foot: [fmtTime(it.start), known ? `${fmtTok(it.tin)} in / ${fmtTok(it.tout)} out` : '', known && it.cost != null ? fmtCost(it.cost) : '', it.dur != null ? fmtDur(it.dur) : ''].filter(Boolean).join(' · ') });
    }
    return out;
  }
  // Shows call `item` of block `id` in its note, its texts closed.
  function showCall(id, item) { retrySaid(); F.calls.set(id, { at: item, open: new Set(), scroll: {} }); scheduleRender(); }
  // Shows all of a note's text, or its first lines again.
  function togglePart(id, key) { const o = F.calls.get(id)?.open; if (o && !o.delete(key)) o.add(key); scheduleRender(); }

  const PART_CLIP = NOTE.LINES * NOTE.LINE;
  const WHOLE_H = 24 * NOTE.LINE;   // of a long text opened whole, which scrolls in its box
  const beyond = p => p.more ? `… ${plural(p.more, 'more character')}: the call's row in the session list has it all` : '';
  const partHeight = (p, open) => open && p.whole != null ? WHOLE_H : noteLines(p.text, true) * NOTE.LINE + (p.more ? noteLines(beyond(p)) * NOTE.LINE : 0) > PART_CLIP && !open
    ? PART_CLIP : (noteLines(p.text, true) + (p.more ? noteLines(beyond(p)) : 0)) * NOTE.LINE;
  const beyondWhole = p => `… ${plural(p.left, 'more character')}: too long to show whole here`;
  // How tall a call's note is, before the browser measures it.
  function callHeight(n) {
    const lines = l => l.reduce((h, t) => h + 2 + noteLines(t.text ?? t) * NOTE.LINE, 0);
    const parts = l => l.reduce((h, p) => h + 22 + (p.head ? lines([p.head]) : 0) + partHeight(p, n.open.includes(p.key)) + lines(p.wait ? [p.wait] : p.left ? [beyondWhole(p)] : []), 0);
    return 16 + 20 + 23 + 2 * 23 + parts(n.sent.parts) + lines(n.sent.lines) + lines(n.got.state) + parts(n.got.parts) + lines(n.got.lines);
  }
  function callNoteEl(id, n) {
    const fits = [];
    const button = (text, label, props, fn) => {
      const b = el('button', { text, 'aria-label': label, title: label, ...props });
      b.addEventListener('click', ev => { ev.stopPropagation(); fn(); });
      return b;
    };
    const lineEl = t => el('div', { class: 'fn-line' + (t.bad || /^[✗🚫✂⚠]/u.test(t.text ?? t) ? ' bad' : ''), text: t.text ?? t });
    const scroll = F.calls.get(id)?.scroll ?? {};
    // A long text whole, in a box that scrolls and keeps its place when the note is drawn again.
    const wholeEl = p => {
      const box = el('div', { class: 'fn-t whole', style: `max-height:${WHOLE_H}px`, tabindex: '0', role: 'region', 'aria-label': p.label }, el('div', { class: 'fn-p mono', text: p.whole }));
      box.addEventListener('scroll', () => { scroll[p.key] = box.scrollTop; });
      fits.push(() => { if (scroll[p.key]) box.scrollTop = scroll[p.key]; });
      return box;
    };
    const partEl = p => {
      const open = n.open.includes(p.key);
      const t = open && p.whole != null ? wholeEl(p) : el('div', { class: 'fn-t' + (open ? '' : ' clip'), style: open ? null : `max-height:${PART_CLIP}px` },
        el('div', { class: 'fn-p' + (p.mono ? ' mono' : ''), text: p.text }), p.more ? el('div', { class: 'fn-line', text: beyond(p) }) : null);
      const more = button(open ? 'less' : 'more…', open ? 'Show less' : 'Show more', { class: 'fn-more', 'aria-expanded': String(open), hidden: !open && !p.long && partHeight(p, true) <= PART_CLIP }, () => togglePart(id, p.key));
      // Once laid out, what overflows decides, not the estimate.
      if (!open) fits.push(() => {
        if (!(t.scrollHeight > 0)) return;   // not laid out: the estimate stands
        const over = t.scrollHeight > t.clientHeight + 1;
        t.classList.toggle('over', over);
        more.hidden = !over && !p.long;
      });
      return [p.head ? lineEl(p.head) : null, el('div', { class: 'fn-ph' + (p.bad ? ' bad' : '') }, el('span', { text: p.label, title: p.label }), more), t, p.wait ? lineEl(p.wait) : p.left ? lineEl(beyondWhole(p)) : null];
    };
    const what = isAction(n) ? 'action' : 'call';
    const nav = n.n > 1 ? el('span', { class: 'fn-nav' },
      button('‹', `Previous ${what}`, { class: 'fn-prev', disabled: !n.prev }, () => showCall(id, n.prev)),
      `${(n.i + 1).toLocaleString()} of ${n.n.toLocaleString()}`,
      button('›', `Next ${what}`, { class: 'fn-next', disabled: !n.next }, () => showCall(id, n.next))) : null;
    const e = el('div', { class: `fn call k-${n.kind}`, 'data-note': id, role: 'note' },
      el('div', { class: 'fn-h' }, el('span', { class: 'fn-chip', text: n.chip }), el('span', { class: 'fn-m', text: n.model, title: n.model }), nav,
        button('✕', 'Close, with its block', { class: 'fn-close' }, () => toggle(id))),
      el('div', { class: 'fn-sec', text: n.titles[0] }), n.sent.parts.map(partEl), n.sent.lines.map(lineEl),
      el('div', { class: 'fn-sec', text: n.titles[1] }), n.got.state.map(lineEl), n.got.parts.map(partEl), n.got.lines.map(lineEl),
      el('div', { class: 'fn-f' }, el('span', { class: 'fn-meta', text: n.foot, title: n.foot })));
    e.fit = () => fits.forEach(f => f());
    return e;
  }

  // ------------------------------------------------------------ drawing
  // calls: block id -> which of its calls its note shows, which of that call's texts are open, and
  // how far those are scrolled;
  // callNotes: those notes as last read (`callNotes`); wholes: the whole texts they show (`wholeOf`).
  const F = { calls: new Map(), callNotes: new Map(), wholes: new Set(), sid: null, open: new Set(), provOpen: new Set(), sig: '', bound: false, side: false, model: null, notes: new Map(), info: null };
  try { F.side = localStorage.getItem(SIDE_KEY) === '1'; } catch { /* storage disabled: off */ }

  function sv(tag, attrs) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) e.setAttribute(k, v);
    return e;
  }

  // A block opened from its mark closes on a click anywhere on it.
  function toggle(id) {
    retrySaid(); F.calls.delete(id);
    if (F.provOpen.delete(id)) F.open.delete(id);
    else if (F.open.has(id)) F.open.delete(id); else F.open.add(id);
    scheduleRender();
  }
  // Its ⧉ copied mark opens a block to what was copied into its calls alone, or closes it again.
  function toggleProv(id) {
    if (!F.provOpen.delete(id)) { F.provOpen.add(id); F.open.delete(id); }
    scheduleRender();
  }

  // The Explain button of a block of terminal commands: a spinner while the answer is coming,
  // marked when the block changed after its note was asked for.
  function askButton(b) {
    if (!b.view.explain || !S.explain) return null;
    const n = notesOf(F.sid).get(b.id), busy = n?.state === 'busy', model = S.explain.model, c = coverage(n, b.view.acts, b.view.ev);
    const bt = el('button', { class: 'fb-ask' + (busy ? ' busy' : '') + (c ? ' changed' : ''), disabled: busy, 'aria-busy': busy ? 'true' : null,
      title: busy ? `Asking ${model}…` : b.view.explain > ASK_MAX.actions ? `${plural(b.view.explain, 'command')}: too many to explain at once (at most ${ASK_MAX.actions.toLocaleString()})`
        : (c?.stale ? 'Its explanation judged what was logged before it changed. ' : c ? `Its explanation covers ${c.kept.toLocaleString()} of these ${plural(c.of, 'command')}. ` : '')
          + `Ask ${model} what ${b.view.badge ? 'these commands do' : 'this command does'}, and whether it looks harmful`,
      'aria-label': busy ? 'Asking for an explanation' : n ? 'Ask again for an explanation' : 'Explain' },
    busy ? el('span', { class: 'spin', 'aria-hidden': 'true' }) : n ? '↻ Ask again' : '✦ Explain');
    bt.addEventListener('click', ev => { ev.stopPropagation(); if (!busy) explain(b.id); });
    bt.addEventListener('keydown', ev => ev.stopPropagation());
    return bt;
  }

  // The ⧉ copied mark of a block with calls that copied from untrusted content: a button that
  // shows what was copied, from where, on its own, however many other calls the block holds.
  function provMark(b) {
    const v = b.view;
    if (!v.prov) return null;
    const m = el('button', { class: 'fb-prov' + (b.prov ? ' on' : ''), text: '⧉ copied', 'aria-pressed': String(b.prov),
      title: `${v.prov === 1 ? 'A call' : v.prov + ' calls'} of this block hold fragments that also appear in untrusted content their model had. `
        + `${b.prov ? 'Click to close' : 'Click to show what was copied, from where'}; hover a line for all of it. Evidence of copying, not of cause.`
        + (v.from?.length ? ` Dashed yellow arrows point back to the ${v.from.length === 1 ? 'block' : v.from.length + ' blocks'} it was copied from.` : '') });
    m.addEventListener('click', ev => { ev.stopPropagation(); toggleProv(b.id); });
    m.addEventListener('keydown', ev => ev.stopPropagation());
    return m;
  }

  function blockEl(b) {
    const v = b.view;
    const e = el('div', { class: `fb k-${b.kind} st-${v.status}${b.open ? ' open' : ''}`, 'data-id': b.id, role: 'button', tabindex: '0',
      'aria-expanded': String(b.open), title: v.tip, style: `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px` },
    el('div', { class: 'fb-h' }, el('span', { class: 'fb-chip', text: v.chip }), el('span', { class: 'fb-t', text: v.title }),
      v.badge ? el('span', { class: 'fb-n', text: v.badge }) : null,
      provMark(b),
      askButton(b)),
    b.lines ? el('div', { class: 'fb-x', style: `-webkit-line-clamp:${b.lines};line-clamp:${b.lines};max-height:${b.lines * L.LH}px`, text: v.text }) : null,
    v.foot ? el('div', { class: 'fb-f', text: v.foot }) : null,
    b.open && b.detail.length ? el('div', { class: 'fb-d' + (b.prov ? ' prov' : '') }, b.detail.map((d, i) => el('div', { text: d, title: b.tips?.[i] || d }))) : null);
    e.addEventListener('click', () => {
      if (window.getSelection().toString()) return;   // don't toggle when selecting text
      toggle(b.id);
    });
    e.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(b.id); } });
    return e;
  }

  // Draws the layout. The scroll area keeps its place: a diagram that grows below (or to the
  // right of) what is in view changes nothing in view.
  function draw(lay) {
    const stage = $('fStage'), canvas = $('fCanvas');
    const top = stage.scrollTop, left = stage.scrollLeft;
    canvas.setAttribute('style', `width:${lay.w}px;height:${lay.h}px`);
    const svg = sv('svg', { class: 'f-lines', width: lay.w, height: lay.h, 'aria-hidden': 'true' });
    // Arrowheads: one for finished steps, one in the accent colour for lines into running steps,
    // and one for the arrows back to where a block's calls copied from.
    const defs = sv('defs', {});
    for (const [id, cls] of [['fArrow', 'f-arrow'], ['fArrowLive', 'f-arrow live'], ...(lay.copies ? [['fArrowCopy', 'f-arrow copy']] : [])]) {
      const m = sv('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 9, markerHeight: 9, markerUnits: 'userSpaceOnUse', orient: 'auto' });
      m.append(sv('path', { class: cls, d: 'M0 0L10 5L0 10z' }));
      defs.append(m);
    }
    svg.append(defs);
    for (const l of lay.lanes) svg.append(sv('rect', { class: 'f-lane', x: l.x, y: l.y, width: l.w, height: l.h, rx: 10 }));
    for (const x of lay.edges) {
      svg.append(sv('path', { class: `f-edge f-${x.kind}${x.live ? ' live' : ''}`, d: x.d, 'marker-end': `url(#${x.live ? 'fArrowLive' : 'fArrow'})` }));
    }
    // Back from a block of copied calls to where they were copied from.
    for (const c of lay.copies || []) {
      svg.append(sv('path', { class: 'f-edge f-copy', d: c.d, 'data-from': c.from, 'data-to': c.to, 'marker-end': 'url(#fArrowCopy)' }));
    }
    // Back from a block that stopped, typed into or checked on something to where that started.
    for (const c of lay.backs || []) {
      svg.append(sv('path', { class: `f-edge f-${c.arrow}`, d: c.d, 'data-from': c.from, 'data-to': c.to, 'marker-end': 'url(#fArrow)' }));
    }
    for (const j of lay.joins) svg.append(sv('circle', { class: 'f-joint' + (j.live ? ' live' : ''), cx: j.x, cy: j.y, r: j.r }));
    const frames = (lay.frames || []).map(f => el('div', { class: 'f-frame', 'data-id': f.id, style: `left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px` },
      el('div', { class: 'f-frame-t', text: f.title, title: `${f.note} Their logged times show the order they ran in, not why: open the model call's row in the list for each one's times.` })));
    canvas.replaceChildren(svg, ...frames, ...lay.blocks.map(blockEl));
    drawNotes(lay, canvas, svg);
    stage.scrollTop = top; stage.scrollLeft = left;
  }

  // The note column: a band right of the diagram, its notes, and a line from each to its block.
  // The diagram never moves for it.
  // Placed twice: first with the notes' estimated heights, then with the heights the browser
  // measured, so long notes push the ones below them down.
  function drawNotes(lay, canvas, svg) {
    const own = new Map([...F.callNotes].map(([id, n]) => [ownNote(id), { id, n }]));
    const notes = new Map([...notesOf(F.sid), ...[...own].map(([k, o]) => [k, o.n])]), first = placeNotes(lay, notes);
    if (!first) return;
    const views = new Map(lay.blocks.map(b => [b.id, b.view]));
    const els = new Map(first.notes.map(p => [p.id, own.has(p.id) ? callNoteEl(own.get(p.id).id, notes.get(p.id)) : noteEl(p.id, notes.get(p.id), views.get(p.id)?.acts, views.get(p.id)?.ev)]));
    // Explanations are a model's word, the others what was captured: the column says which it holds.
    const kinds = first.notes.map(p => !own.has(p.id) ? 'Explanations' : isAction(own.get(p.id).n) ? 'Actions' : 'Model calls');
    const only = !kinds.includes('Explanations');
    const band = sv('rect', { class: 'fn-band' + (only ? ' calls' : ''), x: first.x - NOTE.BAND, y: 0, width: NOTE.W + 2 * NOTE.BAND, height: first.h, rx: 10 });
    const label = el('div', { class: 'fn-title' + (only ? ' calls' : ''), style: `left:${first.x}px;top:4px;width:${NOTE.W}px`, text: ['Model calls', 'Actions', 'Explanations'].filter(k => kinds.includes(k)).join(' · ') });
    const links = first.notes.map(p => sv('path', { class: 'fn-link' + (own.has(p.id) ? ` call k-${own.get(p.id).n.kind}` : ''), d: p.link }));
    svg.insertBefore(band, svg.firstChild.nextSibling);   // after the arrowheads' defs, under all lines
    svg.append(...links);
    for (const p of first.notes) els.get(p.id).setAttribute('style', `left:${p.x}px;top:${p.y}px;width:${NOTE.W}px`);
    canvas.append(label, ...els.values());
    for (const e of els.values()) e.fit?.();
    const measured = new Map([...els].map(([id, e]) => [id, Number(e.offsetHeight) || undefined]).filter(([, h]) => h));
    const pl = placeNotes(lay, notes, measured);
    pl.notes.forEach((p, i) => { els.get(p.id).setAttribute('style', `left:${p.x}px;top:${p.y}px;width:${NOTE.W}px`); links[i].setAttribute('d', p.link); });
    // The canvas keeps the diagram's width, and the column reaches past its right edge. The
    // diagram stays centred when the column fits beside it; else it moves left only as far as
    // the column needs to come into view (no further than the view's left edge).
    band.setAttribute('height', pl.h);
    const view = Number(canvas.parentNode?.clientWidth) || 0;
    const left = view > 0 ? Math.max(0, Math.min((view - lay.w) / 2, view - pl.w)) : null;
    canvas.setAttribute('style', `width:${lay.w}px;height:${pl.h}px` + (left != null ? `;margin-left:${Math.floor(left)}px` : ''));
    svg.setAttribute('width', pl.w); svg.setAttribute('height', pl.h);
  }

  function bindOnce() {
    if (F.bound) return;
    F.bound = true;
    const side = $('fSide');
    const show = () => { side.setAttribute('aria-pressed', String(F.side)); side.classList.toggle('on', F.side); };
    side.addEventListener('click', () => {
      F.side = !F.side; show();
      try { localStorage.setItem(SIDE_KEY, F.side ? '1' : '0'); } catch { /* the choice just isn't kept */ }
      scheduleRender();
    });
    show();
  }

  // The page left the flow (for the list, or the graph): showing it again opens it at the top,
  // as a session does the first time.
  function leave() { F.sid = null; }

  // Whether the server explains terminal commands (an API key was given), and which tools
  // provenance checks: asked once, when the page loads (and again when the flow is shown, if that
  // failed). The Explain buttons and the provenance of calls appear once the answer is in.
  function askInfo() {
    if (F.info) return;
    F.info = fetch('/api/info').then(r => r.json()).then(info => {
      S.explain = info.explain || null;
      S.provSinks = info.provenance?.sinks || null;
      if (S.provSinks) for (const s of S.sessions.values()) s.dirty = true;
      if (S.explain || S.provSinks) scheduleRender();
    }).catch(() => { F.info = null; });
  }

  function render(list, sid) {
    bindOnce();
    askInfo();
    const shown = S.sessions.get(sid);
    if (shown) wantProv(shown);
    if (sid !== F.sid) {
      F.sid = sid; F.open.clear(); F.provOpen.clear(); F.calls.clear(); F.sig = '';
      const stage = $('fStage'); stage.scrollTop = 0; stage.scrollLeft = 0;
    }
    Graph.updateSessionSelect(list, sid);
    const s = S.sessions.get(sid);
    Graph.headline(s);
    const empty = $('fEmpty');
    if (!s) {
      F.model = null; F.sig = '';
      $('fCanvas').replaceChildren();
      $('gTotals').textContent = '';
      empty.hidden = false;
      empty.textContent = S.loaded ? 'No session with this id. It may have been deleted from data/.' : 'Loading…';
      return;
    }
    empty.hidden = true;
    const model = F.model = build(s, { side: F.side });
    $('gTotals').textContent = [plural(model.steps, 'step'), plural(model.blocks, 'block'), plural(model.agents, 'subagent'), plural(s.apis, 'API call'),
      s.noCost ? 'no cost logged' : fmtCost(s.cost)].join(' · ');
    // The evidence for each block with a note, to tell when what was logged of it changed.
    for (const id of notesOf(sid).keys()) { const b = findBlock(model.root, id); if (b?.view) b.view.ev = evidence(model, id); }
    const lay = layout(model.root, F.open, F.provOpen);
    const notes = [...notesOf(sid)].map(([id, n]) => [id, n.state, n.open, n.error, n.data, n.acts, n.ev]);
    F.wholes.clear();
    F.callNotes = callNotes(model);
    dropWholes();
    const sig = JSON.stringify([lay, notes, S.explain, [...F.callNotes]]);
    if (sig === F.sig) return;
    F.sig = sig;
    draw(lay);
  }

  return { L, NOTE, COPY, MAX_BRANCHES, isSide, counted, steps, build, cluster, parallel, mergeUnits, layout, elbow, blockHeight, textLines, render, leave, toggle, toggleProv, fitDetail, askInfo,
    isTerminal, peers, statusOf, askFor, explain, dismiss, toggleNote, placeNotes, noteHeight, needsMore, coverage, evidence, outputSources, fnv64, callNotes, showCall, togglePart, F };
})();
