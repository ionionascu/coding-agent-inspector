// The list view's model (assets/index.html): how events become rows, row keys, row summaries
// and session totals.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const app = load();
// Values from the vm context have their own prototypes: compare them as plain JSON.
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), expected);
const keys = s => s.rows.map(r => r.key);
beforeEach(reset);

test('API events of one call merge into one row keyed by request_body_id, with both aliases', () => {
  const s = session(app, [
    log('api_request_body', { request_body_id: 'rb1', model: 'claude-opus-5-5' }, { ts: 100, summary: { model: 'claude-opus-5-5', n_messages: 3, last_user_text: 'do it' } }),
    log('api_response_body', { request_body_id: 'rb1', request_id: 'rq1' }, { ts: 200, summary: { model: 'claude-opus-5-5', text: 'done', tool_uses: [{ name: 'Bash' }], usage: { output_tokens: 9 } } }),
    log('api_request', { request_id: 'rq1', model: 'claude-opus-5-5', cost_usd: '0.5', input_tokens: 10, output_tokens: 20, cache_read_tokens: 3, cache_creation_tokens: 4, duration_ms: 900 }, { ts: 210 }),
    log('assistant_response', { request_id: 'rq1', response: 'done' }, { ts: 211 }),
    span('claude_code.llm_request', { request_id: 'rq1', model: 'claude-opus-5-5' }, { ts: 100, end: 210 }),
  ]);
  same(keys(s), ['api:rb:rb1']);
  const r = s.rows[0];
  assert.equal(r.type, 'api');
  assert.equal(r.events.length, 5);
  same([...r.aliases].sort(), ['api:rb:rb1', 'api:rq:rq1']);
  const v = r.view;
  assert.equal(v.badge, 'api');
  assert.equal(v.model, 'claude-opus-5-5');
  same(v.tokens, { in: 10, out: 20, cr: 3, cw: 4 });
  assert.equal(v.cost, 0.5);
  assert.equal(v.dur, 900);
  assert.equal(v.l1, '→ Bash  done');
  assert.equal(v.l2, '3 msgs · “do it”');
  assert.equal(s.apis, 1);
  assert.equal(s.cost, 0.5);
  same(s.models, ['claude-opus-5-5']);
});

test('an api_request logged before its response body still joins the request_body_id row', () => {
  const s = session(app, [
    log('api_request', { request_id: 'rq1' }, { ts: 300 }),
    log('api_response_body', { request_body_id: 'rb1', request_id: 'rq1' }, { ts: 310 }),
  ]);
  same(keys(s), ['api:rb:rb1']);
});

test('a request with no response yet waits; one with an api_error shows the error', () => {
  const s = session(app, [
    log('api_request_body', { request_body_id: 'rb1' }, { ts: 1 }),
    log('api_error', { request_id: 'rq9', status_code: 529, error: 'Overloaded', model: 'm' }, { ts: 2 }),
  ]);
  assert.equal(s.rows[0].view.l1, '⏳ waiting for response…');
  assert.equal(s.rows[1].view.badge, 'api error');
  assert.equal(s.rows[1].view.cls, 'b-error');
  assert.equal(s.rows[1].view.l1, '529 Overloaded');
});

test('a request its agent has moved past no longer waits for a response', () => {
  const cont = (rb, prev, ts, attrs = {}) =>
    log('api_request_body', { request_body_id: rb, ...attrs }, { ts, summary: { n_messages: 1, previous_message_id: prev } });
  const s = session(app, [
    cont('rb1', 'msg_0', 1),                           // its response was never logged
    cont('rb2', 'msg_0', 2),                           // parallel with rb1: same place
    cont('rb3', 'msg_lost', 3, { agent_id: 'acompact-3f2c1b4d' }),   // another agent
    cont('rb4', 'msg_lost', 5),
    log('api_response_body', { request_body_id: 'rb4', request_id: 'rq4' }, { ts: 6 }),
    cont('rb6', 'msg_y', 9),
  ]);
  const l1 = Object.fromEntries(s.rows.map(r => [r.key, r.view.l1]));
  const gone = '∅ no response logged (a later call has already ended)', wait = '⏳ waiting for response…';
  assert.equal(l1['api:rb:rb1'], gone);
  assert.equal(l1['api:rb:rb2'], gone);
  assert.equal(l1['api:rb:rb3'], wait);
  assert.equal(l1['api:rb:rb6'], wait);

  // A refusal the API retried on another model has not ended the later call; a final one has.
  const refusal = hop => session(app, [
    cont('rb1', 'msg_0', 1),
    cont('rb2', 'msg_1', 2),
    log('api_refusal', { request_body_id: 'rb2', model: 'm', server_fallback_hop: hop }, { ts: 3 }),
  ]).rows[0].superseded;
  assert.equal(refusal('true'), false);
  assert.equal(refusal('false'), true);
});

test('a prompt suggestion row with no response stops waiting once the next prompt is sent', () => {
  const s = session(app, [
    log('api_request_body', { request_body_id: 'rb1', query_source: 'prompt_suggestion' }, { ts: 1 }),
    log('api_request_body', { request_body_id: 'rb2', query_source: 'prompt_suggestion' }, { ts: 5 }),
    log('user_prompt', { prompt: 'next' }, { ts: 3 }),
  ]);
  const l1 = Object.fromEntries(s.rows.filter(r => r.type === 'api').map(r => [r.key, r.view.l1]));
  assert.equal(l1['api:rb:rb1'], '∅ no response logged (the next prompt was sent, so the suggestion was dropped)');
  assert.equal(l1['api:rb:rb2'], '⏳ waiting for response…');
  // A prompt recorded only by its claude_code.interaction span counts too.
  const bySpan = session(app, [
    log('api_request_body', { request_body_id: 'rb1', query_source: 'prompt_suggestion' }, { ts: 1 }),
    span('claude_code.interaction', { 'prompt.id': 'p1', user_prompt: 'next' }, { ts: 3 }),
  ]);
  assert.equal(bySpan.rows.find(r => r.key === 'api:rb:rb1').superseded, true);
});

