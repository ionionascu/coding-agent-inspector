// Requests Claude Code sent again by itself. When a response stream fails before anything usable
// arrived (cut off before any content or inside a lone tool call, or ended by an error event after
// only thinking), Claude Code 2.1.340 logs nothing for the attempt: no api_request, api_error or
// response body, only its request body. After a short wait it sends the identical request again.
// The list, the graph and the flow show the attempt as over, "the same request was sent again",
// not as waiting, and not as a request you cancelled when your next prompt follows.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const app = load({ now: NOW });
const { Graph, Flow } = app;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), expected);
const T = s => NOW - 120_000 + s * 1000;   // recent: within the running window
beforeEach(reset);

const OPUS = 'claude-opus-5-5';
const X = 'a1111111111111111';
const RETRIED = '∅ no response logged (the same request was sent again)';
const CANCELLED = '∅ no response logged (you sent a new prompt: likely cancelled)';
const SUPERSEDED = '∅ no response logged (a later call has already ended)';
const WAITING = '⏳ waiting for response…';

// ------------------------------------------------------------------ event builders
const prompt = (s, text) => log('user_prompt', { 'prompt.id': 'p' + s, prompt: text }, { ts: T(s) });
// A request body: fp is its fingerprint (model, system prompt, tools and messages).
const body = (rb, s, { n = 2, fp = 'f-' + rb, q = 'repl_main_thread', ...attrs } = {}) =>
  log('api_request_body', { request_body_id: rb, query_source: q, model: OPUS, ...attrs },
    { ts: T(s), summary: { model: OPUS, n_messages: n, thread: 'create', fingerprint: fp } });
const ended = (rb, s, { q = 'repl_main_thread', ...attrs } = {}) => [
  log('api_response_body', { request_body_id: rb, request_id: 'rq-' + rb, query_source: q, ...attrs }, { ts: T(s), summary: { model: OPUS, text: 'done' } }),
  log('api_request', { request_id: 'rq-' + rb, model: OPUS, query_source: q, duration_ms: 900, input_tokens: 100, output_tokens: 20, cost_usd: 0.25, ...attrs }, { ts: T(s) }),
];
const l1s = s => Object.fromEntries(s.rows.filter(r => r.type === 'api').map(r => [r.key, r.view.l1]));
const lost = s => Graph.buildGraph(s).facts.lost.map(b => [b.id, b.why]);

// The captured session (Claude Code 2.1.340 against a mock API): the call after the tool result
// was cut off inside its tool call, logged nothing, and was sent again as it was.
const captured = () => [
  prompt(0, 'run the marker command'),
  body('rb1', 1), ...ended('rb1', 2),
  body('rb2', 3, { n: 4, fp: 'f-after-tool' }),
  body('rb3', 4, { n: 4, fp: 'f-after-tool' }), ...ended('rb3', 5),
];
// Then your next prompt (the session resumed with "now say hi") and its call.
const resumed = () => [...captured(), prompt(20, 'now say hi'), body('rb4', 21, { n: 6 }), ...ended('rb4', 22)];

// ------------------------------------------------------------------ the rule

