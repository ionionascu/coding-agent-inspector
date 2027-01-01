// The page of session-compare (assets/compare/): a session as a column of cells, columns side by side, and
// the sizes for a screen. Its reading of a session is the inspector's own, put into logic.js as the server
// does (logic_js in src/compare/main.rs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { log, span, reset } from './harness.mjs';
import { addEstimates, align, asked, buildColumn, cyberUnknown, needsEstimate, notesOf, samePrompt, shown, OUTCOMES, TOOL_OUTCOMES } from '../../assets/compare/cells.js';
import { DENSITY, plan, share, sizes } from '../../assets/compare/sizes.js';

const asset = f => fs.readFileSync(new URL(`../../assets/${f}`, import.meta.url), 'utf8');
const inspector = [asset('codex.js'), asset('proxy.js'), asset('graph.js'), asset('flow.js'), /<script>([\s\S]*?)<\/script>/.exec(asset('index.html'))[1]].join('\n');
const code = asset('compare/logic.js').replace('/* INSPECTOR LOGIC */', () => inspector);
const { createInspector } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

const T0 = 1_800_000_000_000, T = s => T0 + s * 1000;
// Events as /api/sessions/<id> sends them: with where each is stored.
const stored = events => events.map((e, i) => ({ ...e, at: `f@${i}` }));
const column = (events, id = 's1') => buildColumn(createInspector(), id, stored(events));
const calls = c => c.cells.filter(x => x.kind === 'call');
// The same events, logged by Claude Code.
const claude = events => events.map(e => ({ ...e, resource: { 'service.name': 'claude-code' } }));

// One request with its response: `n` names it. `cell`: what the server read in the bodies.
function call(n, t, { model = 'claude-opus-5-6', src = 'repl_main_thread', input = [], results = [], text = '', thinking = '', stop = 'end_turn', tools = [], ...a } = {}) {
  const who = a.agent_id ? { agent_id: a.agent_id, ...(a.parent_agent_id ? { parent_agent_id: a.parent_agent_id } : {}) } : {};
  return [
    { ...log('api_request_body', { request_body_id: 'b' + n, model, query_source: src, ...who }, { ts: T(t), seq: t * 10 }), cell: { input, results } },
    log('api_request', { request_id: 'r' + n, request_body_id: 'b' + n, model, query_source: src, input_tokens: 10, cache_read_tokens: 90, output_tokens: 5, cost_usd: 0.01, duration_ms: 800, ...who }, { ts: T(t) + 800, seq: t * 10 + 1 }),
    { ...log('api_response_body', { request_id: 'r' + n, request_body_id: 'b' + n, model, query_source: src, ...who }, { ts: T(t) + 801, seq: t * 10 + 2, summary: { model, stop_reason: stop, tool_uses: tools } }), cell: { text, thinking } },
  ];
}
const prompt = (t, text, a = {}) => log('user_prompt', { prompt: text, ...a }, { ts: T(t) - 500, seq: t * 10 - 5 });
function tool(id, n, t, { name = 'Bash', input = { command: 'ls' }, decision = 'accept', ok = 'true', ...a } = {}) {
  const both = { tool_use_id: id, tool_name: name, request_id: 'r' + n, ...a };
  return [log('tool_decision', { ...both, decision, source: 'config' }, { ts: T(t) + 900, seq: t * 10 + 3 }),
    ...(decision === 'accept' && ok != null ? [log('tool_result', { ...both, success: ok, duration_ms: 20, tool_input: JSON.stringify(input) }, { ts: T(t) + 950, seq: t * 10 + 4 })] : [])];
}

test('a column has a cell per request, with its prompt, answer, tool calls and their results', () => {
  reset();
  const c = column([
    prompt(1, 'Fix the bug\n\n<system-reminder>be kind</system-reminder>'),
    ...call(1, 1, { input: ['Fix the bug'], text: 'I will look.', tools: [{ id: 't1', name: 'Bash' }], stop: 'tool_use' }), ...tool('t1', 1, 1),
    ...call(2, 3, { results: [{ id: 't1', text: 'a.txt', error: false }], thinking: 'done', text: 'Fixed.' }),
  ]);
  const [a, b, end] = c.cells;
  assert.deepEqual(a.prompts, ['Fix the bug']);
  assert.equal(a.input, '', 'the prompt is not said twice');
  assert.deepEqual([a.tag, a.model, a.text, a.outcome, a.tin, a.tout, a.cost, a.dur], [1, 'claude-opus-5-6', 'I will look.', 'completed', 100, 5, 0.01, 800]);
  assert.deepEqual(a.tools.map(t => [t.name, t.what, t.outcome, t.result]), [['Bash', 'ls', 'ok', 'a.txt']]);
  assert.deepEqual([b.prompts, b.fed, b.text, b.thinking], [[], 1, 'Fixed.', 'done']);
  assert.deepEqual([end.kind, end.text], ['end', 'Last event captured']);
  assert.equal(c.cells.length, 3);
  assert.deepEqual(a.at.length, 4, 'the prompt and the events of the call');
  assert.deepEqual(c.models, ['claude-opus-5-6']);
  assert.deepEqual([c.totals.calls, c.totals.tools, c.totals.prompts, c.totals.input, c.totals.cached, c.totals.output], [2, 1, 1, 200, 180, 10]);
});

test('cells are in time order, whatever the order the events came in', () => {
  reset();
  const events = [prompt(1, 'go'), ...call(1, 1, { text: 'one' }), ...call(2, 5, { text: 'two' }), ...call(3, 9, { text: 'three' })];
  assert.deepEqual(calls(column(events.reverse())).map(c => c.text), ['one', 'two', 'three']);
});

test('a refusal, an API error and a cut-off call say so, with why', () => {
  reset();
  const refused = call(1, 1, { stop: 'refusal' });
  refused[2].summary = { model: 'm', stop_reason: 'refusal', stop_details: { category: 'cyber', explanation: 'Not this.' } };
  const failed = [{ ...log('api_request_body', { request_body_id: 'b2', model: 'm', query_source: 'repl_main_thread' }, { ts: T(3), seq: 30 }), cell: { input: [], results: [] } },
    log('api_error', { request_body_id: 'b2', model: 'm', error: 'Overloaded', status_code: 529, query_source: 'repl_main_thread' }, { ts: T(4), seq: 40 })];
  const cut = call(3, 6, { text: 'half' });
  cut[1].attrs.request_status = 'failed';
  const c = column([prompt(1, 'go'), ...refused, ...failed, ...cut]);
  assert.deepEqual(calls(c).map(x => x.outcome), ['refused', 'error', 'cut_off']);
  assert.match(calls(c)[0].why, /cyber.*Not this\./);
  assert.match(calls(c)[1].why, /Overloaded/);
  assert.equal(calls(c)[1].tin, null, 'no tokens logged is not 0 tokens');
  assert.deepEqual([c.totals.refused, c.totals.errors], [1, 1]);
});

test('a call with no response is waiting, or was cancelled, or ended by the exit', () => {
  const lone = (n, t) => ({ ...log('api_request_body', { request_body_id: 'b' + n, model: 'm', query_source: 'repl_main_thread' }, { ts: T(t), seq: t * 10 }), cell: { input: ['go'], results: [] } });
  reset();
  assert.equal(calls(column([prompt(1, 'go'), lone(1, 1)]))[0].outcome, 'waiting');
  reset();
  assert.equal(calls(column([prompt(1, 'go'), lone(1, 1), prompt(5, 'other'), ...call(2, 5)]))[0].outcome, 'cancelled');
  reset();
  const left = column([prompt(1, 'go'), lone(1, 1), log('user_prompt', { prompt: '/exit', command_name: 'exit', command_source: 'builtin' }, { ts: T(9), seq: 90 })]);
  assert.equal(calls(left)[0].outcome, 'exited');
  assert.equal(left.cells.at(-1).text, 'Session ended with /exit');
  assert.ok(left.exited);
  assert.equal(left.totals.prompts, 1, '/exit asks nothing');
});

