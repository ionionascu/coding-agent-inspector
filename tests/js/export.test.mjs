// scripts/export-session.mjs: one stored session as a JSON timeline of its model calls, for another
// model to review. Synthetic sessions are written as the store writes them (data/events/*.jsonl and
// data/raw-bodies), in a scratch folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportSession, readEvents, readBody, fromSse, cleanBlock, parseArgs, main, loadPage, FORMAT } from '../../scripts/export-session.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/export-session.mjs', import.meta.url));
const T = s => 1_800_000_000_000 + s * 1000;
const scratch = [];
after(() => { for (const d of scratch) fs.rmSync(d, { recursive: true, force: true }); });

// A data folder holding `sessions` ({ id: [event | raw line, as text or bytes] }) and raw bodies ({ file: body }).
function dataDir(sessions, bodies = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-export-'));
  scratch.push(dir);
  fs.mkdirSync(path.join(dir, 'events'));
  fs.mkdirSync(path.join(dir, 'raw-bodies'));
  for (const [sid, lines] of Object.entries(sessions))
    fs.writeFileSync(path.join(dir, 'events', sid + '.jsonl'), Buffer.concat(lines.map(l => Buffer.concat([Buffer.isBuffer(l) ? l : Buffer.from(typeof l === 'string' ? l : JSON.stringify(l)), Buffer.from('\n')]))));
  for (const [f, b] of Object.entries(bodies)) fs.writeFileSync(path.join(dir, 'raw-bodies', f), typeof b === 'string' ? b : JSON.stringify(b));
  return dir;
}

// ------------------------------------------------------------------ Claude Code events, as stored
let seq = 0;
const CC = { 'service.name': 'claude-code', 'service.version': '2.1.337' };
const cc = (name, attrs, ts, { session = 'cc-1', extra = {} } = {}) => {
  const n = ++seq;
  return { id: 0, kind: 'log', name, ts_ms: ts, seq: n, session_id: session, received_ms: ts, ingest_seq: n,
    attrs: { 'session.id': session, 'event.name': name, 'event.sequence': n, ...attrs }, resource: CC, ...extra };
};
const prompt = (ts, text, a = {}, o) => cc('user_prompt', { prompt: text, ...a }, ts, o);
const reqBody = (rb, ts, body, { qsrc = 'repl_main_thread', agent, summary = {}, ref = rb + '.request.json', session } = {}) =>
  cc('api_request_body', { request_body_id: rb, model: body?.model ?? 'claude-opus-5-5', query_source: qsrc, ...(agent ? { agent_id: agent } : {}) }, ts,
    { session, extra: { payload_ref: ref, summary: { model: body?.model ?? 'claude-opus-5-5', n_messages: body?.messages?.length, thread: body?.thread?.type ?? null,
      previous_message_id: body?.thread?.previous_message_id ?? null, fingerprint: 'fp-' + rb, ...summary } } });
const respBody = (rb, ts, { qsrc = 'repl_main_thread', agent, summary = {}, ref = 'rq-' + rb + '.response.json', session } = {}) =>
  cc('api_response_body', { request_body_id: rb, request_id: 'rq-' + rb, model: 'claude-opus-5-5', query_source: qsrc, ...(agent ? { agent_id: agent } : {}) }, ts,
    { session, extra: { payload_ref: ref, summary: { model: 'claude-opus-5-5', stop_reason: 'end_turn', ...summary } } });
const ended = (rb, ts, { qsrc = 'repl_main_thread', agent, cost = '0.1', session } = {}) =>
  cc('api_request', { request_id: 'rq-' + rb, model: 'claude-opus-5-5', query_source: qsrc, cost_usd: cost, input_tokens: '10', output_tokens: '5',
    cache_read_tokens: '100', cache_creation_tokens: '20', duration_ms: '900', ttft_ms: '300', ...(agent ? { agent_id: agent } : {}) }, ts, { session });

