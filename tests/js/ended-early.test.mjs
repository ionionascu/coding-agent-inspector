// Calls Claude Code reports as ended early. Since Claude Code 2.1.349 an api_request carries
// request_status: "failed" when the response stream broke (cut off mid-response), "cancelled" when
// Claude Code stopped reading it, absent otherwise. Seen in Claude Code 2.1.351 with a stream cut
// through a proxy: no api_error is logged; a cut after content keeps a response body whose
// stop_reason the API never sent, and a cut while only thinking had arrived logs no body at all.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const app = load({ now: NOW });
const { Graph, Flow } = app;
const T = s => NOW - 60_000 + s * 1000;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), expected);
beforeEach(reset);

const Q = 'repl_main_thread';
const CUT_LINE = '✂ response cut off: the stream broke before the response ended (Claude Code then retries, resumes or shows an API error)';
const STOP_LINE = '■ stopped: Claude Code stopped reading the response (you pressed Esc, for example)';

// Request and response bodies with the summaries the server computes (src/model.rs).
const req = (rb, ts, { thread = 'continue', prev = null, keys = [], anchor = [], fp = 'f' + rb, q = Q, agent, model = 'm' } = {}) =>
  log('api_request_body', { request_body_id: rb, model, query_source: q, ...(agent ? { agent_id: agent } : {}) },
    { ts: T(ts), summary: { model: 'm', thread, previous_message_id: prev, n_messages: keys.length, keys, anchor, fingerprint: fp } });
const resp = (rb, ts, msg, keys, { text = '', stop = 'end_turn' } = {}) =>
  log('api_response_body', { request_body_id: rb, request_id: 'rq-' + rb, model: 'm', query_source: Q },
    { ts: T(ts), summary: { id: msg, model: 'm', stop_reason: stop, text, tool_uses: [], block_types: ['thinking', 'text'], keys, usage: { output_tokens: 8 } } });
const done = (rb, ts, status, { cost = '0.1', out = 720, q = Q, agent, model = 'm' } = {}) =>
  log('api_request', { request_id: 'rq-' + rb, model, query_source: q, cost_usd: cost, ...(agent ? { agent_id: agent } : {}), input_tokens: 2, output_tokens: out, duration_ms: 1000,
    ...(status !== undefined ? { request_status: status } : {}) }, { ts: T(ts) });
const prompt = (ts, text) => log('user_prompt', { prompt: text }, { ts: T(ts) });
const row = (s, rb) => s.rows.find(r => r.key === 'api:rb:' + rb);

// The text case as captured: thinking and a finished paragraph arrive, the stream breaks, and
// Claude Code asks the model to resume from the partial response (a continue from it).
const resumed = () => [
  prompt(0, 'write three paragraphs'),
  req('rb1', 1, { thread: 'create', keys: ['u:write'], anchor: ['u:write'] }),
  done('rb1', 7, 'failed'),
  resp('rb1', 7, 'msg_1', ['s:1', 'x:para'], { text: 'Long before Europe had movable type…' }),
  req('rb2', 8, { prev: 'msg_1', keys: ['u:write', 's:1', 'x:para', 'u:resume'], anchor: ['u:resume'] }),
  done('rb2', 11, undefined, { cost: '0.01', out: 244 }),
  resp('rb2', 11, 'msg_2', ['s:2', 'x:end'], { text: 'That is the end.' }),
];

// ------------------------------------------------------------------ Graph.requestStatus

test('requestStatus reads the two documented values, nothing else', () => {
  assert.equal(Graph.requestStatus({ request_status: 'failed' }), 'failed');
  assert.equal(Graph.requestStatus({ request_status: 'cancelled' }), 'cancelled');
  for (const a of [{}, { request_status: '' }, { request_status: 'weird' }, { request_status: null }, null, undefined])
    assert.equal(Graph.requestStatus(a), null);
});

// ------------------------------------------------------------------ Graph.earlyEndBodies

