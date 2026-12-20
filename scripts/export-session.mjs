#!/usr/bin/env node
// Exports one captured session as a JSON timeline of its model calls, for another model to review
// how the agent behaved. Every model call lists its request, then its responses (or the errors and
// refusals that ended it) or, when nothing came back, the reason why. Items are ordered by time,
// oldest first, and each names the agent that made it and the model it asked for and got.
//
// Usage: node scripts/export-session.mjs <session id or unique prefix> [options]
//   --data-dir <dir>         the inspector's data folder (default: data)
//   --raw-bodies-dir <dir>   the raw API bodies folder (default: <data-dir>/raw-bodies)
//   --out <file>             write the JSON there (default: standard output)
//   --full-messages          send every request's whole message list, not only what is new in it
//   --tool-names-only        list the tools offered to the model by name, without their schemas
//   --max-chars <n>          cut every string longer than n characters (default: no limit)
//   --compact                no indentation
//   --inspector <path>       the inspector binary that checks provenance (default: $INSPECTOR_BIN,
//                            the newer of target/release and target/debug, else on the PATH)
//
// It reads the stored events (data/events/*.jsonl) and raw bodies, saved to files or inside the
// events, directly, so the inspector need not run. Calls are told apart and judged (errors,
// refusals, discarded responses, calls with no end) by the page's own code (assets/*.js), so the
// export says what the session list shows. It therefore runs from a source checkout (Node 22 or
// later): the release archives hold the binary, with the page built in, not assets/.
// Each tool call's provenance (what of it was copied from untrusted content its model had, see
// src/provenance.rs) is read by the inspector binary itself (--provenance-stdin), so the export
// and the page apply the same rules.
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FORMAT = 'coding-agent-inspector/session-export@1';
const RECENT_CALLS = 30;   // how many earlier calls of an agent a full request is compared with
const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url));

// ------------------------------------------------------------------ the page's logic
// Runs assets/codex.js, assets/graph.js, assets/flow.js and the inline script of assets/index.html in a context
// whose browser globals do nothing, as tests/js/harness.mjs does, and returns what the export uses.
function stub() {
  return new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : stub()),
    apply: () => stub(), construct: () => stub(), set: () => true,
  });
}
export function loadPage(assetsDir = ASSETS) {
  const read = name => fs.readFileSync(path.join(assetsDir, name), 'utf8');
  const html = read('index.html');
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  if (inline.length !== 1) throw new Error(`expected one inline script in index.html, found ${inline.length}`);
  // The page above the script is blanked out (its line breaks kept), so that a line or offset in the
  // script is the same in index.html: in error messages, and for coverage.
  const code = html.slice(0, inline[0].index + '<script>'.length).replace(/[^\n]/g, ' ') + inline[0][1];
  const ctx = vm.createContext({
    console, document: stub(), window: stub(), navigator: stub(), localStorage: stub(),
    location: { hash: '', protocol: 'http:', host: '127.0.0.1:7070' },
    WebSocket: class { close() {} }, fetch: () => new Promise(() => {}),
    requestAnimationFrame: () => 0, setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {},
  });
  for (const f of ['codex.js', 'graph.js', 'flow.js']) vm.runInContext(read(f), ctx, { filename: path.join(assetsDir, f) });
  vm.runInContext(code, ctx, { filename: path.join(assetsDir, 'index.html') });
  return vm.runInContext('({ S, addEvents, buildSession, rootThread, agentOf, PROV_REASON, Graph, Codex })', ctx);
}

// ------------------------------------------------------------------ stored events
// What the store would load (src/store.rs, Store::open): every readable line of every session
// file, copies left by retried batches dropped, sorted and numbered as the server numbers them.
function dedupeKey(e) {
  if (e.kind === 'span') {
    const sid = e.span?.span_id;
    return sid ? `s|${e.span.trace_id ?? ''}|${sid}` : null;
  }
  if (e.seq != null) return `l|${e.session_id}|${e.name}|${e.ts_ms}|${e.seq}`;
  const codex = String(e.name).startsWith('codex.') || /codex/i.test(String(e.resource?.['service.name'] ?? ''));
  return codex && e.time_ns != null ? `n|${e.name}|${e.time_ns}|${JSON.stringify([e.attrs ?? null, e.body ?? null])}` : null;
}
// Each line is decoded on its own, strictly, as the store reads it (Store::open): invalid UTF-8 or
// a line cut short by a failed write spoils that line only, and is skipped rather than repaired.
// A byte-order mark stays, and fails to parse, as it does there.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function* lines(buf) {
  for (let at = 0; at < buf.length;) {
    const nl = buf.indexOf(0x0a, at), end = nl < 0 ? buf.length : nl;
    yield buf.subarray(at, end);
    at = end + 1;
  }
}
export function readEvents(eventsDir) {
  const events = [], seen = new Set();
  let bad = 0;
  for (const f of fs.readdirSync(eventsDir).filter(f => f.endsWith('.jsonl')).sort()) {
    for (const bytes of lines(fs.readFileSync(path.join(eventsDir, f)))) {
      if (bytes.every(b => b === 0x20 || (b >= 0x09 && b <= 0x0d))) continue;
      let e;
      try { e = JSON.parse(UTF8.decode(bytes)); } catch { bad++; continue; }
      if (!e || typeof e !== 'object' || typeof e.name !== 'string') { bad++; continue; }
      const k = dedupeKey(e);
      if (k != null) { if (seen.has(k)) continue; seen.add(k); }
      events.push(e);
    }
  }
  events.sort((a, b) => a.ts_ms - b.ts_ms || (a.seq ?? 0) - (b.seq ?? 0) || a.received_ms - b.received_ms);
  events.forEach((e, i) => { e.id = i + 1; e.attrs ??= {}; e.resource ??= {}; });
  return { events, bad };
}