const SYSTEM = [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.337; cch=1;' }, { type: 'text', text: 'You are a careful agent.', cache_control: { type: 'ephemeral' } }];
const TOOLS = [{ name: 'Bash', description: 'Runs a command', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }];
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const body = (messages, thread) => ({ model: 'claude-opus-5-5', system: SYSTEM, tools: TOOLS, max_tokens: 64000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, messages, ...(thread ? { thread } : {}) });
const SIG = 'c2lnbmF0dXJl'.repeat(50);
const sse = events => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n');

// A session: a prompt, a tool call, its result in a "continue" request, a second prompt answered by a
// new thread that resends the conversation (with a tool input rewritten and a system note added),
// a prompt suggestion dropped by the next prompt, an overloaded call retried and refused, a
// subagent's call, and a call left open when the user typed /exit.
function claudeSession() {
  seq = 0;
  const tu = { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } };
  const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a\nb', cache_control: { type: 'ephemeral' } }] };
  const answer = { role: 'assistant', content: [{ type: 'text', text: 'There are 2 files.' }] };
  const conv3 = [user('count the files'), { role: 'assistant', content: [{ type: 'thinking', thinking: '<REDACTED>', signature: SIG }, { ...tu, input: { command: 'cd /w && ls' } }] },
    result, { role: 'system', content: 'The date has changed.' }, answer, user('and hidden ones?')];
  const bodies = {
    'rb1.request.json': body([user('count the files')], { type: 'create' }),
    'rq-rb1.response.json': { id: 'msg_1', model: 'claude-opus-5-5', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '<REDACTED>', signature: SIG }, tu],
      usage: { input_tokens: 10, output_tokens: 5 } },
    'rb2.request.json': body([result], { type: 'continue', previous_message_id: 'msg_1' }),
    'rq-rb2.response.json': { id: 'msg_2', model: 'claude-opus-5-5', role: 'assistant', stop_reason: 'end_turn', content: answer.content },
    'rb3.request.json': body(conv3, { type: 'create' }),
    // Saved as the raw event stream.
    'rq-rb3.response.json': sse([
      { type: 'message_start', message: { id: 'msg_3', model: 'claude-opus-5-5', role: 'assistant', content: [], usage: { input_tokens: 3 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'One hidden ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'file.' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    ]),
    'rb4.request.json': { ...body([...conv3, { role: 'assistant', content: [{ type: 'text', text: 'One hidden file.' }] }, user('suggest the next prompt')]), system: 'Suggest a prompt.' },
    'rb5.request.json': body([user('write it down')], { type: 'create' }),
    'rb6.request.json': body([user('write it down')], { type: 'create' }),
    'rq-rb6.response.json': { id: 'msg_6', model: 'claude-opus-5-5', role: 'assistant', stop_reason: 'refusal', stop_details: { category: 'cyber', explanation: 'Not this.', recommended_model: 'claude-sonnet-5-5' }, content: [] },
    'rb7.request.json': { ...body([user('look around')]), model: 'claude-haiku-5-5', system: 'You are an explorer.' },
    'rq-rb7.response.json': { id: 'msg_7', model: 'claude-haiku-5-5', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Looked.' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(40) } }] },
    'rb8.request.json': body([user('one more')], { type: 'create' }),
  };
  const events = [
    prompt(T(1), 'count the files'),
    reqBody('rb1', T(2), bodies['rb1.request.json']),
    respBody('rb1', T(3), { summary: { id: 'msg_1', stop_reason: 'tool_use' } }), ended('rb1', T(3)),
    cc('tool_decision', { tool_name: 'Bash', tool_use_id: 'tu1', request_id: 'rq-rb1', decision: 'accept', source: 'config', tool_parameters: '{"full_command":"ls"}' }, T(4)),
    cc('tool_result', { tool_name: 'Bash', tool_use_id: 'tu1', request_id: 'rq-rb1', success: 'true', duration_ms: '12', tool_result_size_bytes: '3', tool_input: '{"command":"ls"}' }, T(5)),
    reqBody('rb2', T(6), bodies['rb2.request.json']),
    respBody('rb2', T(7), { summary: { id: 'msg_2' } }), ended('rb2', T(7)),
    prompt(T(10), 'and hidden ones?'),
    reqBody('rb3', T(11), bodies['rb3.request.json']),
    respBody('rb3', T(12), { summary: { id: 'msg_3' } }), ended('rb3', T(12)),
    reqBody('rb4', T(13), bodies['rb4.request.json'], { qsrc: 'prompt_suggestion' }),
    prompt(T(20), 'write it down'),
    reqBody('rb5', T(21), bodies['rb5.request.json'], { summary: { fingerprint: 'fp-same' } }),
    cc('api_error', { request_body_id: 'rb5', request_id: 'rq-rb5', model: 'claude-opus-5-5', status_code: '529', error: 'Overloaded', attempt: '1', duration_ms: '50' }, T(22)),
    reqBody('rb6', T(23), bodies['rb6.request.json'], { summary: { fingerprint: 'fp-same' } }),
    cc('api_refusal', { request_body_id: 'rb6', request_id: 'rq-rb6', model: 'claude-opus-5-5', category: 'cyber' }, T(24)),
    respBody('rb6', T(24), { summary: { id: 'msg_6', stop_reason: 'refusal', stop_details: { category: 'cyber', explanation: 'Not this.', recommended_model: 'claude-sonnet-5-5' } } }), ended('rb6', T(24)),
    reqBody('rb7', T(25), bodies['rb7.request.json'], { qsrc: 'agent:builtin:Explore', agent: 'acompact-1234abcd' }),
    respBody('rb7', T(26), { qsrc: 'agent:builtin:Explore', agent: 'acompact-1234abcd', summary: { id: 'msg_7', model: 'claude-haiku-5-5' } }),
    ended('rb7', T(26), { qsrc: 'agent:builtin:Explore', agent: 'acompact-1234abcd' }),
    reqBody('rb8', T(30), bodies['rb8.request.json']),
    prompt(T(40), '/exit', { command_name: 'exit', command_source: 'builtin' }),
  ];
  return { events, bodies };
}
const calls = out => out.items.filter(i => i.type === 'model_call');
const callOf = (out, n) => calls(out).find(c => c.call === n);

test('a Claude Code session: every request with its responses or the reason it has none, oldest first', () => {
  const { events, bodies } = claudeSession();
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }, bodies), sessionId: 'cc-1' });
  assert.equal(out.format, FORMAT);
  assert.equal(out.session.agent, 'Claude Code');
  assert.equal(out.session.id, 'cc-1');
  assert.equal(out.session.title, 'count the files');
  assert.equal(out.session.exited, new Date(T(40)).toISOString());
  assert.deepEqual(out.session.models, ['claude-opus-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(calls(out).map(c => c.model.requested), [...Array(6).fill('claude-opus-5-5'), 'claude-haiku-5-5', 'claude-opus-5-5']);
  assert.equal(out.session.totals.model_calls, 8);
  assert.equal(out.session.totals.refused, 1);
  // Oldest first, prompts between the calls they started.
  const times = out.items.map(i => Date.parse(i.time));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.deepEqual(out.items.map(i => i.type === 'model_call' ? i.call : i.type),
    ['user_prompt', 1, 2, 'user_prompt', 3, 4, 'user_prompt', 5, 6, 7, 8, 'user_prompt']);
  assert.equal(out.items.at(-1).command, '/exit');
  // Every call names its agent, its query source and the model it asked for and got.
  for (const c of calls(out)) { assert.ok(c.agent && c.model.requested, `call ${c.call}`); assert.ok(c.outcome, `call ${c.call}`); }
  assert.deepEqual(calls(out).map(c => c.outcome), ['completed', 'completed', 'completed', 'no_response', 'error', 'refused', 'completed', 'no_response']);
  for (const c of calls(out)) assert.equal(c.outcome === 'no_response', c.no_response_reason != null, `call ${c.call}`);
});

test('requests: shared system prompts and tools, thinking and cache markers left out, the response and its tool call', () => {
  const { events, bodies } = claudeSession();
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }, bodies), sessionId: 'cc-1' });
  const c1 = callOf(out, 1);
  assert.deepEqual(c1.model, { requested: 'claude-opus-5-5', responded: 'claude-opus-5-5' });
  // The billing header, which changes with every request, is gone; one copy of each prompt.
  assert.equal(c1.request.system, 'system-1');
  assert.equal(out.shared.system_prompts['system-1'], 'You are a careful agent.');
  assert.equal(callOf(out, 2).request.system, 'system-1');
  assert.deepEqual(out.shared.tool_sets['tools-1'], [{ name: 'Bash', description: 'Runs a command', input_schema: { type: 'object' } }]);
  assert.equal(c1.request.thinking, 'adaptive');
  assert.equal(c1.request.effort, 'high');
  assert.equal(c1.request.thread, 'create');
  // The response: redacted thinking kept as a marker, without its signature.
  const r = c1.responses[0];
  assert.equal(r.kind, 'response');
  assert.equal(r.stop_reason, 'tool_use');
  assert.deepEqual(r.content, [{ type: 'thinking', redacted: true }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }]);
  assert.deepEqual(r.usage, { input_tokens: 10, output_tokens: 5, cache_read_tokens: 100, cache_write_tokens: 20 });
  assert.equal(r.cost_usd, 0.1);
  assert.equal(r.duration_ms, 900);
  assert.equal(r.time_to_first_token_ms, 300);
  // The tool call it asked for, without repeating the input the response holds.
  assert.deepEqual(c1.tool_calls, [{ tool_use_id: 'tu1', name: 'Bash', time: new Date(T(4)).toISOString(), decision: 'accept', decision_source: 'config',
    status: 'succeeded', duration_ms: 12, result_size_bytes: 3, provenance: { status: 'no_match' } }]);
  assert.ok(!JSON.stringify(out).includes(SIG));
  assert.ok(!JSON.stringify(out).includes('cache_control'));
});

