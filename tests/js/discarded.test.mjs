// Responses Claude Code discarded: a call that logged a normal end, but whose response the next
// request of its agent (same query source) left out of the conversation. Claude Code 2.1.337 logs
// no api_error when a stream is cut off mid-response (the Mac went to sleep, say): it logs
// api_request with cost and tokens, a response body holding what arrived, shows the user an API
// error and later sends the conversation again without that response.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const app = load({ now: NOW });
const { Graph } = app;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), expected);
const T = s => NOW - 600_000 + s * 1000;
beforeEach(reset);

const MAIN_Q = 'repl_main_thread';
const LINE = '⚠ response discarded: the next request went on without it (likely a stream cut off mid-response: Claude Code then shows an API error or retries)';

// Request and response bodies with the summaries the server computes (src/model.rs): content keys
// stand for the hashed tool ids, thinking signatures and texts of the messages.
const req = (rb, ts, { thread = 'continue', prev = null, keys = [], anchor = [], n = keys.length, agent, qsrc = MAIN_Q } = {}) =>
  log('api_request_body', { request_body_id: rb, model: 'm', query_source: qsrc, ...(agent ? { agent_id: agent } : {}) },
    { ts, summary: { model: 'm', thread, previous_message_id: prev, n_messages: n, keys, anchor, fingerprint: 'f' + rb } });
const resp = (rb, ts, msg, keys, { stop = 'end_turn', text = '', blocks = ['thinking'], agent, qsrc = MAIN_Q } = {}) =>
  log('api_response_body', { request_body_id: rb, request_id: 'rq-' + rb, model: 'm', query_source: qsrc, ...(agent ? { agent_id: agent } : {}) },
    { ts, summary: { id: msg, model: 'm', stop_reason: stop, text, tool_uses: [], block_types: blocks, keys, usage: { output_tokens: 8 } } });
const done = (rb, ts, { agent, qsrc = MAIN_Q, cost = '0.11' } = {}) =>
  log('api_request', { request_id: 'rq-' + rb, model: 'm', query_source: qsrc, cost_usd: cost, input_tokens: 2, output_tokens: 8, duration_ms: 1000, ...(agent ? { agent_id: agent } : {}) }, { ts });
const call = (rb, sent, ended, msg, rqOpts, rsKeys, rsOpts = {}) =>
  [req(rb, sent, rqOpts), resp(rb, ended, msg, rsKeys, rsOpts), done(rb, ended, rsOpts)];
const prompt = (ts, text) => log('user_prompt', { prompt: text }, { ts });

// The captured sequence: a continue chain, a call whose stream was cut off after its thinking
// block, the user's "retry", and a new thread holding the whole conversation except that response.
const captured = () => [
  prompt(T(1), 'do it'),
  ...call('rb1', T(2), T(3), 'msg_1', { thread: 'create', keys: ['u:do it'], anchor: ['u:do it'] }, ['s:1', 't:tu1'], { stop: 'tool_use' }),
  ...call('rb2', T(4), T(9), 'msg_2', { prev: 'msg_1', keys: ['r:tu1'], anchor: ['r:tu1'] }, ['s:2']),
  prompt(T(20), 'retry'),
  ...call('rb3', T(21), T(25), 'msg_3', { thread: 'create', keys: ['u:do it', 's:1', 't:tu1', 'r:tu1', 'u:retry'], anchor: ['u:retry'] }, ['s:3', 'x:ok'], { text: 'ok' }),
];
const row = (s, rb) => s.rows.find(r => r.key === 'api:rb:' + rb);

// ------------------------------------------------------------------ list rows

test('regression: a response the next request left out shows as discarded, not as a normal end', () => {
  const s = session(app, captured());
  const v = row(s, 'rb2').view;
  assert.equal(v.badge, 'discarded');
  assert.equal(v.cls, 'b-discarded');
  assert.equal(v.l1, LINE);
  assert.equal(row(s, 'rb2').discardedBy, 'api:rb:rb3');
  // Its cost and tokens still count: the call was billed.
  assert.equal(v.cost, 0.11);
  assert.equal(s.cost.toFixed(2), '0.33');
  assert.equal(s.apis, 3);
  // The calls whose responses the conversation kept are untouched.
  for (const rb of ['rb1', 'rb3']) { assert.equal(row(s, rb).view.badge, 'api'); assert.equal(row(s, rb).discardedBy, null); }
  assert.equal(s.discarded, 1);
});

