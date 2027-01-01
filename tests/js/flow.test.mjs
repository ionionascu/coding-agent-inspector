// The flow view (assets/flow.js): the session as a vertical block diagram. Its three stages are
// tested apart: build (which blocks, merged how, side by side when), layout (where they go, and
// the lines and join circles between them) and render (the page's elements, which never scroll).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const app = load({ now: NOW });
const { Flow } = app;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (actual, expected) => assert.deepStrictEqual(plain(actual), expected);
const T = s => NOW - 60_000 + s * 1000;   // recent: within the running window
beforeEach(reset);

const X = 'a1111111111111111', Y = 'a2222222222222222';
const OPUS = 'claude-opus-5-5', HAIKU = 'claude-haiku-5-5';

// ------------------------------------------------------------------ event builders
const prompt = (s, text, extra = {}) => log('user_prompt', { prompt: text, ...extra }, { ts: T(s) });
// A model call that ended at `s` after `dur` seconds.
const call = (s, rq, { dur = 1, model = OPUS, q = 'repl_main_thread', agent, ...attrs } = {}) =>
  log('api_request', { request_id: rq, model, duration_ms: dur * 1000, query_source: q, ...(agent ? { agent_id: agent } : {}), ...attrs }, { ts: T(s) });
// A tool call, decided at `from` and ended at `to` (no result when `to` is null).
const tool = (from, to, id, name, params, { rq, agent, ok = true, input } = {}) => {
  const base = { tool_use_id: id, tool_name: name, ...(rq ? { request_id: rq } : {}), ...(agent ? { agent_id: agent } : {}) };
  const evs = [log('tool_decision', { ...base, decision: 'accept', tool_parameters: JSON.stringify(params), ...(input ? { tool_input: JSON.stringify(input) } : {}) }, { ts: T(from) })];
  if (to != null) evs.push(log('tool_result', { ...base, success: String(ok), duration_ms: (to - from) * 1000, ...(input ? { tool_input: JSON.stringify(input) } : {}) }, { ts: T(to) }));
  return evs;
};
const agentCall = (from, to, id, input, rq) => tool(from, to, id, 'Agent', {}, { rq, input: { subagent_type: 'Explore', description: 'look around', prompt: 'Investigate the flaky test', ...input } });

// ------------------------------------------------------------------ tree helpers
const flow = (events, opts) => Flow.build(session(app, events), opts);
// The tree as text: a block as "kind:title", a parallel group as [branch | branch], a wait as "…".
function shape(node) {
  if (node.type === 'block') return `${node.kind}${node.items.length > 1 ? '×' + node.items.length : ''}`;
  if (node.type === 'wait') return '…';
  if (node.type === 'seq') return node.items.map(shape).join(' > ');
  return `[${node.branches.map(shape).join(' | ')}]`;
}
function blocks(node, out = []) {
  if (node.type === 'block') out.push(node);
  else if (node.type === 'seq') node.items.forEach(x => blocks(x, out));
  else if (node.type === 'par') node.branches.forEach(b => blocks(b, out));
  return out;
}
const find = (m, id) => blocks(m.root).find(b => b.id === id);

// ------------------------------------------------------------------ build: the main lane

test('a session reads top to bottom: prompt, thinking, action, thinking, end', () => {
  const m = flow([
    prompt(0, 'Fix the flaky test'),
    call(3, 'r1', { dur: 2, input_tokens: 100, cache_read_tokens: 50, output_tokens: 20, cost_usd: 0.25 }),
    ...tool(4, 5, 'u1', 'Edit', { file_path: '/src/a.rs' }, { rq: 'r1' }),
    call(7, 'r2'),
    prompt(9, '/exit', { command_name: 'exit', command_source: 'builtin' }),
  ]);
  assert.equal(shape(m.root), 'prompt > model > tool > model > end');
  const [p, m1, t, , end] = blocks(m.root);
  assert.equal(p.view.title, 'You');
  assert.equal(p.view.text, 'Fix the flaky test');
  assert.equal(m1.view.chip, 'thinking');
  assert.equal(m1.view.title, 'Claude Code · Opus 5.5');
  assert.equal(m1.view.text, '→ Edit');   // no response body: the tool calls that named the request
  assert.equal(m1.view.foot, '1 call · 150 in / 20 out · $0.250 · 2.0s');
  assert.equal(t.view.chip, 'action');
  assert.equal(t.view.title, 'Write / edit files');
  assert.equal(t.view.text, '/src/a.rs');
  assert.equal(end.view.title, 'Session ended');
  assert.equal(end.view.text, '/exit');
  assert.equal(m.steps, 5);
  assert.equal(m.blocks, 5);
});

test('a model block shows the response text, else the tools its response asked for', () => {
  const m = flow([
    prompt(0, 'hi'),
    log('api_response_body', { request_id: 'r1', request_body_id: 'b1' }, { ts: T(2), summary: { text: 'All tests pass now.', tool_uses: [] } }),
    call(2, 'r1'),
  ]);
  assert.equal(blocks(m.root)[1].view.text, 'All tests pass now.');
  // The call's id is its request body's: the same while it was in flight (see below).
  assert.equal(blocks(m.root)[1].id, 'm:b1');
});

test('turns of the loop that do the same merge: thinking ×3 → terminal ×3, then the different steps', () => {
  const m = flow([
    prompt(0, 'go'),
    call(2, 'r1'), ...tool(3, 4, 'b1', 'Bash', { full_command: 'cargo build' }, { rq: 'r1' }),
    call(6, 'r2'), ...tool(7, 8, 'b2', 'Bash', { full_command: 'cargo test' }, { rq: 'r2' }),
    call(10, 'r3'), ...tool(11, 12, 'b3', 'Bash', { full_command: 'git status' }, { rq: 'r3' }),
    call(14, 'r4'), ...tool(15, 16, 'w1', 'Write', { file_path: '/src/lib.rs' }, { rq: 'r4' }),
    call(18, 'r5'),
  ]);
  assert.equal(shape(m.root), 'prompt > model×3 > tool×3 > model > tool > model');
  const [, think, term] = blocks(m.root);
  assert.equal(think.view.badge, '×3');
  assert.equal(think.view.text, '→ Bash ×3 · over 3 responses');
  assert.equal(term.view.title, 'Terminal');
  assert.equal(term.view.text, 'cargo build · cargo test · git status');
  assert.equal(term.view.foot, '3 calls · 3.0s');
  assert.equal(term.view.detail.length, 3);
  assert.match(term.view.detail[0], /✓ Bash: cargo build$/);
  // A merged block keeps the id of its first step, so it stays open as steps join it.
  assert.equal(think.id, 'm:r1');
  assert.equal(term.id, 't:b1');
});

test('steps of one kind in a row merge; steps of different kinds do not', () => {
  const m = flow([
    prompt(0, 'go'),
    call(2, 'r1'),
    // No request logged for them: calls one response asked for together would stand in a frame.
    ...tool(3, 4, 'g1', 'Grep', { pattern: 'x' }),
    ...tool(5, 6, 'g2', 'Glob', { pattern: '*.rs' }),
    ...tool(7, 8, 'r', 'Read', { file_path: '/a/b/c.rs' }),
  ]);
  assert.equal(shape(m.root), 'prompt > model > tool×2 > tool');
  assert.equal(blocks(m.root)[2].view.title, 'Search files');
  // Files are named by their last part when merged, in full alone.
  assert.equal(blocks(m.root)[3].view.text, '/a/b/c.rs');
});

test('only the files the agent read or wrote with its own tools: none guessed from a command', () => {
  const m = flow([prompt(0, 'go'), call(2, 'r1'), ...tool(3, 4, 'b1', 'Bash', { full_command: 'cat a.txt > b.txt' }, { rq: 'r1' })]);
  assert.deepEqual(plain(blocks(m.root).map(b => b.view.title)), ['You', 'Claude Code · Opus 5.5', 'Terminal']);
});

test('prompts that are not yours or that end the session are not prompt blocks', () => {
  const m = flow([
    prompt(0, 'go'),
    call(2, 'r1'),
    prompt(3, '<task-notification><tool-use-id>zz</tool-use-id><status>completed</status></task-notification>'),
    prompt(4, '/clear', { command_name: 'clear', command_source: 'builtin' }),
    call(6, 'r2'),   // logged after the /clear: the session did not end there
  ]);
  assert.equal(shape(m.root), 'prompt > model×2');
});