test('bodies logged inside the events (OTEL_LOG_RAW_API_BODIES=1) export as bodies saved to files do', () => {
  const { events, bodies } = claudeSession();
  const files = exportSession({ dataDir: dataDir({ 'cc-1': events }, bodies), sessionId: 'cc-1' });
  // As the server stores an inline body: in `payload`, parsed when it is JSON, else the text.
  const inline = events.map(e => {
    if (!e.payload_ref) return e;
    const { payload_ref, ...rest } = e;
    return { ...rest, payload: bodies[payload_ref] };
  });
  const out = exportSession({ dataDir: dataDir({ 'cc-1': inline }), sessionId: 'cc-1' });
  assert.ok(callOf(out, 1).request.body_available);
  assert.equal(callOf(out, 3).responses[0].content[0].text, 'One hidden file.');   // an event stream, kept as text
  assert.deepEqual(out.items, files.items);
  assert.deepEqual(out.shared, files.shared);
});

test('requests send only what is new: a continue request as is, a full one without the conversation before it', () => {
  const { events, bodies } = claudeSession();
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }, bodies), sessionId: 'cc-1' });
  const c2 = callOf(out, 2);
  assert.equal(c2.request.continues.call, 1);
  assert.equal(c2.request.continues.previous_message_id, 'msg_1');
  assert.deepEqual(c2.request.messages, [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a\nb' }] }]);
  // A new thread resends the conversation, the tool input rewritten and a note added in between:
  // the known messages are left out, and the new ones say where they were.
  const c3 = callOf(out, 3);
  assert.equal(c3.request.messages_total, 6);
  assert.equal(c3.request.messages_left_out.count, 4);
  assert.equal(c3.request.messages_left_out.from_call, 2);
  assert.match(c3.request.messages_left_out.note, /gives its position/);
  assert.deepEqual(c3.request.messages, [{ position: 3, role: 'system', content: 'The date has changed.' }, { position: 5, ...user('and hidden ones?') }]);
  // The prompt suggestion forks the main conversation: only its own message is new.
  const c4 = callOf(out, 4);
  assert.equal(c4.query_source, 'prompt_suggestion');
  assert.equal(c4.request.system, 'system-2');
  assert.equal(c4.request.messages_left_out.from_call, 3);
  assert.equal(c4.request.messages_left_out.count, 7);
  assert.match(c4.request.messages_left_out.note, /the messages shown follow them/);
  assert.deepEqual(c4.request.messages, [user('suggest the next prompt')]);
  // A response saved as its event stream is rebuilt.
  assert.deepEqual(c3.responses[0].content, [{ type: 'text', text: 'One hidden file.' }]);
  assert.equal(c3.responses[0].stop_reason, 'end_turn');
});

test('--full-messages keeps every message, and rebuilds the conversation of a continue request', () => {
  const { events, bodies } = claudeSession();
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }, bodies), sessionId: 'cc-1', fullMessages: true });
  const c2 = callOf(out, 2);
  assert.equal(c2.request.messages_total, 3);
  assert.equal(c2.request.messages[0].content[0].text, 'count the files');
  assert.equal(c2.request.messages[1].role, 'assistant');
  assert.match(c2.request.messages_rebuilt, /rebuilt/);
  assert.equal(callOf(out, 3).request.messages.length, 6);
  assert.equal(callOf(out, 3).request.messages_left_out, undefined);
});