test('a retry Claude Code sends by itself, with no prompt, is a discard too', () => {
  // Seen in a subagent: a thinking-only response after a long stall, then at once a new thread with
  // the conversation and a request to write "the complete response again".
  const X = 'a1111111111111111';
  const s = session(app, [
    ...call('rb1', T(1), T(2), 'msg_1', { thread: 'create', keys: ['u:fetch'], anchor: ['u:fetch'], agent: X }, ['t:a', 't:b'], { agent: X, stop: 'tool_use' }),
    ...call('rb2', T(3), T(190), 'msg_2', { prev: 'msg_1', keys: ['r:a', 'r:b'], anchor: ['r:a', 'r:b'], agent: X }, ['s:2'], { agent: X }),
    ...call('rb3', T(190.05), T(200), 'msg_3', { thread: 'create', keys: ['u:fetch', 't:a', 't:b', 'r:a', 'r:b', 'u:cut off, write it again'], anchor: ['r:a', 'r:b'], agent: X }, ['s:3', 'x:done'], { agent: X }),
  ]);
  assert.equal(row(s, 'rb2').view.badge, 'discarded');
  assert.equal(s.discarded, 1);
});

test('the partial response stays in the row: tool calls and text follow the explanation', () => {
  const events = captured();
  const i = events.findIndex(e => e.name === 'api_response_body' && e.attrs.request_body_id === 'rb2');
  events[i].summary.text = 'half an ans';
  events[i].summary.tool_uses = [{ name: 'Bash', id: 'tu9' }];
  assert.equal(row(session(app, events), 'rb2').view.l1, `${LINE}  → Bash  half an ans`);
});

test('a discarded call is found by the filter word "discarded"', () => {
  const s = session(app, captured());
  app.S.q = 'discarded';
  same(s.rows.filter(app.rowVisible).map(r => r.key), ['api:rb:rb2']);
  app.S.q = '';
});

test('a refusal or an api error keeps its own badge: they already say the call went wrong', () => {
  const events = captured();
  events.push(log('api_refusal', { request_body_id: 'rb2', request_id: 'rq-rb2', model: 'm' }, { ts: T(9) }));
  const v = row(session(app, events), 'rb2').view;
  assert.equal(v.badge, 'refused');
  assert.equal(v.discarded, true);
});

test('the call is flagged live, once the follow-up request arrives', () => {
  const events = captured();
  const before = events.filter(e => e.ts_ms < T(21));
  assert.equal(row(session(app, before), 'rb2').view.badge, 'api');
  // The follow-up request is enough: its response has not arrived yet.
  assert.equal(row(session(app, events.filter(e => e.ts_ms <= T(21))), 'rb2').view.badge, 'discarded');
});

test('the overview names the request that left the response out', async () => {
  const dom = fakeDom();
  const dapp = load({ now: NOW, dom });
  const s = session(dapp, captured());
  const r = row(s, 'rb2');
  const det = dom.document.createElement('div');
  dapp.S.openRows.add(s.id + '|' + r.key);
  dapp.renderRows(s, det, s.rows);
  const box = det.findAll('row').find(e => e.classList.contains('k-discarded'));
  assert.ok(box, 'the discarded row has its edge class');
  await new Promise(res => setImmediate(res));
  const call = box.findAll('callout')[0];
  assert.ok(call.classList.contains('discarded'));
  assert.match(call.textContent, /Claude Code discarded this response/);
  assert.match(call.textContent, /left out by.*rb3/);
});

// ------------------------------------------------------------------ the rule (Graph.discardedCalls)

// Items as the list and the graph pass them: one per request body.
const item = (id, sent, end, rq, rs, extra = {}) => ({ id, who: '', qsrc: MAIN_Q, sent, end, req: rq, resp: rs, ...extra });
const R = (o = {}) => ({ thread: 'continue', previous_message_id: null, keys: [], anchor: [], ...o });
const judge = (items, compactions) => plain(Object.fromEntries(Graph.discardedCalls(items, compactions)));
// The main thread is a conversation: a request of it has built on an earlier response of it.
const seed = [item('p0', 0, 0.2, R(), { id: 'msg_p0', keys: ['s:p0'] }), item('p1', 0.3, null, R({ previous_message_id: 'msg_p0' }), null)];
const discarded = (items, compactions) => judge([...seed, ...items], compactions);

