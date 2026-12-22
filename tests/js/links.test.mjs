// Links between the rows of a session in the list (assets/index.html: linkRows, linkCell,
// jumpToRow): which model call asked for a tool, which call its result went back in, the prompt
// that started a turn, the Agent call that started a subagent, and how the list shows them (tags
// in the call column, a coloured edge, tags that jump).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const T = s => NOW - 60_000 + s * 100;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected, ...msg) => assert.deepStrictEqual(plain(actual), expected, ...msg);
beforeEach(reset);

// The key the server lists in a request summary's anchor for the result of tool call toolu_1
// (`tool_result_key` in src/model.rs, checked there with this value).
const KEY_TOOLU_1 = '97f6b6efe94fdc36';
const SUB = 'a1111111111111111';

// One Claude Code model call: its request body (anchor: what its last user message sent), its
// response body (the tools it asked for) and its api_request.
function call(ts, rb, rq, { anchor = ['u0'], tools = [], pid = 'p1', attrs = {}, fp = 'fp-' + rb, qsrc = 'repl_main_thread' } = {}) {
  const a = { 'prompt.id': pid, query_source: qsrc, model: 'claude-opus-5-5', ...attrs };
  return [
    log('api_request_body', { request_body_id: rb, ...a }, { ts: T(ts), summary: { n_messages: 1, anchor, fingerprint: fp, keys: anchor } }),
    log('api_response_body', { request_body_id: rb, request_id: rq, ...a }, { ts: T(ts + 1), summary: { tool_uses: tools.map(([name, id]) => ({ name, id })), text: 'ok' } }),
    log('api_request', { request_id: rq, cost_usd: '0.1', input_tokens: 1, output_tokens: 1, ...a }, { ts: T(ts + 1) }),
  ];
}
const tool = (ts, id, rq, { name = 'Bash', pid = 'p1', attrs = {} } = {}) => [
  log('tool_decision', { tool_use_id: id, request_id: rq, tool_name: name, decision: 'accept', source: 'config', 'prompt.id': pid, ...attrs }, { ts: T(ts) }),
  log('tool_result', { tool_use_id: id, request_id: rq, tool_name: name, success: 'true', 'prompt.id': pid, ...attrs }, { ts: T(ts + 1) }),
];
const prompt = (ts, text, pid = 'p1', attrs = {}) => log('user_prompt', { prompt: text, 'prompt.id': pid, ...attrs }, { ts: T(ts) });

// A prompt, a call that asks for Bash, the Bash call, and the call that sent its result back.
const loop = () => [
  prompt(0, 'list the files'),
  ...call(1, 'rb1', 'rq1', { tools: [['Bash', 'toolu_1']] }),
  ...tool(3, 'toolu_1', 'rq1'),
  ...call(5, 'rb2', 'rq2', { anchor: [KEY_TOOLU_1] }),
];

function linked(app, events) {
  const s = session(app, events);
  app.linkRows(s);
  return s;
}
const row = (s, key) => s.rows.find(r => r.key === key);
const links = s => Object.fromEntries(s.rows.map(r => [r.key, plain(r.link)]));

// ------------------------------------------------------------------ the model

test('each model call gets a tag; a tool names the call that asked for it and the call its result went back in', () => {
  const app = load({ now: NOW });
  const s = linked(app, loop());
  same(s.rows.map(r => r.key), ['ev:1', 'api:rb:rb1', 'tool:toolu_1', 'api:rb:rb2']);
  same(links(s), {
    'ev:1': { calls: [1, 2, 2] },
    'api:rb:rb1': { tag: 1 },
    'tool:toolu_1': { from: 1, to: 2 },
    'api:rb:rb2': { tag: 2 },
  });
  same([...s.tagKeys], [[1, 'api:rb:rb1'], [2, 'api:rb:rb2']]);
});