test('calls without a normal response: errors, a retry of the same request, a refusal, a dropped suggestion, the exit', () => {
  const { events, bodies } = claudeSession();
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }, bodies), sessionId: 'cc-1' });
  const c5 = callOf(out, 5);
  assert.equal(c5.outcome, 'error');
  assert.equal(c5.outcome_detail, '529 Overloaded');
  assert.deepEqual(c5.responses, [{ kind: 'error', time: new Date(T(22)).toISOString(), model: 'claude-opus-5-5', status_code: 529, error: 'Overloaded', attempt: 1, duration_ms: 50 }]);
  const c6 = callOf(out, 6);
  assert.equal(c6.request.same_request_as_call, 5);
  assert.equal(c6.outcome, 'refused');
  assert.equal(c6.outcome_detail, 'category cyber; Not this.; the API suggests retrying on claude-sonnet-5-5');
  assert.deepEqual(c6.responses.map(r => r.kind), ['refusal', 'response']);
  assert.deepEqual(c6.responses[1].stop_details, { category: 'cyber', explanation: 'Not this.', recommended_model: 'claude-sonnet-5-5' });
  assert.match(callOf(out, 4).no_response_reason, /prompt suggestion dropped/);
  assert.equal(callOf(out, 4).responses.length, 0);
  assert.equal(callOf(out, 8).no_response_reason, 'the session exited before a response was logged');
});

test('a subagent call names the subagent; images keep their type but not their data', () => {
  const { events, bodies } = claudeSession();
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }, bodies), sessionId: 'cc-1' });
  const c7 = callOf(out, 7);
  assert.equal(c7.agent, 'a1234abcd');
  assert.equal(c7.query_source, 'agent:builtin:Explore');
  assert.deepEqual(c7.model, { requested: 'claude-haiku-5-5', responded: 'claude-haiku-5-5' });
  assert.ok(out.agents.some(a => a.id === 'a1234abcd' && a.parent === 'main'), JSON.stringify(out.agents));
  assert.deepEqual(c7.responses[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '[40 base64 characters left out]' } });
  // Its first request is not compared with another agent's conversation.
  assert.equal(c7.request.messages_left_out, undefined);
});

test('--tool-names-only and --max-chars make the export smaller', () => {
  const { events, bodies } = claudeSession();
  const dir = dataDir({ 'cc-1': events }, bodies);
  const out = exportSession({ dataDir: dir, sessionId: 'cc-1', toolNamesOnly: true, maxChars: 10 });
  assert.deepEqual(out.shared.tool_sets['tools-1'], ['Bash']);
  assert.equal(out.shared.system_prompts['system-1'], 'You are a …[14 more characters cut]');
});

test('a response discarded by Claude Code says so and names the call that left it out', () => {
  seq = 0;
  // The page judges from the summaries' content keys (src/model.rs); no bodies were captured.
  const r = (rb, ts, s) => reqBody(rb, ts, null, { ref: null, summary: { n_messages: s.keys.length, ...s } });
  const p = (rb, ts, s) => respBody(rb, ts, { ref: null, summary: s });
  const events = [
    prompt(T(1), 'do it'),
    r('rb1', T(2), { thread: 'create', keys: ['u:do it'], anchor: ['u:do it'] }), p('rb1', T(3), { id: 'msg_1', keys: ['s:1', 't:tu1'], stop_reason: 'tool_use' }), ended('rb1', T(3)),
    r('rb2', T(4), { thread: 'continue', previous_message_id: 'msg_1', keys: ['r:tu1'], anchor: ['r:tu1'] }), p('rb2', T(9), { id: 'msg_2', keys: ['s:2'], text: 'half' }), ended('rb2', T(9)),
    prompt(T(20), 'retry'),
    r('rb3', T(21), { thread: 'create', keys: ['u:do it', 's:1', 't:tu1', 'r:tu1', 'u:retry'], anchor: ['u:retry'] }), p('rb3', T(25), { id: 'msg_3', keys: ['x:ok'], text: 'ok' }), ended('rb3', T(25)),
  ];
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }), sessionId: 'cc-1' });
  const c2 = callOf(out, 2);
  assert.equal(c2.outcome, 'discarded');
  assert.equal(c2.discarded_by_call, 3);
  assert.match(c2.outcome_detail, /discarded this response/);
  // What arrived is still shown, and the call still costs.
  assert.equal(c2.responses[0].text, 'half');
  assert.equal(c2.responses[0].cost_usd, 0.1);
  assert.equal(out.session.totals.discarded, 1);
  assert.equal(c2.request.body_available, false);
  assert.equal(c2.request.body_unavailable, undefined);
  assert.ok(out.notes.some(n => /no request body/.test(n)));
});

test('a call whose end was never logged, and that its agent moved past, is abandoned', () => {
  seq = 0;
  const r = (rb, ts, prev) => reqBody(rb, ts, null, { ref: null, summary: { thread: 'continue', previous_message_id: prev, n_messages: 1 } });
  const events = [
    r('rb1', T(1), 'msg_0'),
    r('rb2', T(2), 'msg_1'), respBody('rb2', T(3), { ref: null, summary: { id: 'msg_2' } }), ended('rb2', T(3)),
    // A body file that is gone: the request says so.
    reqBody('rb3', T(4), null, { ref: 'gone.request.json', summary: { last_user_text: 'hi', n_messages: 3 } }),
  ];
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }), sessionId: 'cc-1' });
  assert.match(callOf(out, 1).no_response_reason, /has since finished a later call/);
  assert.match(callOf(out, 3).no_response_reason, /still waiting when the capture ended/);
  assert.deepEqual(callOf(out, 3).request, { body_available: false, body_unavailable: 'body file not found: gone.request.json', messages_total: 3, last_user_text: 'hi' });
});