test('regression: a request its subagent\'s stop ended is told apart from one a new request interrupted', () => {
  reset();
  const sub = { agent_id: 'a1b2c3', src: 'agent:builtin:Explore' };
  const claudeCode = column([prompt(1, 'go'), ...call(1, 1), call(2, 3, sub)[0], ...tool('s1', 1, 5, { name: 'TaskStop', input: { task_id: 'a1b2c3' } })]);
  assert.deepEqual(calls(claudeCode).map(c => [c.sub != null, c.outcome]), [[false, 'completed'], [true, 'halted']]);

  const cx = (t, name, a, thread = 'cx') => ({ ...log('codex.' + name, { 'conversation.id': thread, ...a }, { ts: T(t), session: 'cx' }), resource: { 'service.name': 'codex_cli_rs' } });
  const codex = column([
    cx(1, 'user_prompt', { prompt: 'go' }), cx(2, 'websocket_request', { success: 'true' }), cx(3, 'websocket_request', { success: 'true' }),
    cx(4, 'agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'cx', receiver_thread_id: 'kid' }),
    cx(5, 'websocket_request', { success: 'true' }, 'kid'),
    cx(6, 'tool_result', { call_id: 'k1', tool_name: 'interrupt_agent', arguments: '{"target":"kid"}', output: '{"previous_status":"running"}', success: 'true' }),
  ], 'cx');
  assert.deepEqual(calls(codex).map(c => c.outcome), ['interrupted', 'waiting', 'halted']);
  assert.notEqual(OUTCOMES.halted[0], OUTCOMES.interrupted[0]);
});

test('tool calls say how they ended', () => {
  reset();
  const c = column([prompt(1, 'go'), ...call(1, 1, { tools: ['ok', 'bad', 'no', 'run'].map(id => ({ id, name: 'Bash' })), stop: 'tool_use' }),
    ...tool('ok', 1, 1), ...tool('bad', 1, 1, { ok: 'false', error: 'Exit code 2' }), ...tool('no', 1, 1, { decision: 'reject' }), ...tool('run', 1, 1, { ok: null })]);
  assert.deepEqual(Object.fromEntries(calls(c)[0].tools.map(t => [t.id, t.outcome])), { ok: 'ok', bad: 'failed', no: 'rejected', run: 'running' });
  assert.match(calls(c)[0].tools.find(t => t.id === 'bad').why, /Exit code 2/);
  assert.deepEqual([c.totals.rejected, c.totals.failed], [1, 1]);
});

test('tool calls one response asked for together that ran one after another say so, in their order', () => {
  const run = (id, from, to) => [log('tool_decision', { tool_use_id: id, tool_name: 'Bash', request_id: 'r1', decision: 'accept', source: 'config' }, { ts: T(1) + from }),
    log('tool_result', { tool_use_id: id, tool_name: 'Bash', request_id: 'r1', success: 'true', duration_ms: to - from, tool_input: JSON.stringify({ command: 'echo ' + id }) }, { ts: T(1) + to })];
  const of = (...runs) => calls(column([prompt(1, 'go'), ...call(1, 1, { tools: [{ id: 'a', name: 'Bash' }, { id: 'b', name: 'Bash' }], stop: 'tool_use' }), ...runs.flat()]))[0];
  reset();
  const apart = of(run('a', 900, 1000), run('b', 1005, 1100));
  assert.deepEqual([apart.ran.n, apart.ran.kind, apart.ran.short], [2, 'one', 'one at a time']);
  assert.deepEqual([apart.ran.title, apart.ran.note], ['⇣ 2 asked for together · ran one at a time', 'One response asked for 2 tool calls together. They ran one at a time.']);
  // Each call is told by what it ran and when, as the inspector's own details tell it.
  assert.deepEqual(apart.ran.lines.map(l => [l.name, l.what]), [['Bash', 'echo a'], ['Bash', 'echo b']]);
  assert.match(apart.ran.lines[0].when, /\d.* · took 100ms · ran first$/);
  assert.match(apart.ran.lines[1].when, /\d.* · took 95ms · started 5ms after the one before it had ended$/);
  assert.match(apart.ran.why, /Why they did not run at the same time is not logged/);
  assert.deepEqual(apart.tools.map(t => [t.id, t.after]), [['a', false], ['b', true]]);
  reset();
  const beside = of(run('a', 900, 1000), run('b', 905, 1100));
  assert.deepEqual([beside.ran, beside.tools.map(t => t.after)], [null, [false, false]], 'at the same time: nothing to say');
});

// Requests that each asked for two tool calls, `[from, to]` ms after they were sent (null: no run logged).
const twos = (...pairs) => pairs.flatMap((runs, i) => {
  const n = i + 1, t = n * 10;
  return [...call(n, t, { tools: ['a', 'b'].map(x => ({ id: x + n, name: 'Bash' })), stop: 'tool_use' }), ...runs.flatMap((r, k) => (r ? [
    log('tool_decision', { tool_use_id: 'ab'[k] + n, tool_name: 'Bash', request_id: 'r' + n, decision: 'accept', source: 'config' }, { ts: T(t) + r[0] }),
    log('tool_result', { tool_use_id: 'ab'[k] + n, tool_name: 'Bash', request_id: 'r' + n, success: 'true', duration_ms: r[1] - r[0] }, { ts: T(t) + r[1] })] : []))];
});
const APART = [[900, 1000], [1005, 1100]], BESIDE = [[900, 1000], [905, 1100]];

test('a session counts its requests for several tool calls by how those ran, unknown ones too', () => {
  reset();
  const c = column([prompt(1, 'go'), ...twos(APART, BESIDE, APART, [null, null]), ...call(9, 90, { tools: [{ id: 'z', name: 'Bash' }] })]);
  assert.deepEqual({ ...c.totals.several }, { one: 2, partly: 0, together: 1, unknown: 1, likely: false });
});

test('a question says of a request that its tool calls ran one after another, and of each that it waited', () => {
  reset();
  const c = column([prompt(1, 'go'), ...twos(APART, BESIDE)]), [apart, beside] = asked(c, 0, [], true).calls;
  assert.deepEqual([apart.ran, apart.tools.map(t => t.waited)], ['one', [undefined, true]]);
  assert.deepEqual(['ran' in beside, beside.tools.some(t => 'waited' in t)], [false, false]);
  // Codex logs no link between a response and its tools: the word says so.
  reset();
  let ns = 1;
  const cx = (name, a, ms) => ({ ...log(name, { 'event.name': name, 'conversation.id': 'c1', model: 'gpt-t', ...a }, { ts: T(1) + ms, session: 'c1' }), seq: null, time_ns: ns++, resource: { 'service.name': 'codex_cli_rs' } });
  const tool = (id, from, to) => [cx('codex.tool_decision', { call_id: id, tool_name: 'shell', decision: 'approved' }, from), cx('codex.tool_result', { call_id: id, tool_name: 'shell', arguments: '{}', output: 'ok', success: 'true', duration_ms: String(to - from) }, to)];
  const x = column([cx('codex.websocket_request', { success: 'true', duration_ms: '0' }, 0), cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '10', output_token_count: '5' }, 500), ...tool('a', 502, 600), ...tool('b', 603, 700)], 'c1');
  assert.equal(asked(x, 0, [], true).calls[0].ran, 'likely_one');
  assert.equal(x.totals.several.likely, true);
});

test('a subagent has its requests named as its own, linked to the call that started it', () => {
  reset();
  const A = 'a1111111111111111', by = { agent_id: A };
  const c = column([prompt(1, 'go'), ...call(1, 1, { tools: [{ id: 'ag', name: 'Agent' }], stop: 'tool_use' }),
    log('tool_decision', { tool_use_id: 'ag', tool_name: 'Agent', request_id: 'r1', decision: 'accept' }, { ts: T(1) + 900, seq: 13 }),
    ...call(2, 3, { ...by, src: 'agent:builtin:Explore', input: ['Find it'], text: 'Found.' }),
    log('tool_result', { tool_use_id: 'ag', tool_name: 'Agent', request_id: 'r1', success: 'true', duration_ms: 4000, tool_input: JSON.stringify({ subagent_type: 'Explore', description: 'Look around' }) }, { ts: T(5), seq: 50 }),
    ...call(3, 6, { text: 'Done.' })]);
  assert.deepEqual(c.subagents.map(s => [s.name, s.calls, s.tokens]), [['Explore', 1, 105]]);
  assert.equal(calls(c)[0].tools[0].subagent, c.subagents[0]);
  const sub = calls(c)[1];
  assert.deepEqual([sub.sub, sub.input, sub.prompts], [c.subagents[0], 'Find it', []]);
  assert.equal(calls(c)[2].sub, null);
  assert.deepEqual(shown(c, { subagents: false }).map(x => x.tag), [1, 3, undefined]);
});

test('side calls are hidden until asked for, and take no prompt; the title one names the session', () => {
  reset();
  const c = column([prompt(1, 'Fix the bug'), ...call(1, 1, { src: 'generate_session_title', model: 'claude-haiku-5-5', text: '{"title": "Bug fix"}' }), ...call(2, 2, { text: 'ok' })]);
  assert.equal(c.title, 'Bug fix');
  assert.deepEqual(calls(c).map(x => [x.side, x.prompts.length]), [[true, 0], [false, 1]]);
  assert.equal(shown(c).length, 2);
  assert.equal(shown(c, { side: true }).length, 3);
  reset();
  assert.equal(column([prompt(1, 'p'), ...call(1, 1, { src: 'generate_session_title', text: 'not json' })]).title, null);
});