test('without a request_id on its events, a tool is asked for by the response body that lists its id', () => {
  const app = load({ now: NOW });
  const s = linked(app, [
    ...call(1, 'rb1', 'rq1', { tools: [['Read', 'toolu_9']] }),
    // Claude Code before 2.1.310 logs no request_id on tool events; a span-only tool has none either.
    span('claude_code.tool', { tool_use_id: 'toolu_9', tool_name: 'Read' }, { ts: T(3), end: T(4) }),
  ]);
  same(row(s, 'tool:toolu_9').link, { from: 1 });
});

test('a tool whose call or result request was not logged names only what was', () => {
  const app = load({ now: NOW });
  const s = linked(app, [...tool(3, 'toolu_1', 'rq-unknown'), ...call(5, 'rb2', 'rq2', { anchor: ['other'] })]);
  same(row(s, 'tool:toolu_1').link, {});
});

test('a result sent again with a resent request names the request that got an answer, and the first names the resend', () => {
  const app = load({ now: NOW });
  const s = linked(app, [
    prompt(0, 'go'),
    ...call(1, 'rb1', 'rq1', { tools: [['Bash', 'toolu_1']] }),
    ...tool(3, 'toolu_1', 'rq1'),
    // Claude Code 2.1.340: a stream that failed before anything arrived logs no end, and the
    // identical request goes out again.
    log('api_request_body', { request_body_id: 'rb2', query_source: 'repl_main_thread', 'prompt.id': 'p1' }, { ts: T(5), summary: { anchor: [KEY_TOOLU_1], fingerprint: 'same' } }),
    ...call(7, 'rb3', 'rq3', { anchor: [KEY_TOOLU_1], fp: 'same' }),
  ]);
  assert.equal(row(s, 'api:rb:rb2').retried, true);
  same(row(s, 'tool:toolu_1').link, { from: 1, to: 3 });
  same(row(s, 'api:rb:rb2').link, { tag: 2, again: 3 });
});

test('a model call of nothing but minor events gets no tag, and the numbers stay dense', () => {
  const app = load({ now: NOW });
  const s = linked(app, loop());
  for (const e of row(s, 'api:rb:rb1').events) e.minor = true;
  app.linkRows(s);
  assert.equal(row(s, 'api:rb:rb1').link.tag, undefined);
  assert.equal(row(s, 'api:rb:rb2').link.tag, 1);
  same(row(s, 'tool:toolu_1').link, { to: 1 });
});

test('a Codex tool\'s result goes back in the next request of its thread', () => {
  const app = load({ now: NOW });
  const cx = (name, attrs, ts, thread = 'root') => ({ id: 900 + ts, kind: 'log', name, ts_ms: T(ts), seq: null, session_id: 'root', received_ms: T(ts),
    attrs: { 'event.name': name, 'conversation.id': thread, model: 'gpt-6.2-astra', ...attrs }, resource: { 'service.name': 'codex_exec' } });
  const done = ts => cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '10', output_token_count: '5', ttft_ms: 9 }, ts);
  const s = linked(app, [
    cx('codex.user_prompt', { prompt: 'go', prompt_length: '2' }, 0),
    cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1), done(2),
    cx('codex.tool_decision', { call_id: 'c1', tool_name: 'exec_command', decision: 'approved', source: 'Config' }, 3),
    cx('codex.tool_result', { call_id: 'c1', tool_name: 'exec_command', arguments: '{"cmd":"ls"}', output: 'a', success: 'true' }, 4),
    cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 5), done(6),
  ]);
  const t = s.rows.find(r => r.type === 'tool');
  same(t.link, { from: 1, to: 2 });
  // No event carries prompt.id: the turn is the time since your latest prompt.
  same(s.rows.find(r => r.type === 'prompt').link, { calls: [1, 2, 2] });
});

