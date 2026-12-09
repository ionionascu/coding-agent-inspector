// Requests you cancel before their reply (Esc): Claude Code 2.1.340 logs nothing for them, no
// api_request, api_error, response body or span. The list, the graph and the flow tell them from
// calls still in flight by your next prompt and the request that follows it, and still count them
// as calls of their model, without tokens or cost.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const app = load({ now: NOW });
const { Graph, Flow } = app;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), expected);
const T = s => NOW - 120_000 + s * 1000;   // recent: within the running window
beforeEach(reset);

const OPUS = 'claude-opus-5-5', HAIKU = 'claude-haiku-5-5';
const X = 'a1111111111111111';
const CANCELLED = '∅ no response logged (you sent a new prompt: likely cancelled)';
const WAITING = '⏳ waiting for response…';

// ------------------------------------------------------------------ event builders
const prompt = (s, text, attrs = {}) => log('user_prompt', { 'prompt.id': 'p' + s, prompt: text, ...attrs }, { ts: T(s) });
const exit = s => log('user_prompt', { 'prompt.id': 'px', prompt: '/exit', command_name: 'exit', command_source: 'builtin' }, { ts: T(s) });
// A main-thread request body: a new conversation with the prompt (thread type create, 2 messages).
const body = (rb, s, { q = 'repl_main_thread', model = OPUS, n = 2, ...attrs } = {}) =>
  log('api_request_body', { request_body_id: rb, query_source: q, model, ...attrs },
    { ts: T(s), summary: { model, n_messages: n, thread: 'create', fingerprint: 'f-' + rb, last_user_text: 'fix the bug' } });
// The end of a request: its response body and api_request.
const ended = (rb, s, { q = 'repl_main_thread', model = OPUS, ...attrs } = {}) => [
  log('api_response_body', { request_body_id: rb, request_id: 'rq-' + rb, query_source: q }, { ts: T(s), summary: { model, text: 'done' } }),
  log('api_request', { request_id: 'rq-' + rb, model, query_source: q, duration_ms: 900, ...attrs }, { ts: T(s) }),
];

// The session as seen: three tries of one prompt, each cancelled (the first two certainly: the
// later requests don't contain them), a session title that ended, then /exit.
const tries = () => [
  prompt(0, 'fix the bug'),
  body('rb1', 1),
  body('rbt', 2, { q: 'generate_session_title', model: HAIKU, n: 1 }),
  ...ended('rbt', 3, { q: 'generate_session_title', model: HAIKU, input_tokens: 100, output_tokens: 8, cost_usd: 0.0002 }),
  prompt(69, 'fix the bug'),
  body('rb2', 70),
  prompt(74, 'fix the bug'),
  body('rb3', 75),
];
const l1s = s => Object.fromEntries(s.rows.filter(r => r.type === 'api').map(r => [r.key, r.view.l1]));
const opus = g => g.edges.get('main>model:' + OPUS);

// ------------------------------------------------------------------ the rule

