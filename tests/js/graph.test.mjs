// The visual view's model (assets/graph.js): agents, models, tools and the arrows between them.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const app = load({ now: NOW });
const { Graph } = app;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), expected);
const graph = events => Graph.buildGraph(session(app, events));
const agents = g => [...g.nodes.values()].filter(n => n.kind === 'agent').map(n => n.key).sort();
const T = s => NOW - 60_000 + s * 1000;   // recent: within the running window
beforeEach(reset);

const X = 'a1111111111111111', Y = 'a2222222222222222', Z = 'a3333333333333333';

// ------------------------------------------------------------------ agent identity

test('canonAgent reduces a labeled id to the plain event id', () => {
  assert.equal(Graph.canonAgent('acompact-3f2c1b4d5e6f7a80'), 'a3f2c1b4d5e6f7a80');
  assert.equal(Graph.canonAgent('aside_question-3f2c1b4d'), 'a3f2c1b4d');
  assert.equal(Graph.canonAgent('a3f2c1b4d5e6f7a80'), 'a3f2c1b4d5e6f7a80');
  assert.equal(Graph.canonAgent('acompact-xyz'), 'acompact-xyz');   // no hex id: left alone
  assert.equal(Graph.canonAgent(''), '');
  assert.equal(Graph.canonAgent(null), null);
  assert.equal(Graph.canonAgent(undefined), undefined);
});

test('one subagent is one icon with one set of totals, whether its calls came from logs or spans', () => {
  const g = graph([
    log('api_request', { agent_id: 'a3f2c1b4d5e6f7a80', request_id: 'r1', model: 'claude-haiku-5-5', input_tokens: 5, cost_usd: 0.1 }, { ts: T(1) }),
    span('claude_code.llm_request', { agent_id: 'acompact-3f2c1b4d5e6f7a80', request_id: 'r2', model: 'claude-haiku-5-5', input_tokens: 7, success: true }, { ts: T(2) }),
    span('claude_code.tool', { agent_id: 'acompact-3f2c1b4d5e6f7a80', parent_agent_id: undefined, tool_use_id: 'tu1', tool_name: 'Read', file_path: '/x' }, { ts: T(3) }),
  ]);
  same(agents(g), ['agent:a3f2c1b4d5e6f7a80']);
  const n = g.nodes.get('agent:a3f2c1b4d5e6f7a80');
  assert.equal(n.calls, 2);
  assert.equal(n.cost, 0.1);
  assert.equal(n.toolCalls, 1);
  const up = g.edges.get('agent:a3f2c1b4d5e6f7a80>model:claude-haiku-5-5');
  assert.equal(up.n, 2);
  assert.equal(up.tin, 12);
  assert.ok(g.edges.has('agent:a3f2c1b4d5e6f7a80>tool:read'));
});

test('graphEvents lets a span stand in only for calls no log event records', () => {
  const evs = Graph.graphEvents([
    log('api_request', { request_id: 'r1' }, { ts: 1 }),
    span('claude_code.llm_request', { request_id: 'r1' }, { ts: 1 }),
    span('claude_code.llm_request', { client_request_id: 'c2', success: 'false' }, { ts: 2 }),
    span('claude_code.llm_request', { request_id: 'r3' }, { ts: 3, status: { code: 2 } }),
    log('user_prompt', { 'prompt.id': 'p1', prompt: 'hi' }, { ts: 4 }),
    span('claude_code.interaction', { 'prompt.id': 'p1', user_prompt: 'hi' }, { ts: 4 }),
    span('claude_code.interaction', { 'prompt.id': 'p2', user_prompt: 'again', user_prompt_length: 5 }, { ts: 5 }),
    span('claude_code.tool.blocked_on_user', {}, { ts: 6 }),
  ]);
  // A model call taken from a span is placed at the span's end (ts + 10 here), like api_request.
  same(evs.map(e => [e.name, !!e.fromSpan, e.ts_ms]), [
    ['api_request', false, 1], ['user_prompt', false, 4], ['user_prompt', true, 5], ['api_error', true, 12], ['api_error', true, 13]]);
  assert.equal(evs[2].attrs.prompt, 'again');
  assert.equal(evs[2].attrs.prompt_length, 5);
});

// ------------------------------------------------------------------ subagent parent

test('a subagent keeps the parent of its earliest event; a later resume is a message arrow', () => {
  const g = graph([
    log('tool_decision', { tool_use_id: 'ag1', tool_name: 'Agent', decision: 'accept', tool_input: '{"subagent_type":"Explore","description":"look around","prompt":"Investigate the flaky test"}' }, { ts: T(0) }),
    log('api_request', { agent_id: X, request_id: 'x1', model: 'm' }, { ts: T(1) }),
    log('api_request', { agent_id: Y, request_id: 'y1', model: 'm' }, { ts: T(2) }),
    log('tool_decision', { agent_id: Y, tool_use_id: 'sm1', tool_name: 'SendMessage', decision: 'accept', tool_input: `{"to":"${X}","message":"more"}` }, { ts: T(3) }),
    log('tool_result', { agent_id: Y, tool_use_id: 'sm1', tool_name: 'SendMessage', success: 'true' }, { ts: T(4) }),
    // Resumed by Y: parent_agent_id now names Y (in its labeled form, too).
    log('api_request', { agent_id: X, parent_agent_id: 'aresume-2222222222222222', request_id: 'x2', model: 'm' }, { ts: T(5) }),
  ]);
  same(agents(g), [`agent:${X}`, `agent:${Y}`]);
  const x = g.nodes.get(`agent:${X}`);
  assert.equal(x.parentKey, 'main');
  assert.equal(x.calls, 2);
  // Paired with the only Agent call that fits.
  assert.equal(x.type, 'Explore');
  assert.equal(x.desc, 'look around');
  assert.equal(g.edges.get(`main>agent:${X}`).n, 1);
  const msg = g.edges.get(`agent:${Y}>agent:${X}`);
  assert.equal(msg.n, 0);
  assert.equal(msg.msgs, 1);
  assert.equal(msg.l1, '1 message');
  assert.ok(!g.edges.has(`agent:${Y}>tool:name:SendMessage`), 'a message to a known agent is not a tool call');
});

test('a subagent spawned by another subagent hangs under it, even if its first event is a weak tool_decision', () => {
  const g = graph([
    log('api_request', { agent_id: Y, request_id: 'y1' }, { ts: T(0) }),
    // tool_decision is the first event to lose parent_agent_id when attributes are limited.
    log('tool_decision', { agent_id: Z, tool_use_id: 't', tool_name: 'Read', decision: 'accept' }, { ts: T(1) }),
    log('api_request', { agent_id: Z, parent_agent_id: Y, request_id: 'z1' }, { ts: T(2) }),
  ]);
  assert.equal(g.nodes.get(`agent:${Z}`).parentKey, `agent:${Y}`);
  assert.equal(g.edges.get(`agent:${Y}>agent:${Z}`).n, 1);
});

test('a parent known only from parent_agent_id still gets an icon', () => {
  const g = graph([log('api_request', { agent_id: Z, parent_agent_id: Y, request_id: 'z1' }, { ts: T(0) })]);
  same(agents(g), [`agent:${Y}`, `agent:${Z}`]);
  assert.equal(g.nodes.get(`agent:${Y}`).parentKey, 'main');
});

test('subagent status: done after subagent_completed, running again when resumed, placeholder before any event', () => {
  const done = graph([
    log('api_request', { agent_id: X, request_id: 'x1' }, { ts: T(1) }),
    log('subagent_completed', { agent_id: X, agent_type: 'Plan', duration_ms: 3000, total_tool_uses: 4 }, { ts: T(2) }),
  ]);
  const n = done.nodes.get(`agent:${X}`);
  assert.equal(n.status, 'done');
  assert.equal(n.type, 'Plan');
  const join = done.edges.get(`agent:${X}>main`);
  assert.equal(join.l1, 'result');
  assert.equal(join.l2, '3.0s · 4 tool uses');

  const resumed = graph([
    log('api_request', { agent_id: X, request_id: 'x1' }, { ts: T(1) }),
    log('subagent_completed', { agent_id: X }, { ts: T(2) }),
    log('api_request', { agent_id: X, request_id: 'x2' }, { ts: T(3) }),
  ]);
  assert.equal(resumed.nodes.get(`agent:${X}`).status, 'running');

  const starting = graph([
    log('tool_decision', { tool_use_id: 'ag1', tool_name: 'Task', decision: 'accept', tool_input: '{"description":"d"}' }, { ts: T(1) }),
  ]);
  const p = starting.nodes.get('agent:call:ag1');
  assert.equal(p.sub, 'd');
  assert.equal(p.status, 'running');
});

// ------------------------------------------------------------------ tool correlation

