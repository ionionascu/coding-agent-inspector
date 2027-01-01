#!/usr/bin/env node
// Exports one captured session as a JSON timeline of its model calls, for another model to review
// how the agent behaved. Every model call lists its request, then its responses (or the errors and
// refusals that ended it) or, when nothing came back, the reason why. Items are ordered by time,
// oldest first, and each names the agent that made it and the model it asked for and got.
//
// Usage: node scripts/export-session.mjs <session id or unique prefix> [options]
//   --data-dir <dir>         the inspector's data folder (default: .coding-agent-inspector in your home
//                            folder)
//   --raw-bodies-dir <dir>   the raw API bodies folder (default: <data-dir>/raw-bodies)
//   --out <file>             write the JSON there (default: standard output)
//   --full-messages          send every request's whole message list, not only what is new in it
//   --tool-names-only        list the tools offered to the model by name, without their schemas
//   --max-chars <n>          cut every string longer than n characters (default: no limit)
//   --compact                no indentation
//   --inspector <path>       the inspector binary that checks provenance (default: $INSPECTOR_BIN,
//                            the newer of target/release and target/debug, else on the PATH)
//
// It reads the stored events (events/*.jsonl) and raw bodies, saved to files or inside the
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
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FORMAT = 'coding-agent-inspector/session-export@1';
// The inspector's own data folder (src/data_dir.rs), when none is named.
const defaultDataDir = () => path.join(os.homedir(), '.coding-agent-inspector');
const RECENT_CALLS = 30;   // how many earlier calls of an agent a full request is compared with
const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url));

// ------------------------------------------------------------------ the page's logic
// Runs assets/codex.js, assets/proxy.js, assets/graph.js, assets/flow.js and the inline script of assets/index.html in a context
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
  for (const f of ['codex.js', 'proxy.js', 'graph.js', 'flow.js']) vm.runInContext(read(f), ctx, { filename: path.join(assetsDir, f) });
  vm.runInContext(code, ctx, { filename: path.join(assetsDir, 'index.html') });
  return vm.runInContext('({ S, addEvents, buildSession, rootThread, agentOf, toolCallers, PROV_REASON, streamGapText, Graph, Codex })', ctx);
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
// `from`: the raw-bodies folder, or { raw, proxy, converted }: the proxy's bodies are in a folder of
// their own, and `converted` holds those in another API's format as the inspector reads them.
const isRelayed = e => e?.attrs?.['inspector.source'] === 'proxy';
function bodyOf(e, from, maxBytes) {
  // One joined from both records (assets/proxy.js): the proxy's body, else the one telemetry has.
  if (e?.logged || e?.relayed) {
    const b = [e.relayed, e.logged].filter(hasBody).map(x => bodyOf(x.raw ?? x, from, maxBytes));
    return b.find(x => x.body != null) ?? b[0] ?? null;
  }
  if (!hasBody(e)) return null;
  if (from?.converted?.has(e.id)) return { body: from.converted.get(e.id) };
  const dir = typeof from === 'string' ? from : isRelayed(e) ? from.proxy : from.raw;
  return e.payload != null ? { body: e.payload } : readBody(dir, e.payload_ref, maxBytes);
}

// A body file named by an event, read only from inside the raw-bodies folder (symlinks resolved),
// and only when it is no larger than maxBytes: a larger one is not read at all ({ tooLarge }).
export function readBody(rawDir, ref, maxBytes = Infinity) {
  if (!ref) return { error: 'no body was logged for this event' };
  let root, file;
  try { root = fs.realpathSync(rawDir); } catch { return { error: `raw-bodies folder not found: ${rawDir}` }; }
  try { file = fs.realpathSync(path.resolve(root, ref)); } catch { return { error: `body file not found: ${ref}` }; }
  if (path.relative(root, file).startsWith('..') || path.isAbsolute(path.relative(root, file))) return { error: `body file is outside the raw-bodies folder: ${ref}` };
  // A body that can't be read (a folder of its name, say) or is not UTF-8 is unavailable, as the
  // inspector reads it (load_body in src/main.rs, which reads it strictly, a byte-order mark
  // kept): never read with its bad bytes replaced.
  let bytes;
  try {
    if (fs.statSync(file).size > maxBytes) return { tooLarge: true, error: `body file is over ${maxBytes} bytes: ${ref}` };
    bytes = fs.readFileSync(file);
  } catch { return { error: `body file can't be read: ${ref}` }; }
  let text;
  try { text = UTF8.decode(bytes); } catch { return { error: `body file is not valid UTF-8: ${ref}` }; }
  try { return { body: JSON.parse(text) }; } catch { return { body: text }; }
}

// A response that was saved as its raw event stream, rebuilt as one message (model::reconstruct_sse).
// A tool call's input is whole only once its block stopped (content_block_stop): one cut off before
// any of it arrived, mid-JSON, or even after valid JSON but before the stop is unknown, and left out,
// never the empty input its block started with. A stopped block keeps that one when nothing followed.
export const fromSse = text => rebuildSse(text)?.msg ?? null;