test('cancelledCalls: a main call with no end is over once a prompt of yours and a later request of its query source follow it', () => {
  const c = (id, ts, { ended = false, main = true, qsrc = 'q', who = '' } = {}) => ({ id, ts, who, qsrc, ended, main });
  same([...Graph.cancelledCalls([c('a', 1), c('b', 3)], [2])], ['a']);
  // The request may go out in the prompt's millisecond; a prompt in the call's own millisecond came before it.
  same([...Graph.cancelledCalls([c('a', 1), c('b', 2)], [2])], ['a']);
  same([...Graph.cancelledCalls([c('a', 2), c('b', 3)], [2])], []);
  // No prompt in between, or no later request: still in flight.
  same([...Graph.cancelledCalls([c('a', 1), c('b', 3)], [])], []);
  same([...Graph.cancelledCalls([c('a', 1), c('b', 3)], [4])], []);
  same([...Graph.cancelledCalls([c('a', 1)], [2])], []);
  // A request of another query source, or of a subagent, says nothing about it.
  same([...Graph.cancelledCalls([c('a', 1), c('b', 3, { qsrc: 'title' })], [2])], []);
  same([...Graph.cancelledCalls([c('a', 1), c('b', 3, { who: 'agent:x', main: false })], [2])], []);
  // A subagent's call, a call that ended, and a Codex call (main: false) are never judged here.
  same([...Graph.cancelledCalls([c('a', 1, { main: false }), c('b', 3, { main: false })], [2])], []);
  same([...Graph.cancelledCalls([c('a', 1, { main: false }), c('b', 3)], [2])], []);
  same([...Graph.cancelledCalls([c('a', 1, { ended: true }), c('b', 3)], [2])], []);
  // Prompts come in any order; the later of several prompts also counts.
  same([...Graph.cancelledCalls([c('a', 1), c('b', 3), c('d', 9)], [8, 2])].sort(), ['a', 'b']);
  // Logs ((ts_ms, event.sequence, id) triples) of one millisecond keep their order.
  const l = (id, sent) => ({ ...c(id, sent[0]), sent });
  same([...Graph.cancelledCalls([l('a', [1, 1, 1]), l('b', [2, 2, 2])], [[2, 3, 3]])], []);
  same([...Graph.cancelledCalls([l('a', [1, 1, 1]), l('b', [2, 3, 3])], [[2, 2, 2]])], ['a']);
  same([...Graph.cancelledCalls([l('a', [1, 1, 1]), l('b', [3, 3, 3])], [[1, 2, 2]])], ['a']);
  same([...Graph.cancelledCalls([l('a', [1, 2, 2]), l('b', [3, 3, 3])], [[1, 1, 1]])], []);
  // A span's time (a plain number) has no sequence: ties go as above.
  same([...Graph.cancelledCalls([l('a', [1, 1, 1]), l('b', [2, 3, 3])], [2])], ['a']);
  same([...Graph.cancelledCalls([l('a', [2, 1, 1]), l('b', [3, 3, 3])], [2])], []);
});

test('userPromptTimes: your prompts, logged or from spans, not agents\' messages, task notifications or subagents\' prompts', () => {
  const evs = [
    prompt(1, 'hi'),
    span('claude_code.interaction', { user_prompt: 'again' }, { ts: T(2) }),
    prompt(3, '<agent-message from="a1234">done</agent-message>'),
    prompt(4, '<task-notification><tool-use-id>t1</tool-use-id><status>completed</status></task-notification>'),
    prompt(5, 'for the subagent', { agent_id: X }),
    prompt(5, 'for an older subagent', { 'agent.name': 'Explore' }),
    log('api_request', { request_id: 'r1' }, { ts: T(6) }),
    log('user_prompt', { prompt_text: 'older field' }, { ts: T(7) }),
    span('claude_code.interaction', { user_prompt: '<agent-message from="a1234">x</agent-message>' }, { ts: T(8) }),
  ];
  same(Graph.userPromptTimes(evs).map(t => [].concat(t)[0]), [T(1), T(2), T(7)]);
  // A logged prompt keeps its place among the logs of its millisecond: (ts_ms, event.sequence, id).
  same(Graph.userPromptTimes([log('user_prompt', { prompt: 'hi' }, { ts: T(1), seq: 4, id: 77 }), log('user_prompt', { prompt: 'yo' }, { ts: T(2), id: 78 })]),
    [[T(1), 4, 77], [T(2), 0, 78]]);
});

// ------------------------------------------------------------------ the reported session

test('before /exit, only the last of three cancelled tries is in flight', () => {
  const s = session(app, tries());
  const l1 = l1s(s);
  assert.equal(l1['api:rb:rb1'], CANCELLED);
  assert.equal(l1['api:rb:rb2'], CANCELLED);
  assert.equal(l1['api:rb:rb3'], WAITING);
  assert.equal(s.rows.find(r => r.key === 'api:rb:rb1').cancelled, true);
  assert.equal(s.rows.find(r => r.key === 'api:rb:rb3').cancelled, false);
  const g = Graph.buildGraph(s), e = opus(g);
  same({ inflight: e.inflight, lost: e.lost, n: e.n, pl1: e.pl1, l1: e.l1, l2: e.l2 },
    { inflight: 1, lost: 2, n: 0, pl1: '⏳ 1 in flight', l1: '2 calls', l2: 'no response logged' });
  same(g.facts.lost.map(b => [b.id, b.why]), [['rb1', 'cancelled'], ['rb2', 'cancelled']]);
  same(s.models, [HAIKU, OPUS]);
});

