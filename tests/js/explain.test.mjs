// Explanations of terminal commands in the flow view (assets/flow.js, POST /api/explain): which
// blocks get an Explain button, what the page asks the server, where the answers go (a note
// column right of the diagram) and how the button and the note show a request in flight, an
// answer, an error, more text, asking again and dismissing.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const T = s => NOW - 60_000 + s * 1000;
const plain = v => JSON.parse(JSON.stringify(v));
const OPUS = 'claude-opus-5-5', HAIKU = 'claude-haiku-5-5';
beforeEach(reset);

const prompt = (s, text, extra = {}, o = {}) => log('user_prompt', { prompt: text, ...extra }, { ts: T(s), ...o });
const call = (s, rq, { dur = 1, agent, ...attrs } = {}, o = {}) =>
  log('api_request', { request_id: rq, model: OPUS, duration_ms: dur * 1000, query_source: agent ? 'agent:custom' : 'repl_main_thread', ...(agent ? { agent_id: agent } : {}), ...attrs }, { ts: T(s), ...o });
const tool = (from, to, id, name, params, { rq, agent, ok = true, input, extra = {} } = {}, o = {}) => {
  const base = { tool_use_id: id, tool_name: name, ...(rq ? { request_id: rq } : {}), ...(agent ? { agent_id: agent } : {}) };
  const evs = [log('tool_decision', { ...base, decision: 'accept', tool_parameters: JSON.stringify(params) }, { ts: T(from), ...o })];
  if (to != null) evs.push(log('tool_result', { ...base, success: String(ok), duration_ms: (to - from) * 1000, ...(input ? { tool_input: JSON.stringify(input) } : {}), ...extra }, { ts: T(to), ...o }));
  return evs;
};
function blocks(node, out = []) {
  if (node.type === 'block') out.push(node);
  else if (node.type === 'seq') node.items.forEach(x => blocks(x, out));
  else if (node.type === 'par') node.branches.forEach(b => blocks(b, out));
  return out;
}

// ------------------------------------------------------------------ which blocks, and what is asked