test('a Codex tool with no result yet goes back in no request', () => {
  const app = load({ now: NOW });
  const cx = (name, attrs, ts) => ({ id: 950 + ts, kind: 'log', name, ts_ms: T(ts), seq: null, session_id: 'root', received_ms: T(ts),
    attrs: { 'event.name': name, 'conversation.id': 'root', model: 'gpt-6.2-astra', ...attrs }, resource: { 'service.name': 'codex_exec' } });
  const s = linked(app, [
    cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1),
    cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '1', output_token_count: '1', ttft_ms: 1 }, 2),
    cx('codex.tool_decision', { call_id: 'c1', tool_name: 'exec_command', decision: 'approved', source: 'Config' }, 3),
  ]);
  same(s.rows.find(r => r.type === 'tool').link, { from: 1 });
});

test('a span row shows the tags of the tool or call of its parent span, not of a turn\'s interaction span', () => {
  const app = load({ now: NOW });
  const s = linked(app, [
    ...loop(),
    span('claude_code.tool', { tool_use_id: 'toolu_1', tool_name: 'Bash' }, { ts: T(3), end: T(4), spanId: 'tool1', parent: 'turn1' }),
    // Waiting for a permission: a child span with no tool_use_id, a row of its own.
    span('claude_code.tool.blocked_on_user', { decision: 'accept', source: 'config' }, { ts: T(3), end: T(3), spanId: 'wait1', parent: 'tool1' }),
    span('claude_code.llm_request', { request_id: 'rq1', model: 'claude-opus-5-5' }, { ts: T(1), end: T(2), spanId: 'llm1', parent: 'turn1' }),
    span('claude_code.interaction', { user_prompt: 'list the files' }, { ts: T(0), end: T(8), spanId: 'turn1' }),
    span('claude_code.hook', { hook_name: 'Stop' }, { ts: T(2), end: T(2), spanId: 'hook1', parent: 'llm1' }),
    span('claude_code.other', {}, { ts: T(7), end: T(7), spanId: 'other1', parent: 'turn1' }),
  ]);
  const wait = s.rows.find(r => r.events[0].name === 'claude_code.tool.blocked_on_user');
  same(wait.link, { from: 1, to: 2, host: 'tool:toolu_1' });
  // A span under a call shows the call's tag.
  const underCall = s.rows.find(r => r.events[0].name === 'claude_code.hook');
  same(underCall.link, { from: 1, host: 'api:rb:rb1' });
  // A span under the interaction span of a turn names no call; the interaction span names none.
  same(s.rows.find(r => r.events[0].name === 'claude_code.other').link, {});
  same(s.rows.find(r => r.events[0].name === 'claude_code.interaction').link, {});
});

test('a prompt starts the calls of its turn; a hook names only its turn', () => {
  const app = load({ now: NOW });
  const s = linked(app, [
    ...loop(),
    // Hook events name no tool call (Claude Code 2.1.349): only their prompt.
    log('hook_execution_complete', { hook_name: 'PreToolUse:Bash', 'prompt.id': 'p1' }, { ts: T(3) }),
    // A task notification shares the turn's prompt.id: it is no prompt of yours, and starts nothing.
    prompt(4, '<task-notification><tool-use-id>x</tool-use-id><status>completed</status></task-notification>'),
    prompt(9, 'thanks', 'p2'),
    log('mcp_server_connection', { server_name: 'x' }, { ts: T(10) }),
  ]);
  const hook = s.rows.find(r => r.events[0].name === 'hook_execution_complete');
  const notice = s.rows.find(r => r.type === 'prompt' && r.ts === T(4));
  same(hook.link, { turn: 'ev:1' });
  same(notice.link, { turn: 'ev:1' });
  same(row(s, 'ev:1').link, { calls: [1, 2, 2] });
  // A prompt with no call yet, and an event outside any turn in a session that logs prompt.id: no link.
  same(s.rows.find(r => r.type === 'prompt' && r.ts === T(9)).link, {});
  same(s.rows.at(-1).link, {});
  // A tool's turn is its call's: it names its calls, not the turn.
  same(row(s, 'tool:toolu_1').link, { from: 1, to: 2 });
});