test('a hidden prompt says how to log it; a slash command names itself', () => {
  const m = flow([log('user_prompt', { prompt: '<REDACTED>', prompt_length: 42 }, { ts: T(0) }), prompt(2, '/model opus', { command_name: 'model' })]);
  const [a, b] = blocks(m.root);
  assert.equal(a.view.text, '(prompt hidden, 42 chars: set OTEL_LOG_USER_PROMPTS=1)');
  assert.equal(b.view.title, 'You · /model');
  const more = flow([log('user_prompt', { prompt: '<REDACTED>' }, { ts: T(0) }), prompt(2, '<system-reminder>only this</system-reminder>')]);
  assert.match(blocks(more.root)[0].view.text, /^\(prompt hidden, \? chars/);
  assert.equal(blocks(more.root)[1].view.text, '<system-reminder>only this</system-reminder>');
});

test('a question to you is a block of its own, with the question', () => {
  const m = flow([
    prompt(0, 'plan it'), call(2, 'r1'),
    ...tool(3, 9, 'q1', 'AskUserQuestion', {}, { input: { questions: [{ question: 'Which database?' }, { question: 'Keep the cache?' }] } }),
    ...tool(10, 11, 'q2', 'ExitPlanMode', {}, { input: { plan: 'Step 1: migrate' } }),
  ]);
  assert.equal(shape(m.root), 'prompt > model > ask > ask');
  const [, , q, plan] = blocks(m.root);
  assert.equal(q.view.title, 'Question to you');
  assert.equal(q.view.text, 'Which database? · Keep the cache?');
  assert.equal(q.view.foot, 'answered');
  assert.equal(plan.view.title, 'Plan for your approval');
  assert.equal(plan.view.text, 'Step 1: migrate');
  // Input cut off (it no longer parses), and a question that failed.
  const cut = flow([prompt(0, 'go'), call(1, 'r1'),
    log('tool_decision', { request_id: 'r1', tool_use_id: 'q1', tool_name: 'AskUserQuestion', decision: 'accept', tool_input: '{"questions":[{"question":"Deploy now?","options":[{"lab…' }, { ts: T(2) }),
    log('tool_result', { request_id: 'r1', tool_use_id: 'q1', tool_name: 'AskUserQuestion', success: 'false' }, { ts: T(3) })]);
  assert.equal(blocks(cut.root)[2].view.text, 'Deploy now?');
  assert.equal(blocks(cut.root)[2].view.foot, 'failed');
});

test('many questions at once merge past the last branch', () => {
  const qs = Array.from({ length: 5 }, (_, i) => tool(3, 6, 'q' + i, 'AskUserQuestion', {}, { rq: 'r1', input: { questions: [{ question: 'Q' + i }] } })).flat();
  const m = flow([prompt(0, 'go'), call(1, 'r1'), ...qs]);
  assert.equal(shape(m.root), 'prompt > model > [ask | ask | ask | ask×2]');
});

test('a tool call logged only by its result starts its duration before it', () => {
  const m = flow([prompt(0, 'go'), call(1, 'r1'),
    log('tool_result', { request_id: 'r1', tool_use_id: 'u1', tool_name: 'Read', success: 'true', duration_ms: 2000, tool_parameters: '{"file_path":"/a"}' }, { ts: T(6) }),
    log('tool_result', { request_id: 'r1', tool_use_id: 'u2', tool_name: 'Read', success: 'true', duration_ms: 2000, tool_parameters: '{"file_path":"/b"}' }, { ts: T(5) })]);
  // 4–6 and 3–5 overlap: side by side.
  assert.equal(shape(m.root), 'prompt > model > [tool | tool]');
});

test('a failed or rejected tool call marks its block', () => {
  const m = flow([
    prompt(0, 'go'), call(2, 'r1'),
    ...tool(3, 4, 'b1', 'Bash', { full_command: 'false' }, { ok: false }),
    ...tool(5, 6, 'b2', 'Bash', { full_command: 'true' }),
    call(8, 'r2'),
    log('tool_decision', { request_id: 'r2', tool_use_id: 'w3', tool_name: 'Write', decision: 'reject', tool_parameters: '{"file_path":"/etc/hosts"}' }, { ts: T(9) }),
  ]);
  const [, , some, , rejected] = blocks(m.root);
  assert.equal(some.view.status, 'warn');
  assert.equal(some.view.foot, '2 calls · 1 failed · 2.0s');
  assert.equal(rejected.view.status, 'failed');
  assert.equal(rejected.view.foot, '1 call · 1 rejected');
  assert.match(rejected.view.detail[0], /⊘ Write: \/etc\/hosts$/);
  // A call with no result that its agent has moved past: no mark of success or failure.
  const lost = flow([prompt(0, 'go'), call(1, 'r1'), ...tool(2, null, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r1' }), call(5, 'r2')]);
  assert.match(blocks(lost.root)[2].view.detail[0], / · Bash: ls$/);
});

test('a tool call auto mode\'s reviewer blocked says so in its block', () => {
  // Shaped as Claude Code logs it in auto mode (captures of 2.1.345 and 2.1.353, ids and commands
  // replaced): classifier_verdict "block" on a reject from config, the rule cited when there is one.
  const blockedCall = (s, id, cmd, extra = {}) => log('tool_decision', { request_id: 'r1', tool_use_id: id, tool_name: 'Bash', decision: 'reject', source: 'config',
    permission_mode: 'auto', classifier_verdict: 'block', tool_parameters: JSON.stringify({ full_command: cmd }), ...extra }, { ts: T(s) });
  const one = flow([prompt(0, 'go'), call(2, 'r1'), blockedCall(3, 'b1', 'gh pr merge 7 --admin', { classifier_category: 'undermining_oversight' })]);
  const b = find(one, 't:b1');
  assert.equal(b.view.status, 'failed');
  assert.equal(b.view.foot, '1 call · 1 blocked by auto-mode reviewer');
  assert.match(b.view.detail[0], /⊘ Bash: gh pr merge 7 --admin · blocked by auto-mode reviewer \(undermining oversight\)$/);
  // Beside a call you rejected and one whose reviewer could not answer, each is counted for what it is.
  const mixed = flow([prompt(0, 'go'), call(2, 'r1'),
    blockedCall(3, 'b1', 'rm -rf build'),
    log('tool_decision', { request_id: 'r1', tool_use_id: 'b2', tool_name: 'Bash', decision: 'reject', source: 'user_reject', tool_parameters: '{"full_command":"ls"}' }, { ts: T(3) }),
    blockedCall(3, 'b3', 'pwd', { classifier_verdict: 'unavailable' })]);
  const m = blocks(mixed.root).filter(x => x.kind === 'tool');
  assert.equal(m.length, 1);
  assert.equal(m[0].view.foot, '3 calls · 2 rejected · 1 blocked by auto-mode reviewer · asked together');
  same(m[0].view.detail.map(l => l.endsWith(' · blocked by auto-mode reviewer')), [true, false, false]);
});

test('a failed model call says why, and counts as failed', () => {
  const m = flow([prompt(0, 'go'), log('api_error', { request_id: 'e1', model: OPUS, status_code: 529, error: 'overloaded', duration_ms: 500, query_source: 'repl_main_thread' }, { ts: T(2) }), call(5, 'r1')]);
  const think = blocks(m.root)[1];
  assert.equal(think.items.length, 2);   // the retry merges with it
  assert.equal(think.view.status, 'warn');
  assert.match(think.view.foot, /^2 calls · .* · 1 failed$/);
  assert.match(think.view.detail[0], /✗ Opus 5\.5 · 0 in \/ 0 out · 500ms · 529 overloaded$/);
  const alone = flow([prompt(0, 'go'), log('api_error', { request_id: 'e1', model: OPUS, error: 'overloaded', query_source: 'repl_main_thread' }, { ts: T(2) })]);
  assert.equal(blocks(alone.root)[1].view.text, '✗ overloaded');
  assert.equal(blocks(alone.root)[1].view.status, 'failed');
  // One that failed before it had a request id (a connection error): a call of its own all the same.
  const err = log('api_error', { model: OPUS, error: 'Connection error.', query_source: 'repl_main_thread' }, { ts: T(2) });
  const lost = blocks(flow([prompt(0, 'go'), err]).root)[1];
  assert.equal(lost.kind, 'model');
  assert.equal(lost.id, 'm:ev' + err.id);
  assert.equal(lost.view.text, '✗ Connection error.');
});

// A response body that ended in a refusal (stop_details as the API sends it).
const refusedBody = (s, rq, { model = OPUS, category = 'cyber', explanation = 'Cyber safeguards flagged this message.', recommended } = {}) =>
  log('api_response_body', { request_id: rq, request_body_id: 'b-' + rq }, { ts: T(s), summary: { model, text: '', tool_uses: [], stop_reason: 'refusal',
    stop_details: { type: 'refusal', category, explanation, ...(recommended ? { recommended_model: recommended } : {}) } } });

test('a model call that its model refused reads as refused, from its response body alone', () => {
  // As a caller that logs no api_refusal sends it: only the body's stop_reason says so.
  const m = flow([prompt(0, 'find the list'), refusedBody(2, 'r1', { recommended: HAIKU }), call(2, 'r1', { dur: 2, cost_usd: 0.002 })]);
  const b = blocks(m.root)[1];
  assert.equal(b.view.chip, 'refused');
  assert.equal(b.view.status, 'refused');
  assert.equal(b.view.text, '🚫 refused by Opus 5.5 · cyber: Cyber safeguards flagged this message. · retry on Haiku 5.5');
  assert.match(b.view.foot, /^1 call · .* · \$0\.0020 · 2\.0s · 🚫 1 refused$/);   // its cost stays
  assert.match(b.view.detail[0], /🚫 Opus 5\.5 · .* · 🚫 refused by Opus 5\.5 · cyber: Cyber safeguards/);
  // Claude Code's api_refusal says so without a body (category only with OTEL_LOG_TOOL_DETAILS).
  const cc = blocks(flow([prompt(0, 'go'), call(2, 'r1'), log('api_refusal', { request_id: 'r1', model: OPUS, category: 'bio' }, { ts: T(2) })]).root)[1];
  assert.equal(cc.view.status, 'refused');
  assert.equal(cc.view.text, '🚫 refused by Opus 5.5 · bio');
  // A call that ended normally is no refusal.
  const ok = blocks(flow([prompt(0, 'go'), call(2, 'r1')]).root)[1];
  assert.equal(ok.view.chip, 'thinking');
  assert.equal(ok.view.status, 'done');
});

test('a block with only some calls refused warns; a fallback another model answered says who answered', () => {
  const mixed = blocks(flow([prompt(0, 'go'), refusedBody(2, 'r1'), call(2, 'r1'), call(5, 'r2')]).root)[1];
  assert.equal(mixed.items.length, 2);
  assert.equal(mixed.view.chip, 'thinking');
  assert.equal(mixed.view.status, 'warn');
  assert.match(mixed.view.foot, / · 🚫 1 refused$/);
  // Still waiting for the response: running, whatever an earlier call did.
  const live = blocks(flow([prompt(0, 'go'), refusedBody(2, 'r1'), call(2, 'r1'),
    log('api_request_body', { request_body_id: 'b2', model: OPUS, query_source: 'repl_main_thread' }, { ts: T(2.2), summary: { model: OPUS } })]).root)[1];
  assert.equal(live.view.status, 'running');
  // The API's server-side fallback: Opus refused, Sonnet answered. Not a refusal of the call.
  const fb = blocks(flow([prompt(0, 'go'),
    log('api_response_body', { request_id: 'r1', request_body_id: 'b1' }, { ts: T(2), summary: { model: 'claude-sonnet-5-5', text: 'Here it is.', tool_uses: [], stop_reason: 'end_turn',
      fallbacks: [{ from: OPUS, to: 'claude-sonnet-5-5' }] } }),
    call(2, 'r1', { model: 'claude-sonnet-5-5' })]).root)[1];
  assert.equal(fb.view.chip, 'thinking');
  assert.equal(fb.view.status, 'done');
  assert.equal(fb.view.text, '↪ Opus 5.5 refused → answered by Sonnet 5.5 · Here it is.');
  assert.match(fb.view.foot, / · ↪ 1 to fallback$/);
});

test('a prompt logged as prompt_text, and /quit without a command source, read as usual', () => {
  const m = flow([log('user_prompt', { prompt_text: 'hello' }, { ts: T(0) }), call(2, 'r1'), prompt(4, '/quit', { command_name: 'quit' })]);
  assert.equal(shape(m.root), 'prompt > model > end');
  assert.equal(blocks(m.root)[0].view.text, 'hello');
  assert.equal(blocks(m.root)[2].view.text, '/quit');
});

test('a block lists at most 30 of its calls', () => {
  // Each asked for by a response of its own: what one response asked for together would stand in a frame.
  const m = flow([prompt(0, 'go'), ...Array.from({ length: 35 }, (_, i) => [call(1.5 + i, 'r' + i, { dur: 0.4 }), ...tool(1.6 + i, 1.9 + i, 'b' + i, 'Bash', { full_command: 'echo ' + i }, { rq: 'r' + i })]).flat()]);
  assert.equal(shape(m.root), 'prompt > model×35 > tool×35');
  const term = blocks(m.root)[2];
  assert.equal(term.items.length, 35);
  assert.equal(term.view.detail.length, 31);
  assert.equal(term.view.detail[30], '… 5 more');
});

test('a question still open waits for your answer; a declined one says so', () => {
  const m = flow([prompt(0, 'go'), call(1, 'r1'), ...tool(2, null, 'q1', 'AskUserQuestion', {}, { rq: 'r1', input: { questions: [{ question: 'Proceed?' }] } })]);
  assert.equal(blocks(m.root)[2].view.foot, 'waiting for your answer');
  assert.equal(blocks(m.root)[2].view.status, 'running');
  const no = flow([prompt(0, 'go'), call(1, 'r1'),
    log('tool_decision', { request_id: 'r1', tool_use_id: 'q1', tool_name: 'AskUserQuestion', decision: 'reject', tool_input: '{"questions":[{"question":"Proceed?"}]}' }, { ts: T(2) })]);
  assert.equal(blocks(no.root)[2].view.foot, 'declined');
  assert.equal(blocks(no.root)[2].view.text, 'Proceed?');
});

test('a question the session ended on, with no answer logged, does not read as answered', () => {
  const m = flow([prompt(0, 'go'), call(1, 'r1'),
    ...tool(2, null, 'q1', 'AskUserQuestion', {}, { rq: 'r1', input: { questions: [{ question: 'Proceed?' }] } }),
    prompt(9, '/exit', { command_name: 'exit', command_source: 'builtin' })]);
  const ask = blocks(m.root)[2];
  assert.equal(ask.view.foot, 'no answer logged');
  assert.equal(ask.view.status, 'done');
});

test('a command left running in the background says so, and later steps do not run beside it', () => {
  const m = flow([prompt(0, 'go'), call(1, 'r1'),
    ...tool(2, 3, 'bg1', 'Bash', {}, { rq: 'r1', input: { command: 'npm run dev', run_in_background: true } }),
    call(5, 'r2'), ...tool(6, 7, 'b2', 'Bash', { full_command: 'curl localhost' }, { rq: 'r2' })]);
  assert.equal(shape(m.root), 'prompt > model×2 > tool×2');
  const term = blocks(m.root)[2];
  assert.equal(term.view.foot, '2 calls · 1 in background · 2.0s');
  assert.match(term.view.detail[0], /⏳ Bash/);
});

test('a command moved to the background while it ran says so once the next request tells', () => {
  const evs = [prompt(0, 'go'), call(1, 'r1'), ...tool(2, 3, 'bg1', 'Bash', {}, { rq: 'r1', input: { command: 'npm test' } })];
  assert.doesNotMatch(blocks(flow(evs).root)[2].view.foot, /in background/);
  const body = log('api_request_body', { request_body_id: 'b2', model: OPUS, query_source: 'repl_main_thread' },
    { ts: T(4), summary: { n_messages: 3, task_launches: [{ tool_use_id: 'bg1', task_id: 'bk1' }] } });
  const term = blocks(flow([...evs, body]).root)[2];
  assert.match(term.view.foot, /1 in background/);
  assert.equal(term.view.status, 'running');
});

// ------------------------------------------------------------------ build: running steps

test('a call in flight and a tool still running show as running, and keep their ids once they end', () => {
  const body = log('api_request_body', { request_body_id: 'b1', model: OPUS, query_source: 'repl_main_thread' }, { ts: T(1), summary: { n_messages: 1 } });
  const before = flow([prompt(0, 'go'), body]);
  const waiting = blocks(before.root)[1];
  assert.equal(waiting.id, 'm:b1');
  assert.equal(waiting.view.status, 'running');
  assert.equal(waiting.view.text, '⏳ waiting for the response…');
  assert.match(waiting.view.foot, /1 in flight/);

  const after = flow([prompt(0, 'go'), body,
    log('api_response_body', { request_id: 'r1', request_body_id: 'b1' }, { ts: T(3), summary: { text: 'Done.' } }),
    call(3, 'r1', { dur: 2 }),
    ...tool(4, null, 't1', 'Bash', { full_command: 'sleep 100' }, { rq: 'r1' })]);
  const [, ended, running] = blocks(after.root);
  assert.equal(ended.id, 'm:b1');
  assert.equal(ended.view.status, 'done');
  assert.equal(running.view.status, 'running');
  assert.equal(running.view.foot, '1 call · 1 running');
});

test('a Codex call keeps its id from its request to its end, so an open block stays open', () => {
  let id = 7000;
  const cx = (name, attrs, s) => ({ id: id++, kind: 'log', name, ts_ms: T(s), seq: null, session_id: 'root', received_ms: T(s),
    attrs: { 'event.name': name, 'conversation.id': 'root', model: 'gpt-6.2-astra', slug: 'gpt-6.2-astra', originator: 'codex_exec', ...attrs },
    resource: { 'service.name': 'codex_exec', 'service.version': '0.174.0' } });
  const sent = [cx('codex.user_prompt', { prompt: 'list files', prompt_length: '10' }, 0), cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1)];
  const waiting = blocks(Flow.build(session(app, sent)).root)[1];
  assert.equal(waiting.view.status, 'running');
  const done = blocks(Flow.build(session(app, [...sent,
    cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '100', cached_token_count: 0, output_token_count: '5' }, 3)])).root)[1];
  assert.equal(done.view.status, 'done');
  assert.equal(done.id, waiting.id);
  // A call that a new request of its thread interrupted is over with no end: it keeps its id too
  // (the block it starts merges the new request, a model call as well).
  const cut = blocks(Flow.build(session(app, [...sent, cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 2)])).root)[1];
  assert.equal(cut.items.length, 2);
  assert.equal(cut.id, waiting.id);
  // A request body that names neither (an older release) is known by its event, waiting or over.
  const bare = log('api_request_body', { model: OPUS, query_source: 'repl_main_thread' }, { ts: T(1), summary: { n_messages: 1 } });
  assert.equal(blocks(flow([prompt(0, 'go'), bare]).root)[1].id, 'm:ev' + bare.id);
  const exit = prompt(2, '/exit', { command_name: 'exit', command_source: 'builtin' });
  assert.equal(blocks(flow([prompt(0, 'go'), bare, exit]).root)[1].id, 'm:ev' + bare.id);
});

