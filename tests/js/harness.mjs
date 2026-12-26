// Loads the page's own scripts (assets/codex.js, assets/proxy.js, assets/graph.js, assets/flow.js and the inline script of assets/index.html) into a
// Node vm context with stubbed browser globals, so their logic can be tested without a browser.
// Rendering is never triggered: requestAnimationFrame does nothing.
import vm from 'node:vm';
import fs from 'node:fs';

import { fileURLToPath } from 'node:url';

const assetPath = name => fileURLToPath(new URL(`../../assets/${name}`, import.meta.url));
const asset = name => fs.readFileSync(assetPath(name), 'utf8');
// Each script is compiled once and run in every page loaded: its functions are then shared, so coverage
// counts what any test ran. (Compiled again for each page, only one copy of a file is measured.)
const compiled = new Map();
function script(name, code) {
  if (!compiled.has(name)) compiled.set(name, new vm.Script(code(), { filename: assetPath(name) }));
  return compiled.get(name);
}

// Any property, call or `new` gives another stub; assignments are accepted and ignored.
function stub() {
  return new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : stub()),
    apply: () => stub(),
    construct: () => stub(),
    set: () => true,
  });
}

// A minimal DOM, enough for the page's element builders (el) and their click handlers: elements
// keep their class, text, attributes, children and listeners, so a test can read what was built
// and click it or press a key on it. Not a browser: no layout, selectors or events beyond those. Anything else (the
// page's start-up wiring, say) reads as a stub, as without it.
const orStub = o => new Proxy(o, { get: (t, k, self) => (k in t || typeof k === 'symbol' || k === 'then' ? Reflect.get(t, k, self) : stub()) });
// `detached` counts how often a node was taken out of its parent, also to move it: a browser
// loses the scroll positions inside an element taken out of the page, even if it is put back.
class FakeNode {
  constructor() { this.parentNode = null; this.detached = 0; }
  get nextSibling() { const s = this.parentNode?.children; return s ? s[s.indexOf(this) + 1] ?? null : null; }
  get nextElementSibling() { let n = this.nextSibling; while (n && !(n instanceof FakeElement)) n = n.nextSibling; return n; }
  replaceWith(node) { const p = this.parentNode; if (p) { p.insertBefore(node, this); this.remove(); } }
  remove() { if (!this.parentNode) return; const s = this.parentNode.children; s.splice(s.indexOf(this), 1); this.parentNode = null; this.detached++; }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.data = text; }
  get textContent() { return this.data; }
}
class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase(); this.className = ''; this.attrs = {}; this.children = []; this.listeners = {}; this.dataset = {};
    const el = orStub(this);
    this.classList = {
      contains: c => el.className.split(/\s+/).includes(c),
      add: c => { if (!el.classList.contains(c)) el.className = (el.className + ' ' + c).trim(); },
      remove: c => { el.className = el.className.split(/\s+/).filter(x => x && x !== c).join(' '); },
      toggle: (c, on = !el.classList.contains(c)) => { on ? el.classList.add(c) : el.classList.remove(c); return on; },
    };
    return el;
  }
  set textContent(v) { this.children = [new FakeText(String(v))]; }
  get textContent() { return this.children.map(c => c.textContent).join(''); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  append(...kids) { for (const k of kids) this.insertBefore(typeof k === 'string' ? new FakeText(k) : k, null); }
  replaceChildren(...kids) { for (const k of [...this.children]) k.remove(); this.append(...kids); }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] ?? null; }
  // Inserting a node that is already in an element moves it: it is taken out first.
  insertBefore(node, ref) {
    node.remove();
    const i = ref ? this.children.indexOf(ref) : -1;
    this.children.splice(i < 0 ? this.children.length : i, 0, node);
    node.parentNode = this;
    return node;
  }
  replaceChild(node, old) { this.insertBefore(node, old); old.remove(); return old; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ stopPropagation() {}, target: this }); }
  // A key pressed on the element; returns whether a listener called preventDefault.
  keydown(key) {
    let prevented = false;
    for (const fn of this.listeners.keydown || []) fn({ key, target: this, stopPropagation() {}, preventDefault() { prevented = true; } });
    return prevented;
  }
  // Descendant elements, depth first, that have class `cls` (all of them without one).
  findAll(cls) {
    const out = [];
    const walk = e => { for (const k of e.children) if (k instanceof FakeElement) { if (!cls || k.classList.contains(cls)) out.push(k); walk(k); } };
    walk(this);
    return out;
  }
}
export function fakeDom() {
  const ids = new Map();
  return {
    Node: FakeNode,
    document: orStub({
      createElement: tag => new FakeElement(tag),
      createElementNS: (ns, tag) => new FakeElement(tag),
      createTextNode: text => new FakeText(text),
      getElementById: id => { if (!ids.has(id)) ids.set(id, new FakeElement('div')); return ids.get(id); },
    }),
    window: orStub({ getSelection: () => ({ toString: () => '' }) }),
    // For the graph's render: it watches its view's size and times its own drawing.
    ResizeObserver: class { observe() {} disconnect() {} },
    performance: { now: () => 0 },
  };
}

