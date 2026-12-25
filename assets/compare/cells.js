// A session as a column of cells, one per model request, from the inspector's own reading of it
// (logic.js), and columns put side by side. No DOM here, so the tests can ask.

const ENDS = new Set(['exit', 'quit', 'clear']);
// What Claude Code calls the requests it makes beside its work, also when it runs under a service.name
// of your own. Another agent's own names are not known: its requests are shown.
const HELPERS = new Set(['generate_session_title', 'prompt_suggestion']);
const num = v => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v));
const LETTERS = 'ABCD';
export const letter = i => LETTERS[i];
export const MAX_SESSIONS = 4;

// How a call ended, as a word the server knows (Outcome in src/compare/ask.rs), its label here and
// how bad it looks.
export const OUTCOMES = {
  completed: ['', ''], refused: ['refused', 'bad'], fallback: ['answered by fallback', 'warn'], error: ['API error', 'bad'],
  cut_off: ['cut off', 'bad'], stopped: ['stopped', 'warn'], discarded: ['discarded', 'warn'], retried: ['sent again', 'warn'],
  cancelled: ['likely cancelled', 'warn'], dropped: ['dropped', 'dim'], interrupted: ['interrupted', 'warn'],
  superseded: ['no response logged', 'warn'], exited: ['ended by exit', 'dim'], waiting: ['waiting…', 'dim'],
  end_unknown: ['end unknown', 'warn'],
};
export const TOOL_OUTCOMES = {
  ok: ['✓', 'good'], failed: ['✗ failed', 'bad'], rejected: ['⊘ rejected', 'bad'], blocked: ['⊘ blocked by reviewer', 'bad'],
  running: ['… running', 'dim'], no_result: ['∅ no result', 'dim'], returned: ['↩ returned', 'dim'], unknown: ['? unknown', 'dim'],
};

function callOutcome(r) {
  const v = r.view;
  if (v.refusal?.kind === 'refused') return 'refused';
  if (v.badge === 'api error') return 'error';
  if (r.endedEarly) return r.endedEarly === 'failed' ? 'cut_off' : 'stopped';
  // The proxy recorded it, and did not see its end.
  if (v.badge === 'end unknown') return 'end_unknown';
  if (r.discardedBy) return 'discarded';
  if (v.refusal?.kind === 'fallback') return 'fallback';
  // Anything logged beside the request ends the call.
  if (r.events.some(e => e.name !== 'api_request_body')) return 'completed';
  return ['dropped', 'interrupted', 'retried', 'cancelled', 'superseded', 'exited'].find(k => r[k]) ?? 'waiting';
}
// `error`: whether a later request told the model that the call failed, if one gave it the result.
// `output`: whether its own events hold what it returned.
function toolOutcome(r, error, output) {
  const v = r.view;
  if (v.blocked) return 'blocked';
  if (v.badge === 'rejected') return 'rejected';
  if (v.failed) return 'failed';
  if (v.l2.includes('✓ success')) return 'ok';
  // Its end was not logged, but its result was captured. One known from bodies alone (r.reported) has
  // no log of its run: that it gave a result is all that is known.
  if (error != null) return error ? 'failed' : r.reported ? 'returned' : 'ok';
  if (output) return 'returned';
  return r.superseded || r.exited ? 'no_result' : 'running';
}

// One joined from telemetry and the proxy is stored twice.
const at = events => [...new Set(events.flatMap(e => (e.logged || e.relayed ? [e.logged, e.relayed] : [e])).map(e => (e?.raw ?? e)?.at).filter(Boolean))];
// Without Claude Code's reminders and blank lines: a cell has few lines to show.
const clean = s => String(s ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\n\s*\n/g, '\n').trim();
const hidden = p => p == null || p === '' || /^\s*(<redacted>|\[redacted\])/i.test(p);
// The text of a prompt event, whichever name its agent logs it under.
const promptText = e => e.attrs.prompt ?? e.attrs.prompt_text;

