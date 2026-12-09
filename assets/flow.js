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
//                    agent that waits for its subagents)
//   layout(tree)   → where each block, line, join circle and lane goes; no DOM involved
//   render(list, sid) draws the layout as HTML blocks over an SVG of lines, in a scroll area that
//                    keeps its place as the diagram grows: new steps never scroll it.
// The session is read through the graph view's model (Graph.buildGraph(s).facts), which already
// tells who made each call, which calls and subagents still run, and which Agent call started each
// subagent. Uses the helpers and state defined in index.html (S, el, num, fmtTok, fmtCost, …).

const Flow = (() => {
  const MAIN = 'main';
  // A parallel group wider than this many branches merges its steps by kind, one branch per kind.
  const MAX_BRANCHES = 4;
  // Block details list at most this many of a block's calls.
  const MAX_DETAIL = 30;
  const EXIT_COMMANDS = new Set(['exit', 'quit', 'clear']);
  // Tools that put a question to you, and how their block is titled.
  const ASK = { AskUserQuestion: 'Question to you', ExitPlanMode: 'Plan for your approval', request_user_input: 'Question to you' };
  // Geometry, in CSS pixels. BW: block width; HEAD, LH: header and text line heights; BPAD: block
  // padding; CHARS: characters per text line, to tell how many lines a text needs; VGAP: between
  // steps; HGAP: between branches; FORK, JOIN: room for lines to split and meet; JR: join circle
  // radius; LANE: margin of a subagent's lane around its blocks; WAIT: room for the line of an agent
  // that waits for its subagents.
  const L = { BW: 300, PAD: 24, VGAP: 28, HGAP: 40, FORK: 16, JOIN: 16, JR: 7, HEAD: 20, LH: 17, BPAD: 8, CHARS: 44, CORNER: 8, LANE: 10, WAIT: 60 };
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
    const resp = new Map(), rqEnd = new Map(), asked = new Map();
    for (const e of f.evs) if (e.name === 'api_response_body' && e.attrs?.request_id) resp.set(e.attrs.request_id, e.summary || {});
    // The tools a response asked for: from its body, or else the tool calls that name its request.
    for (const c of f.calls) { const rq = c.a.request_id; if (rq) { if (!asked.has(rq)) asked.set(rq, []); asked.get(rq).push(c.label || c.name); } }
    const model = (e, who, running, id, lost = null) => {
      const a = e.attrs || {}, q = a.query_source;
      if (isSide(q) && q !== 'compact' && !side) return;
      const rs = resp.get(a.request_id) || {};
      const start = running ? e.ts_ms : Graph.sentAt(e) ?? e.ts_ms, end = running ? Math.max(f.now, start) : Math.max(e.ts_ms, start);
      add({ kind: q === 'compact' ? 'compact' : 'model', lane: who, id, start, end, sort: start,
        model: a.model || e.summary?.model || rs.model || '', side: isSide(q), qsrc: q, running, noResult: !!lost, why: lost?.reason ?? null,
        failed: e.name === 'api_error', error: e.name === 'api_error' ? `${a.status_code ?? ''} ${a.error ?? ''}`.trim() || 'error' : null,
        tin: (num(a.input_tokens) || 0) + (num(a.cache_read_tokens) || 0) + (num(a.cache_creation_tokens) || 0), tout: num(a.output_tokens) || 0,
        cost: num(a.cost_usd), dur: running || lost ? null : end - start, text: rs.text || '', tools: rs.tool_uses ? rs.tool_uses.map(t => t.name) : asked.get(a.request_id) || [],
        discarded: f.discarded.has(a.request_id) });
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
    for (const c of f.calls) {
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
        preview: ask ? question(c) : toolParamsPreview(c.a), dur: c.result ? dur : null });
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
      const ends = [r.completed?.ts_ms, bg ? null : c?.result?.ts_ms, notice?.ts, r.noEvents ? null : r.last].filter(Number.isFinite);
      const join = status === 'running' ? Infinity : Math.max(start, ...ends);
      agents.set(n.key, add({ kind: 'spawn', lane: n.parentKey, id: 'a:' + (c ? c.id : r.id), start, end: join, sort: start, join, key: n.key, node: n, status,
        running: status === 'running', failed: status === 'failed', stopped: status === 'stopped', bg, report: handed.get(n.key) ?? reports.get(n.key) ?? null }));
    }

    // The end of the session: /exit, /quit or /clear with nothing logged after it.
    const exitTs = Graph.exitedAt(s.cevents ?? s.events);
    if (exitTs != null) add({ kind: 'end', lane: MAIN, id: 'end', start: exitTs, end: exitTs, sort: Infinity, command: exit?.attrs?.command_name });

    // At the same time, a prompt goes before the thinking it starts, and thinking before its actions.
    for (const list of lanes.values()) list.sort((x, y) => x.sort - y.sort || RANK[x.kind] - RANK[y.kind] || x.start - y.start);
    return { s, g, f, lanes, agents, noCost: !!s.noCost };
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
    let blocks = 0, stepsN = 0;
    walk(root, b => { blocks++; if (b.kind !== 'merge' && b.kind !== 'agent') stepsN += b.items.length; });
    return { root, blocks, steps: stepsN, agents: ctx.agents.size, noCost: ctx.noCost };
  }

  function walk(node, fn) {
    if (node.type === 'block') fn(node);
    else if (node.type === 'seq') for (const x of node.items) walk(x, fn);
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
  function units(items) {
    return mergeUnits(cluster(items).map(g => g.length === 1 ? block(g) : parallel(g)));
  }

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
  // reads as thinking ×2 → terminal ×2).
  function mergeUnits(list) {
    const isBlock = u => u?.type === 'block';
    const same = (a, b) => isBlock(a) && isBlock(b) && a.lane === b.lane && mergeKey(a.items[0]) != null && mergeKey(a.items[0]) === mergeKey(b.items[0]);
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
  const mark = i => i.running ? '⏳' : i.rejected ? '⊘' : i.failed ? '✗' : i.noResult ? '·' : '✓';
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
        const chip = b.kind === 'compact' ? 'compact' : last.side ? String(last.qsrc).replace(/_/g, ' ') : 'thinking';
        const title = b.kind === 'compact' ? `Compact conversation · ${models.join(' + ')}` : `${who} · ${models.join(' + ')}`;
        const text = last.running ? '⏳ waiting for the response…' : last.noResult ? `∅ no response logged (${last.why})` : last.failed ? `✗ ${last.error}`
          : last.text ? oneLine(last.text, 600) : tools.length ? '→ ' + counted(tools) : '';
        // Calls without a response logged have no tokens or cost: a block of only those shows none.
        const lost = its.filter(i => i.noResult).length, known = lost < n;
        const cost = known ? money(sum(its, i => i.cost), ctx) : '', dur = sum(its, i => i.dur), discarded = its.filter(i => i.discarded).length;
        const foot = [plural(n, 'call'), known ? `${fmtTok(sum(its, i => i.tin))} in / ${fmtTok(sum(its, i => i.tout))} out` : '', cost,
          dur ? fmtDur(dur) : '', running ? `${running} in flight` : '', nFailed ? `${nFailed} failed` : '', discarded ? `${discarded} discarded` : '',
          lost ? (known ? `${lost} without response` : 'no response logged') : ''].filter(Boolean).join(' · ');
        const detail = its.map(i => `${fmtTime(i.start)} ${mark(i)} ${Graph.modelShort(i.model)} · `
          + (i.noResult ? `no response logged (${i.why})` : `${fmtTok(i.tin)} in / ${fmtTok(i.tout)} out`)
          + (i.dur != null ? ` · ${fmtDur(i.dur)}` : '') + (i.failed ? ` · ${i.error}` : i.text ? ` · ${oneLine(i.text, 100)}` : i.tools.length ? ` · → ${counted(i.tools)}` : ''));
        v = { chip, title, text, foot, detail };
        break;
      }
      case 'tool': {
        const labels = uniq(its.map(i => i.cat.label));
        const running = its.filter(i => i.running).length, bg = its.filter(i => i.running && i.bg).length, rejected = its.filter(i => i.rejected).length;
        const dur = sum(its, i => i.dur);
        v = { chip: 'action', title: labels.join(' + '),
          text: n === 1 ? oneLine(last.preview, 600) : its.map(i => base(i.preview)).filter(Boolean).join(' · '),
          foot: [plural(n, 'call'), running - bg ? `${running - bg} running` : '', bg ? `${bg} in background` : '', rejected ? `${rejected} rejected` : '',
            nFailed - rejected ? `${nFailed - rejected} failed` : '', dur ? fmtDur(dur) : ''].filter(Boolean).join(' · '),
          detail: its.map(i => `${fmtTime(i.start)} ${mark(i)} ${i.name}: ${oneLine(i.preview, 160)}`) };
        break;
      }
      case 'ask':
        v = { chip: 'to you', title: last.cat.label, text: oneLine(last.preview, 600),
          foot: last.running ? 'waiting for your answer' : last.rejected ? 'declined' : last.failed ? 'failed' : last.noResult ? 'no answer logged' : 'answered', detail: [] };
        break;
      case 'agent': {
        const sp = last, nd = sp.node, models = lanesModels(sp.key, ctx);
        const status = { running: '● running', done: '✓ done', failed: '✗ failed', stopped: 'no end event' }[sp.status];
        v = { chip: 'subagent', title: nd.type + (sp.bg ? ' (background)' : ''), text: nd.desc || oneLine(nd.prompt || '', 300),
          foot: [models.join(' + ') || 'model not known yet', status].join(' · '), detail: [] };
        break;
      }
      case 'merge': {
        const running = its.filter(i => i.running).length;
        const who = sp => `${sp.running ? '⏳' : sp.failed ? '✗' : sp.stopped ? '·' : '✓'} ${sp.node.type}`;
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
    v.badge = n > 1 && b.kind !== 'merge' ? '×' + n : '';
    if (v.detail.length > MAX_DETAIL) v.detail = [...v.detail.slice(0, MAX_DETAIL), `… ${v.detail.length - MAX_DETAIL} more`];
    v.tip = [v.title, v.text, v.foot].filter(Boolean).join('\n');
    b.view = v;
  }

  // ------------------------------------------------------------ layout
  // How many lines a block's text takes: as many as it needs, up to 3 for a prompt and 2 for the
  // rest, or 10 when the block is open.
  function textLines(b, open) {
    const t = b.view.text;
    if (!t) return 0;
    return Math.min(open ? 10 : b.kind === 'prompt' ? 3 : 2, Math.ceil(t.length / L.CHARS));
  }
  function blockHeight(b, open) {
    const v = b.view;
    return L.BPAD * 2 + L.HEAD + textLines(b, open) * L.LH + (v.foot ? L.LH : 0) + (open && v.detail.length ? v.detail.length * L.LH + 4 : 0);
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
  // lines, open, view}], edges: [{d, kind, live}], joins: [{id, x, y, r, live}], lanes: [{id, x, y,
  // w, h}] }. An edge is live (drawn moving) while the step it leads to runs.
  function layout(root, open = new Set()) {
    const out = { blocks: [], edges: [], joins: [], lanes: [], w: 0, h: 0 };
    const A = L.BW / 2;
    const edge = (d, kind, live) => out.edges.push({ d, kind, live: !!live });
    // How far each node reaches to the left (l) and right (r) of its axis.
    const ext = new Map();
    function measure(node) {
      let e;
      if (node.type === 'block') e = { l: A, r: A };
      else if (node.type === 'wait') e = { l: L.WAIT / 2, r: L.WAIT / 2 };
      else if (node.type === 'seq') {
        e = { l: 0, r: 0 };
        for (const it of node.items) { const x = measure(it); e.l = Math.max(e.l, x.l); e.r = Math.max(e.r, x.r); }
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
        const isOpen = open.has(node.id), h = blockHeight(node, isOpen), live = node.view.status === 'running';
        out.blocks.push({ id: node.id, kind: node.kind, x: ax - A, y, w: L.BW, h, lines: textLines(node, isOpen), open: isOpen, view: node.view });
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
      const r = place(root, L.PAD + e.l, L.PAD);
      out.w = e.l + e.r + 2 * L.PAD;
      out.h = r.bottom + L.PAD;
    }
    return out;
  }

  // ------------------------------------------------------------ drawing
  const F = { sid: null, open: new Set(), sig: '', bound: false, side: false, model: null };
  try { F.side = localStorage.getItem(SIDE_KEY) === '1'; } catch { /* storage disabled: off */ }

  function sv(tag, attrs) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) e.setAttribute(k, v);
    return e;
  }

  function toggle(id) {
    if (F.open.has(id)) F.open.delete(id); else F.open.add(id);
    scheduleRender();
  }

  function blockEl(b) {
    const v = b.view;
    const e = el('div', { class: `fb k-${b.kind} st-${v.status}${b.open ? ' open' : ''}`, 'data-id': b.id, role: 'button', tabindex: '0',
      'aria-expanded': String(b.open), title: v.tip, style: `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px` },
    el('div', { class: 'fb-h' }, el('span', { class: 'fb-chip', text: v.chip }), el('span', { class: 'fb-t', text: v.title }),
      v.badge ? el('span', { class: 'fb-n', text: v.badge }) : null),
    b.lines ? el('div', { class: 'fb-x', style: `-webkit-line-clamp:${b.lines};line-clamp:${b.lines};max-height:${b.lines * L.LH}px`, text: v.text }) : null,
    v.foot ? el('div', { class: 'fb-f', text: v.foot }) : null,
    b.open && v.detail.length ? el('div', { class: 'fb-d' }, v.detail.map(d => el('div', { text: d, title: d }))) : null);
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
    // Arrowheads: one for finished steps, one in the accent colour for lines into running steps.
    const defs = sv('defs', {});
    for (const [id, cls] of [['fArrow', 'f-arrow'], ['fArrowLive', 'f-arrow live']]) {
      const m = sv('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 9, markerHeight: 9, markerUnits: 'userSpaceOnUse', orient: 'auto' });
      m.append(sv('path', { class: cls, d: 'M0 0L10 5L0 10z' }));
      defs.append(m);
    }
    svg.append(defs);
    for (const l of lay.lanes) svg.append(sv('rect', { class: 'f-lane', x: l.x, y: l.y, width: l.w, height: l.h, rx: 10 }));
    for (const x of lay.edges) {
      svg.append(sv('path', { class: `f-edge f-${x.kind}${x.live ? ' live' : ''}`, d: x.d, 'marker-end': `url(#${x.live ? 'fArrowLive' : 'fArrow'})` }));
    }
    for (const j of lay.joins) svg.append(sv('circle', { class: 'f-joint' + (j.live ? ' live' : ''), cx: j.x, cy: j.y, r: j.r }));
    canvas.replaceChildren(svg, ...lay.blocks.map(blockEl));
    stage.scrollTop = top; stage.scrollLeft = left;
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

  function render(list, sid) {
    bindOnce();
    if (sid !== F.sid) {
      F.sid = sid; F.open.clear(); F.sig = '';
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
    const lay = layout(model.root, F.open);
    const sig = JSON.stringify(lay);
    if (sig === F.sig) return;
    F.sig = sig;
    draw(lay);
  }

  return { L, MAX_BRANCHES, isSide, counted, steps, build, cluster, parallel, mergeUnits, layout, elbow, blockHeight, textLines, render, leave, toggle, F };
})();