test('side calls whose responses never join a conversation of their own are never judged', () => {
  // Prompt suggestions: each drafts from the main conversation anew, never from an earlier suggestion.
  const sug = (id, sent, end, msg) => item(id, sent, end, R({ thread: 'create', keys: ['u:main', 'x:main reply'], anchor: ['u:main'] }), { id: msg, keys: ['x:' + id] }, { qsrc: 'prompt_suggestion' });
  same(judge([sug('s1', 1, 2, 'msg_1'), sug('s2', 3, 4, 'msg_2'), sug('s3', 5, 6, 'msg_3')]), {});
  // Once one request kept an earlier response (here by holding its keys), the calls are judged.
  const kept = item('s4', 7, 8, R({ thread: 'create', keys: ['u:main', 'x:s3'] }), null, { qsrc: 'prompt_suggestion' });
  same(judge([sug('s1', 1, 2, 'msg_1'), sug('s2', 3, 4, 'msg_2'), sug('s3', 5, 6, 'msg_3'), kept]), { s1: 's2', s2: 's3' });
});

test('case (a): a continue request that builds on an earlier message than the response', () => {
  same(discarded([
    item('c', 1, 5, R({ previous_message_id: 'msg_p', anchor: ['r:t1'], keys: ['r:t1'] }), { id: 'msg_m', keys: ['s:m'] }),
    item('n', 6, 8, R({ previous_message_id: 'msg_p', keys: ['r:t1', 'u:retry'] }), { id: 'msg_n', keys: ['s:n'] }),
  ]), { c: 'n' });
});

test('case (b): a new thread that holds the call\'s last message but not its response', () => {
  same(discarded([
    item('c', 1, 5, R({ anchor: ['r:t1'], keys: ['r:t1'] }), { id: 'msg_m', keys: ['s:m', 't:m'] }),
    item('n', 6, 8, R({ thread: 'create', keys: ['u:a', 'r:t1', 'u:retry'] }), { id: 'msg_n', keys: [] }),
  ]), { c: 'n' });
});

test('a request that builds on the response, or holds any part of it, kept it', () => {
  const c = item('c', 1, 5, R({ anchor: ['r:t1'], keys: ['r:t1'] }), { id: 'msg_m', keys: ['s:m', 't:m'] });
  same(discarded([c, item('n', 6, 8, R({ previous_message_id: 'msg_m', keys: ['r:t1'] }), null)]), {});
  same(discarded([c, item('n', 6, 8, R({ thread: 'create', keys: ['r:t1', 't:m'] }), null)]), {});
  // An anchor of several tool results must be there whole.
  const two = item('c', 1, 5, R({ anchor: ['r:t1', 'r:t2'] }), { id: 'msg_m', keys: ['s:m'] });
  same(discarded([two, item('n', 6, 8, R({ thread: 'create', keys: ['r:t1'] }), null)]), {});
  same(discarded([two, item('n', 6, 8, R({ thread: 'create', keys: ['r:t2', 'r:t1'] }), null)]), { c: 'n' });
});

test('compaction: a summarized new thread loses the tool ids, and a compaction in between excuses any', () => {
  const c = item('c', 1, 5, R({ anchor: ['u:prompt'], keys: ['u:prompt'] }), { id: 'msg_m', keys: ['t:m'] });
  // The summary turned the conversation into text: the call's last message is not there verbatim.
  const summarized = item('n', 9, 12, R({ thread: 'create', keys: ['u:summary…', 'x:last reply', 'u:next'] }), null);
  same(discarded([c, summarized]), {});
  // Even when it is (the prompt kept verbatim), a compaction between the two excuses it.
  const verbatim = item('n', 9, 12, R({ thread: 'create', keys: ['u:summary…', 'u:prompt', 'u:next'] }), null);
  same(discarded([c, verbatim]), { c: 'n' });
  same(discarded([c, verbatim], [{ ts: 7, who: '' }]), {});
  // The compaction must lie between the call's end and the next request, and be the same agent's.
  same(discarded([c, verbatim], [{ ts: 4, who: '' }]), { c: 'n' });
  same(discarded([c, verbatim], [{ ts: 10, who: '' }]), { c: 'n' });
  same(discarded([c, verbatim], [{ ts: 7, who: 'a1' }]), { c: 'n' });
});

