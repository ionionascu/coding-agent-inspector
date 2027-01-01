// Codex sessions (assets/codex.js): Codex's own events (codex.*) mapped onto the rows, details and
// diagram the page draws for Claude Code. Event names and attributes as Codex CLI 0.174 logs them.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const T = s => NOW - 60_000 + s * 100;   // recent: within the running window
const plain = v => JSON.parse(JSON.stringify(v));
// Values built in the page's context compare by structure, not by realm.
const eq = (actual, expected, ...msg) => assert.deepEqual(plain(actual), expected, ...msg);
let ids = 1;
beforeEach(() => { reset(); ids = 1000; });

// A Codex event, filed (as the server files it) under its thread's conversation id.
// `effects`: what the server read in a terminal command (command_effects, see src/effects.rs).
function cx(name, attrs = {}, { ts = T(0), thread = 'root', id, effects } = {}) {
  return { id: id ?? ids++, kind: 'log', name, ts_ms: ts, seq: null, session_id: thread, received_ms: ts,
    attrs: { 'event.name': name, 'conversation.id': thread, model: 'gpt-6.2-astra', slug: 'gpt-6.2-astra', originator: 'codex_exec', ...attrs },
    resource: { 'service.name': 'codex_exec', 'service.version': '0.174.0' }, ...(effects ? { command_effects: effects } : {}) };
}
const send = (ts, o) => cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, { ts, ...o });
const done = (ts, a = {}, o) => cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '17712', cached_token_count: 7168,
  cache_write_token_count: 0, output_token_count: '43', reasoning_token_count: 0, ttft_ms: 1741, ...a }, { ts, ...o });
const decision = (ts, call, tool, a = {}, o) => cx('codex.tool_decision', { call_id: call, tool_name: tool, decision: 'approved', source: 'Config', ...a }, { ts, ...o });
const result = (ts, call, tool, args, output, a = {}, o) => cx('codex.tool_result', { call_id: call, tool_name: tool, arguments: args, output,
  success: 'true', duration_ms: '40', agent_name: '/root', ...a }, { ts, ...o });
const prompt = (ts, text, o) => cx('codex.user_prompt', { prompt: text, prompt_length: String(text.length) }, { ts, ...o });
const answer = (ts, text, a = {}, o) => cx('codex.agent_response', { response: text, 'agent.type': 'main', ...a }, { ts, ...o });

const build = (app, events) => session(app, events);
const visible = (app, s) => s.rows.filter(app.rowVisible);
const views = (app, s) => visible(app, s).map(r => r.view);

// ------------------------------------------------------------------ threads

test('threadLink pairs a subagent thread with the thread that spawned it', () => {
  const { Codex } = load({ now: NOW });
  const spawn = cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid' });
  eq(plain(Codex.threadLink(spawn)), { child: 'kid', parent: 'root' });
  // A subagent's answer names its parent conversation.
  eq(plain(Codex.threadLink(answer(0, 'x', { 'parent.conversation.id': 'root' }, { thread: 'kid' }))), { child: 'kid', parent: 'root' });
  // A result goes the other way, and says nothing new about who spawned whom.
  assert.equal(Codex.threadLink(cx('codex.agent_communication', { kind: 'result', state: 'send', sender_thread_id: 'kid', receiver_thread_id: 'root' })), null);
  assert.equal(Codex.threadLink(cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'a', receiver_thread_id: 'a' })), null);
  assert.equal(Codex.threadLink(answer(0, 'x', { 'parent.conversation.id': 'root' }, { thread: 'root' })), null);
  assert.equal(Codex.threadLink(cx('codex.agent_communication', { state: 'receive' })), null);
  // Not a Codex event.
  assert.equal(Codex.threadLink(log('user_prompt', { 'conversation.id': 'kid', 'parent.conversation.id': 'root' })), null);
});

test('a subagent thread is shown inside the conversation that spawned it, however late the link arrives', () => {
  const app = load({ now: NOW });
  const { S } = app;
  // The subagent's first events arrive before anything links it: a session of its own, for now.
  app.addEvents([prompt(T(0), 'go'), cx('codex.conversation_starts', {}, { ts: T(1), thread: 'kid' })]);
  eq([...S.sessions.keys()].sort(), ['kid', 'root']);
  app.addEvents([cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid' }, { ts: T(2) })]);
  eq([...S.sessions.keys()], ['root']);
  assert.equal(S.sessions.get('root').events.length, 3);
  // A grandchild, and later events of every thread, all land in the root's session.
  app.addEvents([cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'kid', receiver_thread_id: 'grandkid' }, { ts: T(3), thread: 'kid' }),
    cx('codex.conversation_starts', {}, { ts: T(4), thread: 'grandkid' })]);
  eq([...S.sessions.keys()], ['root']);
  assert.equal(app.rootThread('grandkid'), 'root');
  assert.equal(app.rootThread('other'), 'other');
  // A link that would make a loop, or a second parent, is ignored.
  app.addEvents([cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'grandkid', receiver_thread_id: 'root' }, { ts: T(5), thread: 'grandkid' }),
    cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'elsewhere', receiver_thread_id: 'kid' }, { ts: T(6), thread: 'elsewhere' })]);
  assert.equal(app.rootThread('root'), 'root');
  assert.equal(app.rootThread('kid'), 'root');
  eq([...S.sessions.keys()].sort(), ['elsewhere', 'root']);
});