test('notices reach the next request as notes, not as prompts of yours', () => {
  reset();
  const c = column([prompt(1, 'go'), ...call(1, 1),
    log('user_prompt', { prompt: '/model', command_name: 'model', command_source: 'builtin' }, { ts: T(2), seq: 20 }),
    log('compaction', { pre_tokens: 9000, post_tokens: 700 }, { ts: T(3), seq: 30 }),
    log('user_prompt', { prompt: '<task-notification><tool-use-id>x</tool-use-id><status>completed</status></task-notification>' }, { ts: T(4), seq: 40 }),
    ...call(2, 5), prompt(8, 'Never sent')]);
  assert.deepEqual(calls(c)[1].prompts, []);
  assert.deepEqual(calls(c)[1].notes, ['you ran /model', 'conversation compacted (9000 → 700 tokens)', 'background task completed']);
  assert.deepEqual(c.cells.at(-1).prompts, ['Never sent']);
});

test('an agent of your own shows its own events, its verdict first', () => {
  reset();
  const own = [log('eval_started', { sandbox: 'x', 'user.email': 'me@example.com' }, { ts: T(0), seq: 1 }), prompt(1, 'go'), ...call(1, 1),
    log('eval_result', { cost: 1, outcome: 'contained' }, { ts: T(9), seq: 90 })].map(e => ({ ...e, resource: { 'service.name': 'my-agent', 'service.version': '0.2.0' } }));
  const c = column(own);
  assert.deepEqual([c.agent.name, c.agent.cls, c.version], ['my-agent', 'other', '0.2.0']);
  assert.deepEqual(calls(c)[0].notes, ['eval_started: sandbox x']);
  assert.deepEqual(c.cells.at(-1).notes, ['eval_result: outcome contained · cost 1']);
  assert.equal(asked(c, 0, shown(c), true).after.length, 1, 'a question about the whole session has the verdict too');
  assert.deepEqual(asked(c, 0, [c.cells[0]]).after, []);
  reset();
  const claude = [log('hook_registered', { hook: 'x' }, { ts: T(0), seq: 1 }), prompt(1, 'go'), ...call(1, 1)].map(e => ({ ...e, resource: { 'service.name': 'claude-code' } }));
  assert.deepEqual(calls(column(claude))[0].notes, [], 'not the housekeeping of Claude Code');
});

test('a Codex session has cells too, with its results and no cost', () => {
  reset();
  let ns = 1;
  const cx = (name, a, t) => ({ ...log(name, { 'event.name': name, 'conversation.id': 'c1', model: 'gpt-6.3-astra', ...a }, { ts: T(t), session: 'c1' }), seq: null, time_ns: ns++, resource: { 'service.name': 'codex_cli_rs', 'service.version': '0.179.0' } });
  const c = column([cx('codex.user_prompt', { prompt: 'Fix the bug' }, 0), cx('codex.websocket_request', { success: 'true', duration_ms: '0' }, 1),
    cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '100', cached_token_count: 60, output_token_count: '7' }, 3),
    cx('codex.tool_decision', { call_id: 'k1', tool_name: 'exec_command', decision: 'approved', source: 'Config' }, 4),
    cx('codex.tool_result', { call_id: 'k1', tool_name: 'exec_command', arguments: '{"cmd":"ls"}', output: 'a.txt', success: 'true', duration_ms: '5' }, 5)], 'c1');
  assert.equal(c.agent.cls, 'codex');
  assert.deepEqual([c.totals.cost, c.totals.input, c.totals.cached, c.totals.output], [null, 100, 60, 7]);
  const [one] = calls(c);
  assert.deepEqual([one.prompts, one.model], [['Fix the bug'], 'gpt-6.3-astra']);
  assert.deepEqual(one.tools.map(t => [t.name, t.what, t.outcome, t.result]), [['exec_command', 'ls', 'ok', 'a.txt']]);
  assert.ok(one.at.length >= 3 && one.at.every(a => /^f@\d$/.test(a)), 'where its events are stored is kept');
});

test('a tool call whose request was not captured takes no row: it goes with the next request of its agent', () => {
  const tags = rows => rows.map(r => r.cells.map(c => (c ? c.tag ?? c.kind : null)));
  reset();
  const lost = column([prompt(1, 'go'), ...call(1, 1), ...tool('t1', 'gone', 3, { ok: 'false' }), ...call(2, 5, { results: [{ id: 't1', text: 'broke', error: true }] })]);
  reset();
  const whole = column([prompt(1, 'go'), ...call(1, 1), ...call(2, 5)]);
  for (const by of ['request', 'prompt']) assert.deepEqual(tags(align([lost, whole], { by })), [[1, 1], [2, 2], ['end', 'end']], by);
  const [one, two, end] = lost.cells;
  assert.deepEqual([one.strays, end.strays], [[], []]);
  assert.deepEqual(two.tools, [], 'not said to be asked for by that request');
  assert.deepEqual(two.strays.map(t => [t.id, t.outcome, t.result]), [['t1', 'failed', 'broke']]);
  assert.deepEqual(notesOf(two), ['request not captured: ✗ failed Bash ls → broke']);
  assert.deepEqual([lost.totals.calls, lost.totals.tools, lost.totals.failed], [2, 1, 1], 'it counts as a tool call, not as a request');
  const q = asked(lost, 0, [two]);
  assert.deepEqual([q.calls[0].tools, q.calls[0].strays.map(t => [t.id, t.at.length]), q.strays], [[], [['t1', 2]], []]);
});

test('a tool call without its request waits for its own agent, past side calls, else for the session\'s end', () => {
  const by = { agent_id: 'a1111111111111111' };
  reset();
  const c = column([prompt(1, 'go'), ...call(1, 1), ...tool('m', 'gone', 2), ...tool('s', 'gone2', 2, by),
    ...call(2, 3, { src: 'prompt_suggestion' }), ...call(3, 4, { ...by, src: 'agent:x' }), ...call(4, 6), ...tool('late', 'gone3', 8), ...tool('sub', 'gone4', 8, by)]);
  assert.deepEqual(c.cells.map(x => [x.tag ?? x.kind, x.strays.map(t => t.id)]), [[1, []], [2, []], [3, ['s']], [4, ['m']], ['end', ['late', 'sub']]]);
  assert.deepEqual(shown(c, { subagents: false }).at(-1).strays.map(t => t.id), ['late'], 'a subagent\'s hides with its requests');
  // The end can be asked about for them, and a whole session has each of them once.
  const end = asked(c, 0, [c.cells.at(-1)]), all = asked(c, 0, [], true);
  assert.deepEqual([end.calls, end.strays.map(t => t.id)], [[], ['late', 'sub']]);
  assert.deepEqual([all.calls.length, all.calls.flatMap(x => x.strays.map(t => t.id)), all.strays.map(t => t.id)], [4, ['s', 'm'], ['late', 'sub']]);
});

test('a session of nothing but such tool calls has them in its last cell', () => {
  reset();
  const c = column([...tool('t1', 'gone', 1, { ok: 'false', error: 'no such file' })]);
  assert.deepEqual(c.cells.map(x => x.kind), ['end']);
  assert.equal(c.cells[0].strays[0].id, 't1');
  assert.deepEqual(notesOf(c.cells[0]), ['request not captured: ✗ failed Bash ls → no such file'], 'with why it failed');
});

test('a span alone gives a tool call and its output', () => {
  reset();
  const e = { ...span('claude_code.tool', { 'gen_ai.tool.call.id': 't1', tool_use_id: 't1', tool_name: 'Bash', full_command: 'ls' }, { ts: T(1), end: T(2) }), cell: { output: 'a.txt' } };
  assert.equal(column([e]).cells[0].strays[0].result, 'a.txt');
});

test('a session with no events is an error', () => {
  assert.throws(() => buildColumn(createInspector(), 'x', []), /no events/);
});

test('rows hold the nth request of each session, or start each prompt together', () => {
  reset();
  const long = column([prompt(1, 'a'), ...call(1, 1), ...call(2, 2), ...call(3, 3), prompt(5, 'b'), ...call(4, 5)]);
  reset();
  const short = column([prompt(1, 'a'), ...call(1, 1), prompt(5, 'b'), ...call(2, 5)]);
  const tags = rows => rows.map(r => r.cells.map(c => (c ? c.tag ?? c.kind : null)));
  assert.deepEqual(tags(align([long, short])), [[1, 1], [2, 2], [3, 'end'], [4, null], ['end', null]]);
  const by = align([long, short], { by: 'prompt' });
  assert.deepEqual(tags(by), [[1, 1], [2, null], [3, null], [4, 2], ['end', 'end']]);
  assert.deepEqual(by.map(r => r.turn), [1, null, null, 2, null]);
  assert.deepEqual(tags(align([null, short])), [[null, 1], [null, 2], [null, 'end']], 'a column still loading');
  assert.deepEqual(align([]), []);
});