// ------------------------------------------------------------------ Codex, which logs no bodies
const CX = { 'service.name': 'codex_cli_rs', 'service.version': '0.174.0' };
let ns = 0;
const cx = (name, attrs, ts, thread = 'root') => ({ id: 0, kind: 'log', name, ts_ms: ts, seq: null, time_ns: ts * 1e6 + ++ns, session_id: thread, received_ms: ts,
  attrs: { 'event.name': name, 'conversation.id': thread, model: 'gpt-6.2-astra', ...attrs }, resource: CX });
function codexSession() {
  const done = (ts, thread) => cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '100', cached_token_count: 50, output_token_count: '7', ttft_ms: 9 }, ts, thread);
  const spawn = cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: 'root', receiver_thread_id: 'kid' }, T(5));
  return {
    root: [
      cx('codex.user_prompt', { prompt: 'fix it', prompt_length: '6' }, T(1)),
      cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, T(2)),
      cx('codex.tool_decision', { call_id: 'c1', tool_name: 'exec_command', decision: 'approved', source: 'Config' }, T(3)),
      cx('codex.tool_result', { call_id: 'c1', tool_name: 'exec_command', arguments: '{"cmd":"false"}', output: 'Process exited with code 1', success: 'true', duration_ms: '40' }, T(3)),
      done(T(4)),
      spawn, spawn,   // a retried batch wrote it twice
      cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, T(6)),
      cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, T(8)),
      done(T(9)),
      cx('codex.agent_response', { response: 'Fixed.' }, T(10)),
    ],
    kid: [cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, T(7), 'kid'), done(T(7.5), 'kid')],
  };
}

test('a Codex session: model, tokens, answer, tool calls with output, interrupted calls and no cost', () => {
  const out = exportSession({ dataDir: dataDir(codexSession()), sessionId: 'root' });
  assert.equal(out.session.agent, 'Codex');
  assert.equal(out.session.totals.cost_note, 'no cost was logged');
  assert.equal(out.session.totals.cost_usd, undefined);
  assert.ok(out.notes.some(n => /Codex logs no request or response bodies/.test(n)));
  const cs = calls(out);
  assert.deepEqual(cs.map(c => [c.agent, c.outcome]), [['main', 'completed'], ['main', 'no_response'], ['kid', 'completed'], ['main', 'completed']]);
  assert.deepEqual(cs[0].request, { body_available: false });
  assert.deepEqual(cs[0].responses[0].usage, { input_tokens: 50, output_tokens: 7, cache_read_tokens: 50, cache_write_tokens: 0 });
  assert.deepEqual(cs[0].tool_calls.map(t => [t.name, t.status, t.output]), [['exec_command', 'failed', 'Process exited with code 1']]);
  assert.deepEqual(cs[0].tool_calls[0].input, { cmd: 'false' });
  assert.match(cs[1].no_response_reason, /interrupted/);
  assert.equal(cs[3].responses[0].text, 'Fixed.');
  assert.ok(out.agents.some(a => a.id === 'kid' && a.parent === 'main'), JSON.stringify(out.agents));
});

test('a subagent thread or a unique prefix of an id finds its session', () => {
  const dir = dataDir(codexSession());
  const out = exportSession({ dataDir: dir, sessionId: 'kid' });
  assert.equal(out.session.id, 'root');
  assert.ok(out.notes.some(n => /kid is a subagent thread/.test(n)));
  assert.equal(exportSession({ dataDir: dir, sessionId: 'ro' }).session.id, 'root');
  assert.throws(() => exportSession({ dataDir: dir, sessionId: 'nope' }), /no session "nope"/);
  assert.throws(() => exportSession({ dataDir: dir, sessionId: '' }), /give a session id/);
  assert.throws(() => exportSession({ dataDir: path.join(dir, 'missing'), sessionId: 'root' }), /no events folder/);
  const two = dataDir({ 'ab-1': [cc('user_prompt', { prompt: 'x' }, T(1), { session: 'ab-1' })], 'ab-2': [cc('user_prompt', { prompt: 'y' }, T(2), { session: 'ab-2' })] });
  assert.throws(() => exportSession({ dataDir: two, sessionId: 'ab' }), /matches more than one session: ab-1, ab-2/);
});

// ------------------------------------------------------------------ pieces

test('stored events load as the store loads them: bad lines skipped, retried copies dropped, sorted', () => {
  seq = 0;
  const a = cc('user_prompt', { prompt: 'second' }, T(2)), b = cc('user_prompt', { prompt: 'first' }, T(1));
  const dir = dataDir({ 'cc-1': [a, a, b, '{"cut short', Buffer.from([0x7b, 0xff, 0xfe]), JSON.stringify([1]), cc('user_prompt', {}, T(3)).attrs && '{"kind":"log"}'] });
  const { events, bad } = readEvents(path.join(dir, 'events'));
  assert.deepEqual(events.map(e => e.attrs.prompt), ['first', 'second']);
  assert.deepEqual(events.map(e => e.id), [1, 2]);
  assert.equal(bad, 4);
  // Spans keep their identity; other exporters' logs without a sequence are all kept.
  const sp = { kind: 'span', name: 's', ts_ms: 1, session_id: 'x', received_ms: 1, span: { trace_id: 't', span_id: 'p' } };
  const other = { kind: 'log', name: 'n', ts_ms: 1, seq: null, time_ns: 5, session_id: 'x', received_ms: 1, attrs: {}, resource: {} };
  const dir2 = dataDir({ x: [sp, sp, other, other, { ...sp, span: {} }, { ...sp, span: {} }] });
  assert.equal(readEvents(path.join(dir2, 'events')).events.length, 5);
  const out = exportSession({ dataDir: dir, sessionId: 'cc-1' });
  assert.ok(out.notes.includes('4 unreadable stored line(s) were skipped.'));
});