test('a logged decision without a logged result is settled by its ended span; the logged parameters win', () => {
  const g = graph([
    log('tool_decision', { tool_use_id: 'tu1', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"cat a.txt > b.txt","description":"logged"}' }, { ts: T(1) }),
    span('claude_code.tool', { tool_use_id: 'tu1', tool_name: 'Bash', full_command: 'cat a.txt > b.txt' },
      { ts: T(1), end: T(2), spanId: 'p', effects: { read: ['a.txt'], write: ['b.txt'] } }),
    span('claude_code.tool.execution', { tool_use_id: 'tu1', success: false, error: 'exit 1', duration_ms: 5 }, { ts: T(1), end: T(2), parent: 'p' }),
  ]);
  const up = g.edges.get('main>tool:terminal'), down = g.edges.get('tool:terminal>main');
  assert.equal(up.n, 1);
  assert.equal(up.inflight, 0, 'the call must not stay running');
  assert.equal(down.n, 1);
  assert.equal(down.fails, 1);
  const c = g.nodes.get('tool:terminal').list[0];
  assert.equal(c.ok, false);
  assert.equal(c.a.error, 'exit 1');
  assert.match(c.a.tool_parameters, /"description":"logged"/);
  // What the command names, as the server read it in the span: Terminal -> Read files and Write / edit files.
  same(g.edges.get('tool:terminal>tool:read').calls[0].files, ['a.txt']);
  same(g.edges.get('tool:terminal>tool:write').calls[0].files, ['b.txt']);
});

test('a span-only tool call gets a decision and a result; a span blocked on a rejection gets neither result', () => {
  const g = graph([
    span('claude_code.tool', { tool_use_id: 'ok', tool_name: 'Grep' }, { ts: T(1), end: T(2) }),
    span('claude_code.tool', { tool_use_id: 'no', tool_name: 'Edit' }, { ts: T(3), end: T(4), spanId: 'q' }),
    span('claude_code.tool.blocked_on_user', { decision: 'reject' }, { ts: T(3), parent: 'q' }),
  ]);
  assert.equal(g.edges.get('tool:search>main').n, 1);
  assert.equal(g.edges.get('main>tool:write').rejects, 1);
  assert.ok(!g.edges.has('tool:write>main'));
});

test('a logged tool_result settles the call; its span adds nothing', () => {
  const g = graph([
    log('tool_decision', { tool_use_id: 'tu', tool_name: 'Read', decision: 'accept' }, { ts: T(1) }),
    log('tool_result', { tool_use_id: 'tu', tool_name: 'Read', success: 'true', tool_result_size_bytes: 10 }, { ts: T(2) }),
    span('claude_code.tool', { tool_use_id: 'tu', tool_name: 'Read' }, { ts: T(1), end: T(2), status: { code: 2 } }),
  ]);
  const down = g.edges.get('tool:read>main');
  assert.equal(down.n, 1);
  assert.equal(down.fails, 0);
  assert.equal(down.bytes, 10);
});

test('a call without a result is running only within the running window', () => {
  const recent = graph([log('tool_decision', { tool_use_id: 'a', tool_name: 'Read', decision: 'accept' }, { ts: T(1) })]);
  assert.equal(recent.edges.get('main>tool:read').inflight, 1);
  const old = graph([log('tool_decision', { tool_use_id: 'a', tool_name: 'Read', decision: 'accept' }, { ts: NOW - 3600e3 })]);
  assert.equal(old.edges.get('main>tool:read').inflight, 0);
});

// ------------------------------------------------------------------ background tasks
// A <task-notification> as Claude Code logs it, in a user_prompt.
const notice = (tu, status, summary = 'Monitor "watch CI" stream ended') => [
  '<task-notification>', '<task-id>b1</task-id>', `<tool-use-id>${tu}</tool-use-id>`, '<output-file>/tmp/b1.output</output-file>',
  status != null ? `<status>${status}</status>` : '', `<summary>${summary}</summary>`, '</task-notification>'].join('\n');
const notify = (tu, ts, status = 'completed', summary) => log('user_prompt', { 'prompt.id': 'p-' + tu + ts, prompt: notice(tu, status, summary) }, { ts });
const launch = (tu, name, ts, input = {}, attrs = {}) => [
  log('tool_decision', { tool_use_id: tu, tool_name: name, decision: 'accept', ...attrs }, { ts }),
  log('tool_result', { tool_use_id: tu, tool_name: name, success: 'true', duration_ms: '6', tool_input: JSON.stringify(input), ...attrs }, { ts: ts + 6 }),
];
const monitor = (tu, ts, input = {}) => launch(tu, 'Monitor', ts, { description: 'watch CI', command: 'gh pr checks 3', ...input });

test('taskNotice reads a task notification, also one cut off, and nothing else', () => {
  same(Graph.taskNotice(notice('tu1', 'completed')), { toolUseId: 'tu1', taskId: 'b1', status: 'completed', summary: 'Monitor "watch CI" stream ended', end: true });
  for (const st of ['failed', 'killed', 'stopped']) assert.equal(Graph.taskNotice(notice('tu1', st)).end, true, st);
  // A Monitor's notification while it still streams, or one without a status, does not end it.
  for (const st of ['running', 'in_progress', null]) assert.equal(Graph.taskNotice(notice('tu1', st)).end, false, String(st));
  // Only the start of a long prompt reaches the browser: a cut summary is kept, a cut status or id is not read.
  const full = notice('tu1', 'completed');
  same(Graph.taskNotice(full.slice(0, full.indexOf('stream')) + '…'), { toolUseId: 'tu1', taskId: 'b1', status: 'completed', summary: 'Monitor "watch CI"', end: true });
  same(Graph.taskNotice(full.slice(0, full.indexOf('ted</status>')) + '…'), { toolUseId: 'tu1', taskId: 'b1', status: null, summary: null, end: false });
  assert.equal(Graph.taskNotice(full.slice(0, full.indexOf('</tool-use-id>'))).toolUseId, null);
  assert.equal(Graph.taskNotice('  \n' + full).toolUseId, 'tu1');
  for (const p of ['fix the bug', 'see <task-notification> below', '', null, undefined, '<REDACTED>']) assert.equal(Graph.taskNotice(p), null, String(p));
});

// ------------------------------------------------------------------ messages from agents
// A subagent's hand-back, as Claude Code 2.1.337 logs it in the parent's user_prompt.
const handback = (from, report, frame = '[Subagent hand-back] The text below is a subagent\'s final report, not a message from the user. The report follows:') =>
  `<agent-message from="${from}">\n${frame}\n${report.split('\n').map(l => '  ' + l).join('\n')}\n</agent-message>`;

test('agentMessage reads a message from another agent, also one cut off, and nothing else', () => {
  same(Graph.agentMessage(handback(X, 'Done.\n  Indented.')), { from: X, text: 'Done.\n  Indented.' });
  // A labeled id is reduced to the agent's own; single quotes and surrounding blank lines are read too.
  same(Graph.agentMessage(handback('aexplore-1111111111111111', 'ok')), { from: X, text: 'ok' });
  same(Graph.agentMessage(`\n <agent-message from='${Y}'>hello</agent-message>`), { from: Y, text: 'hello' });
  // Without the hand-back frame, the whole message is the text; without a sender, from is null.
  same(Graph.agentMessage('<agent-message from="a1">\nStill digging.\n</agent-message>'), { from: 'a1', text: 'Still digging.' });
  same(Graph.agentMessage('<agent-message>\nwho?\n</agent-message>'), { from: null, text: 'who?' });
  // Only the start of a long prompt reaches the browser: what arrived is kept; a cut sender is not read.
  const full = handback(X, 'A long report');
  same(Graph.agentMessage(full.slice(0, full.indexOf('report\n')) + '…'), { from: X, text: 'A long …' });
  same(Graph.agentMessage(full.slice(0, 20) + '…'), { from: null, text: '' });
  for (const p of ['fix the bug', 'why does <agent-message from="x"> show?', '<agent-messages>', '', null, undefined, '<REDACTED>'])
    assert.equal(Graph.agentMessage(p), null, String(p));
  assert.ok(Graph.HANDBACK_TOOLS.has('SubagentHandback'));
});

test('a subagent\'s hand-back is its result: not a tool icon, and its message is not your prompt', () => {
  const run = [
    log('user_prompt', { 'prompt.id': 'p1', prompt: 'find the flake' }, { ts: T(0) }),
    log('tool_decision', { tool_use_id: 'ag1', tool_name: 'Agent', decision: 'accept', tool_input: '{"subagent_type":"Explore","description":"look around","prompt":"find the flake"}' }, { ts: T(1) }),
    log('api_request', { agent_id: X, request_id: 'x1', model: 'm' }, { ts: T(2) }),
  ];
  const hb = (decision = 'accept') => [
    log('tool_decision', { agent_id: X, tool_use_id: 'hb1', tool_name: 'SubagentHandback', request_id: 'x1', decision }, { ts: T(3) }),
    ...(decision === 'accept' ? [log('tool_result', { agent_id: X, tool_use_id: 'hb1', tool_name: 'SubagentHandback', request_id: 'x1', success: 'true', tool_input: '{"message":"found it"}' }, { ts: T(3.1) })] : []),
  ];
  const done = [log('subagent_completed', { agent_id: X, agent_type: 'Explore' }, { ts: T(3.2) }),
    log('user_prompt', { 'prompt.id': 'p2', prompt: handback(X, 'found it') }, { ts: T(4) }),
    log('user_prompt', { 'prompt.id': 'p3', prompt: `<agent-message from="${Y}">\nunrelated\n</agent-message>` }, { ts: T(5) })];
  const g = graph([...run, ...hb(), ...done]);
  assert.equal(g.edges.get('user>main').n, 1);
  same(g.nodes.get('user').list.map(e => e.attrs['prompt.id']), ['p1']);
  assert.ok(![...g.nodes.keys()].some(k => k.includes('SubagentHandback')), 'no tool icon for the hand-back');
  assert.equal(g.edges.get(`agent:${X}>main`).l1, 'result');
  // Rejected, it handed nothing back: an ordinary tool call, shown as rejected.
  const r = graph([...run, ...hb('reject')]);
  assert.equal(r.edges.get(`agent:${X}>tool:name:SubagentHandback`).rejects, 1);
});

test('a Monitor runs in the background from its call until its notification ends it', () => {
  const started = [log('user_prompt', { 'prompt.id': 'p1', prompt: 'wait for CI' }, { ts: T(0) }), ...monitor('m1', T(1))];
  let g = graph(started);
  const up = () => g.edges.get('main>tool:terminal'), term = () => g.nodes.get('tool:terminal');
  // The call returned at once, but its task still runs: a pending arrow and a busy icon, no result yet.
  assert.equal(up().inflight, 1);
  assert.equal(up().bg, 1);
  assert.equal(up().solid, false);
  assert.equal(up().pl1, '⏳ 1 in background');
  assert.match(up().ptitle, /It runs in the background: the call returned/);
  assert.match(up().ptitle, /Monitor ⏳ \(running in the background\)/);
  assert.equal(g.edges.has('tool:terminal>main'), false);
  assert.equal(term().status, 'running');
  assert.equal(term().sub2, '⏳ 1 in background');
  assert.match(term().title, /1 background task still running/);
  same(term().list.map(c => [c.bg, c.running]), [[true, true]]);

  // A notification while it streams does not end it, and is not a prompt of yours.
  g = graph([...started, notify('m1', T(30), 'running', 'Monitor "watch CI" event')]);
  assert.equal(up().bg, 1);
  assert.equal(g.edges.get('user>main').n, 1);

  // Its end notification: a result, with how long the task ran; the prompt count leaves it out.
  g = graph([...started, notify('m1', T(30), 'running'), notify('m1', T(241))]);
  assert.equal(up().inflight, 0);
  assert.equal(up().bg, 0);
  assert.equal(up().l1, '1 call');
  const down = g.edges.get('tool:terminal>main');
  same([down.n, down.bg, down.fails], [1, 1, 0]);
  assert.match(down.title, /1 background task ended \(task notification\)/);
  assert.match(down.title, /Monitor \(background task completed after 4m00s\)/);
  assert.equal(term().status, undefined);
  assert.equal(term().sub2, '');
  assert.equal(g.edges.get('user>main').n, 1);
  assert.equal(g.nodes.get('user').list.length, 1);
  // Nor is a notification that names no tool call of the session: it ends no task, and is no prompt.
  g = graph([...started, notify('elsewhere', T(9))]);
  assert.equal(g.edges.get('user>main').n, 1);
  assert.equal(up().bg, 1);
});

// A request body whose summary lists the notifications it hands the agent (task_notices), as the
// server reads them from a notification that reached the agent mid-turn (Claude Code 2.1.339).
const tnote = (tu, status = 'completed', summary) => ({ tool_use_id: tu, task_id: 'b-' + tu, status, ...(summary ? { summary } : {}) });
const bodyWith = (rb, ts, notices, attrs = {}) => log('api_request_body', { request_body_id: rb, query_source: 'repl_main_thread', model: 'claude-opus-5-5', ...attrs },
  { ts, summary: { model: 'claude-opus-5-5', n_messages: 1, ...(notices ? { task_notices: notices } : {}) } });

test('bodyNotices reads the notifications a request body lists, and nothing else', () => {
  same(Graph.bodyNotices(bodyWith('rb1', T(1), [tnote('tu1', 'completed', 'Background command "make" completed'), tnote('tu2', 'running'),
    { tool_use_id: 'tu3' }, { status: 'completed' }, { tool_use_id: '' }, null])), [
    { toolUseId: 'tu1', taskId: 'b-tu1', status: 'completed', summary: 'Background command "make" completed', end: true },
    { toolUseId: 'tu2', taskId: 'b-tu2', status: 'running', summary: null, end: false },
    { toolUseId: 'tu3', taskId: null, status: null, summary: null, end: false },
  ]);
  // A body summarized before the server listed them, one not parsed, and any other event: none.
  same(Graph.bodyNotices(bodyWith('rb1', T(1))), []);
  same(Graph.bodyNotices(log('api_request_body', {}, { ts: T(1), summary: { unparsed: true } })), []);
  same(Graph.bodyNotices(log('api_request_body', {}, { ts: T(1) })), []);
  same(Graph.bodyNotices(log('api_response_body', {}, { ts: T(1), summary: { task_notices: [tnote('tu1')] } })), []);
  same(Graph.bodyNotices(null), []);
});

test('a background task ends at a notification that reached its agent mid-turn, in the next request', () => {
  // Reported: two background tasks (a Bash and the Monitor watching it) that ended while the
  // agent was busy still showed as running. Claude Code logged no user_prompt for their
  // notifications: they reached the agent together, inside its next request.
  const started = [log('user_prompt', { 'prompt.id': 'p1', prompt: 'build it' }, { ts: T(0) }),
    ...launch('b1', 'Bash', T(1), { command: 'docker run build', run_in_background: true }), ...monitor('m1', T(2))];
  const term = g => { const e = g.edges.get('main>tool:terminal'); return { inflight: e.inflight, bg: e.bg, status: g.nodes.get('tool:terminal').status ?? null }; };
  same(term(graph(started)), { inflight: 2, bg: 2, status: 'running' });
  const g = graph([...started, bodyWith('rb2', T(61), [tnote('b1', 'completed', 'Background command "build" completed (exit code 0)'), tnote('m1')])]);
  same(term(g), { inflight: 0, bg: 0, status: null });
  const down = g.edges.get('tool:terminal>main');
  same([down.n, down.bg, down.fails], [2, 2, 0]);
  assert.match(down.title, /2 background tasks ended \(task notification\)/);
  assert.match(down.title, /Bash \(background task completed after 1m00s\)/);
  same(g.nodes.get('tool:terminal').list.map(c => [c.id, c.end?.status, c.ok]), [['b1', 'completed', true], ['m1', 'completed', true]]);
  // A request is not a prompt of yours.
  assert.equal(g.edges.get('user>main').n, 1);
  // A failed task fails; a notice while a Monitor streams leaves it running.
  const f = graph([...started, bodyWith('rb2', T(61), [tnote('b1', 'failed'), tnote('m1', 'running')])]);
  same(f.nodes.get('tool:terminal').list.map(c => [c.id, c.ok, !!c.running]), [['b1', false, false], ['m1', true, true]]);
});

test('a request body that repeats a notification changes nothing, and never ends a subagent or an old capture', () => {
  const started = [...launch('b1', 'Bash', T(1), { command: 'make', run_in_background: true })];
  // Logged as a prompt first, then repeated by every request that resends the conversation.
  const g = graph([...started, notify('b1', T(9)), bodyWith('rb2', T(10), [tnote('b1')]), bodyWith('rb3', T(40), [tnote('b1', 'failed')])]);
  const c = g.nodes.get('tool:terminal').list[0];
  same([c.end.e.name, c.end.status, c.ok, c.notices.length], ['user_prompt', 'completed', true, 1]);
  // An Agent call's subagent tells how it ends (see above).
  const a = graph([log('tool_result', { tool_use_id: 'ag1', tool_name: 'Agent', success: 'true',
    tool_input: '{"description":"count","prompt":"count files","run_in_background":true}' }, { ts: T(1) }), bodyWith('rb2', T(9), [tnote('ag1')])]);
  assert.equal(a.edges.has('main>tool:terminal'), false);
  // A body summarized before the server listed notifications: the task still runs while the session does.
  assert.equal(graph([...started, bodyWith('rb2', T(9))]).edges.get('main>tool:terminal').bg, 1);
  // A notice naming no call of this session is ignored.
  assert.equal(graph([...started, bodyWith('rb2', T(9), [tnote('elsewhere')])]).edges.get('main>tool:terminal').bg, 1);
});

// A TaskStop call (its logged tool_input names the task) and a request body whose summary lists
// the tasks its tool results started (task_launches, read by the server; Claude Code 2.1.340).
const stop = (tu, ts, taskId, attrs = {}) => launch(tu, 'TaskStop', ts, { task_id: taskId }, attrs);
const bodyLaunched = (rb, ts, launches) => log('api_request_body', { request_body_id: rb, query_source: 'repl_main_thread', model: 'claude-opus-5-5' },
  { ts, summary: { model: 'claude-opus-5-5', n_messages: 1, task_launches: launches.map(([tu, id]) => ({ tool_use_id: tu, task_id: id })) } });
const tasks = g => g.nodes.get('tool:terminal').list.filter(c => c.name !== 'TaskStop')
  .map(c => [c.id, c.end?.status ?? null, c.ok, !!c.running]);

test('bodyLaunches reads the tasks a request body lists as started, and nothing else', () => {
  same(Graph.bodyLaunches(bodyLaunched('rb1', T(1), [['tu1', 'bk1'], ['tu2', 'bk2']])), [{ toolUseId: 'tu1', taskId: 'bk1' }, { toolUseId: 'tu2', taskId: 'bk2' }]);
  same(Graph.bodyLaunches(log('api_request_body', {}, { ts: T(1), summary: { task_launches: [{ tool_use_id: 'tu1' }, { task_id: 'x' }, { tool_use_id: '', task_id: 'y' }, null] } })), []);
  // A body summarized before the server listed them, and any other event: none.
  same(Graph.bodyLaunches(bodyWith('rb1', T(1))), []);
  same(Graph.bodyLaunches(log('api_response_body', {}, { ts: T(1), summary: { task_launches: [{ tool_use_id: 'tu1', task_id: 'x' }] } })), []);
  same(Graph.bodyLaunches(null), []);
});

test('regression: background commands the agent stopped itself (TaskStop) no longer run, also with older summaries', () => {
  // Reported: two background commands this session started (scratch servers) and later stopped
  // with TaskStop showed as running whenever the session was active. Claude Code 2.1.340 sends no
  // notification for a task its agent stopped. Their request bodies were summarized before the
  // server listed task launches: each stop names a task id no body tells, and its agent had one
  // background task running then.
  const g = graph([log('user_prompt', { 'prompt.id': 'p1', prompt: 'verify' }, { ts: T(0) }),
    ...launch('b1', 'Bash', T(1), { command: 'exec inspector --ui-port 17171', run_in_background: true }),
    ...stop('s1', T(10), 'bryogxufp'),
    ...launch('b2', 'Bash', T(12), { command: 'exec inspector --ui-port 17171', run_in_background: true }),
    ...stop('s2', T(30), 'buymvabhr'),
    bodyWith('rb9', T(40))]);
  same(tasks(g), [['b1', 'stopped', true, false], ['b2', 'stopped', true, false]]);
  const e = g.edges.get('main>tool:terminal');
  same([e.inflight, e.bg], [0, 0]);
  const down = g.edges.get('tool:terminal>main');
  assert.equal(down.fails, 0);
  assert.match(down.title, /Bash \(background task stopped after 9\.0s\)/);
  assert.match(down.title, /Bash \(background task stopped after 18\.0s\)/);
});

test('a TaskStop ends the task whose id the launch result named, and only that one', () => {
  const started = [...launch('b1', 'Bash', T(1), { command: 'serve a', run_in_background: true }),
    ...launch('b2', 'Bash', T(2), { command: 'serve b', run_in_background: true }),
    bodyLaunched('rb2', T(3), [['b1', 'bk1'], ['b2', 'bk2']])];
  same(tasks(graph([...started, ...stop('s1', T(9), 'bk2')])), [['b1', null, true, true], ['b2', 'stopped', true, false]]);
  // A Monitor too, though its own timeout has not passed.
  const m = graph([...monitor('m1', T(1), { timeout_ms: 3600e3 }), bodyLaunched('rb2', T(2), [['m1', 'bm1']]), ...stop('s1', T(9), 'bm1')]);
  same(tasks(m), [['m1', 'stopped', true, false]]);
  // The first call a body names for a task id started it: a later output quoting the line did not.
  const q = graph([...started, ...launch('g1', 'Bash', T(4), { command: 'grep -r background' }), bodyLaunched('rb3', T(5), [['b1', 'bk1'], ['g1', 'bk2']]),
    ...stop('s1', T(9), 'bk2')]);
  same(tasks(q).filter(t => t[0] !== 'g1'), [['b1', null, true, true], ['b2', 'stopped', true, false]]);
});

test('regression: a command moved to the background while it ran shows as running there until it ends', () => {
  // Claude Code moves a command to the background at its timeout, when you send a message or when you
  // press Ctrl+B. Its input asks for nothing and its call is logged as a plain success (seen in Claude
  // Code 2.1.358): only the result in the next request's body says that it went on.
  const moved = launch('b1', 'Bash', T(1), { command: 'npm test' }), told = bodyLaunched('rb2', T(3), [['b1', 'bk1']]);
  same(tasks(graph(moved)), [['b1', null, true, false]]);
  const g = graph([...moved, told]), up = g.edges.get('main>tool:terminal');
  same(tasks(g), [['b1', null, true, true]]);
  same([up.inflight, up.bg], [1, 1]);
  same(tasks(graph([...moved, told, notify('b1', T(9), 'failed')])), [['b1', 'failed', false, false]]);
  same(tasks(graph([...moved, told, ...stop('s1', T(9), 'bk1')])), [['b1', 'stopped', true, false]]);
  same(tasks(graph([...moved, told, log('user_prompt', { prompt: '/exit', command_name: 'exit', command_source: 'builtin' }, { ts: T(9) })])), [['b1', null, true, false]]);
});

test('a call whose output only quotes a launch is no background task', () => {
  // The task's own call was named first; and a tool that is no terminal starts none.
  const g = graph([...launch('b1', 'Bash', T(1), { command: 'npm test' }), ...launch('g1', 'Bash', T(4), { command: 'cat old.log' }),
    ...launch('r1', 'Read', T(4), { file_path: 'old.log' }), bodyLaunched('rb2', T(5), [['b1', 'bk1'], ['g1', 'bk1'], ['r1', 'bk2']])]);
  same(tasks(g), [['b1', null, true, true], ['g1', null, true, false]]);
  assert.equal(g.edges.get('main>tool:read').inflight, 0);
});

test('regression: a TaskStop of a subagent does not end the only background command running', () => {
  // A subagent's task has its agent id, which no launch line in a request body names.
  const g = graph([...launch('b1', 'Bash', T(1), { command: 'serve a', run_in_background: true }),
    log('api_request', { request_id: 'r1', agent_id: 'a1111111111111111', model: 'claude-opus-5-5' }, { ts: T(2) }),
    ...stop('s1', T(9), 'a1111111111111111')]);
  same(tasks(g), [['b1', null, true, true]]);
});

test('a TaskStop changes nothing when it failed, came after the end, or cannot tell which task it stopped', () => {
  const two = [...launch('b1', 'Bash', T(1), { command: 'serve a', run_in_background: true }),
    ...launch('b2', 'Bash', T(2), { command: 'serve b', run_in_background: true })];
  // Two tasks running and no body naming the stopped one: either could be it.
  same(tasks(graph([...two, ...stop('s1', T(9), 'bk9')])), [['b1', null, true, true], ['b2', null, true, true]]);
  // A task whose id is known to be another one is not it: the other running task is.
  same(tasks(graph([...two, bodyLaunched('rb2', T(3), [['b1', 'bk1']]), ...stop('s1', T(9), 'bk9')])), [['b1', null, true, true], ['b2', 'stopped', true, false]]);
  // A stop that failed, or that names no task, stops nothing.
  const one = launch('b1', 'Bash', T(1), { command: 'serve a', run_in_background: true });
  same(tasks(graph([...one, ...stop('s1', T(9), 'bk1', { success: 'false' })])), [['b1', null, true, true]]);
  same(tasks(graph([...one, ...launch('s1', 'TaskStop', T(9), {})])), [['b1', null, true, true]]);
  // A task that had already ended keeps the end its notification told.
  same(tasks(graph([...one, notify('b1', T(5)), ...stop('s1', T(9), 'bk1')])), [['b1', 'completed', true, false]]);
  // A task started after the stop, or by another agent, is not the one stopped.
  same(tasks(graph([...stop('s1', T(1), 'bk1'), ...one.map(e => ({ ...e, ts_ms: e.ts_ms + 5000 }))])), [['b1', null, true, true]]);
  const sub = graph([...one, ...stop('s1', T(9), 'bk1', { agent_id: X })]);
  same(tasks(sub), [['b1', null, true, true]]);
});

test('a background task that failed or was killed is a failed result', () => {
  for (const st of ['failed', 'killed']) {
    const g = graph([...launch('b1', 'Bash', T(1), { command: 'make', run_in_background: true }), notify('b1', T(9), st, 'Background command "make" failed')]);
    const down = g.edges.get('tool:terminal>main');
    same([down.n, down.fails, down.bg], [1, 1, 1]);
    assert.match(down.title, new RegExp(`Bash ✗ ${st} \\(background task ${st} after 8\\.0s\\)`));
  }
  // A launch that failed starts no task: its own error is the reason.
  const g = graph([log('tool_result', { tool_use_id: 'b2', tool_name: 'Bash', success: 'false', error_type: 'ShellError',
    tool_input: '{"command":"x","run_in_background":true}' }, { ts: T(1) })]);
  assert.equal(g.edges.get('main>tool:terminal').bg, 0);
  assert.match(g.edges.get('tool:terminal>main').title, /Bash ✗ ShellError: /);
});

test('a terminal command runs in the background only when asked to, or once a notification names it', () => {
  const bg = g => g.edges.get('main>tool:terminal').bg;
  assert.equal(bg(graph(launch('b1', 'Bash', T(1), { command: 'sleep 60', run_in_background: true }))), 1);
  assert.equal(bg(graph(launch('b1', 'PowerShell', T(1), { command: 'Start-Sleep 60', run_in_background: 'true' }))), 1);
  assert.equal(bg(graph(launch('b1', 'Bash', T(1), { command: 'ls', run_in_background: false }))), 0);
  assert.equal(bg(graph(launch('b1', 'Bash', T(1), { command: 'ls' }))), 0);
  // A command moved to the background while it ran: known only from its notification.
  const g = graph([...launch('b1', 'Bash', T(1), { command: 'npm test' }), notify('b1', T(70), 'completed', 'Background command "npm test" completed (exit code 0)')]);
  same(g.nodes.get('tool:terminal').list.map(c => [c.bg, c.end?.status, c.ok]), [[true, 'completed', true]]);
  // A rejected call starts nothing.
  const r = graph([log('tool_decision', { tool_use_id: 'b2', tool_name: 'Monitor', decision: 'reject' }, { ts: T(1) })]);
  same([r.edges.get('main>tool:terminal').rejects, r.edges.get('main>tool:terminal').bg], [1, 0]);
  // Subagents' background tasks are theirs.
  assert.equal(graph(monitor('m1', T(1)).map(e => ({ ...e, attrs: { ...e.attrs, agent_id: X } }))).edges.get(`agent:${X}>tool:terminal`).bg, 1);
});

test('a background task with no end seen stops running with its session, or for a Monitor once its timeout passed', () => {
  const OLD = NOW - 30 * 60e3;   // the session's last event: half an hour ago
  const bg = g => g.edges.get('main>tool:terminal').bg;
  const g = graph(launch('b1', 'Bash', OLD, { command: 'sleep 9999', run_in_background: true }));
  assert.equal(bg(g), 0);
  assert.equal(g.edges.get('main>tool:terminal').inflight, 0);
  // Then it counts as its launch result, marked as never seen to end.
  const down = g.edges.get('tool:terminal>main');
  same([down.n, down.bg, down.fails], [1, 0, 0]);
  assert.match(down.title, /Bash \(background task, no end notification seen\)/);
  // A Monitor's own timeout keeps it running while the session is quiet.
  assert.equal(bg(graph(monitor('m1', OLD, { timeout_ms: 3600e3 }))), 1);
  assert.equal(bg(graph(monitor('m1', OLD, { timeout_ms: 60e3 }))), 0);
  assert.equal(bg(graph(monitor('m1', OLD))), 0);
});

// ------------------------------------------------------------------ session end
// /exit as Claude Code logs it: a user_prompt naming the built-in command.
const exitCmd = (ts, name = 'exit', attrs = {}) =>
  log('user_prompt', { 'prompt.id': 'p-' + name + ts, command_name: name, command_source: 'builtin', prompt: '/' + name, ...attrs }, { ts });

test('exitedAt: the session ended at its last /exit, /quit or /clear, unless a log came after it', () => {
  const work = [log('user_prompt', { 'prompt.id': 'p1', prompt: 'hi' }, { ts: 10 }), log('api_request', { request_id: 'r1' }, { ts: 20 })];
  assert.equal(Graph.exitedAt(work), null);
  assert.equal(Graph.exitedAt([]), null);
  assert.equal(Graph.exitedAt([...work, exitCmd(30)]), 30);
  assert.equal(Graph.exitedAt([...work, exitCmd(30, 'quit')]), 30);   // an alias is logged as typed
  // /clear goes on in a new session (a new session.id): this one logs nothing more.
  assert.equal(Graph.exitedAt([...work, exitCmd(30, 'clear')]), 30);
  assert.equal(Graph.exitedAt([...work, exitCmd(30, 'clear'), log('api_request', { request_id: 'r2' }, { ts: 40 })]), null);
  assert.equal(Graph.exitedAt([...work, exitCmd(30, 'clear', { command_source: 'custom' })]), null);
  // Events arrive in any order: the latest log decides.
  assert.equal(Graph.exitedAt([exitCmd(30), ...work]), 30);
  // Without command_source (an older Claude Code), the command name is enough.
  assert.equal(Graph.exitedAt([...work, exitCmd(30, 'exit', { command_source: undefined })]), 30);
  // /restart or a resumed session logs its start-up events after the exit: running again.
  assert.equal(Graph.exitedAt([...work, exitCmd(30), log('managed_settings_resolved', {}, { ts: 40 })]), null);
  // ... until it exits again.
  assert.equal(Graph.exitedAt([...work, exitCmd(30), log('managed_settings_resolved', {}, { ts: 40 }), exitCmd(50)]), 50);
  // The exit's own interaction span may start after its prompt: spans don't bring the session back.
  assert.equal(Graph.exitedAt([...work, exitCmd(30), span('claude_code.interaction', { user_prompt: '/exit' }, { ts: 31 })]), 30);
  // Other commands, a custom or MCP command named exit, and plain prompts are no exit.
  for (const p of [exitCmd(30, 'compact'), exitCmd(30, 'restart'), exitCmd(30, 'exit', { command_source: 'custom' }),
    exitCmd(30, 'exit', { command_source: 'mcp' }), log('user_prompt', { prompt: '/exit' }, { ts: 30 })]) {
    assert.equal(Graph.exitedAt([...work, p]), null, JSON.stringify(p.attrs));
  }
  // An exit known only from a span is not read.
  assert.equal(Graph.exitedAt([...work, { ...exitCmd(30), kind: 'span' }]), null);
  // Logs of one millisecond keep the order Claude Code logged them in (event.sequence), in any arrival order.
  const restart = (ts, seq) => log('managed_settings_resolved', {}, { ts, seq });
  assert.equal(Graph.exitedAt([...work, { ...exitCmd(30), seq: 1 }, restart(30, 2)]), null);
  assert.equal(Graph.exitedAt([...work, restart(30, 2), { ...exitCmd(30), seq: 1 }]), null);
  assert.equal(Graph.exitedAt([...work, restart(30, 1), { ...exitCmd(30), seq: 2 }]), 30);
  // Without a sequence, the order they were stored in (their id).
  const first = exitCmd(30), then = restart(30);
  assert.equal(Graph.exitedAt([...work, then, first]), null);
  assert.equal(Graph.exitedAt([...work, restart(30), exitCmd(30)]), 30);
});

test('after /exit nothing runs: no call in flight, no background task, no running subagent', () => {
  const events = [
    log('user_prompt', { 'prompt.id': 'p1', prompt: 'go' }, { ts: T(0) }),
    ...launch('b1', 'Bash', T(1), { command: 'docker run x', run_in_background: true }),
    ...monitor('m1', T(2), { timeout_ms: 3600e3 }),
    log('tool_decision', { tool_use_id: 'r1', tool_name: 'Read', decision: 'accept' }, { ts: T(3) }),
    log('api_request', { agent_id: X, request_id: 'x1' }, { ts: T(4) }),
    log('api_request_body', { request_body_id: 'rb9', model: 'm' }, { ts: T(5), summary: { model: 'm', fingerprint: 'f9' } }),
  ];
  const state = g => ({
    terminal: g.edges.get('main>tool:terminal').inflight, bg: g.edges.get('main>tool:terminal').bg,
    read: g.edges.get('main>tool:read').inflight, model: g.edges.get('main>model:m').inflight, sub: g.nodes.get(`agent:${X}`).status,
  });
  // The model icon is drawn by an ended call; rb9 is the one still in flight.
  const ended = log('api_request', { request_id: 'r0', model: 'm' }, { ts: T(0) });
  same(state(graph([ended, ...events])), { terminal: 2, bg: 2, read: 1, model: 1, sub: 'running' });
  same(state(graph([ended, ...events, exitCmd(T(6))])), { terminal: 0, bg: 0, read: 0, model: 0, sub: 'stopped' });
  // Restarted (a log after the exit): running again.
  same(state(graph([ended, ...events, exitCmd(T(6)), log('managed_settings_resolved', {}, { ts: T(7) })])),
    { terminal: 2, bg: 2, read: 1, model: 1, sub: 'running' });
});

test('after /clear nothing of the cleared session runs, though its last event is recent', () => {
  // Reported: a background Bash with no task notification still showed as running on the
  // Terminal icon of a session cleared a minute before (the conversation went on in a new session).
  const events = [
    log('user_prompt', { 'prompt.id': 'p1', prompt: 'watch the log' }, { ts: T(0) }),
    ...launch('b1', 'Bash', T(1), { command: 'until grep -q done log; do sleep 2; done', run_in_background: true }),
    log('user_prompt', { 'prompt.id': 'p2', prompt: 'restart it' }, { ts: T(5) }),
  ];
  const term = g => { const e = g.edges.get('main>tool:terminal'); return { inflight: e.inflight, bg: e.bg, status: g.nodes.get('tool:terminal').status ?? null }; };
  same(term(graph(events)), { inflight: 1, bg: 1, status: 'running' });
  same(term(graph([...events, exitCmd(T(6), 'clear')])), { inflight: 0, bg: 0, status: null });
  assert.match(graph([...events, exitCmd(T(6), 'clear')]).edges.get('tool:terminal>main').title, /Bash \(background task, no end notification seen\)/);
});

test('a subagent\'s task notification is not a prompt of yours, and ends no terminal task', () => {
  // Reported: one prompt that started three subagents read "4 prompts" on the You icon. Claude
  // Code logs each subagent's end as a user_prompt holding a task notification.
  const agent = (tu, ts) => log('tool_result', { tool_use_id: tu, tool_name: 'Agent', success: 'true',
    tool_input: '{"description":"count","prompt":"count files","run_in_background":true}' }, { ts });
  const ends = [notify('ag1', T(9), 'completed', 'Agent "count" finished'), notify('ag2', T(10), 'failed'), notify('ag3', T(11))];
  const g = graph([log('user_prompt', { 'prompt.id': 'p1', prompt: 'count the files, three ways' }, { ts: T(0) }),
    agent('ag1', T(1)), agent('ag2', T(1)), agent('ag3', T(1)), ...ends,
    // Nor is the task a subagent was given, logged as its own prompt.
    log('user_prompt', { 'prompt.id': 'p2', agent_id: X, prompt: 'count files' }, { ts: T(2) })]);
  assert.equal(g.edges.get('user>main').n, 1);
  assert.equal(g.edges.get('user>main').l1, '1 prompt');
  assert.equal(g.nodes.get('user').sub, '1 prompt');
  same(g.nodes.get('user').list.map(e => e.attrs['prompt.id']), ['p1']);
  assert.equal(g.edges.has('main>tool:terminal'), false);
  // Without a prompt of yours logged, the notifications draw no You icon.
  const none = graph([agent('ag1', T(1)), ...ends]);
  assert.equal(none.nodes.has('user'), false);
  assert.equal(none.edges.has('user>main'), false);
});

test('a background flag cut off in the browser is read from the full stored event', async () => {
  const input = JSON.stringify({ command: 'x'.repeat(40), run_in_background: true });
  const fetched = [];
  const app2 = load({ now: NOW, fetch: url => {
    fetched.push(url);
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 2, attrs: { tool_input: input } }) });
  } });
  fetched.length = 0;   // the page's own request when it loads (/api/info)
  const res = log('tool_result', { tool_use_id: 'b1', tool_name: 'Bash', success: 'true', tool_input: input.slice(0, 30) + '…' }, { ts: T(1), id: 2 });
  res.truncated = true;
  const s = { id: 's1', events: [res], dirty: true };
  app2.buildSession(s);
  assert.equal(app2.Graph.buildGraph(s).edges.get('main>tool:terminal').bg, 0, 'unknown until the full event is in');
  same(fetched, ['/api/events/2']);
  await new Promise(r => setImmediate(r));
  assert.equal(app2.Graph.buildGraph(s).edges.get('main>tool:terminal').bg, 1);
  assert.equal(fetched.length, 1, 'fetched once');
  // A cut-off input that is not missing the flag needs no fetch.
  const app3 = load({ now: NOW, fetch: url => { fetched.push(url); return new Promise(() => {}); } });
  fetched.length = 1;
  const r3 = log('tool_result', { tool_use_id: 'b1', tool_name: 'Bash', success: 'true', tool_input: '{"run_in_background":false,"command":"ls","description":"li…' }, { ts: T(1), id: 3 });
  r3.truncated = true;
  assert.equal(app3.Graph.buildGraph(session(app3, [r3])).edges.get('main>tool:terminal').bg, 0);
  assert.equal(fetched.length, 1);
});