test('without prompt.id anywhere, a row belongs to the turn of your latest prompt before it', () => {
  const app = load({ now: NOW });
  const strip = e => { delete e.attrs['prompt.id']; return e; };
  const s = linked(app, [
    log('mcp_server_connection', { server_name: 'x' }, { ts: T(0) }),
    ...[prompt(1, 'one'), ...call(2, 'rb1', 'rq1'), prompt(5, 'two'), ...call(6, 'rb2', 'rq2')].map(strip),
  ]);
  same(s.rows.map(r => plain(r.link)), [{}, { calls: [1, 1, 1] }, { tag: 1 }, { calls: [2, 2, 1] }, { tag: 2 }]);
});

test('a subagent\'s rows hang on the Agent call that started it, as the graph pairs them', () => {
  const app = load({ now: NOW });
  const sub = { agent_id: SUB };
  const s = linked(app, [
    prompt(0, 'look around'),
    ...call(1, 'rb1', 'rq1', { tools: [['Agent', 'ag1']] }),
    log('tool_decision', { tool_use_id: 'ag1', request_id: 'rq1', tool_name: 'Agent', decision: 'accept', 'prompt.id': 'p1',
      tool_input: '{"subagent_type":"Explore","description":"look","prompt":"Investigate"}' }, { ts: T(3) }),
    ...call(4, 'rb2', 'rq2', { attrs: sub, tools: [['Read', 'tr1']], qsrc: 'agent:builtin:Explore' }),
    ...tool(6, 'tr1', 'rq2', { name: 'Read', attrs: sub }),
    log('tool_result', { tool_use_id: 'ag1', request_id: 'rq1', tool_name: 'Agent', success: 'true', 'prompt.id': 'p1' }, { ts: T(9) }),
  ]);
  same(row(s, 'tool:ag1').link, { from: 1, spawned: [2, 2, 1] });
  same(row(s, 'api:rb:rb2').link, { tag: 2, sub: true });
  same(row(s, 'tool:tr1').link, { from: 2 });
});

test('a session without subagents does not build the graph', () => {
  const app = load({ now: NOW });
  const s = session(app, loop());
  const real = app.Graph.buildGraph;
  let built = 0;
  app.Graph.buildGraph = x => { built++; return real(x); };
  try { app.linkRows(s); } finally { app.Graph.buildGraph = real; }
  assert.equal(built, 0);
});

// ------------------------------------------------------------------ the list