test('a moved thread leaves no session element or row behind in the list', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const { S } = app;
  app.addEvents([prompt(T(0), 'go'), cx('codex.conversation_starts', {}, { ts: T(1), thread: 'kid' })]);
  // Draw the list once, as the page does, with both sessions open.
  S.openSessions.set('kid', true);
  for (const s of S.sessions.values()) app.buildSession(s);
  const list = dom.document.getElementById('sessions');
  const head = s => { const h = dom.document.createElement('div'); app.renderSessionHead(s, h); return h; };
  assert.equal(head(S.sessions.get('kid')).findAll('agent')[0].dataset.agent, 'codex');
  app.addEvents([cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid' }, { ts: T(2) })]);
  assert.equal(S.sessions.has('kid'), false);
  assert.equal(list.findAll('session').length, 0);
});

test('a snapshot forgets the thread links of the last one', () => {
  const app = load({ now: NOW });
  app.addEvents([cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid' })]);
  assert.equal(app.rootThread('kid'), 'root');
  app.S.threadParent.clear();   // what the websocket's snapshot handler does, with the rest of the state
  assert.equal(app.rootThread('kid'), 'kid');
});

// ------------------------------------------------------------------ model calls

test('a request and its response.completed are one model call, with OpenAI tokens counted as the page counts them', () => {
  const app = load({ now: NOW });
  const s = build(app, [prompt(T(0), 'count the lines'), send(T(1)), done(T(25)), answer(T(26), '2')]);
  const api = s.rows.filter(r => r.type === 'api');
  assert.equal(api.length, 1);
  const v = api[0].view;
  assert.equal(v.badge, 'api');
  assert.equal(v.model, 'gpt-6.2-astra');
  // Cached tokens are part of OpenAI's input count; the page shows them as cache reads.
  eq(plain(v.tokens), { in: 17712 - 7168, out: 43, cr: 7168, cw: 0 });
  assert.equal(v.dur, 2400);
  assert.equal(v.cost, null, 'Codex logs no cost');
  assert.equal(v.l1, '2', 'the agent response is the call\'s text');
  assert.equal(v.qsrc, undefined);
  assert.equal(s.apis, 1);
  assert.equal(s.tin, 17712 - 7168);
  assert.equal(s.tcr, 7168);
  assert.equal(s.tout, 43);
  assert.equal(s.title, 'count the lines');
  assert.equal(s.noCost, true);
  assert.equal(s.meta.service, 'codex_exec');
  assert.equal(s.meta.entry, 'codex_exec');
  // The transport events that make the call are not rows of their own.
  eq(s.rows.map(r => r.type), ['prompt', 'api']);
});

test('a call that carries an estimated cost shows it', () => {
  const app = load({ now: NOW });
  const s = build(app, [send(T(1)), done(T(5), { 'usage.estimated_usd': '0.0123' })]);
  assert.equal(s.rows[0].view.cost, 0.0123);
  assert.equal(s.cost, 0.0123);
  assert.equal(s.noCost, false);
});

test('Codex\'s connection warm-up is a call of its own, marked warmup', () => {
  const app = load({ now: NOW });
  const s = build(app, [send(T(1)), done(T(4), { input_token_count: '2', cached_token_count: 0, output_token_count: '0', ttft_ms: undefined })]);
  const v = s.rows[0].view;
  assert.equal(v.qsrc, 'warmup');
  eq(plain(v.tokens), { in: 2, out: 0, cr: 0, cw: 0 });
  // A real call with no output still had a first token.
  const s2 = build(app, [send(T(1)), done(T(4), { output_token_count: '0' })]);
  assert.equal(s2.rows[0].view.qsrc, undefined);
});

test('the HTTP transport starts a call with its /responses request; other API requests are minor events', () => {
  const app = load({ now: NOW });
  const s = build(app, [cx('codex.api_request', { endpoint: '/models', success: true, duration_ms: '363' }, { ts: T(0) }),
    cx('codex.api_request', { endpoint: '/v1/responses', success: true, duration_ms: '120' }, { ts: T(1) }), done(T(9))]);
  const api = s.rows.filter(r => r.type === 'api');
  assert.equal(api.length, 1);
  assert.equal(api[0].view.dur, 800);
  const models = s.rows.find(r => r.type === 'event');
  assert.equal(models.view.badge, 'api_request');
  assert.equal(app.rowVisible(models), false, 'hidden until minor events are ticked');
  app.S.showAll = true;
  assert.equal(app.rowVisible(models), true);
});

test('failed requests and failed responses are API errors', () => {
  const app = load({ now: NOW });
  const s = build(app, [
    cx('codex.websocket_request', { success: 'false', 'error.message': 'connection reset', duration_ms: '5' }, { ts: T(0) }),
    send(T(1)), cx('codex.sse_event', { 'event.kind': 'response.failed', success: 'false', 'error.message': 'rate limited', 'http.response.status_code': 429 }, { ts: T(3) }),
    send(T(4)), cx('codex.websocket_event', { 'event.kind': 'error', success: 'false' }, { ts: T(5) }),
    cx('codex.api_request', { endpoint: '/responses', success: false, 'error.message': 'unauthorized', 'http.response.status_code': 401 }, { ts: T(6) }),
    send(T(7)), cx('codex.sse_event', { 'event.kind': 'response.output_item.done' }, { ts: T(8) }),
  ]);
  const api = s.rows.filter(r => r.type === 'api').map(r => r.view);
  eq(api.map(v => v.badge), ['api error', 'api error', 'api error', 'api error', 'api']);
  assert.equal(api[0].l1, 'connection reset');
  assert.equal(api[1].l1, '429 rate limited');
  assert.equal(api[2].l1, 'error failed');
  assert.equal(api[3].l1, '401 unauthorized');
  // Another stream event is no end: the last call still waits.
  assert.equal(api[4].l1, '⏳ waiting for response…');
  const g = app.Graph.buildGraph(s);
  assert.equal(g.nodes.get('model:gpt-6.2-astra').fails, 4);
});

test('a request its thread interrupted with a new one no longer waits, in the list or the diagram', () => {
  const app = load({ now: NOW });
  const s = build(app, [prompt(T(0), 'go'), send(T(1)), send(T(5)), done(T(9))]);
  const api = s.rows.filter(r => r.type === 'api');
  assert.equal(api.length, 2);
  assert.equal(api[0].view.l1, '∅ no response logged (interrupted: its thread sent a new request)');
  assert.equal(api[0].superseded, true);
  assert.equal(api[1].view.dur, 400, 'the response ends the newer request');
  const g = app.Graph.buildGraph(s);
  assert.equal(g.edges.get('main>model:gpt-6.2-astra').inflight, 0);
  // Without a newer request, a request with no end is in flight.
  const s2 = build(app, [prompt(T(0), 'go'), send(T(1))]);
  assert.equal(s2.rows[1].view.l1, '⏳ waiting for response…');
  assert.equal(app.Graph.buildGraph(s2).edges.get('main>model:gpt-6.2-astra').inflight, 1);
  // Another thread's request interrupts nothing.
  const s3 = build(app, [send(T(1)), send(T(2), { thread: 'kid' }), done(T(3))]);
  eq(s3.rows.filter(r => r.type === 'api').map(r => r.interrupted), [false, false]);
});

// ------------------------------------------------------------------ prompts and tools

test('a prompt shows its text, or how to log it', () => {
  const app = load({ now: NOW });
  const s = build(app, [prompt(T(0), 'hello'), cx('codex.user_prompt', { prompt_length: '81' }, { ts: T(1) }),
    cx('codex.user_prompt', { prompt: '[REDACTED]', prompt_length: '5' }, { ts: T(2) })]);
  eq(views(app, s).map(v => v.l1), ['hello', '(prompt hidden, 81 chars, set otel.log_user_prompt = true)', '(prompt hidden, 5 chars, set otel.log_user_prompt = true)']);
  assert.equal(s.prompts, 3);
  assert.equal(s.title, 'hello');
});

test('a tool call merges its decision and result, previews its command, and lists under the call that asked for it', () => {
  const app = load({ now: NOW });
  const s = build(app, [prompt(T(0), 'go'), send(T(1)),
    // Codex starts a tool while the response still streams: it belongs to the open call.
    decision(T(3), 'exec-1', 'exec_command'), done(T(4)),
    result(T(5), 'exec-1', 'exec_command', '{"cmd":"wc -l < a.txt"}', 'Process exited with code 0\nOutput:\n       2\n'),
    send(T(6)), done(T(8)), answer(T(9), '2')]);
  const v = views(app, s);
  eq(v.map(x => x.badge), ['prompt', 'api', 'tool', 'api']);
  assert.equal(v[1].l1, '→ exec_command');
  assert.equal(v[2].tool, 'exec_command');
  assert.equal(v[2].l1, 'wc -l < a.txt');
  assert.equal(v[2].l2, 'approved (Config) · ✓ success · 44B result');
  assert.equal(v[2].dur, 40);
  assert.equal(v[2].failed, false);
  assert.equal(v[3].l1, '2');
});

test('a terminal command that exits non-zero, or a tool that fails, is a failed call', () => {
  const app = load({ now: NOW });
  const s = build(app, [
    result(T(1), 'e1', 'exec_command', '{"cmd":"cat missing.txt"}', 'Process exited with code 1\nOutput:\ncat: missing.txt: No such file or directory\n'),
    result(T(2), 'e2', 'shell', '{"command":["bash","-lc","false"]}', 'Exit code: 2\nOutput:\n'),
    result(T(3), 'e3', 'exec_command', '{"cmd":"echo x > d"}', 'exec_command failed: Rejected', { success: 'false' }),
    decision(T(4), 'e3', 'exec_command', { decision: 'denied', source: 'User' }),
    // A non-terminal tool's output is not read for an exit code.
    result(T(5), 'e4', 'view_image', '{"path":"a.png"}', 'Exit code: 3'),
  ]);
  const v = views(app, s);
  assert.equal(v[0].l2, '✗ failed: exit code 1 · 79B result');
  assert.equal(v[0].failed, true);
  assert.equal(v[1].l1, 'false', 'the shell\'s command string');
  assert.equal(v[1].l2, '✗ failed: exit code 2 · 21B result');
  assert.equal(v[2].l2, 'denied (User) · ✗ failed: exec_command failed: Rejected · 29B result');
  assert.equal(v[3].failed, false);
  const g = app.Graph.buildGraph(s);
  assert.equal(g.edges.get('main>tool:terminal').rejects, 1);
  assert.equal(g.edges.get('tool:terminal>main').fails, 2);
});

test('tool groups and previews: patches, MCP tools, code-mode scripts, subagent controls', () => {
  const app = load({ now: NOW });
  const s = build(app, [
    result(T(1), 'p1', 'apply_patch', '*** Begin Patch\n*** Add File: c.txt\n+gamma\n*** Update File: src/x.rs\n*** End Patch', 'Success.'),
    result(T(2), 'p2', 'apply_patch', '{"input":"*** Begin Patch\\n*** Delete File: old.md\\n*** End Patch"}', 'Success.'),
    result(T(3), 'm1', 'create_issue', '{"title":"bug"}', '{}', { mcp_server: 'github', tool_namespace: 'mcp' }),
    result(T(4), 'x1', 'exec', 'text(await tools.exec_command({cmd:"ls"}))\n', 'Script completed'),
    result(T(5), 'w1', 'wait_agent', '{"timeout_ms":60000}', '{"timed_out":false}'),
    result(T(6), 'u1', 'update_plan', '{"plan":[]}', 'ok'),
  ]);
  const v = views(app, s);
  eq(v.map(x => x.l1), ['c.txt', 'old.md', 'create_issue', 'text(await tools.exec_command({cmd:"ls"}))\n', 'timeout_ms=60000', 'plan=[]']);
  const g = app.Graph.buildGraph(s);
  const label = k => g.nodes.get(k)?.label;
  assert.equal(label('tool:write'), 'Write / edit files');
  assert.equal(g.nodes.get('tool:write').calls, 2);
  assert.equal(label('tool:mcp:github'), 'github (MCP)');
  assert.equal(label('tool:code'), 'Code mode scripts');
  assert.equal(label('tool:agents'), 'Subagent control');
  assert.equal(label('tool:tasks'), 'Tasks / todos');
});

test('terminal commands name their targets, as Claude Code\'s do', () => {
  const app = load({ now: NOW });
  const s = build(app, [result(T(1), 'e1', 'exec_command', '{"cmd":"grep -n beta a.txt > out.log"}', 'Process exited with code 0\n', {},
    { effects: { search: ['a.txt'], write: ['out.log'] } })]);
  const g = app.Graph.buildGraph(s);
  eq(g.edges.get('tool:terminal>tool:search').calls[0].files, ['a.txt']);
  eq(g.edges.get('tool:terminal>tool:write').calls[0].files, ['out.log']);
  assert.equal(app.Codex.commandOf({ command: ['git', 'status'] }), 'git status');
  assert.equal(app.Codex.commandOf({ command: [] }), null);
  assert.equal(app.Codex.commandOf(null), null);
  assert.equal(app.Codex.exitCode('no code here'), null);
});

// ------------------------------------------------------------------ subagents

function withSubagent() {
  return [
    prompt(T(0), 'spawn one'), send(T(1)), done(T(5)),
    cx('codex.conversation_starts', {}, { ts: T(6), thread: 'kid' }),
    cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid', communication_id: 'm1', content: 'gAAAA' }, { ts: T(7) }),
    cx('codex.agent_communication', { communication_id: 'm1', state: 'receive' }, { ts: T(7) }),
    result(T(8), 'sp1', 'spawn_agent', '{"task_name":"word_count","message":"gAAAA"}', '{"task_name":"/root/word_count"}', {}, { thread: 'root' }),
    send(T(9), { thread: 'kid' }), done(T(20), {}, { thread: 'kid' }),
    result(T(21), 'k1', 'exec_command', '{"cmd":"wc -w a.txt"}', 'Process exited with code 0\n', { agent_name: '/root/word_count' }, { thread: 'kid' }),
    send(T(22), { thread: 'kid' }), done(T(30), {}, { thread: 'kid' }),
    answer(T(31), '2 words', { 'agent.type': 'subagent', 'parent.conversation.id': 'root' }, { thread: 'kid' }),
    cx('codex.agent_communication', { kind: 'result', state: 'send', sender_thread_id: 'kid', receiver_thread_id: 'root', communication_id: 'm2' }, { ts: T(32), thread: 'kid' }),
    send(T(33)), done(T(40)), answer(T(41), 'It has 2 words.'),
  ];
}

test('a subagent is an agent icon under its parent, paired with its spawn_agent call, done when its result is sent', () => {
  const app = load({ now: NOW });
  app.addEvents(withSubagent());
  const s = app.S.sessions.get('root');
  app.buildSession(s);
  const g = app.Graph.buildGraph(s);
  const kid = g.nodes.get('agent:kid');
  assert.equal(kid.type, 'word_count');
  assert.equal(kid.desc, 'word_count');
  assert.equal(kid.status, 'done');
  assert.equal(kid.calls, 2);
  assert.equal(kid.parentKey, 'main');
  assert.equal(kid.mark, 'codex');
  assert.equal(g.edges.get('main>agent:kid').l1, 'spawn');
  const join = g.edges.get('agent:kid>main');
  assert.equal(join.l1, 'result');
  assert.equal(join.dur, 2600, 'from the subagent\'s first event to its result');
  assert.equal(g.edges.get('agent:kid>tool:terminal').n, 1);
  // The main agent's answer goes back to you; the subagent's does not.
  assert.equal(g.edges.get('main>user').n, 1);
  assert.equal(g.nodes.get('main').calls, 2);
  // In the list: the spawn and the subagent's messages are minor; its end is a subagent_completed row.
  const v = views(app, s);
  eq(v.map(x => x.badge), ['prompt', 'api', 'conversation_starts', 'tool', 'api', 'tool', 'api', 'subagent_completed', 'api']);
  assert.equal(v[3].l1, 'word_count');
});

test('a subagent spawned by a subagent names it as its parent', () => {
  const app = load({ now: NOW });
  app.addEvents([...withSubagent(),
    cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'kid', receiver_thread_id: 'grandkid' }, { ts: T(23), thread: 'kid' }),
    send(T(24), { thread: 'grandkid' }), done(T(26), {}, { thread: 'grandkid' })]);
  const s = app.S.sessions.get('root');
  app.buildSession(s);
  const g = app.Graph.buildGraph(s);
  assert.equal(g.nodes.get('agent:grandkid').parentKey, 'agent:kid');
  assert.equal(g.edges.get('agent:kid>agent:grandkid').l1, 'spawn');
  const ev = s.cevents.find(e => e.session_id === 'grandkid' && e.name === 'api_request');
  assert.equal(ev.attrs.agent_id, 'grandkid');
  assert.equal(ev.attrs.parent_agent_id, 'kid');
});

// ------------------------------------------------------------------ session and diagram

test('the diagram names the agent Codex and says it logs no cost', () => {
  const app = load({ now: NOW });
  const s = build(app, [prompt(T(0), 'go'), send(T(1)), done(T(5))]);
  const g = app.Graph.buildGraph(s);
  const main = g.nodes.get('main');
  assert.equal(main.label, 'Codex');
  assert.equal(main.mark, 'codex', 'Codex\'s >_ in the icon, not Claude Code\'s spark');
  assert.equal(main.sub, '1 call · no cost logged');
  assert.match(main.title, /^Codex \(main session\)/);
  assert.equal(g.nodes.get('model:gpt-6.2-astra').sub, '1 call · no cost logged');
  assert.equal(g.nodes.get('model:gpt-6.2-astra').label, 'gpt-6.2-astra');
  assert.equal(app.Graph.modelColor('gpt-6.2-astra'), 'var(--text)');
  // Its icon says gpt; Claude models keep their first letter.
  assert.equal(app.Graph.modelMark('gpt-6.2-astra'), 'gpt');
  assert.equal(app.Graph.modelMark('GPT-6'), 'gpt');
  assert.equal(app.Graph.modelMark('Opus 5.5'), 'O');
  assert.equal(app.Graph.modelMark('o5-mini'), 'o');
  assert.equal(app.Graph.modelMark(''), '?');
  // Without a service.name the events still tell Codex apart from Claude Code.
  for (const e of s.events) e.resource = {};
  s.dirty = true; app.buildSession(s);
  assert.equal(app.Graph.buildGraph(s).nodes.get('main').label, 'Codex');
  const claude = session(app, [log('api_request', { model: 'claude-opus-5-5', cost_usd: 0.5 }, { ts: T(1) })]);
  const cg = app.Graph.buildGraph(claude);
  assert.equal(cg.nodes.get('main').label, 'Claude Code');
  assert.equal(cg.nodes.get('main').mark, 'spark');
  assert.equal(cg.nodes.get('main').sub, '1 call · $0.500');
});

test('the session line says no cost for Codex, and $0 for a Claude Code session that cost nothing', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const draw = s => { const h = dom.document.createElement('div'); app.renderSessionHead(s, h); return h; };
  const h = draw(build(app, [prompt(T(0), 'go'), send(T(1)), done(T(5))]));
  const totals = h.findAll('s-totals')[0].children.map(c => c.textContent);
  assert.ok(totals.includes('no cost'), totals.join(' | '));
  assert.equal(h.findAll('s-totals')[0].children.find(c => c.textContent === 'no cost').getAttribute('title'), 'Codex logs no cost for its model calls');
  const ch = draw(session(app, [log('api_request', { model: 'claude-opus-5-5' }, { ts: T(1) })]));
  assert.ok(ch.findAll('s-totals')[0].children.map(c => c.textContent).includes('$0'));
});