// A page whose full events are the given ones (by id), counting what it fetched.
const fullPage = (full, now = NOW) => {
  const fetched = [];
  const app = load({ now, fetch: url => {
    fetched.push(url);
    const ev = full[url.split('/').pop()];
    return Promise.resolve(ev ? { ok: true, json: () => Promise.resolve(ev) } : { ok: false, statusText: 'Not Found' });
  } });
  fetched.length = 0;   // the page's own request when it loads (/api/info)
  return { app, fetched };
};
// A tool_result whose input reached the browser cut off after `keep` characters.
const cutResult = (tu, name, input, keep, ts, id) => {
  const r = log('tool_result', { tool_use_id: tu, tool_name: name, success: 'true', tool_input: input.slice(0, keep) + '…' }, { ts, id });
  r.truncated = true;
  return r;
};

test('only a terminal tool has its cut-off input fetched to see whether it runs in the background', async () => {
  const big = JSON.stringify({ file_path: '/a.txt', content: 'x'.repeat(800) });
  for (const name of ['Write', 'Edit', 'Read', 'mcp_tool']) {
    const { app, fetched } = fullPage({ 5: { id: 5, attrs: { tool_input: big } } });
    const g = app.Graph.buildGraph(session(app, [cutResult('w1', name, big, 600, T(1), 5)]));
    await tick();
    assert.equal([...g.edges.values()].find(e => e.from === 'main' && e.cls === 'tout').bg, 0, name);
    same(fetched, [], name);
  }
});