test('only the first request the agent sends after the call ended counts', () => {
  const c = item('c', 1, 5, R({ anchor: ['r:t1'] }), { id: 'msg_m', keys: ['s:m'] });
  // A parallel call sent before c ended is not its follow-up; the first one sent after is.
  const parallel = item('p', 3, 9, R({ thread: 'create', keys: ['r:t1'] }), null);
  const next = item('n', 6, 8, R({ previous_message_id: 'msg_m' }), null);
  const later = item('l', 20, 21, R({ thread: 'create', keys: ['r:t1'] }), null);
  same(discarded([later, next, parallel, c]), {});
});

test('other agents, query sources and sessions never judge a call', () => {
  const c = item('c', 1, 5, R({ anchor: ['r:t1'] }), { id: 'msg_m', keys: ['s:m'] });
  const n = extra => item('n', 6, 8, R({ thread: 'create', keys: ['r:t1'] }), null, extra);
  same(discarded([c, n({ who: 'a1' })]), {});
  same(discarded([c, n({ qsrc: 'compact' })]), {});
  same(discarded([c, n({ qsrc: 'prompt_suggestion' })]), {});
  same(discarded([c, n({})]), { c: 'n' });
});

test('a call is not judged without what the rule needs', () => {
  const ok = { id: 'msg_m', keys: ['s:m'] };
  const next = item('n', 6, 8, R({ thread: 'create', keys: ['r:t1'] }), null);
  // The last call of a session: nothing follows yet.
  same(discarded([item('c', 1, 5, R({ anchor: ['r:t1'] }), ok)]), {});
  // No end, no response body, a response with no content (or saved before keys existed).
  same(discarded([item('c', 1, null, R({ anchor: ['r:t1'] }), ok), next]), {});
  same(discarded([item('c', 1, 5, R({ anchor: ['r:t1'] }), null), next]), {});
  same(discarded([item('c', 1, 5, R({ anchor: ['r:t1'] }), { id: 'msg_m', keys: [] }), next]), {});
  same(discarded([item('c', 1, 5, R({ anchor: ['r:t1'] }), { id: 'msg_m' }), next]), {});
  same(discarded([item('c', 1, 5, R({ anchor: ['r:t1'] }), { keys: ['s:m'] }), next]), {});
  // A request saved before anchors and keys existed, on either side.
  same(discarded([item('c', 1, 5, { previous_message_id: 'msg_p' }, ok), next]), {});
  same(discarded([item('c', 1, 5, R({ anchor: [] }), ok), next]), {});
  same(discarded([item('c', 1, 5, R({ anchor: ['r:t1'] }), ok), item('n', 6, 8, { previous_message_id: 'msg_p' }, null)]), {});
  same(discarded([item('c', 1, 5, R({ anchor: ['r:t1'] }), ok), item('n', null, 8, R({ thread: 'create', keys: ['r:t1'] }), null)]), {});
});

test('review: a follow-up of an unknown thread type is not judged; one without a thread resends everything', () => {
  const c = item('c', 1, 5, R({ anchor: ['r:t1'] }), { id: 'msg_m', keys: ['s:m'] });
  const n = thread => item('n', 6, 8, R({ thread, keys: ['r:t1'] }), null);
  same(discarded([c, n('fork')]), {});
  // A request without a thread is a plain Messages API request: it sends the whole conversation.
  same(discarded([c, n(null)]), { c: 'n' });
  same(discarded([c, n(undefined)]), { c: 'n' });
  same(discarded([c, n('create')]), { c: 'n' });
  same(discarded([c, n('continue')]), { c: 'n' });
});

test('review: times are compared in log order, so a follow-up in the same millisecond counts', () => {
  // [ts_ms, event.sequence, id], as the list orders logs.
  const c = item('c', [1, 1, 1], [5, 2, 2], R({ anchor: ['r:t1'] }), { id: 'msg_m', keys: ['s:m'] });
  const n = sent => item('n', sent, [8, 9, 9], R({ thread: 'create', keys: ['r:t1'] }), null);
  same(discarded([c, n([5, 3, 3])]), { c: 'n' });
  // Sent in the same millisecond but before the response ended: not its follow-up.
  same(discarded([c, n([5, 1, 3])]), {});
  // A compaction logged between the two in the same millisecond excuses it; one before the end does not.
  same(discarded([c, n([5, 4, 4])], [{ ts: [5, 3, 3], who: '' }]), {});
  same(discarded([c, n([5, 4, 4])], [{ ts: [5, 1, 3], who: '' }]), { c: 'n' });
});