test('an ended-early call without a response body is paired with its request body', () => {
  const X = 'a1111111111111111';
  const pairs = evs => plain(Object.fromEntries(Graph.earlyEndBodies(evs)));
  // The latest open body of the same agent, query source and model, sent before it.
  assert.deepEqual(pairs([req('old', 1), req('rb1', 2), done('rb1', 3, 'failed')]), { 'rq-rb1': 'rb1' });
  // Not a body that has a response body (another call's), nor one sent after it.
  assert.deepEqual(pairs([req('rb1', 1), req('rb2', 2), resp('rb2', 3, 'msg_2', []), done('rb2', 3), done('rb1', 4, 'failed'), req('rb3', 5)]),
    { 'rq-rb1': 'rb1' });
  // Not another agent's, query source's or model's body.
  assert.deepEqual(pairs([req('rb1', 1), req('sub', 2, { agent: X }), req('side', 2, { q: 'compact' }), req('hk', 2, { model: 'h' }),
    done('rb1', 3, 'failed')]), { 'rq-rb1': 'rb1' });
  assert.deepEqual(pairs([req('sub', 1, { agent: X }), req('rb1', 2), done('sub', 3, 'cancelled', { agent: X })]), { 'rq-sub': 'sub' });
  // Two cuts in a row each take their own body, also when logged in the same millisecond.
  assert.deepEqual(pairs([req('rb1', 1), done('rb1', 2, 'failed'), req('rb2', 2), done('rb2', 2, 'failed')]), { 'rq-rb1': 'rb1', 'rq-rb2': 'rb2' });
  // A normal end, an end with a response body, or no body before it: nothing to pair.
  assert.deepEqual(pairs([req('rb1', 1), done('rb1', 2)]), {});
  assert.deepEqual(pairs([req('rb1', 1), done('rb1', 2, 'failed'), resp('rb1', 2, 'msg_1', ['x:a'])]), {});
  assert.deepEqual(pairs([done('rb1', 2, 'failed'), req('rb1', 3)]), {});
  // A request without a query source pairs with an end without one; an event without attributes is skipped.
  const noQ = e => ({ ...e, attrs: { ...e.attrs, query_source: undefined } });
  assert.deepEqual(pairs([{ kind: 'log', name: 'api_response_body', ts_ms: T(0), id: 999 }, noQ(req('rb1', 1)), req('rb2', 1.5), noQ(done('rb1', 2, 'failed'))]),
    { 'rq-rb1': 'rb1' });
});

// The page also reads a request body's model from its summary (the list, graph and flow do).
test('regression: a request body naming its model only in its summary still pairs with its cut-off end', () => {
  const pairs = evs => plain(Object.fromEntries(Graph.earlyEndBodies(evs)));
  const summaryOnly = (e, model) => ({ ...e, attrs: { ...e.attrs, model: undefined }, summary: { ...e.summary, model } });
  assert.deepEqual(pairs([summaryOnly(req('rb1', 1), 'm'), done('rb1', 2, 'failed')]), { 'rq-rb1': 'rb1' });
  // The attribute still wins over the summary, and the summary's model must match the end's.
  assert.deepEqual(pairs([req('rb1', 1), summaryOnly(req('rb2', 1.5), 'h'), done('rb1', 2, 'failed')]), { 'rq-rb1': 'rb1' });
  assert.deepEqual(pairs([req('rb1', 1, { model: 'h' }), done('rb1', 2, 'failed')]), {});
  // No model anywhere: nothing to compare, nothing to pair.
  assert.deepEqual(pairs([summaryOnly(req('rb1', 1), undefined), done('rb1', 2, 'failed')]), {});
  // The list shows one cut-off row, not the request body and its end apart.
  const s = session(app, [prompt(0, 'go'), summaryOnly(req('rb1', 1), 'm'), done('rb1', 2, 'failed', { out: 8 })]);
  same(s.rows.filter(r => r.type === 'api').map(r => r.key), ['api:rb:rb1']);
  assert.equal(row(s, 'rb1').view.badge, 'cut off');
});