test('after /exit, the cancelled tries keep their model icon and arrow, with no tokens or cost', () => {
  const s = session(app, [...tries(), exit(90)]);
  const l1 = l1s(s);
  assert.equal(l1['api:rb:rb1'], CANCELLED);
  assert.equal(l1['api:rb:rb2'], CANCELLED);
  assert.equal(l1['api:rb:rb3'], '∅ no response logged (the session exited)');
  // The header lists the model asked, though no call of it ended; totals are the title call's.
  same(s.models, [HAIKU, OPUS]);
  same({ cost: s.cost, tin: s.tin, tout: s.tout, apis: s.apis }, { cost: 0.0002, tin: 100, tout: 8, apis: 1 });

  const g = Graph.buildGraph(s), m = g.nodes.get('model:' + OPUS), e = opus(g);
  assert.ok(m, 'the Opus icon is drawn');
  same({ calls: m.calls, lost: m.lost, cost: m.cost, sub: m.sub, sub2: m.sub2 },
    { calls: 0, lost: 3, cost: 0, sub: '3 calls · no response logged', sub2: '' });
  assert.match(m.title, /3 calls sent, no response logged: tokens and cost unknown/);
  same({ inflight: e.inflight, lost: e.lost, n: e.n, tin: e.tin, cr: e.cr, cw: e.cw, cost: e.cost, solid: e.solid, pend: e.pend, l1: e.l1, l2: e.l2 },
    { inflight: 0, lost: 3, n: 0, tin: 0, cr: 0, cw: 0, cost: 0, solid: true, pend: 0, l1: '3 calls', l2: 'no response logged' });
  assert.match(e.title, /3 model requests sent, no response logged/);
  assert.equal(g.edges.has(`model:${OPUS}>main`), false, 'nothing came back');
  // The main icon's cost is the title call's only, and the icon lists the three calls as list rows.
  assert.equal(g.nodes.get('main').cost, 0.0002);
  same(Graph.modelCalls(m, s.rows).map(x => x.row.key), ['api:rb:rb3', 'api:rb:rb2', 'api:rb:rb1']);
  same(g.facts.lost.map(b => [b.id, b.why]), [['rb1', 'cancelled'], ['rb2', 'cancelled'], ['rb3', 'exited']]);
});

test('the flow shows the cancelled tries as thinking steps with no response, before and after /exit', () => {
  const steps = events => Flow.build(session(app, events)).root;
  const blocksOf = (node, out = []) => {
    if (node.type === 'block') out.push(node);
    else if (node.type === 'seq') node.items.forEach(x => blocksOf(x, out));
    else if (node.type === 'par') node.branches.forEach(b => blocksOf(b, out));
    return out;
  };
  const before = blocksOf(steps(tries())).filter(b => b.kind === 'model');
  same(before.map(b => [b.id, b.view.text, b.view.status]), [
    ['m:rb1', CANCELLED, 'done'],
    ['m:rb2', CANCELLED, 'done'],
    ['m:rb3', '⏳ waiting for the response…', 'running'],
  ]);
  assert.equal(before[0].view.foot, '1 call · no response logged');
  assert.match(before[0].view.detail[0], /· Opus 5\.5 · no response logged \(you sent a new prompt: likely cancelled\)$/);

  const after = blocksOf(steps([...tries(), exit(90)]));
  same(after.map(b => b.kind), ['prompt', 'model', 'prompt', 'model', 'prompt', 'model', 'end']);
  const last = after[5];
  assert.equal(last.id, 'm:rb3', 'the block keeps its id from in flight to over');
  assert.equal(last.view.text, '∅ no response logged (the session exited)');
  assert.doesNotMatch(last.view.foot, /in \/|\$/, 'no tokens or cost');
});