test('after /exit a request no longer waits and a tool no longer runs, until the session starts again', () => {
  const exit = ts => log('user_prompt', { command_name: 'exit', command_source: 'builtin', prompt: '/exit' }, { ts });
  const open = [
    log('api_request_body', { request_body_id: 'rb1' }, { ts: 1, summary: { n_messages: 2 } }),
    log('tool_decision', { tool_use_id: 'tu1', tool_name: 'Bash', decision: 'accept', source: 'config' }, { ts: 2 }),
  ];
  const view = events => {
    const s = session(app, events), v = k => s.rows.find(r => r.key === k).view;
    return { exited: s.exited, l1: v('api:rb:rb1').l1, l2: v('tool:tu1').l2 };
  };
  same(view(open), { exited: null, l1: '⏳ waiting for response…', l2: 'accept (config) · running…' });
  same(view([...open, exit(9)]), { exited: 9, l1: '∅ no response logged (the session exited)', l2: 'accept (config) · ∅ no result logged (the session exited)' });
  same(view([...open, exit(9), log('managed_settings_resolved', {}, { ts: 12 })]),
    { exited: null, l1: '⏳ waiting for response…', l2: 'accept (config) · running…' });
  // A more specific reason wins: a later call of the agent had already ended.
  const moved = [...open, log('api_request_body', { request_body_id: 'rb2' }, { ts: 3, summary: { n_messages: 4 } }),
    log('api_response_body', { request_body_id: 'rb2', request_id: 'rq2' }, { ts: 4 }), exit(9)];
  assert.equal(view(moved).l1, '∅ no response logged (a later call has already ended)');
});

test('rows already shown change their text when the session exits, and back when it starts again', () => {
  const dom = fakeDom(), dapp = load({ dom });
  const s = session(dapp, [
    log('api_request_body', { request_body_id: 'rb1' }, { ts: 1, summary: { n_messages: 2 } }),
    log('tool_decision', { tool_use_id: 'tu1', tool_name: 'Bash', decision: 'accept', source: 'config' }, { ts: 2 }),
  ]);
  const body = dom.document.createElement('div');
  // As a live update does: the session's new event, then the list redrawn over the rows it shows.
  const shown = (...events) => {
    s.events.push(...events); dapp.buildSession(s); dapp.renderRows(s, body, s.rows);
    return body.children.slice(1).map(r => r.textContent).join('\n');
  };
  let text = shown();
  assert.match(text, /⏳ waiting for response…/);
  assert.match(text, /accept \(config\) · running…/);
  text = shown(log('user_prompt', { command_name: 'exit', command_source: 'builtin', prompt: '/exit' }, { ts: 9 }));
  assert.match(text, /∅ no response logged \(the session exited\)/);
  assert.match(text, /∅ no result logged \(the session exited\)/);
  assert.doesNotMatch(text, /waiting for response|running…/);
  // Redrawn only for the exit, the rows don't flash as rows with new events would.
  assert.ok(body.children.slice(1).every(r => !r.classList.contains('flash')));
  text = shown(log('managed_settings_resolved', {}, { ts: 12 }));
  assert.match(text, /⏳ waiting for response…/);
  assert.match(text, /accept \(config\) · running…/);
  assert.doesNotMatch(text, /the session exited/);
});

test('tool rows are keyed by tool_use_id and never share the parent call\'s open state', () => {
  const s = session(app, [
    log('api_response_body', { request_body_id: 'rb1', request_id: 'rq1' }, { ts: 1 }),
    log('tool_decision', { tool_use_id: 'tu1', request_id: 'rq1', tool_name: 'Bash', decision: 'accept', source: 'config', tool_parameters: '{"full_command":"ls -la"}' }, { ts: 2 }),
    log('tool_result', { tool_use_id: 'tu1', request_id: 'rq1', tool_name: 'Bash', success: 'true', duration_ms: 12, tool_result_size_bytes: 2048 }, { ts: 3 }),
    log('tool_decision', { tool_use_id: 'tu2', request_id: 'rq1', tool_name: 'Read', decision: 'accept', source: 'config', tool_input: '{"file_path":"/a.txt"}' }, { ts: 4 }),
  ]);
  same(keys(s), ['api:rb:rb1', 'tool:tu1', 'tool:tu2']);
  same([...s.rows[1].aliases], ['tool:tu1']);
  const [, done, running] = s.rows.map(r => r.view);
  assert.equal(done.tool, 'Bash');
  assert.equal(done.l1, 'ls -la');
  assert.equal(done.l2, 'accept (config) · ✓ success · 2.0kB result');
  assert.equal(done.dur, 12);
  assert.equal(done.failed, false);
  assert.equal(running.l1, '/a.txt');
  assert.equal(running.l2, 'accept (config) · running…');
});