test('retriedCalls: a call with no end is over once its agent sent the identical request again for the same query source', () => {
  const c = (id, ts, { fp = 'f', ended = false, main = true, qsrc = 'q', who = '' } = {}) => ({ id, ts, who, qsrc, fp, ended, main });
  same([...Graph.retriedCalls([c('a', 1), c('b', 2)])], ['a']);
  // The later attempt need not have ended; every earlier attempt is over.
  same([...Graph.retriedCalls([c('a', 1), c('b', 2), c('d', 3)])].sort(), ['a', 'b']);
  // Only a later request counts, and only an identical one.
  same([...Graph.retriedCalls([c('a', 2), c('b', 1, { ended: true })])], []);
  same([...Graph.retriedCalls([c('a', 1), c('b', 2, { fp: 'g' })])], []);
  // A request without a fingerprint never matches another.
  same([...Graph.retriedCalls([c('a', 1, { fp: null }), c('b', 2, { fp: null })])], []);
  // Another agent's or query source's request is not a retry; a call that ended is not over by one.
  same([...Graph.retriedCalls([c('a', 1), c('b', 2, { who: 'agent:x' })])], []);
  same([...Graph.retriedCalls([c('a', 1), c('b', 2, { qsrc: 'compact' })])], []);
  same([...Graph.retriedCalls([c('a', 1, { ended: true }), c('b', 2)])], []);
  // A prompt of yours between the two: you cancelled the main call and sent the same prompt again.
  same([...Graph.retriedCalls([c('a', 1), c('b', 3)], [2])], []);
  same([...Graph.retriedCalls([c('a', 1), c('b', 3)], [0, 4])], ['a']);
  // Subagents get no prompts of yours: one in between changes nothing for them.
  same([...Graph.retriedCalls([c('a', 1, { main: false, who: 'agent:x' }), c('b', 3, { main: false, who: 'agent:x' })], [2])], ['a']);
  // Logs ((ts_ms, event.sequence, id) triples) of one millisecond keep their order.
  const l = (id, sent, o) => ({ ...c(id, sent[0], o), sent });
  same([...Graph.retriedCalls([l('a', [1, 1, 1]), l('b', [1, 2, 2])])], ['a']);
  same([...Graph.retriedCalls([l('a', [1, 2, 2]), l('b', [1, 1, 1])])], ['b']);
  same([...Graph.retriedCalls([l('a', [1, 1, 1]), l('b', [1, 3, 3])], [[1, 2, 2]])], []);
  same([...Graph.retriedCalls([l('a', [1, 1, 1]), l('b', [1, 3, 3])], [[1, 4, 4]])], ['a']);
});

// ------------------------------------------------------------------ the captured session

test('regression: an attempt Claude Code sent again shows as retried in the list, not as waiting', () => {
  const s = session(app, captured());
  const l1 = l1s(s);
  assert.equal(l1['api:rb:rb2'], RETRIED);
  const r = s.rows.find(x => x.key === 'api:rb:rb2');
  same({ retried: r.retried, superseded: r.superseded, cancelled: r.cancelled }, { retried: true, superseded: true, cancelled: false });
  assert.equal(l1['api:rb:rb3'], 'done');
  same(lost(s), [['rb2', 'retried']]);
});

test('regression: after your next prompt, the attempt Claude Code sent again is still retried, not likely cancelled', () => {
  const s = session(app, resumed());
  assert.equal(l1s(s)['api:rb:rb2'], RETRIED);
  const r = s.rows.find(x => x.key === 'api:rb:rb2');
  assert.equal(r.cancelled, false);
  same(lost(s), [['rb2', 'retried']]);
  // Its details carry no "likely cancelled" callout.
  const dapp = load({ now: NOW, dom: fakeDom() });
  const row = session(dapp, resumed()).rows.find(x => x.key === 'api:rb:rb2');
  assert.equal(dapp.overviewTab(row, row.events).findAll('callout').length, 0);
});

test('the graph counts the attempt as a call of its model with no response, without tokens or cost', () => {
  const g = Graph.buildGraph(session(app, resumed()));
  const e = g.edges.get('main>model:' + OPUS);
  same({ inflight: e.inflight, lost: e.lost, n: e.n, tin: e.tin, cost: e.cost }, { inflight: 0, lost: 1, n: 3, tin: 300, cost: 0.75 });
});

test('the flow shows the attempt as a model step with no response, sent again', () => {
  const blocksOf = (node, out = []) => {
    if (node.type === 'block') out.push(node);
    else if (node.type === 'seq') node.items.forEach(x => blocksOf(x, out));
    else if (node.type === 'par') node.branches.forEach(b => blocksOf(b, out));
    return out;
  };
  const blocks = blocksOf(Flow.build(session(app, resumed())).root).filter(b => b.kind === 'model');
  const details = blocks.flatMap(b => b.view.detail);
  assert.ok(details.some(d => /no response logged \(the same request was sent again\)$/.test(d)), details.join('\n'));
  assert.ok(!details.some(d => /likely cancelled/.test(d)), details.join('\n'));
});