// `fetch` answers the page's requests (default: never), e.g. /api/events/<id> for full events.
// `hash` is the page's address after #, as it is when the page loads (default: the list).
// `dom` replaces the stubbed document and window (see fakeDom).
// `setTimeout` replaces the stub that never calls back, e.g. to run a timer when a test says.
export function load({ now, fetch, hash = '', dom, setTimeout } = {}) {
  // The inline script, after the page above it blanked out (its line breaks kept): coverage reads
  // offsets in the script as offsets in assets/index.html, so they must be the same.
  const page = () => {
    const html = asset('index.html');
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    if (inline.length !== 1) throw new Error(`expected one inline script in index.html, found ${inline.length}`);
    const start = inline[0].index + '<script>'.length;
    return html.slice(0, start).replace(/[^\n]/g, ' ') + inline[0][1];
  };
  const ctx = vm.createContext({
    console,
    document: stub(), window: stub(), navigator: stub(), localStorage: stub(),
    location: { hash, protocol: 'http:', host: '127.0.0.1:7070' },
    WebSocket: class { close() {} },
    fetch: fetch ?? (() => new Promise(() => {})),
    requestAnimationFrame: () => 0,
    setInterval: () => 0, setTimeout: setTimeout ?? (() => 0), clearTimeout: () => {},
    ...dom,
  });
  if (now != null) vm.runInContext(`Date.now = () => ${now};`, ctx);
  for (const name of ['codex.js', 'proxy.js', 'graph.js', 'flow.js']) script(name, () => asset(name)).runInContext(ctx);
  script('index.html', page).runInContext(ctx);
  // Top-level const/let/function declarations of both scripts.
  return vm.runInContext(`({ S, PAGE_SIZE, parseRoute, addEvents, buildSession, listPage, showMore, renderRows, rowView, rowVisible, refusalInfo, toolParamsPreview, eventSummary,
    fmtTok, fmtCost, fmtDur, oneLine, tryJson, stripReminders, baseModel, agentOf, renderSessionHead, fetchFull, overviewTab, ranLines, responseTab, streamGapText, provMatchCounts, provMoreSources, rawTab, rootThread, renderStats, renderMore, visualView, visualHref, render,
    linkRows, linkCell, jumpToRow, toolProvenance, wantProv, flushProv, forgetProv, staleProv, ranWith, rejectedNews, provSection, provAlso, rowSig, copy, buildDetail, requestTab, captureLine, captureFacts, setupProxy, Codex, Relay, Graph, Flow })`, ctx);
}

// ------------------------------------------------------------------ event builders
// Lite events, as the websocket delivers them. `effects`: what the server read in a terminal
// command (command_effects, see src/effects.rs), sent with the event.
let nextId = 1;
export function reset() { nextId = 1; }

export function log(name, attrs = {}, { ts = 1000, session = 's1', seq, summary, id, effects } = {}) {
  return { id: id ?? nextId++, kind: 'log', name, ts_ms: ts, seq: seq ?? null, session_id: session, received_ms: ts,
    attrs: { 'session.id': session, ...attrs }, resource: {}, summary, ...(effects ? { command_effects: effects } : {}) };
}

export function span(name, attrs = {}, { ts = 1000, end, session = 's1', spanId, parent, status, id, effects } = {}) {
  return { id: id ?? nextId++, kind: 'span', name, ts_ms: ts, end_ts_ms: end ?? ts + 10, session_id: session, received_ms: ts,
    attrs: { 'session.id': session, ...attrs }, resource: {}, ...(effects ? { command_effects: effects } : {}),
    span: { trace_id: 't', span_id: spanId ?? 'sp' + nextId, parent_span_id: parent ?? '', status } };
}

// A session as the page models it, built from events (rows, stats, first/last).
export function session(app, events) {
  const s = { id: events[0]?.session_id ?? 's1', events: [...events], dirty: true };
  app.buildSession(s);
  return s;
}