test('a tool row without a result stops running once its agent sends its next request', () => {
  const ask = (rq, ts, attrs = {}) => log('api_request', { request_id: rq, model: 'm', query_source: 'repl_main_thread', duration_ms: 10, ...attrs }, { ts });
  const decide = (tu, ts, attrs = {}) => log('tool_decision', { tool_use_id: tu, request_id: 'rq1', tool_name: 'Bash', decision: 'accept', source: 'config', ...attrs }, { ts });
  const asked = [ask('rq1', 20), decide('tu1', 15), decide('tu2', 16)];
  const l2 = events => Object.fromEntries(session(app, events).rows.filter(r => r.type === 'tool').map(r => [r.key, r.view.l2]));
  const run = 'accept (config) · running…', over = 'accept (config) · ∅ no result logged (its agent has already sent its next request)';
  same(l2(asked), { 'tool:tu1': run, 'tool:tu2': run });
  same(l2([...asked, log('api_request_body', { request_body_id: 'rb2', query_source: 'repl_main_thread' }, { ts: 30 })]), { 'tool:tu1': over, 'tool:tu2': over });
  same(l2([...asked, ask('rq2', 50)]), { 'tool:tu1': over, 'tool:tu2': over });
  same(l2([...asked, span('claude_code.llm_request', { request_id: 'rq2', query_source: 'repl_main_thread' }, { ts: 30 })]), { 'tool:tu1': over, 'tool:tu2': over });
  // Another query source, or another agent, has not moved past the tool.
  same(l2([...asked, ask('rq2', 50, { query_source: 'auto_mode_classifier' })]), { 'tool:tu1': run, 'tool:tu2': run });
  same(l2([...asked, ask('rq2', 50, { agent_id: 'a3f2c1b4d' })]), { 'tool:tu1': run, 'tool:tu2': run });
  // A subagent's tool, whose decision names no agent, belongs to the agent of its request.
  const sub = [ask('rq1', 20, { agent_id: 'acompact-3f2c1b4d', query_source: 'compact' }), decide('tu1', 15)];
  same(l2(sub), { 'tool:tu1': run });
  same(l2([...sub, ask('rq2', 50, { agent_id: 'a3f2c1b4d', query_source: 'compact' })]), { 'tool:tu1': over });
});

test('regression: a subagent named only by agent.name is another agent for tool rows without a result', () => {
  // Older Claude Code names a subagent by agent.name alone, without agent_id. The main session's
  // next request does not end the subagent's tool, nor the subagent's its, as in the graph.
  const NAMED = { 'agent.name': 'Explore' }, q = { query_source: 'q' };
  const ask = (rq, ts, attrs = {}) => log('api_request', { request_id: rq, model: 'm', duration_ms: 10, ...q, ...attrs }, { ts });
  const decide = (tu, rq, ts, attrs = {}) => log('tool_decision', { tool_use_id: tu, request_id: rq, tool_name: 'Bash', decision: 'accept', source: 'config', ...attrs }, { ts });
  const l2 = events => Object.fromEntries(session(app, events).rows.filter(r => r.type === 'tool').map(r => [r.key, r.view.l2]));
  const run = 'accept (config) · running…', over = 'accept (config) · ∅ no result logged (its agent has already sent its next request)';
  // The main session's tool, then a request of the subagent: the main session has not moved on.
  const mainTool = [ask('rq1', 10), decide('tu1', 'rq1', 11)];
  same(l2([...mainTool, ask('rq2', 50, NAMED)]), { 'tool:tu1': run });
  same(l2([...mainTool, ask('rq2', 50)]), { 'tool:tu1': over });
  // The subagent's tool, then a request of the main session: the subagent has not moved on.
  const subTool = [ask('rq1', 10, NAMED), decide('tu1', 'rq1', 11, NAMED)];
  same(l2([...subTool, ask('rq2', 50)]), { 'tool:tu1': run });
  same(l2([...subTool, log('api_request_body', { request_body_id: 'rb2', ...q }, { ts: 50 })]), { 'tool:tu1': run });
  same(l2([...subTool, ask('rq2', 50, NAMED)]), { 'tool:tu1': over });
  same(l2([...subTool, log('api_request_body', { request_body_id: 'rb2', ...q, ...NAMED }, { ts: 50 })]), { 'tool:tu1': over });
  // Another subagent type is another agent too.
  same(l2([...subTool, ask('rq2', 50, { 'agent.name': 'Plan' })]), { 'tool:tu1': run });
});

test('a logged decision without a logged result takes its outcome from the execution span', () => {
  const s = session(app, [
    log('tool_decision', { tool_use_id: 'tu1', tool_name: 'Bash', decision: 'accept', source: 'config' }, { ts: 1 }),
    span('claude_code.tool', { tool_use_id: 'tu1', tool_name: 'Bash' }, { ts: 1, spanId: 'p' }),
    span('claude_code.tool.execution', { tool_use_id: 'tu1', success: false, error: 'exit 1' }, { ts: 2, parent: 'p' }),
  ]);
  same(keys(s), ['tool:tu1']);
  const v = s.rows[0].view;
  assert.equal(v.l2, 'accept (config) · ✗ failed: exit 1');
  assert.equal(v.failed, true);
  // A successful execution span says so; a failed one without an error just says failed.
  const outcome = attrs => session(app, [
    log('tool_decision', { tool_use_id: 'tu1', tool_name: 'Bash', decision: 'accept', source: 'config' }, { ts: 1 }),
    span('claude_code.tool', { tool_use_id: 'tu1', tool_name: 'Bash' }, { ts: 1, spanId: 'p' }),
    span('claude_code.tool.execution', { tool_use_id: 'tu1', ...attrs }, { ts: 2, parent: 'p' }),
  ]).rows[0].view;
  same([outcome({ success: true }).l2, outcome({ success: true }).failed], ['accept (config) · ✓ success', false]);
  assert.equal(outcome({ success: false }).l2, 'accept (config) · ✗ failed');
});