test('three attempts sent again, then a later call ended: all three are retried, not superseded', () => {
  // Captured with the stream cut before any content, three times in a row (first-party, Vertex
  // and Foundry alike): the same request four times, then the next call of the conversation.
  const s = session(app, [
    prompt(0, 'run the marker command'),
    body('rb1', 1, { fp: 'f-first' }), body('rb2', 2, { fp: 'f-first' }), body('rb3', 3, { fp: 'f-first' }),
    body('rb4', 5, { fp: 'f-first' }), ...ended('rb4', 6),
    body('rb5', 7, { n: 4 }), ...ended('rb5', 8),
  ]);
  const l1 = l1s(s);
  same(['rb1', 'rb2', 'rb3'].map(rb => l1['api:rb:' + rb]), [RETRIED, RETRIED, RETRIED]);
  same(lost(s), [['rb1', 'retried'], ['rb2', 'retried'], ['rb3', 'retried']]);
});

// ------------------------------------------------------------------ what is not a retry

test('a request you cancelled, then the same prompt again, stays likely cancelled', () => {
  // Claude Code withdraws a cancelled request, so the next one with the same prompt can be identical.
  const s = session(app, [
    prompt(0, 'fix the bug'), body('rb1', 1, { fp: 'f-same' }),
    prompt(5, 'fix the bug'), body('rb2', 6, { fp: 'f-same' }), ...ended('rb2', 7),
  ]);
  assert.equal(l1s(s)['api:rb:rb1'], CANCELLED);
  assert.equal(s.rows.find(x => x.key === 'api:rb:rb1').cancelled, true);
  same(lost(s), [['rb1', 'cancelled']]);
});

test('a subagent\'s attempt sent again is retried, also with a prompt of yours in between', () => {
  const s = session(app, [
    prompt(0, 'go'),
    body('rb1', 1, { agent_id: X, fp: 'f-sub' }),
    prompt(2, 'and also'),
    body('rb2', 3, { agent_id: X, fp: 'f-sub' }), ...ended('rb2', 4, { agent_id: X }),
  ]);
  assert.equal(l1s(s)['api:rb:rb1'], RETRIED);
  same(lost(s), [['rb1', 'retried']]);
});

test('a different request at the same place is not a retry: parallel calls stay in flight', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1, { fp: 'fA' }), body('rb2', 2, { fp: 'fB' })]);
  same(Object.values(l1s(s)), [WAITING, WAITING]);
  // And a call ended later from another place still supersedes it.
  const s2 = session(app, [prompt(0, 'go'), body('rb1', 1, { fp: 'fA' }), body('rb2', 2, { n: 4 }), ...ended('rb2', 3)]);
  assert.equal(l1s(s2)['api:rb:rb1'], SUPERSEDED);
});

test('regression: a subagent named only by agent.name is another agent, not the main session, in the list as in the graph', () => {
  // Older Claude Code names a subagent by agent.name alone, without agent_id. Its identical
  // request does not retry the main session's call, and its later call does not supersede it.
  const NAMED = { 'agent.name': 'Explore' };
  const s = session(app, [
    prompt(0, 'go'),
    body('rb1', 1, { fp: 'f-same', q: 'q' }),
    body('rb2', 2, { fp: 'f-same', q: 'q', ...NAMED }), ...ended('rb2', 3, { q: 'q', ...NAMED }),
    body('rb3', 4, { n: 4, q: 'q', ...NAMED }), ...ended('rb3', 5, { q: 'q', ...NAMED }),
  ]);
  assert.equal(l1s(s)['api:rb:rb1'], WAITING);
  const r = s.rows.find(x => x.key === 'api:rb:rb1');
  same({ retried: r.retried, superseded: r.superseded }, { retried: false, superseded: false });
  same(lost(s), []);
});