test('a run_in_background value cut off in the browser is read from the full event, not taken as false', async () => {
  const input = JSON.stringify({ command: 'Start-Sleep 60', run_in_background: 'true' });
  const { app, fetched } = fullPage({ 6: { id: 6, attrs: { tool_input: input } } });
  const s = session(app, [cutResult('p1', 'PowerShell', input, input.indexOf('true"') + 2, T(1), 6)]);
  assert.match(s.events[0].attrs.tool_input, /"run_in_background":"tr…$/);
  app.Graph.buildGraph(s);
  same(fetched, ['/api/events/6']);
  await tick();
  assert.equal(app.Graph.buildGraph(s).edges.get('main>tool:terminal').bg, 1);
  // A boolean cut off the same way is read in full too.
  const b = JSON.stringify({ command: 'sleep 60', run_in_background: true });
  const p2 = fullPage({ 7: { id: 7, attrs: { tool_input: b } } });
  const s2 = session(p2.app, [cutResult('b1', 'Bash', b, b.indexOf('true') + 2, T(1), 7)]);
  p2.app.Graph.buildGraph(s2);
  await tick();
  assert.equal(p2.app.Graph.buildGraph(s2).edges.get('main>tool:terminal').bg, 1);
  // A complete value in a cut-off input needs no fetch (the command, first, is not cut either).
  const c = JSON.stringify({ command: 'ls', run_in_background: 'true', description: 'x'.repeat(50) });
  const p3 = fullPage({});
  assert.equal(p3.app.Graph.buildGraph(session(p3.app, [cutResult('b1', 'Bash', c, 60, T(1), 8)])).edges.get('main>tool:terminal').bg, 1);
  same(p3.fetched, []);
  // A fetch that failed leaves it a plain call.
  const p4 = load({ now: NOW, fetch: () => Promise.resolve({ ok: false, statusText: 'gone' }) });
  const s4 = session(p4, [cutResult('p1', 'PowerShell', input, input.indexOf('true"') + 2, T(1), 9)]);
  p4.Graph.buildGraph(s4);
  await tick();
  assert.equal(p4.Graph.buildGraph(s4).edges.get('main>tool:terminal').bg, 0);
});

test('a task notification settles a call whose launch result was never logged', () => {
  const decided = (tu, name) => log('tool_decision', { tool_use_id: tu, tool_name: name, decision: 'accept' }, { ts: T(1) });
  // It ended: one result, failed or not by its status, and nothing left running.
  for (const [st, fails] of [['completed', 0], ['failed', 1], ['killed', 1]]) {
    const g = graph([decided('m1', 'Monitor'), notify('m1', T(40), st)]);
    same([g.edges.get('main>tool:terminal').inflight, g.edges.get('main>tool:terminal').bg], [0, 0], st);
    const down = g.edges.get('tool:terminal>main');
    same([down.n, down.bg, down.fails], [1, 1, fails], st);
    assert.match(down.title, new RegExp(`Monitor${fails ? ` ✗ ${st}` : ''} \\(background task ${st} after 39\\.0s\\)`), st);
    assert.equal(g.edges.get('user>main'), undefined, st);
  }
  // Only notified while it streams: it runs in the background.
  const g = graph([decided('m1', 'Monitor'), notify('m1', T(40), 'running')]);
  same([g.edges.get('main>tool:terminal').inflight, g.edges.get('main>tool:terminal').bg], [1, 1]);
  assert.equal(g.edges.has('tool:terminal>main'), false);
});

test("a Monitor's timeout cut off in the browser is read from the full event", async () => {
  const OLD = NOW - 30 * 60e3;   // the session is quiet: only the timeout can keep it running
  for (const [input, keep] of [
    [JSON.stringify({ description: 'watch', command: 'y'.repeat(700), timeout_ms: 3600000 }), 600],   // cut before the field
    [JSON.stringify({ description: 'watch', timeout_ms: 3600000, command: 'y'.repeat(50) }), 40],     // cut inside the number
  ]) {
    const { app, fetched } = fullPage({ 3: { id: 3, attrs: { tool_input: input } } });
    const s = session(app, [cutResult('m1', 'Monitor', input, keep, OLD, 3)]);
    app.Graph.buildGraph(s);
    same(fetched, ['/api/events/3']);
    await tick();
    assert.equal(app.Graph.buildGraph(s).edges.get('main>tool:terminal').bg, 1);
    assert.equal(fetched.length, 1, 'fetched once');
  }
  // While its session is active nothing needs fetching (its command, first, is not cut).
  const input = JSON.stringify({ command: 'gh pr checks 3', description: 'y'.repeat(700), timeout_ms: 3600000 });
  const { app, fetched } = fullPage({});
  assert.equal(app.Graph.buildGraph(session(app, [cutResult('m1', 'Monitor', input, 600, T(1), 3)])).edges.get('main>tool:terminal').bg, 1);
  same(fetched, []);
});

test('an open tool panel is redrawn when a background task stops running without a notification', () => {
  const evs = [...launch('b1', 'Bash', NOW - 9 * 60e3, { command: 'sleep 9999', run_in_background: true })];
  const key = now => {
    const a = load({ now });
    const s = session(a, evs);
    const n = a.Graph.buildGraph(s).nodes.get('tool:terminal');
    return a.Graph.panelKey('tool:terminal', n, s);
  };
  // Same events, but the session has since gone quiet: the call no longer runs.
  assert.notEqual(key(NOW), key(NOW + 60 * 60e3));
  assert.equal(key(NOW), key(NOW + 1));
});

test('the tool panel tells a background task running from one that ended, and what its notification said', () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const evs = [...monitor('m1', T(1)), ...launch('b1', 'Bash', T(2), { command: 'make', run_in_background: true }), notify('b1', T(64), 'failed', 'Background command "make" failed (exit code 2)'),
    ...launch('b2', 'Bash', T(3), { command: 'ls' })];
  const n = dapp.Graph.buildGraph(session(dapp, evs)).nodes.get('tool:terminal');
  const rows = dapp.Graph.callList(n.list).filter(x => x.classList.contains('gcall')).map(x => x.textContent);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /Bash ✓ls$/);
  assert.match(rows[1], /Bash ✗ failedmakebackground task failed after 1m02s: Background command "make" failed \(exit code 2\)$/);
  assert.match(rows[2], /Monitor running in the backgroundgh pr checks 3$/);
});

test('the tool panel says why a call with no result no longer runs, instead of "running"', () => {
  const panel = now => {
    const dapp = load({ now, dom: fakeDom() });
    return events => {
      const n = dapp.Graph.buildGraph(session(dapp, events)).nodes.get('tool:read');
      return dapp.Graph.callList(n.list).filter(x => x.classList.contains('gcall')).map(x => x.children[0].children[4].textContent);
    };
  };
  const status = panel(NOW);
  const read = log('tool_decision', { tool_use_id: 'r1', request_id: 'rq1', tool_name: 'Read', decision: 'accept', tool_input: '{"file_path":"/a.txt"}' }, { ts: T(1) });
  const evs = [log('api_request', { request_id: 'rq1', model: 'm', query_source: 'repl_main_thread', duration_ms: 1000 }, { ts: T(1.5) }), read];
  same(status(evs), ['running']);
  // The session exited.
  same(status([...evs, exitCmd(T(2))]), ['no result logged (the session exited)']);
  // Restarted (a log after the exit): it runs again.
  same(status([...evs, exitCmd(T(2)), log('managed_settings_resolved', {}, { ts: T(3) })]), ['running']);
  // Its agent sent its next request, so every result it waited for had come: worded as in the list,
  // and more telling than the exit that followed.
  const next = log('api_request_body', { request_body_id: 'rb2', query_source: 'repl_main_thread' }, { ts: T(5) });
  same(status([...evs, next]), ['no result logged (its agent has already sent its next request)']);
  same(status([...evs, next, exitCmd(T(6))]), ['no result logged (its agent has already sent its next request)']);
  // Nothing more about it within the running window.
  same(panel(T(1) + 10 * 60e3)(evs), ['no result logged within 10 minutes']);
  same(panel(T(1) + 10 * 60e3 - 1)(evs), ['running']);
  // A call that has its result says so, exit or not.
  const done = [...evs, log('tool_result', { tool_use_id: 'r1', tool_name: 'Read', success: 'true' }, { ts: T(2) })];
  same(status([...done, exitCmd(T(3))]), ['✓']);
});