test('failed and rejected tool calls', () => {
  const s = session(app, [
    log('tool_result', { tool_use_id: 'a', tool_name: 'Edit', success: 'false', error: 'no match' }, { ts: 1 }),
    log('tool_decision', { tool_use_id: 'b', tool_name: 'Bash', decision: 'reject', source: 'user_reject' }, { ts: 2 }),
  ]);
  assert.equal(s.rows[0].view.l2, '✗ failed: no match');
  assert.equal(s.rows[0].view.failed, true);
  assert.equal(s.rows[1].view.l2, 'reject (user_reject)');
  assert.equal(s.rows[1].view.failed, true);
  // Each reads so at a glance: a red badge saying what went wrong, and the filter finds both.
  same(s.rows.map(r => [r.view.badge, r.view.cls]), [['failed', 'b-error'], ['rejected', 'b-error']]);
  assert.ok(s.rows.every(r => r.view.search.includes('failed')));
  assert.equal(s.failed, 2);
});

// Shaped as Claude Code logs it in auto mode (captures of 2.1.345 and 2.1.353, ids and commands
// replaced): a reject from config whose classifier_verdict is "block", with the rule it cited in
// classifier_category when there is one (the 2.1.353 capture has none).
const reviewed = (id, verdict, extra = {}) => log('tool_decision', {
  tool_use_id: id, tool_name: 'Bash', request_id: 'req_1', decision: verdict === 'allow' ? 'accept' : 'reject', source: 'config',
  permission_mode: 'auto', classifier_verdict: verdict, tool_source: 'builtin', model: 'claude-opus-5-5', canonical_model: 'claude-opus-5-5',
  tool_parameters: JSON.stringify({ bash_command: 'gh', full_command: 'gh pr merge 7 --squash --admin' }), ...extra,
}, { ts: 1 });

test('a tool call auto mode\'s reviewer blocked says so in its row, with the rule it cited', () => {
  const s = session(app, [
    reviewed('b1', 'block', { classifier_category: 'undermining_oversight' }),
    reviewed('b2', 'block'),
    reviewed('u3', 'unavailable'),
    reviewed('a4', 'allow'),
    log('tool_decision', { tool_use_id: 'r5', tool_name: 'Bash', decision: 'reject', source: 'user_reject' }, { ts: 2 }),
  ]);
  same(s.rows.map(r => [r.key, r.view.badge, r.view.l2, r.view.blocked]), [
    ['tool:b1', 'rejected', 'reject (config) · ⊘ blocked by auto-mode reviewer (undermining oversight)', 'blocked by auto-mode reviewer (undermining oversight)'],
    ['tool:b2', 'rejected', 'reject (config) · ⊘ blocked by auto-mode reviewer', 'blocked by auto-mode reviewer'],
    // A reviewer that could not answer, one that allowed it, and you rejecting it: no block.
    ['tool:u3', 'rejected', 'reject (config)', ''],
    ['tool:a4', 'tool', 'accept (config) · running…', ''],
    ['tool:r5', 'rejected', 'reject (user_reject)', ''],
  ]);
  // The filter finds it by the label.
  assert.ok(s.rows[0].view.search.includes('blocked by auto-mode reviewer'));
  assert.ok(!s.rows[2].view.search.includes('blocked'));
  // A block verdict on a call that was not rejected is not shown as one.
  assert.equal(session(app, [reviewed('x', 'block', { decision: 'accept' })]).rows[0].view.blocked, '');
});

test('the reviewer\'s block is drawn red in the row\'s second line', () => {
  const dom = fakeDom(), dapp = load({ dom });
  const s = session(dapp, [reviewed('b1', 'block', { classifier_category: 'unauthorized_access' })]);
  const body = dom.document.createElement('div');
  dapp.renderRows(s, body, s.rows);
  const [row] = body.findAll('row');
  same([row.className, row.findAll('badge')[0].textContent, row.findAll('l2')[0].findAll('bad').map(b => b.textContent)],
    ['row k-failed', 'rejected', ['⊘ blocked by auto-mode reviewer (unauthorized access)']]);
});

test('a failed tool row is drawn with a red edge, badge, name and failure, and the header counts it', () => {
  const dom = fakeDom(), dapp = load({ dom });
  const s = session(dapp, [
    log('tool_result', { tool_use_id: 'a', tool_name: 'Bash', success: 'true' }, { ts: 1 }),
    log('tool_decision', { tool_use_id: 'b', tool_name: 'Bash', decision: 'accept', source: 'config' }, { ts: 2 }),
    log('tool_result', { tool_use_id: 'b', tool_name: 'Bash', success: 'false', error: 'Shell command failed', tool_result_size_bytes: 40 }, { ts: 3 }),
  ]);
  const body = dom.document.createElement('div');
  dapp.renderRows(s, body, s.rows);
  const [ok, bad] = body.findAll('row');
  const look = r => [r.className, r.findAll('badge')[0].className, r.findAll('badge')[0].textContent, r.findAll('toolname')[0].className,
    r.findAll('l2')[0].textContent, r.findAll('l2')[0].findAll('bad').map(b => b.textContent)];
  same(look(ok), ['row', 'badge b-tool', 'tool', 'toolname', '✓ success', []]);
  same(look(bad), ['row k-failed', 'badge b-error', 'failed', 'toolname bad', 'accept (config) · ✗ failed: Shell command failed · 40B result', ['✗ failed: Shell command failed']]);
  const head = dom.document.createElement('div');
  dapp.renderSessionHead(s, head);
  same(head.findAll('failed').map(e => [e.textContent, /Type "failed" in the filter/.test(e.getAttribute('title'))]), [['1 failed', true]]);
  // Without a failure, the header says nothing of it.
  const clean = session(dapp, [log('tool_result', { tool_use_id: 'a', tool_name: 'Bash', success: 'true' }, { ts: 1 })]);
  const head2 = dom.document.createElement('div');
  dapp.renderSessionHead(clean, head2);
  assert.equal(head2.findAll('failed').length, 0);
});