test('Codex\'s own workings are minor events, and a session of nothing else is listed only with them', () => {
  const app = load({ now: NOW });
  const debug = { ...cx('event otel/src/metrics/client.rs:332', {}, { ts: T(1), thread: 'unknown' }) };
  debug.attrs['otel.severity'] = 'DEBUG';
  const lone = build(app, [cx('codex.api_request', { endpoint: '/models', success: true }, { ts: T(0), thread: 'unknown' }), debug]);
  const real = build(app, [prompt(T(2), 'go'), cx('codex.startup_phase', { 'startup.phase': 'thread_start_total' }, { ts: T(3) }),
    cx('codex.turn_ttft', { duration_ms: '3000' }, { ts: T(4) }), cx('codex.conversation_starts', { approval_policy: 'never' }, { ts: T(1) })]);
  eq(views(app, real).map(v => v.badge), ['conversation_starts', 'prompt']);
  real.last = T(9);
  let page = app.listPage([real, lone]);
  eq(page.items.map(i => i.shown), [true, false]);
  assert.equal(page.matching, 1);
  app.S.showAll = true;
  page = app.listPage([real, lone]);
  eq(page.items.map(i => i.shown), [true, true]);
  // A Claude Code session of minor events only is still listed.
  app.S.showAll = false;
  const claude = session(app, [log('plugin_loaded', {}, { ts: T(1) })]);
  assert.equal(app.listPage([claude]).items[0].shown, true);
});