test('the call column shows the tags, and rows of a call carry its colour on their left edge', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const s = session(app, loop());
  const body = dom.document.createElement('div');
  app.renderRows(s, body, s.rows);
  assert.equal(s.linked, true, 'drawing the rows links them');
  same(body.children[0].children.map(c => c.textContent), ['time', 'call', 'type', 'summary', 'model', 'tokens in/out (cache)', 'cost', 'time']);
  const rows = body.children.slice(1);
  same(rows.map(r => r.findAll('lk')[0].textContent), ['→#1', '#1', '#1→#2', '#2']);
  same(rows.map(r => r.getAttribute('data-key')), ['ev:1', 'api:rb:rb1', 'tool:toolu_1', 'api:rb:rb2']);
  same(rows.map(r => r.classList.contains('lk-rail')), [false, true, true, true]);
  // A call's tools take its colour; the next call has another.
  const hue = r => r.getAttribute('style');
  assert.equal(hue(rows[1]), hue(rows[2]));
  assert.notEqual(hue(rows[1]), hue(rows[3]));
  assert.equal(rows[2].findAll('lk-tag')[1].getAttribute('style'), hue(rows[3]), 'the → tag has the colour of the call it names');
  assert.ok(rows[1].findAll('lk-tag')[0].classList.contains('own'));
  assert.match(rows[2].findAll('lk-tag')[0].getAttribute('title'), /Asked for by model call #1/);
  assert.match(rows[2].findAll('lk-tag')[1].getAttribute('title'), /result went back to the model in call #2/);
  assert.match(rows[0].findAll('lk-tag')[0].getAttribute('title'), /started 2 model calls, #1 to #2/);
});

test('a subagent call, a resend, an Agent call and a turn-only row show their tags', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const s = { id: 's1', tagKeys: new Map(), rowIndex: new Map([['tool:x', { type: 'tool' }], ['api:x', { type: 'api' }]]) };
  const text = link => app.linkCell(s, { link }).textContent;
  assert.equal(text({ tag: 4, sub: true }), '⤷#4');
  assert.equal(text({ tag: 4, again: 5 }), '#4↻#5');
  assert.equal(text({ from: 1, to: 9, spawned: [2, 8, 7] }), '#1→#9⤷#2');
  assert.equal(text({ turn: 'ev:1' }), 'turn');
  assert.equal(text({}), '');
  const title = link => app.linkCell(s, { link }).findAll('lk-tag').map(t => t.getAttribute('title'));
  assert.match(title({ from: 1, host: 'tool:x' })[0], /Part of a tool call that model call #1 asked for/);
  assert.match(title({ from: 1, host: 'api:x' })[0], /Part of model call #1/);
  assert.match(title({ from: 1, to: 9, spawned: [2, 8, 7] })[2], /Started a subagent, which made 7 model calls, #2 to #8/);
});

test('a row redraws when only another row\'s event changes its links', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const events = loop();
  const s = session(app, events.slice(0, 6));
  const body = dom.document.createElement('div');
  app.renderRows(s, body, s.rows);
  const before = body.children[3];
  assert.equal(before.findAll('lk')[0].textContent, '#1');
  // The next request carries the tool's result: the tool row now names it.
  s.events.push(...events.slice(6)); app.buildSession(s); app.renderRows(s, body, s.rows);
  assert.equal(body.children[3].findAll('lk')[0].textContent, '#1→#2');
  assert.notEqual(body.children[3], before);
});

test('clicking a tag goes to its call without opening the row it sits in, also when the filter hid it', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const s = session(app, loop());
  app.S.sessions.set(s.id, s);
  const body = dom.document.createElement('div');
  app.renderRows(s, body, s.rows);
  const toolRow = body.children[3], target = body.children[4];
  const [, to] = toolRow.findAll('lk-tag');
  let stopped = false;
  for (const fn of to.listeners.click) fn({ stopPropagation() { stopped = true; } });
  assert.ok(stopped, 'the row under the tag does not toggle');
  assert.ok(target.classList.contains('flash'));
  assert.equal(app.S.openRows.size, 0);
  // Filtered out, the call is drawn again for its tag (see provenance.test.mjs); a key of no row,
  // or none, goes nowhere.
  app.renderRows(s, body, s.rows.filter(r => r.key !== 'api:rb:rb2'));
  assert.equal(app.jumpToRow(s, 'api:rb:rb2'), true);
  assert.equal(app.jumpToRow(s, 'api:rb:rb1'), true);
  assert.equal(app.jumpToRow(s, 'api:rb:nope'), false);
  assert.equal(app.jumpToRow(s, undefined), false);
  assert.equal(app.S.revealed.size, 1);
});

test('clicking a turn tag goes to the prompt of the turn', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const s = session(app, [...loop(), log('hook_execution_complete', { hook_name: 'Stop', 'prompt.id': 'p1' }, { ts: T(8) })]);
  const body = dom.document.createElement('div');
  app.renderRows(s, body, s.rows);
  const hook = body.children.at(-1), [turn] = hook.findAll('lk-tag');
  assert.equal(turn.textContent, 'turn');
  for (const fn of turn.listeners.click) fn({ stopPropagation() {} });
  assert.ok(body.children[1].classList.contains('flash'));
});

// ------------------------------------------------------------------ review regressions (PR #22)

test('regression: a Codex result logged in the same millisecond as the request that asked for it goes back in the next request, not that one', () => {
  const app = load({ now: NOW });
  let id = 3000;
  const cx = (name, attrs, ts) => ({ id: id++, kind: 'log', name, ts_ms: T(ts), seq: null, session_id: 'root', received_ms: T(ts),
    attrs: { 'event.name': name, 'conversation.id': 'root', model: 'gpt-6.2-astra', ...attrs }, resource: { 'service.name': 'codex_exec' } });
  const done = ts => cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '1', output_token_count: '1', ttft_ms: 1 }, ts);
  // Codex logs no sequence: within one millisecond, the order is the order the store took them in.
  const s = linked(app, [
    cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1), done(1),
    cx('codex.tool_decision', { call_id: 'c1', tool_name: 'exec_command', decision: 'approved', source: 'Config' }, 1),
    cx('codex.tool_result', { call_id: 'c1', tool_name: 'exec_command', arguments: '{"cmd":"ls"}', output: 'a', success: 'true' }, 1),
    cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1), done(2),
  ]);
  same(s.rows.find(r => r.type === 'tool').link, { from: 1, to: 2 });
});