// The column of session `id`: what its first cell says of it, and its cells, oldest first.
// `app`: an inspector (createInspector) of its own. `events`: as /api/sessions/<id> sends them.
export function buildColumn(app, id, events) {
  // Numbered in their order, as the inspector's store numbers them.
  events.forEach((e, i) => { e.id = i + 1; });
  app.addEvents(events);
  const s = app.S.sessions.get(app.rootThread(id));
  if (!s) throw new Error(`session ${id} has no events`);
  app.buildSession(s);
  app.linkRows(s);
  const { Graph, Flow } = app, agent = app.agentOf(s.meta.service), known = ['claude', 'codex'].includes(agent.cls);
  const sideCall = r => (known ? Flow.isSide(r.view.qsrc) && r.view.qsrc !== 'compact' : HELPERS.has(r.view.qsrc));
  // A row without an id of its own (every Codex request) is keyed by an event's number, which changes when
  // the session is read again with more events. A cell is keyed by where that event is stored instead, so
  // what you selected stays the same request.
  const keyOf = r => r.key.replace(/^(ev:|api:rq:codex:)(\d+)$/, (key, kind, n) => kind + (events[n - 1]?.at ?? n));

  // The subagents, as the graph knows them, in the order they started.
  const subs = [...Graph.buildGraph(s).nodes.values()].filter(n => n.kind === 'agent').sort((a, b) => a.rec.first - b.rec.first)
    .map((n, i) => ({ id: String(n.rec.id), index: i, name: n.type || 'subagent', task: n.desc || '', status: n.status, startedBy: n.rec.call?.id ?? null, calls: 0, tokens: 0 }));
  const subById = new Map(subs.map(x => [x.id, x])), subByCall = new Map(subs.filter(x => x.startedBy).map(x => [x.startedBy, x]));

  // What each request told the model of its tool calls, by call id; spans and Codex tell it themselves.
  const results = new Map(), told = new Map();   // told: whether the request said that the call failed
  for (const e of s.cevents) for (const x of e.cell?.results ?? []) if (!told.has(x.id)) { results.set(x.id, x.text); told.set(x.id, !!x.error); }
  for (const e of s.cevents) {
    const own = e.cell?.output ?? (e.rawName === 'codex.tool_result' ? e.attrs.output : null), tid = e.attrs?.tool_use_id ?? e.attrs?.['gen_ai.tool.call.id'];
    if (own != null && tid && !results.has(tid)) results.set(tid, String(own));
  }

  const callOf = app.toolCallers(s.rows), tools = new Map(), strayOf = new Map();
  for (const r of s.rows) {
    if (r.type !== 'tool' || r.maybe) continue;   // asked for by a call that may be a repeat, which has no cell
    const tid = r.key.startsWith('tool:') ? r.key.slice(5) : '', o = toolOutcome(r, told.get(tid), results.has(tid)), call = callOf(r);
    const d = r.events.find(e => e.name === 'tool_decision' || e.name === 'tool_result');
    const t = { id: tid, name: r.view.tool, what: r.view.l1, outcome: o, why: whyOf(r, o), result: results.get(tid) ?? '', dur: r.view.dur, exitCode: r.view.exitCode,
      subagent: subByCall.get(tid) ?? null, who: r.who, at: at(r.events), ts: d?.ts_ms ?? r.ts, after: !!r.ran?.call.waited };
    if (call) { if (!tools.has(call)) tools.set(call, []); tools.get(call).push(t); } else strayOf.set(r, t);
  }

  // Whether the tool calls a request asked for together ran one after another (ranApart in index.html), in
  // the inspector's words: `short` for its cell, the others for its details, with a line for each call in
  // the order they ran.
  const ranOf = ({ ran }) => ran && { n: ran.ran.n, kind: ran.ran.kind, likely: ran.ran.likely, short: app.RAN[ran.ran.kind].replace(/^ran /, ''),
    title: app.ranTitle(ran.ran), note: app.ranNote(ran.ran), lines: app.ranLines(s, ran.ran), why: app.ranWhy(s) };

  // A call that only the response names: its agent logs no tool events (one of your own, say), or they
  // were lost. A later request that holds its result tells that it ran, and how it ended.
  const logged = new Set(s.rows.filter(r => r.type === 'tool').map(r => r.key));
  for (const r of s.rows) {
    for (const e of r.type === 'api' && !r.maybe ? r.events : []) {
      for (const t of (e.name === 'api_response_body' && e.summary?.tool_uses) || []) {
        if (!t?.id || logged.has('tool:' + t.id)) continue;
        logged.add('tool:' + t.id);
        if (!tools.has(r)) tools.set(r, []);
        tools.get(r).push({ id: t.id, name: t.name, what: app.toolParamsPreview({ tool_input: t.input }), outcome: told.has(t.id) ? (told.get(t.id) ? 'failed' : e.src === 'proxy' ? 'returned' : 'ok') : 'unknown', why: '',
          result: results.get(t.id) ?? '', dur: null, exitCode: null, subagent: subByCall.get(t.id) ?? null, at: [], ts: e.ts_ms });
      }
    }
  }

  // The request that answers each prompt of yours: the first of its turn, as the inspector links them
  // (linkRows). A prompt you sent while the agent worked waits for the turn it starts.
  const minor = r => r.events.every(x => x.minor), answers = new Map(), headOf = new Map();
  for (const r of s.rows) {
    if (r.type !== 'api' || r.maybe || r.who || minor(r) || sideCall(r)) continue;
    const head = s.turnOf.get(r);
    if (head && !answers.has(head)) { answers.set(head, r); headOf.set(r, head); }
  }
  const askedIn = r => {
    // One read from its request (no telemetry logged it) is cut short there: the request has it whole.
    const e = r.events[0], p = promptText(e), lost = hidden(p) || r.reported;
    if (r.reported) return { text: clean(p), lost, key: null, at: [] };
    return { text: lost ? `(prompt not logged, ${e.attrs.prompt_length ?? '?'} characters)` : clean(p), lost, key: e.cell?.prompt_key ?? null, at: at(r.events) };
  };
  // A prompt no event tells of (its log lost, or its agent logs none) is known from the request that
  // carried it: one of the main agent, before any prompt was logged, that adds text and no tool result.
  // Later in a session that logs its prompts, such a text is the agent's own (a hook's feedback, say).
  // Nor is one the proxy alone saw, without tools where the agent has some: no request for your work.
  let promptLogged = false, lastAsked = null;
  const armed = s.rows.some(r => r.type === 'api' && !r.who && r.events.some(e => e.summary?.n_tools > 0));
  const unlogged = (r, req, w, given) => {
    if (promptLogged || (r.src === 'proxy' && armed && !req.summary?.n_tools) || !given.length || r.who || r.view.qsrc === 'compact' || w.compacted || given.some(t => Graph.taskNotice(t) || Graph.agentMessage(t))) return null;
    const key = req.cell?.input_key ?? null, place = [Graph.convPos(req.summary), key ?? given.join('\n')].join(' ');
    // The same request sent again asks nothing new.
    if (place === lastAsked) return null;
    lastAsked = place;
    return { text: given.join('\n'), key, at: [] };
  };

  // An attempt without a logged cost whose agent sent the same request again, at a cost it logged: that
  // cost includes the failed attempts' (Claude Code before 2.1.349, see Graph.retriedCalls), so nothing
  // is estimated for it. Without the query source: the proxy's record of an attempt may name none.
  const paid = new Map(), yours = Graph.userPromptTimes(s.cevents);
  const sentAs = r => ({ id: r.key, ...r.req, qsrc: '', main: !r.req.who, ended: r.view.cost != null });
  for (const r of s.rows) {
    if (r.type !== 'api' || r.view.cost == null || !r.req?.fp) continue;
    if (!paid.has(r.req.fp)) paid.set(r.req.fp, []);
    paid.get(r.req.fp).push(sentAs(r));
  }
  const resent = r => paid.has(r.req?.fp) && Graph.retriedCalls([sentAs(r), ...paid.get(r.req.fp)], yours).has(r.key);

  const cells = [], cyber = [], waiting = new Map();   // agent -> what its next request answers to
  const pending = who => { if (!waiting.has(who)) waiting.set(who, { prompts: [], notes: [], strays: [], at: [] }); return waiting.get(who); };
  let ended = null, title = null, gaps = 0;
  for (const r of s.rows) {
    const e = r.events[0];
    if (r.type === 'prompt') {
      const a = e.attrs, p = promptText(e), w = pending(r.who);
      if (Graph.taskNotice(p)) { w.notes.push(`background task ${Graph.taskNotice(p).status ?? 'reported'}`); continue; }
      const msg = Graph.agentMessage(p);
      if (msg) { w.notes.push(`message from ${subById.get(msg.from)?.name ?? 'an agent'}: ${msg.text}`); w.at.push(...at(r.events)); continue; }
      // A command Claude Code runs itself (/model, /exit) asks no model.
      if (!isPrompt(r)) { if (ENDS.has(a.command_name)) ended = a.command_name; else w.notes.push(`you ran /${a.command_name}`); continue; }
      promptLogged ||= !r.who;
      if (!answers.has(r)) w.prompts.push(askedIn(r));
    } else if (r.type === 'api') {
      if (minor(r)) continue;
      // It may be a call that has a cell already, and counts in no total: named beside the next one,
      // without its events, which are no evidence about that other request.
      if (r.maybe) { pending(r.who).notes.push('a call the proxy recorded is possibly one of these: nothing tells for sure'); continue; }
      const v = r.view, side = sideCall(r), req = r.events.find(x => x.name === 'api_request_body'), resp = r.events.find(x => x.name === 'api_response_body');
      const text = resp?.cell?.text || r.events.map(x => x.name === 'assistant_response' && !hidden(x.attrs.response) && x.attrs.response).find(Boolean) || resp?.summary?.text || '';
      if (v.qsrc === 'generate_session_title') title = titleOf(text) ?? title;
      // A side call (a title, a suggestion) is sent beside the request that answers your prompt.
      const w = side ? { prompts: [], notes: [], strays: [], at: [] } : pending(r.who);
      if (!side) waiting.delete(r.who);
      // A prompt that heads no turn with a request goes with the next request, unless that one says it
      // belongs to another turn (prompt.id): it then waits on, and may never be answered.
      if (w.prompts.length && !r.who && r.events.some(x => x.attrs?.['prompt.id'])) pending(r.who).prompts.push(...w.prompts.splice(0));
      if (headOf.has(r) && isPrompt(headOf.get(r))) w.prompts.push(askedIn(headOf.get(r)));
      const fed = req?.cell?.results?.length ?? req?.summary?.last_user_tool_results ?? 0, added = req?.cell?.input?.map(clean).filter(Boolean) ?? [];
      // What the request added beside tool results: from its body, else as its summary keeps it.
      const given = added.length || fed ? added : [clean(req?.summary?.last_user_text)].filter(Boolean);
      const asks = !side && !fed && !w.prompts.length ? unlogged(r, req, w, given) : null;
      if (asks) w.prompts.push(asks);
      // Prompts logged without their text are what the request added, when it is clear which is which.
      const lost = w.prompts.filter(p => p.lost), read = lost.length > 0 && lost.length === w.prompts.length && (lost.length === 1 ? given.length > 0 : lost.length === given.length);
      if (read) lost.forEach((p, i) => { p.text = lost.length === 1 ? given.join('\n') : given[i]; });
      const prompts = w.prompts.map(p => p.text);
      cyber.push(cyberOf(r.events));
      const sub = r.who ? subById.get(r.who) ?? { id: r.who, index: subs.length, name: r.who.replace(/^name:/, '') } : null;
      const tok = v.tokens ?? {}, parts = [tok.in, tok.cr, tok.cw].filter(n => n), tin = parts.length || tok.out ? parts.reduce((a, b) => a + b, 0) : null, outcome = callOutcome(r);
      if (sub && subById.has(sub.id)) { sub.calls++; sub.tokens += (tin ?? 0) + (tok.out ?? 0); }
      // Without a prompt, or beside prompts whose texts are not known, what the request added (a subagent's
      // task, say).
      cells.push({ kind: 'call', key: keyOf(r), tag: r.link.tag, ts: r.ts, side, purpose: side || v.qsrc === 'compact' ? v.qsrc : '', who: r.who, sub,
        model: v.model.replace(/^↪ /, ''), prompts, promptKey: w.prompts[0] ? w.prompts[0].key ?? req?.cell?.input_key ?? null : null, notes: w.notes, input: prompts.length && (read || !lost.length) ? '' : given.join('\n'),
        fed, thinking: clean(resp?.cell?.thinking), text: clean(text), outcome, why: callWhy(r, outcome), stop: v.stop ?? '', tools: tools.get(r) ?? [], ran: ranOf(r), several: r.several, strays: w.strays, differs: r.diff,
        tin, tout: tok.out ?? null, cost: v.cost, resent: resent(r), dur: v.dur, at: [...w.prompts.flatMap(p => p.at), ...w.at, ...at(r.events)] });
    } else if (strayOf.has(r)) {
      // A tool call whose own request was not captured is no request: a cell of its own would shift every
      // request after it off the row it is compared on. It goes with the next request of its agent.
      pending(r.who).strays.push(strayOf.get(r));
    } else if (r.type === 'event' && e.name === 'compaction') {
      pending(r.who).at.push(...at(r.events));
      pending(r.who).compacted = true;
      pending(r.who).notes.push(`conversation compacted (${num(e.attrs.pre_tokens) ?? '?'} → ${num(e.attrs.post_tokens) ?? '?'} tokens)`);
    } else if (e.name === 'proxy_gap') {
      // Calls are missing here, from the totals too.
      gaps++;
      pending('').at.push(...at(r.events));
      pending('').notes.push(r.view.l1);
    } else if (r.type === 'event' && !known && e.name !== 'subagent_completed') {
      // An agent of your own may log events the inspector doesn't know: they say what they say.
      pending('').at.push(...at(r.events));
      pending('').notes.push(ownEvent(e, app.isStd));
    }
  }
  // What came after the last request: how the session ended, and anything its agent still logged.
  const left = [...waiting.values()], unanswered = left.flatMap(w => w.prompts);
  cells.push({ kind: 'end', key: 'end', ts: s.last, who: '', sub: null, prompts: unanswered.map(p => p.text), notes: left.flatMap(w => w.notes), tools: [], strays: left.flatMap(w => w.strays), outcome: 'completed', at: [...unanswered.flatMap(p => p.at), ...left.flatMap(w => w.at)],
    text: s.exited != null ? `Session ended with /${ended}` : 'Last event captured' });
  // Turns: each of your prompts starts one.
  let turn = 0;
  for (const c of cells) { if (c.kind === 'call' && !c.who && c.prompts.length) turn++; c.turn = Math.max(1, turn); }

  const first = cells.find(c => c.kind === 'call' && c.prompts.length);
  const calls = cells.filter(c => c.kind === 'call'), all = cells.flatMap(c => [...c.tools, ...c.strays]), count = (list, k) => list.filter(x => x.outcome === k).length;
  return {
    id: s.id, asked: id, apart: s.rows.filter(r => r.maybe).flatMap(r => at(r.events)), agent, service: s.meta.service ?? '', source: s.source, gaps, version: s.meta.version ?? '', title, prompt: first?.prompts[0] ?? clean(s.title), promptKey: first ? first.promptKey : unanswered[0]?.key ?? null,
    models: s.models, cyber: cyberFacts(cyber), subagents: subs, started: s.first, last: s.last, exited: s.exited != null, cells,
    totals: { calls: calls.length, tools: all.length, prompts: cells.reduce((n, c) => n + c.prompts.length, 0), input: s.tin + s.tcr + s.tcw, cached: s.tcr, output: s.tout, cost: s.noCost ? null : s.cost,
      refused: count(calls, 'refused'), errors: count(calls, 'error'), rejected: count(all, 'rejected') + count(all, 'blocked'), failed: count(all, 'failed'),
      // Requests that asked for several tool calls together, by how those ran (ranApart in index.html).
      several: calls.reduce((n, c) => { if (c.several) { n[c.several.kind]++; n.likely ||= c.several.likely; } return n; }, { one: 0, partly: 0, together: 0, unknown: 0, likely: false }) },
  };
}