test('a Claude Code session is not touched by the adapter', () => {
  const app = load({ now: NOW });
  const evs = [log('user_prompt', { prompt: 'hi' }, { ts: T(0) }), log('api_request', { model: 'claude-opus-5-5', cost_usd: 1 }, { ts: T(1) })];
  assert.equal(app.Codex.canonical(evs, 's1'), evs);
  const s = session(app, evs);
  assert.equal(s.cevents, s.events);
  assert.equal(s.noCost, false);
});

// ------------------------------------------------------------------ details

test('a cut-off Codex event is fetched in full and mapped again; Overview and Raw JSON show what Codex logged', async () => {
  const long = 'x'.repeat(2000);
  const full = result(T(5), 'e1', 'exec_command', JSON.stringify({ cmd: 'echo ' + long }), 'Process exited with code 0\n', {}, { id: 7 });
  const lite = { ...full, truncated: true, attrs: { ...full.attrs, arguments: full.attrs.arguments.slice(0, 600) + '…' } };
  const fetch = async url => { assert.equal(url, '/api/events/7'); return { ok: true, json: async () => full }; };
  const dom = fakeDom(), app = load({ now: NOW, dom, fetch });
  const s = build(app, [lite]);
  const shown = s.rows[0].events[0];
  assert.equal(shown.name, 'tool_result');
  const got = await app.fetchFull(shown);
  assert.equal(got.name, 'tool_result');
  assert.equal(got.attrs.tool_use_id, 'e1');
  assert.equal(JSON.parse(got.attrs.tool_parameters).full_command, 'echo ' + long);
  assert.equal(got.raw, full);
  // Overview: the event under Codex's name and attributes (no fields the page added).
  const ov = app.overviewTab(s.rows[0], [got]);
  const badges = ov.findAll('badge').map(b => b.textContent);
  eq(badges, ['codex.tool_result']);
  const keys = ov.findAll('k').map(k => k.textContent);
  assert.ok(keys.includes('call_id') && keys.includes('output'), keys.join(','));
  assert.ok(!keys.includes('tool_use_id') && !keys.includes('tool_parameters'), keys.join(','));
  // Raw JSON: the stored event, unmapped.
  const raw = app.rawTab([got]).findAll('code')[0].textContent;
  eq(JSON.parse(raw), plain(full));
});

test('a Codex call\'s Overview shows the agent response and says why there are no bodies', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const s = build(app, [send(T(1)), done(T(5)), answer(T(6), 'All done.')]);
  const r = s.rows.find(x => x.type === 'api');
  const ov = app.overviewTab(r, r.events);
  const text = ov.textContent;
  assert.match(text, /Agent response/);
  assert.match(text, /All done\./);
  assert.match(text, /Codex logs no request or response bodies/);
  assert.doesNotMatch(text, /OTEL_LOG_RAW_API_BODIES/);
  eq(ov.findAll('badge').map(b => b.textContent), ['codex.websocket_request', 'codex.sse_event', 'codex.agent_response']);
});

// ------------------------------------------------------------------ edge cases

test('tool results with missing or unusual fields still map', () => {
  const { Codex } = load({ now: NOW });
  const m = attrs => plain(Codex.mapOne(cx('codex.tool_result', attrs)).attrs);
  // No tool name or arguments; output counted in UTF-8 bytes.
  let a = m({ call_id: 'c1', output: 'aé€😀' });
  assert.equal(a.tool_name, 'tool');
  assert.equal(a.tool_input, undefined);
  assert.equal(a.tool_parameters, undefined);
  assert.equal(a.tool_result_size_bytes, 1 + 2 + 3 + 4);
  assert.equal(a.success, true);
  // A failure with no output; a terminal command that exits 0.
  a = m({ call_id: 'c2', tool_name: 'view_image', success: 'false' });
  assert.equal(a.error, 'failed');
  assert.equal(a.tool_result_size_bytes, undefined);
  a = m({ call_id: 'c3', tool_name: 'exec_command', arguments: '{"cmd":"true"}', output: 'Process exited with code 0\n' });
  assert.equal(a.success, true);
  assert.equal(a.exit_code, 0);
  // A patch inside JSON under "patch"; a patch naming no file.
  a = m({ call_id: 'c4', tool_name: 'apply_patch', arguments: '{"patch":"*** Begin Patch\\n*** Update File: x.rs\\n*** End Patch"}' });
  eq(JSON.parse(a.tool_parameters).files, ['x.rs']);
  a = m({ call_id: 'c5', tool_name: 'apply_patch', arguments: '*** Begin Patch\n*** End Patch' });
  assert.equal(a.tool_parameters, undefined);
  // A code-mode call with JSON arguments is not a script; spawn_agent names its task however it is given.
  a = m({ call_id: 'c6', tool_name: 'exec', arguments: '{"x":1}' });
  assert.equal(a.tool_parameters, undefined);
  assert.equal(JSON.parse(m({ call_id: 'c7', tool_name: 'spawn_agent', arguments: '{"agent_type":"explorer"}' }).tool_parameters).subagent_type, 'explorer');
  assert.equal(JSON.parse(m({ call_id: 'c8', tool_name: 'spawn_agent', arguments: '{"name":"helper"}' }).tool_parameters).description, 'helper');
  assert.equal(m({ call_id: 'c9', tool_name: 'spawn_agent', arguments: '{"message":"x"}' }).tool_parameters, undefined);
  // A decision with no word is an accept.
  assert.equal(plain(Codex.mapOne(cx('codex.tool_decision', { call_id: 'd', tool_name: 'x', decision: undefined })).attrs).decision, 'accept');
  assert.deepEqual(plain(Codex.patchFiles(null)), []);
  assert.equal(Codex.exitCode(undefined), null);
});

test('events with no attributes, thread or open request are still placed', () => {
  const { Codex } = load({ now: NOW });
  const bare = (name, extra = {}) => ({ id: ids++, kind: 'log', name, ts_ms: T(1), session_id: '', ...extra });
  // No attributes at all.
  const out = Codex.canonical([bare('codex.user_prompt'), bare('codex.api_request'), bare('codex.websocket_event'), bare('codex.sse_event')], 'r');
  eq(out.map(e => e.name), ['user_prompt', 'codex.api_request', 'codex.websocket_event', 'codex.sse_event']);
  assert.equal(out[0].attrs.prompt, '<REDACTED>');
  assert.equal(out[0].attrs.agent_id, undefined, 'the root thread, by default');
  assert.equal(Codex.mapOne(bare('codex.user_prompt')).attrs.prompt, '<REDACTED>');
  // An end with no request open; an error with no message or kind; a stream error without success=false.
  const evs = Codex.canonical([
    cx('codex.sse_event', { 'event.kind': 'response.completed', output_token_count: 3, ttft_ms: 5 }, { ts: T(1) }),
    cx('codex.websocket_request', { success: 'false' }, { ts: T(2) }),
    cx('codex.sse_event', { 'event.kind': 'response.output_text.delta', 'error.message': 'stream cut' }, { ts: T(3) }),
    cx('codex.tool_result', { call_id: 'z', tool_name: 'exec_command', output: '' }, { ts: T(4) }),
  ], 'root');
  assert.equal(evs[0].name, 'api_request');
  assert.equal(evs[0].attrs.request_id, 'codex:' + evs[0].id);
  assert.equal(evs[0].attrs.duration_ms, undefined);
  eq(evs[0].ctx.tools, ['exec_command'], 'a later tool joins the call that ended');
  assert.equal(evs[1].attrs.error, 'request failed');
  assert.equal(evs[2].name, 'api_error');
  assert.equal(evs[2].attrs.error, 'stream cut');
  // A message with no sender belongs to the thread it was filed under; an agent path of "/" is kept whole.
  const msg = Codex.canonical([cx('codex.agent_communication', { kind: 'result', state: 'send', 'conversation.id': undefined, communication_id: 'm' }, { thread: 'kid' }),
    cx('codex.tool_result', { call_id: 'q', tool_name: 'x', agent_name: '/' }, { thread: 'kid' })], 'root');
  assert.equal(msg[0].name, 'subagent_completed');
  assert.equal(msg[0].attrs.agent_id, 'kid');
  assert.equal(msg[1].attrs['agent.name'], '/');
});

