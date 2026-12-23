'use strict';
// What the proxy recorded (src/proxy/), joined with the agents' own telemetry when a session is
// read. Both records stay on disk as they came; nothing here depends on which arrived first.
//
// - The proxy supplies bodies and how a call ended. Telemetry supplies prompts, decisions, tool
//   runs, cost and, where it has them, tokens: each call is counted once.
// - A Claude Code call is the same one when both name the provider's request id. Until its end is
//   logged, or when it has none, its request tells: the same body, sent at the same time.
// - Codex logs no request id. A call is the same one when its thread, model and start fit one
//   call only, and nothing else of it contradicts that (tokens, tool calls). One that started at
//   another time, or asked for other tools, is another call. Any other that might be the same stays
//   apart as "possibly the same call", outside the totals and the diagrams.
// - A session without telemetry gets its tool calls from what the model asked for and the results
//   the next request gave it: the agent's report, with no decision and no run time.
// (Named Relay: Proxy is JavaScript's own.)

const Relay = (() => {
  const SOURCE = 'inspector.source', PREFIX = 'inspector.';
  const isRelayed = e => e?.attrs?.[SOURCE] === 'proxy';
  // Which record a session's events came from: 'telemetry', 'proxy' or 'both', whether or not a
  // call of one was joined with the other's (null without events).
  function sourceOf(events) {
    const proxy = events.some(isRelayed), telemetry = events.some(e => !isRelayed(e));
    return proxy && telemetry ? 'both' : proxy ? 'proxy' : telemetry ? 'telemetry' : null;
  }
  // How far apart the two may say that a call was sent.
  const NEAR = 1500, NEAR_BODY = 60e3;
  // How far the start a Codex request names may be from the time its event was logged, besides how
  // long sending took. A thread's next request waits for an answer, which takes longer.
  const SAME_START = 100;
  const toNum = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);
  const TOKENS = ['input_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'output_tokens'];
  const LABEL = { input_tokens: 'input tokens', cache_read_tokens: 'cached input tokens', cache_creation_tokens: 'cache write tokens', output_tokens: 'output tokens' };

  // The proxy's calls: { id, req, resp, end }, by the id it gave each.
  function relayedCalls(events) {
    const calls = new Map();
    for (const e of events) {
      const id = isRelayed(e) && e.attrs.request_body_id;
      if (!id) continue;
      const part = { api_request_body: 'req', api_response_body: 'resp', api_request: 'end', api_error: 'end' }[e.name];
      if (!part) continue;
      if (!calls.has(id)) calls.set(id, { id });
      calls.get(id)[part] ??= e;
    }
    return calls;
  }

  // ------------------------------------------------------------ Claude Code
  // The telemetry's calls, by request id, and the request bodies no response body ties to one.
  function loggedCalls(events) {
    const byRq = new Map(), byRb = new Map(), all = [];
    const call = (map, k) => { let c = map.get(k); if (!c) { c = { spans: [] }; map.set(k, c); all.push(c); } return c; };
    for (const e of events) {
      if (isRelayed(e) || e.rawName) continue;
      const a = e.attrs || {}, rq = a.request_id, rb = a.request_body_id;
      if (e.kind === 'span') { if (e.name === 'claude_code.llm_request' && rq) call(byRq, rq).spans.push(e); continue; }
      if (e.name === 'api_response_body' && rq) {
        const c = call(byRq, rq);
        c.resp ??= e;
        if (rb && !c.rb) {
          c.rb = rb;
          const q = byRb.get(rb);
          if (q && q !== c) { c.req ??= q.req; q.gone = true; }
          byRb.set(rb, c);
        }
      } else if (e.name === 'api_request_body' && rb) {
        const c = call(byRb, rb);
        c.req ??= e; c.rb = rb;
      } else if ((e.name === 'api_request' || e.name === 'api_error') && rq) call(byRq, rq).end ??= e;
    }
    return { byRq, open: all.filter(c => !c.gone && c.req && !c.resp) };
  }
  // What two records of one request have in common: the whole of it (model, system prompt, tools and
  // messages), and the message it goes on from. Not by `fingerprint` where `wording` is there:
  // Claude Code redacts the thinking in the bodies it logs, so only the text without it is the same.
  const bodyKey = s => {
    const whole = s && !s.unavailable && (s.wording || s.fingerprint);
    return whole ? JSON.stringify([whole, s.thread ?? null, s.previous_message_id ?? null]) : null;
  };

  function pairClaude(calls, logged, events) {
    const pairs = new Map(), left = [];
    for (const p of calls) {
      const rq = p.end?.attrs.request_id ?? p.resp?.attrs.request_id, o = rq && logged.byRq.get(rq);
      if (o && !o.taken) { o.taken = p; pairs.set(p, o); }
      if (!o?.req) left.push(p);
    }
    // By their bodies, the nearest in time first.
    const byKey = new Map();
    for (const o of logged.open) {
      const k = bodyKey(o.req.summary);
      if (k && !o.taken) { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(o); }
    }
    const near = [];
    for (const p of left) for (const o of byKey.get(bodyKey(p.req?.summary)) || []) {
      const d = Math.abs(o.req.ts_ms - p.req.ts_ms);
      if (d <= NEAR_BODY) near.push({ p, o, d });
    }
    near.sort((x, y) => x.d - y.d);
    const placed = new Set();
    for (const { p, o } of near) {
      if (o.taken || placed.has(p)) continue;
      o.taken = p; placed.add(p);
      const had = pairs.get(p);   // its end is known by request id; this is its request
      pairs.set(p, had ? { ...had, req: o.req, rb: o.rb } : o);
    }
    // A call that ended early may have logged no response body to tie its end to its request, and
    // with --proxy-no-bodies nothing to compare the requests by. Its request is then the one the page
    // finds without the proxy (Graph.earlyEndBodies), also where only the proxy says it ended early.
    const cut = new Map();
    for (const [p, o] of pairs) if (o.end?.name === 'api_request' && !o.req) cut.set(o.end, p);
    if (cut.size) {
      const open = new Map(logged.open.filter(o => !o.taken).map(o => [o.req, o]));
      const evs = events.filter(e => !isRelayed(e) && (e.name !== 'api_request_body' || open.has(e)))
        .map(e => cut.has(e) ? { ...e, attrs: { ...e.attrs, request_status: e.attrs.request_status ?? cut.get(e).end?.attrs.request_status } } : e);
      const byRb = new Map([...open.values()].map(o => [o.rb, o])), found = Graph.earlyEndBodies(evs);
      for (const p of cut.values()) {
        const had = pairs.get(p), o = byRb.get(found.get(had.end.attrs.request_id));
        if (o) { o.taken = p; pairs.set(p, { ...had, req: o.req, rb: o.rb }); }
      }
    }
    return pairs;
  }

  // ------------------------------------------------------------ Codex
  const threadOf = e => String(e.attrs?.['conversation.id'] ?? e.session_id);
  function codexCalls(events) {
    const byRq = new Map();
    for (const e of events) {
      const c = e.rawName && e.ctx, rq = c?.request_id;
      if (!rq) continue;
      let o = byRq.get(rq);
      if (!o) byRq.set(rq, o = { rq, spans: [], tools: new Set() });
      if (c.role === 'start') o.req = e;
      else if (c.role) o.end = e;
      // What a code-mode script ran has ids of Codex's own (exec-<uuid>, seen in 0.179.0), which no
      // response lists.
      else if (e.attrs.tool_use_id && !/^exec-[0-9a-f]{8}-/.test(e.attrs.tool_use_id)) o.tools.add(e.attrs.tool_use_id);
    }
    const out = [];
    for (const o of byRq.values()) {
      const s = o.req || o.end;
      if (!s) continue;
      // An HTTP request is logged when its answer starts: its duration says when it was sent.
      const http = s.rawName === 'codex.api_request';
      o.start = s.ts_ms - (http ? toNum(s.attrs.duration_ms) ?? 0 : o.req ? 0 : toNum(s.attrs.duration_ms) ?? 0);
      o.exact = !http && !!o.req;
      // Logged once it was sent: it may have started this much before.
      o.sending = o.exact ? toNum(s.attrs.duration_ms) ?? 0 : 0;
      o.thread = threadOf(s);
      out.push(o);
    }
    return out;
  }
  const tokensOf = e => e && toNum(e.attrs.output_tokens) != null ? ['input_tokens', 'cache_read_tokens', 'output_tokens'].map(k => toNum(e.attrs[k]) ?? 0).join() : null;

  function pairCodex(calls, logged) {
    const pairs = new Map(), maybe = new Map(), fits = new Map(), wanted = new Map();
    const byThread = new Map();
    for (const o of logged) { if (!byThread.has(o.thread)) byThread.set(o.thread, []); byThread.get(o.thread).push(o); }
    for (const p of calls) {
      if (!p.req) continue;
      const own = toNum(p.req.attrs['inspector.agent_start_ms']), start = own ?? p.req.ts_ms;
      const tools = new Set((p.resp?.summary?.tool_uses || []).map(t => t.id));
      const list = [];
      for (const o of byThread.get(threadOf(p.req)) || []) {
        const m = o.req?.attrs.model ?? o.end?.attrs.model;
        if (m && p.req.attrs.model && !sameModel(m, p.req.attrs.model)) continue;
        if (Math.abs(o.start - start) > NEAR) continue;
        const a = tokensOf(o.end), b = tokensOf(p.end);
        const tool = [...o.tools].some(t => tools.has(t)), same = tool || !!(a && a === b);
        // The request itself says when its thread sent it, as its event does.
        const exact = own != null && o.exact && own === o.start;
        const elsewhen = own != null && o.exact && (own < o.start - o.sending - SAME_START || own > o.start + SAME_START);
        const against = elsewhen || (!tool && tools.size > 0 && o.tools.size > 0);
        if (against && !exact && !tool) continue;   // another call
        list.push({ p, o, exact, tool, same, against, differs: !!(a && b && a !== b) });
      }
      fits.set(p, list);
      for (const f of list) { if (!wanted.has(f.o)) wanted.set(f.o, []); wanted.get(f.o).push(f); }
    }
    const taken = new Set();
    const alone = (list, ok) => { const l = list.filter(f => !f.against && !pairs.has(f.p) && !taken.has(f.o) && ok(f)); return l.length === 1 ? l[0] : null; };
    // The surest first: what each settles leaves fewer for the next.
    for (const ok of [f => f.exact, f => f.tool, f => f.same && !f.differs, f => !f.differs]) {
      for (const [p, list] of fits) {
        if (pairs.has(p)) continue;
        const f = alone(list, ok);
        if (f && alone(wanted.get(f.o), ok) === f) { pairs.set(p, f.o); taken.add(f.o); }
      }
    }
    for (const [p, list] of fits) {
      const f = !pairs.has(p) && list.find(f => !taken.has(f.o));
      if (f) maybe.set(p, f.o);
    }
    return { pairs, maybe };
  }

  // ------------------------------------------------------------ one call from two records
  // An alias and the dated model it stands for are the same (claude-x-20260131, gpt-x-2026-01-31).
  const base = m => String(m ?? '').replace(/\[[^\]]*\]$/, '').replace(/-(latest|20\d{6}|20\d\d-\d\d-\d\d)$/, '');
  const sameModel = (a, b) => base(a) === base(b);
  // (has_payload is the server's word; an event as it is on disk, for the export, names its file.)
  const hasBody = e => !!(e?.has_payload || e?.payload != null || e?.payload_ref) && !e.summary?.unavailable;

  // How a record says that its call ended.
  const said = e => e.name === 'api_error' ? 'error' : e.attrs.request_status || 'complete';

  // Where the two disagree about a call, in words: [{ what, telemetry, proxy }].
  function differences(o, p) {
    const out = [];
    if (!o || !p) return out;
    const a = o.attrs, b = p.attrs;
    for (const k of TOKENS) {
      const x = toNum(a[k]), y = toNum(b[k]);
      if (x != null && y != null && x !== y) out.push({ what: LABEL[k], telemetry: x, proxy: y });
    }
    if (a.model && b.model && !sameModel(a.model, b.model)) out.push({ what: 'model', telemetry: a.model, proxy: b.model });
    const x = said(o), y = b['inspector.ending'] === 'unknown' ? x : said(p);
    // A release that says nothing of an early end does not deny it.
    if (x !== y && !(x === 'complete' && y !== 'error')) out.push({ what: 'how it ended', telemetry: x, proxy: y });
    return out;
  }

  // One event of a call from its two records (either may be missing), under the call's ids. The
  // telemetry's word goes first, but for what the proxy supplies: the body and the ending. An error
  // telemetry logged stays one, and a call it counted stays counted (`name` is telemetry's).
  function merge(o, p, ids) {
    const again = { remake: (o2, p2) => merge(o2, p2, ids), logged: o ?? null, relayed: p ?? null };
    if (!p) return { ...o, ...again, attrs: { ...o.attrs, ...ids }, src: 'both' };
    if (!o) return { ...p, ...again, attrs: { ...p.attrs, ...ids }, src: ids ? 'both' : 'proxy' };
    const { error, request_status: status, 'inspector.ending': ending, 'inspector.ending_detail': detail, ...more } = p.attrs;
    const attrs = { ...more, ...o.attrs, ...ids };
    // An end the proxy did not see says nothing: telemetry's word stands.
    if (ending && ending !== 'unknown') {
      attrs['inspector.ending'] = ending;
      if (detail) attrs['inspector.ending_detail'] = detail;
      if (o.name === 'api_request') {
        delete attrs.request_status;
        const early = status ?? (p.name === 'api_error' ? 'failed' : null);
        if (early) attrs.request_status = early;
      }
    }
    // A body the telemetry names but does not hold: the proxy's event stands for it, so what is
    // asked of the server by its id finds one.
    const whose = (o.name === 'api_response_body' && !hasBody(o) && hasBody(p)) ? { ...p, ts_ms: o.ts_ms, seq: o.seq } : o;
    const sum = hasBody(p) || !o.summary ? p : o;
    return { ...whose, ...again, attrs, src: 'both', summary: sum.summary, cell: sum.cell ?? whose.cell,
      has_payload: o.has_payload || p.has_payload, payload: p.payload ?? o.payload, payload_ref: p.payload_ref ?? o.payload_ref,
      original: p.original, earlier: p.earlier, diff: differences(o, p) };
  }

  // ------------------------------------------------------------ which record a fact is from
  // An event's own record(s): { telemetry, proxy }.
  const records = e => e?.logged || e?.relayed ? { telemetry: e.logged ?? null, proxy: e.relayed ?? null } : { telemetry: e ?? null, proxy: null };
  // The record the body shown of an event is from (as merge picks it), or null: neither has it.
  function bodySource(e) {
    const { telemetry, proxy } = records(e);
    return hasBody(proxy) ? 'proxy' : hasBody(telemetry) ? 'telemetry' : null;
  }
  // The records the token counts of a call's row are from, in the order the row reads them: its
  // end, else its response body, else its span. [] when none has any.
  function tokenSources(evs) {
    const end = records(evs.find(e => e.name === 'api_request' && e.kind === 'log')), has = (e, k) => toNum(e?.attrs[k]) != null;
    const from = new Set(TOKENS.map(k => has(end.telemetry, k) ? 'telemetry' : has(end.proxy, k) ? 'proxy' : null).filter(Boolean));
    if (!from.size) {
      const resp = evs.find(e => e.name === 'api_response_body'), r = records(resp);
      if (Object.values(resp?.summary?.usage ?? {}).some(v => toNum(v) != null)) from.add(r.proxy && (hasBody(r.proxy) || !r.telemetry?.summary) ? 'proxy' : 'telemetry');
      else if (evs.some(e => e.kind === 'span' && TOKENS.some(k => has(e, k)))) from.add('telemetry');
    }
    return ['telemetry', 'proxy'].filter(x => from.has(x));
  }

  // ------------------------------------------------------------ sessions without telemetry
  // A tool call the bodies tell, as the page's tool events; `ids` those of its call, and `maybe`
  // the logged call its own is possibly the same as.
  function reportedTool(e, ids, maybe) {
    const attrs = { ...e.attrs, ...ids };
    if (attrs['conversation.id']) Object.assign(attrs, Codex.toolFields({ tool_name: attrs.tool_name, call_id: attrs.tool_use_id, arguments: attrs.tool_input }));
    // A result is stored at the time of the request that brings it back: its agent had it before.
    const call = e.name === 'proxy_tool_call';
    return { ...e, name: call ? 'tool_decision' : 'tool_result', ts_ms: call ? e.ts_ms : e.ts_ms - 1, attrs, src: 'proxy', reported: true, relayed: e,
      ...(maybe && { maybe }), remake: (_, p) => reportedTool(p, ids, maybe) };
  }
  // What Claude Code asks beside its work, by the name its telemetry gives it: the proxy sees the
  // request, not the name. A suggestion says what it is. A title is asked for without tools, from the
  // text of the session, and answered as {"title": "…"} (both seen in Claude Code 2.1.356).
  // Any other request keeps no name: null.
  function purposeOf(p) {
    const s = p.req?.summary, a = p.req?.attrs;
    if (!s || a.agent_id || a.query_source != null || !/^claude[-_ ]?code/i.test(p.req.resource?.['service.name'] ?? '')) return null;
    const asked = String(s.last_user_text ?? '').trimStart();
    if (asked.startsWith('[SUGGESTION MODE:')) return 'prompt_suggestion';
    if (!s.n_tools && (/^(<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*)?<session>/.test(asked) || /^\s*\{\s*"title"\s*:/.test(p.resp?.summary?.text ?? ''))) return 'generate_session_title';
    return null;
  }
  // The prompts the requests of the main agent add, when no telemetry logs any: a request that
  // ends in a text of yours and gives no tool result. One that adds only a reminder (a background
  // task's end, say) has none. Claude Code asks for a title and the like, or whether there is quota
  // left, without tools: where the agent has tools, a request without them is none of yours.
  function readPrompts(calls, purposes) {
    const own = calls.filter(p => p.req && !p.req.attrs.agent_id && p.req.attrs.query_source == null && !purposes.has(p.id));
    const armed = own.some(p => p.req.summary?.n_tools > 0), out = [];
    let last = null;
    for (const { req } of own.sort((x, y) => x.req.ts_ms - y.req.ts_ms || x.req.id - y.req.id)) {
      const s = req.summary;
      if (!s?.last_user_text || s.last_user_tool_results || (armed && !s.n_tools) || /^\s*<system-reminder>/.test(s.last_user_text)) continue;
      const k = JSON.stringify([s.n_messages, s.previous_message_id, s.anchor]);
      if (k === last) continue;   // sent again
      last = k;
      out.push({ id: req.id - 0.5, kind: 'log', name: 'user_prompt', ts_ms: req.ts_ms, session_id: req.session_id, received_ms: req.received_ms,
        attrs: { prompt: s.last_user_text }, resource: req.resource, src: 'proxy', reported: true });
    }
    return out;
  }

  // The events of a session (in the page's terms: Codex.canonical) with both records joined.
  // Returns { events, maybe, report }: `maybe` are the events of calls that are possibly one
  // telemetry logged too, and `report` says what was captured (null for a session the proxy saw
  // nothing of).
  function join(events) {
    if (!events.some(isRelayed)) return { events, maybe: [], report: null };
    const calls = [...relayedCalls(events).values()];
    const codex = calls.filter(p => (p.req ?? p.end ?? p.resp).attrs['conversation.id']);
    const rest = calls.filter(p => !codex.includes(p));
    const logged = loggedCalls(events), theirs = codexCalls(events);
    const { pairs, maybe } = pairCodex(codex, theirs);
    for (const [p, o] of pairClaude(rest, logged, events)) pairs.set(p, o);

    // Each event that is replaced, and by what (null: by nothing).
    const to = new Map(), idsOf = new Map(), diffs = [];
    for (const [p, o] of pairs) {
      const ids = { request_body_id: o.rb ?? p.id };
      const rq = o.rq ?? (o.resp ?? o.end ?? o.spans[0])?.attrs.request_id ?? (p.end ?? p.resp)?.attrs.request_id;
      if (rq) ids.request_id = rq;
      idsOf.set(p.id, ids);
      for (const part of ['req', 'resp', 'end']) {
        const x = o[part], y = p[part];
        if (!x && !y) continue;
        const m = merge(x, y, ids);
        // Its thread went on, but the proxy saw how it ended.
        if (part === 'req' && m.ctx?.interrupted && p.end) m.ctx = { ...m.ctx, interrupted: false };
        if (x) to.set(x, m);
        if (y) to.set(y, x ? null : m);
        if (m.diff?.length) diffs.push({ key: ids.request_body_id, diff: m.diff });
      }
      for (const s of o.spans) to.set(s, { ...s, attrs: { ...s.attrs, ...ids } });
    }
    const maybeOf = new Map([...maybe].map(([p, o]) => [p.id, o.rq]));
    // Those telemetry names no purpose of, as it logged nothing of the call.
    const purposes = new Map(rest.filter(p => !pairs.has(p)).map(p => [p.id, purposeOf(p)]).filter(([, q]) => q));

    const ran = new Set();
    for (const e of events) {
      if (isRelayed(e)) continue;
      const a = e.attrs || {};
      if (e.name === 'tool_decision' || e.name === 'tool_result' || e.name.startsWith('claude_code.tool')) for (const id of [a.tool_use_id, a['gen_ai.tool.call.id']]) if (id) ran.add(id);
    }
    const out = [], apart = [];
    for (const e of events) {
      if (to.has(e)) { const m = to.get(e); if (m) out.push(m); continue; }
      if (!isRelayed(e)) { out.push(e); continue; }
      const of = maybeOf.get(e.attrs.request_body_id);
      if (e.name === 'proxy_tool_call' || e.name === 'proxy_tool_result') {
        // What a call that may be a repeat asked for stays apart with it.
        if (!ran.has(e.attrs.tool_use_id)) (of ? apart : out).push(reportedTool(e, idsOf.get(e.attrs.request_body_id), of));
        continue;
      }
      if (of) apart.push({ ...e, src: 'proxy', maybe: of, relayed: e, remake: (_, p) => ({ ...p, src: 'proxy', maybe: of, relayed: p }) });
      else {
        const q = purposes.get(e.attrs.request_body_id), alone = p => ({ ...p, ...(q && { attrs: { ...p.attrs, query_source: q } }), src: 'proxy', relayed: p });
        out.push({ ...alone(e), remake: (_, p) => alone(p) });
      }
    }
    if (!events.some(e => !isRelayed(e) && e.name === 'user_prompt')) out.push(...readPrompts(calls.filter(p => !maybe.has(p)), purposes));
    out.sort((x, y) => x.ts_ms - y.ts_ms || (x.seq ?? 0) - (y.seq ?? 0) || x.id - y.id);
    return { events: out, maybe: apart, report: reportOf(events, calls, pairs, maybe, diffs, logged, theirs) };
  }

  // What was captured of a session, for its capture report.
  function reportOf(events, calls, pairs, maybe, diffs, logged, theirs) {
    const paired = new Set([...pairs.values()].map(o => o.end ?? o.req).filter(Boolean));
    const seen = new Set(), alone = o => { const e = o.end ?? o.req; if (e && !paired.has(e) && !o.taken) seen.add(e); };
    for (const o of logged.byRq.values()) if (o.end || o.resp || o.req) alone({ ...o, end: o.end ?? o.resp });
    for (const o of logged.open) alone(o);
    theirs.forEach(alone);
    const count = f => { const m = new Map(); for (const p of calls) { const k = f(p); if (k != null) m.set(k, (m.get(k) || 0) + 1); } return Object.fromEntries(m); };
    const first = p => (p.req ?? p.end ?? p.resp).attrs;
    const gaps = events.filter(e => isRelayed(e) && e.name === 'proxy_gap')
      .map(e => ({ at: e.ts_ms, until: e.end_ts_ms ?? null, records: toNum(e.attrs.unsaved_records), error: e.attrs.error }));
    return {
      both: pairs.size, proxy: calls.length - pairs.size - maybe.size, maybe: maybe.size, telemetry: seen.size,
      bodies: calls.filter(p => hasBody(p.req)).length, calls: calls.length,
      unsaved: calls.filter(p => p.req?.attrs['inspector.body_error'] || p.resp?.attrs['inspector.body_error']).length,
      endings: count(p => p.end ? p.end.attrs['inspector.ending'] : 'in progress'),
      sessionSource: count(p => first(p)['inspector.session_source']),
      upstreams: count(p => first(p)['inspector.upstream']),
      transports: count(p => first(p)['inspector.transport']),
      apis: count(p => first(p)['inspector.api']),
      streaming: count(p => p.req?.attrs.fine_grained_tool_streaming == null ? null : p.req.attrs.fine_grained_tool_streaming ? 'on' : 'off'),
      betas: [...new Set(calls.flatMap(p => String(p.req?.attrs.request_headers?.['anthropic-beta'] ?? '').split(',').map(x => x.trim()).filter(Boolean)))].sort(),
      gaps, diffs,
    };
  }

  // The full event behind a joined one, given the full record of each side (as the server sends
  // it, a Codex one mapped): the same join again, with whole texts and bodies.
  function whole(e, logged, relayed) {
    const m = e.remake(logged ?? undefined, relayed ?? undefined);
    return { ...m, ts_ms: e.ts_ms, ctx: e.ctx ?? m.ctx, also: [logged && { from: 'telemetry', e: logged }, relayed && { from: 'proxy', e: asStored(relayed) }].filter(Boolean) };
  }
  // A relayed event as it is on disk, with its body as it was sent.
  function asStored(e) {
    const { original, earlier, ...rest } = e;
    return original === undefined ? rest : { ...rest, payload: original };
  }

  const SESSION_SOURCE = {
    agent: 'an id the agent sent', header: 'the x-inspector-session header', path: 'the name in the base URL',
    response: 'the earlier response its request names', history: 'inferred from the conversation it repeats', new: 'none: a session of its own',
  };
  return { isRelayed, sourceOf, hasBody, sameModel, said, bodySource, tokenSources, join, whole, differences, SESSION_SOURCE };
})();