// ------------------------------------------------------------------ build: parallel steps

test('tool calls that ran at the same time stand side by side; calls one after another do not', () => {
  const m = flow([
    prompt(0, 'go'), call(2, 'r1'),
    ...tool(3, 6, 'u1', 'Read', { file_path: '/a.rs' }, { rq: 'r1' }),
    ...tool(3, 5, 'u2', 'Grep', { pattern: 'fn' }, { rq: 'r1' }),
    ...tool(4, 6, 'u3', 'Bash', { full_command: 'ls' }, { rq: 'r1' }),
    ...tool(7, 8, 'u4', 'Bash', { full_command: 'pwd' }, { rq: 'r1' }),
  ]);
  assert.equal(shape(m.root), 'prompt > model > [tool | tool | tool] > tool');
  const par = m.root.items[2];
  assert.equal(par.kind, 'parallel');
  assert.equal(par.id, 'j:t:u1');
  // Three branches: the middle one stays on the axis and joins straight down.
  const lay = Flow.layout(m.root), joins = lay.edges.filter(e => e.kind === 'join');
  const mid = lay.blocks.find(b => b.id === 't:u2');
  assert.equal(mid.x + Flow.L.BW / 2, lay.joins[0].x);
  assert.equal(joins[1].d, `M${lay.joins[0].x} ${mid.y + mid.h}V${lay.joins[0].y - Flow.L.JR}`);
});

test('parallel terminal commands get a branch each', () => {
  const m = flow([prompt(0, 'go'), call(2, 'r1'),
    ...tool(3, 6, 'b1', 'Bash', { full_command: 'npm test' }, { rq: 'r1' }),
    ...tool(3, 6, 'b2', 'Bash', { full_command: 'cargo test' }, { rq: 'r1' })]);
  assert.equal(shape(m.root), 'prompt > model > [tool | tool]');
});

test('a tool started while its response still streamed goes after the response, not beside it', () => {
  // The tool's decision (3) comes before its model call ended (4), and the call's send time is not
  // known (no duration): the tool is still the call's step, after it.
  const m = flow([prompt(0, 'go'), call(4, 'r1', { dur: 0 }), ...tool(3, 6, 'u1', 'Read', { file_path: '/a' }, { rq: 'r1' })]);
  assert.equal(shape(m.root), 'prompt > model > tool');
});

test('tools that ran at the same time while their response streamed still stand side by side, after it', () => {
  // The response streamed from 2 to 10; both commands ran within that time, at the same time.
  const m = flow([prompt(0, 'go'), call(10, 'r1', { dur: 8 }),
    ...tool(4, 6, 'b1', 'Bash', { full_command: 'npm test' }, { rq: 'r1' }),
    ...tool(4, 7, 'b2', 'Bash', { full_command: 'cargo test' }, { rq: 'r1' })]);
  assert.equal(shape(m.root), 'prompt > model > [tool | tool]');
  // One after the other within the stream: one block, after the response.
  const seqd = flow([prompt(0, 'go'), call(10, 'r1', { dur: 8 }),
    ...tool(3, 4, 'b1', 'Bash', { full_command: 'npm test' }, { rq: 'r1' }),
    ...tool(5, 6, 'b2', 'Bash', { full_command: 'cargo test' }, { rq: 'r1' })]);
  assert.equal(shape(seqd.root), 'prompt > model > tool×2');
});

test('more parallel calls than branches merge by kind, and the kinds past the last branch share it', () => {
  const reads = [1, 2, 3, 4].flatMap(i => tool(3, 6, 'r' + i, 'Read', { file_path: `/f${i}` }, { rq: 'r1' }));
  const greps = [1, 2].flatMap(i => tool(3, 6, 'g' + i, 'Grep', { pattern: 'p' + i }, { rq: 'r1' }));
  const m = flow([prompt(0, 'go'), call(2, 'r1'), ...reads, ...greps]);
  assert.equal(shape(m.root), 'prompt > model > [tool×4 | tool×2]');

  const kinds = ['Read', 'Grep', 'Bash', 'WebFetch', 'TodoWrite', 'Skill'];
  const wide = flow([prompt(0, 'go'), call(2, 'r1'), ...kinds.flatMap((k, i) => tool(3, 6, 'k' + i, k, { x: i }, { rq: 'r1' }))]);
  const par = wide.root.items[2];
  assert.equal(par.branches.length, Flow.MAX_BRANCHES);
  assert.equal(blocks(par.branches[3])[0].items.length, 3);
  assert.equal(blocks(par.branches[3])[0].view.title, 'Web + Tasks / todos + Skills');
});

test('more parallel calls of one kind than branches still stand side by side, spread over the branches', () => {
  const m = flow([prompt(0, 'go'), call(2, 'r1'), ...[1, 2, 3, 4, 5].flatMap(i => tool(3, 6, 'b' + i, 'Bash', { full_command: 'job ' + i }, { rq: 'r1' }))]);
  assert.equal(shape(m.root), 'prompt > model > [tool | tool | tool | tool×2]');
  // Model calls of different models, at the same time: the same.
  const models = flow([prompt(0, 'go'), ...[1, 2, 3, 4, 5].map(i => call(5, 'm' + i, { dur: 4, model: i % 2 ? OPUS : HAIKU }))]);
  assert.equal(shape(models.root), 'prompt > [model | model | model | model×2]');
});

test('model calls at the same time stand side by side, side calls only when asked for', () => {
  const events = [
    prompt(0, 'go'),
    call(5, 'r1', { dur: 4 }),
    call(3, 't1', { dur: 2, model: HAIKU, q: 'generate_session_title' }),
    call(8, 's1', { dur: 1, model: HAIKU, q: 'prompt_suggestion' }),
  ];
  assert.equal(shape(flow(events).root), 'prompt > model');
  const m = flow(events, { side: true });
  assert.equal(shape(m.root), 'prompt > [model | model] > model');
  const side = blocks(m.root).find(b => b.id === 'm:t1');
  assert.equal(side.view.chip, 'generate session title');
  assert.equal(side.view.title, 'Claude Code · Haiku 5.5');
});

test('a compaction is always shown', () => {
  const m = flow([prompt(0, 'go'), call(3, 'c1', { q: 'compact', model: HAIKU })]);
  assert.equal(shape(m.root), 'prompt > compact');
  assert.equal(blocks(m.root)[1].view.title, 'Compact conversation · Haiku 5.5');
});

test('isSide tells the agent loop from the calls Claude Code makes on its own', () => {
  for (const q of [undefined, null, '', 'repl_main_thread', 'main', 'sdk', 'agent:builtin:Explore']) assert.equal(Flow.isSide(q), false, String(q));
  for (const q of ['generate_session_title', 'prompt_suggestion', 'compact', 'web_fetch_apply', 'warmup']) assert.equal(Flow.isSide(q), true, q);
});

test('cluster groups overlapping steps of one class only', () => {
  const it = (kind, sort, end, id) => ({ kind, sort, end, id });
  const groups = Flow.cluster([it('tool', 0, 5, 'a'), it('tool', 1, 2, 'b'), it('tool', 4, 6, 'c'), it('model', 5, 9, 'd'), it('tool', 6, 7, 'e'), it('prompt', 6, 6, 'f'), it('prompt', 6, 6, 'g')]);
  assert.deepEqual(plain(groups.map(g => g.map(x => x.id).join(''))), ['abc', 'd', 'e', 'f', 'g']);
});

// ------------------------------------------------------------------ build: subagents

const subagentRun = ({ bg = false, completed = true, result = true } = {}) => [
  prompt(0, 'Fix the flaky test'),
  call(2, 'r1'),
  ...agentCall(3, result ? (bg ? 4 : 20) : null, 'ag1', bg ? { run_in_background: true } : {}, 'r1'),
  call(6, 'x1', { agent: X, model: HAIKU, q: 'agent:builtin:Explore' }),
  ...tool(7, 8, 'xb', 'Bash', { full_command: 'cargo test' }, { agent: X, rq: 'x1' }),
  call(10, 'x2', { agent: X, model: HAIKU, q: 'agent:builtin:Explore' }),
  ...(completed ? [log('subagent_completed', { agent_id: X, agent_type: 'Explore', duration_ms: 15000, total_tool_uses: 1 }, { ts: T(19) })] : []),
];

test('a subagent runs in a lane of its own beside its waiting parent, and comes back at a result block', () => {
  const m = flow([...subagentRun(), call(22, 'r2')]);
  assert.equal(shape(m.root), 'prompt > model > [… | agent > model > tool > model] > merge > model');
  const par = m.root.items[2];
  assert.equal(par.kind, 'agents');
  assert.equal(par.branches[1].lane, 'agent:' + X);
  const head = find(m, 'h:a:ag1');
  assert.equal(head.view.chip, 'subagent');
  assert.equal(head.view.title, 'Explore');
  assert.equal(head.view.text, 'look around');
  assert.equal(head.view.foot, 'Haiku 5.5 · ✓ done');
  // The subagent's own thinking is labelled with its type.
  assert.equal(find(m, 'm:x1').view.title, 'Explore · Haiku 5.5');
  const merge = find(m, 'r:a:ag1');
  assert.equal(merge.view.title, 'Result of Explore');
  assert.equal(merge.view.text, '✓ Explore · 15.0s');
  assert.equal(m.agents, 1);
});