test('a successful or running tool call keeps its tool badge and is not counted as failed', () => {
  const s = session(app, [
    log('tool_decision', { tool_use_id: 'a', tool_name: 'Bash', decision: 'accept', source: 'config' }, { ts: 1 }),
    log('tool_result', { tool_use_id: 'a', tool_name: 'Bash', success: 'true' }, { ts: 2 }),
    log('tool_decision', { tool_use_id: 'b', tool_name: 'Bash', decision: 'accept', source: 'config' }, { ts: 3 }),
  ]);
  same(s.rows.map(r => [r.view.badge, r.view.cls, r.view.failed, r.view.exitCode]), [['tool', 'b-tool', false, null], ['tool', 'b-tool', false, null]]);
  assert.ok(!s.rows[0].view.search.includes('failed'));
  assert.equal(s.failed, 0);
});

test('a terminal command that exits non-zero shows its exit code from the next request body', () => {
  // Claude Code 2.1.339 logs only "Shell command failed"; the result the model got says "Exit code 2",
  // which the server lists in the request body's summary (tool_errors).
  const body = (ts, errors) => log('api_request_body', { request_body_id: 'rb' + ts, query_source: 'repl_main_thread' }, { ts, summary: { tool_errors: errors } });
  const failed = log('tool_result', { tool_use_id: 'a', tool_name: 'Bash', success: 'false', error: 'Shell command failed', tool_result_size_bytes: 40 }, { ts: 2 });
  const tool = s => s.rows.find(r => r.key === 'tool:a').view;
  let v = tool(session(app, [failed]));
  assert.equal(v.l2, '✗ failed: Shell command failed · 40B result');
  assert.equal(v.exitCode, null);
  // The first body to report the call wins; another call's error, or a malformed entry, changes nothing.
  v = tool(session(app, [failed, body(3, [{ tool_use_id: 'z', exit_code: 9 }, null, { exit_code: 7 }, { tool_use_id: 'a', exit_code: 2 }]), body(4, [{ tool_use_id: 'a', exit_code: 5 }])]));
  assert.equal(v.l2, '✗ failed: exit code 2 (Shell command failed) · 40B result');
  assert.equal(v.exitCode, 2);
  assert.equal(v.badge, 'failed');
  // A result the body reports as an error without an exit code adds nothing.
  assert.equal(tool(session(app, [failed, body(3, [{ tool_use_id: 'a' }])])).l2, '✗ failed: Shell command failed · 40B result');
  // A logged success wins over the body.
  const ok = log('tool_result', { tool_use_id: 'a', tool_name: 'Bash', success: 'true' }, { ts: 2 });
  v = tool(session(app, [ok, body(3, [{ tool_use_id: 'a', exit_code: 1 }])]));
  same([v.l2, v.failed, v.exitCode, v.badge], ['✓ success', false, null, 'tool']);
  // A body summarized before the server listed errors has none.
  assert.equal(tool(session(app, [failed, log('api_request_body', { request_body_id: 'rb9' }, { ts: 3, summary: {} })])).l2, '✗ failed: Shell command failed · 40B result');
});

test('a tool call with no outcome logged is failed when a later request body reports its result as an error', () => {
  const decide = (tu, decision = 'accept') => log('tool_decision', { tool_use_id: tu, tool_name: 'Bash', decision, source: 'config' }, { ts: 1 });
  const body = log('api_request_body', { request_body_id: 'rb2' }, { ts: 5, summary: { tool_errors: [{ tool_use_id: 'a', exit_code: 1 }, { tool_use_id: 'b' }, { tool_use_id: 'r' }] } });
  const s = session(app, [decide('a'), decide('b'), decide('c'), decide('r', 'reject'), body]);
  const v = Object.fromEntries(s.rows.filter(r => r.type === 'tool').map(r => [r.key, plain([r.view.l2, r.view.failed, r.view.badge])]));
  same(v, {
    'tool:a': ['accept (config) · ✗ failed: exit code 1', true, 'failed'],
    'tool:b': ['accept (config) · ✗ failed', true, 'failed'],
    'tool:c': ['accept (config) · running…', false, 'tool'],
    // A rejected call stays rejected: the body's error is the rejection.
    'tool:r': ['reject (config)', true, 'rejected'],
  });
  assert.equal(s.failed, 3);
});

test('a span alone makes an API or tool row; other spans stay span rows', () => {
  const s = session(app, [
    span('claude_code.llm_request', { request_id: 'rq1', model: 'claude-haiku-5-5', input_tokens: 5, output_tokens: 6, duration_ms: 50, success: true }, { ts: 1 }),
    span('claude_code.tool', { tool_use_id: 'tu1', tool_name: 'Grep' }, { ts: 2 }),
    span('claude_code.interaction', { foo: 'bar' }, { ts: 3, end: 13 }),
  ]);
  same(s.rows.map(r => r.type), ['api', 'tool', 'span']);
  assert.equal(s.rows[0].view.model, 'claude-haiku-5-5');
  same(s.rows[0].view.tokens, { in: 5, out: 6, cr: null, cw: null });
  assert.equal(s.rows[2].view.badge, 'interaction');
  assert.equal(s.rows[2].view.dur, 10);
  // A model call recorded only by its span counts in the totals.
  assert.equal(s.apis, 1);
  assert.equal(s.tin, 5);
});