test('only a Codex service\'s debug logs are minor', () => {
  const { Codex } = load({ now: NOW });
  const dbg = (service, severity) => ({ id: ids++, kind: 'log', name: 'event x.rs:1', ts_ms: T(1), session_id: 'root',
    attrs: severity ? { 'otel.severity': severity } : {}, resource: service ? { 'service.name': service } : undefined });
  const out = Codex.canonical([cx('codex.user_prompt', { prompt: 'hi' }), dbg('codex_cli_rs', 'TRACE'), dbg('codex_exec', 'INFO'),
    dbg('claude-code', 'DEBUG'), dbg(null, 'DEBUG'), dbg('codex_exec', null)], 'root');
  eq(out.map(e => !!e.minor), [false, true, false, false, false, false]);
});

// ------------------------------------------------------------------ review fixes

// What the websocket sends: strings past 600 characters cut, and for a Codex tool result the
// fields the page needs, taken by the server from the whole event (summary).
const cut = s => s.length > 600 ? s.slice(0, 600) + '…' : s;
function lite(full, summary) {
  const attrs = Object.fromEntries(Object.entries(full.attrs).map(([k, v]) => [k, typeof v === 'string' ? cut(v) : v]));
  return { ...full, attrs, truncated: true, ...(summary ? { summary } : {}) };
}

test('a long tool call keeps its command, files and result size in the list and the diagram', async () => {
  const cmd = `cat <<'EOF' > notes.txt\n${'x'.repeat(700)}\nEOF\nwc -l notes.txt`;
  const output = 'Process exited with code 0\nOutput:\n' + 'y'.repeat(3000);
  // The server reads the whole command, past the cut, and sends what it names with the cut event.
  const full = result(T(5), 'e1', 'exec_command', JSON.stringify({ cmd }), output, {}, { id: 77, effects: { read: ['notes.txt'], write: ['notes.txt'] } });
  const patch = `*** Begin Patch\n*** Update File: a.rs\n${'+z\n'.repeat(400)}*** Add File: late.rs\n+1\n*** End Patch`;
  const fullPatch = result(T(6), 'p1', 'apply_patch', patch, 'Success.', {}, { id: 78 });
  const events = [
    lite(full, { output_bytes: output.length, args: { cmd: cut(cmd) } }),
    lite(fullPatch, { files: ['a.rs', 'late.rs'] }),
  ];
  const fetch = async url => ({ ok: true, json: async () => (url.endsWith('/77') ? full : fullPatch) });
  const app = load({ now: NOW, fetch });
  const s = build(app, events);
  const [v, p] = views(app, s);
  assert.match(v.l1, /^cat <<'EOF' > notes\.txt/);
  assert.equal(v.l2, '✓ success · 3.0kB result', 'the size of the whole output');
  assert.equal(p.l1, 'a.rs');
  eq(JSON.parse(s.cevents[1].attrs.tool_parameters).files, ['a.rs', 'late.rs'], 'a file named past the cut');
  // The diagram draws what the server read in the whole command, as it does for Claude Code.
  const g = app.Graph.buildGraph(s);
  eq(g.edges.get('tool:terminal>tool:write').calls[0].files, ['notes.txt']);
  eq(g.edges.get('tool:terminal>tool:read').calls[0].files, ['notes.txt']);
});

test('receiving a subagent\'s result does not make the subagent run again', () => {
  const app = load({ now: NOW });
  // Logged by the receiver, filed under the sender's thread: only the message id and the state.
  const receive = cx('codex.agent_communication', { communication_id: 'm2', state: 'receive' }, { ts: T(34), thread: 'kid' });
  delete receive.attrs['conversation.id'];
  app.addEvents([...withSubagent(), receive]);
  const s = app.S.sessions.get('root');
  app.buildSession(s);
  const g = app.Graph.buildGraph(s);
  assert.equal(g.nodes.get('agent:kid').status, 'done');
  assert.equal(g.nodes.get('agent:kid').calls, 2);
  // Still there among the minor events, under Codex's name.
  const row = s.rows.find(r => r.events.some(e => e.attrs.state === 'receive' && e.attrs.communication_id === 'm2'));
  assert.equal(row.view.badge, 'agent_communication');
  assert.equal(app.rowVisible(row), false);
});

test('a failed request also interrupts the request its thread had open', () => {
  const app = load({ now: NOW });
  for (const failure of [
    cx('codex.websocket_request', { success: 'false', 'error.message': 'connection reset' }, { ts: T(5) }),
    cx('codex.api_request', { endpoint: '/v1/responses', success: false, 'error.message': 'timeout' }, { ts: T(5) }),
  ]) {
    const s = build(app, [prompt(T(0), 'go'), send(T(1)), failure]);
    const api = s.rows.filter(r => r.type === 'api');
    eq(api.map(r => r.view.badge), ['api', 'api error']);
    assert.equal(api[0].view.l1, '∅ no response logged (interrupted: its thread sent a new request)');
    assert.equal(api[0].interrupted, true);
    assert.equal(app.Graph.buildGraph(s).edges.get('main>model:gpt-6.2-astra').inflight, 0);
  }
  // A later response then belongs to no earlier request: it is a call of its own.
  const s = build(app, [send(T(1)), cx('codex.websocket_request', { success: 'false' }, { ts: T(2) }), done(T(4))]);
  eq(s.rows.filter(r => r.type === 'api').map(r => r.view.badge), ['api', 'api error', 'api']);
});

test('a long-running command\'s exit code, delivered by write_stdin, counts', () => {
  const app = load({ now: NOW });
  const s = build(app, [
    result(T(1), 'e1', 'exec_command', '{"cmd":"make test","yield_time_ms":1000}', 'Process running with session ID 7\nOutput:\n'),
    result(T(2), 'w1', 'write_stdin', '{"session_id":7,"chars":""}', 'Process exited with code 1\nOutput:\nFAIL\n'),
    result(T(3), 'w2', 'write_stdin', '{"session_id":8,"chars":""}', 'Process exited with code 0\nOutput:\n'),
  ]);
  const v = views(app, s);
  eq(v.map(x => x.failed), [false, true, false]);
  assert.equal(v[1].l2, '✗ failed: exit code 1 · 40B result');
  assert.equal(app.Graph.buildGraph(s).edges.get('tool:terminal>main').fails, 1);
});

test('a Codex session says no cost even before a call ends, and the header total says so too', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  // Only a failed request, only a request still waiting, only a prompt: nothing priced, not $0.
  for (const evs of [[cx('codex.websocket_request', { success: 'false' }, { ts: T(1) })], [send(T(1))], [prompt(T(0), 'go')]]) {
    assert.equal(build(app, evs).noCost, true);
  }
  const codex = build(app, [send(T(1)), done(T(5))]);
  const priced = build(app, [send(T(1)), done(T(5), { 'usage.estimated_usd': '0.25' })]);
  const claude = session(app, [log('api_request', { model: 'claude-opus-5-5', cost_usd: 0.5 }, { ts: T(1) })]);
  const idle = session(app, [log('user_prompt', { prompt: 'hi' }, { ts: T(1) })]);
  const stats = list => { app.renderStats(list); return dom.document.getElementById('stats').textContent.split(' · ')[2]; };
  assert.equal(priced.noCost, false);
  assert.equal(stats([codex]), 'no cost logged');
  assert.equal(stats([codex, claude]), '$0.500 + 1 session with no cost logged');
  assert.equal(stats([codex, codex, priced, claude]), '$0.750 + 2 sessions with no cost logged');
  assert.equal(stats([claude, idle]), '$0.500');
  // A session the list hides as quiet (Codex's events outside any conversation) is not counted.
  const quiet = build(app, [cx('codex.api_request', { endpoint: '/models', success: true }, { ts: T(0), thread: 'unknown' })]);
  assert.equal(stats([claude, quiet]), '$0.500');
  assert.match(dom.document.getElementById('stats').textContent, /^1 sessions · /);
  app.S.showAll = true;
  assert.equal(stats([claude, quiet]), '$0.500 + 1 session with no cost logged');
  app.S.showAll = false;
  assert.equal(stats([idle]), '$0');
  assert.equal(stats([]), '$0');
});

// ------------------------------------------------------------------ second review

test('a message receive filed with no session joins its send\'s conversation, whichever comes first', () => {
  const app = load({ now: NOW });
  const { S } = app;
  const receive = (id, ts) => { const e = cx('codex.agent_communication', { communication_id: id, state: 'receive' }, { ts, thread: 'unknown' }); delete e.attrs['conversation.id']; return e; };
  const sendMsg = (id, ts) => cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid', communication_id: id }, { ts });
  // The receive came in a batch before its send's: the server could not file it.
  const r1 = receive('m1', T(2));
  app.addEvents([prompt(T(0), 'go'), r1]);
  eq([...S.sessions.keys()].sort(), ['root', 'unknown']);
  app.addEvents([sendMsg('m1', T(1))]);
  eq([...S.sessions.keys()], ['root'], 'the receive left the unknown session, now empty');
  assert.ok(S.sessions.get('root').events.includes(r1));
  // In one delivery (a snapshot after a restart), in either order; and after the send.
  const r2 = receive('m2', T(4)), r3 = receive('m3', T(6));
  app.addEvents([r2, sendMsg('m2', T(3)), sendMsg('m3', T(5))]);
  app.addEvents([r3]);
  assert.ok(S.sessions.get('root').events.includes(r2));
  assert.ok(S.sessions.get('root').events.includes(r3));
  assert.equal(S.sessions.has('unknown'), false);
  // A receive whose send never came stays where it was, with Codex's other unfiled events.
  const lone = receive('m4', T(7));
  app.addEvents([lone, cx('codex.api_request', { endpoint: '/models' }, { ts: T(8), thread: 'unknown' })]);
  eq(S.sessions.get('unknown').events, [lone, S.sessions.get('unknown').events[1]]);
});