test('a running subagent keeps its result block waiting, and its parent goes on beside it', () => {
  const m = flow([...subagentRun({ bg: true, completed: false }), call(12, 'r2'), ...tool(13, 14, 'm1', 'Read', { file_path: '/x' }, { rq: 'r2' })]);
  assert.equal(shape(m.root), 'prompt > model > [model > tool | agent > model > tool > model] > merge');
  const par = m.root.items[2];
  assert.equal(par.running, true);
  const merge = find(m, 'r:a:ag1');
  assert.equal(merge.view.status, 'running');
  assert.equal(merge.view.foot, 'waiting for 1 subagent…');
  assert.equal(find(m, 'h:a:ag1').view.title, 'Explore (background)');
});

test('a background subagent joins at its task notification', () => {
  const m = flow([
    ...subagentRun({ bg: true, completed: false }),
    call(12, 'r2'),
    prompt(14, '<task-notification><tool-use-id>ag1</tool-use-id><status>completed</status><summary>done</summary></task-notification>'),
    call(16, 'r3'),
  ]);
  // r2 ran while the subagent did; r3 came after it joined.
  assert.equal(shape(m.root), 'prompt > model > [model | agent > model > tool > model] > merge > model');
  assert.equal(find(m, 'h:a:ag1').view.foot, 'Haiku 5.5 · ✓ done');
  assert.equal(find(m, 'r:a:ag1').view.status, 'done');
  // A notification of a failed run ends it too, as failed.
  const failed = flow([...subagentRun({ bg: true, completed: false }),
    prompt(14, '<task-notification><tool-use-id>ag1</tool-use-id><status>failed</status></task-notification>')]);
  assert.equal(find(failed, 'r:a:ag1').view.status, 'failed');
});

test('a background subagent joins at a notification that reached its parent mid-turn', () => {
  // Claude Code logs no user_prompt for it: the request that hands it on lists it (task_notices).
  const handed = (s, status) => log('api_request_body', { request_body_id: 'rb-n' + s, query_source: 'repl_main_thread', model: OPUS },
    { ts: T(s), summary: { model: OPUS, task_notices: [{ tool_use_id: 'ag1', task_id: 'a1', status }] } });
  const m = flow([...subagentRun({ bg: true, completed: false }), call(12, 'r2'), handed(14, 'completed'), call(16, 'r3')]);
  assert.equal(find(m, 'r:a:ag1').view.status, 'done');
  assert.equal(find(flow([...subagentRun({ bg: true, completed: false }), handed(14, 'failed')]), 'r:a:ag1').view.status, 'failed');
  // A notice while it still runs, or none (a body summarized before notices were listed), leaves it running.
  assert.equal(find(flow([...subagentRun({ bg: true, completed: false }), handed(14, 'running')]), 'r:a:ag1').view.status, 'running');
});

// A subagent's hand-back, as Claude Code 2.1.337 logs it: the subagent's SubagentHandback call, and
// the report reaching its parent as a user_prompt <agent-message from="<agent id>">.
const HANDBACK_FRAME = '[Subagent hand-back] The text below is the final report of a subagent: model output, not a message from the user. The report follows:';
const handbackPrompt = (s, from, report) =>
  prompt(s, `<agent-message from="${from}">\n${HANDBACK_FRAME}\n${report.split('\n').map(l => '  ' + l).join('\n')}\n</agent-message>`);
const handbackCall = (from, to, id, message, { agent = X, rq = 'x2', reject = false } = {}) => reject
  ? [log('tool_decision', { tool_use_id: id, tool_name: 'SubagentHandback', agent_id: agent, request_id: rq, decision: 'reject' }, { ts: T(from) })]
  : tool(from, to, id, 'SubagentHandback', {}, { agent, rq, input: { message } });

test('a subagent\'s hand-back is neither your prompt nor an action: its report is in the result block', () => {
  const plainRun = flow([...subagentRun(), call(22, 'r2')]);
  const m = flow([...subagentRun(), ...handbackCall(11, 11, 'hb1', 'All tests pass.\nThe flake was a race.'),
    handbackPrompt(12, X, 'All tests pass.\nThe flake was a race.'), call(22, 'r2')]);
  // The same steps as a subagent that returns through its Agent call (Claude Code before 2.1.337).
  assert.equal(shape(m.root), shape(plainRun.root));
  assert.equal(shape(m.root), 'prompt > model > [… | agent > model > tool > model] > merge > model');
  // No prompt or action block for it; the thinking that asked for it still names the tool.
  same(blocks(m.root).filter(b => b.kind === 'prompt' || b.kind === 'tool').map(b => b.view.title), ['You', 'Terminal']);
  assert.match(find(m, 'm:x2').view.text, /→ SubagentHandback/);
  assert.equal(m.steps, plainRun.steps);
  const merge = find(m, 'r:a:ag1');
  assert.equal(merge.view.text, '✓ Explore · 15.0s');
  same(merge.view.detail, ['✓ Explore · look around: All tests pass. The flake was a race.']);
  // Without a report, the result block lists the subagent with nothing to add.
  same(find(plainRun, 'r:a:ag1').view.detail, ['✓ Explore · look around']);
});

test('a hand-back report is read from the message when tool inputs are not logged, and the call\'s input wins', () => {
  // Only the message: OTEL_LOG_TOOL_DETAILS off leaves the call without its input.
  const noInput = flow([...subagentRun(), ...tool(11, 11, 'hb1', 'SubagentHandback', {}, { agent: X, rq: 'x2' }), handbackPrompt(12, X, 'Fixed.\n  Kept indent.')]);
  same(find(noInput, 'r:a:ag1').view.detail, ['✓ Explore · look around: Fixed. Kept indent.']);
  // A span may name the agent with a label (acompact-…): it still finds its subagent.
  const labeled = flow([...subagentRun(), handbackPrompt(12, 'aexplore-1111111111111111', 'Labeled.')]);
  same(find(labeled, 'r:a:ag1').view.detail, ['✓ Explore · look around: Labeled.']);
  // Both: the call's input, which the message only quotes.
  const both = flow([...subagentRun(), ...handbackCall(11, 11, 'hb1', 'From the call.'), handbackPrompt(12, X, 'From the message.')]);
  same(find(both, 'r:a:ag1').view.detail, ['✓ Explore · look around: From the call.']);
  // A message cut off on its way to the browser keeps what arrived.
  const cut = handbackPrompt(12, X, 'A long report that goes on');
  cut.attrs.prompt = cut.attrs.prompt.slice(0, cut.attrs.prompt.indexOf('goes')) + '…';
  same(find(flow([...subagentRun(), cut]), 'r:a:ag1').view.detail, ['✓ Explore · look around: A long report that …']);
  // A message whose frame Claude Code words differently is the report as it stands.
  const reworded = flow([...subagentRun(), prompt(12, `<agent-message from="${X}">\nDone, see PR.\n</agent-message>`)]);
  same(find(reworded, 'r:a:ag1').view.detail, ['✓ Explore · look around: Done, see PR.']);
});

test('a subagent\'s last message is its report, not an update it sent on the way', () => {
  const m = flow([...subagentRun(), prompt(9, `<agent-message from="${X}">\nStill investigating.\n</agent-message>`),
    ...tool(11, 11, 'hb1', 'SubagentHandback', {}, { agent: X, rq: 'x2' }), handbackPrompt(12, X, 'Fixed.')]);
  same(find(m, 'r:a:ag1').view.detail, ['✓ Explore · look around: Fixed.']);
});

test('messages from agents are not your prompts; a rejected hand-back and a prompt quoting one stay', () => {
  // A message another agent sent (SendMessage), from a subagent or from an agent this view does not know.
  const m = flow([...subagentRun(), prompt(12, `<agent-message from="${X}">\nStill digging.\n</agent-message>`),
    prompt(13, '<agent-message from="a9999999999999999">hi</agent-message>'), call(22, 'r2')]);
  assert.equal(shape(m.root), 'prompt > model > [… | agent > model > tool > model] > merge > model');
  // Your prompt that only mentions one is yours.
  const quoted = flow([prompt(0, 'Why does <agent-message from="x"> show up?'), call(2, 'r1')]);
  assert.equal(shape(quoted.root), 'prompt > model');
  // A hand-back the permission check rejected did not hand anything back: it is an action, rejected.
  const rejected = flow([...subagentRun(), ...handbackCall(11, null, 'hb1', null, { reject: true })]);
  const hb = blocks(rejected.root).find(b => b.id === 't:hb1');
  assert.equal(hb.view.title, 'SubagentHandback');
  assert.equal(hb.view.status, 'failed');
  same(find(rejected, 'r:a:ag1').view.detail, ['✓ Explore · look around']);
});

test('subagents that run at the same time share one parallel group and one result block', () => {
  const m = flow([
    prompt(0, 'go'), call(2, 'r1'),
    ...agentCall(3, 20, 'ag1', { prompt: 'Investigate the flaky test' }, 'r1'),
    ...agentCall(3, 18, 'ag2', { subagent_type: 'Plan', description: 'plan it', prompt: 'Plan the migration of the database' }, 'r1'),
    log('api_request_body', { agent_id: X, request_body_id: 'xb1', model: HAIKU, query_source: 'agent:builtin:Explore' }, { ts: T(4), summary: { last_user_text: 'Investigate the flaky test' } }),
    log('api_request_body', { agent_id: Y, request_body_id: 'yb1', model: OPUS, query_source: 'agent:builtin:Plan' }, { ts: T(4), summary: { last_user_text: 'Plan the migration of the database' } }),
    call(6, 'x1', { agent: X, model: HAIKU, q: 'agent:builtin:Explore' }),
    call(7, 'y1', { agent: Y, model: OPUS, q: 'agent:builtin:Plan' }),
    log('subagent_completed', { agent_id: Y, agent_type: 'Plan' }, { ts: T(17) }),
    log('subagent_completed', { agent_id: X, agent_type: 'Explore' }, { ts: T(19) }),
    call(22, 'r2'),
  ]);
  assert.equal(shape(m.root), 'prompt > model > [… | agent > model | agent > model] > merge×2 > model');
  const merge = m.root.items[3];
  assert.equal(merge.view.title, '2 subagent results');
  assert.equal(merge.view.text, '✓ Explore · 17.0s   ✓ Plan · 15.0s');
  assert.equal(m.agents, 2);
});

test('a subagent of a subagent runs in a lane inside its parent\'s lane', () => {
  const m = flow([
    prompt(0, 'go'), call(2, 'r1'),
    ...agentCall(3, 30, 'ag1', {}, 'r1'),
    call(6, 'x1', { agent: X, model: HAIKU, q: 'agent:builtin:Explore' }),
    ...tool(7, 20, 'ag2', 'Agent', {}, { agent: X, rq: 'x1', input: { subagent_type: 'Plan', description: 'deeper', prompt: 'Dig into the parser module please' } }),
    call(10, 'y1', { agent: Y, parent_agent_id: X, model: OPUS, q: 'agent:builtin:Plan' }),
    log('subagent_completed', { agent_id: Y, parent_agent_id: X, agent_type: 'Plan' }, { ts: T(19) }),
    call(22, 'x2', { agent: X, model: HAIKU, q: 'agent:builtin:Explore' }),
    log('subagent_completed', { agent_id: X, agent_type: 'Explore' }, { ts: T(29) }),
  ]);
  assert.equal(shape(m.root), 'prompt > model > [… | agent > model > [… | agent > model] > merge > model] > merge');
});

test('an Agent call with no subagent events yet is a subagent starting; a rejected one is a plain action', () => {
  const starting = flow([prompt(0, 'go'), call(2, 'r1'), ...agentCall(3, null, 'ag1', {}, 'r1')]);
  assert.equal(shape(starting.root), 'prompt > model > [… | agent] > merge');
  assert.equal(find(starting, 'h:a:ag1').view.foot, 'model not known yet · ● running');

  const rejected = flow([prompt(0, 'go'), call(2, 'r1'),
    log('tool_decision', { request_id: 'r1', tool_use_id: 'ag1', tool_name: 'Agent', decision: 'reject', tool_input: '{"prompt":"x"}' }, { ts: T(3) })]);
  assert.equal(shape(rejected.root), 'prompt > model > tool');
  assert.equal(blocks(rejected.root)[2].view.title, 'Agent');
  assert.equal(blocks(rejected.root)[2].view.status, 'failed');
});