test('finishedTools ends a call only by a later send of the same agent and query source', () => {
  const t = (id, ts, who = 'main', qsrc = 'repl_main_thread') => ({ id, ts, who, qsrc });
  const sends = [{ ts: 5, who: 'main', qsrc: 'repl_main_thread' }, { ts: 9, who: 'main', qsrc: 'classifier' }, { ts: 3, who: X, qsrc: 'agent:custom' }];
  same([...Graph.finishedTools([
    t('later', 4),                        // the main thread sent at 5: over
    t('same-instant', 5),                 // sent at the same instant: not after it
    t('other-source', 6),                 // only the classifier sent after it
    t('subagent', 2, X, 'agent:custom'),  // its own agent sent at 3: over
    t('other-agent', 4, X, 'agent:custom'),
    t('unknown-source', 1, 'main', null),
  ], sends)].sort(), ['later', 'subagent']);
  same([...Graph.finishedTools([t('a', 1)], [])], []);
  assert.equal(Graph.sentAt({ name: 'api_request_body', ts_ms: 50, attrs: { duration_ms: 9 } }), 50);
  assert.equal(Graph.sentAt({ name: 'api_request', ts_ms: 50, attrs: { duration_ms: '20' } }), 30);
  assert.equal(Graph.sentAt({ name: 'api_error', ts_ms: 50, attrs: {} }), null);
});

test('a tool call whose result was never logged stops running once its agent sends its next request', () => {
  const ask = (rq, ts, attrs = {}) => log('api_request', { request_id: rq, model: 'm', query_source: 'repl_main_thread', duration_ms: 1000, ...attrs }, { ts });
  const decide = (tu, rq, ts, attrs = {}) => log('tool_decision', { tool_use_id: tu, request_id: rq, tool_name: 'Bash', decision: 'accept', ...attrs }, { ts });
  const running = g => g.edges.get('main>tool:terminal').inflight;
  // The request that asked for the tool ends after the decision, but was sent before it.
  const asked = [ask('rq1', T(2)), decide('tu1', 'rq1', T(1.5)), decide('tu2', 'rq1', T(1.6))];
  assert.equal(running(graph(asked)), 2, 'parallel calls of one response stay running');
  // The next request of the main thread, by its body or by its api_request (end minus duration).
  assert.equal(running(graph([...asked, log('api_request_body', { request_body_id: 'rb2', query_source: 'repl_main_thread' }, { ts: T(5) })])), 0);
  const g = graph([...asked, ask('rq2', T(8), { duration_ms: 2000 })]);
  assert.equal(running(g), 0);
  same(g.nodes.get('tool:terminal').list.map(c => !!c.running), [false, false]);
  // Calls of another query source (a permission classifier) or of a subagent say nothing about it.
  assert.equal(running(graph([...asked, ask('rqc', T(8), { query_source: 'auto_mode_classifier' })])), 2);
  assert.equal(running(graph([...asked, ask('rqx', T(8), { agent_id: X })])), 2);
  // A subagent's tool call ends with that subagent's next request.
  const sub = graph([ask('rs1', T(2), { agent_id: X, query_source: 'agent:custom' }), decide('tu9', 'rs1', T(1.5), { agent_id: X }),
    ask('rs2', T(9), { agent_id: X, query_source: 'agent:custom' })]);
  assert.equal(sub.edges.get(`agent:${X}>tool:terminal`).inflight, 0);
});

test('MCP tools are grouped by server', () => {
  const g = graph([
    log('tool_result', { tool_use_id: 'a', tool_name: 'mcp_tool', success: 'true', tool_parameters: '{"mcp_server_name":"github","mcp_tool_name":"list_prs"}' }, { ts: T(1) }),
    log('tool_result', { tool_use_id: 'b', tool_name: 'mcp__slack__send', success: 'true' }, { ts: T(2) }),
  ]);
  assert.equal(g.nodes.get('tool:mcp:github').label, 'github (MCP)');
  assert.equal(g.nodes.get('tool:mcp:github').list[0].label, 'list_prs');
  assert.ok(g.nodes.has('tool:mcp:slack'));
});

// ------------------------------------------------------------------ model calls in flight

const body = (rb, fp, ts, extra = {}) =>
  log('api_request_body', { request_body_id: rb, model: 'm', ...extra }, { ts, summary: { model: 'm', fingerprint: fp, last_user_text: 'same last message' } });
const inflight = g => g.edges.get('main>model:m')?.inflight ?? 0;

test('a retry of the same request (same fingerprint) is one call in flight', () => {
  assert.equal(inflight(graph([body('rb1', 'f1', T(1)), body('rb2', 'f1', T(2)), body('rb3', 'f1', T(3))])), 1);
});

test('parallel calls that share only the last user message each stay in flight', () => {
  assert.equal(inflight(graph([body('rb1', 'fA', T(1)), body('rb2', 'fB', T(1)), body('rb3', 'fC', T(2))])), 3);
});

test('the same request from different agents or query sources is not a retry', () => {
  const g = graph([body('rb1', 'f', T(1)), body('rb2', 'f', T(1), { query_source: 'compact' }), body('rb3', 'f', T(1), { agent_id: X })]);
  assert.equal(inflight(g), 2);
  assert.equal(g.edges.get(`agent:${X}>model:m`).inflight, 1);
  assert.equal(g.nodes.get(`agent:${X}`).rec.inflight, 1);
});

test('a response body, an api_error or an api_request ends a call in flight', () => {
  const g = graph([
    body('rb1', 'f1', T(1)),
    log('api_response_body', { request_body_id: 'rb1', request_id: 'r1' }, { ts: T(2) }),
    body('rb2', 'f2', T(3)),
    log('api_error', { model: 'm', duration_ms: 1000 }, { ts: T(4) }),
    body('rb3', 'f3', T(5)),
    log('api_request', { request_id: 'r3', model: 'm', duration_ms: 500 }, { ts: T(6) }),
    body('rb4', 'f4', T(7)),
  ]);
  assert.equal(inflight(g), 1);
  const e = g.edges.get('main>model:m');
  assert.equal(e.errors, 1);
  assert.equal(e.pl1, '⏳ 1 in flight');
});

// A "continue" request body: it names the assistant message it builds on.
const cont = (rb, prev, ts, extra = {}) =>
  log('api_request_body', { request_body_id: rb, model: 'm', ...extra }, { ts, summary: { model: 'm', n_messages: 1, previous_message_id: prev, fingerprint: 'f' + rb } });
const answered = (rb, ts, extra = {}) => log('api_response_body', { request_body_id: rb, request_id: 'rq-' + rb, ...extra }, { ts });

test('a call whose end was never logged is over once a later call of its agent has ended', () => {
  // rb1 got no response event (the inspector was down); rb2 continues from a message never logged.
  const g = graph([cont('rb1', 'msg_0', T(1)), cont('rb2', 'msg_lost', T(5)), answered('rb2', T(6))]);
  assert.equal(inflight(g), 0);
});

test('a later call that has not ended yet does not end an earlier one', () => {
  assert.equal(inflight(graph([cont('rb1', 'msg_0', T(1)), cont('rb2', 'msg_1', T(5))])), 2);
});

test('an ended call does not end the calls sent after it', () => {
  assert.equal(inflight(graph([cont('rb1', 'msg_0', T(1)), answered('rb1', T(2)), cont('rb2', 'msg_1', T(3))])), 1);
});

test('parallel calls from the same place stay in flight when one of them ends', () => {
  const g = graph([cont('rb1', 'msg_0', T(1)), cont('rb2', 'msg_0', T(2)), answered('rb2', T(3))]);
  assert.equal(inflight(g), 1);
  // Full requests: parallel calls send the same number of messages.
  const full = (rb, n, ts) => log('api_request_body', { request_body_id: rb, model: 'm' }, { ts, summary: { model: 'm', n_messages: n, fingerprint: 'f' + rb } });
  assert.equal(inflight(graph([full('rb1', 4, T(1)), full('rb2', 4, T(2)), answered('rb2', T(3))])), 1);
  assert.equal(inflight(graph([full('rb1', 4, T(1)), full('rb2', 6, T(2)), answered('rb2', T(3))])), 0);
});

test('calls sent at the same instant never end each other', () => {
  assert.equal(inflight(graph([cont('rb1', 'msg_0', T(1)), cont('rb2', 'msg_1', T(1)), answered('rb2', T(2))])), 1);
});

test('only the same agent and query source can move past a call', () => {
  const g = graph([
    cont('rb1', 'msg_0', T(1)),
    cont('rb2', 'msg_1', T(2), { query_source: 'compact' }), answered('rb2', T(3), { query_source: 'compact' }),
    cont('rb3', 'msg_2', T(2), { agent_id: X }), answered('rb3', T(3), { agent_id: X }),
  ]);
  assert.equal(inflight(g), 1);
});

test('a call ended by an api_error moves its agent past earlier calls too', () => {
  // The api_error closes the nearest open body (rb2); rb1, sent earlier from another place, is then over.
  const g = graph([cont('rb1', 'msg_0', T(1)), cont('rb2', 'msg_1', T(10)), log('api_error', { model: 'm', duration_ms: 500 }, { ts: T(11) })]);
  assert.equal(inflight(g), 0);
});

test('a request without a known place in the conversation is never moved past', () => {
  const g = graph([
    log('api_request_body', { request_body_id: 'rb1', model: 'm' }, { ts: T(1) }),
    cont('rb2', 'msg_1', T(2)), answered('rb2', T(3)),
  ]);
  assert.equal(inflight(g), 1);
});

test('supersededCalls needs only two later places to decide', () => {
  const c = (id, ts, pos, ended = false) => ({ id, ts, who: 'main', qsrc: 'q', pos, ended });
  same([...Graph.supersededCalls([c('a', 1, 'p1'), c('b', 2, 'p2', true), c('d', 3, 'p1', true), c('e', 4, 'p3', true)])].sort(), ['a']);
  // Its own place among the later ended calls does not save it when another place is there too.
  same([...Graph.supersededCalls([c('a', 1, 'p1'), c('b', 2, 'p1', true), c('d', 3, 'p2', true)])], ['a']);
  same([...Graph.supersededCalls([c('a', 1, 'p1'), c('b', 2, 'p1', true)])], []);
  same([...Graph.supersededCalls([c('a', 1, null), c('b', 2, 'p2', true)])], []);
  assert.equal(Graph.convPos({ previous_message_id: 'm1', n_messages: 1 }), 'm:m1');
  assert.equal(Graph.convPos({ n_messages: 0 }), 'n:0');
  assert.equal(Graph.convPos({}), null);
  assert.equal(Graph.convPos(undefined), null);
});

test('a prompt suggestion with no end is over once the next user prompt is logged', () => {
  // Claude Code drafts the user's next prompt in the background and drops the draft, logging
  // nothing, when the user sends a prompt of their own.
  const suggest = (rb, ts) => body(rb, 'f' + rb, ts, { query_source: 'prompt_suggestion' });
  const prompt = ts => log('user_prompt', { prompt: 'next' }, { ts });
  assert.equal(inflight(graph([suggest('rb1', T(1))])), 1, 'no prompt yet: it may still be running');
  assert.equal(inflight(graph([suggest('rb1', T(1)), prompt(T(5))])), 0);
  // A prompt sent before the suggestion, or at the same instant, does not end it.
  assert.equal(inflight(graph([prompt(T(0)), suggest('rb1', T(1))])), 1);
  assert.equal(inflight(graph([prompt(T(1)), suggest('rb1', T(1))])), 1);
  // Other query sources wait for their own end.
  assert.equal(inflight(graph([body('rb1', 'f1', T(1), { query_source: 'repl_main_thread' }), prompt(T(5))])), 1);
  // A prompt that came from a span (no log) counts too.
  assert.equal(inflight(graph([suggest('rb1', T(1)), span('claude_code.interaction', { 'prompt.id': 'p9', user_prompt: 'next' }, { ts: T(5) })])), 0);
});

test('dismissedSuggestions keeps suggestions that ended or came after the last prompt', () => {
  const c = (id, ts, qsrc = 'prompt_suggestion', ended = false) => ({ id, ts, qsrc, ended });
  same([...Graph.dismissedSuggestions([c('a', 1), c('b', 3), c('c', 1, 'repl_main_thread'), c('d', 1, 'prompt_suggestion', true)], [2])], ['a']);
  same([...Graph.dismissedSuggestions([c('a', 1)], [])], []);
});

test('a body older than the running window is not in flight', () => {
  assert.equal(inflight(graph([body('rb1', 'f', NOW - 3600e3)])), 0);
});

test('a request without a fingerprint is never merged with another', () => {
  const g = graph([
    log('api_request_body', { request_body_id: 'a', model: 'm' }, { ts: T(1) }),
    log('api_request_body', { request_body_id: 'b', model: 'm' }, { ts: T(1) }),
  ]);
  assert.equal(inflight(g), 2);
});

// ------------------------------------------------------------------ models, user, refusals

test('model icons count calls, cost, errors, refusals and fallbacks', () => {
  const g = graph([
    log('user_prompt', { prompt: 'hi' }, { ts: T(0) }),
    log('api_request', { request_id: 'r1', model: 'claude-opus-5-5', input_tokens: 100, cache_read_tokens: 50, cache_creation_tokens: 25, output_tokens: 10, cost_usd: 0.5 }, { ts: T(1) }),
    log('assistant_response', { request_id: 'r1' }, { ts: T(1) }),
    log('api_error', { request_id: 'r2', model: 'claude-opus-5-5' }, { ts: T(2) }),
    log('api_refusal', { request_id: 'r3', model: 'claude-opus-5-5' }, { ts: T(3) }),
    log('api_refusal', { request_id: 'r4', model: 'claude-opus-5-5', server_fallback_hop: true }, { ts: T(4) }),
  ]);
  const m = g.nodes.get('model:claude-opus-5-5');
  assert.equal(m.label, 'Opus 5.5');
  assert.equal(m.sub, '1 call · $0.500');
  assert.equal(m.sub2, '1 error · 🚫 1 refused · ↪ 1 to fallback');
  const up = g.edges.get('main>model:claude-opus-5-5');
  assert.equal(up.l1, '175 tok');
  assert.equal(up.l2, '1 call · 1 error · 🚫 1 refused · ↪ 1 to fallback');
  assert.equal(g.edges.get('model:claude-opus-5-5>main').l1, '10 tok');
  assert.equal(g.edges.get('user>main').l1, '1 prompt');
  assert.equal(g.edges.get('main>user').l1, '1 reply');
  assert.equal(g.nodes.get('main').sub, '1 call · $0.500');
});