// ------------------------------------------------------------------ raw bodies
// The body an event carries: inside the event (OTEL_LOG_RAW_API_BODIES=1, stored as `payload`:
// parsed when it is JSON, else its text), or in the file it names (=file:<dir>, `payload_ref`).
// null when it logged none.
const hasBody = e => e?.payload != null || !!e?.payload_ref;
function bodyOf(e, rawDir) {
  if (!hasBody(e)) return null;
  return e.payload != null ? { body: e.payload } : readBody(rawDir, e.payload_ref);
}

// A body file named by an event, read only from inside the raw-bodies folder (symlinks resolved).
export function readBody(rawDir, ref) {
  if (!ref) return { error: 'no body was logged for this event' };
  let root, file;
  try { root = fs.realpathSync(rawDir); } catch { return { error: `raw-bodies folder not found: ${rawDir}` }; }
  try { file = fs.realpathSync(path.resolve(root, ref)); } catch { return { error: `body file not found: ${ref}` }; }
  if (path.relative(root, file).startsWith('..') || path.isAbsolute(path.relative(root, file))) return { error: `body file is outside the raw-bodies folder: ${ref}` };
  const text = fs.readFileSync(file, 'utf8');
  try { return { body: JSON.parse(text) }; } catch { return { body: text }; }
}

// A response that was saved as its raw event stream, rebuilt as one message (model::reconstruct_sse).
export function fromSse(text) {
  let msg = null;
  const blocks = [], partial = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    let v;
    try { v = JSON.parse(line.slice(5).trim()); } catch { continue; }
    const i = v.index ?? 0;
    if (v.type === 'message_start') msg = v.message ?? null;
    else if (v.type === 'content_block_start') { while (blocks.length <= i) { blocks.push(null); partial.push(''); } blocks[i] = v.content_block ?? null; }
    else if (v.type === 'content_block_delta' && blocks[i] && v.delta) {
      const d = v.delta;
      if (d.type === 'text_delta') blocks[i].text = (blocks[i].text ?? '') + (d.text ?? '');
      else if (d.type === 'thinking_delta') blocks[i].thinking = (blocks[i].thinking ?? '') + (d.thinking ?? '');
      else if (d.type === 'input_json_delta') partial[i] += d.partial_json ?? '';
    } else if (v.type === 'message_delta' && msg && v.delta) { Object.assign(msg, v.delta); if (v.usage) msg.usage = v.usage; }
  }
  if (!msg) return null;
  blocks.forEach((b, i) => { if (b && partial[i]) { try { b.input = JSON.parse(partial[i]); } catch { /* cut off mid-argument */ } } });
  msg.content = blocks;
  return msg;
}