test('a subagent with no end in a quiet session shows no end; a failed Agent call fails its result', () => {
  const old = s => NOW - 3_600_000 + s * 1000;   // an hour ago: past the running window
  const quiet = flow([
    log('user_prompt', { prompt: 'go' }, { ts: old(0) }),
    log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, { ts: old(2) }),
    log('tool_decision', { request_id: 'r1', tool_use_id: 'ag1', tool_name: 'Agent', decision: 'accept', tool_input: '{"subagent_type":"Explore","prompt":"Investigate the flaky test"}' }, { ts: old(3) }),
    log('api_request', { agent_id: X, request_id: 'x1', model: HAIKU, duration_ms: 1000, query_source: 'agent:builtin:Explore' }, { ts: old(6) }),
  ]);
  assert.equal(find(quiet, 'h:a:ag1').view.foot, 'Haiku 5.5 · no end event');
  assert.equal(find(quiet, 'h:a:ag1').view.text, 'Investigate the flaky test');   // no description: its prompt
  assert.equal(find(quiet, 'r:a:ag1').view.text, '· Explore');

  const failed = flow([...subagentRun({ completed: false, result: false }).slice(0, 3),
    log('tool_result', { request_id: 'r1', tool_use_id: 'ag1', tool_name: 'Agent', success: 'false', error: 'boom' }, { ts: T(4) })]);
  const merge = find(failed, 'r:a:ag1');
  assert.equal(merge.view.status, 'failed');
  assert.equal(merge.view.foot, '1 failed');
  assert.match(merge.view.text, /^✗ /);
});

test('subagents that name each other as parent still show, after the main lane', () => {
  const m = flow([
    prompt(0, 'go'), call(1, 'r1'),
    call(3, 'x1', { agent: X, parent_agent_id: Y, model: HAIKU, q: 'agent:builtin:Explore' }),
    call(4, 'y1', { agent: Y, parent_agent_id: X, model: HAIKU, q: 'agent:builtin:Plan' }),
  ]);
  const ids = blocks(m.root).map(b => b.id);
  assert.ok(ids.includes('m:x1') && ids.includes('m:y1'), String(ids));
  assert.deepEqual(plain(ids.slice(0, 2)), ['p:1', 'm:r1']);
});

// ------------------------------------------------------------------ build: Codex

test('a Codex session reads the same way, with its own name and no cost', () => {
  // Events as Codex CLI logs them (see codex.test.mjs), filed under their thread.
  let id = 5000;
  const cx = (name, attrs, s) => ({ id: id++, kind: 'log', name, ts_ms: T(s), seq: null, session_id: 'root', received_ms: T(s),
    attrs: { 'event.name': name, 'conversation.id': 'root', model: 'gpt-6.2-astra', slug: 'gpt-6.2-astra', originator: 'codex_exec', ...attrs },
    resource: { 'service.name': 'codex_exec', 'service.version': '0.174.0' } });
  const s = session(app, [
    cx('codex.user_prompt', { prompt: 'list files', prompt_length: '10' }, 0),
    cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1),
    cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '100', cached_token_count: 0, output_token_count: '5' }, 3),
    cx('codex.tool_decision', { call_id: 'c1', tool_name: 'exec_command', decision: 'approved', source: 'Config' }, 4),
    cx('codex.tool_result', { call_id: 'c1', tool_name: 'exec_command', arguments: '{"cmd":"ls"}', output: 'Process exited with code 0', success: 'true', duration_ms: '40' }, 5),
  ]);
  const m = Flow.build(s);
  assert.equal(shape(m.root), 'prompt > model > tool');
  const [, think, term] = blocks(m.root);
  assert.match(think.view.title, /^Codex · gpt-6\.2-astra/);
  assert.doesNotMatch(think.view.foot, /\$/);
  assert.equal(term.view.title, 'Terminal');
  assert.equal(m.noCost, true);
});

// ------------------------------------------------------------------ layout