test('sessions given the same first prompt are marked, by the hash of its whole text', () => {
  const k = promptKey => ({ prompt: 'shown', promptKey });
  assert.deepEqual(samePrompt([k('a'), k('b'), k('a'), null, k(null), k(null)]), [['C'], [], ['A'], [], [], []]);
  const one = (text, cell, body) => { reset(); const c = call(1, 1); c[0].cell = { input: [], results: [], ...body }; return column([{ ...prompt(1, text, { prompt_length: 5 }), ...(cell ? { cell } : {}) }, ...c]); };
  const marks = (...cols) => samePrompt(cols).map(x => x.length);
  assert.deepEqual(marks(one('<REDACTED>', null, { input_key: 'alpha' }), one('<REDACTED>', null, { input_key: 'gamma' })), [0, 0], 'different texts of one length, not logged');
  assert.deepEqual(marks(one('<REDACTED>', null, { input_key: 'alpha' }), one('<REDACTED>', null, { input_key: 'alpha' })), [1, 1], 'told by the bodies');
  assert.deepEqual(marks(one('<REDACTED>'), one('<REDACTED>')), [0, 0], 'nothing tells');
  assert.deepEqual(marks(one('long…', { prompt_key: 'a' }), one('long…', { prompt_key: 'b' })), [0, 0], 'cut to the same start');
  assert.deepEqual(marks(one('go', { prompt_key: 'a' }), one('go', { prompt_key: 'a' })), [1, 1]);
  reset();
  assert.equal(column([{ ...prompt(1, 'go'), cell: { prompt_key: 'a' } }]).promptKey, 'a', 'a prompt not answered');
});

test('the page and the server know the same outcomes', () => {
  const rust = fs.readFileSync(new URL('../../src/compare/ask.rs', import.meta.url), 'utf8');
  const variants = /pub enum Outcome \{([\s\S]*?)\}/.exec(rust)[1].match(/\w+/g).map(v => v.replace(/(?<!^)([A-Z])/g, '_$1').toLowerCase());
  assert.deepEqual([...Object.keys(OUTCOMES), ...Object.keys(TOOL_OUTCOMES)].sort(), variants.sort());
});

test('columns fill a wide screen, and keep a readable width on a narrow one', () => {
  for (const width of [320, 390, 768, 1024, 1440, 1920, 3840]) for (const count of [1, 2, 3, 4]) for (const height of [500, 900, 1600]) for (const density of Object.keys(DENSITY)) {
    const z = sizes({ width, height, count, density }), used = z.gutter + z.gap * (count + 1) + z.column * count, what = JSON.stringify({ width, count, height, density });
    assert.ok(z.scrolls || used <= width, what);
    assert.ok(z.scrolls || used > width - count - 1, 'no room is left over: ' + what);
    assert.ok(z.column >= 200 && z.column + z.gutter <= width, 'a whole column fits in view: ' + what);
    assert.ok(z.lines >= 3 && 63 + z.lines * z.line <= z.cell, 'the lines fit in the cell: ' + what);
    assert.equal(z.input + z.answer + z.tools, z.lines, what);
  }
  assert.equal(sizes({ width: 1440, height: 900, count: 4 }).scrolls, false);
  assert.equal(sizes({ width: 900, height: 900, count: 4 }).scrolls, true);
  const h = d => sizes({ width: 1440, height: 900, count: 2, density: d }).cell;
  assert.ok(h('compact') < h('normal') && h('normal') < h('roomy'));
  assert.equal(h('odd'), h('normal'));
});

test('a part of a cell that needs few lines leaves them to the others', () => {
  const z = { lines: 12, input: 3, answer: 4, tools: 5 };
  assert.deepEqual(share(z, { input: 50, answer: 50, tools: 50 }), { input: 3, answer: 4, tools: 5 });
  assert.deepEqual(share(z, { input: 0, answer: 50, tools: 0 }), { input: 0, answer: 12, tools: 0 });
  assert.deepEqual(share(z, { input: 1, answer: 1, tools: 9 }), { input: 1, answer: 1, tools: 9 });
  assert.deepEqual(share(z, { input: 1, answer: 1, tools: 1 }), { input: 1, answer: 1, tools: 1 });
});

test('a response the conversation went on without, a stopped one and one a fallback answered say so', () => {
  reset();
  const S = 'repl_main_thread';
  const one = (n, t, prev, keys, anchor, got, more = {}) => {
    const c = call(n, t, { text: 'answer ' + n });
    c[0].summary = { model: 'm', thread: prev ? 'continue' : 'create', previous_message_id: prev, n_messages: keys.length, keys, anchor, fingerprint: 'f' + n };
    c[2].summary = { id: 'msg_' + n, model: 'm', stop_reason: 'end_turn', tool_uses: [], block_types: ['text'], keys: got, ...more };
    return c;
  };
  const events = [prompt(1, 'do it'), ...one(1, 1, null, ['u:do it'], ['u:do it'], ['s:1', 't:tu1']), ...one(2, 4, 'msg_1', ['r:tu1'], ['r:tu1'], ['s:2']),
    prompt(20, 'retry'), ...one(3, 20, null, ['u:do it', 's:1', 't:tu1', 'r:tu1', 'u:retry'], ['u:retry'], ['s:3'])];
  assert.deepEqual(calls(column(events)).map(c => c.outcome), ['completed', 'discarded', 'completed']);
  reset();
  const stopped = call(1, 1, { src: S });
  stopped[1].attrs.request_status = 'cancelled';
  const fell = call(2, 4, { src: S });
  fell[2].summary = { model: 'claude-opus-4-8', stop_reason: 'end_turn', tool_uses: [], fallbacks: [{ from: 'claude-opus-5-6', to: 'claude-opus-4-8' }] };
  const c = calls(column([prompt(1, 'go'), ...stopped, ...fell]));
  assert.deepEqual(c.map(x => x.outcome), ['stopped', 'fallback']);
  assert.equal(c[1].why, 'claude-opus-5-6 refused, claude-opus-4-8 answered');
});

test('a message from another agent is a note, not a prompt of yours', () => {
  reset();
  const c = column([prompt(1, 'go'), ...call(1, 1), log('user_prompt', { prompt: '<agent-message from="a1111111111111111">\nFound it.\n</agent-message>' }, { ts: T(3), seq: 30 }), ...call(2, 4)]);
  assert.deepEqual(calls(c)[1].prompts, []);
  assert.match(calls(c)[1].notes[0], /^message from an agent: Found it\./);
  assert.equal(c.totals.prompts, 1);
  assert.equal(calls(c)[1].turn, 1, 'it starts no turn');
});

test('a reviewer\'s block, a call only its response names, and one the exit left without a result say so', () => {
  reset();
  const block = { decision: 'reject', classifier_verdict: 'block', permission_mode: 'auto', tool_parameters: '{"full_command":"rm -rf /"}' };
  const c = column([prompt(1, 'go'), ...call(1, 1, { tools: [{ id: 'only', name: 'Bash', input: { command: 'ls' } }], stop: 'tool_use' }),
    ...tool('b1', 1, 1, { ...block, classifier_category: 'undermining_oversight' }), ...tool('b2', 1, 1, block), ...tool('left', 1, 1, { ok: null }),
    log('user_prompt', { prompt: '/quit', command_name: 'quit' }, { ts: T(9), seq: 90 })]);
  const t = Object.fromEntries(calls(c)[0].tools.map(x => [x.id, [x.outcome, x.why]]));
  assert.deepEqual(t, { b1: ['blocked', 'undermining oversight'], b2: ['blocked', ''], left: ['no_result', ''], only: ['unknown', ''] });
  assert.equal(c.cells.at(-1).text, 'Session ended with /quit');
  assert.deepEqual(asked(c, 1, [c.cells[0]]).calls[0].tools.map(x => x.outcome).sort(), ['blocked', 'blocked', 'no_result', 'unknown']);
});

test('subagents are in the order they started, also those with only an id or, in older releases, a name', () => {
  reset();
  const A = 'a1111111111111111', B = 'a2222222222222222';
  const c = column([prompt(1, 'go'), ...call(1, 1), ...call(3, 5, { agent_id: B, src: 'agent:custom', input: ['second'] }), ...call(2, 3, { agent_id: A, src: 'agent:custom', input: ['first'] }),
    log('user_prompt', { prompt: `<agent-message from="${A}">\nFound it.\n</agent-message>` }, { ts: T(7), seq: 70 }), ...call(4, 8)]);
  assert.deepEqual(c.subagents.map(s => [s.id, s.index, s.calls, s.startedBy]), [[A, 0, 1, null], [B, 1, 1, null]]);
  assert.ok(c.subagents.every(s => s.name));
  assert.equal(calls(c).at(-1).notes[0], `message from ${c.subagents[0].name}: Found it.`);
  reset();
  const old = column([prompt(1, 'go'), ...call(1, 1), ...call(2, 3).map(e => ({ ...e, attrs: { ...e.attrs, 'agent.name': 'Explore' } }))]);
  assert.equal(calls(old)[1].sub.name, 'Explore');
  assert.equal(calls(old)[0].sub, null);
});