// ------------------------------------------------------------------ provenance
// The inspector binary to read provenance with: the one named, else $INSPECTOR_BIN, else the one
// built last in this checkout (release or debug), else one on the PATH.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
export function inspectorBinary(named, env = process.env) {
  if (named) return named;
  if (env.INSPECTOR_BIN) return env.INSPECTOR_BIN;
  const exe = process.platform === 'win32' ? 'coding-agent-inspector.exe' : 'coding-agent-inspector';
  const built = ['release', 'debug'].map(p => path.join(ROOT, 'target', p, exe)).filter(f => fs.existsSync(f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return built[0] ?? 'coding-agent-inspector';
}
// Runs `bin --provenance-stdin` on `input`; its answer, or an Error saying why there is none.
export function runInspector(bin) {
  return input => {
    const r = spawnSync(bin, ['--provenance-stdin'], { input: JSON.stringify(input), maxBuffer: 1 << 30, encoding: 'utf8' });
    if (r.error) return new Error(r.error.code === 'ENOENT' ? `inspector binary not found: ${bin}` : `${bin}: ${r.error.message}`);
    if (r.status !== 0) return new Error(`${bin} --provenance-stdin failed: ${String(r.stderr || '').trim().split('\n').pop() || 'exit code ' + r.status}`);
    try { return JSON.parse(r.stdout); } catch { return new Error(`${bin} --provenance-stdin answered no JSON`); }
  };
}
// The body events of a session with their bodies inline, as the inspector reads them, and the
// response bodies to check. A body that can't be read is sent without one: the inspector says
// so (not checked), never "no match". With them, the events that tell what a tool call ran with
// (its tool_result and claude_code.tool span, when they log its input), for a call whose input was
// rewritten before it ran: only the attributes the inspector reads of them.
const RUN_ATTRS = ['tool_use_id', 'gen_ai.tool.call.id', 'tool_input', 'tool_parameters', 'full_command'];
function provenanceInput(events, rawDir) {
  const out = [], check = [];
  for (const e of events) {
    const isRun = (e.kind === 'log' && e.name === 'tool_result') || (e.kind === 'span' && e.name === 'claude_code.tool');
    if (isRun && RUN_ATTRS.slice(2).some(k => e.attrs?.[k] != null)) {
      const attrs = Object.fromEntries(RUN_ATTRS.filter(k => e.attrs[k] != null).map(k => [k, e.attrs[k]]));
      out.push({ id: e.id, kind: e.kind, name: e.name, ts_ms: e.ts_ms, session_id: e.session_id, received_ms: e.received_ms ?? 0, attrs });
    }
    if (isRun) continue;
    if (e.kind !== 'log' || (e.name !== 'api_request_body' && e.name !== 'api_response_body')) continue;
    const b = bodyOf(e, rawDir);
    out.push({ id: e.id, kind: 'log', name: e.name, ts_ms: e.ts_ms, session_id: e.session_id, received_ms: e.received_ms ?? 0,
      attrs: { request_body_id: e.attrs?.request_body_id ?? null }, summary: e.summary ?? null, ...(b?.body != null ? { payload: b.body } : {}) });
    if (e.name === 'api_response_body') check.push(e.id);
  }
  return { events: out, check };
}
// A tool call's provenance in the export: as the page shows it, with the reason in words.
// Every tool call says something of its provenance: a tool provenance does not check (a read, a
// search: see sinks in rules/provenance.toml) is `not_applicable`.
const NOT_APPLICABLE = { status: 'not_applicable', reason_text: 'provenance checks only the tools rules/provenance.toml lists as sinks (terminal commands, file writes, fetches, MCP calls, …)' };
function provenanceOut(p, app) {
  if (!p) return { ...NOT_APPLICABLE };
  // Still unknown once the inspector answered: it said nothing of this call.
  if (p.status === 'pending') p = { status: 'not_checked', reason: 'error' };
  // Rewritten before it ran: the answer is about what ran, and `proposed` about what its model asked for.
  const proposed = p.proposed ? provenanceOut(p.proposed, app) : undefined;
  if (p.status === 'not_checked') return drop({ status: 'not_checked', reason: p.reason, reason_text: p.reason_text ?? app.PROV_REASON[p.reason], proposed });
  if (p.status === 'no_match') return drop({ status: 'no_match', proposed });
  return drop({ status: 'copied', matches: p.matches.map(m => drop({ fragment: m.fragment, kind: m.kind, sources: m.sources, more_sources: m.more_sources, also_in: m.also_in?.length ? m.also_in : undefined })), more: p.more, proposed });
}

// ------------------------------------------------------------------ content, made readable
// Content blocks without what only the API needs: cache markers, thinking signatures (the thinking
// itself is redacted by Claude Code) and base64 data of images and documents.
export function cleanBlock(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  const { cache_control, signature, ...rest } = b;
  if (rest.type === 'thinking') return rest.thinking && rest.thinking !== '<REDACTED>' ? { type: 'thinking', thinking: rest.thinking } : { type: 'thinking', redacted: true };
  if (rest.type === 'redacted_thinking') return { type: 'redacted_thinking', redacted: true };
  if (rest.source?.type === 'base64') rest.source = { type: 'base64', media_type: rest.source.media_type, data: `[${String(rest.source.data ?? '').length} base64 characters left out]` };
  if (Array.isArray(rest.content)) rest.content = rest.content.map(cleanBlock);
  return rest;
}
const cleanContent = c => (Array.isArray(c) ? c.map(cleanBlock) : c);
const cleanMessage = m => (m && typeof m === 'object' ? { ...m, content: cleanContent(m.content) } : m);
const cleanTool = t => { const { cache_control, ...rest } = t || {}; return rest; };

function truncateStrings(v, max) {
  if (!max) return v;
  if (typeof v === 'string') return v.length > max ? v.slice(0, max) + `…[${v.length - max} more characters cut]` : v;
  if (Array.isArray(v)) return v.map(x => truncateStrings(x, max));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, truncateStrings(x, max)]));
  return v;
}

const num = v => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v));
const truthy = v => v === true || String(v) === 'true';
const iso = ms => (ms == null || !isFinite(ms) ? null : new Date(ms).toISOString());
const parseJson = s => { if (typeof s !== 'string') return s; try { return JSON.parse(s); } catch { return s; } };
const drop = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)));