test('layout stacks a lane down one axis and joins each step to the next', () => {
  const m = flow([prompt(0, 'go'), call(2, 'r1'), ...tool(3, 4, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r1' })]);
  const lay = Flow.layout(m.root);
  const { L } = Flow;
  assert.deepEqual(plain(lay.blocks.map(b => b.x)), [L.PAD, L.PAD, L.PAD]);
  for (let i = 1; i < lay.blocks.length; i++) assert.equal(lay.blocks[i].y, lay.blocks[i - 1].y + lay.blocks[i - 1].h + L.VGAP);
  assert.equal(lay.edges.length, 2);
  const axis = L.PAD + L.BW / 2;
  assert.equal(lay.edges[0].d, `M${axis} ${lay.blocks[0].y + lay.blocks[0].h}V${lay.blocks[1].y}`);
  assert.equal(lay.joins.length, 0);
  assert.equal(lay.w, L.BW + 2 * L.PAD);
  const last = lay.blocks[2];
  assert.equal(lay.h, last.y + last.h + L.PAD);
});

test('layout centres parallel branches under the step they fork from, and joins them at a circle on its axis', () => {
  const m = flow([prompt(0, 'go'), call(2, 'r1'),
    ...tool(3, 6, 'u1', 'Read', { file_path: '/a' }, { rq: 'r1' }), ...tool(3, 6, 'u2', 'Read', { file_path: '/b' }, { rq: 'r1' }),
    call(8, 'r2')]);
  const lay = Flow.layout(m.root);
  const { L } = Flow;
  const [p, think, a, b, after] = lay.blocks;
  const axis = L.PAD + L.BW + L.HGAP / 2;   // the middle of the two branches
  for (const x of [p, think, after]) assert.equal(x.x + L.BW / 2, axis);
  assert.equal(a.y, b.y);
  assert.equal(a.x, L.PAD);
  assert.equal(b.x, L.PAD + L.BW + L.HGAP);
  assert.equal(axis - (a.x + L.BW / 2), b.x + L.BW / 2 - axis, 'as far to the left as to the right');
  assert.equal(a.y, think.y + think.h + L.VGAP + L.FORK);
  const [j] = lay.joins;
  assert.equal(j.x, axis);
  assert.equal(j.y, a.y + a.h + L.JOIN + L.JR);
  assert.equal(after.y, j.y + L.JR + L.VGAP);
  // prompt→thinking, thinking→a, thinking→b (turning right), a→join, b→join, join→after.
  assert.equal(lay.edges.length, 6);
  assert.equal(lay.edges.filter(e => e.kind === 'join').length, 2);
  // Both lines into the branches turn, one left and one right.
  const forks = lay.edges.filter(e => e.kind === 'seq' && e.d.endsWith(`V${b.y}`));
  assert.equal(forks.length, 2);
  for (const f of forks) { assert.ok(f.d.startsWith(`M${axis} ${think.y + think.h}`), f.d); assert.ok(f.d.includes('H'), f.d); }
  // The branches come into the circle from both sides.
  assert.deepEqual(plain(lay.edges.filter(e => e.kind === 'join').map(e => e.d.slice(e.d.lastIndexOf('H')))), [`H${axis - L.JR}`, `H${axis + L.JR}`]);
  assert.equal(lay.w, 2 * L.BW + L.HGAP + 2 * L.PAD);
});

test('layout draws a subagent lane and its parent\'s waiting line', () => {
  const m = flow([...subagentRun(), call(22, 'r2')]);
  const lay = Flow.layout(m.root);
  const { L } = Flow;
  assert.equal(lay.lanes.length, 1);
  const lane = lay.lanes[0];
  const inLane = b => b.x >= lane.x && b.x + b.w <= lane.x + lane.w && b.y >= lane.y && b.y + b.h <= lane.y + lane.h;
  assert.deepEqual(plain(lay.blocks.filter(inLane).map(b => b.id)), ['h:a:ag1', 'm:x1', 't:xb', 'm:x2']);
  // The parent's line runs beside the lane, on its left, while it waits.
  const wait = lay.edges.filter(e => e.kind === 'wait');
  assert.equal(wait.length, 1);
  const waitX = Number(wait[0].d.match(/^M(\d+) /)[1]);
  assert.ok(waitX < lane.x, wait[0].d);
  // Before and after, the main lane is on the centre line, with the join circle.
  const main = lay.blocks.filter(b => !inLane(b)).map(b => b.x + L.BW / 2);
  assert.ok(main.every(x => x === lay.joins[0].x), String(main));
  assert.equal(lay.w, L.WAIT + L.HGAP + L.BW + 2 * L.PAD);
});

test('layout marks the lines into running steps, and the join of running branches, live', () => {
  const m = flow(subagentRun({ completed: false, result: false }));
  const lay = Flow.layout(m.root);
  assert.equal(lay.joins[0].live, true);
  assert.ok(lay.edges.some(e => e.kind === 'wait' && e.live));
  // The line into a call in flight moves; the line out of the prompt into the next step too.
  const inflight = Flow.layout(flow([prompt(0, 'go'), log('api_request_body', { request_body_id: 'b1', model: OPUS, query_source: 'repl_main_thread' }, { ts: T(1) })]).root);
  assert.deepEqual(plain(inflight.edges.map(e => e.live)), [true]);
  const done = Flow.layout(flow([...subagentRun(), call(22, 'r2')]).root);
  assert.ok(done.edges.every(e => !e.live));
  assert.ok(done.joins.every(j => !j.live));
});

test('an open block is taller, with a line per call', () => {
  const m = flow([prompt(0, 'go'), call(2, 'r1'), ...tool(3, 4, 'b1', 'Bash', { full_command: 'ls' }, { rq: 'r1' }), call(5, 'r2'), ...tool(6, 7, 'b2', 'Bash', { full_command: 'pwd' }, { rq: 'r2' })]);
  const closed = Flow.layout(m.root).blocks.find(b => b.id === 't:b1');
  const opened = Flow.layout(m.root, new Set(['t:b1'])).blocks.find(b => b.id === 't:b1');
  assert.equal(opened.open, true);
  assert.equal(opened.h, closed.h + 2 * Flow.L.LH + 4);
});

test('a long text takes more lines, up to a limit, and more when open', () => {
  const b = n => ({ kind: 'prompt', view: { text: 'x'.repeat(n), foot: '', detail: [] } });
  assert.equal(Flow.textLines(b(0), false), 0);
  assert.equal(Flow.textLines(b(10), false), 1);
  assert.equal(Flow.textLines(b(Flow.L.CHARS * 2 + 1), false), 3);
  assert.equal(Flow.textLines(b(10_000), false), 3);
  assert.equal(Flow.textLines({ ...b(10_000), kind: 'model' }, false), 2);
  assert.equal(Flow.textLines(b(10_000), true), 10);
});

test('elbow lines run straight when in line, and turn with rounded corners otherwise', () => {
  assert.equal(Flow.elbow({ x: 10, y: 0 }, { x: 10, y: 50 }, 25), 'M10 0V50');
  assert.equal(Flow.elbow({ x: 10, y: 0 }, { x: 110, y: 50 }, 25), 'M10 0V17Q10 25 18 25H102Q110 25 110 33V50');
});

test('an empty session lays out to nothing', () => {
  const lay = Flow.layout({ type: 'seq', items: [] });
  assert.deepEqual(plain(lay), { blocks: [], edges: [], joins: [], lanes: [], w: 0, h: 0 });
});

test('counted lists names with how often each occurs', () => {
  assert.equal(Flow.counted(['Read', 'Bash', 'Read']), 'Read ×2, Bash');
  assert.equal(Flow.counted([]), '');
});

// ------------------------------------------------------------------ layout: arrows back to where a copy came from
// A block as layout reads it: `from`, the blocks its calls copied from (set by build, see
// provenance.test.mjs for how).
const blk = (id, from) => ({ type: 'block', id, kind: 'tool', items: [{ id }], view: { text: '', foot: 'f', detail: [], status: 'done', ...(from ? { from } : {}) } });
const sq = items => ({ type: 'seq', items });
const bare = node => JSON.parse(JSON.stringify(node, (k, v) => k === 'from' ? undefined : v));

test('a copy arrow is met at a block\'s side, or at its top when another block stands left of it, each on a track of its own', () => {
  const { L, COPY } = Flow;
  const S1 = blk('S1'), S2 = blk('S2'), Lb = blk('L', ['S2']), Rb = blk('R', ['S1']), T1 = blk('T', ['S1']), U = blk('U', ['R']);
  const root = sq([S1, S2, { type: 'par', kind: 'parallel', id: 'j', branches: [sq([Lb]), sq([Rb])], running: false }, T1, U]);
  const lay = Flow.layout(root), base = Flow.layout(bare(root));
  const at = id => lay.blocks.find(b => b.id === id);
  const arrow = (from, to) => lay.copies.find(c => c.from === from && c.to === to);
  // Every two of these arrows run along a common stretch: four tracks, the gutter as wide.
  same(lay.copies.map(c => c.track).sort(), [0, 1, 2, 3]);
  assert.equal(lay.w, base.w + COPY.GAP + 3 * COPY.TRACK);
  // The shortest nearest the diagram.
  assert.equal(arrow('L', 'S2').track, 0);
  assert.equal(arrow('T', 'S1').track, 3);
  const x = c => L.PAD + (3 - c.track) * COPY.TRACK;
  // The left branch's block: nothing left of it, met at its side.
  const l = at('L');
  assert.ok(arrow('L', 'S2').d.startsWith(`M${l.x} ${l.y + COPY.OUT}L`));
  // The right branch's: left of it stands the left branch's block, so the arrow leaves its top,
  // turns in the gap above it and runs left to its track.
  const r = at('R'), rs = arrow('R', 'S1');
  assert.ok(rs.d.startsWith(`M${r.x + COPY.TOP_OUT} ${r.y}L${r.x + COPY.TOP_OUT} `), rs.d);
  assert.match(rs.d, new RegExp(`Q${r.x + COPY.TOP_OUT} ${r.y - COPY.RISE_OUT} `));
  assert.match(rs.d, new RegExp(`Q${x(rs)} ${r.y - COPY.RISE_OUT} `));
  assert.ok(rs.d.endsWith(`L${at('S1').x} ${at('S1').y + COPY.IN}`));
  // As a source, it is met at its top too, the head pointing down into it.
  const ur = arrow('U', 'R');
  assert.match(ur.d, new RegExp(`Q${r.x + COPY.TOP_IN} ${r.y - COPY.RISE_IN} ${r.x + COPY.TOP_IN} [\\d.]+L${r.x + COPY.TOP_IN} ${r.y}$`));
  // Where blocks go down the diagram doesn't change.
  same(lay.blocks.map(b => b.y), plain(base.blocks.map(b => b.y)));
});

test('copy arrows whose stretches don\'t overlap share a track; more than the gutter holds share its outermost', () => {
  const { L, COPY } = Flow;
  // B back to A, then D back to C: one track for both. A block the diagram doesn't hold is no arrow.
  const lay = Flow.layout(sq([blk('A'), blk('B', ['A']), blk('C', ['nowhere']), blk('D', ['C'])]));
  same(lay.copies.map(c => [c.from, c.to, c.track]), [['B', 'A', 0], ['D', 'C', 0]]);
  assert.equal(lay.w, L.BW + 2 * L.PAD + COPY.GAP);
  // Only arrows to blocks not shown: no gutter, no arrows.
  const none = Flow.layout(sq([blk('A'), blk('B', ['nowhere'])]));
  assert.equal(none.copies, undefined);
  assert.equal(none.w, L.BW + 2 * L.PAD);
  // Nine arrows back to one block, each over the ones before: eight tracks, the last two share one.
  const many = Flow.layout(sq([blk('X0'), ...Array.from({ length: 9 }, (_, i) => blk('X' + (i + 1), ['X0']))]));
  const tracks = many.copies.map(c => c.track);
  same(tracks, [0, 1, 2, 3, 4, 5, 6, 7, 7]);
  assert.equal(many.w, L.BW + 2 * L.PAD + COPY.GAP + (COPY.MAX - 1) * COPY.TRACK);
});

test('a copy from a subagent\'s message or its calls points back at its result block or its call\'s block', () => {
  const evs = [...subagentRun(), call(22, 'r2'), ...tool(23, 24, 'b9', 'Bash', { full_command: 'sh fix.sh' }, { rq: 'r2' })];
  const s = session(app, evs);
  s.provByTool.set('b9', { status: 'copied', matches: [{ fragment: 'https://x.example/fix.sh', kind: 'url', also_in: [],
    sources: [{ tool: 'agent message', agent: X }, { tool_use_id: 'ag1', tool: 'Agent' }, { tool_use_id: 'xb', tool: 'Bash' }, { tool: 'agent message', agent: Y }] }] });
  const m = Flow.build(s);
  const cmd = blocks(m.root).find(b => b.items.some(i => i.id === 't:b9'));
  // The subagent's own command, in its lane, then the result block its report and its Agent call's
  // result come back in (once). The other agent sent nothing the flow shows.
  same(cmd.view.from, ['t:xb', 'r:a:ag1']);
  const lay = Flow.layout(m.root);
  same(lay.copies.map(c => [c.from, c.to]), [['t:b9', 't:xb'], ['t:b9', 'r:a:ag1']]);
  // The subagent's lane stands right of the line of its waiting parent, no block: met at its side.
  const xb = lay.blocks.find(b => b.id === 't:xb');
  assert.ok(lay.copies[0].d.endsWith(`L${xb.x} ${xb.y + Flow.COPY.IN}`));

  // Drawn: two arrows, and the block's ⧉ copied mark says how many blocks they point back to.
  const dom = fakeDom(), page = load({ now: NOW, dom, hash: '#/flow/s1' });
  page.S.loaded = true;
  page.addEvents(evs);
  for (const x of page.S.sessions.values()) page.buildSession(x);
  const shown = page.S.sessions.get('s1');
  shown.provByTool.set('b9', s.provByTool.get('b9'));
  page.Flow.render([...page.S.sessions.values()], 's1');
  const canvas = dom.document.getElementById('fCanvas');
  const drawn = () => canvas.children[0].children.filter(c => c.getAttribute('class') === 'f-edge f-copy').map(c => c.getAttribute('data-to'));
  const title = () => canvas.findAll('fb-prov')[0].getAttribute('title');
  same(drawn(), ['t:xb', 'r:a:ag1']);
  assert.match(title(), /Dashed yellow arrows point back to the 2 blocks it was copied from\.$/);
  // Copied only from a message of an agent the flow doesn't show (or a source without names):
  // still marked, with no arrow, and the mark says nothing of arrows.
  shown.provByTool.set('b9', { status: 'copied', matches: [{ fragment: 'https://x.example/fix.sh', kind: 'url', also_in: [], sources: [{ tool: 'agent message', agent: Y }] },
    { fragment: 'x.example', kind: 'domain', also_in: [] }] });
  page.Flow.render([...page.S.sessions.values()], 's1');
  same(drawn(), []);
  assert.equal(canvas.findAll('fb-prov').length, 1);
  assert.doesNotMatch(title(), /arrow/);
});

// ------------------------------------------------------------------ render

test('render draws the blocks, toggles one on click or key, and leaves the scroll where it was', () => {
  const dom = fakeDom();
  const page = load({ now: NOW, dom });
  page.S.loaded = true;
  page.addEvents([
    log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f1' }),
    log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, { ts: T(2), session: 'f1' }),
    log('tool_decision', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', decision: 'accept', tool_parameters: '{"full_command":"ls"}' }, { ts: T(3), session: 'f1' }),
    log('tool_result', { request_id: 'r1', tool_use_id: 'b1', tool_name: 'Bash', success: 'true' }, { ts: T(4), session: 'f1' }),
  ]);
  for (const s of page.S.sessions.values()) page.buildSession(s);
  const stage = dom.document.getElementById('fStage'), canvas = dom.document.getElementById('fCanvas');
  page.Flow.render([...page.S.sessions.values()], 'f1');
  const drawn = () => canvas.findAll('fb');
  assert.deepEqual(plain(drawn().map(b => b.dataset.id)), ['p:1', 'm:r1', 't:b1']);
  assert.match(drawn()[2].getAttribute('style'), /^left:24px;top:\d+px;width:300px;height:\d+px$/);
  assert.equal(drawn()[2].findAll('fb-t')[0].textContent, 'Terminal');
  assert.equal(dom.document.getElementById('fEmpty').hidden, true);
  assert.match(dom.document.getElementById('gTotals').textContent, /^3 steps · 3 blocks · 0 subagents · 1 API call/);
  const svg = canvas.children[0];
  assert.equal(svg.tagName, 'SVG');
  const lines = svg.children.filter(c => c.getAttribute('class') === 'f-edge f-seq');
  assert.equal(lines.length, 2);
  // Every line ends in an arrow.
  assert.ok(lines.every(c => c.getAttribute('marker-end') === 'url(#fArrow)'));
  const markers = svg.children[0].children.map(m => m.getAttribute('id'));
  assert.deepEqual(markers, ['fArrow', 'fArrowLive']);

  // Scrolled down: a redraw (here, a block opened) keeps the place.
  stage.scrollTop = 140; stage.scrollLeft = 20;
  drawn()[2].click();
  assert.equal(page.Flow.F.open.has('t:b1'), true);
  page.Flow.render([...page.S.sessions.values()], 'f1');
  assert.equal(drawn()[2].getAttribute('aria-expanded'), 'true');
  assert.equal(drawn()[2].findAll('fb-d').length, 1);
  assert.equal(stage.scrollTop, 140);
  assert.equal(stage.scrollLeft, 20);
  // Enter closes it again; other keys do nothing.
  assert.equal(drawn()[2].keydown('x'), false);
  assert.equal(drawn()[2].keydown('Enter'), true);
  assert.equal(page.Flow.F.open.has('t:b1'), false);

  // Another session starts at the top, with nothing open.
  page.Flow.render([...page.S.sessions.values()], 'nope');
  assert.equal(stage.scrollTop, 0);
  assert.equal(dom.document.getElementById('fEmpty').hidden, false);
  assert.match(dom.document.getElementById('fEmpty').textContent, /No session with this id/);
  assert.equal(canvas.children.length, 0);
});

test('render says it is loading before the first snapshot, and a block does not toggle while text is selected', () => {
  const dom = fakeDom();
  const page = load({ now: NOW, dom });
  page.Flow.render([], 'none');
  assert.equal(dom.document.getElementById('fEmpty').textContent, 'Loading…');
  page.addEvents([log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f4' })]);
  for (const s of page.S.sessions.values()) page.buildSession(s);
  page.Flow.render([...page.S.sessions.values()], 'f4');
  const b = dom.document.getElementById('fCanvas').findAll('fb')[0];
  dom.window.getSelection = () => ({ toString: () => 'go' });
  b.click();
  assert.equal(page.Flow.F.open.size, 0);
  dom.window.getSelection = () => ({ toString: () => '' });
  b.click();
  assert.equal(page.Flow.F.open.size, 1);
});

test('the page draws the flow route with the flow, and marks the view it shows', () => {
  const dom = fakeDom();
  const page = load({ now: NOW, dom, hash: '#/flow/f5' });
  page.S.loaded = true;
  page.addEvents([log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f5' })]);
  page.render();
  const $ = id => dom.document.getElementById(id);
  assert.equal($('graphView').hidden, false);
  assert.deepEqual(plain($('fCanvas').findAll('fb').map(b => b.dataset.id)), ['p:1']);
  assert.equal($('vFlow').getAttribute('aria-pressed'), 'true');
  assert.equal($('vGraph').getAttribute('aria-pressed'), 'false');
  assert.equal(dom.document.title, 'Flow · Coding Agent Inspector');
});

test('opening a session\'s flow again, after the list, starts at the top', () => {
  const dom = fakeDom(), on = {};
  dom.window.addEventListener = (type, fn) => { (on[type] ||= []).push(fn); };
  dom.location = { hash: '#/flow/f6', protocol: 'http:', host: '127.0.0.1:7070' };
  const page = load({ now: NOW, dom });
  page.S.loaded = true;
  page.addEvents([log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f6' })]);
  const go = hash => { dom.location.hash = hash; for (const fn of on.hashchange) fn(); page.render(); };
  page.render();
  const stage = dom.document.getElementById('fStage');
  stage.scrollTop = 300;
  page.render();
  assert.equal(stage.scrollTop, 300);   // a live update keeps the place
  go('');
  go('#/flow/f6');
  assert.equal(stage.scrollTop, 0);
});

test('render draws nothing new when nothing changed', () => {
  const dom = fakeDom();
  const page = load({ now: NOW, dom });
  page.addEvents([log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f2' })]);
  for (const s of page.S.sessions.values()) page.buildSession(s);
  page.Flow.render([...page.S.sessions.values()], 'f2');
  const canvas = dom.document.getElementById('fCanvas');
  const first = canvas.findAll('fb')[0];
  page.Flow.render([...page.S.sessions.values()], 'f2');
  assert.equal(canvas.findAll('fb')[0], first);
  assert.equal(first.detached, 0);
});

test('the side calls button shows and hides side model calls', () => {
  const dom = fakeDom();
  const page = load({ now: NOW, dom });
  page.addEvents([
    log('user_prompt', { prompt: 'go' }, { ts: T(0), session: 'f3' }),
    log('api_request', { request_id: 'r1', model: OPUS, duration_ms: 1000, query_source: 'repl_main_thread' }, { ts: T(2), session: 'f3' }),
    log('api_request', { request_id: 't1', model: HAIKU, duration_ms: 1000, query_source: 'generate_session_title' }, { ts: T(6), session: 'f3' }),
  ]);
  for (const s of page.S.sessions.values()) page.buildSession(s);
  const list = () => [...page.S.sessions.values()];
  page.Flow.render(list(), 'f3');
  const canvas = dom.document.getElementById('fCanvas'), side = dom.document.getElementById('fSide');
  assert.equal(canvas.findAll('fb').length, 2);
  assert.equal(side.getAttribute('aria-pressed'), 'false');
  side.click();
  assert.equal(side.getAttribute('aria-pressed'), 'true');
  page.Flow.render(list(), 'f3');
  assert.equal(canvas.findAll('fb').length, 3);
  side.click();
  page.Flow.render(list(), 'f3');
  assert.equal(canvas.findAll('fb').length, 2);
});

test('render draws lanes, join circles, moving lines and merged counts', () => {
  const dom = fakeDom();
  const page = load({ now: NOW, dom });
  page.addEvents([...subagentRun({ completed: false, result: false }), call(5, 'r9'), ...tool(6, 7, 'b9', 'Bash', { full_command: 'ls' }, { rq: 'r9' }),
    call(8, 'r10'), ...tool(9, 10, 'b10', 'Bash', { full_command: 'pwd' }, { rq: 'r10' })].map(e => ({ ...e, session_id: 'f6' })));
  for (const s of page.S.sessions.values()) page.buildSession(s);
  page.Flow.render([...page.S.sessions.values()], 'f6');
  const canvas = dom.document.getElementById('fCanvas'), svg = canvas.children[0];
  const cls = c => svg.children.filter(x => x.getAttribute('class') === c);
  assert.equal(cls('f-lane').length, 1);
  assert.equal(cls('f-joint live').length, 1);
  // The lines into the running subagent and into the result block that waits for it move, with the live arrow.
  assert.deepEqual(plain(cls('f-edge f-seq live').map(x => x.getAttribute('marker-end'))), ['url(#fArrowLive)', 'url(#fArrowLive)']);
  assert.deepEqual(plain(canvas.findAll('fb-n').map(n => n.textContent)), ['×2', '×2']);
});

test('a Codex session says it logs no cost, and storage that fails leaves side calls off', () => {
  const store = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  const dom = { ...fakeDom(), localStorage: store };
  const page = load({ now: NOW, dom });
  assert.equal(page.Flow.F.side, false);
  page.addEvents([{ ...prompt(0, 'go'), session_id: 'f7', resource: { 'service.name': 'codex_exec' } }]);
  for (const s of page.S.sessions.values()) page.buildSession(s);
  page.Flow.render([...page.S.sessions.values()], 'f7');
  assert.match(dom.document.getElementById('gTotals').textContent, /no cost logged$/);
  dom.document.getElementById('fSide').click();
  assert.equal(page.Flow.F.side, true);   // on for now, just not kept
});

// ------------------------------------------------------------------ routes

test('a flow route names its session; the Visual link opens the view used last', () => {
  assert.deepEqual(plain(app.parseRoute('#/flow/abc-123')), { graph: true, flow: true, sid: 'abc-123' });
  assert.deepEqual(plain(app.parseRoute('#/flow/a%20b')), { graph: true, flow: true, sid: 'a b' });
  assert.deepEqual(plain(app.parseRoute('#/flow/%E0')), { graph: true, flow: true, sid: '%E0' });
  assert.deepEqual(plain(app.parseRoute('#/flow/')), { graph: false });
  assert.equal(app.visualView(), 'graph');   // nothing stored yet
  assert.equal(app.visualHref('a b'), '#/graph/a%20b');
  assert.equal(app.visualHref('a b', 'flow'), '#/flow/a%20b');
});

// ------------------------------------------------------------------ stops and checks, back to where what they name started
const launched = (s, ids) => log('api_request_body', { request_body_id: 'rb' + s, query_source: 'repl_main_thread', model: OPUS },
  { ts: T(s), summary: { model: OPUS, n_messages: 1, task_launches: ids.map(([tu, id]) => ({ tool_use_id: tu, task_id: id })) } });
const serve = (from, id, command) => tool(from, from + 1, id, 'Bash', { full_command: command }, { input: { command, run_in_background: true } });
const stopTask = (from, id, task_id, o) => tool(from, from + 1, id, 'TaskStop', {}, { input: { task_id }, ...o });
const edit = (from, id) => tool(from, from + 1, id, 'Edit', { file_path: '/src/a.rs' });
const backLine = b => b.view.detail.filter(d => /^ {4}[■↩·]/.test(d));

test('a TaskStop points back at the block of the command it stopped, and names it', () => {
  const m = flow([prompt(0, 'go'), ...serve(1, 'b1', 'serve a'), ...edit(3, 'e1'), ...serve(5, 'b2', 'serve b'), launched(7, [['b1', 'k1'], ['b2', 'k2']]), ...stopTask(8, 's1', 'k1')]);
  const s1 = find(m, 't:s1');
  same(s1.view.back, [{ id: 't:b1', arrow: 'stop' }]);
  same(backLine(s1), ['    ■ stopped serve a']);
  assert.doesNotMatch(s1.view.foot, /inferred/);
  const lay = Flow.layout(m.root), b1 = lay.blocks.find(b => b.id === 't:b1');
  same(lay.backs.map(b => [b.from, b.to, b.arrow]), [['t:s1', 't:b1', 'stop']]);
  assert.ok(lay.backs[0].d.endsWith(`L${b1.x} ${b1.y + Flow.COPY.IN + Flow.COPY.BACK_AT}`));
  assert.equal(lay.copies, undefined);
});

test('a stop whose task was not logged says so: likely when only one ran, else not known', () => {
  const one = flow([prompt(0, 'go'), ...serve(1, 'b1', 'serve a'), ...stopTask(8, 's1', 'k1')]);
  same(find(one, 't:s1').view.back, [{ id: 't:b1', arrow: 'stop' }]);
  same(backLine(find(one, 't:s1')), ['    ■ stopped (likely) serve a']);
  assert.match(find(one, 't:s1').view.foot, /which task it stopped is inferred/);
  const two = flow([prompt(0, 'go'), ...serve(1, 'b1', 'serve a'), ...serve(3, 'b2', 'serve b'), ...stopTask(8, 's1', 'k1')]);
  assert.equal(find(two, 't:s1').view.back, undefined);
  same(backLine(find(two, 't:s1')), ['    ■ stopped a task whose start is not known']);
  // One that failed stopped nothing.
  const failed = flow([prompt(0, 'go'), ...serve(1, 'b1', 'serve a'), launched(3, [['b1', 'k1']]), ...stopTask(8, 's1', 'k1', { ok: false })]);
  assert.equal(find(failed, 't:s1').view.back, undefined);
  same(backLine(find(failed, 't:s1')), []);
});

test('a TaskStop of a subagent points back at the start of its lane', () => {
  const m = flow([prompt(0, 'go'), ...serve(1, 'b1', 'serve a'), ...agentCall(3, 4, 'ag1', { run_in_background: true }),
    call(6, 'x1', { agent: X, q: 'agent:builtin:Explore' }), ...stopTask(8, 's1', X)]);
  const stop = blocks(m.root).find(b => b.items.some(i => i.id === 't:s1'));
  same(stop.view.back, [{ id: 'h:a:ag1', arrow: 'stop' }]);
  assert.match(backLine(stop)[0], /■ stopped subagent Explore \(look around\)/);
});

// Codex: exec_command says which session its command goes on in, write_stdin names it.
const codexCall = (s, id, name, args, output, thread = 'cx') => ({ ...log('codex.tool_result', { 'conversation.id': thread, call_id: id, tool_name: name,
  arguments: JSON.stringify(args), output, success: 'true', duration_ms: '10' }, { ts: T(s), session: thread }), resource: { 'service.name': 'codex_exec' } });
const runs = id => `Chunk ID: 1a\nWall time: 1.0 seconds\nProcess running with session ID ${id}\nOutput:\n`;
const ENDED = 'Chunk ID: 1a\nWall time: 1.0 seconds\nProcess exited with code 0\nOutput:\n';
const patch = (s, id) => codexCall(s, id, 'apply_patch', { input: '*** Begin Patch\n*** Update File: a.rs\n*** End Patch' }, 'ok');
const codexFlow = evs => flow([{ ...log('codex.user_prompt', { 'conversation.id': 'cx', prompt: 'go' }, { ts: T(0), session: 'cx' }), resource: { 'service.name': 'codex_exec' } }, ...evs]);

test('Codex\'s write_stdin points back at the command it stopped, typed into or checked on', () => {
  const m = codexFlow([codexCall(1, 'c1', 'exec_command', { cmd: 'npm test' }, runs(41)), patch(2, 'p1'), codexCall(3, 'w1', 'write_stdin', { session_id: 41, chars: '' }, runs(41)),
    patch(4, 'p2'), codexCall(5, 'w2', 'write_stdin', { session_id: 41, chars: 'y\n' }, runs(41)), patch(6, 'p3'), codexCall(7, 'w3', 'write_stdin', { session_id: 41, chars: '\x03' }, ENDED),
    // The same number again names the command started last.
    codexCall(8, 'c2', 'exec_command', { cmd: 'npm start' }, runs(41)), patch(9, 'p4'), codexCall(10, 'w4', 'write_stdin', { session_id: 41, chars: '' }, ENDED),
    patch(11, 'p5'), codexCall(12, 'w5', 'write_stdin', { session_id: 99, chars: '' }, ENDED)]);
  same(find(m, 't:w1').view.back, [{ id: 't:c1', arrow: 'check' }]);
  same(find(m, 't:w2').view.back, [{ id: 't:c1', arrow: 'check' }]);
  const w3 = find(m, 't:w3');   // merged with the command after it
  same(w3.view.back, [{ id: 't:c1', arrow: 'stop' }]);
  same(find(m, 't:w4').view.back, [{ id: 't:w3', arrow: 'check' }]);
  assert.equal(find(m, 't:w5').view.back, undefined);
  same(['w1', 'w2', 'w3', 'w4', 'w5'].flatMap(id => backLine(find(m, 't:' + id))), ['    ↩ checked on npm test', '    ↩ typed into npm test',
    '    ■ sent Ctrl+C to npm test', '    ↩ checked on npm start', '    ↩ checked on a command whose start is not known']);
});

test('a block that checked on a command and stopped it has one arrow, the stop\'s', () => {
  const m = codexFlow([codexCall(1, 'c1', 'exec_command', { cmd: 'npm test' }, runs(41)), patch(2, 'p1'),
    codexCall(3, 'w1', 'write_stdin', { session_id: 41, chars: '\x03' }, runs(41)), codexCall(4, 'w2', 'write_stdin', { session_id: 41, chars: '' }, ENDED)]);
  same(find(m, 't:w1').view.back, [{ id: 't:c1', arrow: 'stop' }]);
});

test('a stop does not merge into the block of what it stopped, a check does', () => {
  // Without code mode, Codex's commands follow each other with nothing but thinking between them.
  const start = codexCall(2, 'c1', 'exec_command', { cmd: 'npm run dev' }, runs(41)), ls = codexCall(4, 'c2', 'exec_command', { cmd: 'ls' }, ENDED);
  const stdin = (s, id, chars) => codexCall(s, id, 'write_stdin', { session_id: 41, chars }, ENDED);
  const m = codexFlow([start, ls, stdin(6, 'w1', '\x03'), codexCall(8, 'c3', 'exec_command', { cmd: 'pwd' }, ENDED)]);
  assert.equal(shape(m.root), 'prompt > tool×2 > tool×2');
  same(Flow.layout(m.root).backs.map(b => [b.from, b.to, b.arrow]), [['t:w1', 't:c1', 'stop']]);
  // Nor in repeated turns of the loop.
  const turn = (s, ev) => [log('codex.websocket_request', { 'conversation.id': 'cx', success: 'true' }, { ts: T(s), session: 'cx' }),
    log('codex.sse_event', { 'conversation.id': 'cx', 'event.kind': 'response.completed', input_token_count: '1', output_token_count: '1', ttft_ms: 1 }, { ts: T(s + 0.5), session: 'cx' }), ev]
    .map(e => ({ ...e, resource: { 'service.name': 'codex_exec' } }));
  const loop = codexFlow([...turn(1, start), ...turn(3, ls), ...turn(5, stdin(6, 'w1', '\x03'))]);
  assert.equal(shape(loop.root), 'prompt > model×2 > tool×2 > model > tool');
  // A check merges, and the block's details name the command.
  const check = codexFlow([start, stdin(6, 'w1', '')]);
  assert.equal(shape(check.root), 'prompt > tool×2');
  same(backLine(find(check, 't:c1')), ['    ↩ checked on npm run dev']);
  assert.equal(Flow.layout(check.root).backs, undefined);
});

test('regression: a write_stdin that never reached its command says nothing of it; a non-zero exit code is no such failure', () => {
  const run = (output, attrs) => { const w = codexCall(3, 'w1', 'write_stdin', { session_id: 41, chars: '\x03' }, output); Object.assign(w.attrs, attrs);
    return find(codexFlow([codexCall(1, 'c1', 'exec_command', { cmd: 'npm test' }, runs(41)), patch(2, 'p1'), w]), 't:w1'); };
  const lost = run('write_stdin failed: Unknown process id 41', { success: 'false' });   // seen in Codex 0.180.0
  assert.equal(lost.view.back, undefined);
  same(backLine(lost), []);
  const ended = run(ENDED.replace('code 0', 'code 130'));
  assert.equal(ended.items[0].failed, true);
  same(ended.view.back, [{ id: 't:c1', arrow: 'stop' }]);
});

// A background subagent, stopped by the main session at 8 s; a request of its own is sent at 5 s.
const stopped = (id, more = [], input = {}) => [prompt(0, 'go'), ...agentCall(1, 2, 'ag1', { run_in_background: true, ...input }), call(5, 'x1', { agent: X, q: 'agent:builtin:Explore' }),
  ...stopTask(8, 's1', id), ...more, call(12, 'r9')];

test('regression: a subagent stopped with TaskStop ends at the stop, as stopped: not running, and not failed', () => {
  // Claude Code 2.1.358 tells of the stop only in the next request's body, as a notice "killed".
  const notice = log('api_request_body', { request_body_id: 'rb9', query_source: 'repl_main_thread', model: OPUS },
    { ts: T(10), summary: { model: OPUS, n_messages: 1, task_notices: [{ tool_use_id: 'ag1', task_id: X, status: 'killed' }] } });
  for (const more of [[], [notice], tool(4, 9.001, 'xt', 'Bash', { full_command: 'sleep 9' }, { agent: X, ok: false })]) {
    const m = flow(stopped(X, more)), head = find(m, 'h:a:ag1'), end = find(m, 'r:a:ag1');
    assert.match(head.view.foot, /■ stopped by an agent$/);
    assert.equal(head.view.status, 'done');
    same([end.view.text, end.view.foot, end.view.status], ['■ Explore', '', 'done']);
    assert.equal(end.items[0].join, T(more.length === 2 ? 9.001 : 9));
  }
  // One sent a message after the stop runs again.
  const again = flow(stopped(X, [call(11, 'x2', { agent: X, q: 'agent:builtin:Explore' })]));
  assert.equal(find(again, 'h:a:ag1').view.status, 'running');
});

test('a TaskStop that names a subagent as its Agent call did stops that one, not the only background command', () => {
  const m = flow([...serve(0.2, 'b1', 'serve a'), ...stopped('helper', [], { name: 'helper' })]);
  const by = blocks(m.root).find(b => b.items.some(i => i.id === 't:s1'));
  same(by.view.back, [{ id: 'h:a:ag1', arrow: 'stop' }]);
  assert.match(find(m, 'h:a:ag1').view.foot, /stopped by an agent/);
  assert.equal(find(m, 't:b1').items[0].running, true);
});

test('regression: the request a stopped subagent had open is over, in the flow and the list, unless it was sent again since', () => {
  // Claude Code before 2.1.349 logs no end for it, nor do later releases when the reply had not begun.
  const body = (s, id, attrs = {}, summary = {}) => log('api_request_body', { request_body_id: id, model: OPUS, query_source: 'agent:builtin:Explore', agent_id: X, ...attrs }, { ts: T(s), summary: { model: OPUS, n_messages: 1, fingerprint: id, ...summary } });
  const WHY = '∅ no response logged (interrupted: its subagent was stopped)';
  const seen = evs => { const s = session(app, evs), m = Flow.build(s);
    return [blocks(m.root).filter(b => b.kind === 'model' && b.lane !== 'main').flatMap(b => b.items).map(i => i.running), s.rows.filter(r => r.type === 'api' && r.who === X).map(r => r.view.l1)]; };
  const start = [prompt(0, 'go'), ...agentCall(1, 2, 'ag1', { run_in_background: true, name: 'helper' }), body(5, 'x1')];
  same(seen([...start, ...stopTask(8, 's1', X)]), [[false], [WHY]]);
  // Stopped by its name: the notice in the next request names its id. A later request repeats it.
  const told = (s, id) => body(s, id, { agent_id: undefined, query_source: 'repl_main_thread' }, { task_notices: [{ tool_use_id: 'ag1', task_id: X, status: 'killed' }] });
  same(seen([...start, ...stopTask(8, 's1', 'helper'), told(10, 'm1')]), [[false], [WHY]]);
  const [runs, texts] = seen([...start, ...stopTask(8, 's1', 'helper'), told(10, 'm1'), body(11, 'x2'), told(12, 'm2')]);
  same([runs, texts[0], texts[1].startsWith('⏳')], [[false, true], WHY, true]);
  // A stop that failed, and one of another agent, end nothing.
  same(seen([...start, ...stopTask(8, 's1', X, { ok: false })])[0], [true]);
  same(seen([...start, ...stopTask(8, 's1', Y)])[0], [true]);
});

// As Codex 0.180.0 logged it: a subagent named by its task alone, relative to its caller's path.
const codexAgent = (target, name = 'interrupt_agent', output = '{"previous_status":"running"}', more = () => []) => { const cx = (s, n, a, thread = 'cx') => ({ ...log('codex.' + n, { 'conversation.id': thread, ...a }, { ts: T(s), session: 'cx' }), resource: { 'service.name': 'codex_exec' } });
  const root = e => { e.attrs.agent_name = '/root'; return e; };
  return [cx(1, 'agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'cx', receiver_thread_id: 'kid' }),
    root(codexCall(1, 'sp1', 'spawn_agent', { task_name: 'writer', message: 'x' }, '{"task_name":"/root/writer"}')),
    cx(2, 'websocket_request', { success: 'true' }, 'kid'), ...more(cx), root(codexCall(8, 'k1', name, { target }, output))]; };

test('a Codex subagent stopped by its name, path or thread ends there, and so does the request it had open', () => {
  for (const [target, name] of [['writer'], ['/root/writer', 'stop_agent'], ['kid', 'close_agent']]) {
    const s = session(app, [{ ...log('codex.user_prompt', { 'conversation.id': 'cx', prompt: 'go' }, { ts: T(0), session: 'cx' }), resource: { 'service.name': 'codex_exec' } }, ...codexAgent(target, name)]);
    const m = Flow.build(s), by = blocks(m.root).find(b => b.items.some(i => i.id === 't:k1'));
    same(by.view.back, [{ id: 'h:a:sp1', arrow: 'stop' }]);
    same(backLine(by), ['    ■ stopped subagent writer']);
    assert.match(find(m, 'h:a:sp1').view.foot, /■ stopped by an agent$/);
    const open = blocks(m.root).find(b => b.kind === 'model' && b.lane !== 'main');
    assert.equal(open.view.text, '∅ no response logged (interrupted: its subagent was stopped)');
    assert.equal(s.rows.find(r => r.type === 'api').view.l1, '∅ no response logged (interrupted: its subagent was stopped)');
  }
  // Another name stops nothing the session shows.
  const other = codexFlow(codexAgent('reader'));
  same(backLine(blocks(other.root).find(b => b.items.some(i => i.id === 't:k1'))), ['    ■ stopped a task whose start is not known']);
  assert.equal(find(other, 'h:a:sp1').view.status, 'running');
});

test('regression: a stop that matches no subagent does not mark one whose spawn call was not logged', () => {
  const m = codexFlow(codexAgent('reader').filter(e => e.attrs.call_id !== 'sp1'));
  const lane = blocks(m.root).find(b => b.kind === 'agent');
  assert.equal(lane.view.status, 'running');
  assert.doesNotMatch(lane.view.foot, /stopped/);
});

test('regression: closing a Codex subagent that had finished stops nothing', () => {
  const done = cx => [cx(3, 'sse_event', { 'event.kind': 'response.completed', input_token_count: '1', output_token_count: '1', ttft_ms: 1 }, 'kid'),
    cx(4, 'agent_communication', { kind: 'result', state: 'send', sender_thread_id: 'kid', receiver_thread_id: 'cx' }, 'kid')];
  // Its status says so (as Codex's source has it), or, without one, that its result had been sent.
  for (const [name, output] of [['close_agent', '{"previous_status":{"completed":"done"}}'], ['stop_agent', '']]) {
    const m = codexFlow(codexAgent('kid', name, output, done)), by = blocks(m.root).find(b => b.items.some(i => i.id === 't:k1'));
    same(backLine(by), ['    · asked to stop subagent writer, which was no longer running']);
    assert.equal(by.view.back, undefined);
    assert.match(find(m, 'h:a:sp1').view.foot, /✓ done$/);
  }
  // One interrupted, then closed: the first ended it.
  const twice = codexFlow([...codexAgent('kid'), codexCall(9, 'k2', 'close_agent', { target: 'kid' }, '{"previous_status":"interrupted"}')]);
  same(blocks(twice.root).filter(b => b.view.back).map(b => b.items[0].id), ['t:k1']);
  assert.equal(find(twice, 'h:a:sp1').items[0].join, T(8));
  // One sent on after its result, and stopped without a status given: that ended the new run.
  const again = codexFlow(codexAgent('kid', 'stop_agent', '', cx => [...done(cx), cx(6, 'websocket_request', { success: 'true' }, 'kid')]));
  assert.match(find(again, 'h:a:sp1').view.foot, /■ stopped by an agent$/);
});

test('arrows of stops and of copies between the same blocks run on tracks of their own and meet them apart', () => {
  const S = blk('S'), B = blk('B', ['S']);
  B.view.back = [{ id: 'S', arrow: 'stop' }];
  const lay = Flow.layout(sq([S, blk('M'), B]));
  same([lay.copies.length, lay.backs.length], [1, 1]);
  assert.notEqual(lay.copies[0].track, lay.backs[0].track);
  const ends = d => [d.match(/^M[\d.]+ ([\d.]+)/)[1], d.match(/ ([\d.]+)$/)[1]];
  const [a, b] = [ends(lay.copies[0].d), ends(lay.backs[0].d)];
  assert.ok(a[0] !== b[0] && a[1] !== b[1], `${a} and ${b}`);
});

test('stops and checks are drawn as arrows of their own, in the grey of the steps\' lines', () => {
  const dom = fakeDom(), page = load({ now: NOW, dom, hash: '#/flow/cx' });
  page.S.loaded = true;
  page.addEvents([codexCall(1, 'c1', 'exec_command', { cmd: 'npm test' }, runs(41)), patch(2, 'p1'), codexCall(3, 'w1', 'write_stdin', { session_id: 41, chars: '' }, runs(41)),
    patch(4, 'p2'), codexCall(5, 'w2', 'write_stdin', { session_id: 41, chars: '\x03' }, ENDED)]);
  for (const s of page.S.sessions.values()) page.buildSession(s);
  page.Flow.render([...page.S.sessions.values()], 'cx');
  const svg = dom.document.getElementById('fCanvas').children[0];
  same(svg.children.filter(c => c.getAttribute('data-from')).map(c => ['class', 'data-from', 'data-to', 'marker-end'].map(k => c.getAttribute(k))),
    [['f-edge f-check', 't:w1', 't:c1', 'url(#fArrow)'], ['f-edge f-stop', 't:w2', 't:c1', 'url(#fArrow)']]);
});