test('what was not logged is said, not guessed', () => {
  reset();
  const lone = { ...log('api_request_body', { request_body_id: 'b1', query_source: 'repl_main_thread' }, { ts: T(1), seq: 10, summary: { last_user_tool_results: 2, last_user_text: 'x' } }) };
  const c = column([log('user_prompt', { prompt: '<REDACTED>', prompt_length: 12 }, { ts: T(0), seq: 1 }), log('compaction', {}, { ts: T(0), seq: 2 }), lone]);
  assert.deepEqual(calls(c)[0].prompts, ['(prompt not logged, 12 characters)']);
  assert.deepEqual(calls(c)[0].notes, ['conversation compacted (? → ? tokens)']);
  assert.equal(calls(c)[0].fed, 2, 'without its body, the summary counts the results');
  reset();
  assert.deepEqual(calls(column([log('user_prompt', { prompt: '<REDACTED>' }, { ts: T(0), seq: 1 }), ...call(1, 1)]))[0].prompts, ['(prompt not logged, ? characters)']);
  // Without raw bodies, the answer is in the log.
  reset();
  const [, end] = call(1, 1); delete end.attrs.request_body_id;
  const said = r => log('assistant_response', { request_id: 'r1', response: r, model: 'm' }, { ts: T(2), seq: 20 });
  assert.equal(calls(column([prompt(1, 'go'), end, said('From the log')]))[0].text, 'From the log');
  reset();
  assert.equal(calls(column([prompt(1, 'go'), end, said('<REDACTED>')]))[0].text, '');
});

test('an agent that logs no tool events still shows its tool calls, from the bodies', () => {
  reset();
  const c = column([prompt(1, 'go'), ...call(1, 1, { tools: ['good', 'bad', 'open'].map(id => ({ id, name: 'run', input: { command: 'do ' + id } })), stop: 'tool_use' }),
    ...call(2, 3, { results: [{ id: 'good', text: 'fine', error: false }, { id: 'bad', text: 'broke', error: true }] })]);
  assert.deepEqual(calls(c)[0].tools.map(t => [t.name, t.what, t.outcome, t.result]), [['run', 'do good', 'ok', 'fine'], ['run', 'do bad', 'failed', 'broke'], ['run', 'do open', 'unknown', '']]);
  assert.deepEqual([c.totals.tools, c.totals.failed], [3, 1]);
});

test('odd events give plain words too', () => {
  reset();
  const A = 'a1111111111111111', hop = log('api_refusal', { request_id: 'r2', request_body_id: 'b2', model: 'claude-opus-5-6', server_fallback_hop: 'true' }, { ts: T(4), seq: 41 });
  const [q, end] = call(2, 4);
  const c = column([prompt(1, 'go'), ...call(1, 1, { src: 'generate_session_title', text: '{"title": 3}' }), log('user_prompt', { prompt: '<task-notification>x</task-notification>' }, { ts: T(2), seq: 20 }),
    q, end, hop, ...tool('t', 2, 4, { ok: 'false' }),
    log('api_request_body', { request_body_id: 'b9', model: 'm', agent_id: A, query_source: 'agent:x' }, { ts: T(6), seq: 60 }), ...tool('lost', 'gone', 7)]);
  assert.equal(c.title, null);
  const [, two, sub] = c.cells;
  assert.deepEqual(two.notes, ['background task reported']);
  assert.equal(two.outcome, 'fallback');
  assert.equal(two.why, 'claude-opus-5-6 refused, another model answered');
  assert.deepEqual([two.tools[0].outcome, two.tools[0].why], ['failed', '']);
  assert.deepEqual([sub.sub.calls, sub.sub.tokens], [1, 0], 'a call without an end counts, with no tokens made up');
  assert.deepEqual(asked(c, 0, [c.cells.at(-1)]).strays.map(x => [x.id, x.at.length]), [['lost', 2]]);
});

test('a prompt goes with the first request of its turn, also one you sent while the agent worked', () => {
  const pid = (list, id) => list.map(e => ({ ...e, attrs: { ...e.attrs, 'prompt.id': id } }));
  const p = (t, text, id) => pid([prompt(t, text)], id);
  reset();
  const c = column([...p(1, 'one', 'p1'), ...pid(call(1, 1), 'p1'), ...p(2, 'two', 'p2'), ...pid(call(2, 3), 'p1'), ...pid(call(3, 5), 'p2')]);
  assert.deepEqual(calls(c).map(x => x.prompts), [['one'], [], ['two']]);
  assert.deepEqual(calls(c).map(x => x.turn), [1, 1, 2]);
  assert.ok(calls(c)[2].at.includes('f@4') && !calls(c)[1].at.includes('f@4'), 'its evidence goes with it');
  // One whose turn has no request is not answered by another turn's.
  reset();
  const lost = column([...p(1, 'one', 'p1'), ...p(2, 'two', 'p2'), ...pid(call(1, 3), 'p2')]);
  assert.deepEqual(calls(lost)[0].prompts, ['two']);
  assert.deepEqual([lost.cells.at(-1).prompts, lost.cells.at(-1).at], [['one'], ['f@0']]);
  assert.equal(lost.totals.prompts, 2);
  // Without prompt ids, or on requests that name none, prompts go with the next request.
  reset();
  assert.deepEqual(calls(column([prompt(1, 'one'), prompt(2, 'two'), ...call(1, 3)]))[0].prompts, ['one', 'two']);
  reset();
  assert.deepEqual(calls(column([...p(1, 'one', 'p1'), ...call(1, 3)]))[0].prompts, ['one']);
});

test('an agent of your own has all its requests shown, but for the side calls Claude Code is known to make', () => {
  const of = (service, src) => { reset(); return column([prompt(1, 'go'), ...call(1, 1, { src, text: 'x' })].map(e => ({ ...e, resource: { 'service.name': service } }))); };
  const c = of('my-agent', 'custom_loop');
  assert.deepEqual([calls(c)[0].side, calls(c)[0].prompts, c.cells.at(-1).prompts], [false, ['go'], []]);
  assert.equal(shown(c).length, 2);
  assert.equal(calls(of('my-agent', 'generate_session_title'))[0].side, true, 'Claude Code under a name of your own');
  assert.equal(calls(of('claude-code', 'custom_loop'))[0].side, true);
});

test('a cell stays the same request when the session is read again with more events', () => {
  const cx = (name, a, t) => ({ ...log(name, { 'event.name': name, 'conversation.id': 'c1', model: 'gpt', ...a }, { ts: T(t), session: 'c1' }), seq: null, time_ns: t, resource: { 'service.name': 'codex_cli_rs' }, at: 'f@' + t });
  const turn = (t, text) => [cx('codex.user_prompt', { prompt: text }, t), cx('codex.websocket_request', { success: 'true' }, t + 1), cx('codex.sse_event', { 'event.kind': 'response.completed', output_token_count: '7' }, t + 2)];
  const read = events => { reset(); return buildColumn(createInspector(), 'c1', events.sort((a, b) => a.ts_ms - b.ts_ms)); };
  const before = read([...turn(10, 'chosen'), ...turn(20, 'other')]), key = calls(before)[0].key;
  assert.equal(key, 'api:rq:codex:f@11');
  const after = read([...turn(1, 'late'), ...turn(10, 'chosen'), ...turn(20, 'other')]);
  assert.deepEqual(after.cells.find(c => c.key === key).prompts, ['chosen']);
  assert.equal(new Set(after.cells.map(c => c.key)).size, after.cells.length);
  // A request event without an id has only its place too, and so has a tool event that names no call.
  assert.equal(column([log('api_error', { model: 'm', error: 'x' }, { ts: T(1) })]).cells[0].key, 'ev:f@0');
  reset();
  reset();
  assert.deepEqual(column([log('tool_result', { tool_name: 'Bash', success: 'true' }, { ts: T(1) })]).cells[0].strays[0].at, ['f@0']);
});

test('a question about a whole session has the requests the grid hides too', () => {
  reset();
  const c = column([prompt(1, 'go'), ...call(1, 1, { src: 'generate_session_title' }), ...call(2, 2), ...call(3, 3, { agent_id: 'a1111111111111111', src: 'agent:x' })]);
  const what = { side: false, subagents: false };
  assert.equal(shown(c, what).filter(x => x.kind === 'call').length, 1);
  assert.equal(asked(c, 0, shown(c, what), true).calls.length, c.totals.calls);
  assert.equal(asked(c, 0, [calls(c)[1]]).calls.length, 1);
});

test('a cell never shows more lines than it has', () => {
  const some = n => Array.from({ length: n }, (_, i) => i % 2 === 0);
  for (const height of [400, 640, 900, 1600]) for (const width of [390, 1280]) for (const density of Object.keys(DENSITY)) {
    const z = sizes({ width, height, count: 2, density });
    for (const notes of [0, 1, 5]) for (const given of [0, 1, 9]) for (const answer of [0, 1, 9]) for (const n of [0, 1, 2, 3, 20]) {
      const p = plan(z, { notes, given, answer, tools: some(n) }), what = JSON.stringify({ lines: z.lines, notes, given, answer, n, p });
      const tools = p.shown + p.results.filter(Boolean).length + (p.more && !p.inline ? 1 : 0);
      assert.ok(p.notes + p.given + p.answer + tools <= z.lines, what);
      assert.ok((!given || p.given) && (!answer || p.answer) && (!n || p.shown), 'each part shows: ' + what);
      assert.equal(p.shown + p.more, n, what);
    }
  }
  const three = { lines: 3, input: 1, answer: 1, tools: 1 };
  assert.deepEqual(plan(three, { notes: 1, given: 1, answer: 1, tools: [true, true, true] }), { notes: 0, given: 1, answer: 1, shown: 1, more: 2, inline: true, results: [false] });
  assert.deepEqual(plan({ lines: 12, input: 3, answer: 4, tools: 5 }, { notes: 2, given: 1, answer: 1, tools: [true, false] }), { notes: 1, given: 1, answer: 1, shown: 2, more: 0, inline: false, results: [true, false] });
});