test('a line with invalid UTF-8 is skipped, as the store skips it, even when it parses once repaired', () => {
  seq = 0;
  const good = cc('user_prompt', { prompt: 'kept' }, T(1));
  // Valid JSON around a byte that is not UTF-8: decoding it leniently would make it a prompt "bad\uFFFD".
  const text = JSON.stringify(cc('user_prompt', { prompt: 'bad' }, T(2))), at = text.indexOf('"bad"') + 4;
  const line = Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at))]);
  // A byte-order mark is not JSON to the store either.
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(cc('user_prompt', { prompt: 'bom' }, T(3))))]);
  const dir = dataDir({ 'cc-1': [good, line, bom] });
  const { events, bad } = readEvents(path.join(dir, 'events'));
  assert.deepEqual(events.map(e => e.attrs.prompt), ['kept']);
  assert.equal(bad, 2);
});

test('a last line without a newline still loads, and blank lines are not unreadable ones', () => {
  seq = 0;
  const dir = dataDir({ 'cc-1': [cc('user_prompt', { prompt: 'one' }, T(1)), ' \t\r', ''] });
  fs.writeFileSync(path.join(dir, 'events', 'cc-2.jsonl'), JSON.stringify(cc('user_prompt', { prompt: 'two' }, T(2), { session: 'cc-2' })));
  const { events, bad } = readEvents(path.join(dir, 'events'));
  assert.deepEqual(events.map(e => e.attrs.prompt), ['one', 'two']);
  assert.equal(bad, 0);
});

test('bodies are read only from inside the raw-bodies folder', () => {
  const dir = dataDir({}, { 'in.json': { a: 1 }, 'text.json': 'data: x' });
  const raw = path.join(dir, 'raw-bodies');
  fs.writeFileSync(path.join(dir, 'secret.json'), '{}');
  fs.symlinkSync(path.join(dir, 'secret.json'), path.join(raw, 'link.json'));
  assert.deepEqual(readBody(raw, 'in.json'), { body: { a: 1 } });
  assert.deepEqual(readBody(raw, 'text.json'), { body: 'data: x' });
  assert.match(readBody(raw, 'link.json').error, /outside the raw-bodies folder/);
  assert.match(readBody(raw, '../secret.json').error, /outside the raw-bodies folder/);
  assert.match(readBody(raw, 'none.json').error, /not found/);
  assert.match(readBody(raw, null).error, /no body/);
  assert.match(readBody(path.join(dir, 'nowhere'), 'in.json').error, /raw-bodies folder not found/);
});

test('a response stream is rebuilt into one message', () => {
  const msg = fromSse([
    'event: message_start', 'data: {"type":"message_start","message":{"id":"m","content":[]}}',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t","name":"Bash","input":{}}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":"}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"1}"}}',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hm"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"s"}}',
    'data: {"type":"content_block_delta","index":5,"delta":{"type":"text_delta","text":"lost"}}',
    'data: not json',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
  ].join('\n'));
  assert.deepEqual(msg, { id: 'm', stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'tool_use', id: 't', name: 'Bash', input: { a: 1 } }] });
  // An argument cut off mid-stream stays as it started; no message start, no message.
  const cut = fromSse('data: {"type":"message_start","message":{"id":"m"}}\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","input":{}}}\ndata: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\\"a"}}');
  assert.deepEqual(cut.content, [{ type: 'tool_use', input: {} }]);
  assert.equal(fromSse('data: {"type":"ping"}'), null);
});

test('a response stream with parts missing keeps what it has', () => {
  const msg = fromSse([
    'data: {"type":"message_start"}',
    'data: {"type":"message_start","message":{"id":"m"}}',
    'data: {"type":"content_block_start","index":0}',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"text"}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta"}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hi"}}',
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"thinking"}}',
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"thinking_delta"}}',
    'data: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","input":{}}}',
    'data: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta"}}',
    'data: {"type":"content_block_delta","index":3}',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}',
  ].join('\r\n'));
  assert.deepEqual(msg, { id: 'm', stop_reason: 'end_turn', usage: { output_tokens: 7 },
    content: [null, { type: 'text', text: 'hi' }, { type: 'thinking', thinking: '' }, { type: 'tool_use', input: {} }] });
  // A delta before any message start changes nothing.
  assert.equal(fromSse('data: {"type":"message_delta","delta":{"stop_reason":"x"}}'), null);
  assert.deepEqual(cleanBlock({ type: 'image', source: { type: 'base64', media_type: 'image/png' } }),
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '[0 base64 characters left out]' } });
});

test('the page\'s logic is loaded from the assets, and a page it cannot read is an error', () => {
  const app = loadPage();
  assert.equal(typeof app.Graph.buildGraph, 'function');
  assert.equal(String(app.S.sessions.size), '0');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-assets-'));
  scratch.push(dir);
  fs.writeFileSync(path.join(dir, 'index.html'), '<p>no script</p>');
  assert.throws(() => loadPage(dir), /expected one inline script in index.html, found 0/);
  assert.throws(() => exportSession({ dataDir: dataDir({ 'cc-1': [prompt(T(1), 'hi')] }), sessionId: 'cc-1', assetsDir: dir }), /expected one inline script/);
});