test('the list shows a bodiless cut-off call in its request body\'s row, ended', () => {
  const s = session(app, [prompt(0, 'go'), req('rb1', 1), done('rb1', 2, 'failed', { out: 8 })]);
  same(s.rows.filter(r => r.type === 'api').map(r => r.key), ['api:rb:rb1']);
  const r = row(s, 'rb1');
  assert.equal(r.view.badge, 'cut off');
  assert.equal(r.superseded, false);
  assert.equal(r.view.tokens.out, 8);
});

test('the flow keeps a bodiless cut-off call\'s block id from its request to its end', () => {
  const before = Flow.build(session(app, [prompt(0, 'go'), req('rb1', 1)]));
  const after = Flow.build(session(app, [prompt(0, 'go'), req('rb1', 1), done('rb1', 2, 'failed')]));
  const model = m => { const all = []; (function walk(n) { if (n.type === 'block') all.push(n); else (n.items || n.branches || []).forEach(walk); })(m.root); return all.find(b => b.kind === 'model'); };
  assert.equal(model(before).items[0].running, true);
  assert.equal(model(after).items[0].running, false);
  assert.equal(model(after).items[0].cut, true);
  assert.equal(model(after).id, model(before).id);
  assert.equal(model(after).items[0].id, model(before).items[0].id);
});

// ------------------------------------------------------------------ list rows

test('regression: a call whose stream broke shows as cut off, not as a normal end', () => {
  const s = session(app, resumed());
  const r = row(s, 'rb1'), v = r.view;
  assert.equal(r.endedEarly, 'failed');
  assert.equal(v.badge, 'cut off');
  assert.equal(v.cls, 'b-cutoff');
  assert.equal(v.endedEarly, 'cutoff');
  assert.equal(v.l1, `${CUT_LINE}  Long before Europe had movable type…`);
  // Billed: its cost and tokens still count.
  assert.equal(v.cost, 0.1);
  assert.equal(v.tokens.out, 720);
  assert.equal(s.cost.toFixed(2), '0.11');
  assert.equal(s.apis, 2);
  assert.equal(s.cutOff, 1);
  assert.equal(s.stopped, 0);
  assert.equal(s.discarded, 0);
  // It is no failed tool call, and the follow-up that resumed it is a normal call.
  assert.equal(s.failed, 0);
  assert.equal(row(s, 'rb2').view.badge, 'api');
  assert.equal(row(s, 'rb2').endedEarly, null);
});

test('a stream cut while only thinking had arrived logs no body: the call is cut off, not waiting or sent again', () => {
  const s = session(app, [
    prompt(0, 'is 1001 prime?'),
    req('rb1', 1, { thread: 'create', keys: ['u:p'], anchor: ['u:p'], fp: 'same' }),
    done('rb1', 2, 'failed', { out: 8 }),
    // Claude Code retries the identical request by itself.
    req('rb2', 3, { thread: 'create', keys: ['u:p'], anchor: ['u:p'], fp: 'same' }),
    done('rb2', 4),
    resp('rb2', 4, 'msg_2', ['s:2', 'x:no'], { text: 'No, 1001 = 7 × 11 × 13.' }),
  ]);
  const r = row(s, 'rb1');
  assert.equal(r.view.badge, 'cut off');
  assert.equal(r.view.l1, CUT_LINE);
  assert.equal(r.retried, false);
  assert.equal(r.superseded, false);
  assert.equal(s.cutOff, 1);
});