test('review: times that tie, or mix plain numbers with log positions, keep their order', () => {
  const c = item('c', [1, 1, 1], [5, 2, 2], R({ anchor: ['r:t1'] }), { id: 'msg_m', keys: ['s:m'] });
  const twin = item('t', [1, 1, 1], null, R(), null);   // sent at the very same position as c
  const n = item('n', [6, 1, 1], [8, 1, 1], R({ thread: 'create', keys: ['r:t1'] }), null);
  same(discarded([c, twin, n]), { c: 'n' });
  // A compaction at 6 ms (a plain number) comes before the request logged later in that millisecond.
  same(discarded([c, twin, n], [{ ts: 6, who: '' }]), {});
  // One at 5 ms comes before the response logged later in that millisecond: it excuses nothing.
  same(discarded([c, twin, n], [{ ts: 5, who: '' }]), { c: 'n' });
  // A call that ended at 5 ms (a plain number) is followed by a request logged in that millisecond.
  const plainEnd = item('c', 1, 5, R({ anchor: ['r:t1'] }), { id: 'msg_m', keys: ['s:m'] });
  same(discarded([plainEnd, item('n', [5, 1, 1], 8, R({ thread: 'create', keys: ['r:t1'] }), null)]), { c: 'n' });
  // Events without attributes are skipped.
  same(plain(Object.fromEntries(Graph.discardedBodies([{ kind: 'log', name: 'x', ts_ms: 1, id: 1 }, { kind: 'span', name: 'y', ts_ms: 2, id: 2 }]))), {});
});

test('review: a response body and the next request in the same millisecond, in a session', () => {
  const at = (ev, seq) => ({ ...ev, seq });
  const [q2, r2, d2] = call('rb2', T(4), T(9), 'msg_2', { prev: 'msg_1', keys: ['r:tu1'], anchor: ['r:tu1'] }, ['s:2']);
  const [q3, r3, d3] = call('rb3', T(9), T(12), 'msg_3', { thread: 'create', keys: ['u:do it', 's:1', 't:tu1', 'r:tu1'], anchor: ['r:tu1'] }, ['x:ok']);
  const events = [...captured().slice(0, 4), at(q2, 10), at(r2, 11), at(d2, 12), at(q3, 13), at(r3, 14), at(d3, 15)];
  assert.equal(row(session(app, events), 'rb2').discardedBy, 'api:rb:rb3');
});

test('review: the caller comes from the whole request when a body does not name it', () => {
  // Bodies without agent_id: the subagent's api_request (same request) names it.
  const X = 'a1111111111111111';
  const sub = (rb, sent, ended, msg, rq, keys, rs = {}) => {
    const [q, r, d] = call(rb, sent, ended, msg, rq, keys, rs);
    return [q, r, { ...d, attrs: { ...d.attrs, agent_id: 'aexplore-1111111111111111' } }];
  };
  const events = [
    ...sub('x0', T(1), T(2), 'msg_x0', { thread: 'create', keys: ['u:task'], anchor: ['u:task'] }, ['t:a'], { stop: 'tool_use' }),
    ...sub('x1', T(3), T(5), 'msg_x1', { prev: 'msg_x0', keys: ['r:a'], anchor: ['r:a'] }, ['s:x1']),
    // The main agent's own call in between holds the subagent's tool result id by chance.
    ...call('m1', T(6), T(7), 'msg_m1', { thread: 'create', keys: ['r:a'], anchor: ['u:main'] }, ['x:m']),
    ...sub('x2', T(8), T(9), 'msg_x2', { thread: 'create', keys: ['u:task', 't:a', 'r:a', 'u:again'], anchor: ['u:again'] }, ['x:done']),
  ];
  const s = session(app, events);
  assert.equal(row(s, 'x1').discardedBy, 'api:rb:x2');
  assert.equal(row(s, 'm1').discardedBy, null);
  assert.equal(s.discarded, 1);
});

// ------------------------------------------------------------------ in the session

test('a rewind to an earlier prompt drops later responses but is not flagged', () => {
  // The user rewinds to before "do it": the new thread holds neither rb2's tool results nor its response.
  const events = captured().filter(e => e.ts_ms < T(20));
  events.push(prompt(T(20), 'something else'),
    ...call('rb3', T(21), T(25), 'msg_3', { thread: 'create', keys: ['u:something else'], anchor: ['u:something else'] }, ['x:fine']));
  assert.equal(session(app, events).discarded, 0);
});