test('a refusal only the response body or the span reports counts too, once, and marks the model and its arrow', () => {
  const body = (rq, ts, summary) => log('api_response_body', { request_id: rq, request_body_id: 'b-' + rq }, { ts, summary: { text: '', tool_uses: [], ...summary } });
  // Another exporter (no api_refusal): the body's stop_reason, as the session that asked for this logged it.
  const g = graph([
    log('user_prompt', { prompt: 'find the list' }, { ts: T(0) }),
    body('r1', T(1), { model: 'claude-sonnet-5-5', stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'flagged' } }),
    log('api_request', { request_id: 'r1', model: 'claude-sonnet-5-5', input_tokens: 4, cache_creation_tokens: 631, output_tokens: 2, cost_usd: 0.0016 }, { ts: T(1) }),
  ]);
  const m = g.nodes.get('model:claude-sonnet-5-5'), up = g.edges.get('main>model:claude-sonnet-5-5');
  assert.equal(m.sub, '1 call · $0.0016');   // still a call, with its cost
  assert.equal(m.sub2, '🚫 1 refused');
  assert.equal(m.flag, 'refused');
  assert.equal(up.l2, '1 call · 🚫 1 refused');
  assert.equal(up.flag, 'refused');
  // Claude Code logs api_refusal and the body says so too: one refusal, not two.
  const cc = graph([
    body('r1', T(1), { model: 'claude-opus-5-5', stop_reason: 'refusal' }),
    log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
    log('api_refusal', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
  ]);
  assert.equal(cc.nodes.get('model:claude-opus-5-5').sub2, '🚫 1 refused');
  // Only the span: its stop_reason (the span stands in for the api_request).
  const sp = graph([span('claude_code.llm_request', { request_id: 'r1', model: 'claude-opus-5-5', stop_reason: 'refusal', success: true }, { ts: T(1), end: T(2) })]);
  assert.equal(sp.nodes.get('model:claude-opus-5-5').flag, 'refused');
  // Some of an arrow's calls refused: reddened, not red. A model that never refused: no mark.
  const some = graph([
    body('r1', T(1), { model: 'claude-opus-5-5', stop_reason: 'refusal' }),
    log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
    log('api_request', { request_id: 'r2', model: 'claude-opus-5-5' }, { ts: T(2) }),
    log('api_request', { request_id: 'r3', model: 'claude-haiku-5-5' }, { ts: T(3) }),
  ]);
  assert.equal(some.edges.get('main>model:claude-opus-5-5').flag, 'some-refused');
  assert.equal(some.nodes.get('model:claude-haiku-5-5').flag, '');
  assert.equal(some.edges.get('main>model:claude-haiku-5-5').flag, '');
});