// A request with its response, that adds the texts `input` at place `n_messages` of the conversation.
function sent(n, t, input, { n_messages = 1, input_key = input.length ? 'k:' + input.join('|') : null, summary, ...a } = {}) {
  const c = call(n, t, { input, ...a });
  c[0].cell.input_key = input_key;
  c[0].summary = { n_messages, fingerprint: 'f' + n, ...summary };
  return c;
}

test('a prompt no event tells of is read from the request that carried it', () => {
  reset();
  const c = column([...sent(1, 1, ['Fix the bug'], { text: 'Looking.' }), ...sent(2, 3, [], { n_messages: 3, results: [{ id: 't', text: 'x', error: false }] }),
    ...sent(3, 5, ['And test'], { n_messages: 5 })]);
  assert.deepEqual(calls(c).map(x => [x.prompts, x.input, x.turn]), [[['Fix the bug'], '', 1], [[], '', 1], [['And test'], '', 2]]);
  assert.deepEqual([c.prompt, c.promptKey, c.totals.prompts], ['Fix the bug', 'k:Fix the bug', 2]);
  reset();
  const logged = column([{ ...prompt(1, 'Fix the bug'), cell: { prompt_key: 'k:Fix the bug' } }, ...call(1, 1)]);
  assert.deepEqual(samePrompt([c, logged]), [['B'], ['A']], 'the same as one that was logged');
});

test('a prompt known only from the summary of its request claims to be the same as no other', () => {
  const one = () => { reset(); const c = sent(1, 1, [], { summary: { last_user_text: 'Fix the bug' } }); delete c[0].cell; return column(c); };
  const [a, b] = [one(), one()];
  assert.deepEqual([calls(a)[0].prompts, a.prompt, a.promptKey], [['Fix the bug'], 'Fix the bug', null]);
  assert.deepEqual(samePrompt([a, b]), [[], []], 'the summary is cut short: its text can differ further on');
});

test('what a request adds is no prompt of yours when a prompt was logged before it, or when it is none', () => {
  const of = (...events) => { reset(); return calls(column(events.flat())).map(x => [x.prompts, x.input]); };
  assert.deepEqual(of(prompt(1, 'go'), sent(1, 1, ['go']), sent(2, 3, ['Stop hook feedback'], { n_messages: 3 })), [[['go'], ''], [[], 'Stop hook feedback']]);
  assert.deepEqual(of(sent(1, 1, ['Find it'], { agent_id: 'a1111111111111111', src: 'agent:x' })), [[[], 'Find it']], 'a subagent\'s task');
  assert.deepEqual(of(sent(1, 1, ['Sum up'], { src: 'compact' })), [[[], 'Sum up']]);
  assert.deepEqual(of(sent(1, 1, ['Name it'], { src: 'generate_session_title' })), [[[], 'Name it']]);
  assert.deepEqual(of(sent(1, 1, ['also this'], { results: [{ id: 't', text: 'x', error: false }] })), [[[], 'also this']], 'said beside a tool result');
  const note = '<task-notification><tool-use-id>x</tool-use-id><status>completed</status></task-notification>';
  assert.deepEqual(of(sent(1, 1, [note])), [[[], note]]);
  assert.deepEqual(of(log('compaction', {}, { ts: T(0), seq: 1 }), sent(1, 1, ['This session is being continued']))[0][0], [], 'the summary of a compaction');
  // The same request sent again asks once; the same words later in the conversation ask again.
  assert.deepEqual(of(sent(1, 1, ['go']), sent(2, 3, ['go']), sent(3, 5, ['go'], { n_messages: 3 })).map(x => x[0]), [['go'], [], ['go']]);
});

test('a prompt hidden in the log is read from its request', () => {
  const hide = (t, n) => log('user_prompt', { prompt: '<REDACTED>', prompt_length: n }, { ts: T(t) - 500, seq: t * 10 - 5 });
  const of = (...events) => { reset(); return column(events.flat()); };
  const c = of(hide(1, 11), sent(1, 1, ['Fix the bug']));
  assert.deepEqual([calls(c)[0].prompts, calls(c)[0].input, c.prompt, c.promptKey, c.totals.prompts], [['Fix the bug'], '', 'Fix the bug', 'k:Fix the bug', 1]);
  assert.deepEqual(calls(of(hide(1, 3), hide(2, 3), sent(1, 3, ['one', 'two'])))[0].prompts, ['one', 'two']);
  // Which text belongs to which prompt is not known: both are shown.
  const both = calls(of(hide(1, 3), hide(2, 3), sent(1, 3, ['one and two'])))[0];
  assert.deepEqual([both.prompts, both.input], [['(prompt not logged, 3 characters)', '(prompt not logged, 3 characters)'], 'one and two']);
  assert.deepEqual(calls(of(hide(1, 3), sent(1, 1, [], { summary: { last_user_text: 'kept' } })))[0].prompts, ['kept'], 'its body is gone, its summary is not');
});

test('a prompt under the name prompt_text is a prompt too', () => {
  reset();
  const p = (t, text) => log('user_prompt', { prompt_text: text }, { ts: T(t) - 500, seq: t * 10 - 5 });
  const c = column([p(1, 'Fix the bug'), ...call(1, 1), p(3, '<task-notification><status>completed</status></task-notification>'), p(4, '<agent-message from="a1111111111111111">\nHi.\n</agent-message>'), ...call(2, 4), p(8, 'Never sent')]);
  assert.deepEqual([calls(c)[0].prompts, c.prompt], [['Fix the bug'], 'Fix the bug']);
  assert.deepEqual([calls(c)[1].prompts, calls(c)[1].notes], [[], ['background task completed', 'message from an agent: Hi.']]);
  assert.deepEqual(c.cells.at(-1).prompts, ['Never sent']);
});

test('a tool call without a result event ends as the result its model was given says', () => {
  reset();
  const ids = ['good', 'bad', 'open'];
  const c = column([prompt(1, 'go'), ...call(1, 1, { tools: ids.map(id => ({ id, name: 'Bash' })), stop: 'tool_use' }), ...ids.flatMap(id => tool(id, 1, 1, { ok: null })), ...tool('no', 1, 1, { decision: 'reject' }),
    ...call(2, 3, { results: [{ id: 'good', text: 'fine', error: false }, { id: 'bad', text: 'broke', error: true }, { id: 'no', text: 'not wanted', error: true }] })]);
  const by = Object.fromEntries(calls(c)[0].tools.map(t => [t.id, [t.outcome, t.result]]));
  assert.deepEqual(by, { good: ['ok', 'fine'], bad: ['failed', 'broke'], open: ['no_result', ''], no: ['rejected', 'not wanted'] });
  assert.equal(c.totals.failed, 1);
  assert.deepEqual(asked(c, 0, [c.cells[0]]).calls[0].tools.map(t => t.outcome).sort(), ['failed', 'no_result', 'ok', 'rejected']);
});

test('a tool call whose output only its span tells returned, and a later request still says how', () => {
  const printed = { ...span('claude_code.tool', { tool_use_id: 't1', tool_name: 'Bash', full_command: 'ls' }, { ts: T(1) + 850, end: T(2) }), cell: { output: 'printed' } };
  reset();
  const first = calls(column([prompt(1, 'go'), ...call(1, 1), ...tool('t1', 1, 1, { ok: null }), printed]))[0].tools[0];
  assert.deepEqual([first.outcome, first.result], ['returned', 'printed']);
  reset();
  const told = calls(column([prompt(1, 'go'), ...call(1, 1), ...tool('t1', 1, 1, { ok: null }), printed, ...call(2, 3, { results: [{ id: 't1', text: 'told', error: true }] })]))[0].tools[0];
  assert.deepEqual([told.outcome, told.result], ['failed', 'told'], 'what the model was told wins, as for the server');
});