test('a long argument string reaches the row as the parsed summary, and Raw JSON keeps the original', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const args = JSON.stringify({ session_id: 7, chars: 'q'.repeat(900) });
  const full = result(T(1), 'w1', 'write_stdin', args, 'ok');
  const e = lite(full, { args: { session_id: 7, chars: cut('q'.repeat(900)) } });
  const s = build(app, [e]);
  const v = views(app, s)[0];
  assert.match(v.l1, /session_id=7/);
  const mapped = s.cevents[0];
  assert.equal(JSON.parse(mapped.attrs.tool_input).session_id, 7);
  assert.equal(JSON.parse(app.rawTab([mapped]).findAll('code')[0].textContent).attrs.arguments, cut(args));
});

test('a session of nothing but Codex debug logs is quiet, and counts as Codex for cost', () => {
  const app = load({ now: NOW });
  const dbg = { id: ids++, kind: 'log', name: 'event otel/src/metrics/client.rs:332', ts_ms: T(1), session_id: 'unknown',
    attrs: { 'otel.severity': 'DEBUG' }, resource: { 'service.name': 'codex_exec' } };
  assert.equal(app.Codex.canonical([dbg], 'unknown')[0].minor, true);
  const s = build(app, [dbg]);
  assert.equal(s.noCost, true);
  assert.equal(app.listPage([s]).items[0].shown, false);
  // A Codex session whose events so far are all from Codex's service, none codex.*: still Codex.
  const info = { ...dbg, id: ids++, attrs: { 'otel.severity': 'INFO' } };
  assert.equal(build(app, [info]).noCost, true);
});

// ------------------------------------------------------------------ third review

test('a drawn row is redrawn when what it shows changes, though its events do not', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const body = dom.document.createElement('div');
  const draw = () => {
    const s = app.S.sessions.get('root');
    app.buildSession(s);
    app.renderRows(s, body, s.rows.filter(app.rowVisible));
    return body.children.slice(1).map(r => r.textContent);
  };
  app.addEvents([send(T(1))]);
  assert.match(draw()[0], /waiting for response/);
  // A failed retry interrupts the call: same events in its row, other text.
  app.addEvents([cx('codex.websocket_request', { success: 'false' }, { ts: T(5) })]);
  let rows = draw();
  assert.match(rows[0], /interrupted: its thread sent a new request/);
  // A call that ended, then a tool it asked for: the tool's name joins the call's row.
  app.addEvents([send(T(6)), done(T(8))]);
  assert.doesNotMatch(draw()[2], /exec_command/);
  app.addEvents([decision(T(9), 'e1', 'exec_command')]);
  rows = draw();
  assert.match(rows[2], /→ exec_command/);
  // A row left out (filtered) is taken out of the list, and put back in its place, the same element.
  const s = app.S.sessions.get('root'), shown = s.rows.filter(app.rowVisible), kept = body.children[2];
  app.renderRows(s, body, shown.filter((_, i) => i !== 0));
  eq(body.children.slice(1).map(r => r.textContent), rows.slice(1));
  app.renderRows(s, body, shown);
  eq(body.children.slice(1).map(r => r.textContent), rows);
  assert.equal(body.children[2], kept);
});

test('a tool with no result is over once its thread sends its next request', () => {
  const app = load({ now: NOW });
  const s = build(app, [prompt(T(0), 'go'), send(T(1)), done(T(3)), decision(T(4), 'e1', 'exec_command'), send(T(6))]);
  const tool = s.rows.find(r => r.type === 'tool');
  assert.equal(tool.view.l2, 'approved (Config) · ∅ no result logged (its agent has already sent its next request)');
  assert.equal(app.Graph.buildGraph(s).edges.get('main>tool:terminal').inflight, 0);
  // Before that request, it runs; another thread's request does not end it.
  const waiting = build(app, [send(T(1)), done(T(3)), decision(T(4), 'e1', 'exec_command'), send(T(6), { thread: 'kid' })]);
  assert.match(waiting.rows.find(r => r.type === 'tool').view.l2, /running…$/);
  assert.equal(app.Graph.buildGraph(waiting).edges.get('main>tool:terminal').inflight, 1);
});

test('the diagram places subagents under the parents the list accepted, not a late loop', () => {
  const app = load({ now: NOW });
  const spawn = (from, to, ts) => cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: from, receiver_thread_id: to }, { ts, thread: from });
  app.addEvents([spawn('root', 'child', T(10)), spawn('child', 'grandchild', T(20)),
    send(T(11), { thread: 'child' }), send(T(21), { thread: 'grandchild' })]);
  // Late, and older than both: a link back up that would make a loop.
  app.addEvents([spawn('grandchild', 'child', T(5))]);
  assert.equal(app.rootThread('child'), 'root');
  const s = app.S.sessions.get('root');
  app.buildSession(s);
  const g = app.Graph.buildGraph(s);
  assert.equal(g.nodes.get('agent:child').parentKey, 'main');
  assert.equal(g.nodes.get('agent:grandchild').parentKey, 'agent:child');
  // Without the list's links (the adapter alone), the first link in time wins and no loop is made.
  const alone = app.Codex.canonical([spawn('grandchild', 'child', T(5)), spawn('root', 'child', T(10)), spawn('child', 'grandchild', T(20)),
    send(T(21), { thread: 'grandchild' })], 'root');
  assert.equal(alone.at(-1).attrs.parent_agent_id, undefined, 'grandchild, whose link would close a loop, goes under the root');
});

test('a Codex call still waiting shows the model its request names', () => {
  const app = load({ now: NOW });
  const s = build(app, [send(T(1)), send(T(2))]);
  eq(s.rows.map(r => r.view.model), ['gpt-6.2-astra', 'gpt-6.2-astra']);
});

// ------------------------------------------------------------------ fourth review

test('after a restart, subagents keep the parents they had live', () => {
  // The same three links; the last to arrive is the oldest, and would close a loop.
  const spawn = (from, to, ts, arrived) => ({ ...cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: from, receiver_thread_id: to }, { ts, thread: from }), received_ms: arrived });
  const links = () => [spawn('root', 'child', T(10), T(100)), spawn('child', 'grandchild', T(20), T(200)), spawn('grandchild', 'child', T(5), T(300))];
  const work = () => [{ ...send(T(11), { thread: 'child' }), received_ms: T(101) }, { ...send(T(21), { thread: 'grandchild' }), received_ms: T(201) }];
  const shape = app => {
    const s = app.S.sessions.get('root');
    app.buildSession(s);
    const g = app.Graph.buildGraph(s);
    return { sessions: [...app.S.sessions.keys()], child: app.rootThread('child'), parents: ['child', 'grandchild'].map(k => g.nodes.get('agent:' + k)?.parentKey) };
  };
  // Live: one batch at a time, as they arrived.
  const live = load({ now: NOW });
  const [l1, l2, l3] = links(), [w1, w2] = work();
  for (const batch of [[l1], [w1], [l2], [w2], [l3]]) live.addEvents(batch);
  // After a restart: everything in one snapshot, sorted by time, as the server loads it.
  const restarted = load({ now: NOW });
  restarted.addEvents([...links(), ...work()].sort((a, b) => a.ts_ms - b.ts_ms));
  const want = { sessions: ['root'], child: 'root', parents: ['main', 'agent:child'] };
  eq(shape(live), want);
  eq(shape(restarted), want);
});

test('a Codex log outside any conversation is minor at any severity', () => {
  const app = load({ now: NOW });
  const loose = (severity, extra = {}) => ({ id: ids++, kind: 'log', name: 'event codex_core::client:88', ts_ms: T(1), session_id: 'unknown',
    attrs: { 'otel.severity': severity }, resource: { 'service.name': 'codex_exec' }, ...extra });
  const out = app.Codex.canonical([loose('INFO'), loose('WARN'), cx('codex.user_prompt', { prompt: 'x', 'conversation.id': undefined }, { thread: 'unknown' })], 'unknown');
  eq(out.map(e => !!e.minor), [true, true, true]);
  const s = build(app, [loose('INFO')]);
  assert.equal(app.listPage([s]).items[0].shown, false, 'not listed as "(no session id)"');
  // In a conversation, the same log is an event of its own; and another agent's log is never touched.
  const inThread = { ...loose('INFO'), session_id: 'root' };
  assert.equal(app.Codex.canonical([inThread, prompt(T(0), 'go')], 'root')[0].minor, undefined);
  const claude = { ...loose('INFO'), resource: { 'service.name': 'claude-code' } };
  assert.equal(app.Codex.canonical([claude], 'unknown')[0], claude);
});