test('a fallback only the response body reports is counted on the model that refused', () => {
  const g = graph([
    log('api_response_body', { request_id: 'r1', request_body_id: 'b1' }, { ts: T(1), summary: { model: 'claude-sonnet-5-5', text: 'ok', tool_uses: [], stop_reason: 'end_turn',
      fallbacks: [{ from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' }] } }),
    log('api_request', { request_id: 'r1', model: 'claude-sonnet-5-5' }, { ts: T(1) }),
  ]);
  const opus = g.nodes.get('model:claude-opus-5-5');
  assert.equal(opus.sub2, '↪ 1 to fallback');
  assert.equal(opus.flag, 'fallback');
  assert.equal(g.nodes.get('model:claude-sonnet-5-5').flag, '');
  assert.equal(g.edges.get('main>model:claude-opus-5-5').flag, '');   // answered: not a refused arrow
  // The api_refusal hop and the existing count: one fallback, on the model that refused.
  const cc = graph([
    log('api_refusal', { request_id: 'r1', model: 'claude-opus-5-5', server_fallback_hop: true }, { ts: T(1) }),
    log('api_response_body', { request_id: 'r1', request_body_id: 'b1' }, { ts: T(1), summary: { model: 'claude-sonnet-5-5', fallback_served: true, fallbacks: [] } }),
    log('api_request', { request_id: 'r1', model: 'claude-sonnet-5-5' }, { ts: T(1) }),
  ]);
  assert.equal(cc.nodes.get('model:claude-opus-5-5').sub2, '↪ 1 to fallback');
  assert.equal(cc.nodes.get('model:claude-sonnet-5-5').sub2, '');
});

test('refusedCalls tells refused from fallback calls, with what the body says, by request id', () => {
  const r = Graph.refusedCalls([
    // Named by its request body alone: rb2rq gives its request id.
    log('api_refusal', { request_body_id: 'b1', model: 'claude-opus-5-5', category: 'cyber' }, { ts: T(1) }),
    log('api_response_body', { request_id: 'r2', request_body_id: 'b2' }, { ts: T(2), summary: { model: 'claude-sonnet-5-5', stop_reason: 'refusal',
      stop_details: { category: 'bio', explanation: 'no', recommended_model: 'claude-haiku-5-5' }, fallbacks: [{ from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' }] } }),
    log('api_refusal', { request_id: 'r3', model: 'claude-opus-5-5', server_fallback_hop: 'true' }, { ts: T(3) }),
    log('api_response_body', { request_id: 'r4', request_body_id: 'b4' }, { ts: T(4), summary: { model: 'm', stop_reason: 'end_turn', fallbacks: [] } }),
    log('api_request', { request_id: 'r5', model: 'm', stop_reason: 'end_turn' }, { ts: T(5) }),
    log('api_refusal', { model: 'm' }, { ts: T(6) }),   // no request to file it under
  ], new Map([['b1', 'r1']]));
  same([...r.keys()], ['r1', 'r2', 'r3']);
  same(r.get('r1'), { kind: 'refused', model: 'claude-opus-5-5', served: null, category: 'cyber', explanation: null, recommended: null, logged: true });
  // Refused by the fallback model too: the call ended in the refusal, by the model that served it last.
  same(r.get('r2'), { kind: 'refused', model: 'claude-sonnet-5-5', served: 'claude-sonnet-5-5', category: 'bio', explanation: 'no', recommended: 'claude-haiku-5-5', logged: false });
  same(r.get('r3'), { kind: 'fallback', model: 'claude-opus-5-5', served: null, category: null, explanation: null, recommended: null, logged: true });
  assert.equal(Graph.refusalText(r.get('r2'), 50), '🚫 refused by Sonnet 5.5 · bio: no · retry on Haiku 5.5');
  assert.equal(Graph.refusalText(r.get('r3')), '↪ Opus 5.5 refused → answered by another model');
  assert.equal(Graph.refusalText({ kind: 'refused', model: null }), '🚫 refused');
  assert.equal(Graph.refusalText(null), '');
  // What a record leaves out: no attributes, no model in the body, a fallback block without its `to`.
  const sparse = Graph.refusedCalls([
    { ...log('api_refusal', {}, { ts: T(1) }), attrs: undefined },
    log('api_response_body', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(2), summary: { stop_reason: 'refusal' } }),
    log('api_response_body', { request_id: 'r2' }, { ts: T(3), summary: { model: 'claude-sonnet-5-5', fallbacks: [{ from: null, to: null }] } }),
    log('api_response_body', { request_id: 'r3' }, { ts: T(4), summary: { fallbacks: [{ from: 'claude-opus-5-5', to: null }] } }),
  ]);
  same([...sparse.keys()], ['r1', 'r2', 'r3']);
  assert.equal(sparse.get('r1').model, 'claude-opus-5-5');   // the record's own model
  assert.equal(sparse.get('r1').served, null);
  assert.equal(sparse.get('r2').served, 'claude-sonnet-5-5');   // the body's model answered
  assert.equal(Graph.refusalText(sparse.get('r2')), '↪ the model refused → answered by Sonnet 5.5');
  assert.equal(sparse.get('r3').served, null);
});

// ------------------------------------------------------------------ calls behind a model icon

const callsOf = (s, model) => Graph.modelCalls(Graph.buildGraph(s).nodes.get('model:' + model), s.rows).map(x => ({ key: x.row.key, who: x.who, badge: x.row.view.badge }));

test('a model icon lists its calls as the list rows, newest first, each once, with the agent that made it', () => {
  const s = session(app, [
    log('api_request_body', { request_body_id: 'rb1', model: 'm' }, { ts: T(1), summary: { model: 'm', fingerprint: 'f1' } }),
    log('api_response_body', { request_body_id: 'rb1', request_id: 'r1' }, { ts: T(2) }),
    log('api_request', { request_id: 'r1', model: 'm', cost_usd: 0.1 }, { ts: T(2) }),
    log('api_request', { agent_id: X, request_id: 'r2', model: 'm' }, { ts: T(3) }),
    log('api_error', { model: 'm', status_code: 529 }, { ts: T(4) }),
    log('api_refusal', { request_id: 'r3', model: 'm' }, { ts: T(5) }),
    log('api_request', { request_id: 'r4', model: 'other' }, { ts: T(6) }),
  ]);
  const errKey = s.rows.find(r => r.view.badge === 'api error').key;
  same(callsOf(s, 'm'), [
    { key: 'api:rq:r3', who: 'main', badge: 'refused' },
    { key: errKey, who: 'main', badge: 'api error' },
    { key: 'api:rq:r2', who: 'agent:' + X, badge: 'api' },
    // Body, response body and api_request of one call are one row, under its request_body_id.
    { key: 'api:rb:rb1', who: 'main', badge: 'api' },
  ]);
  same(callsOf(s, 'other'), [{ key: 'api:rq:r4', who: 'main', badge: 'api' }]);
});

test('a model icon lists a call still waiting for its response, and a call known only from its span', () => {
  const s = session(app, [
    log('api_request', { request_id: 'r1', model: 'm' }, { ts: T(1) }),
    span('claude_code.llm_request', { request_id: 'r2', model: 'm', success: true }, { ts: T(2) }),
    log('api_request_body', { request_body_id: 'rb3', model: 'm' }, { ts: T(3), summary: { model: 'm', fingerprint: 'f3' } }),
  ]);
  same(callsOf(s, 'm').map(x => x.key), ['api:rb:rb3', 'api:rq:r2', 'api:rq:r1']);
  assert.match(s.rows.find(r => r.key === 'api:rb:rb3').view.l1, /waiting for response/);
});

test('a body an unpaired end closes makes no icon of its own, and a call with no list row is left out', () => {
  // (A body that never ended draws its model's icon: see cancelled.test.mjs.)
  const s = session(app, [
    log('api_request', { request_id: 'r1', model: 'm' }, { ts: T(1) }),
    // Sent long ago: the api_request with no response body is its end (the nearest open body), so it counts on m.
    log('api_request_body', { request_body_id: 'old', model: 'gone' }, { ts: T(-3600) }),
  ]);
  const g = Graph.buildGraph(s);
  assert.equal(g.nodes.has('model:gone'), false);
  assert.equal(g.nodes.has('model:unknown'), false);
  same(Graph.modelCalls(g.nodes.get('model:m'), []), []);
  same(Graph.modelCalls(g.nodes.get('model:m'), undefined), []);
  same(Graph.modelCalls(g.nodes.get('model:m'), s.rows).map(x => x.row.key), ['api:rq:r1']);
});

// The panel's call list, built in a fake DOM (one page per test: the list remembers what is open).
const panelCalls = (dapp, s, model = 'm') => {
  const n = dapp.Graph.buildGraph(s).nodes.get('model:' + model);
  return dapp.Graph.modelCallList(n, s.rows).filter(Boolean);
};
const entries = list => list.filter(x => x.classList.contains('gmcall'));
const tick = () => new Promise(r => setImmediate(r));

test('the model panel lists each call with its key facts, and a click opens and closes that call alone', async () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const s = session(dapp, [
    log('api_request_body', { request_body_id: 'rb1', model: 'm' }, { ts: T(1), summary: { model: 'm', fingerprint: 'f1', n_messages: 3, last_user_text: 'fix the bug' } }),
    log('api_response_body', { request_body_id: 'rb1', request_id: 'r1' }, { ts: T(2), summary: { model: 'm', text: 'Done.', stop_reason: 'max_tokens' } }),
    log('api_request', { request_id: 'r1', model: 'm', cost_usd: 0.25, input_tokens: 1200, output_tokens: 34, duration_ms: 900 }, { ts: T(2) }),
    log('api_request', { agent_id: X, request_id: 'r2', model: 'm', query_source: 'agent:custom' }, { ts: T(3) }),
    log('api_error', { model: 'm', status_code: 529, error: 'overloaded' }, { ts: T(4) }),
  ]);
  let list = panelCalls(dapp, s);
  assert.equal(list[0].textContent, 'Calls (3), newest first');
  assert.equal(list.some(x => x.classList.contains('gmore')), false);
  const text = () => entries(list).map(e => e.textContent);
  const [err, sub, first] = text();
  assert.match(err, /api error.*529 overloaded/);
  // The caller, by icon key here (names come from the drawn graph; the browser test checks those).
  assert.match(sub, /agent:custom.*agent:a1111111111111111/);
  // Tokens in/out, cost, duration; the stop reason when unusual; the response and the request's last user message.
  assert.match(first, /max_tokens.*main1\.2k\/34 · \$0\.250 · 900ms.*Done\..*3 msgs · “fix the bug”/);
  assert.equal(entries(list)[2].getAttribute('data-row'), 'api:rb:rb1');

  entries(list)[2].findAll('gch')[0].click();
  list = panelCalls(dapp, s);
  same(entries(list).map(e => e.classList.contains('open')), [false, false, true]);
  // The open call holds the list view's details: its tabs, once its events are in.
  const det = entries(list)[2].findAll('r-detail')[0];
  assert.match(det.textContent, /loading/);
  await tick();
  same(det.findAll('tab').map(t => t.textContent), ['Overview', 'Request', 'Response', 'Raw JSON']);
  assert.equal(entries(list)[0].findAll('r-detail').length, 0);

  entries(list)[0].findAll('gch')[0].click();
  list = panelCalls(dapp, s);
  same(entries(list).map(e => e.classList.contains('open')), [true, false, true]);
  entries(list)[2].findAll('gch')[0].click();
  list = panelCalls(dapp, s);
  same(entries(list).map(e => e.classList.contains('open')), [true, false, false]);
});

test('a call opens and closes from the keyboard, and says whether it is open', () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const s = session(dapp, [log('api_request', { request_id: 'r1', model: 'm' }, { ts: T(1) })]);
  const head = () => entries(panelCalls(dapp, s))[0].findAll('gch')[0];
  assert.equal(head().getAttribute('tabindex'), '0');
  assert.equal(head().getAttribute('role'), 'button');
  assert.equal(head().getAttribute('aria-expanded'), 'false');
  assert.equal(head().keydown('a'), false);   // other keys do nothing
  assert.equal(head().getAttribute('aria-expanded'), 'false');
  assert.equal(head().keydown('Enter'), true);
  assert.equal(head().getAttribute('aria-expanded'), 'true');
  assert.equal(entries(panelCalls(dapp, s))[0].findAll('r-detail').length, 1);
  // Space toggles too, without scrolling the panel (preventDefault).
  assert.equal(head().keydown(' '), true);
  assert.equal(head().getAttribute('aria-expanded'), 'false');
  assert.equal(entries(panelCalls(dapp, s))[0].findAll('r-detail').length, 0);
});

test('an open call stays open when a response body merges its row with its request body', () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const body = log('api_request_body', { request_body_id: 'rb1', model: 'm' }, { ts: T(1), summary: { model: 'm', fingerprint: 'f1' } });
  const req = log('api_request', { request_id: 'r1', model: 'm' }, { ts: T(2) });
  // The response body, which links the two, has not arrived: two rows.
  let s = session(dapp, [body, req]);
  let list = panelCalls(dapp, s);
  same(entries(list).map(e => e.getAttribute('data-row')), ['api:rq:r1', 'api:rb:rb1']);
  entries(list)[0].findAll('gch')[0].click();
  s = session(dapp, [body, req, log('api_response_body', { request_body_id: 'rb1', request_id: 'r1' }, { ts: T(2) })]);
  list = panelCalls(dapp, s);
  same(entries(list).map(e => [e.getAttribute('data-row'), e.classList.contains('open')]), [['api:rb:rb1', true]]);
  // Closing it closes it under both keys.
  entries(list)[0].findAll('gch')[0].click();
  same(entries(panelCalls(dapp, s)).map(e => e.classList.contains('open')), [false]);
  same(entries(panelCalls(dapp, session(dapp, [body, req]))).map(e => e.classList.contains('open')), [false, false]);
});

test('a panel refresh keeps the elements of unchanged calls and of open details whose events are unchanged', async () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const events = [
    log('api_request', { request_id: 'r1', model: 'm' }, { ts: T(1) }),
    log('api_request', { request_id: 'r2', model: 'm' }, { ts: T(2) }),
  ];
  let s = session(dapp, events);
  let list = panelCalls(dapp, s);
  const call = key => entries(list).find(e => e.getAttribute('data-row') === key);
  call('api:rq:r1').findAll('gch')[0].click();
  list = panelCalls(dapp, s);
  const open = call('api:rq:r1'), det = open.findAll('r-detail')[0], other = call('api:rq:r2');
  await tick();
  det.marker = 'expanded by the user';
  // Unrelated new events, another call, Show more, opening another call: the open call is untouched.
  s = session(dapp, [...events, log('user_prompt', { prompt: 'next' }, { ts: T(3) }), log('api_request', { request_id: 'r3', model: 'm' }, { ts: T(4) })]);
  list = panelCalls(dapp, s);
  assert.equal(entries(list).length, 3);
  assert.equal(call('api:rq:r1'), open);
  assert.equal(call('api:rq:r2'), other);
  call('api:rq:r2').findAll('gch')[0].click();
  list = panelCalls(dapp, s);
  assert.equal(call('api:rq:r1'), open);
  assert.notEqual(call('api:rq:r2'), other);   // the toggled call is rebuilt
  assert.equal(call('api:rq:r1').findAll('r-detail')[0].marker, 'expanded by the user');
  // New events of the open call itself rebuild its details.
  s = session(dapp, [...s.events, log('api_refusal', { request_id: 'r1', model: 'm', server_fallback_hop: true }, { ts: T(5) })]);
  list = panelCalls(dapp, s);
  assert.notEqual(call('api:rq:r1'), open);
  assert.equal(call('api:rq:r1').classList.contains('open'), true);
  assert.equal('marker' in call('api:rq:r1').findAll('r-detail')[0], false);
});

test('an open call whose summary changes but whose events do not keeps its details', async () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const body = (rb, n, ts) => log('api_request_body', { request_body_id: rb, model: 'm' }, { ts, summary: { model: 'm', n_messages: n, fingerprint: 'f' + rb } });
  const events = [body('rb1', 1, T(1)), body('rb2', 3, T(2))];
  let s = session(dapp, events);
  let list = panelCalls(dapp, s);
  const call = key => entries(list).find(e => e.getAttribute('data-row') === key);
  call('api:rb:rb1').findAll('gch')[0].click();
  list = panelCalls(dapp, s);
  assert.match(call('api:rb:rb1').textContent, /waiting for response/);
  const box = call('api:rb:rb1'), det = box.findAll('r-detail')[0];
  await tick();
  det.marker = 'expanded by the user';
  // A later call from further on ends, so rb1 is no longer waiting: its summary changes, its events don't.
  s = session(dapp, [...events, log('api_response_body', { request_body_id: 'rb2', request_id: 'r2' }, { ts: T(3) }), log('api_request', { request_id: 'r2', model: 'm' }, { ts: T(3) })]);
  list = panelCalls(dapp, s);
  assert.match(call('api:rb:rb1').textContent, /no response logged/);
  assert.notEqual(call('api:rb:rb1'), box);
  assert.equal(call('api:rb:rb1').findAll('r-detail')[0], det);
  assert.equal(det.marker, 'expanded by the user');
});

test('an open call pushed behind Show more by newer calls keeps its element for when it is shown again', () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const events = Array.from({ length: 40 }, (_, i) => log('api_request', { request_id: 'r' + i, model: 'm' }, { ts: T(i) }));
  let s = session(dapp, events);
  let list = panelCalls(dapp, s);
  entries(list)[39].findAll('gch')[0].click();
  list = panelCalls(dapp, s);
  const box = entries(list)[39];
  assert.equal(box.getAttribute('data-row'), 'api:rq:r0');
  s = session(dapp, [...events, log('api_request', { request_id: 'r40', model: 'm' }, { ts: T(40) })]);
  list = panelCalls(dapp, s);
  assert.equal(entries(list).includes(box), false);
  list.find(x => x.classList.contains('gmore')).click();
  list = panelCalls(dapp, s);
  assert.equal(entries(list)[40], box);
  assert.equal(box.classList.contains('open'), true);
});

test('a panel refresh puts its new elements around the kept ones without moving them', () => {
  const dom = fakeDom(), dapp = load({ now: NOW, dom }), { document } = dom;
  const div = name => { const d = document.createElement('div'); d.className = name; return d; };
  const panel = div('gbody');
  const names = () => panel.childNodes.map(c => c.className);
  const [facts, table, call1, call2] = ['facts', 'table', 'call1', 'call2'].map(div);
  dapp.Graph.reconcile(panel, [facts, table, call1, call2]);
  same(names(), ['facts', 'table', 'call1', 'call2']);
  // A refresh: new facts and table, the same calls, and a new call on top.
  const [facts2, table2, call0] = ['facts2', 'table2', 'call0'].map(div);
  dapp.Graph.reconcile(panel, [facts2, table2, call0, call1, call2]);
  same(names(), ['facts2', 'table2', 'call0', 'call1', 'call2']);
  assert.equal(facts.parentNode, null);
  assert.equal(call1.detached, 0);
  assert.equal(call2.detached, 0);
  // Elements whose order changes are moved into place; a call no longer listed is taken out.
  dapp.Graph.reconcile(panel, [call2, call1]);
  same(names(), ['call2', 'call1']);
  assert.equal(call0.parentNode, null);
  dapp.Graph.reconcile(panel, []);
  same(names(), []);
});

test('the model panel lists the latest 40 calls, and Show more lists the rest', () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const s = session(dapp, Array.from({ length: 85 }, (_, i) => log('api_request', { request_id: 'r' + i, model: 'm' }, { ts: T(i) })));
  let list = panelCalls(dapp, s);
  assert.equal(list[0].textContent, 'Latest 40 of 85 calls');
  assert.equal(entries(list).length, 40);
  assert.equal(entries(list)[0].getAttribute('data-row'), 'api:rq:r84');
  const more = () => list.find(x => x.classList.contains('gmore'));
  assert.equal(more().textContent, 'Show 40 more');
  more().click();
  list = panelCalls(dapp, s);
  assert.equal(entries(list).length, 80);
  assert.equal(more().textContent, 'Show 5 more');
  more().click();
  list = panelCalls(dapp, s);
  assert.equal(list[0].textContent, 'Calls (85), newest first');
  assert.equal(entries(list).length, 85);
  assert.equal(more(), undefined);
});

test('the model panel shows no call list when no call has a list row', () => {
  const dapp = load({ now: NOW, dom: fakeDom() });
  const s = session(dapp, [log('api_request', { request_id: 'r1', model: 'm' }, { ts: T(1) })]);
  const n = dapp.Graph.buildGraph(s).nodes.get('model:m');
  assert.equal(dapp.Graph.modelCallList(n, []).length, 0);
  assert.equal(dapp.Graph.modelCallList(n, s.rows).length > 0, true);
});

test('modelShort', () => {
  assert.equal(Graph.modelShort('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(Graph.modelShort('claude-opus-5-5[1m]'), 'Opus 5.5');
  assert.equal(Graph.modelShort('claude-sonnet-4-5-20250929'), 'Sonnet 4.5');
  assert.equal(Graph.modelShort('us.anthropic.claude-haiku-5-5-v1:0'), 'Haiku 5.5');
  assert.equal(Graph.modelShort('claude-fable-5-2'), 'Fable 5.2');
  assert.equal(Graph.modelShort('claude-mythos-5-2'), 'Mythos 5.2');
  assert.equal(Graph.modelShort('claude-mythos-5-1[1m]'), 'Mythos 5.1');
  assert.equal(Graph.modelShort('gpt-x'), 'gpt-x');
  assert.equal(Graph.modelShort(''), 'unknown model');
});

test('modelColor gives each Claude family its own colour, and an unknown model grey', () => {
  assert.equal(Graph.modelColor('claude-opus-5-5'), 'var(--purple)');
  assert.equal(Graph.modelColor('claude-sonnet-5-5'), 'var(--blue)');
  assert.equal(Graph.modelColor('claude-haiku-5-5'), 'var(--green)');
  assert.equal(Graph.modelColor('claude-fable-5-2'), 'var(--yellow)');
  assert.equal(Graph.modelColor('claude-mythos-5-2'), 'var(--cyan)');
  assert.equal(Graph.modelColor('some-other-model'), 'var(--muted)');
  assert.equal(Graph.modelMark(Graph.modelShort('claude-mythos-5-2')), 'M');
});

// ------------------------------------------------------------------ terminal commands

// ------------------------------------------------------------------ values cut off by the websocket preview

test('a cut-off tool_input still yields the fields that arrived whole', () => {
  const g = graph([
    log('tool_decision', { tool_use_id: 'ag1', tool_name: 'Agent', decision: 'accept',
      tool_input: '{"description":"look \\"around\\"","run_in_background":false,"prompt":"Investigate the fla…' }, { ts: T(0) }),
  ]);
  assert.equal(g.nodes.get('agent:call:ag1').desc, 'look "around"');
  assert.equal(g.nodes.get('agent:call:ag1').prompt, 'Investigate the fla…');
});

test('terminal arrows come from what the server read in the whole command, also when the page got it cut off', () => {
  const fetched = [];
  const app2 = load({ now: NOW, fetch: url => { fetched.push(url); return new Promise(() => {}); } });
  // What the page asks once it loads (/api/info) is not for drawing.
  fetched.length = 0;
  const dec = log('tool_decision', { tool_use_id: 't', tool_name: 'Bash', decision: 'accept',
    tool_parameters: '{"full_command":"cat a.txt && cat b.t…' }, { ts: T(0), id: 1, effects: { read: ['a.txt', 'b.txt'], write: ['out.txt'] } });
  dec.truncated = true;
  const res = log('tool_result', { tool_use_id: 't', tool_name: 'Bash', success: 'true' }, { ts: T(1), id: 2 });
  const s = { id: 's1', events: [dec, res], dirty: true };
  app2.buildSession(s);
  // At once: no waiting for the stored event, the preview is never read for targets.
  const g = app2.Graph.buildGraph(s);
  same(g.edges.get('tool:terminal>tool:read').calls[0].files, ['a.txt', 'b.txt']);
  same(g.edges.get('tool:terminal>tool:write').calls[0].files, ['out.txt']);
  assert.equal(g.edges.get('tool:terminal>tool:read').calls[0].cmd, 'cat a.txt && cat b.t…', 'shown as previewed');
  same(fetched, [], 'nothing fetched to draw the arrows');
});

test('the result\'s effects win over the decision\'s; a command the server read nothing in draws no arrow', () => {
  const g = graph([
    log('tool_decision', { tool_use_id: 'a', tool_name: 'Bash', decision: 'accept' }, { ts: T(0), effects: { read: ['old.txt'] } }),
    log('tool_result', { tool_use_id: 'a', tool_name: 'Bash', success: 'true' }, { ts: T(1), effects: { read: ['new.txt'] } }),
    log('tool_result', { tool_use_id: 'b', tool_name: 'Bash', success: 'true', tool_parameters: '{"full_command":"cat c.txt"}' }, { ts: T(2) }),
    // A rejected command did nothing; a tool that is not a terminal is not read.
    log('tool_decision', { tool_use_id: 'c', tool_name: 'Bash', decision: 'reject' }, { ts: T(3), effects: { write: ['x'] } }),
    log('tool_result', { tool_use_id: 'd', tool_name: 'Read', success: 'true' }, { ts: T(4), effects: { write: ['y'] } }),
  ]);
  same(g.edges.get('tool:terminal>tool:read').calls.map(x => x.files), [['new.txt']]);
  assert.ok(!g.edges.has('tool:terminal>tool:write'));
  same(Graph.commandEffects({ decision: { command_effects: { web: ['u'] } } }), { web: ['u'] });
  assert.equal(Graph.commandEffects({}), null);
});

test('an icon\'s details panel shows what terminal commands named and the code they ran', () => {
  const dom = fakeDom();
  const dapp = load({ now: NOW, dom });
  const s = session(dapp, [
    log('user_prompt', { prompt: 'build it' }, { ts: T(0) }),
    log('api_request', { request_id: 'q', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 5, cost_usd: 0.01 }, { ts: T(1) }),
    log('tool_result', { tool_use_id: 'p', tool_name: 'Bash', success: 'true', tool_parameters: '{"full_command":"python3 tool.py > out.txt"}' },
      { ts: T(2), effects: { read: ['tool.py'], write: ['out.txt'], runs: [{ program: 'python3', language: 'python', script: 'tool.py' }] } }),
    log('tool_result', { tool_use_id: 'r', tool_name: 'Read', success: 'true', tool_parameters: '{"file_path":"a.txt"}' }, { ts: T(3) }),
  ]);
  dapp.S.sessions.set(s.id, s);
  dapp.Graph.render([s], s.id);
  const panel = dom.document.getElementById('gPanel');
  const open = key => { dapp.Graph.select(key); return panel.textContent; };
  let text = open('tool:terminal');
  assert.equal(panel.hidden, false);
  assert.match(text, /^Terminal×/);
  assert.match(text, /Files and URLs named in commands \(2\)/);
  assert.match(text, /rules\/\*\.toml/);
  assert.match(text, /tool\.py1out\.txt1/, 'one read, one write');
  assert.match(text, /Code run by commands \(1\)/);
  assert.match(text, /Inline shell code \(bash -c …\) is read as commands; other inline code is searched/);
  assert.match(text, /A command too long or complex to read is listed here and names nothing\./);
  assert.match(text, /python3 tool\.py\$ python3 tool\.py > out\.txt/);
  // The Write icon lists the command that named its file, and the code it ran.
  text = open('tool:write');
  assert.match(text, /1 via terminal commands \(read from the command text\)/);
  assert.match(text, /out\.txt\$ python3 tool\.py > out\.txtruns python3 tool\.py/);
  // Read files: its own call, and the command.
  text = open('tool:read');
  assert.match(text, /tool\.py\$ python3 tool\.py/);
  assert.match(text, /Calls \(1\)/);
  assert.match(open('model:claude-opus-5-5'), /Callers/);
  assert.match(open('main'), /Tools/);
  assert.match(open('user'), /^You×Prompts \(1\)\d\d:\d\d:\d\d build it$/);
  dapp.Graph.select(null);
  assert.equal(panel.hidden, true);
});

test('the graph renders a busy session, again as it changes, and its panels page long lists', () => {
  const dom = fakeDom();
  const dapp = load({ now: NOW, dom });
  const bash = (tu, ts, cmd, extra = {}, o = {}) => log('tool_result', { tool_use_id: tu, tool_name: 'Bash', success: 'true',
    tool_parameters: JSON.stringify({ full_command: cmd }), ...extra }, { ts, ...o });
  const evs = [
    log('user_prompt', { prompt: '<REDACTED>', prompt_length: 12 }, { ts: T(0) }),
    log('user_prompt', { prompt_text: 'second ask' }, { ts: T(0.5) }),
    log('api_request', { request_id: 'q', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 5, cost_usd: 0.01 }, { ts: T(1) }),
    log('tool_decision', { tool_use_id: 'ag1', tool_name: 'Agent', decision: 'accept', tool_input: '{"subagent_type":"Explore","description":"look around","prompt":"Investigate the flaky test"}' }, { ts: T(1.5) }),
    log('api_request', { agent_id: X, request_id: 'x1', model: 'claude-haiku-5-5', cost_usd: 0.001 }, { ts: T(2) }),
    // The subagent's commands, one of them failed, one rejected, one still running.
    bash('sx1', T(60), 'node -e 1 > sub.txt', { agent_id: X }, { effects: { write: ['sub.txt'], runs: [{ program: 'node', language: 'javascript', inline: true }] } }),
    bash('sx2', T(61), 'cat missing.txt', { agent_id: X, success: 'false', error: 'exit 1' }, { effects: { read: ['missing.txt'] } }),
    log('tool_decision', { agent_id: X, tool_use_id: 'sx3', tool_name: 'Bash', decision: 'reject', tool_parameters: '{"full_command":"rm -rf /"}' }, { ts: T(62) }),
    log('tool_decision', { tool_use_id: 'run1', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"sleep 100 > slow.txt"}' }, { ts: T(63), effects: { write: ['slow.txt'] } }),
    // Still running, and the only command that searches: its arrow is only the dashed one.
    log('tool_decision', { tool_use_id: 'run2', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"grep -r x src"}' }, { ts: T(63.5), effects: { search: ['src'] } }),
    log('tool_result', { tool_use_id: 'rd1', tool_name: 'Read', success: 'true' }, { ts: T(64) }),
    log('tool_result', { agent_id: X, tool_use_id: 'rd2', tool_name: 'Read', success: 'true' }, { ts: T(65) }),
    // A subagent with no Agent call seen, finished.
    log('api_request', { agent_id: Y, request_id: 'y1', model: 'claude-haiku-5-5' }, { ts: T(66) }),
    log('subagent_completed', { agent_id: Y, agent_type: 'general', total_tool_uses: 3, duration_ms: 4000 }, { ts: T(67) }),
    // A subagent whose Agent call failed.
    log('tool_decision', { tool_use_id: 'ag2', tool_name: 'Agent', decision: 'accept', tool_input: '{"subagent_type":"Plan","description":"plan it","prompt":"p"}' }, { ts: T(68) }),
    log('api_request', { agent_id: Z, request_id: 'z1', model: 'claude-haiku-5-5' }, { ts: T(68.2) }),
    log('tool_result', { tool_use_id: 'ag2', tool_name: 'Agent', success: 'false', error: 'boom' }, { ts: T(68.5) }),
    // A prompt logged without its text.
    log('user_prompt', { prompt_length: 5 }, { ts: T(69) }),
    // A background command whose end notification has no summary.
    ...launch('bg1', 'Bash', T(69.2), { command: 'make', run_in_background: true }), notify('bg1', T(69.6), 'completed', ''),
    // More commands than a panel lists at once.
    ...Array.from({ length: 45 }, (_, i) => bash('many' + i, T(10 + i), `python3 job${i}.py > out${i}.txt`, {},
      { effects: { read: [`job${i}.py`], write: [`out${i}.txt`], runs: [{ program: 'python3', language: 'python', script: `job${i}.py` }] } })),
  ];
  const s = session(dapp, evs);
  s.title = 'Busy session';
  dapp.S.sessions.set(s.id, s);
  dapp.Graph.render([s], s.id);
  assert.equal(dom.document.getElementById('gTitle').textContent, 'Busy session');
  const panel = dom.document.getElementById('gPanel');
  const open = key => { dapp.Graph.select(key); return panel.textContent; };
  assert.match(open(`agent:${Y}`), /tool uses \(subagent_completed\)3/);
  const search = dapp.Graph.buildGraph(s).edges.get('tool:terminal>tool:search');
  assert.equal(search.solid, false);
  assert.equal(search.pl1, '⏳ 1 running');
  let text = open('tool:terminal');
  assert.match(text, /Latest 40 of 51 calls/);
  assert.match(text, /Bash ✓makebackground task completed after 400ms\d/, 'no summary to add');
  assert.match(text, /Code run by commands \(latest 40 of 46\)/);
  assert.match(text, / · /, 'a subagent\'s command names its agent');
  text = open('tool:write');
  assert.match(text, /Latest 40 of 4\d via terminal commands/);
  text = open('tool:read');
  assert.match(text, /Callers/, 'called by two agents');
  text = open(`agent:${X}`);
  assert.match(text, /Prompt \(from the Agent tool call\)Investigate the flaky test/);
  assert.match(open('main'), /Subagents started/);
  assert.match(open('user'), /\(hidden, 5 chars\).*second ask.*\(hidden, 12 chars\)/, 'newest first');
  assert.equal(dapp.Graph.buildGraph(s).nodes.get(`agent:${Z}`).status, 'failed');
  assert.match(open(`agent:${Z}`), /statusfailed/);
  // A panel's key for an icon without calls, before its session is known.
  assert.equal(dapp.Graph.panelKey('main', {}, null).split('|').slice(0, 2).join('|'), 'main|0');
  // Drawn again: a new event, an icon that went away, the same panel open.
  dapp.Graph.select('tool:terminal');
  s.events.push(bash('late', T(70), 'touch late.txt', {}, { effects: { write: ['late.txt'] } }),
    log('tool_result', { tool_use_id: 'wf', tool_name: 'WebFetch', success: 'true' }, { ts: T(71) }));
  s.dirty = true;
  dapp.buildSession(s);
  dapp.Graph.render([s], s.id);
  assert.match(panel.textContent, /late\.txt/);
  // Nothing changed: the open panel is left as it is.
  const kids = panel.children[1];
  dapp.Graph.render([s], s.id);
  assert.equal(panel.children[1], kids);
  // A session that is gone, before and after the sessions loaded.
  dapp.Graph.render([s], 'nope');
  assert.equal(dom.document.getElementById('gEmpty').textContent, 'Loading…');
  dapp.S.loaded = true;
  dapp.Graph.render([s], 'nope');
  assert.match(dom.document.getElementById('gEmpty').textContent, /No session with this id/);
  // A Codex session: its own mark, a GPT model, no prompts logged.
  const cs = session(dapp, [log('api_request', { request_id: 'c1', model: 'gpt-6.2-astra' }, { ts: T(1), session: 'cx1' })]);
  cs.events.forEach(e => { e.resource = { 'service.name': 'codex_exec' }; });
  cs.dirty = true;
  dapp.buildSession(cs);
  dapp.S.sessions.set(cs.id, cs);
  dapp.Graph.render([s, cs], cs.id);
  assert.equal(dom.document.getElementById('gTitle').textContent, 'Session cx1');
  assert.match(open('main'), /prompts0/);
});

test('the graph draws a refusing model with a red ring and badge, its arrow in red, and a fallback\'s with a yellow badge', () => {
  const dom = fakeDom();
  const dapp = load({ now: NOW, dom });
  const s = session(dapp, [
    log('user_prompt', { prompt: 'find the list' }, { ts: T(0) }),
    log('api_response_body', { request_id: 'r1', request_body_id: 'b1' }, { ts: T(1), summary: { model: 'claude-sonnet-5-5', text: '', tool_uses: [], stop_reason: 'refusal' } }),
    log('api_request', { request_id: 'r1', model: 'claude-sonnet-5-5' }, { ts: T(1) }),
    log('api_refusal', { request_id: 'r2', model: 'claude-opus-5-5', server_fallback_hop: true }, { ts: T(2) }),
    log('api_request', { request_id: 'r2', model: 'claude-haiku-5-5' }, { ts: T(2) }),
  ]);
  dapp.S.sessions.set(s.id, s);
  dapp.Graph.render([s], s.id);
  const icon = key => dom.document.getElementById('gNodes').children.find(c => c.getAttribute('data-key') === key);
  const kinds = key => icon(key).children.map(c => c.getAttribute('class'));
  const sonnet = icon('model:claude-sonnet-5-5');
  assert.match(sonnet.getAttribute('class'), /\bf-refused\b/);
  same(kinds('model:claude-sonnet-5-5').slice(0, 5), ['halo', 'refused-ring', 'body', 'model-ini', 'badge-dot refused']);
  assert.ok(kinds('model:claude-sonnet-5-5').includes('badge-bar'));
  assert.match(icon('model:claude-opus-5-5').getAttribute('class'), /\bf-fallback\b/);
  assert.ok(kinds('model:claude-opus-5-5').includes('badge-dot fallback'));
  assert.ok(!kinds('model:claude-opus-5-5').includes('refused-ring'));
  assert.equal(icon('model:claude-haiku-5-5').getAttribute('class').includes(' f-'), false);
  // The arrow to the model that refused is red, with a red head; the others keep theirs.
  const arrows = dom.document.getElementById('gEdges').children;
  const refused = arrows.filter(p => /\brefused\b/.test(p.getAttribute('class')));
  assert.equal(refused.length, 1);
  assert.equal(refused[0].getAttribute('marker-end'), 'url(#mk-refused)');
  assert.ok(arrows.filter(p => /\be-mout\b/.test(p.getAttribute('class')) && !/refused/.test(p.getAttribute('class'))).every(p => p.getAttribute('marker-end') === 'url(#mk-mout)'));
});

test('the code a command runs is listed on the Terminal icon and its arrows', () => {
  const g = graph([
    log('tool_result', { tool_use_id: 'p', tool_name: 'Bash', success: 'true', tool_parameters: '{"full_command":"python3 tool.py > out.txt"}' },
      { ts: T(1), effects: { read: ['tool.py'], write: ['out.txt'], runs: [{ program: 'python3', language: 'python', script: 'tool.py' }] } }),
    log('tool_result', { tool_use_id: 'q', tool_name: 'Bash', success: 'true', tool_parameters: '{"full_command":"node -e 1"}' },
      { ts: T(2), effects: { runs: [{ program: 'node', language: 'javascript', inline: true }] } }),
  ]);
  const t = g.nodes.get('tool:terminal');
  same(t.runs.map(x => x.runs), [['python3 tool.py'], ['node (inline javascript)']]);
  const w = g.edges.get('tool:terminal>tool:write');
  assert.match(w.title, /runs python3 tool\.py/);
  assert.match(w.title, /inline code is read only for the usual file calls/);
  // A command that only runs code draws no arrow.
  assert.equal(g.edges.get('tool:terminal>tool:read').calls.length, 1);
  assert.equal(Graph.runText({ program: 'python3', module: 'pytest' }), 'python3 (module pytest)');
  assert.equal(Graph.runText({ program: 'php', inline: true }), 'php (inline code)');
  assert.equal(Graph.runText({ program: './deploy.sh' }), './deploy.sh');
  // A command the server did not read: listed as code run, with no arrow.
  const u = graph([
    log('tool_result', { tool_use_id: 'u', tool_name: 'Bash', success: 'true', tool_parameters: '{"full_command":"for a in …"}' },
      { ts: T(1), effects: { runs: [{ program: 'shell', language: 'shell', inline: true, unread: true }] } }),
  ]);
  same(u.nodes.get('tool:terminal').runs.map(x => x.runs), [['shell command (not read: too long or complex)']]);
  same([...u.edges.values()].filter(e => e.cls === 'shell'), []);
  assert.equal(g.edges.get('tool:terminal>tool:write').cls, 'shell', 'what the filter looks for');
});

test('SendMessage to the parent rides on the result arrow; to an unknown name it is an ordinary tool call', () => {
  const g = graph([
    log('api_request', { agent_id: X, request_id: 'x1' }, { ts: T(1) }),
    log('tool_result', { agent_id: X, tool_use_id: 'm1', tool_name: 'SendMessage', success: 'true', tool_input: '{"to":"main","message":"status"}' }, { ts: T(2) }),
    log('tool_result', { tool_use_id: 'm2', tool_name: 'SendMessage', success: 'true', tool_input: '{"to":"nobody","message":"?"}' }, { ts: T(3) }),
    log('tool_result', { tool_use_id: 'm3', tool_name: 'SendMessage', success: 'true', tool_input: `{"recipient":"${X}"}` }, { ts: T(4) }),
  ]);
  const join = g.edges.get(`agent:${X}>main`);
  assert.equal(join.cls, 'join');
  assert.equal(join.msgs, 1);
  assert.match(join.l2, /\+ 1 message$/);
  assert.equal(g.edges.get('main>tool:name:SendMessage').n, 1);
  // No `to`, but the input names a known agent id.
  assert.equal(g.edges.get(`main>agent:${X}`).msgs, 1);
});