test('regression: a span row whose parent span row sorts after it still shows the tags of the call or tool above both', () => {
  const app = load({ now: NOW });
  const s = linked(app, [
    ...loop(),
    span('claude_code.tool', { tool_use_id: 'toolu_1', tool_name: 'Bash' }, { ts: T(3), end: T(4), spanId: 'tool1' }),
    // Exported before its parent, in the same millisecond: its row comes first.
    span('claude_code.inner', {}, { ts: T(3), end: T(3), spanId: 'inner1', parent: 'mid1', id: 500 }),
    span('claude_code.mid', {}, { ts: T(3), end: T(3), spanId: 'mid1', parent: 'tool1', id: 501 }),
    // Spans whose parents name each other: no call above them, and no endless walk.
    span('claude_code.loop', {}, { ts: T(5), end: T(5), spanId: 'l1', parent: 'l2' }),
    span('claude_code.loop', {}, { ts: T(5), end: T(5), spanId: 'l2', parent: 'l1' }),
  ]);
  const of = name => s.rows.filter(r => r.events[0].name === name).map(r => plain(r.link));
  same(of('claude_code.inner'), [{ from: 1, to: 2, host: 'tool:toolu_1' }]);
  same(of('claude_code.mid'), [{ from: 1, to: 2, host: 'tool:toolu_1' }]);
  same(of('claude_code.loop'), [{}, {}]);
});

test('regression: a task notification that starts a turn of its own is not a prompt of yours, and names no calls', () => {
  const app = load({ now: NOW });
  const notice = '<task-notification><tool-use-id>x</tool-use-id><status>completed</status></task-notification>';
  const s = linked(app, [
    ...loop(),
    prompt(9, notice, 'p2'),
    ...call(10, 'rb3', 'rq3', { pid: 'p2' }),
  ]);
  same(s.rows.find(r => r.type === 'prompt' && r.ts === T(9)).link, {});
  same(row(s, 'api:rb:rb3').link, { tag: 3 });
  // Your own prompt still heads its turn.
  same(row(s, 'ev:1').link, { calls: [1, 2, 2] });
});

test('regression: a tag drawn before its call\'s row was rekeyed still goes to that call', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const s = session(app, [
    log('api_request', { request_id: 'rq1', model: 'claude-opus-5-5' }, { ts: T(1) }),
    ...tool(3, 'toolu_1', 'rq1'),
  ]);
  app.S.sessions.set(s.id, s);
  const body = dom.document.createElement('div');
  app.renderRows(s, body, s.rows);
  same(s.rows.map(r => r.key), ['api:rq:rq1', 'tool:toolu_1']);
  const toolEl = body.children[2];
  // The response body arrives late: the call's row is now known by its request body.
  s.events.push(log('api_response_body', { request_body_id: 'rb1', request_id: 'rq1' }, { ts: T(2) }));
  app.buildSession(s); app.renderRows(s, body, s.rows);
  same(s.rows.map(r => r.key), ['api:rb:rb1', 'tool:toolu_1']);
  assert.equal(body.children[2], toolEl, 'the tool row is not redrawn: its tags did not change');
  for (const fn of toolEl.findAll('lk-tag')[0].listeners.click) fn({ stopPropagation() {} });
  assert.ok(body.children[1].classList.contains('flash'), 'the call it names flashes');
});