test('links that arrived at the same moment are taken oldest first, then in id order', () => {
  const spawn = (from, to, ts, arrived, id) => ({ ...cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: from, receiver_thread_id: to }, { ts, thread: from, id }), received_ms: arrived });
  const parentOf = list => { const app = load({ now: NOW }); app.addEvents(list); return app.S.threadParent.get('kid'); };
  // One batch: the older link wins, wherever it sits in the batch.
  assert.equal(parentOf([spawn('a', 'kid', T(9), T(50), 1), spawn('b', 'kid', T(3), T(50), 2)]), 'b');
  // Same time too: the lower id.
  assert.equal(parentOf([spawn('a', 'kid', T(3), T(50), 9), spawn('b', 'kid', T(3), T(50), 4)]), 'b');
  // An event with no arrival time (none is stored without one) is taken by its time.
  const old = spawn('c', 'kid', T(9), T(50), 5); delete old.received_ms;
  assert.equal(parentOf([old, spawn('a', 'kid', T(1), T(50), 6)]), 'a');
  assert.equal(parentOf([spawn('a', 'kid', T(1), T(50), 6), old]), 'a');
});

test('an event delivered twice is added once, and a receive leaves the unknown session without emptying it', () => {
  const app = load({ now: NOW });
  const { S } = app;
  const p = prompt(T(0), 'go');
  app.addEvents([p]);
  app.addEvents([p, p]);
  assert.equal(S.sessions.get('root').events.length, 1);
  // The unknown session also holds an event outside any conversation: it stays, without the receive.
  const recv = cx('codex.agent_communication', { communication_id: 'm1', state: 'receive' }, { ts: T(2), thread: 'unknown' });
  const models = cx('codex.api_request', { endpoint: '/models' }, { ts: T(1), thread: 'unknown' });
  app.addEvents([models, recv]);
  app.addEvents([cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid', communication_id: 'm1' }, { ts: T(1) })]);
  eq(S.sessions.get('unknown').events.map(e => e.id), [models.id]);
  assert.ok(S.sessions.get('root').events.includes(recv));
});

test('links stored in the same millisecond keep the order they were stored in, live and after a restart', () => {
  // Two batches, one millisecond: A's link first, then B's, older by the exporter's clock.
  const spawn = (from, ts, seq) => ({ ...cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: from, receiver_thread_id: 'kid' }, { ts, thread: from }), received_ms: T(50), ingest_seq: seq });
  const a = () => spawn('a', T(9), 1), b = () => spawn('b', T(3), 2);
  const live = load({ now: NOW });
  live.addEvents([a()]); live.addEvents([b()]);
  const restarted = load({ now: NOW });
  restarted.addEvents([b(), a()]);   // as the server loads them: by time
  assert.equal(live.S.threadParent.get('kid'), 'a');
  assert.equal(restarted.S.threadParent.get('kid'), 'a');
});

test('a session of nothing but minor events stays out of the list, whatever its rows and whatever is searched', () => {
  const app = load({ now: NOW });
  // Outside any conversation: a /responses request (an api row) and an INFO log.
  const info = { id: ids++, kind: 'log', name: 'event codex_core::client:88', ts_ms: T(2), session_id: 'unknown',
    attrs: { 'otel.severity': 'INFO' }, resource: { 'service.name': 'codex_exec' } };
  const s = build(app, [send(T(1), { thread: 'unknown' }), info]);
  assert.ok(s.rows.some(r => r.type === 'api'));
  assert.equal(s.rows.filter(app.rowVisible).length, 0, 'its api row is minor too');
  assert.equal(app.listPage([s]).items[0].shown, false);
  for (const q of ['unknown', 'codex_core', 'gpt']) {
    app.S.q = q;
    assert.equal(app.listPage([s]).items[0].shown, false, q);
  }
  // With minor events ticked, it is listed, and found by a search.
  app.S.showAll = true;
  assert.equal(app.listPage([s]).items[0].shown, true, 'found by "gpt"');
  app.S.q = '';
  assert.equal(app.listPage([s]).items[0].shown, true);
  assert.equal(s.rows.filter(app.rowVisible).length, 2);
  // A real conversation's api row stays visible.
  app.S.showAll = false;
  const real = build(app, [send(T(1))]);
  assert.equal(real.rows.filter(app.rowVisible).length, 1);
});

test('a stop ends the open request of the subagent it names, and of no other when which one that is can\'t be told', () => {
  const app = load({ now: NOW });
  const spawn = kid => cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: kid }, { ts: T(1) });
  const started = (s, call, name) => result(T(s), call, 'spawn_agent', JSON.stringify({ task_name: name }), JSON.stringify({ task_name: `/root/${name}` }));
  const stop = (attrs = {}) => result(T(9), 'k1', 'interrupt_agent', '{"target":"b"}', '{}', attrs);
  const over = evs => app.Codex.canonical(evs, 'root').filter(app.Codex.halted).map(e => e.raw.attrs['conversation.id']);
  const sent = [send(T(5), { thread: 'ka' }), send(T(5), { thread: 'kb' })];
  // One after the other: each path is the thread spawned since the last.
  eq(over([spawn('ka'), started(2, 's1', 'a'), spawn('kb'), started(3, 's2', 'b'), ...sent, stop()]), ['kb']);
  eq(over([spawn('ka'), started(2, 's1', 'a'), spawn('kb'), started(3, 's2', 'b'), ...sent, stop({ success: 'false' })]), []);
  // Both at once: neither is known, until a tool of one names its path.
  const both = [spawn('ka'), spawn('kb'), started(2, 's1', 'a'), started(3, 's2', 'b')];
  eq(over([...both, ...sent, stop()]), []);
  eq(over([...both, result(T(4), 'c1', 'exec_command', '{"cmd":"ls"}', '', { agent_name: '/root/b' }, { thread: 'kb' }), ...sent, stop()]), ['kb']);
});

test('stopTarget reads the subagent a stop names, by thread or path, and nothing else', () => {
  const { Codex } = load({ now: NOW });
  const of = (args, a = {}) => plain(Codex.stopTarget({ tool_name: 'interrupt_agent', arguments: JSON.stringify(args), ...a }));
  assert.deepEqual(of({ target: 'b' }, { agent_name: '/root/a' }), { id: 'b', path: '/root/a/b' });
  assert.deepEqual(of({ target: '/root/b' }), { id: '/root/b', path: '/root/b' });
  assert.deepEqual(of({ target: 'b' }), { id: 'b', path: null });   // relative to a path not logged
  for (const args of [{}, { target: '' }, { target: 7 }, null]) assert.equal(of(args), null);
  assert.equal(of({ target: 'b' }, { tool_name: 'wait_agent' }), null);
  assert.equal(Codex.stopTarget({ tool_name: 'close_agent' }), null);
  assert.equal(Codex.spawnedPath({ tool_name: 'spawn_agent', output: 'failed' }), null);
  assert.equal(Codex.spawnedPath({ tool_name: 'exec_command', output: '{"task_name":"/root/b"}' }), null);
});

test('wasIdle tells from its output whether a stop found its subagent running', () => {
  const { Codex } = load({ now: NOW });
  const of = was => Codex.wasIdle({ output: JSON.stringify({ previous_status: was }) });
  assert.deepEqual(['running', 'pending_init'].map(of), [false, false]);
  assert.deepEqual(['interrupted', 'shutdown', 'not_found', { completed: null }, { errored: 'x' }].map(of), [true, true, true, true, true]);
  assert.deepEqual([Codex.wasIdle({ output: '' }), Codex.wasIdle({})], [undefined, undefined]);
});

test('sessionOf reads the session a command goes on in from its output\'s header alone', () => {
  const { Codex } = load({ now: NOW });
  const out = (head, text) => `Chunk ID: 1a2b3c\nWall time: 1.0 seconds\n${head}\nOriginal token count: 9\nOutput:\n${text}`;
  assert.equal(Codex.sessionOf(out('Process running with session ID 41', 'ok')), '41');
  assert.equal(Codex.sessionOf(out('Process exited with code 0', 'Process running with session ID 41')), null);
  assert.equal(Codex.sessionOf(null), null);
});