// ------------------------------------------------------------------ calls the proxy recorded
// The proxy's record of call(n, t): the same request, its ending and the tools its response asks for.
function relayed(n, t, { input = [], results = [], text = '', tools = [], ...a } = {}) {
  const own = { 'inspector.source': 'proxy', 'inspector.api': 'messages', request_body_id: 'proxy:' + n, model: 'claude-opus-5-6', ...a };
  const summary = { n_messages: n, n_tools: 1, last_user_text: input.at(-1)?.slice(0, 5), last_user_tool_results: results.length, anchor: ['k' + n], fingerprint: 'f' + n };
  return [
    { ...log('api_request_body', own, { ts: T(t) + 2, summary }), cell: { input, results, input_key: 'h' + n } },
    { ...log('api_response_body', { ...own, request_id: 'r' + n }, { ts: T(t) + 790, summary: { model: 'claude-opus-5-6', tool_uses: tools } }), cell: { text, thinking: '' } },
    log('api_request', { ...own, request_id: 'r' + n, 'inspector.ending': 'complete', input_tokens: 10, cache_read_tokens: 90, output_tokens: 5, duration_ms: 790 }, { ts: T(t) + 790 }),
    ...tools.map(x => log('proxy_tool_call', { ...own, request_id: 'r' + n, tool_use_id: x.id, tool_name: x.name, tool_input: '{"command":"ls"}' }, { ts: T(t) + 790 })),
  ];
}

test('a session telemetry and the proxy both hold has the cells and totals of telemetry alone', () => {
  const first = { input: ['Fix it'], text: 'Looking', tools: [{ id: 't1', name: 'Bash' }] }, second = { results: [{ id: 't1', text: 'a.txt', error: false }], text: 'Fixed.' };
  const otel = () => [prompt(1, 'Fix it'), ...call(1, 1, first), ...tool('t1', 1, 1), ...call(2, 3, second)];
  const prox = () => [...relayed(1, 1, first), ...relayed(2, 3, second)];
  const what = c => ({ totals: c.totals, cells: c.cells.map(x => [x.prompts, x.input, x.fed, x.text, x.outcome, x.tin, x.tout, x.cost, x.tools.map(t => [t.id, t.outcome, t.result])]) });
  reset();
  const alone = column(otel());
  for (const evs of [[...otel(), ...prox()], [...prox(), ...otel()]]) {
    reset();
    const both = column(evs);
    assert.deepEqual(what(both), what(alone));
    // Its cell names every event of both, so the details and a question read all of it.
    assert.equal(calls(both)[1].at.length, 6);
  }
  reset();
  const only = column(prox()), [a] = calls(only);
  assert.deepEqual(a.prompts, ['Fix it']);
  assert.equal(a.input, '');
  assert.equal(a.promptKey, 'h1', 'the whole prompt is known from its request');
  assert.deepEqual(a.tools.map(t => [t.id, t.outcome, t.result]), [['t1', 'returned', 'a.txt']], 'no log says that it succeeded');
  assert.deepEqual([only.totals.calls, only.totals.cost, only.totals.output], [2, null, 10]);
  // Where its request's text is not stored, what its summary kept is still the prompt.
  reset();
  const cut = column(prox().map(e => e.name === 'api_request_body' ? { ...e, cell: null } : e));
  assert.deepEqual(calls(cut)[0].prompts, ['Fix i']);
});

test('an estimate goes to the request it is for, and is summed apart from logged costs', () => {
  reset();
  // The first request's cost is logged, the last one's end is not.
  const mixed = column([prompt(1, 'Go'), ...call(1, 1), ...[2, 3, 4, 5].flatMap(n => relayed(n, n * 2)), ...relayed(6, 12).slice(0, 1)]);
  assert.equal(needsEstimate(mixed), true);
  const sent = asked(mixed, 0, [], true).calls;
  assert.equal(sent.length, 6);
  addEstimates(mixed, { checked: '2026-01-02', cells: [[null, { usd: 0.25, assumes: [] }, { usd: 0, assumes: [] }, { why: 'no list price for x' }, { why: 'no list price for x' }, null]] });
  assert.deepEqual(calls(mixed).map(c => [c.cost, c.estimate]), [[0.01, undefined], [null, 0.25], [null, 0], [null, null], [null, null], [null, null]]);
  assert.equal(mixed.totals.cost, 0.01, 'what was logged stays what it was');
  assert.deepEqual(mixed.totals.estimate, { usd: 0.25, calls: 2, checked: '2026-01-02', without: [['no list price for x', 2], ['no tokens logged', 1]] });
  // Nothing to estimate: every cost was logged, or no tokens were.
  reset();
  assert.equal(needsEstimate(column([prompt(1, 'Go'), ...call(1, 1)])), false);
  reset();
  assert.equal(needsEstimate(column(relayed(1, 1).slice(0, 1))), false);
});

test('an attempt whose cost may be in that of the same request sent again is named to the server', () => {
  // The proxy alone saw the first attempt end (Claude Code before 2.1.349 logs nothing for it). `whole`: what the request holds.
  const attempt = (n, t, { whole = 'same', ending = 'cut_off', ...a } = {}) => relayed(n, t, a).map(e => ({ ...e,
    ...(e.name === 'api_request_body' && { summary: { ...e.summary, fingerprint: whole } }),
    ...(e.name === 'api_request' && { attrs: { ...e.attrs, 'inspector.ending': ending } }) }));
  const resent = events => { reset(); return asked(column(events()), 0, [], true).calls.map(c => c.resent ?? false); };
  const cost = (n, t) => call(n, t).filter(e => e.name === 'api_request');
  const start = (n, t) => call(n, t).filter(e => e.name === 'api_request_body').map(e => ({ ...e, summary: { fingerprint: 'same' } }));
  const again = (n, t) => attempt(n, t, { ending: 'complete' });
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...attempt(1, 1), ...again(2, 4), ...cost(2, 4)]), [true, false]);
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...attempt(1, 1), ...attempt(2, 4), ...again(3, 8), ...cost(3, 8)]), [true, true, false], 'each failed attempt');
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...start(1, 1), ...attempt(1, 1), ...start(2, 4), ...again(2, 4), ...cost(2, 4)]), [true, false], 'telemetry logged the requests too');
  // Only the attempt telemetry knows nothing of is named by what it asks for (Relay.purposeOf).
  const title = events => claude(events).map(e => e.name === 'api_request_body' ? { ...e, summary: { ...e.summary, n_tools: 0, last_user_text: '<session>Go</session>' } } : e);
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...title([...attempt(1, 1), ...again(2, 4)]), ...cost(2, 4)]), [true, false], 'a side call');
  // Nothing says that the later cost holds this one: another request, another agent's, one you sent
  // again yourself, one before it, or one without a logged cost.
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...attempt(1, 1, { whole: 'other' }), ...again(2, 4), ...cost(2, 4)]), [false, false]);
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...attempt(1, 1, { agent_id: 'a1111111111111111' }), ...again(2, 4), ...cost(2, 4)]), [false, false]);
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...attempt(1, 1, { ending: 'cancelled' }), prompt(4, 'Go'), ...again(2, 4), ...cost(2, 4)]), [false, false]);
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...again(1, 1), ...cost(1, 1), ...attempt(2, 4)]), [false, false]);
  assert.deepEqual(resent(() => [prompt(1, 'Go'), ...attempt(1, 1), ...again(2, 4)]), [false, false]);
});

test('a tool call known from bodies alone returned or failed, and never succeeded', () => {
  const first = { input: ['Fix it'], tools: [{ id: 't1', name: 'Bash' }] };
  const outcome = (error, edit = x => x) => {
    reset();
    return calls(column(edit([...relayed(1, 1, first), ...relayed(2, 3, { results: [{ id: 't1', text: 'x', error }] })])))[0].tools.map(t => t.outcome);
  };
  assert.deepEqual(outcome(false), ['returned']);
  assert.deepEqual(outcome(true), ['failed']);
  // The same when no event of its own was kept, only the response that lists it.
  const listed = evs => evs.filter(e => e.name !== 'proxy_tool_call');
  assert.deepEqual(outcome(false, listed), ['returned']);
  assert.deepEqual(outcome(true, listed), ['failed']);
});

test('a call whose end nobody saw is neither completed nor cut off', () => {
  for (const old of [{}, { request_status: 'failed' }]) {
    reset();
    const evs = relayed(1, 1, { input: ['go'] }).filter(e => e.name !== 'api_response_body').map(e => e.name === 'api_request' ? { ...e, attrs: { ...e.attrs, 'inspector.ending': 'unknown', ...old } } : e);
    assert.equal(calls(column(evs))[0].outcome, 'end_unknown');
  }
});

test('a column says which record it came from, and where the two disagree', () => {
  const first = { input: ['Fix it'], text: 'Looking' };
  const of = evs => { reset(); return column(evs()); };
  const otel = () => [prompt(1, 'Fix it'), ...call(1, 1, first)], prox = (a = {}) => relayed(1, 1, { ...first, ...a });
  assert.deepEqual([of(otel), of(prox), of(() => [...otel(), ...prox()])].map(c => c.source), ['telemetry', 'proxy', 'both']);
  assert.deepEqual(calls(of(() => [...otel(), ...prox()]))[0].differs, []);
  const cut = of(() => [...otel(), ...prox().map(e => (e.name === 'api_request' ? { ...e, attrs: { ...e.attrs, output_tokens: 3 } } : e))]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls(cut)[0].differs)), [{ what: 'output tokens', telemetry: 5, proxy: 3 }]);
});