// The index a stream event names, as model::rebuild_sse reads it (serde_json's as_u64): a whole
// number from 0 written without a sign, fraction or exponent, at most 2^64 - 1, else 0. It is read
// from its JSON text (JSON.parse's source text), and kept as that decimal text: a JavaScript number
// holds an index past 2^53 - 1 only rounded, and two such indices could fall on one number. An
// engine that gives a reviver no source text (checked on Node 26) reads a safe whole number as
// itself, and any other index as 0, never as a rounded number.
const U64_MAX = (1n << 64n) - 1n;
function readStreamEvent(text) {
  const index = new Map();   // object -> the text of its "index" value
  let v;
  try {
    v = JSON.parse(text, function (k, x, ctx) {
      if (k === 'index') index.set(this, ctx?.source ?? (Number.isSafeInteger(x) && x >= 0 ? String(x) : null));
      return x;
    });
  } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const src = index.get(v);
  const ok = typeof src === 'string' && /^(0|[1-9][0-9]*)$/.test(src) && src.length <= 20 && BigInt(src) <= U64_MAX;
  return { v, index: ok ? src : '0' };
}
// A JSON object: not null, a list or a primitive (serde_json's Value::Object).
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// Distinct decimal texts of whole numbers (a map's keys), in their order as numbers.
const byIndex = (a, b) => a.length - b.length || (a < b ? -1 : 1);
// An index as JSON, as model::index_json writes it: a number up to 2^53 - 1, else its decimal text.
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const indexJson = n => (n <= SAFE ? Number(n) : n.toString());
const MAX_GAP_RANGES = 10;
// What the indices of the blocks a stream started say of it, as model::stream_integrity says it:
// null when they run from 0 without a gap, else the inspector's
// diagnostic. Read once all are known, in order, one step per block: a gap is told by its bounds.
function streamIntegrity(keys) {
  let next = 0n, observed = 0n, highest = 0n, more = 0;
  const ranges = [];
  for (const k of keys) {
    const i = BigInt(k);
    if (i > next) {
      if (ranges.length < MAX_GAP_RANGES) ranges.push({ from: indexJson(next), to: indexJson(i - 1n) });
      else more++;
    }
    observed++; highest = i; next = i + 1n;
  }
  if (!ranges.length) return null;
  return drop({ status: 'incomplete', reason: 'block_index_gap', observed_blocks: indexJson(observed), highest_index: indexJson(highest),
    missing_indices: indexJson(highest + 1n - observed), missing_ranges: ranges, more_missing_ranges: more || undefined });
}
// The message a stream holds and what its block indices say (`integrity`, null without a gap), or
// null when it holds no message. Blocks are kept by the index their events name, only those the
// stream started: a far index leaves no empty blocks for its
// gap, as model::rebuild_sse reads it.
export function rebuildSse(text) {
  let msg = null;
  const blocks = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const ev = readStreamEvent(line.slice(5).trim());
    if (!ev) continue;
    const { v, index: i } = ev;
    const b = blocks.get(i);
    if (v.type === 'message_start') msg = v.message ?? null;
    // A block started again at its index replaces the one before, its input and its end too.
    else if (v.type === 'content_block_start') blocks.set(i, { value: v.content_block ?? null, partial: '', stopped: false });
    else if (v.type === 'content_block_stop') { if (b) b.stopped = true; }
    // Only a block, message or delta that is an object is added to: one of another shape is
    // kept as it came, or no message at all, as model::rebuild_sse reads it.
    else if (v.type === 'content_block_delta' && isObj(b?.value) && isObj(v.delta)) {
      const d = v.delta, o = b.value;
      const text = x => (typeof x === 'string' ? x : '');
      if (d.type === 'text_delta') o.text = text(o.text) + text(d.text);
      else if (d.type === 'thinking_delta') o.thinking = text(o.thinking) + text(d.thinking);
      else if (d.type === 'input_json_delta') b.partial += text(d.partial_json);
    } else if (v.type === 'message_delta' && isObj(msg) && isObj(v.delta)) { Object.assign(msg, v.delta); if (v.usage !== undefined) msg.usage = v.usage; }
  }
  if (!isObj(msg)) return null;
  const keys = [...blocks.keys()].sort(byIndex);
  msg.content = keys.map(k => {
    const b = blocks.get(k), o = b.value;
    if (!isObj(o)) return o;
    if (!b.stopped) delete o.input;
    else if (b.partial) { try { o.input = JSON.parse(b.partial); } catch { delete o.input; } }
    return o;
  });
  return { msg, integrity: streamIntegrity(keys) };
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
export function runInspector(bin, mode = '--provenance-stdin') {
  return input => {
    const r = spawnSync(bin, [mode], { input: JSON.stringify(input), maxBuffer: 1 << 30, encoding: 'utf8' });
    // EPIPE: it ended before it read all of its input. How it ended says why.
    const cut = r.error?.code === 'EPIPE';
    if (r.error && !cut) return new Error(r.error.code === 'ENOENT' ? `inspector binary not found: ${bin}` : `${bin}: ${r.error.message}`);
    if (r.status !== 0) return new Error(`${bin} ${mode} failed: ${String(r.stderr || '').trim().split('\n').pop() || 'exit code ' + r.status}`);
    let answer;
    try { answer = JSON.parse(r.stdout); } catch { return new Error(`${bin} ${mode} answered no JSON`); }
    return cut ? new Error(`${bin}: ${r.error.message}`) : answer;
  };
}
// The body events of a session with their bodies inline, as the inspector reads them, and the
// response bodies to check. A body that can't be read is sent without one: the inspector says
// so (not checked), never "no match". A body file over the inspector's limit for a body
// (PROVENANCE_BODY_BYTES) is not read: its event is sent without it and named in `too_large`, so
// the inspector says too large, as it does of one sent inline over the limit. With them, the events that tell what a tool call ran with
// (its tool_result and claude_code.tool span), for a call whose input was rewritten before it ran:
// only the attributes the inspector reads of them, and their span ids. And the events that
// tell a call was rejected, so never ran: its tool_decision, and
// the permission child of its tool span (claude_code.tool.blocked_on_user), found by span ids.
const RUN_ATTRS = ['tool_use_id', 'gen_ai.tool.call.id', 'tool_input', 'tool_parameters', 'full_command'];
const spanIds = e => (e.span ? { span: { span_id: e.span.span_id ?? null, parent_span_id: e.span.parent_span_id ?? null } } : {});
// Limits::body_bytes in src/provenance.rs.
export const PROVENANCE_BODY_BYTES = 64 << 20;
export function provenanceInput(events, rawDir, maxBytes = PROVENANCE_BODY_BYTES) {
  const out = [], check = [], tooLarge = [];
  for (const e of events) {
    const isRun = (e.kind === 'log' && e.name === 'tool_result') || (e.kind === 'span' && e.name === 'claude_code.tool');
    const head = { id: e.id, kind: e.kind, name: e.name, ts_ms: e.ts_ms, session_id: e.session_id, received_ms: e.received_ms ?? 0 };
    // Every one, also without an input: a tool span's ids link its call to the permission child
    // that rejects it.
    if (isRun) {
      const attrs = Object.fromEntries(RUN_ATTRS.filter(k => e.attrs?.[k] != null).map(k => [k, e.attrs[k]]));
      out.push({ ...head, attrs, ...spanIds(e) });
      continue;
    }
    if ((e.kind === 'log' && e.name === 'tool_decision') || (e.kind === 'span' && e.name === 'claude_code.tool.blocked_on_user')) {
      const attrs = Object.fromEntries(['tool_use_id', 'decision'].filter(k => typeof e.attrs?.[k] === 'string').map(k => [k, e.attrs[k]]));
      out.push({ ...head, attrs, ...spanIds(e) });
      continue;
    }
    if (e.kind !== 'log' || (e.name !== 'api_request_body' && e.name !== 'api_response_body')) continue;
    const b = bodyOf(e, rawDir, maxBytes);
    if (b?.tooLarge) tooLarge.push(e.id);
    out.push({ id: e.id, kind: 'log', name: e.name, ts_ms: e.ts_ms, session_id: e.session_id, received_ms: e.received_ms ?? 0,
      attrs: { request_body_id: e.attrs?.request_body_id ?? null, ...(isRelayed(e) ? { 'inspector.source': 'proxy', 'inspector.api': e.attrs['inspector.api'] } : {}) }, summary: e.summary ?? null, ...(b?.body != null ? { payload: b.body } : {}) });
    if (e.name === 'api_response_body') check.push(e.id);
  }
  return { events: out, check, too_large: tooLarge };
}
// A tool call's provenance in the export: as the page shows it, with the reason in words.
// Every tool call says something of its provenance: a tool provenance does not check (a read, a
// search: see sinks in rules/provenance.toml) is `not_applicable`.
const NOT_APPLICABLE = { status: 'not_applicable', reason_text: 'provenance checks only the tools rules/provenance.toml lists as sinks (terminal commands, file writes, fetches, MCP calls, …)' };
// How complete the check was, apart from its verdict: `complete`
// (a match, or none after a whole check), `partial` (a match, but part left unread: `gaps` says
// what, and others may be missing) or `incomplete` (not checked). A copy names the origin of each
// source: `direct` in the request that asked for the call, `inherited` in the history that
// request builds on; `origins` lists those its sources have. `match_counts` and each match's
// `source_counts` count them by origin before the inspector's caps of 50 and 10.
function provenanceOut(p, app) {
  if (!p) return { ...NOT_APPLICABLE };
  // Still unknown once the inspector answered: it said nothing of this call.
  if (p.status === 'pending') p = { status: 'not_checked', reason: 'error' };
  // Rewritten before it ran: the answer is about what ran, and `proposed` about what its model asked for.
  const proposed = p.proposed ? provenanceOut(p.proposed, app) : undefined;
  // Every reason, when the inspector gives more than one (`gaps`, the first being `reason`).
  if (p.status === 'not_checked') return drop({ status: 'not_checked', reason: p.reason, completeness: 'incomplete', reason_text: p.reason_text ?? app.PROV_REASON[p.reason],
    gaps: p.gaps, gaps_text: p.gaps?.map(g => app.PROV_REASON[g] ?? g), proposed });
  if (p.status === 'no_match') return drop({ status: 'no_match', completeness: 'complete', proposed });
  const origins = ['direct', 'inherited'].filter(o => p.matches.some(m => m.sources.some(x => x.origin === o)));
  // The counts the inspector made before its caps, passed on as they are (an older answer has
  // none, and none are made up here from what it listed).
  return drop({ status: 'copied', completeness: p.completeness, gaps: p.gaps, gaps_text: p.gaps?.map(g => app.PROV_REASON[g] ?? g), origins,
    match_counts: p.match_counts,
    matches: p.matches.map(m => drop({ fragment: m.fragment, kind: m.kind, sources: m.sources, source_counts: m.source_counts, more_sources: m.more_sources,
      also_in: m.also_in?.length ? m.also_in : undefined })), more: p.more, proposed });
}