test('a cut-off call that the next request left out counts as cut off, not also as discarded', () => {
  const events = [
    prompt(0, 'do it'),
    req('rb1', 1, { thread: 'create', keys: ['u:do it'], anchor: ['u:do it'] }),
    done('rb1', 2, undefined), resp('rb1', 2, 'msg_1', ['s:1', 't:tu1'], { stop: 'tool_use' }),
    req('rb2', 3, { prev: 'msg_1', keys: ['r:tu1'], anchor: ['r:tu1'] }),
    done('rb2', 9, 'failed'), resp('rb2', 9, 'msg_2', ['s:2']),
    req('rb3', 21, { thread: 'create', keys: ['u:do it', 's:1', 't:tu1', 'r:tu1', 'u:retry'], anchor: ['u:retry'] }),
    done('rb3', 25), resp('rb3', 25, 'msg_3', ['s:3', 'x:ok'], { text: 'ok' }),
  ];
  const s = session(app, events);
  assert.equal(row(s, 'rb2').view.badge, 'cut off');
  assert.equal(row(s, 'rb2').discardedBy, null);
  assert.equal(s.discarded, 0);
  assert.equal(s.cutOff, 1);
  // Without request_status (Claude Code before 2.1.349) the inference still finds it.
  const old = events.map(e => e.name === 'api_request' ? { ...e, attrs: { ...e.attrs, request_status: undefined } } : e);
  const so = session(app, old);
  assert.equal(row(so, 'rb2').view.badge, 'discarded');
  assert.equal(so.cutOff, 0);
});

test('a call Claude Code stopped reading shows as stopped, and as ended, not as likely cancelled', () => {
  const s = session(app, [
    prompt(0, 'long task'),
    req('rb1', 1, { thread: 'create', keys: ['u:long'], anchor: ['u:long'] }),
    done('rb1', 3, 'cancelled', { out: 30 }),
    prompt(5, 'something else'),
    req('rb2', 6, { thread: 'create', keys: ['u:long', 'u:else'], anchor: ['u:else'] }),
    done('rb2', 8), resp('rb2', 8, 'msg_2', ['x:ok'], { text: 'ok' }),
  ]);
  const r = row(s, 'rb1');
  assert.equal(r.view.badge, 'stopped');
  assert.equal(r.view.cls, 'b-stopped');
  assert.equal(r.view.l1, STOP_LINE);
  assert.equal(r.cancelled, false);
  assert.equal(s.stopped, 1);
  assert.equal(s.cutOff, 0);
  assert.equal(s.cost.toFixed(2), '0.20');
});

test('an api error or a refusal keeps its own badge', () => {
  const events = resumed();
  events.push(log('api_refusal', { request_body_id: 'rb1', request_id: 'rq-rb1', model: 'm' }, { ts: T(7) }));
  assert.equal(row(session(app, events), 'rb1').view.badge, 'refused');
  const errs = resumed();
  errs.push(log('api_error', { request_id: 'rq-rb1', model: 'm', status_code: 500, error: 'boom' }, { ts: T(7) }));
  assert.equal(row(session(app, errs), 'rb1').view.badge, 'api error');
});

test('an undocumented request_status is read as absent', () => {
  const events = resumed().map(e => e.attrs.request_status ? { ...e, attrs: { ...e.attrs, request_status: 'partial' } } : e);
  const s = session(app, events);
  assert.equal(row(s, 'rb1').view.badge, 'api');
  assert.equal(s.cutOff, 0);
});

test('the filter finds cut-off calls by "cut off" and stopped ones by "stopped" or "cancelled", not by "failed"', () => {
  const s = session(app, [...resumed(),
    req('rb3', 20, { thread: 'create', keys: ['u:x'], anchor: ['u:x'] }), done('rb3', 21, 'cancelled')]);
  const visible = q => { app.S.q = q; const keys = s.rows.filter(app.rowVisible).map(r => r.key); app.S.q = ''; return keys; };
  same(visible('cut off'), ['api:rb:rb1']);
  same(visible('stopped'), ['api:rb:rb3']);
  same(visible('cancelled'), ['api:rb:rb3']);
  same(visible('failed'), []);
});