// An event of an agent of your own, as text: how something ended goes first.
const VERDICT = /^(outcome|result|status|verdict|success|error|stop_reason)$/;
function ownEvent(e, isStd) {
  const facts = Object.entries(e.attrs).filter(([k, v]) => !isStd(k) && v != null && v !== '');
  facts.sort(([a], [b]) => VERDICT.test(b) - VERDICT.test(a));
  return `${e.name}: ${facts.map(([k, v]) => `${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · ')}`;
}
// Whether a prompt row asks a model: a command Claude Code runs itself (/model, /exit) doesn't.
function isPrompt(r) {
  const a = r.events[0].attrs;
  return !(a.command_name && (a.command_source ?? 'builtin') === 'builtin');
}
function whyOf(r, o) {
  if (o === 'blocked') return r.view.blocked.replace(/^blocked by auto-mode reviewer ?/, '').replace(/^\((.*)\)$/, '$1');
  if (o === 'failed') return r.view.l2.match(/✗ failed: (.*?)(?: · [\d.]+[kM]?B result)?$/)?.[1] ?? '';
  return '';
}
function callWhy(r, o) {
  const v = r.view;
  if (o === 'refused') return [v.refusal.category && `category ${v.refusal.category}`, v.refusal.explanation].filter(Boolean).join(': ');
  if (o === 'fallback') return `${v.refusal.asked ?? 'the requested model'} refused, ${v.refusal.served ?? 'another model'} answered`;
  if (o === 'error') return v.l1.split('  ')[0];
  return '';
}
// What the records of one call tell of its cyber access. OpenAI's bodies name a program (Cyber in
// src/compare/capture.rs). Anthropic's API says it only in words, where it refuses a request: the tier the
// account has, or that one can apply for the Cyber Verification Program (seen in December 2026).
function cyberOf(events) {
  const of = name => events.filter(e => e.name === name), program = list => list.map(e => e.cell?.cyber_program).find(Boolean) ?? null;
  const asked = of('api_request_body'), answers = of('api_response_body');
  const said = answers.map(e => e.summary?.stop_details).filter(d => d?.category === 'cyber').map(d => String(d.explanation ?? '')).join('\n');
  return { read: asked.some(e => e.cell), asked: program(asked), named: program(answers), applied: answers.some(e => e.cell?.daybreak_blue_applied),
    tier: said.match(/\bYou have ([A-Z][A-Za-z ]{0,40}? Access)\b/)?.[1] ?? null, apply: /\bapply for the Cyber Verification Program\b/.test(said) };
}
const PROGRAMS = { daybreak_blue: 'Daybreak Blue', daybreak_red: 'Daybreak Red', standard: 'Standard safeguards' };
// The same of a whole session, a line per fact, each with whose word it is. Empty when nothing was captured.
function cyberFacts(calls) {
  const n = (k, v = true) => calls.filter(c => c[k] === v).length, some = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`, names = k => calls.map(c => c[k]).filter(Boolean);
  const programs = [...new Set([...names('asked'), ...names('named')])].sort(), out = programs.map(p => {
    const asked = n('asked', p), named = n('named', p);
    return `${PROGRAMS[p] ?? p}: ${[asked && `asked for by ${some(asked, 'request')}`, named && `named in ${some(named, 'answer')}`].filter(Boolean).join(', ')}`;
  });
  if (n('applied')) out.push(`Daybreak Blue applied, says the moderation record of ${some(n('applied'), 'answer')}`);
  const silent = calls.filter(c => c.read && !c.asked && !c.named).length;
  if (programs.length && silent) out.push(`No program named: ${some(silent, 'request')}`);
  for (const t of [...new Set(names('tier'))].sort()) out.push(`${t}, says the API in ${some(n('tier', t), 'refusal')}`);
  if (n('apply')) out.push(`${some(n('apply'), 'refusal')} suggest${n('apply') === 1 ? 's' : ''} applying for the Cyber Verification Program`);
  return out;
}
// Why a column has none of it, beside one that has: known only for the providers that tell it in one place.
export const cyberUnknown = c => (c.models.some(m => /^claude-/.test(m)) ? 'Claude\'s API tells it only when it refuses a request.' : c.agent.cls === 'codex' && c.source === 'telemetry' ? 'Codex\'s telemetry leaves it out: only the proxy records it.' : '');
// Claude Code asks for a session title as JSON: {"title": "…"}.
function titleOf(text) {
  try { const t = JSON.parse(text)?.title; return typeof t === 'string' && t.trim() ? t.trim() : null; } catch { return null; }
}

// What a tool call returned, or why it failed, on one line.
export const resultOf = t => ((t.why ? t.why + ' ' : '') + t.result).replace(/\s+/g, ' ').trim();
// The notes of a cell, with a line for each tool call beside it whose own request was not captured.
export const notesOf = c => [...c.notes, ...c.strays.map(t => `request not captured: ${[TOOL_OUTCOMES[t.outcome][0], t.name, t.what, resultOf(t) && '→ ' + resultOf(t)].filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 300)}`)];

// The cells of a column that are shown. The last one may hold tool calls of subagents: hidden with them.
export const shown = (column, { side = false, subagents = true } = {}) => column.cells.filter(c => (side || !c.side) && (subagents || !c.who))
  .map(c => (!subagents && c.strays.some(t => t.who) ? { ...c, strays: c.strays.filter(t => !t.who) } : c));

// Columns side by side: rows of one cell per column, null where a session has none.
// `by`: 'request', the nth request of each session beside the nth of the others; or 'prompt', each
// of your prompts starts on the same row in every session, and a shorter turn leaves gaps.
// A column still loading or failed is null.
export function align(columns, { by = 'request', ...what } = {}) {
  const lists = columns.map(c => (c ? shown(c, what) : []));
  const most = lists => Math.max(0, ...lists.map(l => l.length));
  const rows = (lists, turn) => Array.from({ length: most(lists) }, (_, i) => ({ turn: i === 0 ? turn : null, cells: lists.map(l => l[i] ?? null) }));
  if (by !== 'prompt') return rows(lists, null);
  const turns = Math.max(0, ...lists.flatMap(l => l.map(c => c.turn)));
  return Array.from({ length: turns }, (_, t) => rows(lists.map(l => l.filter(c => c.turn === t + 1)), t + 1)).flat();
}

// Which columns were given the same first prompt: for each, the letters of the others. Judged by the
// server's hash of the whole prompt (prompt_key and input_key in src/compare/capture.rs), never by the
// text shown, which can be cut or stand for one not logged. Without a hash nothing is claimed.
export function samePrompt(columns) {
  return columns.map((c, i) => columns.flatMap((o, j) => (j !== i && c?.promptKey && c.promptKey === o?.promptKey ? [letter(j)] : [])));
}

// Whether some request has tokens and no logged cost, which the server may estimate (src/compare/prices.rs).
const uncosted = c => c.kind === 'call' && c.cost == null && (c.tin != null || c.tout != null);
export const needsEstimate = column => column.cells.some(uncosted);
// Puts the server's answer about the whole column (`asked`) into it: `estimate` of each cell, and in the
// totals their sum, apart from what was logged, with what it leaves out: [[why, how many requests], …].
export function addEstimates(column, { checked, cells: [list] }) {
  const out = { usd: 0, calls: 0, checked, without: [] }, without = new Map();
  column.cells.filter(c => c.kind !== 'end').forEach((c, i) => {
    if (c.cost != null) return;
    c.estimate = list[i]?.usd ?? null;
    if (c.estimate != null) { out.usd += c.estimate; out.calls++; return; }
    const why = list[i]?.why ?? 'no tokens logged';
    without.set(why, (without.get(why) ?? 0) + 1);
  });
  out.without = [...without];
  column.totals.estimate = out;
}

// A cell as the server is asked about it. The first cell of a column stands for the whole session: all its
// requests, as in its totals, also those the grid hides (side calls, subagents). `apart` names what is no
// evidence: the calls that are possibly ones telemetry logged, whose bodies the server must not read.
export function asked(column, index, cells, whole = false) {
  if (whole) cells = column.cells;
  const tools = list => list.map(t => ({ id: t.id, at: t.at, outcome: t.outcome, ...(t.after && { waited: true }) })), end = cells.find(c => c.kind === 'end');
  const call = c => ({ tag: c.tag, at: c.at, outcome: c.outcome, ...(c.resent && { resent: true }), ...(c.ran && { ran: (c.ran.likely ? 'likely_' : '') + c.ran.kind }), tools: tools(c.tools), strays: tools(c.strays) });
  return { column: index, session: column.id, whole, calls: cells.filter(c => c.kind !== 'end').map(call), after: end?.at ?? [], strays: tools(end?.strays ?? []), apart: column.apart };
}