// Whether the input a tool call ran with, as logged (`runs`, the events that tell it, results
// first), differs from the one its model asked for (`asked`, in the response), as the inspector
// reads it (ran_input in src/provenance.rs): only what the proposal holds as text is compared, a
// value Claude Code cut ("…[N chars]") by its start and the whole length it gives; defaults it
// filled in, renamed fields, nested values ("<nested>") and values it did not record are no
// rewrite. The whole command is compared with the proposal's command (`commandKey`), also one
// that is malformed or missing, for a tool whose rule reads a command.
const CUT_MARK = /…\[(\d+) chars\]$/;
// How Claude Code logs a value it leaves out on purpose (NOT_RECORDED in src/provenance.rs), for
// the tools and fields the inspector's rules name (logged.not_recorded).
const NOT_RECORDED = /^<\d+ chars; not recorded>$/;
const asObject = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const strings = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : []);
// What the inspector reads of a tool's logged input (`Reads` in src/provenance.rs), from the
// rules it sends (sinks.reads, in the order it looks for a tool's rule, and sinks.not_recorded):
// the keys of its command, the values the check reads, whether it reads them all (an MCP call's
// arguments), and the values Claude Code does not record. A tool of no rule reads none.
export function readsOf(sinks, name) {
  const rule = (Array.isArray(sinks?.reads) ? sinks.reads : []).find(r => strings(r?.tools).includes(name) || strings(r?.prefixes).some(p => String(name).startsWith(p)));
  return { commands: strings(rule?.commands), fills: strings(rule?.fills), all: rule?.all === true, notRecorded: strings(asObject(sinks?.not_recorded)[name]) };
}
// Where a proposal holds its command, as the inspector reads it (command_key): the first of the
// rule's command keys it has, or the rule's first when it has none (a malformed proposal hides
// nothing of what ran). None for a list of words, which ran as they are, or for a tool whose rule
// reads no command.
function commandKey(asked, commands) {
  const k = commands.find(x => Object.hasOwn(asked, x));
  if (k === undefined) return commands[0] ?? null;
  const v = asked[k];
  const words = Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string') && v[0].trim() !== '';
  return words ? null : k;
}
const wholeCommand = full => (typeof full === 'string' && full ? full : null);
// A value logged whole (logged_whole): not cut, not Claude Code's "<nested>" placeholder, and not
// text it did not record.
const loggedWhole = (v, k, reads) => typeof v === 'string' && !CUT_MARK.test(v) && v !== '<nested>' && !(reads.notRecorded.includes(k) && NOT_RECORDED.test(v));
// Whether a value can hold a fragment (holds_text): text that is not empty, a list or an object.
const holdsText = v => (typeof v === 'string' ? v !== '' : !!v && typeof v === 'object');
// Whether all the text of a value logged under the key `k` was logged whole (known_part): no value
// in it cut or a placeholder.
const wholeIn = (v, k, reads) => (typeof v === 'string' ? loggedWhole(v, k, reads)
  : !v || typeof v !== 'object' || Object.values(v).every(x => wholeIn(x, k, reads)));