test('stdinOf tells Ctrl+C, other input and a check apart, and reads no other tool', () => {
  const { Codex } = load({ now: NOW });
  const of = (args, name = 'write_stdin') => plain(Codex.stdinOf(name, typeof args === 'string' ? args : JSON.stringify(args)));
  assert.deepEqual(of({ session_id: 41, chars: '\u0003' }), { session: '41', how: 'interrupt' });
  assert.deepEqual(of({ session_id: 41, chars: 'yes\n' }), { session: '41', how: 'input' });
  assert.deepEqual(of({ session_id: 41, chars: '' }), { session: '41', how: 'check' });
  assert.deepEqual(of({ session_id: 41 }), { session: '41', how: 'check' });
  assert.deepEqual(of({ chars: '' }), { session: null, how: 'check' });
  assert.equal(of('{"session_id": 4'), null);
  assert.equal(of({ session_id: 41, chars: '\u0003' }, 'exec_command'), null);
});

// ------------------------------------------------------------------ session titles

// The request Codex's terminal UI sends for a title, as its source writes it (0.174.0 to 0.180.0):
// at most 960 bytes, your prompt cut to fit.
const TITLE_ASK = "Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, acronyms, or code terms require otherwise. Preserve ticket references exactly. Write in the user's language. Do not use quotes, markdown, or trailing punctuation. Do not answer the request.";
const titleAsk = text => {
  const head = `${TITLE_ASK}\n\nUser prompt:\n`;
  let quote = '';
  for (const ch of text.trim()) { if (Buffer.byteLength(head + quote + ch) > 960) break; quote += ch; }
  return head + quote;
};
const titleThread = (ts, text, title, thread = 'names') => [cx('codex.conversation_starts', {}, { ts, thread }), prompt(ts + 1, titleAsk(text), { thread }),
  send(ts + 2, { thread }), done(ts + 300, { output_token_count: '18' }, { thread }), ...(title ? [answer(ts + 301, JSON.stringify({ title }), {}, { thread })] : [])];
const built = (app, id) => { const s = app.S.sessions.get(id); app.buildSession(s); app.linkRows(s); return s; };

test('the thread Codex asks for a title in names the session whose prompt it quotes, and is a side call of it', () => {
  const app = load({ now: NOW });
  app.addEvents([prompt(T(0), ' count the lines\n'), send(T(1)), ...titleThread(T(5), 'count the lines', 'Count file lines'), done(T(20)), answer(T(21), '2')]);
  eq([...app.S.sessions.keys()], ['root']);
  assert.equal(app.rootThread('names'), 'root');
  const s = built(app, 'root');
  assert.deepEqual([s.title, s.named, s.asked], ['Count file lines', 'Count file lines', ' count the lines\n']);
  // Codex's own request is no prompt of yours, and its thread no subagent.
  assert.equal(s.prompts, 1);
  const rows = visible(app, s);
  eq(rows.map(r => r.type), ['prompt', 'api', 'api']);
  eq(rows.map(r => r.view.qsrc ?? null), [null, null, 'generate_session_title']);
  assert.equal(rows[0].link.calls[0], 1, 'your prompt goes with the call that answers it');
  eq(rows.map(r => r.who), ['', '', '']);
  assert.equal([...app.Graph.buildGraph(s).nodes.values()].some(n => n.kind === 'agent'), false);
  // It counts, as Claude Code's own title call does.
  assert.deepEqual([s.apis, s.tout], [2, 43 + 18]);
  // Shown as a side call in the flow: only when asked for.
  const models = side => [...app.Flow.steps(s, { side }).lanes.values()].flat().filter(i => i.kind === 'model').map(i => i.side);
  eq([models(false), models(true)], [[false], [false, true]]);
});

test('a title is matched however late or cut its request is, and live as after a restart', () => {
  const long = 'é'.repeat(100) + ' and then '.repeat(80);   // cut inside, by bytes
  const events = [prompt(T(0), long), send(T(1)), ...titleThread(T(5), long, 'Long one')];
  for (const order of [e => [e], e => e.map(x => [x]), e => [...e].reverse().map(x => [x])]) {
    const app = load({ now: NOW });
    for (const batch of order(events)) app.addEvents(batch);
    eq([...app.S.sessions.keys()], ['root']);
    assert.equal(built(app, 'root').title, 'Long one');
  }
  // As the server sends it: your prompt cut after 600 characters.
  const app = load({ now: NOW });
  app.addEvents([{ ...events[0], attrs: { ...events[0].attrs, prompt: long.slice(0, 600) + '…' } }, ...events.slice(1)]);
  assert.equal(built(app, 'root').title, 'Long one');
});

test('a title request that does not tell its session stays apart', () => {
  const apart = events => { const app = load({ now: NOW }); app.addEvents(events); return [...app.S.sessions.keys()].sort(); };
  const ask = titleThread(T(5), 'go', 'Do it');
  // Another prompt, also one that only starts alike; one sent later, or long before.
  eq(apart([prompt(T(0), 'stop'), ...ask]), ['names', 'root']);
  eq(apart([prompt(T(0), 'go on'), ...ask]), ['names', 'root']);
  eq(apart([prompt(T(9), 'go'), ...ask]), ['names', 'root']);
  eq(apart([prompt(T(5) - 60_001, 'go'), ...ask]), ['names', 'root']);
  // The same prompt in two sessions at once.
  eq(apart([prompt(T(0), 'go'), prompt(T(1), 'go', { thread: 'other' }), ...ask]), ['names', 'other', 'root']);
  // Prompts logged without their text.
  const hidden = e => (e.name === 'codex.user_prompt' ? { ...e, attrs: { ...e.attrs, prompt: '[REDACTED]' } } : e);
  eq(apart([prompt(T(0), 'go'), ...ask].map(hidden)), ['names', 'root']);
  // The name suggested on /rename, which quotes the conversation, is not the session's title.
  const rename = prompt(T(5), `${TITLE_ASK}\nPrioritize the current task and latest substantive user request.\n\nRecent conversation messages:\ngo`, { thread: 'names' });
  eq(apart([prompt(T(0), 'go'), rename]), ['names', 'root']);
});

test('one prompt sent in two sessions in turn gives each its own title', () => {
  const app = load({ now: NOW });
  app.addEvents([prompt(T(0), 'go'), ...titleThread(T(5), 'go', 'First', 'n1'), prompt(T(20), 'go', { thread: 'other' }), ...titleThread(T(25), 'go', 'Second', 'n2')]);
  eq([...app.S.sessions.keys()].sort(), ['other', 'root']);
  eq([built(app, 'root').title, built(app, 'other').title], ['First', 'Second']);
});

test('a title request whose answer was not logged leaves the session its first prompt', () => {
  const app = load({ now: NOW });
  app.addEvents([prompt(T(0), 'count the lines'), ...titleThread(T(5), 'count the lines', null)]);
  const s = built(app, 'root');
  assert.deepEqual([s.title, s.named], ['count the lines', null]);
});

test('a title request that starts while a tool runs is not where the tool\'s result went', () => {
  const app = load({ now: NOW });
  app.addEvents([prompt(T(0), 'go'), send(T(1)), decision(T(2), 'c1', 'exec_command'), done(T(3)), result(T(4), 'c1', 'exec_command', '{"cmd":"ls"}', 'ok'),
    ...titleThread(T(5), 'go', 'Do it'), send(T(30)), done(T(40))]);
  const s = built(app, 'root'), tool = s.rows.find(r => r.type === 'tool'), next = s.rows.filter(r => r.type === 'api').at(-1);
  assert.equal(tool.link.to, next.link.tag);
});

test('a title call the proxy recorded too is one side call', () => {
  const app = load({ now: NOW }), at = T(5) + 2;
  const p = (name, ts, attrs, summary) => ({ ...cx(name, { 'inspector.source': 'proxy', 'inspector.api': 'responses', 'inspector.agent_start_ms': String(at), request_body_id: 'proxy:1',
    ...(name === 'api_request_body' ? {} : { request_id: 'proxy:1' }), model: 'gpt-6.2-astra', ...attrs }, { ts, thread: 'names' }), summary });
  app.addEvents([prompt(T(0), 'go'), ...titleThread(T(5), 'go', null), p('api_request_body', at + 1, {}, { n_tools: 2, last_user_text: titleAsk('go').slice(0, 300) }),
    p('api_response_body', at + 297, {}, { text: '{"title":"From the body"}', tool_uses: [] }), p('api_request', at + 298, { 'inspector.ending': 'complete', input_tokens: 17712 - 7168, cache_read_tokens: 7168, output_tokens: 18 })]);
  const s = built(app, 'root');
  assert.deepEqual([s.title, s.prompts, s.apis], ['From the body', 1, 1]);
  eq(visible(app, s).filter(r => r.type === 'api').map(r => [r.who, r.view.qsrc]), [['', 'generate_session_title']]);
});