test('content blocks lose what only the API needs', () => {
  assert.deepEqual(cleanBlock({ type: 'thinking', thinking: 'visible', signature: 's' }), { type: 'thinking', thinking: 'visible' });
  assert.deepEqual(cleanBlock({ type: 'redacted_thinking', data: 'x' }), { type: 'redacted_thinking', redacted: true });
  assert.deepEqual(cleanBlock({ type: 'tool_result', tool_use_id: 't', cache_control: {}, content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'QQ==' } }] }),
    { type: 'tool_result', tool_use_id: 't', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: '[4 base64 characters left out]' } }] });
  assert.equal(cleanBlock('text'), 'text');
  assert.deepEqual(cleanBlock([1]), [1]);
});

// ------------------------------------------------------------------ command line

test('command-line options', () => {
  assert.deepEqual(parseArgs(['s', '--data-dir', 'd', '--raw-bodies-dir', 'r', '-o', 'f', '--full-messages', '--tool-names-only', '--max-chars', '9', '--compact']),
    { dataDir: 'd', sessionId: 's', rawDir: 'r', out: 'f', fullMessages: true, toolNamesOnly: true, maxChars: 9, compact: true });
  assert.throws(() => parseArgs(['--out']), /--out needs a value/);
  assert.throws(() => parseArgs(['--max-chars', '0']), /positive number/);
  assert.throws(() => parseArgs(['--what']), /unknown option --what/);
  assert.throws(() => parseArgs(['a', 'b']), /one session id/);
});

test('main writes the export, or says what went wrong', () => {
  const { events, bodies } = claudeSession();
  const dir = dataDir({ 'cc-1': events }, bodies);
  const sink = () => { const s = { text: '', write: t => { s.text += t; } }; return s; };
  let o = sink(), e = sink();
  assert.equal(main(['--help'], { stdout: o, stderr: e }), 0);
  assert.match(o.text, /^usage:/);
  assert.equal(main([], { stdout: o, stderr: e }), 2);
  assert.equal(main(['--bad'], { stdout: o, stderr: e }), 2);
  assert.match(e.text, /unknown option --bad/);
  e = sink();
  assert.equal(main(['zz', '--data-dir', dir], { stdout: o, stderr: e }), 1);
  assert.equal(e.text, 'error: no session "zz" in the stored events\n');
  o = sink();
  assert.equal(main(['cc-1', '--data-dir', dir, '--compact'], { stdout: o, stderr: e }), 0);
  assert.equal(o.text.split('\n').length, 2);
  assert.equal(JSON.parse(o.text).session.id, 'cc-1');
  const file = path.join(dir, 'out.json');
  assert.equal(main(['cc-1', '--data-dir', dir, '--out', file], { stdout: o, stderr: e }), 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 12);
});

test('the script runs from the command line', () => {
  const { events, bodies } = claudeSession();
  const dir = dataDir({ 'cc-1': events }, bodies);
  const r = spawnSync(process.execPath, [SCRIPT, 'cc-1', '--data-dir', dir, '--compact'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).session.totals.model_calls, 8);
  const bad = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^usage:/);
});

test('a call the API answered on a fallback model names both models', () => {
  seq = 0;
  const events = [
    reqBody('rb1', T(1), body([user('hi')])),
    respBody('rb1', T(2), { summary: { id: 'msg_1', model: 'claude-sonnet-5-5', fallbacks: [{ from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' }] } }),
    ended('rb1', T(2)),
  ];
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }, {
    'rb1.request.json': body([user('hi')]),
    'rq-rb1.response.json': { id: 'msg_1', model: 'claude-sonnet-5-5', stop_reason: 'end_turn',
      content: [{ type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-sonnet-5-5' } }, { type: 'text', text: 'Hello.' }] },
  }), sessionId: 'cc-1' });
  const c = callOf(out, 1);
  assert.equal(c.outcome, 'answered_by_fallback_model');
  assert.deepEqual(c.model, { requested: 'claude-opus-5-5', responded: 'claude-sonnet-5-5', fallbacks: [{ refused_by: 'claude-opus-5-5', answered_by: 'claude-sonnet-5-5' }] });
  assert.equal(out.session.totals.fallback, 1);
});

test('calls known only from spans, errors after retries, refusals retried elsewhere and bodies without messages', () => {
  seq = 0;
  const span = (name, attrs, from, to, id, parent = '') => ({ id: 0, kind: 'span', name, ts_ms: T(from), end_ts_ms: T(to), session_id: 'cc-1', received_ms: T(to), ingest_seq: 0,
    attrs: { 'session.id': 'cc-1', ...attrs }, resource: CC, span: { trace_id: 't', span_id: id, parent_span_id: parent } });
  const events = [
    prompt(T(0), 'go'),
    // Traces only: a call, a tool and a failed call.
    span('claude_code.llm_request', { request_id: 'rq1', model: 'claude-opus-5-5', input_tokens: '10', output_tokens: '3', duration_ms: '900', ttft_ms: '200', success: 'true',
      stop_reason: 'tool_use', query_source: 'repl_main_thread' }, 1, 2, 'a1'),
    span('claude_code.tool', { tool_use_id: 'tu1', tool_name: 'Bash', full_command: 'ls' }, 3, 4, 'b1'),
    span('claude_code.tool.execution', { tool_use_id: 'tu1', success: 'true' }, 3, 4, 'b2', 'b1'),
    span('claude_code.llm_request', { request_id: 'rq2', model: 'claude-opus-5-5', success: 'false', status_code: '500', error: 'boom', query_source: 'repl_main_thread' }, 5, 6, 'a2'),
    // An inline body with a plain-text system prompt and no messages, that ran out of retries.
    cc('api_request_body', { request_body_id: 'rb3', model: 'claude-opus-5-5', query_source: 'repl_main_thread' }, T(7),
      { extra: { payload: { model: 'claude-opus-5-5', system: 'Plain system.' }, summary: { model: 'claude-opus-5-5', fingerprint: 'f3' } } }),
    cc('api_retries_exhausted', { request_body_id: 'rb3', request_id: 'rq3', model: 'claude-opus-5-5', error: 'Overloaded', attempt: '10' }, T(8)),
    // An inline body cut off (not JSON), refused and retried on another model.
    cc('api_request_body', { request_body_id: 'rb4', model: 'claude-opus-5-5', query_source: 'repl_main_thread' }, T(9),
      { extra: { payload: '{"model":"claude-op', summary: { model: 'claude-opus-5-5', fingerprint: 'f4' } } }),
    cc('api_refusal', { request_body_id: 'rb4', request_id: 'rq4', model: 'claude-opus-5-5', category: 'cyber', server_fallback_hop: 'true' }, T(10)),
  ];
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }), sessionId: 'cc-1' });
  const [c1, c2, c3, c4] = calls(out);
  assert.deepEqual(c1.responses, [{ kind: 'response', time: new Date(T(1)).toISOString(), model: 'claude-opus-5-5', stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 3 }, duration_ms: 900, time_to_first_token_ms: 200 }]);
  assert.equal(c1.outcome, 'completed');
  assert.deepEqual(c2.responses.map(r => [r.kind, r.status_code, r.error]), [['error', 500, 'boom']]);
  assert.equal(c2.outcome, 'error');
  assert.equal(out.items.find(i => i.type === 'tool_call').status, 'succeeded');
  assert.deepEqual(c3.request, { body_available: true, system: 'system-1', messages_total: 0, messages: [] });
  assert.equal(out.shared.system_prompts['system-1'], 'Plain system.');
  assert.deepEqual(c3.responses.map(r => [r.kind, r.attempts]), [['retries_exhausted', 10]]);
  assert.equal(c4.request.body_unavailable, 'the request body could not be parsed');
  assert.deepEqual(c4.responses.map(r => [r.kind, r.category]), [['refusal_retried_on_another_model', 'cyber']]);
});