// The whole command an event logged (logged_command): its full_command, else its tool_input's
// command under `key` when logged whole. The results are asked first, so a result's command wins
// over a span's, and a span fills one a result cut or left out.
const fullCommandOf = e => wholeCommand(parseJson(e.attrs?.tool_parameters)?.full_command) ?? wholeCommand(e.attrs?.full_command);
function loggedCommand(e, key, reads) {
  const full = fullCommandOf(e);
  if (full) return full;
  const v = asObject(parseJson(e.attrs?.tool_input))[key];
  return typeof v === 'string' && v && loggedWhole(v, key, reads) ? v : null;
}
// Whether `whole`, a value a later event logged, is the whole of `cut`, one an earlier event logged
// cut (completes_cut): logged whole, with the cut value's start and the whole length its mark
// gives (UTF-16 units, as JavaScript's length counts). A tool span can hold whole a Write's
// content that its result cut.
function completesCut(cut, whole, k, reads) {
  const m = typeof cut === 'string' ? cut.match(CUT_MARK) : null;
  return !!m && loggedWhole(whole, k, reads) && whole.startsWith(cut.slice(0, m.index)) && whole.length === Number(m[1]);
}
// Whether a later event's value takes the place of one logged before it: the whole of a cut one
// (completesCut), or a value logged whole where "<nested>" stood.
const fills = (was, v, k, reads) => completesCut(was, v, k, reads) || (was === '<nested>' && loggedWhole(v, k, reads));
// What the events that tell a run logged (`runs`, results first), as one input: each value from
// the first event that logged it (`shown`), and the same without the values Claude Code did not
// record, which a later event may fill (`read`, what is compared). A later event's whole value
// that fits a value cut before it takes its place in both (completesCut).
function loggedInput(runs, reads) {
  const inputs = runs.map(e => parseJson(e.attrs?.tool_input)).filter(x => x && typeof x === 'object' && !Array.isArray(x));
  if (!inputs.length) return null;
  const shown = {}, read = {};
  for (const i of inputs) {
    for (const [k, v] of Object.entries(i)) {
      if (!Object.hasOwn(shown, k) || fills(shown[k], v, k, reads)) shown[k] = v;
      if (typeof v === 'string' && reads.notRecorded.includes(k) && NOT_RECORDED.test(v)) continue;
      if (Object.hasOwn(read, k) && !fills(read[k], v, k, reads)) continue;
      read[k] = v;
    }
  }
  return { shown: { ...shown, ...read }, read };
}
// What a call ran with, if a hook or a permission decision rewrote it (ran_input): the input it
// ran with as Claude Code logged it (else what its model asked for), its command the whole one
// logged, never the cut preview of tool_input; null when it ran as asked for. `fills`: the values
// the check reads that the logged input tells when the proposal lacks them, or holds them as no
// text: a Write asked for without its content still ran with
// one; for a rule that reads every value, any. The command, where the proposal lacks it as
// text, is filled the same way.
export function ranWith(runs, asked, reads) {
  const a = asObject(asked);
  const key = commandKey(a, reads.commands);
  const logged = loggedInput(runs, reads);
  const full = key == null ? null : runs.map(e => loggedCommand(e, key, reads)).find(Boolean) ?? null;
  const out = { ...a }, cut = new Set();
  for (const [k, v] of Object.entries(logged?.read ?? {})) {
    const was = a[k];
    const read = reads.all || reads.fills.includes(k) || k === key;
    // An object or a list logged whole where the proposal held no text fills it, as text logged
    // whole does; one with a value cut or a placeholder in it establishes no rewrite.
    if (read && v && typeof v === 'object' && !holdsText(was)) {
      if (wholeIn(v, k, reads)) out[k] = v;
      continue;
    }
    if (typeof was !== 'string') {
      if (read && loggedWhole(v, k, reads)) out[k] = v;
      continue;
    }
    if (typeof v !== 'string') continue;
    const m = v.match(CUT_MARK);
    // A placeholder ("<nested>") is no rewrite: what it stands for is unknown.
    if (!m && !loggedWhole(v, k, reads)) continue;
    // Its whole length counts UTF-16 units, as JavaScript's length does.
    if (!m) { if (v !== was) out[k] = v; }
    else if (!was.startsWith(v.slice(0, m.index)) || Number(m[1]) !== was.length) { out[k] = v; cut.add(k); }
  }
  if (full != null) { out[key] = full; cut.delete(key); }
  const changed = cut.size > 0 || Object.keys(out).some(k => !Object.hasOwn(a, k) || out[k] !== a[k]);
  if (!changed) return null;
  const ran = logged ? { ...logged.shown } : { ...a };
  if (full != null) ran[key] = full;
  return ran;
}
// The events that tell what a tool call ran with: its tool_result log and its tool span, never its
// tool_decision, which names what was proposed (run_call in src/provenance.rs).
const tellsRun = e => (e.kind === 'log' && e.name === 'tool_result') || (e.kind === 'span' && e.name === 'claude_code.tool');
// The call such an event tells the run of, by either id, as run_call reads it: a span may name its
// call by gen_ai.tool.call.id alone, and the page then keeps it outside the call's row.
const runCall = e => [e.attrs?.tool_use_id, e.attrs?.['gen_ai.tool.call.id']].find(x => typeof x === 'string' && x) ?? null;