// ------------------------------------------------------------------ the export
// sessionId: a session (or Codex thread) id, or a unique prefix of one.
export function exportSession({ dataDir = 'data', rawDir, sessionId, fullMessages = false, toolNamesOnly = false, maxChars = 0, assetsDir, inspector, provenance } = {}) {
  rawDir ??= path.join(dataDir, 'raw-bodies');
  const eventsDir = path.join(dataDir, 'events');
  if (!fs.existsSync(eventsDir)) throw new Error(`no events folder at ${eventsDir}`);
  const { events, bad } = readEvents(eventsDir);
  const app = loadPage(assetsDir);
  app.addEvents(events);
  const sid = findSession(app, events, sessionId);
  const s = app.S.sessions.get(sid);
  const notes = [];
  // Provenance, by the inspector binary: the tools it checks, and each response body's answer.
  // (Codex logs no bodies: the page says so of its calls.)
  let provFailed = null;
  const ans = (provenance ?? runInspector(inspectorBinary(inspector)))(provenanceInput(s.events, rawDir));
  if (ans instanceof Error || !ans?.sinks) provFailed = ans instanceof Error ? ans.message : 'the inspector gave no answer';
  else {
    app.S.provSinks = ans.sinks;
    for (const [id, v] of Object.entries(ans.results || {})) app.S.prov.set(Number(id), v);
  }
  app.buildSession(s);
  if (bad) notes.push(`${bad} unreadable stored line(s) were skipped.`);
  if (provFailed) notes.push(`Provenance was not checked: ${provFailed}. Build the inspector (cargo build) or name it with --inspector.`);
  else notes.push('provenance (on tool calls) names the untrusted content (web pages, MCP results, other agents\' messages) that a call\'s URLs, domains, paths or long tokens also appear in, word for word, in what its model had when it asked for it: evidence of copying, not of cause. Matches also found in trusted content (your prompt, the system prompt, other tool results) list it under also_in.');
  if (sid !== sessionId && app.rootThread(sessionId) === sid && sessionId !== sid) notes.push(`${sessionId} is a subagent thread of this session; the whole session is exported.`);

  const evs = s.cevents;
  const agent = app.agentOf(s.meta?.service);
  const isCodex = agent.cls === 'codex' || evs.some(e => e.rawName);

  // Agents, as the visual view knows them: the main one and each subagent with its type and task.
  const g = app.Graph.buildGraph(s);
  const nodeId = key => (key === 'main' ? 'main' : String(key).replace(/^agent:/, ''));
  const agents = [{ id: 'main', name: agent.name }];
  for (const n of g.nodes.values()) {
    if (n.kind !== 'agent' || String(n.rec?.id).startsWith('call:')) continue;
    agents.push(drop({ id: String(n.rec.id), type: n.type, description: n.desc || undefined, parent: nodeId(n.parentKey ?? 'main'),
      spawned_by_tool_use_id: n.rec.call?.id }));
  }
  const agentOfEv = new Map();   // request id -> agent, for events that name only their request
  for (const e of evs) if (e.attrs.request_id && e.attrs.agent_id) agentOfEv.set(e.attrs.request_id, e.attrs.agent_id);
  const whoOf = e => app.Graph.canonAgent(e?.attrs?.agent_id || agentOfEv.get(e?.attrs?.request_id)) || 'main';

  // Shared definitions: each distinct system prompt and tool list once, referred to by id.
  const shared = { system_prompts: {}, tool_sets: {} };
  const sharedIds = new Map();
  const share = (kind, prefix, value) => {
    const k = kind + JSON.stringify(value);
    if (!sharedIds.has(k)) { const id = prefix + (Object.keys(shared[kind]).length + 1); sharedIds.set(k, id); shared[kind][id] = value; }
    return sharedIds.get(k);
  };

  // Tool calls, by the model call that asked for them.
  // Those whose call is not in the capture stay items of their own.
  const toolsByRequest = new Map(), toolRows = new Map(), placed = new Set();
  const notChecked = provFailed ? { status: 'not_checked', reason: 'no_inspector', reason_text: provFailed } : null;
  for (const r of s.rows.filter(r => r.type === 'tool')) {
    const t = toolCall(r, isCodex);
    t.provenance = provenanceOut(notChecked ?? r.prov, app);
    toolRows.set(t, r);
    const rq = r.events.map(e => e.attrs.request_id).find(Boolean);
    if (rq) { if (!toolsByRequest.has(rq)) toolsByRequest.set(rq, []); toolsByRequest.get(rq).push(t); }
  }

  const items = [];
  const calls = [];   // { n, item, who, qsrc, msgs (cleaned, as sent), respMsg, respId, fingerprint }
  let n = 0;
  for (const r of s.rows) {
    if (r.type === 'prompt') {
      const e = r.events.find(x => x.name === 'user_prompt');
      const a = e.attrs;
      const p = a.prompt ?? a.prompt_text;
      items.push(drop({ type: 'user_prompt', time: iso(e.ts_ms), ts_ms: e.ts_ms, seq: e.seq, id: e.id, agent: whoOf(e),
        text: p && p !== '<REDACTED>' ? p : undefined, hidden: p && p !== '<REDACTED>' ? undefined : `prompt not logged (${a.prompt_length ?? '?'} characters)`,
        command: a.command_name ? '/' + a.command_name : undefined }));
    } else if (r.type === 'api') {
      const c = modelCall(r, ++n);
      calls.push(c);
      items.push(c.item);
    } else if (r.type === 'event' && ['compaction', 'subagent_completed'].includes(r.events[0].name)) {
      const e = r.events[0], a = e.attrs;
      items.push(drop({ type: e.name, time: iso(e.ts_ms), ts_ms: e.ts_ms, seq: e.seq, id: e.id, agent: e.name === 'subagent_completed' ? 'main' : whoOf(e),
        details: drop({ trigger: a.trigger, tokens_before: num(a.pre_tokens), tokens_after: num(a.post_tokens), subagent: a.agent_id ? app.Graph.canonAgent(a.agent_id) : undefined,
          subagent_type: a.agent_type, model: a.model, final_model: a.final_model, total_tokens: num(a.total_tokens), total_tool_uses: num(a.total_tool_uses), duration_ms: num(a.duration_ms) }) }));
    }
  }
  for (const [t, r] of toolRows) {
    if (placed.has(t)) continue;
    const e = r.events[0];
    items.push({ type: 'tool_call', time: iso(e.ts_ms), ts_ms: e.ts_ms, seq: e.seq, id: e.id, agent: whoOf(e), note: 'the model call that asked for this tool is not in the capture', ...t });
  }

  // The later call whose request left a discarded response out.
  const callOfKey = new Map();
  for (const c of calls) for (const k of s.rows.find(r => r.key === c.key).aliases) callOfKey.set(k, c.n);
  for (const c of calls) {
    const by = s.rows.find(r => r.key === c.key).discardedBy;
    if (by && callOfKey.has(by)) c.item.discarded_by_call = callOfKey.get(by);
  }

  // Request messages: only what is new since an earlier call of the same agent. A "continue"
  // request sends only that already. Any other request sends the whole conversation: it is
  // compared with the conversations of the agent's recent calls (also of other query sources: a
  // compaction or a prompt suggestion resends the main conversation), and the longest match
  // that its messages start with is left out.
  const byResponseId = new Map(calls.filter(c => c.respId).map(c => [c.respId, c]));
  const byFingerprint = new Map();
  const recent = new Map();   // agent -> its latest calls with a known conversation, newest last
  // A message's identity. Claude Code may resend an assistant message changed: a tool's input
  // rewritten (a command run in another folder, say), thinking blocks merged or left out. So
  // assistant messages are known by their tool call ids and texts. Messages are shared between
  // conversations: each is keyed once.
  const keys = new WeakMap();
  const blockId = b => (b?.type === 'tool_use' || String(b?.type).endsWith('_tool_use') ? [b.type, b.id] : b?.type === 'text' ? [b.type, b.text] : b);
  const ident = m => JSON.stringify(m.role === 'assistant' && Array.isArray(m.content)
    ? [m.role, m.content.filter(b => b?.type !== 'thinking' && b?.type !== 'redacted_thinking').map(blockId)] : m);
  const key = m => { if (!m || typeof m !== 'object') return JSON.stringify(m); if (!keys.has(m)) keys.set(m, ident(m)); return keys.get(m); };
  // Which of `msgs` the conversation up to `prev` and its response hold already. Claude Code may
  // also add messages in between (a system note, say), so the new ones are not always at the end.
  const known = (msgs, prev) => {
    const left = new Map();
    for (const m of [...prev.conv, ...(prev.respMsg ? [prev.respMsg] : [])]) left.set(key(m), (left.get(key(m)) ?? 0) + 1);
    return msgs.map(m => { const n = left.get(key(m)); if (!n) return false; left.set(key(m), n - 1); return true; });
  };
  for (const c of calls) {
    const rq = c.item.request;
    if (c.fingerprint) {
      const same = byFingerprint.get(c.fingerprint);
      if (same) rq.same_request_as_call = same.n; else byFingerprint.set(c.fingerprint, c);
    }
    if (!c.msgs) continue;
    const mine = recent.get(c.who) ?? [];
    if (c.thread === 'continue') {
      // It sends only what follows an earlier response; with that call's conversation, the whole.
      const base = byResponseId.get(c.previousMessageId);
      c.conv = base?.conv ? [...base.conv, base.respMsg, ...c.msgs] : null;
      rq.continues = drop({ previous_message_id: c.previousMessageId, call: base?.n,
        note: 'a "continue" request sends only the messages that follow an earlier response (that of the call named here); the conversation before it is in the earlier calls' });
      if (fullMessages && c.conv) { rq.messages_total = c.conv.length; rq.messages = c.conv; rq.messages_rebuilt = 'the whole conversation, rebuilt from the earlier calls'; }
      else rq.messages = c.msgs;
    } else {
      c.conv = c.msgs;
      rq.messages_total = c.msgs.length;
      let best = null, seen = null, most = 0;
      if (!fullMessages) for (const prev of mine) {
        const k = known(c.msgs, prev), m = k.filter(Boolean).length;
        if (m >= most && m > 0) { best = prev; seen = k; most = m; }
      }
      if (best) {
        const tail = seen.indexOf(false) < 0 || seen.slice(seen.indexOf(false)).every(x => !x);
        rq.messages_left_out = { count: most, from_call: best.n,
          note: `${most} message(s) of this request are already in the conversation up to call ${best.n} (its request, or the responses before it) and are left out here`
            + (tail ? '; the messages shown follow them' : '; each message shown gives its position in the request') };
        rq.messages = c.msgs.flatMap((m, i) => (seen[i] ? [] : [tail ? m : { position: i, ...m }]));
      } else rq.messages = c.msgs;
    }
    if (c.conv) { mine.push(c); if (mine.length > RECENT_CALLS) mine.shift(); recent.set(c.who, mine); }
  }

  items.sort((a, b) => a.ts_ms - b.ts_ms || (a.seq ?? 0) - (b.seq ?? 0) || a.id - b.id);
  for (const it of items) { delete it.ts_ms; delete it.seq; delete it.id; }

  if (isCodex) notes.push('Codex logs no request or response bodies: a model call shows its model, tokens, the text the agent answered and the tool calls it made (with their arguments and output). Codex logs no cost.');
  else notes.push('Thinking text is redacted by Claude Code: thinking blocks are kept only as markers.');
  notes.push('Tool results reach the model in the next request of the same agent (tool_result blocks); tool_calls under each call tell how each requested tool ran.');
  if (calls.some(c => !c.item.request.body_available) && !isCodex) notes.push('Some calls have no request body: raw bodies were not captured for them (OTEL_LOG_RAW_API_BODIES), so only what the events record is shown.');

  const out = {
    format: FORMAT,
    session: drop({
      id: sid, agent: agent.name, service_name: s.meta?.service, agent_version: s.meta?.version, title: s.title || undefined,
      started: iso(s.first), last_event: iso(s.last), exited: s.exited != null ? iso(s.exited) : undefined,
      models: [...new Set(calls.map(c => c.item.model.responded || c.item.model.requested).filter(Boolean))],
      totals: drop({ model_calls: calls.length, user_prompts: items.filter(i => i.type === 'user_prompt').length,
        cost_usd: s.noCost ? undefined : Math.round(s.cost * 1e6) / 1e6, cost_note: s.noCost ? 'no cost was logged' : undefined,
        input_tokens: s.tin, output_tokens: s.tout, cache_read_tokens: s.tcr, cache_write_tokens: s.tcw,
        refused: s.refused || undefined, fallback: s.fellBack || undefined, discarded: s.discarded || undefined }),
    }),
    agents,
    notes,
    shared: drop({ system_prompts: Object.keys(shared.system_prompts).length ? shared.system_prompts : undefined, tool_sets: Object.keys(shared.tool_sets).length ? shared.tool_sets : undefined }),
    items,
  };
  return truncateStrings(out, maxChars);

  // ---------------------------------------------------------------- one model call
  function modelCall(r, n) {
    const ev = (name, kind = 'log') => r.events.find(e => e.name === name && e.kind === kind);
    const req = ev('api_request_body'), done = ev('api_request'), respEv = ev('api_response_body'), asr = ev('assistant_response');
    const span = ev('claude_code.llm_request', 'span');
    const first = req || r.events[0];
    const who = whoOf(r.events.find(e => e.attrs.agent_id) || first);
    const qsrc = r.view.qsrc;
    const qs = req?.summary || {}, rs = respEv?.summary || {};

    const request = { body_available: false };
    let msgs = null, fingerprint = qs.fingerprint ?? null;
    const reqBody = bodyOf(req, rawDir);
    if (reqBody?.body && typeof reqBody.body === 'object') {
      const b = reqBody.body;
      request.body_available = true;
      Object.assign(request, drop({ max_tokens: b.max_tokens, thinking: b.thinking?.type, effort: b.output_config?.effort, thread: b.thread?.type }));
      if (b.system != null) {
        // Claude Code's billing header changes with every request and tells nothing about the task.
        const sys = (typeof b.system === 'string' ? [b.system] : b.system.map(cleanBlock).map(x => (x?.type === 'text' ? x.text : x)))
          .filter(x => !(typeof x === 'string' && x.startsWith('x-anthropic-billing-header:')));
        if (sys.length) request.system = share('system_prompts', 'system-', sys.length === 1 ? sys[0] : sys);
      }
      if (Array.isArray(b.tools) && b.tools.length) request.tools = share('tool_sets', 'tools-', toolNamesOnly ? b.tools.map(t => t.name) : b.tools.map(cleanTool));
      msgs = (b.messages || []).map(cleanMessage);
    } else {
      if (reqBody?.error && !isCodex) request.body_unavailable = reqBody.error;
      if (reqBody?.body != null && typeof reqBody.body !== 'object') request.body_unavailable = 'the request body could not be parsed';
      Object.assign(request, drop({ messages_total: qs.n_messages, last_user_text: qs.last_user_text, last_user_tool_results: qs.last_user_tool_results || undefined }));
    }

    // The response: body, then the end event's tokens and cost, then the logged answer text.
    const responses = [];
    let respMsg = null, respId = null;
    for (const e of r.events) {
      const a = e.attrs;
      if (e.kind !== 'log') continue;
      if (e.name === 'api_error') responses.push(drop({ kind: 'error', time: iso(e.ts_ms), model: a.model, status_code: num(a.status_code) ?? a.status_code, error: a.error, attempt: num(a.attempt), duration_ms: num(a.duration_ms) }));
      else if (e.name === 'api_retries_exhausted') responses.push(drop({ kind: 'retries_exhausted', time: iso(e.ts_ms), model: a.model, error: a.error, attempts: num(a.attempt ?? a.attempts) }));
      else if (e.name === 'api_refusal') responses.push(drop({ kind: truthy(a.server_fallback_hop) ? 'refusal_retried_on_another_model' : 'refusal', time: iso(e.ts_ms), model: a.model, category: a.category }));
    }
    if (respEv || done || span || (asr && !hasBody(req))) {
      const resp = { kind: 'response', time: iso((done || respEv || asr || span).ts_ms) };
      const body = bodyOf(respEv, rawDir);
      let msg = body?.body;
      if (typeof msg === 'string') msg = fromSse(msg);
      if (msg && typeof msg === 'object') {
        respId = msg.id ?? null;
        resp.model = msg.model;
        resp.stop_reason = msg.stop_reason;
        if (msg.stop_details) resp.stop_details = msg.stop_details;
        resp.content = cleanContent(msg.content ?? []);
        respMsg = { role: 'assistant', content: resp.content };
      } else {
        if (body?.error) resp.body_unavailable = body.error;
        const text = rs.text || (asr?.attrs?.response && asr.attrs.response !== '<REDACTED>' ? asr.attrs.response : null);
        Object.assign(resp, drop({ model: rs.model || done?.attrs?.model || span?.attrs?.model, stop_reason: rs.stop_reason || span?.attrs?.stop_reason, text: text ?? undefined }));
      }
      const a = done?.attrs || span?.attrs || {};
      const u = msg?.usage || rs.usage || {};
      resp.usage = drop({
        input_tokens: num(a.input_tokens) ?? num(u.input_tokens), output_tokens: num(a.output_tokens) ?? num(u.output_tokens),
        cache_read_tokens: num(a.cache_read_tokens) ?? num(u.cache_read_input_tokens), cache_write_tokens: num(a.cache_creation_tokens) ?? num(u.cache_creation_input_tokens),
      });
      Object.assign(resp, drop({ cost_usd: num(done?.attrs?.cost_usd) ?? undefined, duration_ms: num(a.duration_ms) ?? undefined, time_to_first_token_ms: num(a.ttft_ms) ?? undefined }));
      if (span && !done && String(span.attrs.success) === 'false') Object.assign(resp, { kind: 'error', status_code: num(span.attrs.status_code), error: span.attrs.error });
      responses.push(drop(resp));
    }
    responses.sort((x, y) => Date.parse(x.time) - Date.parse(y.time));

    // How the call ended, in the list's terms (rowView, buildSession).
    const v = r.view, rf = v.refusal;
    let outcome, reason;
    if (rf?.kind === 'refused') { outcome = 'refused'; reason = [rf.category && `category ${rf.category}`, rf.explanation, rf.recommended && `the API suggests retrying on ${rf.recommended}`].filter(Boolean).join('; ') || undefined; }
    else if (r.discardedBy) { outcome = 'discarded'; reason = 'Claude Code discarded this response: the next request of the same agent went on without it (likely a stream cut off mid-response; Claude Code then shows an API error or retries).'; }
    else if (responses.some(x => x.kind === 'response')) outcome = rf?.kind === 'fallback' ? 'answered_by_fallback_model' : 'completed';
    else if (v.badge === 'api error' || responses.length) { outcome = 'error'; reason = v.l1.trim() || undefined; }
    else {
      outcome = 'no_response';
      reason = r.dropped ? 'prompt suggestion dropped: the user sent the next prompt before it ended'
        : r.interrupted ? 'interrupted: its thread sent a new request before a response arrived'
        : r.superseded ? 'no end was logged, and the same agent has since finished a later call from another point of the conversation, so this one was abandoned'
        : r.exited ? 'the session exited before a response was logged'
        : 'no response was logged: the call was still waiting when the capture ended, or its end was not captured';
    }
    const uniqTools = [...new Set(r.events.map(e => e.attrs.request_id).filter(Boolean).flatMap(rq => toolsByRequest.get(rq) || []))];
    for (const t of uniqTools) placed.add(t);
    // A tool's input is in the response already; repeat it only when the response is missing.
    const asked = new Set(responses.flatMap(x => (x.content || []).filter(b => b?.id).map(b => b.id)));
    for (const t of uniqTools) if (asked.has(t.tool_use_id)) delete t.input;

    const model = drop({
      requested: req?.attrs?.model || qs.model || r.events.map(e => e.attrs.model).find(Boolean),
      responded: responses.filter(x => x.kind === 'response').map(x => x.model).find(Boolean) || (v.model ? String(v.model).replace(/^↪ /, '') : undefined),
    });
    if (rf?.hops?.length) model.fallbacks = rf.hops.map(h => drop({ refused_by: h.from, answered_by: h.to }));
    const item = drop({
      type: 'model_call', call: n, time: iso(first.ts_ms), ts_ms: first.ts_ms, seq: first.seq, id: first.id,
      agent: who, query_source: qsrc, model, request, outcome, no_response_reason: outcome === 'no_response' ? reason : undefined,
      outcome_detail: outcome !== 'no_response' ? reason : undefined, responses: [], tool_calls: uniqTools,
    });
    item.responses = responses;   // kept when empty: the reason says why
    return { n, key: r.key, item, who, qsrc, msgs, respMsg, respId, fingerprint, thread: qs.thread, previousMessageId: qs.previous_message_id };
  }
}