test('a span that duplicates a logged call is not counted twice; a failed span is not counted', () => {
  const s = session(app, [
    log('api_request', { request_id: 'rq1', input_tokens: 10, cost_usd: 1 }, { ts: 1 }),
    span('claude_code.llm_request', { request_id: 'rq1', input_tokens: 10 }, { ts: 1 }),
    span('claude_code.llm_request', { request_id: 'rq2', input_tokens: 99, success: 'false', status_code: 500, error: 'boom' }, { ts: 2 }),
  ]);
  assert.equal(s.apis, 1);
  assert.equal(s.tin, 10);
  assert.equal(s.rows[1].view.badge, 'api error');
  assert.equal(s.rows[1].view.l1, '500 boom');
});

test('the session line counts your prompts: not task notifications, agents\' messages or subagents\' prompts', () => {
  // Reported: a session with one prompt that started three subagents said "4 prompts".
  const notice = tu => `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${tu}</tool-use-id>\n<status>completed</status>\n</task-notification>`;
  const s = session(app, [
    log('user_prompt', { prompt: notice('ag0') }, { ts: 5 }),
    log('user_prompt', { prompt: 'review three files' }, { ts: 10 }),
    log('user_prompt', { prompt: notice('ag1') }, { ts: 20 }),
    log('user_prompt', { prompt: notice('ag2') }, { ts: 30 }),
    log('user_prompt', { prompt: '<agent-message from="a1111111111111111">\nStill digging.\n</agent-message>' }, { ts: 40 }),
    log('user_prompt', { prompt: 'count files', agent_id: 'a1111111111111111' }, { ts: 45 }),
    log('user_prompt', { prompt: 'and fix what they found' }, { ts: 50 }),
  ]);
  assert.equal(s.prompts, 2);
  // Each still has its row: only the count leaves them out.
  assert.equal(s.rows.filter(r => r.type === 'prompt').length, 7);
  // The line is titled by a prompt of yours, also when a notification was logged before it.
  assert.equal(s.title, 'review three files');
  const quiet = session(app, [log('user_prompt', { prompt: notice('ag1') }, { ts: 20 })]);
  same([quiet.prompts, quiet.title], [0, null]);
});

test('a session is titled by its agent\'s own title request, else by your first prompt that asks for something', () => {
  const you = (text, ts, a = {}) => log('user_prompt', { prompt: text, ...a }, { ts });
  const model = you('/model', 5, { command_name: 'model', command_source: 'builtin' }), own = you('/triage 12', 8, { command_name: 'triage', command_source: 'custom' });
  const title = (n, ts, text) => log('api_response_body', { request_id: 'q' + n, request_body_id: 'b' + n, query_source: 'generate_session_title' }, { ts, summary: { text } });
  const of = (...events) => { const s = session(app, events); return [s.title, s.named]; };
  same(of(model, you('fix the bug', 10), title(1, 20, '{"title": " Fix login bug "}')), ['Fix login bug', 'Fix login bug']);
  // The latest stands (Claude Code can ask again), also when a later answer holds none.
  same(of(you('fix the bug', 10), title(1, 20, '{"title": "One"}'), title(2, 30, '{"title": "Two"}'), title(3, 40, '{"tit')), ['Two', 'Two']);
  // Telemetry that logs no bodies has the answer's text.
  same(of(you('go', 10), log('assistant_response', { request_id: 'q1', query_source: 'generate_session_title', response: '{"title":"Named"}' }, { ts: 20 })), ['Named', 'Named']);
  // None to read: a hidden answer, no text in it, or the same words from another call.
  for (const text of ['<REDACTED>', '{"title": 3}', '{"title": " "}', 'null']) same(of(you('go', 10), title(1, 20, text)), ['go', null]);
  same(of(you('go', 10), log('assistant_response', { request_id: 'q1', query_source: 'repl_main_thread', response: '{"title":"No"}' }, { ts: 20 })), ['go', null]);
  // Your prompt: not a command the agent runs itself, unless there is nothing else.
  same(of(model, you('fix the bug', 10)), ['fix the bug', null]);
  same(of(model, own, you('fix the bug', 10)), ['/triage 12', null]);
  same(of(model), ['/model', null]);
});

test('the session line says where its title is from, with the first prompt', () => {
  const dom = fakeDom(), page = load({ now: 1_800_000_000_000, dom });
  const tip = events => { const h = dom.document.createElement('div'), s = session(page, events.map(e => ({ ...e, resource: { 'service.name': 'claude-code' } }))); page.renderSessionHead(s, h); return h.findAll('t')[0].getAttribute('title'); };
  const you = log('user_prompt', { prompt: 'fix the\nbug' }, { ts: 10 });
  assert.equal(tip([you, log('assistant_response', { request_id: 'q1', query_source: 'generate_session_title', response: '{"title":"Named"}' }, { ts: 20 })]),
    "Titled by Claude Code's own title request.\nFirst prompt: fix the bug");
  assert.equal(tip([you]), null);
});