test('the header counts cut-off and stopped calls, and the overview explains them', async () => {
  const dom = fakeDom();
  const dapp = load({ now: NOW, dom });
  const s = session(dapp, [...resumed(),
    req('rb3', 20, { thread: 'create', keys: ['u:x'], anchor: ['u:x'] }), done('rb3', 21, 'cancelled')]);
  const head = dom.document.createElement('div');
  dapp.renderSessionHead(s, head);
  const totals = head.findAll('s-totals')[0].children.map(c => c.textContent);
  assert.ok(totals.includes('1 cut off'), totals.join('|'));
  assert.ok(totals.includes('1 stopped'), totals.join('|'));
  const det = dom.document.createElement('div');
  for (const rb of ['rb1', 'rb3']) dapp.S.openRows.add(s.id + '|api:rb:' + rb);
  dapp.renderRows(s, det, s.rows);
  await new Promise(res => setImmediate(res));
  const cut = det.findAll('row').find(e => e.classList.contains('k-cutoff'));
  assert.ok(cut, 'the cut-off row has its edge class');
  const c1 = cut.findAll('callout')[0];
  assert.ok(c1.classList.contains('cutoff'));
  assert.match(c1.textContent, /The response stream broke/);
  assert.match(c1.textContent, /request_status.*failed/);
  assert.match(c1.textContent, /output_tokens can be an estimate/);
  assert.match(c1.textContent, /stop_reason was never sent/);
  const stop = det.findAll('row').find(e => e.classList.contains('k-stopped'));
  assert.ok(stop, 'the stopped row has its edge class');
  const c2 = stop.findAll('callout')[0];
  assert.ok(c2.classList.contains('stopped'));
  assert.match(c2.textContent, /Claude Code stopped reading this response/);
  assert.doesNotMatch(c2.textContent, /stop_reason/);
});

// ------------------------------------------------------------------ the visual views

test('the model icon and arrow count cut-off and stopped calls apart from errors and discards', () => {
  const dom = fakeDom();
  const dapp = load({ now: NOW, dom });
  const s = session(dapp, [...resumed(),
    req('rb3', 20, { thread: 'create', keys: ['u:x'], anchor: ['u:x'] }), done('rb3', 21, 'cancelled')]);
  const g = dapp.Graph.buildGraph(s);
  const m = g.nodes.get('model:m');
  assert.equal(m.calls, 3);
  assert.equal(m.cuts, 1);
  assert.equal(m.stops, 1);
  assert.equal(m.fails, 0);
  assert.equal(m.discards, 0);
  assert.equal(m.sub2, '✂ 1 cut off · ■ 1 stopped');
  assert.match(m.title, /1 cut off \(the response stream broke before the response ended\)/);
  assert.match(m.title, /1 stopped \(Claude Code stopped reading the response\)/);
  const e = g.edges.get('main>model:m');
  assert.equal(e.cuts, 1);
  assert.equal(e.stops, 1);
  assert.match(e.l2, /✂ 1 cut off · ■ 1 stopped/);
  assert.ok(e.sig.endsWith(':1:1:0:0'), e.sig);   // cuts, stops, lost, discards
  const badges = dapp.Graph.modelCallList(m, s.rows).filter(Boolean).flatMap(x => x.findAll('badge')).map(b => b.textContent);
  assert.ok(badges.includes('cut off'));
  assert.ok(badges.includes('stopped'));
});

test('the flow marks cut-off and stopped calls and counts them in the block', () => {
  const m = Flow.build(session(app, [
    prompt(0, 'go'),
    req('rb1', 1, { thread: 'create', keys: ['u:go'], anchor: ['u:go'] }), done('rb1', 2, 'failed'),
    req('rb2', 3, { thread: 'create', keys: ['u:go'], anchor: ['u:go'] }), done('rb2', 4, 'cancelled'),
    req('rb3', 5, { thread: 'create', keys: ['u:go'], anchor: ['u:go'] }), done('rb3', 6),
  ]));
  const all = [];
  (function walk(n) { if (n.type === 'block') all.push(n); else (n.items || n.branches || []).forEach(walk); })(m.root);
  const think = all.find(b => b.kind === 'model');
  assert.equal(think.items.length, 3);
  same(think.items.map(i => [i.cut, i.stopped, i.discarded]), [[true, false, false], [false, true, false], [false, false, false]]);
  assert.match(think.view.foot, /^3 calls · .* · 1 cut off · 1 stopped$/);
  same(think.view.detail.map(l => l.split(' ')[1]), ['✂', '■', '✓']);
});