test('icons, arrows and blocks with answered and unanswered calls count the unanswered ones apart', () => {
  // rb1 ran beside rb2 (same place) and has no end: the session's exit ends it.
  const events = [prompt(0, 'go'), body('rb1', 1), body('rb2', 2), ...ended('rb2', 4, { input_tokens: 10, output_tokens: 5, cost_usd: 0.5 }), exit(9)];
  const g = Graph.buildGraph(session(app, events)), e = opus(g), m = g.nodes.get('model:' + OPUS);
  same({ l1: e.l1, l2: e.l2 }, { l1: '10 tok', l2: '1 call · ∅ 1 no response' });
  assert.match(e.title, /1 sent, no response logged \(cancelled, dropped, or not logged\): tokens and cost unknown/);
  same({ sub: m.sub, sub2: m.sub2 }, { sub: '1 call · $0.500', sub2: '∅ 1 no response' });
  // In the flow they follow each other and merge: the figures are the answered call's.
  const [, block] = Flow.build(session(app, events)).root.items;
  assert.equal(block.items.length, 2);
  assert.equal(block.view.foot, '2 calls · 10 in / 5 out · $0.500 · 900ms · 1 without response');
  assert.match(block.view.detail[0], /· no response logged \(the session exited\)$/);
  assert.match(block.view.detail[1], /· 10 in \/ 5 out · 900ms · done$/);
});

// ------------------------------------------------------------------ what is not a cancellation

test('parallel calls at the same place with no new prompt of yours stay in flight', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1), body('rb2', 2)]);
  same(Object.values(l1s(s)), [WAITING, WAITING]);
  assert.equal(opus(Graph.buildGraph(s)).inflight, 2);
});

test('a subagent call is not over when you send a prompt and the subagent another request', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1, { agent_id: X }), prompt(5, 'and also'), body('rb2', 6, { agent_id: X, n: 4 })]);
  same(Object.values(l1s(s)), [WAITING, WAITING]);
  assert.equal(Graph.buildGraph(s).edges.get(`agent:${X}>model:${OPUS}`).inflight, 2);
});

test('a message from another agent or a task notification is not your prompt', () => {
  for (const text of ['<agent-message from="a1234">done</agent-message>',
    '<task-notification><tool-use-id>t9</tool-use-id><status>completed</status></task-notification>']) {
    const s = session(app, [prompt(0, 'go'), body('rb1', 1), prompt(5, text), body('rb2', 6)]);
    same(Object.values(l1s(s)), [WAITING, WAITING], text);
    assert.equal(opus(Graph.buildGraph(s)).inflight, 2, text);
  }
});

test('a prompt of a subagent named only by its type (agent.name, older Claude Code) is not your prompt', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1), prompt(5, 'for the subagent', { 'agent.name': 'Explore' }), body('rb2', 6)]);
  same(Object.values(l1s(s)), [WAITING, WAITING]);
  assert.equal(opus(Graph.buildGraph(s)).inflight, 2);
});

test('logs of one millisecond keep their order: a request logged just before your prompt was sent before it', () => {
  // Claude Code orders the logs of one millisecond by event.sequence; the inspector stores them in that order.
  const at = (ts, seq) => ({ ts: T(ts), seq });
  const req = (rb, ts, seq) => log('api_request_body', { request_body_id: rb, query_source: 'repl_main_thread', model: OPUS },
    { ...at(ts, seq), summary: { model: OPUS, n_messages: 2, thread: 'create', fingerprint: 'f-' + rb } });
  const you = (ts, seq) => log('user_prompt', { 'prompt.id': 'p' + seq, prompt: 'again' }, at(ts, seq));
  // rb2 went out in your prompt's millisecond, but before it: nothing followed your prompt yet.
  const before = session(app, [you(0, 1), req('rb1', 1, 2), req('rb2', 5, 3), you(5, 4)]);
  same(Object.values(l1s(before)), [WAITING, WAITING]);
  assert.equal(opus(Graph.buildGraph(before)).inflight, 2);
  // Sent after it in the same millisecond, it follows your prompt.
  const after = session(app, [you(0, 1), req('rb1', 1, 2), you(5, 3), req('rb2', 5, 4)]);
  same(l1s(after), { 'api:rb:rb1': CANCELLED, 'api:rb:rb2': WAITING });
  assert.equal(opus(Graph.buildGraph(after)).inflight, 1);
  // A prompt logged after the call in the call's own millisecond came after it.
  const same_ms = session(app, [you(0, 1), req('rb1', 1, 2), you(1, 3), req('rb2', 6, 4)]);
  same(l1s(same_ms), { 'api:rb:rb1': CANCELLED, 'api:rb:rb2': WAITING });
});

test('a prompt known only from its interaction span counts as yours', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1), span('claude_code.interaction', { 'prompt.id': 'p9', user_prompt: 'again' }, { ts: T(5) }), body('rb2', 6)]);
  assert.equal(l1s(s)['api:rb:rb1'], CANCELLED);
  assert.equal(opus(Graph.buildGraph(s)).inflight, 1);
});