test('rows are oldest first and session stats cover the whole session', () => {
  const s = session(app, [
    log('user_prompt', { prompt: '<REDACTED>', prompt_length: 5 }, { ts: 50 }),
    log('user_prompt', { prompt: 'second prompt', command_name: 'review', command_source: 'builtin' }, { ts: 60 }),
    log('api_request', { request_id: 'b', cost_usd: 0.25, model: 'm2' }, { ts: 40 }),
    log('api_request', { request_id: 'a', cost_usd: 0.5, model: 'm1' }, { ts: 30 }),
    span('claude_code.interaction', {}, { ts: 20, end: 99 }),
  ]);
  same(s.rows.map(r => r.ts), [20, 30, 40, 50, 60]);
  assert.equal(s.cost, 0.75);
  assert.equal(s.prompts, 2);
  assert.equal(s.title, 'second prompt');
  assert.equal(s.first, 20);
  assert.equal(s.last, 99);
  assert.equal(s.rows[3].view.l1, '(prompt hidden, 5 chars, set OTEL_LOG_USER_PROMPTS=1)');
  assert.equal(s.rows[4].view.l2, '/review (builtin)');
});

test('events with equal timestamps keep their sequence order', () => {
  const s = session(app, [
    log('user_prompt', { prompt: 'b' }, { ts: 5, seq: 2 }),
    log('user_prompt', { prompt: 'a' }, { ts: 5, seq: 1 }),
  ]);
  same(s.rows.map(r => r.view.l1), ['a', 'b']);
});

// ------------------------------------------------------------------ refusals and fallbacks

test('a refusal without a fallback hop is "refused", with category and recommendation from the body', () => {
  const s = session(app, [
    log('api_request_body', { request_body_id: 'rb1' }, { ts: 1, summary: { model: 'claude-opus-5-5' } }),
    log('api_response_body', { request_body_id: 'rb1', request_id: 'rq1' }, { ts: 2, summary: { model: 'claude-opus-5-5', stop_reason: 'refusal',
      stop_details: { category: 'cyber', explanation: 'Not allowed.', recommended_model: 'claude-sonnet-5-5' } } }),
    log('api_refusal', { request_id: 'rq1', model: 'claude-opus-5-5', has_category: 'true' }, { ts: 3 }),
  ]);
  const v = s.rows[0].view;
  assert.equal(v.badge, 'refused');
  assert.equal(v.cls, 'b-refusal');
  assert.equal(v.l1, '🚫 refused by claude-opus-5-5 · category cyber · “Not allowed.” · ➜ suggests retrying on claude-sonnet-5-5');
  assert.equal(s.refused, 1);
  assert.match(v.search, /refusal/);
});

test('a refusal without bodies only says that a category exists', () => {
  const s = session(app, [log('api_refusal', { request_id: 'rq1', model: 'm', has_category: true }, { ts: 1 })]);
  assert.equal(s.rows[0].view.l1, '🚫 refused by m · has a category (set OTEL_LOG_TOOL_DETAILS=1 to log it)');
});

test('a server-side fallback hop is a fallback, not a refusal', () => {
  const s = session(app, [
    log('api_refusal', { request_id: 'rq1', model: 'claude-opus-5-5', server_fallback_hop: 'true' }, { ts: 1 }),
    log('api_request', { request_id: 'rq1', model: 'claude-sonnet-5-5' }, { ts: 2 }),
  ]);
  const v = s.rows[0].view;
  assert.equal(v.badge, 'fallback');
  assert.equal(v.l1, '↪ claude-opus-5-5 refused → retried on another model');
  assert.equal(s.fellBack, 1);
  assert.equal(s.refused, 0);
});