// ------------------------------------------------------------------ content, made readable
// Content blocks without what only the API needs: cache markers, thinking signatures (the thinking
// itself is redacted by Claude Code) and base64 data of images and documents.
export function cleanBlock(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  const { cache_control, signature, ...rest } = b;
  if (rest.type === 'thinking') return rest.thinking && rest.thinking !== '<REDACTED>' ? { type: 'thinking', thinking: rest.thinking } : { type: 'thinking', redacted: true };
  if (rest.type === 'redacted_thinking') return { type: 'redacted_thinking', redacted: true };
  if (rest.source?.type === 'base64') rest.source = { type: 'base64', media_type: rest.source.media_type, data: `[${typeof rest.source.data === 'string' ? rest.source.data.length : 0} base64 characters left out]` };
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
// `maxBodyBytes`: no body file larger is read, for provenance or for the timeline (the inspector's
// limit, PROVENANCE_BODY_BYTES): a call whose body is larger says so.
export function exportSession({ dataDir = defaultDataDir(), rawDir, sessionId, fullMessages = false, toolNamesOnly = false, maxChars = 0, assetsDir, inspector, provenance, convert, maxBodyBytes = PROVENANCE_BODY_BYTES } = {}) {
  const from = { raw: rawDir ?? path.join(dataDir, 'raw-bodies'), proxy: path.join(dataDir, 'proxy-bodies'), converted: new Map() };
  const eventsDir = path.join(dataDir, 'events');
  if (!fs.existsSync(eventsDir)) throw new Error(`no events folder at ${eventsDir}`);
  const { events, bad } = readEvents(eventsDir);
  const app = loadPage(assetsDir);
  app.addEvents(events);
  const sid = findSession(app, events, sessionId);
  const s = app.S.sessions.get(sid);
  const notes = [];
  let streamGaps = 0;   // responses whose stream's block indices leave a gap
  // Provenance, by the inspector binary: the tools it checks, and each response body's answer.
  // (Codex logs no bodies: the page says so of its calls.)
  let provFailed = null;
  const ans = (provenance ?? runInspector(inspectorBinary(inspector)))(provenanceInput(s.events, from, maxBodyBytes));
  if (ans instanceof Error || !ans?.sinks) provFailed = ans instanceof Error ? ans.message : 'the inspector gave no answer';
  else {
    app.S.provSinks = ans.sinks;
    for (const [id, v] of Object.entries(ans.results || {})) app.S.prov.set(Number(id), v);
  }
  // Bodies the proxy recorded in another API's format, as the inspector reads them.
  const foreign = s.events.filter(e => isRelayed(e) && e.attrs['inspector.api'] !== 'messages' && /^api_re(quest|sponse)_body$/.test(e.name) && hasBody(e))
    .flatMap(e => { const b = bodyOf(e, from, maxBodyBytes); return b?.body == null ? [] : [{ id: e.id, kind: e.kind, name: e.name, ts_ms: e.ts_ms, session_id: e.session_id, received_ms: e.received_ms ?? 0, attrs: e.attrs, payload: b.body }]; });
  if (foreign.length) {
    const got = (convert ?? runInspector(inspectorBinary(inspector), '--convert-stdin'))(foreign);
    if (got instanceof Error) notes.push(`Bodies in OpenAI's formats are shown as they were sent: ${got.message}.`);
    else for (const [id, b] of Object.entries(got)) from.converted.set(Number(id), b);
  }
  app.buildSession(s);
  if (bad) notes.push(`${bad} unreadable stored line(s) were skipped.`);
  if (provFailed) notes.push(`Provenance was not checked: ${provFailed}. Build the inspector (cargo build) or name it with --inspector.`);
  else notes.push('provenance (on tool calls) names the untrusted content (web pages, MCP results, other agents\' messages) that a call\'s URLs, domains, paths or long tokens also appear in, word for word, in what its model had when it asked for it: evidence of copying, not of cause. Matches also found in trusted content (your prompt, the system prompt, other tool results) list it under also_in.');
  if (sid !== sessionId && app.rootThread(sessionId) === sid && sessionId !== sid) {
    const titled = s.events.some(e => app.Codex.titleRequest(e)?.thread === sessionId);
    notes.push(`${sessionId} is ${titled ? 'the thread that asked for the title' : 'a subagent thread'} of this session; the whole session is exported.`);
  }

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

  // Tool calls, by the model call that asked for them, as the page names it (toolCallers: its
  // request_id, else the response body that lists its tool_use_id), so the export places a tool
  // under the call its provenance was read from. Those whose call is not in the capture stay items
  // of their own.
  const toolsByCall = new Map(), toolRows = new Map(), placed = new Set(), runsFor = new Map();
  const notChecked = provFailed ? { status: 'not_checked', reason: 'no_inspector', reason_text: provFailed } : null;
  const callOf = app.toolCallers(s.rows);
  // The events that tell each call's run, among all the session's events, in their order.
  const runsOf = new Map();
  for (const e of s.cevents) {
    const id = tellsRun(e) ? runCall(e) : null;
    if (id) { if (!runsOf.has(id)) runsOf.set(id, []); runsOf.get(id).push(e); }
  }
  for (const r of s.rows.filter(r => r.type === 'tool')) {
    const t = toolCall(r, isCodex);
    // What ran, as the events that tell the run logged it (never the decision's proposal): its
    // input, and the whole command when logged apart (full_command). They tell a rewrite.
    // Results before spans: what a result logged takes precedence, and a span only fills what no
    // result holds (AGENTS.md, Logs and spans), whatever order they came in (as Bodies::add
    // in src/provenance.rs orders them).
    const found = (r.key.startsWith('tool:') && runsOf.get(r.key.slice(5))) || r.events.filter(tellsRun);
    runsFor.set(t, [...found.filter(e => e.kind === 'log'), ...found.filter(e => e.kind !== 'log')]);
    t.provenance = provenanceOut(notChecked ?? r.prov, app);
    toolRows.set(t, r);
    const call = callOf(r);
    if (call) { if (!toolsByCall.has(call.key)) toolsByCall.set(call.key, []); toolsByCall.get(call.key).push(t); }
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
  // A block's type is read only as text: one of another kind is no tool call.
  const blockId = b => (b?.type === 'tool_use' || (typeof b?.type === 'string' && b.type.endsWith('_tool_use')) ? [b.type, b.id] : b?.type === 'text' ? [b.type, b.text] : b);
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

  if (s.capture) notes.push('A local proxy recorded some or all of these model calls (capture): bodies and endings come from it, prompts, decisions, tool runs and cost from telemetry. A call marked possibly_same_call may be one telemetry logged too, and is left out of the totals. A tool call reported_by_agent is known only from what the model asked for and the result the agent sent back.');
  if (isCodex && s.capture) notes.push('Codex logs no cost.');
  else if (isCodex) notes.push('Codex logs no request or response bodies: a model call shows its model, tokens, the text the agent answered and the tool calls it made (with their arguments and output). Codex logs no cost.');
  else if (agent.cls === 'claude' || !s.capture) notes.push('Thinking text is redacted by Claude Code: thinking blocks are kept only as markers.');
  notes.push('Tool results reach the model in the next request of the same agent (tool_result blocks); tool_calls under each call tell how each requested tool ran.');
  if (s.rows.some(r => r.type === 'api' && r.ran)) notes.push('tool_calls_ran marks a model call that asked for several tool calls together which then ran one after another, wholly or partly, by their logged start and end. Why is not logged.'
    + (s.rows.some(r => r.type === 'api' && r.ran?.ran.likely) ? ' asked_for_together_inferred: Codex does not log which response asked for a tool call, so that one asked for them all goes by the order of events.' : ''));
  if ([...toolRows.keys()].some(t => t.classifier_verdict)) notes.push('classifier_verdict is what auto mode\'s reviewer (Claude Code\'s permission classifier) answered for a tool call, as Claude Code logged it: only "block" is a refusal by the reviewer, with the rule it cited in classifier_category when one was logged (a check that failed partway can also be logged as a block). With "unavailable" or "no_verdict" it gave no usable verdict and Claude Code denied the call for that reason. A call without the field has no logged verdict, which does not say whether it was reviewed.');
  if (streamGaps) notes.push(`${streamGaps} response(s) saved as their event stream have content block indices with a gap (stream_integrity): the inspector found it, neither the API nor Claude Code logged it. Every block observed is in the response; why the indices are discontinuous is not known.`);
  if (calls.some(c => !c.item.request.body_available) && !isCodex) notes.push('Some calls have no request body: raw bodies were not captured for them (OTEL_LOG_RAW_API_BODIES), so only what the events record is shown.');

  const out = {
    format: FORMAT,
    session: drop({
      id: sid, agent: agent.name, service_name: s.meta?.service, agent_version: s.meta?.version, title: s.title || undefined,
      started: iso(s.first), last_event: iso(s.last), exited: s.exited != null ? iso(s.exited) : undefined,
      models: [...new Set(calls.map(c => c.item.model.responded || c.item.model.requested).filter(Boolean))],
      totals: drop({ model_calls: calls.filter(c => !c.item.possibly_same_call).length, user_prompts: items.filter(i => i.type === 'user_prompt').length,
        cost_usd: s.noCost ? undefined : Math.round(s.cost * 1e6) / 1e6, cost_note: s.noCost ? 'no cost was logged' : undefined,
        input_tokens: s.tin, output_tokens: s.tout, cache_read_tokens: s.tcr, cache_write_tokens: s.tcw,
        refused: s.refused || undefined, fallback: s.fellBack || undefined, discarded: s.discarded || undefined }),
    }),
    capture: s.capture ? drop({ seen_by_both: s.capture.both, proxy_only: s.capture.proxy, telemetry_only: s.capture.telemetry, possibly_same: s.capture.maybe || undefined,
      calls_without_bodies: s.capture.calls - s.capture.bodies || undefined, endings: s.capture.endings, session_found_by: s.capture.sessionSource,
      gaps: s.capture.gaps.map(g => drop({ from: iso(g.at), to: iso(g.until), records: g.records, error: g.error })), disagreements: s.capture.diffs.flatMap(d => d.diff) }) : undefined,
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
    const reqBody = bodyOf(req, from, maxBodyBytes);
    if (reqBody?.body && typeof reqBody.body === 'object') {
      const b = reqBody.body;
      request.body_available = true;
      Object.assign(request, drop({ max_tokens: b.max_tokens, thinking: b.thinking?.type, effort: b.output_config?.effort, thread: b.thread?.type }));
      // A part of the wrong shape is said to be unreadable, and the rest of the export stays
      // whole: the inspector says the same of its calls.
      if (typeof b.system === 'string' || Array.isArray(b.system)) {
        // Claude Code's billing header changes with every request and tells nothing about the task.
        const sys = (typeof b.system === 'string' ? [b.system] : b.system.map(cleanBlock).map(x => (x?.type === 'text' ? x.text : x)))
          .filter(x => !(typeof x === 'string' && x.startsWith('x-anthropic-billing-header:')));
        if (sys.length) request.system = share('system_prompts', 'system-', sys.length === 1 ? sys[0] : sys);
      } else if (b.system != null) request.system_unavailable = 'the request body\'s system prompt is not text or a list';
      if (Array.isArray(b.tools)) {
        // A definition that is no object (or, for its name alone, has no name) is left out of the
        // names and kept as it is otherwise, and the request says how many could not be read.
        const isDef = t => !!t && typeof t === 'object' && !Array.isArray(t);
        const named = t => isDef(t) && typeof t.name === 'string';
        const bad = b.tools.filter(t => !(toolNamesOnly ? named(t) : isDef(t))).length;
        const tools = toolNamesOnly ? b.tools.filter(named).map(t => t.name) : b.tools.map(t => (isDef(t) ? cleanTool(t) : t));
        if (tools.length) request.tools = share('tool_sets', 'tools-', tools);
        if (bad) request.tools_unavailable = `${bad} of the request body's ${b.tools.length} tool definitions ${bad === 1 ? 'is' : 'are'} not readable${toolNamesOnly ? ' (no object with a name)' : ' (no object)'}`;
      } else if (b.tools != null) request.tools_unavailable = 'the request body\'s tools are not a list';
      if (b.messages == null || Array.isArray(b.messages)) msgs = (b.messages ?? []).map(cleanMessage);
      else request.messages_unavailable = 'the request body\'s messages are not a list';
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
      const body = bodyOf(respEv, from, maxBodyBytes);
      let msg = body?.body, integrity = null, unread = null;
      // A stream with no message that is an object: said, the rest kept from the summary.
      if (typeof msg === 'string') ({ msg = null, integrity = null, unread = null } = rebuildSse(msg) ?? { unread: 'the response stream holds no readable message' });
      // A body that names another message than the one its event was filed under (a body file
      // replaced, say) is not this response, as the inspector reads it (sinks_of):
      // none of it is read, so its content, its id (which links
      // later requests to it) and its tool inputs (which would tell a rewrite) are not this
      // call's. One that names none (an older capture) is read as before.
      if (msg && typeof msg === 'object' && typeof rs.id === 'string' && msg.id != null && msg.id !== rs.id) {
        unread = `the response body names another message (${typeof msg.id === 'string' ? msg.id : JSON.stringify(msg.id)}) than the one this call's response was logged as (${rs.id}): it is not this response`;
        msg = null;
        integrity = null;
      }
      if (msg && typeof msg === 'object') {
        respId = msg.id ?? null;
        resp.model = msg.model;
        resp.stop_reason = msg.stop_reason;
        if (msg.stop_details) resp.stop_details = msg.stop_details;
        if (msg.content == null || Array.isArray(msg.content)) {
          resp.content = cleanContent(msg.content ?? []);
          respMsg = { role: 'assistant', content: resp.content };
        } else resp.content_unavailable = 'the response body\'s content is not a list';
        // The inspector's finding, apart from what the provider sent: never a field of its own.
        if (integrity) { resp.stream_integrity = { ...integrity, text: app.streamGapText(integrity) }; streamGaps++; }
      } else {
        if (body?.error || unread) resp.body_unavailable = body?.error ?? unread;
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
    else if (v.badge === 'api error') { outcome = 'error'; reason = v.l1.trim() || undefined; }
    // What arrived of a call that ended early is a response all the same, but no whole one.
    else if (r.endedEarly) { outcome = r.endedEarly === 'failed' ? 'cut_off' : 'stopped'; reason = v.l1.split('  ')[0].replace(/^[✂■] /, ''); }
    else if (v.badge === 'end unknown') { outcome = 'end_unknown'; reason = v.l1.split('  ')[0].replace(/^\? /, ''); }
    else if (r.discardedBy) { outcome = 'discarded'; reason = 'Claude Code discarded this response: the next request of the same agent went on without it (likely a stream cut off mid-response; Claude Code then shows an API error or retries).'; }
    else if (responses.some(x => x.kind === 'response')) outcome = rf?.kind === 'fallback' ? 'answered_by_fallback_model' : 'completed';
    else if (responses.length) { outcome = 'error'; reason = v.l1.trim() || undefined; }
    else {
      outcome = 'no_response';
      reason = r.dropped ? 'prompt suggestion dropped: the user sent the next prompt before it ended'
        : r.interrupted ? (r.halted ? 'interrupted: its subagent was stopped before a response arrived' : 'interrupted: its thread sent a new request before a response arrived')
        : r.superseded ? 'no end was logged, and the same agent has since finished a later call from another point of the conversation, so this one was abandoned'
        : r.exited ? 'the session exited before a response was logged'
        : 'no response was logged: the call was still waiting when the capture ended, or its end was not captured';
    }
    const uniqTools = toolsByCall.get(r.key) || [];
    for (const t of uniqTools) placed.add(t);
    // A tool's input is in the response already; repeat it only when the response is missing. One
    // that ran with another input (a hook or a permission decision rewrote it) keeps what ran beside
    // it, as logged (`ran_input`): the response holds what its model asked for.
    const askedBlocks = responses.flatMap(x => (x.content || []).filter(b => b?.id));
    const asked = new Map(askedBlocks.map(b => [b.id, b.input]));
    const askedName = new Map(askedBlocks.map(b => [b.id, b.name]));
    for (const t of uniqTools) {
      if (!asked.has(t.tool_use_id)) continue;
      const ran = ranWith(runsFor.get(t), asked.get(t.tool_use_id), readsOf(app.S.provSinks, askedName.get(t.tool_use_id)));
      // A call rejected never ran: what was logged of its input
      // is kept apart from what ran, and its provenance is that of what its model asked for.
      if (ran && t.status === 'rejected') {
        t.rejected_input = ran;
        t.input_note = 'logged for this call, it differs from the input the model asked for (in the response above), but the call was rejected, so it never ran';
      } else if (ran) {
        t.ran_input = ran;
        t.input_note = 'what ran, as Claude Code logged it: it differs from the input the model asked for (in the response above), rewritten before it ran by a hook or a permission decision';
      }
      delete t.input;
    }

    const model = drop({
      requested: req?.attrs?.model || qs.model || r.events.map(e => e.attrs.model).find(Boolean),
      responded: responses.filter(x => x.kind === 'response').map(x => x.model).find(Boolean) || (v.model ? String(v.model).replace(/^↪ /, '') : undefined),
    });
    const end = done?.attrs?.['inspector.ending'] ?? ev('api_error')?.attrs?.['inspector.ending'];
    if (rf?.hops?.length) model.fallbacks = rf.hops.map(h => drop({ refused_by: h.from, answered_by: h.to }));
    const item = drop({
      type: 'model_call', call: n, time: iso(first.ts_ms), ts_ms: first.ts_ms, seq: first.seq, id: first.id,
      agent: who, query_source: qsrc, captured_by: r.src ?? undefined, possibly_same_call: r.maybe ? true : undefined, ending: end,
      disagreements: r.diff, model, request, outcome, no_response_reason: outcome === 'no_response' ? reason : undefined,
      outcome_detail: outcome !== 'no_response' ? reason : undefined, responses: [], tool_calls: uniqTools, tool_calls_ran: ranApart(r),
    });
    item.responses = responses;   // kept when empty: the reason says why
    return { n, key: r.key, item, who, qsrc, msgs, respMsg, respId, fingerprint, thread: qs.thread, previousMessageId: qs.previous_message_id };
  }
}

// How the tool calls of a response that asked for several ran, when the page says they ran one after
// another (ranApart in assets/index.html).
function ranApart(r) {
  if (!r.ran) return undefined;
  const { kind, n, likely, calls } = r.ran.ran;
  return { how: kind === 'one' ? 'one_at_a_time' : 'partly_one_at_a_time', asked_for_together: n, ...(likely && { asked_for_together_inferred: true }),
    order: calls.filter(c => c.start != null).map(c => drop({ tool_use_id: c.id, started: iso(c.start), ms_after_all_before_had_ended: c.after ?? undefined })) };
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
  // Only the response that asked for it lists it: no event tells its run.
  if (r.proposal) status = 'unknown';
  // Rejected by its decision, else by its tool span's permission child (r.blocked), as the page's
  // rowRejected reads them.
  else if (d ? d.attrs?.decision === 'reject' : r.blocked) status = 'rejected';
  else if (r.reported) status = !res ? 'no_result' : v.failed ? 'failed' : 'returned';
  else if (res || v.l2.includes('success') || v.l2.includes('failed')) status = v.failed ? 'failed' : 'succeeded';
  else status = 'no_result';
  const out = drop({
    // Its id: a span may name it by gen_ai.tool.call.id alone, and a call only its response lists has no event.
    tool_use_id: a.tool_use_id || (r.key.startsWith('tool:') ? r.key.slice(5) : undefined), name: v.tool || a.tool_name, time: iso(r.ts), input, reported_by_agent: r.reported || undefined,
    decision: d ? (d.raw?.attrs?.decision ?? d.attrs.decision) : undefined, decision_source: d ? (d.attrs.source ?? d.attrs.decision_source) : undefined,
    // As its decision logged them, never inferred: what auto mode's reviewer (the permission classifier)
    // answered, the rule it cited, and the permission mode the call was checked in (Claude Code
    // 2.1.301 or later). Two rejections from config differ only here.
    classifier_verdict: d?.attrs?.classifier_verdict || undefined, classifier_category: d?.attrs?.classifier_category || undefined,
    permission_mode: d?.attrs?.permission_mode || undefined,
    status, error: status === 'failed' ? (a.error ?? undefined) : undefined,
    no_result_reason: status === 'no_result' ? v.l2.replace(/^.*?∅ /, '') : undefined,
    status_reason: status === 'unknown' ? 'no tool_decision, tool_result or tool span names this call: only the response that asked for it lists it, so whether it ran, and with what input, is unknown' : undefined,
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
  const o = { dataDir: defaultDataDir() };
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
const USAGE = 'usage: node scripts/export-session.mjs <session id> [--data-dir dir] [--raw-bodies-dir dir] [--out file] [--full-messages] [--tool-names-only] [--max-chars n] [--compact] [--inspector path]';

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