test('a call that logs its end later is shown as ended, not cancelled', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1), prompt(5, 'next'), body('rb2', 6, { n: 4 }),
    ...ended('rb1', 7, { input_tokens: 10, output_tokens: 2, cost_usd: 0.1 })]);
  const r = s.rows.find(x => x.key === 'api:rb:rb1');
  assert.equal(r.cancelled, false);
  assert.equal(r.view.l1, 'done');
  const e = opus(Graph.buildGraph(s));
  same({ n: e.n, lost: e.lost, inflight: e.inflight }, { n: 1, lost: 0, inflight: 1 });
});

test('a cancelled call says so, also when a later call that ended moved past it', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1), prompt(5, 'next'), body('rb2', 6, { n: 4 }), ...ended('rb2', 7)]);
  assert.equal(l1s(s)['api:rb:rb1'], CANCELLED);
  same(Graph.buildGraph(s).facts.lost.map(b => b.why), ['cancelled']);
});

test('a new prompt without a later request of the same query source leaves the call in flight', () => {
  const s = session(app, [prompt(0, 'go'), body('rb1', 1), prompt(5, 'next'), body('rbt', 6, { q: 'generate_session_title', model: HAIKU, n: 1 })]);
  assert.equal(l1s(s)['api:rb:rb1'], WAITING);
  assert.equal(opus(Graph.buildGraph(s)).inflight, 1);
  // Nor does a prompt alone.
  const alone = session(app, [prompt(0, 'go'), body('rb1', 1), prompt(5, 'next')]);
  assert.equal(l1s(alone)['api:rb:rb1'], WAITING);
});

// ------------------------------------------------------------------ a call's details

test('a cancelled call\'s details say why it shows no response, and what is unknown', () => {
  const dom = fakeDom(), dapp = load({ now: NOW, dom });
  const s = session(dapp, tries());
  const box = r => dapp.overviewTab(r, r.events);
  const callout = box(s.rows.find(r => r.key === 'api:rb:rb1')).findAll('callout')[0];
  assert.ok(callout?.classList.contains('cancelled'));
  assert.match(callout.textContent, /likely cancelled/);
  assert.match(callout.textContent, /Claude Code logs nothing when you cancel a request \(Esc\) before its reply arrives/);
  assert.match(callout.textContent, /tokens and cost are unknown/);
  assert.equal(box(s.rows.find(r => r.key === 'api:rb:rb3')).findAll('callout').length, 0, 'the call still in flight has none');
});

// ------------------------------------------------------------------ any call that is over without an end

test('a sent request that never ended draws its model\'s icon, also when a time window or a retry retired it', () => {
  // Sent long ago and never ended.
  const old = Graph.buildGraph(session(app, [log('api_request_body', { request_body_id: 'old', model: 'gone' }, { ts: NOW - 3600e3 })]));
  same({ sub: old.nodes.get('model:gone').sub, l2: old.edges.get('main>model:gone').l2 }, { sub: '1 call · no response logged', l2: 'no response logged' });
  assert.equal(old.facts.lost[0].reason, 'not within 10 minutes');
  // An earlier attempt of a request sent again: one in flight, one over.
  const retry = n => log('api_request_body', { request_body_id: 'r' + n, model: 'm' }, { ts: T(n), summary: { model: 'm', fingerprint: 'same' } });
  const g = Graph.buildGraph(session(app, [retry(1), retry(2)]));
  same({ inflight: g.edges.get('main>model:m').inflight, lost: g.edges.get('main>model:m').lost }, { inflight: 1, lost: 1 });
  assert.equal(g.facts.lost[0].why, 'retried');
  // A prompt suggestion dropped when you sent a prompt went to its model too.
  const sug = Graph.buildGraph(session(app, [body('rbs', 1, { q: 'prompt_suggestion', model: HAIKU }), prompt(5, 'next')]));
  same({ lost: sug.edges.get('main>model:' + HAIKU).lost, why: sug.facts.lost[0].why }, { lost: 1, why: 'dropped' });
  // A Codex request a later one interrupted keeps its own rule and words.
  assert.equal(Graph.NO_RESPONSE.interrupted, 'interrupted: its thread sent a new request');
});