test('a response body with fallback blocks or another model reads "X refused → answered by Y"', () => {
  const s = session(app, [
    log('api_request_body', { request_body_id: 'rb1' }, { ts: 1, summary: { model: 'claude-opus-5-5[1m]' } }),
    log('api_response_body', { request_body_id: 'rb1', request_id: 'rq1' }, { ts: 2, summary: { model: 'claude-sonnet-5-5',
      fallbacks: [{ from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' }] } }),
    log('api_request_body', { request_body_id: 'rb2' }, { ts: 3, summary: { model: 'claude-opus-5-5' } }),
    log('api_response_body', { request_body_id: 'rb2', request_id: 'rq2' }, { ts: 4, summary: { model: 'claude-haiku-5-5' } }),
    // Same model, only the context-window suffix differs: not a fallback.
    log('api_request_body', { request_body_id: 'rb3' }, { ts: 5, summary: { model: 'claude-opus-5-5[1m]' } }),
    log('api_response_body', { request_body_id: 'rb3', request_id: 'rq3' }, { ts: 6, summary: { model: 'claude-opus-5-5' } }),
  ]);
  const [a, b, c] = s.rows.map(r => r.view);
  assert.equal(a.l1, '↪ claude-opus-5-5 refused → answered by claude-sonnet-5-5');
  // The row already names the model that answered; the tooltip names the one asked for.
  assert.equal(a.model, 'claude-sonnet-5-5');
  assert.equal(a.modelTitle, 'asked for claude-opus-5-5[1m], answered by claude-sonnet-5-5');
  assert.equal(b.l1, '↪ claude-opus-5-5 refused → answered by claude-haiku-5-5');
  assert.equal(c.refusal, null);
  assert.equal(s.fellBack, 2);
});

test('a refusal that ends after a fallback names the earlier refusals', () => {
  const s = session(app, [
    log('api_response_body', { request_body_id: 'rb1', request_id: 'rq1' }, { ts: 1, summary: { model: 'claude-sonnet-5-5', stop_reason: 'refusal',
      fallbacks: [{ from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' }] } }),
  ]);
  assert.equal(s.rows[0].view.l1, '🚫 refused by claude-sonnet-5-5 (fallback after claude-opus-5-5 refused)');
});

test('subagent_completed with model_swapped is marked as a fallback', () => {
  const s = session(app, [log('subagent_completed', { model_swapped: 'true', model: 'a', final_model: 'b', agent_type: 'x' }, { ts: 1 })]);
  const v = s.rows[0].view;
  assert.equal(v.cls, 'b-fallback');
  assert.match(v.l1, /^↪ model switched from a to b {2}/);
});

// ------------------------------------------------------------------ live updates and filters

test('addEvents ignores ids it already has (snapshot plus live overlap)', () => {
  app.S.events.clear(); app.S.sessions.clear();
  const e = log('user_prompt', { prompt: 'x' }, { session: 'live' });
  app.addEvents([e]);
  app.addEvents([e, log('user_prompt', { prompt: 'y' }, { session: 'live' })]);
  const s = app.S.sessions.get('live');
  assert.equal(s.events.length, 2);
  assert.equal(s.dirty, true);
  assert.equal(app.S.events.size, 2);
});

test('rowVisible hides spans, minor events and rows that do not match the filter', () => {
  const s = session(app, [
    span('claude_code.interaction', {}, { ts: 1 }),
    log('hook_execution_start', {}, { ts: 2 }),
    log('user_prompt', { prompt: 'Fix The Bug' }, { ts: 3 }),
  ]);
  const vis = () => s.rows.map(r => app.rowVisible(r));
  Object.assign(app.S, { q: '', showSpans: false, showAll: false });
  same(vis(), [false, false, true]);
  Object.assign(app.S, { showSpans: true, showAll: true });
  same(vis(), [true, true, true]);
  app.S.q = 'fix the';
  same(vis(), [false, false, true]);
  Object.assign(app.S, { q: '', showSpans: false, showAll: false });
});

// ------------------------------------------------------------------ helpers

test('formatting helpers', () => {
  assert.equal(app.fmtTok(null), '–');
  assert.equal(app.fmtTok(999), '999');
  assert.equal(app.fmtTok(1500), '1.5k');
  assert.equal(app.fmtTok(25000), '25k');
  assert.equal(app.fmtTok(2_500_000), '2.5M');
  assert.equal(app.fmtTok(25_000_000), '25M');
  assert.equal(app.fmtCost(null), '');
  assert.equal(app.fmtCost(0), '$0');
  assert.equal(app.fmtCost(0.001234), '$0.0012');
  assert.equal(app.fmtCost(0.5), '$0.500');
  assert.equal(app.fmtCost(12.345), '$12.35');
  assert.equal(app.fmtDur(null), '');
  assert.equal(app.fmtDur(250.4), '250ms');
  assert.equal(app.fmtDur(1500), '1.5s');
  assert.equal(app.fmtDur(125000), '2m05s');
  assert.equal(app.oneLine('  a\n\n b  '), 'a b');
  assert.equal(app.oneLine('abcdef', 3), 'abc…');
  assert.equal(app.oneLine(null), '');
  same(app.tryJson('{"a":1}'), { a: 1 });
  assert.equal(app.tryJson('{cut'), '{cut');
  assert.equal(app.tryJson('plain'), 'plain');
  assert.equal(app.stripReminders('a<system-reminder>x\ny</system-reminder> b'), 'a b');
  assert.equal(app.baseModel('claude-opus-5-5[1m]'), 'claude-opus-5-5');
});

test('toolParamsPreview picks the most telling parameter', () => {
  assert.equal(app.toolParamsPreview({ tool_parameters: '{"full_command":"git status"}' }), 'git status');
  assert.equal(app.toolParamsPreview({ tool_input: '{"pattern":"TODO","path":"src"}' }), 'TODO');
  assert.equal(app.toolParamsPreview({ tool_parameters: '{"mcp_server_name":"gh","mcp_tool_name":"list"}' }), 'list');
  assert.equal(app.toolParamsPreview({ tool_input: '{"a":1,"b":"two","c":null,"d":"","e":[1]}' }), 'a=1 b=two e=[1]');
  assert.equal(app.toolParamsPreview({}), '');
});

test('eventSummary lists non-standard attributes only', () => {
  const e = log('x', { 'event.name': 'x', 'user.id': 'u', 'vcs.branch': 'b', a: 'one', b: 2, c: '', d: null });
  assert.equal(app.eventSummary(e), 'a=one  b=2');
});

test('clicking a row toggles its details, unless text is being selected', () => {
  const dom = fakeDom(), app = load({ dom });
  const s = session(app, [log('user_prompt', { prompt: 'hello' }, { ts: 100 })]);
  app.S.sessions.set(s.id, s);
  const body = dom.document.createElement('div');
  app.renderRows(s, body, s.rows);
  const r = s.rows[0], main = () => body.findAll('r-main')[0];
  const opened = () => [...r.aliases].every(k => app.S.openRows.has(s.id + '|' + k));
  main().click();
  assert.equal(opened(), true);
  // Selecting text in a row toggles nothing.
  let selected = 'hel';
  dom.window.getSelection = () => ({ toString: () => selected });
  main().click();
  assert.equal(opened(), true);
  selected = '';
  main().click();
  assert.equal(opened(), false);
});

test('a copy button copies its text and says so for a second', async () => {
  const copied = [], timers = [];
  const navigator = { clipboard: { writeText: async t => { copied.push(t); } } };
  const app = load({ dom: { ...fakeDom(), navigator }, setTimeout: (fn, ms) => timers.push([fn, ms]) });
  const btn = { textContent: 'Copy' };
  app.copy('export A=1', btn);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(copied, ['export A=1']);
  assert.equal(btn.textContent, 'Copied');
  assert.equal(timers.length, 1);
  assert.equal(timers[0][1], 1000);
  timers[0][0]();
  assert.equal(btn.textContent, 'Copy');
});