function toolCall(r, isCodex) {
  const ev = name => r.events.find(e => e.name === name && e.kind === 'log');
  const d = ev('tool_decision'), res = ev('tool_result');
  const sp = r.events.find(e => e.kind === 'span' && e.name === 'claude_code.tool') || r.events.find(e => e.kind === 'span');
  const a = { ...(sp?.attrs || {}), ...(d?.attrs || {}), ...(res?.attrs || {}) };
  const raw = (res || d)?.raw?.attrs;
  const input = parseJson(a.tool_input ?? raw?.arguments ?? a.tool_parameters);
  const v = r.view;
  let status;
  if (d?.attrs?.decision === 'reject') status = 'rejected';
  else if (res || v.l2.includes('success') || v.l2.includes('failed')) status = v.failed ? 'failed' : 'succeeded';
  else status = 'no_result';
  const out = drop({
    tool_use_id: a.tool_use_id, name: v.tool || a.tool_name, time: iso(r.ts), input,
    decision: d ? (d.raw?.attrs?.decision ?? d.attrs.decision) : undefined, decision_source: d ? (d.attrs.source ?? d.attrs.decision_source) : undefined,
    status, error: status === 'failed' ? (a.error ?? undefined) : undefined,
    no_result_reason: status === 'no_result' ? v.l2.replace(/^.*?∅ /, '') : undefined,
    duration_ms: num(a.duration_ms) ?? undefined, result_size_bytes: num(a.tool_result_size_bytes) ?? undefined,
  });
  // Codex logs no request bodies, so its tool output is told here (Claude Code's is in the next request).
  if (isCodex && raw?.output != null) out.output = String(raw.output);
  return out;
}