test('compactions, finished subagents, hidden prompts and tool calls whose model call is missing are items too', () => {
  seq = 0;
  const events = [
    prompt(T(1), '<REDACTED>', { prompt_length: '12' }),
    cc('tool_decision', { tool_name: 'Edit', tool_use_id: 'tu9', request_id: 'rq-gone', decision: 'reject', source: 'user_reject' }, T(2)),
    cc('tool_decision', { tool_name: 'Bash', tool_use_id: 'tu8', decision: 'accept', source: 'config', tool_input: '{"command":"sleep 9"}' }, T(3)),
    cc('compaction', { trigger: 'auto', pre_tokens: '9000', post_tokens: '900', duration_ms: '30', success: 'true' }, T(4)),
    cc('subagent_completed', { agent_id: 'acompact-77aa88bb', agent_type: 'Explore', model: 'claude-haiku-5-5', final_model: 'claude-haiku-5-5', total_tokens: '50', total_tool_uses: '2' }, T(5)),
    cc('tool_result', { tool_name: 'Read', tool_use_id: 'tu7', success: 'false', error: 'no such file' }, T(6)),
    prompt(T(7), '/exit', { command_name: 'exit' }),
  ];
  const out = exportSession({ dataDir: dataDir({ 'cc-1': events }), sessionId: 'cc-1' });
  const strip = ({ time, ...rest }) => rest;
  assert.deepEqual(out.items.map(strip), [
    { type: 'user_prompt', agent: 'main', hidden: 'prompt not logged (12 characters)' },
    { type: 'tool_call', agent: 'main', note: 'the model call that asked for this tool is not in the capture', tool_use_id: 'tu9', name: 'Edit', decision: 'reject', decision_source: 'user_reject', status: 'rejected',
      provenance: { status: 'not_checked', reason: 'no_body', reason_text: 'no response body was logged for the call that asked for it (needs OTEL_LOG_RAW_API_BODIES)' } },
    { type: 'tool_call', agent: 'main', note: 'the model call that asked for this tool is not in the capture', tool_use_id: 'tu8', name: 'Bash', input: { command: 'sleep 9' }, decision: 'accept', decision_source: 'config',
      status: 'no_result', no_result_reason: 'no result logged (the session exited)', provenance: { status: 'not_checked', reason: 'no_body', reason_text: 'no response body was logged for the call that asked for it (needs OTEL_LOG_RAW_API_BODIES)' } },
    { type: 'compaction', agent: 'main', details: { trigger: 'auto', tokens_before: 9000, tokens_after: 900, duration_ms: 30 } },
    { type: 'subagent_completed', agent: 'main', details: { subagent: 'a77aa88bb', subagent_type: 'Explore', model: 'claude-haiku-5-5', final_model: 'claude-haiku-5-5', total_tokens: 50, total_tool_uses: 2 } },
    { type: 'tool_call', agent: 'main', note: 'the model call that asked for this tool is not in the capture', tool_use_id: 'tu7', name: 'Read', status: 'failed', error: 'no such file',
      provenance: { status: 'not_applicable', reason_text: 'provenance checks only the tools rules/provenance.toml lists as sinks (terminal commands, file writes, fetches, MCP calls, …)' } },
    { type: 'user_prompt', agent: 'main', text: '/exit', command: '/exit' },
  ]);
  assert.deepEqual(out.session.totals.model_calls, 0);
});
