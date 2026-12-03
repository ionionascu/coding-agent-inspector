// Loads the page's own scripts (assets/graph.js and the inline script of assets/index.html) into a
// Node vm context with stubbed browser globals, so their logic can be tested without a browser.
// Rendering is never triggered: requestAnimationFrame does nothing.
import vm from 'node:vm';
import fs from 'node:fs';

import { fileURLToPath } from 'node:url';

const assetPath = name => fileURLToPath(new URL(`../../assets/${name}`, import.meta.url));
const asset = name => fs.readFileSync(assetPath(name), 'utf8');

// Any property, call or `new` gives another stub; assignments are accepted and ignored.
function stub() {
  return new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : stub()),
    apply: () => stub(),
    construct: () => stub(),
    set: () => true,
  });
}

// `fetch` answers the page's requests (default: never), e.g. /api/events/<id> for full events.
// `hash` is the page's address after #, as it is when the page loads (default: the list).
export function load({ now, fetch, hash = '' } = {}) {
  const html = asset('index.html');
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  if (inline.length !== 1) throw new Error(`expected one inline script in index.html, found ${inline.length}`);
  const ctx = vm.createContext({
    console,
    document: stub(), window: stub(), navigator: stub(), localStorage: stub(),
    location: { hash, protocol: 'http:', host: '127.0.0.1:7070' },
    WebSocket: class { close() {} },
    fetch: fetch ?? (() => new Promise(() => {})),
    requestAnimationFrame: () => 0,
    setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {},
  });
  if (now != null) vm.runInContext(`Date.now = () => ${now};`, ctx);
  vm.runInContext(asset('graph.js'), ctx, { filename: assetPath('graph.js') });
  vm.runInContext(inline[0], ctx, { filename: assetPath('index.html') });
  // Top-level const/let/function declarations of both scripts.
  return vm.runInContext(`({ S, PAGE_SIZE, parseRoute, addEvents, buildSession, listPage, showMore, rowView, rowVisible, refusalInfo, toolParamsPreview, eventSummary,
    fmtTok, fmtCost, fmtDur, oneLine, tryJson, stripReminders, baseModel, Graph })`, ctx);
}

// ------------------------------------------------------------------ event builders
// Lite events, as the websocket delivers them.
let nextId = 1;
export function reset() { nextId = 1; }

export function log(name, attrs = {}, { ts = 1000, session = 's1', seq, summary, id } = {}) {
  return { id: id ?? nextId++, kind: 'log', name, ts_ms: ts, seq: seq ?? null, session_id: session, received_ms: ts,
    attrs: { 'session.id': session, ...attrs }, resource: {}, summary };
}

export function span(name, attrs = {}, { ts = 1000, end, session = 's1', spanId, parent, status, id } = {}) {
  return { id: id ?? nextId++, kind: 'span', name, ts_ms: ts, end_ts_ms: end ?? ts + 10, session_id: session, received_ms: ts,
    attrs: { 'session.id': session, ...attrs }, resource: {},
    span: { trace_id: 't', span_id: spanId ?? 'sp' + nextId, parent_span_id: parent ?? '', status } };
}

// A session as the page models it, built from events (rows, stats, first/last).
export function session(app, events) {
  const s = { id: events[0]?.session_id ?? 's1', events: [...events], dirty: true };
  app.buildSession(s);
  return s;
}