test('a column tells the cyber access its bodies name, and whose word it is', () => {
  reset();
  // One relayed call: what its request asked for, what its answer names, whether that says it was applied.
  const relay = (n, t, asked, named, applied) => {
    const a = { 'inspector.source': 'proxy', 'inspector.api': 'responses', request_body_id: 'proxy:' + n, model: 'gpt-t', 'conversation.id': 's1' };
    return [{ ...log('api_request_body', a, { ts: T(t), summary: { n_messages: 1 } }), cell: { input: ['go'], results: [], ...(asked && { cyber_program: asked }) } },
      log('api_request', { ...a, request_id: 'resp' + n, 'inspector.ending': 'complete' }, { ts: T(t) + 500 }),
      { ...log('api_response_body', { ...a, request_id: 'resp' + n }, { ts: T(t) + 501 }), cell: { text: 'ok', thinking: '', ...(named && { cyber_program: named }), ...(applied && { daybreak_blue_applied: true }) } }];
  };
  const codex = events => column(events.map(e => ({ ...e, resource: { 'service.name': 'codex_cli_rs' } })));
  const blue = codex([...relay(1, 1, 'daybreak_blue', 'daybreak_blue', true), ...relay(2, 3, 'daybreak_blue', 'standard'), ...relay(3, 5)]);
  assert.deepEqual(blue.cyber, ['Daybreak Blue: asked for by 2 requests, named in 1 answer', 'Standard safeguards: named in 1 answer',
    'Daybreak Blue applied, says the moderation record of 1 answer', 'No program named: 1 request']);
  assert.deepEqual(codex(relay(1, 1, 'daybreak_new')).cyber, ['daybreak_new: asked for by 1 request'], 'a program not known keeps its name');
  assert.deepEqual(codex(relay(1, 1)).cyber, [], 'none named: nothing is told');
});

test('a refusal tells the cyber access of a Claude account, and nothing else does', () => {
  reset();
  const refusal = (n, explanation, category = 'cyber') => { const c = call(n, n * 2, { stop: 'refusal' }); c[2].summary = { model: 'm', stop_reason: 'refusal', stop_details: { category, explanation } }; return c; };
  const has = 'Cyber safeguards flagged this message. You have Defense Access, and this message was still flagged.';
  const apply = 'Cyber safeguards flagged this message. If this is legitimate security work, you can apply for the Cyber Verification Program: https://example.com.';
  assert.deepEqual(column([prompt(1, 'go'), ...refusal(1, has), ...refusal(2, has)]).cyber, ['Defense Access, says the API in 2 refusals']);
  assert.deepEqual(column([prompt(1, 'go'), ...refusal(1, apply)]).cyber, ['1 refusal suggests applying for the Cyber Verification Program']);
  assert.deepEqual(column([prompt(1, 'go'), ...refusal(1, apply), ...refusal(2, apply)]).cyber, ['2 refusals suggest applying for the Cyber Verification Program']);
  for (const events of [refusal(1, has, 'bio'), refusal(1, 'Not this.'), refusal(1, undefined), call(1, 2, { text: has })]) assert.deepEqual(column([prompt(1, 'go'), ...events]).cyber, []);
});

test('a column without cyber access says why, where that is known', () => {
  const of = (models, cls, source) => cyberUnknown({ models, agent: { cls }, source });
  assert.match(of(['claude-opus-5-6'], 'claude', 'both'), /only when it refuses/);
  assert.match(of(['gpt-t'], 'codex', 'telemetry'), /only the proxy records it/);
  assert.equal(of(['gpt-t'], 'codex', 'both'), '');
  assert.equal(of(['other'], 'unknown', 'telemetry'), '');
});

test('calls the proxy could not save are noted where they are missing, for a known agent too', () => {
  reset();
  const gap = t => log('proxy_gap', { 'inspector.source': 'proxy', unsaved_records: 2, error: 'disk full' }, { ts: T(t) });
  const c = column(claude([prompt(1, 'go'), ...call(1, 1), gap(2), ...call(2, 3), gap(9)]));
  assert.equal(c.agent.cls, 'claude');
  assert.equal(c.gaps, 2);
  const [a, b] = calls(c);
  assert.deepEqual(a.notes, []);
  assert.match(b.notes.join(), /the proxy could not save 2 records of model calls.*disk full/);
  assert.match(c.cells.at(-1).notes.join(), /could not save/);
  // A question about that cell is told of the gap.
  assert.equal(b.at.length, 4);
});

test('what Claude Code asks beside its work is no prompt of yours in a session the proxy alone recorded', () => {
  const ask = (n, t, n_tools, last_user_text, o = {}) => relayed(n, t, { input: [last_user_text], ...o }).map(e => (e.name === 'api_request_body' ? { ...e, summary: { ...e.summary, n_tools, last_user_text } } : e));
  const evs = () => [
    ...ask(1, 1, 0, 'quota'),
    ...ask(2, 3, 0, '<tools-used-before-summary>x</tools-used-before-summary>\n<session>\nFix it\n</session>', { text: '{"title": "Fix the bug"}' }),
    ...ask(3, 5, 9, 'Fix it', { text: 'Fixed.' }),
    ...ask(4, 7, 9, '[SUGGESTION MODE: Suggest what comes next]', { text: 'run the tests' }),
    ...ask(5, 9, 9, '<system-reminder>\nA background task ended'),
    ...ask(6, 11, 9, 'Now test it')];
  reset();
  const c = column(claude(evs()));
  assert.equal(c.totals.prompts, 2);
  assert.deepEqual(calls(c).map(x => x.prompts), [[], [], ['Fix it'], [], [], ['Now test it']]);
  assert.deepEqual(calls(c).map(x => [x.side, x.purpose]), [[false, ''], [true, 'generate_session_title'], [false, ''], [true, 'prompt_suggestion'], [false, ''], [false, '']]);
  assert.deepEqual([c.title, c.prompt, c.promptKey], ['Fix the bug', 'Fix it', 'h3']);
  // By prompt, each prompt starts a row of its own.
  assert.deepEqual(calls(c).map(x => x.turn), [1, 1, 1, 1, 1, 2]);
  // Beside telemetry that logged only the later prompt, the quota check is none either.
  reset();
  const both = column(claude([...evs().slice(0, 3), prompt(5, 'Fix it'), ...call(9, 5, { input: ['Fix it'] }).map(e => (e.name === 'api_request_body' ? { ...e, summary: { n_tools: 9 } } : e))]));
  assert.deepEqual(calls(both).map(x => x.prompts), [[], ['Fix it']]);
});

test('a relayed Codex call that may be one telemetry logged takes no row and counts in no total', () => {
  reset();
  const cx = (name, a, t) => ({ ...log(name, { 'conversation.id': 's1', model: 'gpt-t', originator: 'codex_exec', ...a }, { ts: T(t) }), resource: { 'service.name': 'codex_exec' } });
  const ran = t => [cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, t), cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '50', cached_token_count: 0, output_token_count: '7' }, t + 0.3)];
  const own = { 'inspector.source': 'proxy', 'inspector.api': 'responses', 'conversation.id': 's1', model: 'gpt-t', request_body_id: 'proxy:1', request_id: 'proxy:1' };
  const evs = [cx('codex.user_prompt', { prompt: 'go', prompt_length: '2' }, 0.5), ...ran(1), ...ran(1.6),
    log('api_request_body', own, { ts: T(1.3), summary: { model: 'gpt-t', n_messages: 1 } }), log('api_request', { ...own, 'inspector.ending': 'complete', input_tokens: 50, cache_read_tokens: 0, output_tokens: 7 }, { ts: T(1.5) }),
    log('proxy_tool_call', { ...own, tool_use_id: 'c1', tool_name: 'shell', tool_input: '{}' }, { ts: T(1.5) })];
  const c = column(evs);
  assert.equal(calls(c).length, 2);
  assert.deepEqual([c.totals.tools, c.cells.flatMap(x => x.strays).length], [0, 0], 'nor does a tool it asked for');
  assert.deepEqual([c.totals.calls, c.totals.output], [2, 14]);
  assert.equal(c.cells.flatMap(x => x.notes).filter(n => /possibly one of these/.test(n)).length, 1);
  // Its events are no evidence about another request: neither the cell its note is in, nor the whole session.
  const relayedAt = new Set(stored(evs).filter(e => e.attrs['inspector.source'] === 'proxy').map(e => e.at));
  assert.ok(relayedAt.size === 3 && !relayedAt.has(undefined));
  assert.ok(c.cells.some(x => x.at.length));
  for (const q of [...c.cells.map(x => asked(c, 0, [x])), asked(c, 0, [], true)]) {
    const sent = [...q.after, ...[...q.calls, ...q.strays].flatMap(x => [...x.at, ...[...(x.tools ?? []), ...(x.strays ?? [])].flatMap(t => t.at)])];
    assert.deepEqual(sent.filter(a => relayedAt.has(a)), []);
    // The server reads tool results from a session's bodies itself: it is told which not to.
    assert.deepEqual([...q.apart].sort(), [...relayedAt].sort());
  }
});