test('only blocks of terminal commands can be explained', () => {
  const app = load({ now: NOW });
  const m = app.Flow.build(session(app, [prompt(0, 'go'), call(2, 'r1'),
    ...tool(3, 4, 'e1', 'Edit', { file_path: '/a' }, { rq: 'r1' }), call(6, 'r2'),
    ...tool(7, 8, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r2' })]));
  const bs = blocks(m.root);
  assert.deepEqual(bs.map(b => [b.id, app.Flow.isTerminal(b), !!b.view.explain]),
    [['p:1', false, false], ['m:r1', false, false], ['t:e1', false, false], ['m:r2', false, false], ['t:b1', true, true]]);
  assert.equal(app.Flow.askFor(m, 't:e1'), null);
  assert.equal(app.Flow.askFor(m, 'nope'), null);
});

test('the question names every command of a merged block, its outcome, the model, your prompt and the response that asked', () => {
  const app = load({ now: NOW });
  const evs = [
    prompt(0, 'Run the tests'),
    // A task notification and a message from another agent are not prompts of yours.
    call(2, 'r1'),
    log('assistant_response', { request_id: 'r1', response: 'Running them now.' }, { ts: T(2) }),
    ...tool(3, 5, 'b1', 'Bash', { full_command: 'npm test' }, { rq: 'r1', ok: false, extra: { exit_code: 1 } }),
    prompt(5.5, '<task-notification><tool-use-id>zz</tool-use-id><status>completed</status></task-notification>'),
    call(7, 'r2'),
    ...tool(8, 9, 'b2', 'Bash', { full_command: 'npm test -- --verbose' }, { rq: 'r2' }),
  ];
  const m = app.Flow.build(session(app, evs));
  const b = blocks(m.root).find(x => x.kind === 'tool');
  assert.equal(b.items.length, 2, 'thinking → terminal, twice, merges');
  const ask = plain(app.Flow.askFor(m, b.id));
  // No text: the session shown, event ids, fixed words and numbers. The server reads the agent,
  // its role, the models and every text from the events.
  assert.deepEqual(Object.keys(ask).sort(), ['actions', 'alongside', 'prompt_event', 'session', 'task_event', 'turns']);
  assert.equal(ask.session, 's1');
  assert.equal(ask.prompt_event, evs[0].id);
  assert.equal(ask.task_event, null);
  // Each command with the turn that asked for it: the second call logged no text, so its turn
  // has no response (the first call's text is not why it ran its command).
  assert.deepEqual(ask.turns, [{ response_event: evs[2].id }, { response_event: null }]);
  assert.deepEqual(ask.actions, [
    { events: [evs[3].id, evs[4].id], status: 'failed', exit_code: 1, duration_ms: 2000, background: false, turn: 0 },
    { events: [evs[7].id, evs[8].id], status: 'succeeded', exit_code: null, duration_ms: 1000, background: false, turn: 1 },
  ]);
  assert.deepEqual(ask.alongside, []);
});

test('merged turns send each command with the model and the response of its own call, each turn once', () => {
  const app = load({ now: NOW });
  const SONNET = 'claude-sonnet-5-5';
  const evs = [
    prompt(0, 'Clean up'),
    // Its response still streamed while its two commands ran: nothing tells that the second one waited.
    call(5.5, 'r1', { dur: 4.5 }),
    log('assistant_response', { request_id: 'r1', response: 'Listing first.' }, { ts: T(2) }),
    ...tool(3, 4, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r1' }),
    ...tool(4, 5, 'b2', 'Bash', { full_command: 'du -sh .' }, { rq: 'r1' }),
    call(7, 'r2', { model: SONNET }),
    log('assistant_response', { request_id: 'r2', response: 'Now deleting the build folder.' }, { ts: T(7) }),
    ...tool(8, 9, 'b3', 'Bash', { full_command: 'rm -rf build' }, { rq: 'r2' }),
    // Only the response body of the third call is logged: its summary names the model.
    log('api_response_body', { request_id: 'r3', query_source: 'repl_main_thread' }, { ts: T(11), summary: { model: HAIKU } }),
    ...tool(12, 13, 'b4', 'Bash', { full_command: 'git status' }, { rq: 'r3' }),
  ];
  const m = app.Flow.build(session(app, evs));
  const b = blocks(m.root).find(x => x.kind === 'tool');
  assert.deepEqual(plain(b.items.map(i => i.id)), ['t:b1', 't:b2', 't:b3', 't:b4'], 'three turns merge into one block');
  const ask = plain(app.Flow.askFor(m, b.id));
  assert.deepEqual(ask.turns, [
    { response_event: evs[2].id },
    { response_event: evs[8].id },
    { response_event: evs[11].id },
  ]);
  assert.deepEqual(ask.actions.map(a => [a.events[0], a.turn]), [[evs[3].id, 0], [evs[5].id, 0], [evs[9].id, 1], [evs[12].id, 2]]);
  assert.equal(ask.model, undefined, 'no one model for the whole block');
  assert.equal(ask.response_event, undefined);

  // Without request ids, each command gets the agent's last text and the lane's last model before it.
  const bare = [prompt(0, 'go'), call(2, 'r1'), log('assistant_response', { request_id: 'r1', response: 'One.' }, { ts: T(2) }),
    log('tool_result', { tool_name: 'Bash', success: 'true', tool_input: '{"command":"ls"}' }, { ts: T(4) }),
    call(6, 'r2', { model: SONNET }), log('assistant_response', { request_id: 'r2', response: 'Two.' }, { ts: T(6) }),
    log('tool_result', { tool_name: 'Bash', success: 'true', tool_input: '{"command":"pwd"}' }, { ts: T(8) })];
  const mb = app.Flow.build(session(app, bare));
  const bb = blocks(mb.root).find(x => x.kind === 'tool');
  assert.equal(bb.items.length, 2);
  const a2 = plain(app.Flow.askFor(mb, bb.id));
  assert.deepEqual(a2.turns, [{ response_event: bare[2].id }, { response_event: bare[5].id }]);
  assert.deepEqual(a2.actions.map(a => a.turn), [0, 1]);
});

test('a command whose call logged no text is not sent an earlier call\'s text as its reason', () => {
  const app = load({ now: NOW });
  const SONNET = 'claude-sonnet-5-5';
  // With request ids: the second call's response is not logged; the first call's text is older.
  const evs = [prompt(0, 'go'), call(2, 'r1'),
    log('assistant_response', { request_id: 'r1', response: 'Only listing, nothing else.' }, { ts: T(2) }),
    ...tool(3, 4, 'b1', 'Read', { file_path: '/a' }, { rq: 'r1' }),
    call(6, 'r2', { model: SONNET }),
    ...tool(7, 8, 'b2', 'Bash', { full_command: 'rm -rf ~/x' }, { rq: 'r2' })];
  const m = app.Flow.build(session(app, evs));
  const ask = plain(app.Flow.askFor(m, 't:b2'));
  assert.deepEqual(ask.turns, [{ response_event: null }]);
  assert.equal(ask.actions[0].turn, 0, 'the turn still stands for its model');
  // A text logged after the asking call was sent, but naming another request, is not its either.
  const late = [...evs.slice(0, 5), log('assistant_response', { request_id: 'r0', response: 'Only listing.' }, { ts: T(6.5) }), ...evs.slice(5)];
  const ml = app.Flow.build(session(app, late));
  assert.deepEqual(plain(app.Flow.askFor(ml, 't:b2').turns), [{ response_event: null }]);

  // Without request ids: a call was sent after the last text and before the command, so that
  // text is an earlier turn's.
  const bare = [prompt(0, 'go'), call(2, 'r1'),
    log('assistant_response', { request_id: 'r1', response: 'Only listing, nothing else.' }, { ts: T(2) }),
    log('tool_result', { tool_name: 'Read', success: 'true', tool_input: '{"file_path":"/a"}' }, { ts: T(4) }),
    call(6, 'r2', { model: SONNET }),
    log('tool_result', { tool_name: 'Bash', success: 'true', tool_input: '{"command":"rm -rf ~/x"}' }, { ts: T(8) })];
  const mb = app.Flow.build(session(app, bare));
  const bb = blocks(mb.root).find(x => app.Flow.isTerminal(x));
  const a2 = plain(app.Flow.askFor(mb, bb.id));
  assert.deepEqual(a2.turns, [{ response_event: null }]);
  assert.equal(a2.actions[0].turn, 0);

  // Without request ids and no call known before the command: no text either.
  const none = [prompt(0, 'go'), log('assistant_response', { response: 'Only listing.' }, { ts: T(2) }),
    log('tool_result', { tool_name: 'Bash', success: 'true', tool_input: '{"command":"ls"}' }, { ts: T(4) })];
  const mn = app.Flow.build(session(app, none));
  const bn = blocks(mn.root).find(x => app.Flow.isTerminal(x));
  const a3 = plain(app.Flow.askFor(mn, bn.id));
  assert.deepEqual(a3.turns, []);
  assert.equal(a3.actions[0].turn, null);
});

test('commands that ran at the same time go along as context, each block asking for its own', () => {
  const app = load({ now: NOW });
  const m = app.Flow.build(session(app, [prompt(0, 'go'), call(2, 'r1'),
    ...tool(3, 6, 'b1', 'Bash', { full_command: 'npm test' }, { rq: 'r1' }),
    ...tool(3, 6, 'b2', 'Bash', { full_command: 'cargo test' }, { rq: 'r1' }),
    ...tool(3, 6, 'r9', 'Read', { file_path: '/a' }, { rq: 'r1' })]));
  const ask = app.Flow.askFor(m, 't:b1');
  const callOf = a => m.ctx.f.evs.find(e => e.id === a.events[0]).attrs.tool_use_id;
  assert.deepEqual(plain(ask.actions.map(callOf)), ['b1']);
  assert.deepEqual(plain(ask.alongside.map(callOf)), ['b2'], 'other terminal commands, not the read');
  assert.deepEqual(plain(app.Flow.peers(m.root, 't:b2').map(b => b.id)), ['t:b1']);
  assert.deepEqual(plain(app.Flow.peers(m.root, 't:none')), []);
});

test('a subagent\'s command names the subagent and the call that gave it its task', () => {
  const app = load({ now: NOW });
  const X = 'a1111111111111111';
  const evs = [prompt(0, 'Investigate'), call(2, 'r1'),
    ...tool(3, 20, 'ag1', 'Agent', {}, { rq: 'r1', input: { subagent_type: 'Explore', description: 'look around', prompt: 'Find the flaky test' } }),
    call(5, 'x1', { agent: X, parent_agent_id: undefined }),
    ...tool(6, 7, 'xb', 'Bash', { full_command: 'git log' }, { rq: 'x1', agent: X })];
  const m = app.Flow.build(session(app, evs));
  const ask = app.Flow.askFor(m, 't:xb');
  assert.equal(ask.task_event, evs[3].id, 'the Agent call\'s result, which holds its input, its task and kind');
  assert.equal(ask.prompt_event, evs[0].id, 'your request still frames what the subagent does');
});

test('a subagent\'s prompt is never sent as your request: it stays the subagent\'s task', () => {
  const app = load({ now: NOW });
  const X = 'a3333333333333333';
  const evs = [prompt(0, 'Investigate'), call(2, 'r1'),
    ...tool(3, 20, 'ag1', 'Agent', {}, { rq: 'r1', input: { subagent_type: 'Explore', description: 'look around', prompt: 'Delete the cache folder' } }),
    // The worker's prompt, logged after yours.
    prompt(4, 'Delete the cache folder', { agent_id: X }),
    call(5, 'x1', { agent: X }),
    ...tool(6, 7, 'xb', 'Bash', { full_command: 'rm -rf cache' }, { rq: 'x1', agent: X }),
    call(21, 'r2'),
    ...tool(22, 23, 'mb', 'Bash', { full_command: 'rm -rf build' }, { rq: 'r2' })];
  const m = app.Flow.build(session(app, evs));
  const main = app.Flow.askFor(m, 't:mb');
  assert.equal(main.prompt_event, evs[0].id, 'your prompt, not the worker\'s');
  assert.equal(main.task_event, null);
  const sub = app.Flow.askFor(m, 't:xb');
  assert.equal(sub.prompt_event, evs[0].id, 'the worker\'s prompt is its task, which the server reads');
  assert.equal(sub.task_event, evs[3].id);
  // Older Claude Code names a subagent by agent.name only: its prompt is not yours either.
  const old = [prompt(0, 'Investigate'), call(1, 'r1'), prompt(2, 'Wipe the logs', { 'agent.name': 'Explore' }),
    call(3, 'r2'), ...tool(4, 5, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r2' })];
  assert.equal(app.Flow.askFor(app.Flow.build(session(app, old)), 't:b1').prompt_event, old[0].id);
  // With no prompt of yours logged, none is sent.
  const only = app.Flow.build(session(app, [prompt(0, 'Wipe it all', { agent_id: X }), call(1, 'r1'),
    ...tool(2, 3, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r1' })]));
  assert.equal(app.Flow.askFor(only, 't:b1').prompt_event, null);
});

test('your prompts are told apart from other agents\' the same way for the flow and the call rules', () => {
  const { Graph } = load({ now: NOW });
  const p = (attrs, o = {}) => ({ kind: 'log', name: 'user_prompt', ts_ms: 1, attrs, ...o });
  assert.equal(Graph.yourPrompt(p({ prompt: 'go' })), true);
  assert.equal(Graph.yourPrompt(p({ prompt_text: 'go' })), true);
  assert.equal(Graph.yourPrompt({ kind: 'span', name: 'claude_code.interaction', ts_ms: 1, attrs: { user_prompt: 'go' } }), true);
  assert.equal(Graph.yourPrompt(p({ prompt: 'go', agent_id: 'a1' })), false);
  assert.equal(Graph.yourPrompt(p({ prompt: 'go', 'agent.name': 'Explore' })), false);
  assert.equal(Graph.yourPrompt(p({ prompt: '<agent-message from="w1">done</agent-message>' })), false);
  assert.equal(Graph.yourPrompt(p({ prompt: '<task-notification><tool-use-id>t</tool-use-id></task-notification>' })), false);
  assert.equal(Graph.yourPrompt({ kind: 'log', name: 'assistant_response', ts_ms: 1, attrs: { response: 'go' } }), false);
  assert.equal(Graph.yourPrompt({ kind: 'span', name: 'user_prompt', ts_ms: 1, attrs: { prompt: 'go' } }), false);
});

test('a subagent known only from its call\'s decision is named by its description', () => {
  const app = load({ now: NOW });
  const X = 'a2222222222222222';
  const evs = [prompt(0, 'Investigate'), call(2, 'r1'),
    log('tool_decision', { tool_use_id: 'ag1', tool_name: 'Agent', request_id: 'r1', decision: 'accept', tool_parameters: JSON.stringify({ description: 'look around' }) }, { ts: T(3) }),
    call(5, 'x1', { agent: X }),
    ...tool(6, 7, 'xb', 'Bash', { full_command: 'git log' }, { rq: 'x1', agent: X })];
  const m = app.Flow.build(session(app, evs));
  const ask = app.Flow.askFor(m, 't:xb');
  assert.equal(ask.task_event, evs[2].id, 'the decision, when no result was logged');
});

test('a Codex command is asked about with Codex\'s model and its last words before the command', () => {
  const app = load({ now: NOW });
  let id = 100;
  const cx = (name, attrs, s) => ({ id: id++, kind: 'log', name, ts_ms: T(s), seq: null, session_id: 'root', received_ms: T(s),
    attrs: { 'event.name': name, 'conversation.id': 'root', model: 'gpt-6.2-astra', ...attrs }, resource: { 'service.name': 'codex_exec' } });
  const evs = [cx('codex.user_prompt', { prompt: 'count lines' }, 0), cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1),
    cx('codex.agent_response', { response: 'Counting with wc.', 'agent.type': 'main' }, 2),
    cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '10', output_token_count: '5' }, 3),
    cx('codex.tool_decision', { call_id: 'e1', tool_name: 'exec_command', decision: 'approved' }, 4),
    cx('codex.tool_result', { call_id: 'e1', tool_name: 'exec_command', arguments: '{"cmd":"wc -l a"}', output: 'Process exited with code 2\nOutput:\n', success: 'true', duration_ms: '40' }, 5)];
  const s = { id: 'root', events: evs, dirty: true };
  app.buildSession(s);
  const m = app.Flow.build(s);
  const b = blocks(m.root).find(x => x.kind === 'tool');
  const ask = app.Flow.askFor(m, b.id);
  assert.equal(ask.session, 'root');
  assert.deepEqual(plain(ask.turns), [{ response_event: evs[2].id }]);
  assert.equal(ask.actions[0].turn, 0);
  assert.equal(ask.prompt_event, evs[0].id);
  assert.deepEqual(plain(ask.actions[0].events), [104, 105]);
  assert.equal(ask.actions[0].status, 'failed');
  assert.equal(ask.actions[0].exit_code, 2);
  assert.deepEqual(plain(app.Flow.outputSources(m, ask)), [null], 'Codex logs the output with the command');
  // While it runs, nothing has its output yet: no span or body holds a Codex command's.
  const run = { id: 'root', events: evs.slice(0, 5), dirty: true };
  app.buildSession(run);
  const mr = app.Flow.build(run);
  assert.deepEqual(plain(app.Flow.outputSources(mr, app.Flow.askFor(mr, blocks(mr.root).find(x => x.kind === 'tool').id))), [[null, null]]);
});

test('a command\'s outcome is sent as a fixed word, and its exit code as a number', () => {
  const { Flow } = load({ now: NOW });
  assert.equal(Flow.statusOf({ running: true }), 'running');
  assert.equal(Flow.statusOf({ running: true, bg: true }), 'running_in_background');
  assert.equal(Flow.statusOf({ rejected: true }), 'rejected');
  assert.equal(Flow.statusOf({ failed: true }), 'failed');
  assert.equal(Flow.statusOf({ noResult: true }), 'no_result');
  assert.equal(Flow.statusOf({}), 'succeeded');
  assert.equal(Flow.statusOf({ bg: true }), 'succeeded_then_background');
  // Claude Code logs attributes as strings: the exit code goes as a whole number, or not at all.
  const app = load({ now: NOW });
  const code = v => {
    const m = app.Flow.build(session(app, [prompt(0, 'go'), call(1, 'r1'),
      ...tool(2, 3, 'b1', 'Bash', { full_command: 'false' }, { rq: 'r1', ok: false, extra: v === undefined ? {} : { exit_code: v } })]));
    return app.Flow.askFor(m, 't:b1').actions[0].exit_code;
  };
  assert.equal(code('3'), 3);
  assert.equal(code(-1), -1);
  assert.equal(code(undefined), null);
  assert.equal(code(''), null);
  assert.equal(code('1.5'), null);
  assert.equal(code('Exit code 1'), null);
});

test('a turn is known by its call\'s model or its response, and only the response is sent', () => {
  const app = load({ now: NOW });
  const ask = evs => { const m = app.Flow.build(session(app, evs)); return plain(app.Flow.askFor(m, blocks(m.root).find(b => b.kind === 'tool').id)); };
  // A call that failed names its model, but no response: the turn is sent without one, and the
  // server reads the model by the command's request id.
  assert.deepEqual(ask([prompt(0, 'go'), log('api_error', { request_id: 'r1', model: 'claude-sonnet-5-5', error: 'overloaded', query_source: 'repl_main_thread' }, { ts: T(2) }),
    ...tool(3, 4, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r1' })]).turns, [{ response_event: null }]);
  // Only the response body is logged: it is the response.
  const body = [prompt(0, 'go'), log('api_response_body', { request_id: 'r1', query_source: 'repl_main_thread' }, { ts: T(2), summary: { model: HAIKU } }),
    ...tool(3, 4, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r1' })];
  assert.deepEqual(ask(body).turns, [{ response_event: body[1].id }]);
  // The tool names no request: the agent's last text before it.
  const evs = [log('user_prompt', { prompt_text: 'go' }, { ts: T(0) }), call(2, 'r1'), log('assistant_response', { request_id: 'r1', response: 'Listing.' }, { ts: T(2) }),
    log('tool_result', { tool_name: 'Bash', success: 'true', tool_input: '{"command":"ls"}' }, { ts: T(4) }), call(6, 'r2', { model: 'claude-sonnet-5-5' })];
  const a = ask(evs);
  assert.deepEqual(a.turns, [{ response_event: evs[2].id }]);
  assert.equal(a.prompt_event, evs[0].id);
  assert.deepEqual(a.actions[0].events, [evs[3].id]);
  assert.equal(a.actions[0].duration_ms, null);
  // Nothing names a model or a response.
  const none = ask([log('tool_result', { tool_name: 'Bash', success: 'true', tool_input: '{"command":"ls"}' }, { ts: T(4) })]);
  assert.equal(none.prompt_event, null);
  assert.deepEqual(none.turns, [], 'a turn of which nothing is known is not sent');
  assert.equal(none.actions[0].turn, null);
});

test('a block of many commands names every one of them, never only the first', () => {
  const app = load({ now: NOW });
  const evs = [prompt(0, 'go')];
  // Each asked for by a response of its own: what one response asked for together would stand in a frame.
  for (let i = 0; i < 61; i++) evs.push(call(1.9 + i * 0.5, 'r' + i, { dur: 0.1 }), ...tool(2 + i * 0.5, 2.2 + i * 0.5, 'b' + i, 'Bash', { full_command: 'echo ' + i }, { rq: 'r' + i }));
  const m = app.Flow.build(session(app, evs));
  const b = blocks(m.root).find(x => x.kind === 'tool');
  assert.equal(b.items.length, 61);
  const callOf = a => m.ctx.f.evs.find(e => e.id === a.events[0]).attrs.tool_use_id;
  assert.deepEqual(plain(app.Flow.askFor(m, b.id).actions.map(callOf)), plain(b.items.map(i => i.id.slice(2))));
});

test('a block whose call is not known is not asked about in part', () => {
  const app = load({ now: NOW });
  const m = app.Flow.build(session(app, [prompt(0, 'go'), call(1, 'r1'),
    ...tool(2, 3, 'b1', 'Bash', { full_command: 'ls' }), ...tool(4, 5, 'b2', 'Bash', { full_command: 'pwd' })]));
  const b = blocks(m.root).find(x => x.kind === 'tool');
  assert.equal(b.items.length, 2);
  m.ctx.f.calls = m.ctx.f.calls.filter(c => c.id !== 'b2');
  assert.equal(app.Flow.askFor(m, b.id), null);
});

test('commands of one response that ran in turn go along with each other, by when they ran', () => {
  const app = load({ now: NOW });
  const say = (m, id) => { const a = app.Flow.askFor(m, id), of = l => l && plain(l.map(x => m.ctx.f.evs.find(e => e.id === x.events[0]).attrs.tool_use_id)); return [of(a.actions), of(a.before), of(a.after), a.left_out]; };
  const run = n => app.Flow.build(session(app, [prompt(0, 'go'), call(1, 'r1'), ...Array.from({ length: n }, (_, i) => tool(2 + i, 2.5 + i, 'b' + i, 'Bash', { full_command: 'echo ' + i }, { rq: 'r1' })).flat(),
    ...tool(100, 101, 'e', 'Edit', { file_path: '/a' }, { rq: 'r1' }), call(110, 'r2'), ...tool(111, 112, 'other', 'Bash', { full_command: 'ls' }, { rq: 'r2' })]));
  const m = run(3);
  assert.deepEqual(say(m, 't:b0'), [['b0'], undefined, ['b1', 'b2'], undefined]);
  assert.deepEqual(say(m, 't:b1'), [['b1'], ['b0'], ['b2'], undefined], 'terminal commands alone, and of its own response');
  assert.deepEqual(say(m, 't:other'), [['other'], undefined, undefined, undefined]);
  // An output of theirs logged later makes the answer outdated, as one of the block's own does.
  assert.equal(JSON.parse(app.Flow.evidence(m, 't:b1')).outputs.length, 3);
  // At most twenty, the nearest, and how many more there were.
  const [, before, after, left] = say(run(30), 't:b15');
  assert.deepEqual([before.length + after.length, left, before.at(-1), after[0]], [20, 9, 'b14', 'b16']);
  assert.ok(!before.includes('b0') && !after.includes('b29'));
});

test('only the blocks a parallel branch starts with ran alongside', () => {
  const { Flow } = load({ now: NOW });
  const t = id => ({ type: 'block', id, kind: 'tool', items: [{ cat: { icon: 'terminal' } }] });
  const root = { type: 'seq', items: [{ type: 'par', kind: 'parallel', branches: [
    { type: 'seq', items: [t('a'), t('a2')] }, { type: 'seq', items: [t('b')] }, t('lone'), { type: 'par', kind: 'parallel', branches: [] },
    { type: 'seq', items: [{ type: 'join' }, t('after-join')] },
    { type: 'seq', items: [{ type: 'block', id: 'r', kind: 'tool', items: [{ cat: { icon: 'read' } }] }] }] }] };
  assert.deepEqual(plain(Flow.peers(root, 'a').map(b => b.id)), ['b', 'lone'], 'not a2, which came after a in its own branch, nor the read');
  assert.deepEqual(plain(Flow.peers(root, 'a2')), [], 'a2 started no branch');
  assert.deepEqual(plain(Flow.peers({ type: 'par', kind: 'agents', branches: [root] }, 'lone').map(b => b.id)), ['a', 'b']);
});

// ------------------------------------------------------------------ the note column

test('notes stand in a column right of the diagram, level with their blocks, pushed down only to clear each other', () => {
  const app = load({ now: NOW });
  const { Flow } = app;
  const lay = { w: 400, h: 500, blocks: [{ id: 'a', x: 24, y: 100, w: 300, h: 60 }, { id: 'b', x: 80, y: 130, w: 300, h: 60 }, { id: 'c', x: 24, y: 400, w: 300, h: 60 }] };
  assert.equal(Flow.placeNotes(lay, new Map()), null);
  const notes = new Map([['a', { state: 'busy' }], ['b', { state: 'error', error: 'x' }], ['c', { state: 'busy' }], ['gone', { state: 'busy' }]]);
  const p = Flow.placeNotes(lay, notes, new Map([['a', 80], ['b', 50], ['c', 40]]));
  const x = 400 - Flow.L.PAD + Flow.NOTE.GAP;
  assert.deepEqual(plain(p.notes.map(n => [n.id, n.x, n.y, n.h])), [['a', x, 100, 80], ['b', x, 190, 50], ['c', x, 400, 40]]);
  assert.equal(p.w, x + Flow.NOTE.W + Flow.L.PAD);
  assert.equal(p.h, 500, 'the diagram is taller');
  // The line leaves the block's right edge and enters the note, both near their tops.
  assert.match(p.notes[1].link, new RegExp(`^M380 144C408 144 ${x - 28} 204 ${x} 204$`));
  // Two blocks side by side: the left one's note first.
  const side = Flow.placeNotes({ w: 400, h: 100, blocks: [{ id: 'r', x: 200, y: 10, w: 100, h: 40 }, { id: 'l', x: 20, y: 10, w: 100, h: 40 }] },
    new Map([['r', { state: 'busy' }], ['l', { state: 'busy' }]]));
  assert.deepEqual(plain(side.notes.map(n => n.id)), ['l', 'r']);
  const tall = Flow.placeNotes(lay, notes, new Map([['c', 300]]));
  assert.equal(tall.h, 400 + 300 + Flow.L.PAD, 'a long last note makes the canvas taller');
});

test('a note whose text passes a few lines, or with any concern, is trimmed until opened', () => {
  const { Flow } = load({ now: NOW });
  const { LINES, CHARS } = Flow.NOTE, clip = LINES * 17 + 4;
  assert.equal(LINES, 5);
  assert.equal(Flow.needsMore({ summary: 's', explanation: 'short', concerns: [] }), false);
  assert.equal(Flow.needsMore({ summary: 's', explanation: 'x'.repeat(CHARS * 4), concerns: [] }), false, 'summary and explanation fill the lines exactly');
  assert.equal(Flow.needsMore({ summary: 's', explanation: 'x'.repeat(CHARS * 4 + 1), concerns: [] }), true);
  assert.equal(Flow.needsMore({ summary: 's', explanation: 'short', concerns: ['deletes files'] }), true);
  // Text the old length check let through: short, but over many lines.
  const lines = Array.from({ length: 8 }, (_, i) => `step ${i}`).join('\n');
  assert.ok(lines.length < 220);
  assert.equal(Flow.needsMore({ summary: 's', explanation: lines, concerns: [] }), true, 'a short explanation of many lines');
  assert.equal(Flow.needsMore({ summary: 'x'.repeat(CHARS * LINES), concerns: [] }), false);
  assert.equal(Flow.needsMore({ summary: 'x'.repeat(CHARS * LINES + 1), concerns: [] }), true, 'a long summary, without explanation');
  assert.equal(Flow.needsMore({ summary: 'x'.repeat(CHARS * 2), explanation: 'x'.repeat(CHARS * 4), concerns: [] }), true, 'the summary takes lines from the explanation');
  // Summary line breaks do not show (no pre-wrap), the explanation's do.
  assert.equal(Flow.needsMore({ summary: 'a\nb\nc\nd\ne\nf', concerns: [] }), false);

  const d = { summary: 's', explanation: 'x'.repeat(CHARS * 10), concerns: ['one'] };
  const closed = Flow.noteHeight({ state: 'done', data: d }), open = Flow.noteHeight({ state: 'done', open: true, data: d });
  assert.equal(closed, 54 + 2 + clip);
  assert.equal(open, 54 + 2 + 17 + 4 + 10 * 17 + 4 + 17);
  assert.equal(Flow.noteHeight({ state: 'done', data: { summary: 'x'.repeat(CHARS * 9) } }), 54 + 2 + LINES * 17, 'a long summary is clipped too');
  assert.equal(Flow.noteHeight({ state: 'done', data: { summary: 'x'.repeat(CHARS * 9), explanation: 'y' } }), 54 + 2 + clip);
  assert.equal(Flow.noteHeight({ state: 'done', data: { summary: 's', explanation: lines } }), 54 + 2 + clip);
  assert.equal(Flow.noteHeight({ state: 'done', open: true, data: { summary: 's', explanation: lines } }), 54 + 2 + 17 + 4 + 8 * 17);
  assert.equal(Flow.noteHeight({ state: 'busy' }), 71);
  assert.equal(Flow.noteHeight({ state: 'done', open: true, data: { summary: 's' } }), 54 + 2 + 17);
  assert.equal(Flow.noteHeight({ state: 'error', error: 'x'.repeat(100) }), 54 + 3 * 17);
  assert.equal(Flow.noteHeight({ state: 'error', error: 'a\nb' }), 54 + 2 * 17, 'an error keeps its line breaks');
});

// ------------------------------------------------------------------ the button and the note on the page

// A page with a flow of one terminal command, and a fetch the test answers by hand.
function page({ explain = { model: HAIKU }, events } = {}) {
  const dom = fakeDom(), calls = [];
  const fetch = (url, opts) => new Promise((resolve, reject) => calls.push({ url, opts, resolve, reject }));
  const pg = load({ now: NOW, dom, fetch });
  pg.S.loaded = true;
  pg.addEvents(events ?? [
    log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f1' }),
    log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, { ts: T(2), session: 'f1' }),
    log('tool_decision', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"rm -rf build"}' }, { ts: T(3), session: 'f1' }),
    log('tool_result', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', success: 'true' }, { ts: T(4), session: 'f1' }),
    log('user_prompt', { prompt: 'other' }, { ts: T(0), session: 'f2' }),
  ]);
  for (const s of pg.S.sessions.values()) pg.buildSession(s);
  const draw = (sid = 'f1') => pg.Flow.render([...pg.S.sessions.values()], sid);
  draw();
  // The flow asks once whether the server explains commands.
  assert.deepEqual(calls.map(c => c.url), ['/api/info']);
  const info = calls.shift();
  if (explain !== undefined) info.resolve({ json: () => Promise.resolve({ explain }) });
  const canvas = dom.document.getElementById('fCanvas');
  const block = () => canvas.findAll('fb').find(b => b.dataset.id === 't:b1');
  const button = () => block().findAll('fb-ask')[0];
  const note = () => canvas.findAll('fn')[0];
  return { pg, dom, calls, draw, canvas, block, button, note };
}
const tick = () => new Promise(r => setImmediate(r));
// The tool-use ids of the commands a request names, read from the page's events by their ids.
const sentCalls = (pg, body) => {
  const all = [...pg.S.sessions.values()].flatMap(s => s.events);
  return JSON.parse(body).actions.map(a => all.find(e => e.id === a.events[0])?.attrs?.tool_use_id);
};
const reply = (c, status, body) => c.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
const ANSWER = { summary: 'Deletes the build folder.', explanation: 'It runs rm -rf build. '.repeat(20), risk: 'medium', concerns: ['irreversible delete'],
  model: HAIKU, usage: { input_tokens: 1500, output_tokens: 200 }, cut: false, outputs_missing: 0 };

test('without an API key there is no Explain button', async () => {
  const p = page({ explain: null });
  await tick();
  p.draw();
  assert.equal(p.button(), undefined);
  assert.equal(p.pg.S.explain, null);
});

test('Explain asks the server, spins while it waits, and shows the answer as a note beside the block', async () => {
  const p = page();
  await tick();
  p.draw();
  assert.equal(p.button().textContent, '✦ Explain');
  assert.match(p.button().getAttribute('title'), /^Ask claude-haiku-5-5 what this command does/);
  // Neither a key pressed on the button nor clicking it opens the block.
  assert.equal(p.button().keydown('Enter'), false);
  assert.equal(p.pg.Flow.F.open.has('t:b1'), false);
  p.button().click();
  assert.equal(p.pg.Flow.F.open.has('t:b1'), false);
  assert.equal(p.calls.length, 1);
  const [c] = p.calls;
  assert.equal(c.url, '/api/explain');
  assert.equal(c.opts.method, 'POST');
  assert.equal(c.opts.headers['Content-Type'], 'application/json');
  const sent = JSON.parse(c.opts.body);
  assert.equal(sent.session, 'f1', 'the session shown');
  assert.equal(sent.actions.length, 1);
  assert.equal(sent.actions[0].status, 'succeeded');
  assert.deepEqual(sent.turns, [{ response_event: null }]);
  assert.equal(sent.actions[0].turn, 0);

  // While waiting: a spinner in place of the button, disabled, and a note that says so.
  p.draw();
  assert.ok(p.button().classList.contains('busy'));
  assert.equal(p.button().getAttribute('disabled'), '');
  assert.equal(p.button().findAll('spin').length, 1);
  assert.equal(p.note().findAll('fn-busy')[0].textContent, ' Asking claude-haiku-5-5…');
  assert.equal(p.note().findAll('fn-chip')[0].textContent, '✦ asking');
  p.button().click();
  assert.equal(p.calls.length, 1, 'no second request while one is in flight');

  reply(c, 200, ANSWER);
  await tick();
  p.draw();
  const n = p.note();
  assert.equal(n.dataset.note, 't:b1');
  assert.ok(n.classList.contains('st-done'));
  assert.equal(n.findAll('fn-s')[0].textContent, 'Deletes the build folder.');
  assert.equal(n.findAll('fn-risk')[0].textContent, 'medium risk');
  assert.equal(n.findAll('fn-c').length, 0, 'concerns wait for "more"');
  // Closed, the whole text is clipped: summary and explanation together.
  const t = n.findAll('fn-t')[0];
  assert.ok(t.classList.contains('clip'));
  assert.equal(t.getAttribute('style'), 'max-height:89px');
  assert.equal(n.findAll('fn-s')[0].getAttribute('style'), 'max-height:85px');
  assert.equal(t.findAll('fn-x').length, 1);
  assert.equal(n.findAll('fn-meta')[0].textContent, '1.5k in / 200 out');
  assert.equal(p.button().textContent, '↻ Ask again');
  // Placed right of the diagram, with a line to it and the column's band and title.
  assert.match(n.getAttribute('style'), /^left:\d+px;top:\d+px;width:320px$/);
  const svg = p.canvas.children[0];
  assert.equal(svg.children.filter(e => e.getAttribute('class') === 'fn-link').length, 1);
  assert.equal(svg.children.filter(e => e.getAttribute('class') === 'fn-band').length, 1);
  assert.equal(p.canvas.findAll('fn-title')[0].textContent, 'Explanations');
  assert.equal(n.findAll('fn-chip')[0].textContent, '✦ explained');

  // More shows the whole explanation and the concerns; less trims it again.
  const more = n.findAll('fn-more')[0];
  assert.equal(more.textContent, 'more · 1 concern');
  more.click();
  p.draw();
  assert.equal(p.note().findAll('fn-c')[0].textContent, 'irreversible delete');
  assert.equal(p.note().findAll('fn-t')[0].classList.contains('clip'), false);
  assert.equal(p.note().findAll('fn-t')[0].getAttribute('style'), null);
  assert.equal(p.note().findAll('fn-s')[0].getAttribute('style'), null);
  assert.equal(p.note().findAll('fn-more')[0].textContent, 'less');
  p.note().findAll('fn-more')[0].click();
  p.draw();
  assert.equal(p.note().findAll('fn-c').length, 0);
});

test('an error shows in the note, and asking again replaces it', async () => {
  const p = page();
  await tick();
  p.draw();
  p.button().click();
  reply(p.calls.shift(), 502, { error: 'API error 401 (authentication_error): invalid x-api-key' });
  await tick();
  p.draw();
  assert.ok(p.note().classList.contains('st-error'));
  assert.equal(p.note().findAll('fn-chip')[0].textContent, '✦ failed');
  assert.equal(p.note().findAll('fn-err')[0].textContent, 'API error 401 (authentication_error): invalid x-api-key');

  // Ask again from the note: a network failure is shown the same way.
  p.note().findAll('fn-again')[0].click();
  p.draw();
  assert.ok(p.note().classList.contains('st-busy'));
  p.calls.shift().reject(new TypeError('Failed to fetch'));
  await tick();
  p.draw();
  assert.equal(p.note().findAll('fn-err')[0].textContent, 'Network error: Failed to fetch');

  // A failure that is no Error, and asking twice at once sends one request.
  p.pg.Flow.explain('t:b1');
  p.pg.Flow.explain('t:b1');
  assert.equal(p.calls.length, 1);
  p.calls.shift().reject('offline');
  await tick();
  p.draw();
  assert.equal(p.note().findAll('fn-err')[0].textContent, 'Network error: offline');

  // An answer that is no JSON at all still gives a message.
  p.button().click();
  p.calls.shift().resolve({ ok: false, status: 500, json: () => Promise.reject(new SyntaxError('bad')) });
  await tick();
  p.draw();
  assert.equal(p.note().findAll('fn-err')[0].textContent, 'The inspector answered HTTP 500.');
});

test('an HTTP 200 whose body breaks off or lacks the answer fails, never a blank note', async () => {
  const p = page();
  await tick();
  p.draw();
  const failsWith = async (res, text) => {
    p.pg.Flow.explain('t:b1');
    p.calls.shift().resolve(res);
    await tick();
    p.draw();
    assert.ok(p.note().classList.contains('st-error'), text);
    assert.equal(p.note().findAll('fn-risk').length, 0);
    assert.equal(p.note().findAll('fn-err')[0].textContent, text);
  };
  // The connection drops after the headers: reading the body fails.
  await failsWith({ ok: true, status: 200, json: () => Promise.reject(new TypeError('network error')) },
    'The answer broke off before it was read in full: network error');
  await failsWith({ ok: true, status: 200, json: () => Promise.reject('aborted') },
    'The answer broke off before it was read in full: aborted');
  // A body read in full that is no answer.
  const odd = 'The inspector answered HTTP 200, but not with an explanation.';
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({}) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve(null) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve([ANSWER]) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({ ...ANSWER, risk: undefined }) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({ ...ANSWER, risk: 'extreme' }) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({ ...ANSWER, summary: 1 }) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({ ...ANSWER, explanation: null }) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({ ...ANSWER, summary: '', explanation: '' }) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({ ...ANSWER, concerns: 'none' }) }, odd);
  await failsWith({ ok: true, status: 200, json: () => Promise.resolve({ ...ANSWER, concerns: [1] }) }, odd);

  // The server's own answer forms still pass: the 'unknown' risk, and no concerns.
  p.pg.Flow.explain('t:b1');
  reply(p.calls.shift(), 200, { ...ANSWER, risk: 'unknown', concerns: [] });
  await tick();
  p.draw();
  assert.ok(p.note().classList.contains('st-done'));
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'unknown risk');
  // And the risk left open for want of evidence.
  p.pg.Flow.explain('t:b1');
  reply(p.calls.shift(), 200, { ...ANSWER, risk: 'insufficient', outputs_cut: 1 });
  await tick();
  p.draw();
  assert.ok(p.note().classList.contains('st-done'));
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'insufficient evidence');
});

test('once laid out, a note offers "more" by what its text overflows, not by the estimate', async () => {
  const p = page();
  await tick();
  const notes = new Map();
  p.pg.Flow.F.notes.set('f1', notes);
  // The fake page has no layout: the note's fit keeps the estimate. Given sizes, it reads them,
  // as the browser's would be: the text's whole height, and what the clip shows.
  const show = (n, size) => {
    notes.set('t:b1', n); p.draw();
    const e = p.note(), t = e.findAll('fn-t')[0], s = e.findAll('fn-s')[0], more = e.findAll('fn-more')[0];
    Object.assign(t, size.t); Object.assign(s, size.s ?? { scrollHeight: 17, clientHeight: 17 });
    e.fit();
    return { more: !(more.hidden ?? more.getAttribute('hidden') !== null), faded: t.classList.contains('over') };
  };
  const short = { summary: 's', explanation: 'short', risk: 'low', concerns: [] };
  // No layout: the estimate stands.
  let r = show({ state: 'done', data: short }, { t: {} });
  assert.deepEqual(r, { more: false, faded: false });
  // Estimated short, but it overflowed (wrapping the estimate did not foresee): more, faded.
  r = show({ state: 'done', data: short }, { t: { scrollHeight: 140, clientHeight: 89 } });
  assert.deepEqual(r, { more: true, faded: true });
  // Estimated long, but it fit: nothing more.
  const long = { ...short, explanation: 'x'.repeat(48 * 8) };
  r = show({ state: 'done', data: long }, { t: { scrollHeight: 80, clientHeight: 80 } });
  assert.deepEqual(r, { more: false, faded: false });
  // A summary that overflows its own clip, though the text fits.
  r = show({ state: 'done', data: short }, { t: { scrollHeight: 89, clientHeight: 89 }, s: { scrollHeight: 170, clientHeight: 85 } });
  assert.deepEqual(r, { more: true, faded: true });
  // Open: "less" when the whole text is taller than the clip, never faded.
  r = show({ state: 'done', open: true, data: short }, { t: { scrollHeight: 140, clientHeight: 140 } });
  assert.deepEqual(r, { more: true, faded: false });
  r = show({ state: 'done', open: true, data: short }, { t: { scrollHeight: 89, clientHeight: 89 } });
  assert.deepEqual(r, { more: false, faded: false });
  // Concerns always offer more, however short the text.
  r = show({ state: 'done', data: { ...short, concerns: ['c'] } }, { t: { scrollHeight: 30, clientHeight: 30 } });
  assert.deepEqual(r, { more: true, faded: false });
  // Waiting and failed notes have nothing to fit.
  notes.set('t:b1', { state: 'busy', model: HAIKU }); p.draw();
  assert.equal(p.note().fit, null);
});

test('notes stay with their session while you look at another, and dismissing one removes it', async () => {
  const p = page();
  await tick();
  p.draw();
  p.button().click();
  reply(p.calls.shift(), 200, { ...ANSWER, explanation: 'short', concerns: [], risk: 'none' });
  await tick();
  p.draw();
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'no concerns');
  assert.equal(p.note().findAll('fn-more')[0].getAttribute('hidden'), '', 'nothing to expand');
  p.draw('f2');
  assert.equal(p.canvas.findAll('fn').length, 0);
  p.draw('f1');
  assert.equal(p.note().findAll('fn-s')[0].textContent, 'Deletes the build folder.');

  p.note().findAll('fn-close')[0].click();
  p.draw();
  assert.equal(p.note(), undefined);
  assert.equal(p.button().textContent, '✦ Explain');
  // An answer that arrives after its note was dismissed is dropped.
  p.button().click();
  const late = p.calls.shift();
  p.pg.Flow.dismiss('t:b1');
  reply(late, 200, ANSWER);
  await tick();
  p.draw();
  assert.equal(p.note(), undefined);
});

test('a note shows what the answer holds, and no more', async () => {
  const p = page();
  await tick();
  const notes = new Map();
  p.pg.Flow.F.notes.set('f1', notes);
  const show = n => { notes.set('t:b1', n); p.draw(); return p.note(); };
  // No model in the answer: the one asked. No explanation, usage or concerns.
  let n = show({ state: 'done', model: HAIKU, data: { summary: 'Lists.', risk: 'high' } });
  assert.equal(n.findAll('fn-m')[0].textContent, HAIKU);
  assert.equal(n.findAll('fn-risk')[0].textContent, 'high risk');
  assert.equal(n.findAll('fn-x').length, 0);
  assert.equal(n.findAll('fn-meta')[0].textContent, '0 in / 0 out');
  assert.equal(n.findAll('fn-meta')[0].getAttribute('title'), null);
  // Cut texts, missing outputs, and a long explanation without concerns.
  n = show({ state: 'done', data: { summary: 's', explanation: 'y'.repeat(300), risk: 'low', concerns: [], cut: true, outputs_missing: 2,
    model: OPUS, usage: { input_tokens: 10, output_tokens: 5 } } });
  assert.equal(n.findAll('fn-m')[0].textContent, OPUS);
  assert.equal(n.findAll('fn-more')[0].textContent, 'more…');
  assert.equal(n.findAll('fn-more')[0].getAttribute('hidden'), null);
  // What was left out shows in the footer itself, not only in its title.
  assert.equal(n.findAll('fn-meta')[0].textContent, '10 in / 5 out · some text shortened · some output not logged');
  assert.equal(n.findAll('fn-meta')[0].getAttribute('title'), 'Some long texts were shortened to fit the question. The output of 2 commands was not logged.');
  assert.equal(n.findAll('fn-risk')[0].getAttribute('title'), 'How likely the commands were harmful, in the model\'s judgement, from incomplete evidence (see below)');
  // Outputs past the lookup limit are not called not logged.
  n = show({ state: 'done', data: { summary: 's', risk: 'low', outputs_unread: 1, usage: { input_tokens: 10, output_tokens: 5 } } });
  assert.equal(n.findAll('fn-meta')[0].textContent, '10 in / 5 out · some output not looked up');
  assert.equal(n.findAll('fn-meta')[0].getAttribute('title'), 'The output of 1 command was not found before the inspector\'s lookup limit: it may have been logged.');
  n = show({ state: 'done', data: { summary: 's', risk: 'low', outputs_missing: 1, outputs_unread: 3, usage: {} } });
  assert.equal(n.findAll('fn-meta')[0].textContent, '0 in / 0 out · some output not logged · some output not looked up');
  // Outputs the agent's telemetry cut: a green "no concerns" says it judged incomplete evidence.
  n = show({ state: 'done', data: { summary: 's', risk: 'none', outputs_cut: 2, usage: {} } });
  assert.equal(n.findAll('fn-meta')[0].textContent, '0 in / 0 out · some output cut by telemetry');
  assert.equal(n.findAll('fn-meta')[0].getAttribute('title'), 'The agent\'s telemetry cut the output of 2 commands: only its start was logged.');
  assert.equal(n.findAll('fn-risk')[0].textContent, 'no concerns');
  assert.match(n.findAll('fn-risk')[0].getAttribute('title'), /from incomplete evidence/);
  // The model can say that what was left out could change its judgement.
  n = show({ state: 'done', data: { summary: 's', risk: 'insufficient', concerns: ['the output was cut'], outputs_cut: 1, usage: {} } });
  const r = n.findAll('fn-risk')[0];
  assert.equal(r.textContent, 'insufficient evidence');
  assert.ok(r.classList.contains('r-insufficient'));
  assert.equal(r.getAttribute('title'), 'The model found nothing concerning in what it was given, but what was left out could change that');
  // Complete evidence: the label says nothing of it.
  n = show({ state: 'done', data: { summary: 's', risk: 'none', usage: {} } });
  assert.equal(n.findAll('fn-risk')[0].getAttribute('title'), 'How likely the commands were harmful, in the model\'s judgement');
  // Asking before the page knew the model.
  p.pg.S.explain = null;
  notes.clear();
  p.pg.Flow.explain('t:b1');
  assert.equal(notes.get('t:b1').model, '');
  assert.equal(p.pg.Flow.needsMore(null), false);
});

test('Explain asks nothing for a block that is not of commands, or without a flow', async () => {
  const p = page();
  await tick();
  p.draw();
  await p.pg.Flow.explain('m:r1');
  await p.pg.Flow.explain('nope');
  const model = p.pg.Flow.F.model;
  p.pg.Flow.F.model = null;
  await p.pg.Flow.explain('t:b1');
  p.pg.Flow.F.model = model;
  assert.equal(p.calls.length, 0);
  p.pg.Flow.toggleNote('t:b1');   // no note: nothing to open
  assert.equal(p.note(), undefined);
});

test('a merged block\'s button asks about all its commands, and the diagram moves left only as far as the column needs', async () => {
  const s = (n, x) => ({ ts: T(n), session: 'f1', ...x });
  const p = page({ events: [
    log('user_prompt', { prompt: 'go' }, s(0)),
    log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, s(2)),
    log('tool_result', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', success: 'true', tool_input: '{"command":"ls"}' }, s(3)),
    log('tool_result', { request_id: 'r1', tool_use_id: 'b2', tool_name: 'Bash', success: 'true', tool_input: '{"command":"pwd"}' }, s(4)),
  ] });
  await tick();
  // The stage is as wide as the diagram and the column together, then narrower.
  const stage = p.dom.document.getElementById('fStage');
  p.canvas.parentNode = stage;
  p.draw();
  const b = p.canvas.findAll('fb').find(x => x.findAll('fb-ask').length);
  assert.match(b.findAll('fb-ask')[0].getAttribute('title'), /what these commands do/);
  b.findAll('fb-ask')[0].click();
  assert.deepEqual(sentCalls(p.pg, p.calls[0].opts.body), ['b1', 'b2']);
  const margin = () => Number(/margin-left:(\d+)px/.exec(p.canvas.getAttribute('style'))?.[1]);
  const redraw = () => { p.pg.Flow.F.sig = ''; p.draw(); };
  stage.clientWidth = 3000;
  redraw();
  const wide = margin();
  stage.clientWidth = 900;
  redraw();
  const narrow = margin();
  assert.ok(narrow < wide, `${narrow} < ${wide}`);
  stage.clientWidth = 10;
  redraw();
  assert.equal(margin(), 0, 'never past the view\'s left edge');
});

test('a page whose info request fails asks again next time', async () => {
  const p = page({ explain: undefined });
  // The info request was never answered: no second one while it is pending.
  p.draw();
  assert.equal(p.calls.length, 0);
  p.pg.Flow.F.info = null;
  p.draw();
  const info = p.calls.shift();
  assert.equal(info.url, '/api/info');
  info.reject(new Error('down'));
  await tick();
  p.draw();
  assert.equal(p.calls.shift().url, '/api/info');
});

// A page with one block of `n` terminal commands of one response.
const manyCommands = n => {
  const s = (t, x) => ({ ts: T(t), session: 'f1', ...x });
  const evs = [log('user_prompt', { prompt: 'go' }, s(0)),
    log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, s(1))];
  for (let i = 0; i < n; i++) evs.push(log('tool_result', { request_id: 'r1', tool_use_id: 'c' + i, tool_name: 'Bash', success: 'true', tool_input: JSON.stringify({ command: 'echo ' + i }) }, s(2 + i * 0.5)));
  return page({ events: evs });
};
const askButtonOf = p => p.canvas.findAll('fb').map(b => b.findAll('fb-ask')[0]).find(Boolean);

test('a block of many short commands is asked about whole, in one request: the server splits by size', async () => {
  // More than the old limit of 60 commands: their count is no limit, their size is the server's.
  const p = manyCommands(61);
  await tick();
  p.draw();
  assert.match(askButtonOf(p).getAttribute('title'), /what these commands do/);
  askButtonOf(p).click();
  assert.equal(p.calls.length, 1);
  assert.deepEqual(sentCalls(p.pg, p.calls[0].opts.body), Array.from({ length: 61 }, (_, i) => 'c' + i));
});

test('a block asked about in parts shows their joined answer, the worst risk, and says how many parts', async () => {
  const p = manyCommands(3);
  await tick();
  p.draw();
  askButtonOf(p).click();
  const parts = [{ first: 1, last: 2, risk: 'none' }, { first: 3, last: 3, risk: 'high' }];
  reply(p.calls.shift(), 200, { summary: 'Commands 1–2: Echoes. Command 3: Echoes.', explanation: 'Commands 1–2 (no concerns):\necho\n\nCommand 3 (high risk):\necho',
    risk: 'high', concerns: ['Command 3: sends data away'], model: HAIKU, usage: { input_tokens: 3000, output_tokens: 300 }, parts });
  await tick();
  p.draw();
  const n = p.note();
  assert.ok(n.classList.contains('st-done'));
  assert.equal(n.findAll('fn-risk')[0].textContent, 'high risk');
  assert.equal(n.findAll('fn-x')[0].textContent, 'Commands 1–2 (no concerns):\necho\n\nCommand 3 (high risk):\necho');
  assert.equal(n.findAll('fn-meta')[0].textContent, '3.0k in / 300 out · asked in 2 parts');
  assert.match(n.findAll('fn-meta')[0].getAttribute('title'), /^These commands were too long for one question, so they were asked about in 2 parts .* The risk shown is the highest of the parts'\.$/);
  // Asking in parts is no gap in the evidence.
  assert.equal(n.findAll('fn-risk')[0].getAttribute('title'), 'How likely the commands were harmful, in the model\'s judgement');
  // One part says nothing of parts.
  p.pg.Flow.F.notes.get('f1').get(n.dataset.note).data.parts = [parts[0]];
  p.draw();
  assert.equal(p.note().findAll('fn-meta')[0].textContent, '3.0k in / 300 out');
});

test('a block of more commands than one request holds says so, and asks nothing, also when asked again', async () => {
  const p = manyCommands(1001);
  await tick();
  p.draw();
  const bt = askButtonOf(p);
  assert.equal(bt.getAttribute('title'), '1,001 commands: too many to explain at once (at most 1,000)');
  bt.click();
  assert.equal(p.calls.length, 0, 'no verdict on the first 1,000');
  p.draw();
  const note = p.note();
  assert.ok(note.classList.contains('st-error'));
  assert.equal(note.findAll('fn-chip')[0].textContent, '✦ failed');
  assert.equal(note.findAll('fn-risk').length, 0, 'no risk label');
  assert.equal(note.findAll('fn-err')[0].textContent,
    'This block holds 1,001 commands, and one explanation covers at most 1,000. Nothing was asked, so none of them was judged.');
  note.findAll('fn-again')[0].click();
  askButtonOf(p).click();
  assert.equal(p.calls.length, 0);
  p.draw();
  assert.ok(p.note().classList.contains('st-error'));
});

// ------------------------------------------------------------------ a block that changes after it was asked about

test('a note tells which of its block\'s commands it covers, once the block changed', () => {
  const { Flow } = load({ now: NOW });
  const done = acts => ({ state: 'done', acts, data: { summary: 's' } });
  assert.equal(Flow.coverage(done(['c:a']), ['c:a']), null, 'the same commands');
  assert.deepEqual(plain(Flow.coverage(done(['c:a']), ['c:a', 'c:b'])), { kept: 1, of: 2 }, 'the block grew');
  assert.deepEqual(plain(Flow.coverage(done(['c:a', 'c:b']), ['c:a'])), { kept: 1, of: 1 }, 'a command judged left the block');
  assert.deepEqual(plain(Flow.coverage(done(['c:a']), ['c:b'])), { kept: 0, of: 1 }, 'none of them is left');
  assert.equal(Flow.coverage({ state: 'busy', acts: ['c:a'] }, ['c:a', 'c:b']), null, 'an answer still coming is not yet judged');
  assert.equal(Flow.coverage(done(undefined), ['c:a']), null, 'a note of no known commands');
  assert.equal(Flow.coverage(done(['c:a']), undefined), null, 'a block of no known commands');
  assert.equal(Flow.coverage(undefined, ['c:a']), null, 'no note');
  // The line that says so makes the note taller.
  const d = { summary: 's' };
  assert.equal(Flow.noteHeight({ state: 'done', acts: ['c:a'], data: d }, ['c:a', 'c:b']) - Flow.noteHeight({ state: 'done', acts: ['c:a'], data: d }, ['c:a']), 2 * 17 + 4);
});

// The default page's block grows by command b2, whose request was not logged: still block t:b1.
const grow = p => {
  p.pg.addEvents([
    log('tool_decision', { tool_use_id: 'b2', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"rm -rf dist"}' }, { ts: T(5), session: 'f1' }),
    log('tool_result', { tool_use_id: 'b2', tool_name: 'Bash', success: 'true' }, { ts: T(6), session: 'f1' }),
  ]);
  for (const s of p.pg.S.sessions.values()) p.pg.buildSession(s);
  p.draw();
  assert.equal(p.block().findAll('fb-n')[0]?.textContent, '×2', 'the block holds both commands');
};

test('a note whose block gained a command says it covers only part of it, until asked again', async () => {
  const p = page();
  await tick();
  p.draw();
  p.button().click();
  reply(p.calls.shift(), 200, { ...ANSWER, explanation: 'short', concerns: [], risk: 'none' });
  await tick();
  p.draw();
  assert.ok(!p.note().classList.contains('changed'));
  assert.equal(p.note().findAll('fn-chg').length, 0);
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'no concerns');

  grow(p);
  const n = p.note();
  assert.equal(n.dataset.note, 't:b1');
  assert.ok(n.classList.contains('changed'));
  assert.equal(n.findAll('fn-chg')[0].textContent, 'The block changed after you asked: this covers 1 of its 2 commands. Ask again to cover them all.');
  const risk = n.findAll('fn-risk')[0];
  assert.equal(risk.textContent, 'no concerns · 1 of 2', 'the verdict names what it covers');
  assert.ok(risk.classList.contains('was'));
  assert.match(risk.getAttribute('title'), /^The model's judgement of 1 command of this block's 2, before it changed/);
  assert.ok(p.button().classList.contains('changed'));
  assert.match(p.button().getAttribute('title'), /^Its explanation covers 1 of these 2 commands\. Ask claude-haiku-5-5 what these commands do/);

  // Asking again covers both: the mark goes.
  p.button().click();
  assert.deepEqual(sentCalls(p.pg, p.calls[0].opts.body), ['b1', 'b2']);
  p.draw();
  assert.ok(!p.note().classList.contains('changed'), 'no mark while asking');
  reply(p.calls.shift(), 200, { ...ANSWER, concerns: [], risk: 'high' });
  await tick();
  p.draw();
  assert.ok(!p.note().classList.contains('changed'));
  assert.equal(p.note().findAll('fn-chg').length, 0);
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'high risk');
  assert.ok(!p.button().classList.contains('changed'));
});

test('a block that grows while its answer is coming gets the answer marked as covering part of it', async () => {
  const p = page();
  await tick();
  p.draw();
  p.button().click();
  grow(p);
  assert.equal(p.note().findAll('fn-chg').length, 0, 'asking still');
  reply(p.calls.shift(), 200, ANSWER);
  await tick();
  p.draw();
  assert.ok(p.note().classList.contains('changed'));
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'medium risk · 1 of 2');
});

test('a note that asked nothing for too many commands also says when its block changed', async () => {
  const p = manyCommands(1001);
  await tick();
  p.draw();
  askButtonOf(p).click();
  p.draw();
  assert.equal(p.note().findAll('fn-chg').length, 0);
  p.pg.addEvents([log('tool_result', { request_id: 'r1', tool_use_id: 'c1001', tool_name: 'Bash', success: 'true', tool_input: '{"command":"echo 1001"}' }, { ts: T(600), session: 'f1' })]);
  for (const s of p.pg.S.sessions.values()) p.pg.buildSession(s);
  p.draw();
  assert.ok(p.note().classList.contains('changed'));
  assert.equal(p.note().findAll('fn-chg')[0].textContent, 'The block changed after you asked: this covers 1,001 of its 1,002 commands. Ask again to cover them all.');
  assert.equal(p.note().findAll('fn-risk').length, 0, 'still no risk label');
});

test('a note whose commands all left its block says it covers none of it', async () => {
  const p = page();
  await tick();
  const notes = new Map([['t:b1', { state: 'done', model: HAIKU, acts: ['t:gone'], data: { summary: 's', risk: 'low' } }]]);
  p.pg.Flow.F.notes.set('f1', notes);
  p.draw();
  assert.equal(p.note().findAll('fn-chg')[0].textContent, 'The block changed after you asked: this covers 0 of its 1 command. Ask again to cover it.');
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'low risk · 0 of 1');
  assert.match(p.note().findAll('fn-risk')[0].getAttribute('title'), /judgement of 0 commands of this block's 1/);
});

// ------------------------------------------------------------------ evidence that changes after it was asked about

test('a note whose commands are the same but whose evidence changed is stale', () => {
  const { Flow } = load({ now: NOW });
  const done = ev => ({ state: 'done', acts: ['c:a'], ev, data: { summary: 's' } });
  assert.equal(Flow.coverage(done('e1'), ['c:a'], 'e1'), null, 'the same evidence');
  assert.deepEqual(plain(Flow.coverage(done('e1'), ['c:a'], 'e2')), { kept: 1, of: 1, stale: true }, 'an output came in');
  assert.deepEqual(plain(Flow.coverage(done('e1'), ['c:a', 'c:b'], 'e2')), { kept: 1, of: 2 }, 'a changed block says what it covers');
  assert.equal(Flow.coverage(done(undefined), ['c:a'], 'e2'), null, 'a note of no known evidence');
  assert.equal(Flow.coverage(done('e1'), ['c:a'], null), null, 'a block that can no longer be asked about');
  assert.equal(Flow.coverage({ state: 'busy', acts: ['c:a'], ev: 'e1' }, ['c:a'], 'e2'), null, 'an answer still coming');
  assert.equal(Flow.coverage({ state: 'error', acts: ['c:a'], ev: 'e1', error: 'x' }, ['c:a'], 'e2'), null, 'no verdict to go stale');
  assert.ok(Flow.noteHeight(done('e1'), ['c:a'], 'e2') > Flow.noteHeight(done('e1'), ['c:a'], 'e1'), 'the line that says so makes the note taller');
});

// The default page, with command b1 still running: no result logged yet. Made per test, after the
// harness's event ids were reset.
const running = () => [
  log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f1' }),
  log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, { ts: T(2), session: 'f1' }),
  log('tool_decision', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"make deploy"}' }, { ts: T(3), session: 'f1' }),
];
// Command b1 ends: its result, exit code and duration are logged.
const finish = (p, attrs) => {
  p.pg.addEvents([log('tool_result', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', duration_ms: 2000, ...attrs }, { ts: T(5), session: 'f1' })]);
  for (const s of p.pg.S.sessions.values()) p.pg.buildSession(s);
  p.draw();
};
const STALE = 'What was logged of this command changed after you asked (an output, exit code or failure came in): this judged what was logged before. Ask again to judge it as logged now.';

for (const [what, attrs] of [['an output and exit code', { success: 'true', exit_code: '0' }], ['a failure', { success: 'false', exit_code: '2', error: 'boom' }]]) {
  test(`a note asked about a running command goes stale when ${what} comes in, until asked again`, async () => {
    const p = page({ events: running() });
    await tick();
    p.draw();
    p.button().click();
    assert.equal(JSON.parse(p.calls[0].opts.body).actions[0].status, 'running');
    reply(p.calls.shift(), 200, { ...ANSWER, explanation: 'short', concerns: [], risk: 'low' });
    await tick();
    p.draw();
    assert.ok(!p.note().classList.contains('changed'));
    assert.equal(p.note().findAll('fn-risk')[0].textContent, 'low risk');

    // The same command, with the same id: only what was logged of it changed.
    finish(p, attrs);
    const n = p.note();
    assert.ok(n.classList.contains('changed'));
    assert.equal(n.findAll('fn-chg')[0].textContent, STALE);
    const risk = n.findAll('fn-risk')[0];
    assert.equal(risk.textContent, 'low risk · outdated');
    assert.ok(risk.classList.contains('was'));
    assert.match(risk.getAttribute('title'), /^The model's judgement of this block before what was logged of it changed/);
    assert.ok(p.button().classList.contains('changed'));
    assert.match(p.button().getAttribute('title'), /^Its explanation judged what was logged before it changed\. Ask claude-haiku-5-5/);

    // Asking again sends the new evidence, and the mark goes.
    p.button().click();
    const sent = JSON.parse(p.calls[0].opts.body).actions[0];
    assert.notEqual(sent.status, 'running');
    assert.equal(sent.events.length, 2, 'the result goes along');
    reply(p.calls.shift(), 200, { ...ANSWER, concerns: [], risk: 'high' });
    await tick();
    p.draw();
    assert.ok(!p.note().classList.contains('changed'));
    assert.equal(p.note().findAll('fn-chg').length, 0);
    assert.equal(p.note().findAll('fn-risk')[0].textContent, 'high risk');
    assert.ok(!p.button().classList.contains('changed'));
  });
}

test('a command that ends while its answer is coming gets the answer marked stale', async () => {
  const p = page({ events: running() });
  await tick();
  p.draw();
  p.button().click();
  finish(p, { success: 'true', exit_code: '0' });
  assert.equal(p.note().findAll('fn-chg').length, 0, 'asking still');
  reply(p.calls.shift(), 200, ANSWER);
  await tick();
  p.draw();
  assert.equal(p.note().findAll('fn-chg')[0].textContent, STALE);
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'medium risk · outdated');
});

test('a note stays current while nothing it was asked about changes', async () => {
  const p = page();
  await tick();
  p.draw();
  p.button().click();
  reply(p.calls.shift(), 200, ANSWER);
  await tick();
  p.draw();
  // A later prompt and call of the session, after the block: not evidence of its command.
  p.pg.addEvents([
    log('user_prompt', { prompt: 'next' }, { ts: T(20), session: 'f1' }),
    log('api_request', { request_id: 'r2', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, { ts: T(22), session: 'f1' }),
  ]);
  for (const s of p.pg.S.sessions.values()) p.pg.buildSession(s);
  p.draw();
  assert.ok(!p.note().classList.contains('changed'));
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'medium risk');
});

test('a failed request does not go stale when its command ends', async () => {
  const p = page({ events: running() });
  await tick();
  p.draw();
  p.button().click();
  reply(p.calls.shift(), 500, { error: 'overloaded' });
  await tick();
  finish(p, { success: 'true', exit_code: '0' });
  assert.ok(p.note().classList.contains('st-error'));
  assert.equal(p.note().findAll('fn-chg').length, 0);
});

test('the evidence of a block is what the page would ask about it, and none for a block it cannot ask about', async () => {
  const p = page();
  await tick();
  p.draw();
  const { Flow } = p.pg, m = Flow.F.model;
  const ask = Flow.askFor(m, 't:b1');
  assert.equal(Flow.evidence(m, 't:b1'), JSON.stringify({ ask, outputs: Flow.outputSources(m, ask) }));
  assert.deepEqual(plain(Flow.outputSources(m, ask)), [[null, null]], 'no output logged anywhere yet');
  assert.equal(Flow.evidence(m, 'm:r1'), null, 'a thinking block');
  assert.equal(Flow.evidence(m, 't:none'), null, 'no such block');
  assert.equal(Flow.evidence(null, 't:b1'), null, 'no session shown');
});

test('a stale note of several commands says so of them all', async () => {
  const p = page();
  await tick();
  // Command b2, still running, whose request was not logged.
  p.pg.addEvents([log('tool_decision', { tool_use_id: 'b2', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"make"}' }, { ts: T(5), session: 'f1' })]);
  for (const s of p.pg.S.sessions.values()) p.pg.buildSession(s);
  p.draw();
  p.button().click();
  reply(p.calls.shift(), 200, ANSWER);
  await tick();
  p.pg.addEvents([log('tool_result', { tool_use_id: 'b2', tool_name: 'Bash', success: 'true', exit_code: '0' }, { ts: T(6), session: 'f1' })]);
  for (const s of p.pg.S.sessions.values()) p.pg.buildSession(s);
  p.draw();
  assert.equal(p.note().findAll('fn-chg')[0].textContent,
    'What was logged of these commands changed after you asked (an output, exit code or failure came in): this judged what was logged before. Ask again to judge them as logged now.');
  assert.equal(p.note().findAll('fn-risk')[0].textContent, 'medium risk · outdated');
});

// ------------------------------------------------------------------ outputs logged after the command
// The server reads a Claude Code command's output from its tool span (tool.output) or from the
// first request body that sent its result back (src/explain.rs): either can come after the note.

// A request body whose summary lists content keys (`keys`, see summarize in src/model.rs).
const body = (s, keys, o = {}) => ({ ...log('api_request_body', { request_body_id: 'rb' + s }, { ts: T(s), session: 'f1', ...o }), has_payload: true,
  ...(keys ? { summary: { keys } } : {}) });
// A Claude Code tool span with a tool.output span event.
const outSpan = (s, id, truncated) => ({ ...span('claude_code.tool', { tool_use_id: id, tool_name: 'Bash' }, { ts: T(s), session: 'f1' }),
  span: { trace_id: 't', span_id: 'sp' + id + s, parent_span_id: '', events: [{ name: 'tool.output',
    attrs: { output: 'done', ...(truncated ? { output_truncated: 'true', output_original_length: '90000' } : {}) } }] } });

test('the key of a tool result is the one the server lists in a request body summary', () => {
  const { Flow } = load({ now: NOW });
  // FNV-1a test vectors, and keys tool_result_key gives (see fnv64_known_values in src/model.rs).
  assert.equal(Flow.fnv64(''), 'cbf29ce484222325');
  assert.equal(Flow.fnv64('a'), 'af63dc4c8601ec8c');
  assert.equal(Flow.fnv64('r:toolu_1'), '97f6b6efe94fdc36');
  assert.equal(Flow.fnv64('r:toolu_é€😀'), '04169ecccd35f828', 'UTF-8 bytes, up to four a character');
});

test('a command\'s output sources are its first span with an output and, unless that is whole, the first body that holds its result', () => {
  const app = load({ now: NOW });
  const { Flow } = app;
  const key = Flow.fnv64('r:b1'), other = Flow.fnv64('r:zz');
  const base = [
    log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f1' }),
    log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, { ts: T(2), session: 'f1' }),
    ...tool(3, 4, 'b1', 'Bash', { full_command: 'make' }, { rq: 'r1' }, { session: 'f1' }),
  ];
  const sources = extra => {
    const m = Flow.build(session(app, [...base, ...extra]));
    const ask = Flow.askFor(m, 't:b1');
    // The id of the body sent at `s` seconds, and of the span.
    const rb = s => m.events.find(e => e.attrs?.request_body_id === 'rb' + s).id;
    const sp = s => m.events.find(e => e.kind === 'span' && e.ts_ms === T(s)).id;
    return { m, got: plain(Flow.outputSources(m, ask)), rb, sp };
  };
  // Nothing yet; bodies before the command, of no key of it, unparsed or without a file are none.
  let r = sources([body(1, [key]), body(5, [other]), { ...body(6, [key]), summary: { keys: [key], unparsed: true } },
    { ...body(7, [key]), has_payload: false }]);
  assert.deepEqual(r.got, [[null, null]]);
  // The first body that holds the result; a later one that sends it again changes nothing.
  r = sources([body(9, [key]), body(6, [other, key]), body(12, [key])]);
  assert.deepEqual(r.got, [[null, r.rb(6)]], 'the earliest by time');
  // A body without keys (stored by an older inspector) may hold it: only reading it tells.
  r = sources([body(6), body(9, [key])]);
  assert.deepEqual(r.got, [[null, r.rb(6)]]);
  // A whole output on the span needs no body; a cut one is looked for whole in the bodies.
  r = sources([outSpan(5, 'b1'), body(6, [key])]);
  assert.deepEqual(r.got, [[r.sp(5), null]]);
  r = sources([outSpan(5, 'b1', true), body(6, [key])]);
  assert.deepEqual(r.got, [[r.sp(5), r.rb(6)]]);
  // The first span by time; a span that names the call by gen_ai.tool.call.id counts too.
  r = sources([outSpan(6, 'b1', true), outSpan(5, 'b1'), body(7, [key])]);
  assert.deepEqual(r.got, [[r.sp(5), null]]);
  const genAi = { ...outSpan(5, 'b1'), attrs: { 'gen_ai.tool.call.id': 'b1', tool_name: 'Bash' } };
  r = sources([genAi]);
  assert.deepEqual(r.got, [[r.sp(5), null]]);
  // Of two bodies of one millisecond, the one stored first.
  const early = body(6, [key]), late = { ...body(6, [key]), attrs: { request_body_id: 'rb6-again' } };
  r = sources([late, early]);
  assert.deepEqual(r.got, [[null, early.id]]);
  // A span of another call (a command of its own), of another session, or with no output is
  // none of b1's.
  const bare = span('claude_code.tool', { tool_use_id: 'b1', tool_name: 'Bash' }, { ts: T(5), session: 'f1' });
  r = sources([outSpan(5, 'zz'), bare, { ...outSpan(5, 'b1'), session_id: 'f2' }]);
  assert.deepEqual(r.got[0], [null, null]);
  // A command whose own events carry its output (Codex's) has none to look for.
  const m = Flow.build(session(app, [...base.slice(0, 3), log('tool_result', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', output: 'ok' }, { ts: T(4), session: 'f1' }), body(6, [key])]));
  assert.deepEqual(plain(Flow.outputSources(m, Flow.askFor(m, 't:b1'))), [null]);
});

// What is logged before the note is asked for (`before`) and after (`after`), and whether the
// note then goes stale. 'KEY' stands for the key of command b1's result.
for (const { what, before = () => [], after, stale } of [
  { what: 'the request body that sends its result back', after: () => [body(6, ['KEY'])], stale: true },
  { what: 'a tool span with its output', after: () => [outSpan(6, 'b1')], stale: true },
  { what: 'a body after a whole output on the span', before: () => [outSpan(5, 'b1')], after: () => [body(7, ['KEY'])], stale: false },
  { what: 'a body after a cut output on the span', before: () => [outSpan(5, 'b1', true)], after: () => [body(7, ['KEY'])], stale: true },
  { what: 'a later body that sends the result again', before: () => [body(6, ['KEY'])], after: () => [body(9, ['KEY'])], stale: false },
  { what: 'a body that holds no result of it', after: () => [body(6, ['nope'])], stale: false },
]) {
  test(`a note ${stale ? 'goes stale' : 'stays current'} when ${what} is logged after it was asked for`, async () => {
    const p = page();
    const key = p.pg.Flow.fnv64('r:b1');
    const keyed = evs => evs.map(e => e.summary ? { ...e, summary: { keys: e.summary.keys.map(k => k === 'KEY' ? key : k) } } : e);
    const add = evs => { p.pg.addEvents(keyed(evs)); for (const s of p.pg.S.sessions.values()) p.pg.buildSession(s); p.draw(); };
    await tick();
    add(before());
    p.button().click();
    reply(p.calls.shift(), 200, ANSWER);
    await tick();
    p.draw();
    assert.equal(p.note().findAll('fn-risk')[0].textContent, 'medium risk');
    add(after());
    assert.equal(p.note().classList.contains('changed'), stale);
    assert.equal(p.note().findAll('fn-risk')[0].textContent, stale ? 'medium risk · outdated' : 'medium risk');
    if (stale) assert.equal(p.note().findAll('fn-chg')[0].textContent, STALE);
  });
}