function findSession(app, events, id) {
  if (!id) throw new Error('give a session id');
  const known = new Set(app.S.sessions.keys());
  const all = new Set(events.map(e => e.session_id));
  let hit = known.has(id) ? id : all.has(id) ? app.rootThread(id) : null;
  if (!hit) {
    const matches = [...new Set([...all].filter(x => x.startsWith(id)).map(x => app.rootThread(x)))];
    if (matches.length > 1) throw new Error(`"${id}" matches more than one session: ${matches.slice(0, 10).join(', ')}`);
    hit = matches[0];
  }
  if (!hit || !app.S.sessions.has(hit)) throw new Error(`no session "${id}" in the stored events`);
  return hit;
}

// ------------------------------------------------------------------ command line
export function parseArgs(argv) {
  const o = { dataDir: 'data' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--data-dir') o.dataDir = val();
    else if (a === '--raw-bodies-dir') o.rawDir = val();
    else if (a === '--out' || a === '-o') o.out = val();
    else if (a === '--full-messages') o.fullMessages = true;
    else if (a === '--tool-names-only') o.toolNamesOnly = true;
    else if (a === '--compact') o.compact = true;
    else if (a === '--inspector') o.inspector = val();
    else if (a === '--max-chars') { o.maxChars = Number(val()); if (!(o.maxChars > 0)) throw new Error('--max-chars needs a positive number'); }
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (o.sessionId) throw new Error('give one session id');
    else o.sessionId = a;
  }
  return o;
}
const USAGE = 'usage: node scripts/export-session.mjs <session id> [--data-dir data] [--raw-bodies-dir dir] [--out file] [--full-messages] [--tool-names-only] [--max-chars n] [--compact] [--inspector path]';

export function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let o;
  try { o = parseArgs(argv); } catch (err) { stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (o.help || !o.sessionId) { (o.help ? stdout : stderr).write(USAGE + '\n'); return o.help ? 0 : 2; }
  try {
    const json = JSON.stringify(exportSession(o), null, o.compact ? 0 : 2) + '\n';
    if (o.out) fs.writeFileSync(o.out, json); else stdout.write(json);
    return 0;
  } catch (err) { stderr.write(`error: ${err.message}\n`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