test('a compaction in the same session is not a discard', () => {
  // The capture of a manual /compact: the compact call (its own query source, no thread), the
  // compaction event, then a new thread that turned the tool calls into text.
  const events = [
    prompt(T(1), 'read it'),
    ...call('rb1', T(2), T(3), 'msg_1', { thread: 'create', keys: ['u:read it'], anchor: ['u:read it'] }, ['t:tu1'], { stop: 'tool_use' }),
    ...call('rb2', T(4), T(5), 'msg_2', { prev: 'msg_1', keys: ['r:tu1'], anchor: ['r:tu1'] }, ['s:2', 'x:reversed']),
    log('user_prompt', { prompt: '/compact', command_name: 'compact' }, { ts: T(10) }),
    ...call('rb3', T(11), T(14), 'msg_3', { thread: null, keys: ['u:read it', 't:tu1', 'r:tu1', 'u:summarize'], anchor: ['u:summarize'], qsrc: 'compact' }, ['x:summary'], { qsrc: 'compact' }),
    log('compaction', { trigger: 'manual', pre_tokens: '4176', post_tokens: '3539' }, { ts: T(15) }),
    prompt(T(20), 'again'),
    ...call('rb4', T(21), T(24), 'msg_4', { thread: 'create', keys: ['u:summary', 's:2', 'x:reversed', 'u:again'], anchor: ['u:again'] }, ['x:3 words']),
  ];
  const s = session(app, events);
  assert.equal(s.discarded, 0);
  assert.equal(row(s, 'rb2').view.badge, 'api');
});

test('a subagent is judged by its own next request only', () => {
  const X = 'a1111111111111111';
  const events = [
    ...call('rb0', T(0), T(0.5), 'msg_0', { thread: 'create', keys: ['u:task'], anchor: ['u:task'], agent: X }, ['t:tu1'], { agent: X, stop: 'tool_use' }),
    ...call('rb1', T(1), T(3), 'msg_1', { prev: 'msg_0', keys: ['r:tu1'], anchor: ['r:tu1'], agent: X }, ['s:1'], { agent: X }),
    // The main agent's next request knows nothing of the subagent's conversation.
    ...call('rb2', T(4), T(5), 'msg_2', { thread: 'create', keys: ['r:tu1'], anchor: ['u:x'] }, ['x:y']),
  ];
  assert.equal(session(app, events).discarded, 0);
  events.push(...call('rb3', T(6), T(7), 'msg_3', { thread: 'create', keys: ['r:tu1', 'u:retry'], anchor: ['u:retry'], agent: 'acompact-1111111111111111' }, ['x:z'], { agent: X }));
  // The labeled span id of the same agent counts as that agent.
  assert.equal(row(session(app, events), 'rb1').discardedBy, 'api:rb:rb3');
});

test('summaries saved before this version are never flagged', () => {
  const old = captured().map(e => {
    if (!e.summary) return e;
    const { keys, anchor, thread, ...rest } = e.summary;
    return { ...e, summary: rest };
  });
  assert.equal(session(app, old).discarded, 0);
});

// ------------------------------------------------------------------ the visual view

test('the model icon counts discarded calls apart from errors and lists them', () => {
  const dom = fakeDom();
  const dapp = load({ now: NOW, dom });
  const s = session(dapp, captured());
  const g = dapp.Graph.buildGraph(s);
  const m = g.nodes.get('model:m');
  assert.equal(m.discards, 1);
  assert.equal(m.fails, 0);
  assert.equal(m.calls, 3);
  assert.match(m.sub2, /⚠ 1 discarded/);
  assert.match(m.title, /1 discarded \(Claude Code left the response out of the conversation\)/);
  const e = g.edges.get('main>model:m');
  assert.equal(e.discards, 1);
  assert.match(e.l2, /⚠ 1 discarded/);
  assert.match(e.title, /1 discarded/);
  assert.ok(e.sig.endsWith(':1'));
  // The model panel lists the call with its row's badge.
  const list = dapp.Graph.modelCallList(m, s.rows).filter(Boolean);
  const badges = list.flatMap(x => x.findAll('badge')).map(b => b.textContent);
  assert.ok(badges.includes('discarded'));
});
