// Notes of model calls and actions in the flow view (assets/flow.js): an open block of model calls has a
// note in the explanations' column, with what one of its calls sent and what came back, and an open block
// of tool calls or questions one with what a call was asked to do and its result.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const T = s => NOW - 60_000 + s * 1000;
const at = (s, o = {}) => ({ ts: T(s), session: 'f1', ...o });
const Q = { model: 'claude-opus-5-5', query_source: 'repl_main_thread' };
const tick = () => new Promise(r => setImmediate(r));
const body = e => ({ ...e, has_payload: true });
const said = (text, chars = text.length) => ({ text, chars });
const SENT = { before: 0, left_out: 0, texts: [], results: [], others: [] };
const GOT = { text: said(''), thinking: said(''), thinking_hidden: false, stop_reason: 'end_turn', tools: [], others: [] };
beforeEach(reset);

// One turn: request n, its answer and end, and the terminal command it asked for.
const turn = (s, n, { tool = true } = {}) => [
  body(log('api_request_body', { ...Q, request_body_id: 'b' + n }, at(s, { summary: { n_tools: 2, system_chars: 40 } }))),
  body(log('api_response_body', { ...Q, request_body_id: 'b' + n, request_id: 'r' + n }, at(s + 1, { summary: {} }))),
  log('api_request', { ...Q, request_id: 'r' + n, duration_ms: 1000, input_tokens: 1200, output_tokens: 300, cost_usd: 0.03 }, at(s + 1)),
  ...(tool ? [log('tool_decision', { request_id: 'r' + n, tool_use_id: 'u' + n, tool_name: 'Bash', decision: 'accept', tool_parameters: JSON.stringify({ full_command: 'step ' + n }) }, at(s + 1.1)),
    log('tool_result', { request_id: 'r' + n, tool_use_id: 'u' + n, tool_name: 'Bash', success: 'true' }, at(s + 2))] : []),
];

// The flow page of session f1. `answers`: event id -> what /api/digest answers (else it never does);
// `full`: event id -> what /api/events answers; `acts`: tool call id -> what /api/action answers, by
// what is asked for ('start', or the text to have whole), else it never does.
function page(events, answers = new Map(), full = {}, acts = {}) {
  const asked = [], actions = [], dom = fakeDom();
  const fetch = url => {
    const act = /^\/api\/action\?session=([^&]*)&call=([^&]*)(?:&whole=(\w+))?$/.exec(url)?.slice(1).map(x => x && decodeURIComponent(x));
    if (act) {
      const [session, call, whole = 'start'] = act, a = acts[call]?.[whole];
      actions.push([session, call, whole].join(' '));
      return a === undefined ? new Promise(() => {}) : a instanceof Error ? Promise.reject(a)
        : Promise.resolve(typeof a === 'number' ? { ok: false, status: a } : { ok: true, status: 200, json: () => Promise.resolve(a) });
    }
    const id = /^\/api\/digest\/(\d+)$/.exec(url)?.[1];
    const whole = full[/^\/api\/events\/(\d+)$/.exec(url)?.[1]];
    if (whole) return Promise.resolve({ ok: true, json: () => Promise.resolve(whole) });
    if (!id) return new Promise(() => {});
    asked.push(Number(id));
    const a = answers.get(Number(id));
    return a === undefined ? new Promise(() => {}) : a instanceof Error ? Promise.reject(a)
      : Promise.resolve(typeof a === 'number' ? { ok: false, status: a } : { ok: true, status: 200, json: () => Promise.resolve(a) });
  };
  const pg = load({ now: NOW, dom, fetch });
  pg.S.loaded = true;
  const add = list => { pg.addEvents(list); for (const s of pg.S.sessions.values()) if (s.dirty) pg.buildSession(s); };
  add(events);
  const draw = (sid = 'f1') => pg.Flow.render([...pg.S.sessions.values()], sid);
  // Draws until every answer asked for is shown.
  const settle = async () => { draw(); await tick(); draw(); };
  const canvas = dom.document.getElementById('fCanvas');
  const block = id => canvas.findAll('fb').find(b => b.dataset.id === id);
  const note = id => canvas.findAll('fn').find(n => n.dataset.note === id);
  const labels = n => n.findAll('fn-ph').map(h => h.children[0].textContent);
  const texts = n => n.findAll('fn-p').map(t => t.textContent);
  const lines = n => n.findAll('fn-line').map(t => t.textContent);
  draw();
  return { pg, add, asked, actions, answers, draw, settle, canvas, block, note, labels, texts, lines };
}

test('a click on a thinking block opens it and a note of its call: what the request added, and the answer', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1)];
  const p = page(evs, new Map([
    [evs[1].id, { ...SENT, before: 3, left_out: 1, texts: [said('Fix the test')], results: [{ id: 'u1', ...said('boom'), error: true }, { id: 'zz', ...said('ok'), error: false }], others: ['image'] }],
    [evs[2].id, { ...GOT, thinking_hidden: true, stop_reason: 'max_tokens', text: said('Running it.'), tools: [{ id: 'u1', name: 'Bash', ...said('command: step 1') }] }]]));
  assert.deepEqual(p.asked, [], 'nothing is read before the click');
  p.block('m:b1').click();
  p.draw();
  assert.ok(p.block('m:b1').classList.contains('open'), 'the block still lists its calls');
  assert.deepEqual(p.lines(p.note('m:b1')), ['Loading…', 'Loading…']);
  await p.settle();
  const n = p.note('m:b1');
  assert.deepEqual(p.asked, [evs[1].id, evs[2].id], 'each body once');
  assert.deepEqual(p.labels(n), ['text', '✗ failed: result of Bash · step 1', 'result of zz', 'text', '→ Bash']);
  assert.deepEqual(p.texts(n), ['Fix the test', 'boom', 'ok', 'Running it.', 'command: step 1']);
  assert.deepEqual(p.lines(n), ['Also new, not shown: image',
    "Sent along: the system prompt, 2 tool definitions, 3 earlier messages, 1 note of the agent's own.",
    'It holds thinking whose text was not logged.', 'Stop reason: max_tokens']);
  assert.match(n.findAll('fn-meta')[0].textContent, / · 1\.2k in \/ 300 out · \$0\.030 · 1\.0s$/);
  assert.equal(n.findAll('fn-nav').length, 0, 'one call: nothing to step through');
  assert.equal(p.canvas.findAll('fn-title')[0].textContent, 'Model calls');

  p.block('m:b1').click();
  p.draw();
  assert.equal(p.note('m:b1'), undefined, 'a second click closes both');
  p.block('m:b1').click();
  p.draw();
  p.note('m:b1').findAll('fn-close')[0].click();
  p.draw();
  assert.equal(p.note('m:b1'), undefined);
  assert.equal(p.block('m:b1').classList.contains('open'), false, 'so does the note\'s ✕');
  assert.equal(p.asked.length, 2, 'not read again');
});

test('a prompt, a subagent, its result and the end of the session get no note', () => {
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), log('tool_decision', { tool_use_id: 'g1', tool_name: 'Agent', decision: 'accept' }, at(1)),
    log('api_request', { model: Q.model, query_source: 'agent:custom', agent_id: 'a1111111111111111', request_id: 'q1' }, at(2)),
    log('subagent_completed', { agent_id: 'a1111111111111111', agent_type: 'general-purpose' }, at(3)), log('tool_result', { tool_use_id: 'g1', tool_name: 'Agent', success: 'true' }, at(3)),
    log('user_prompt', { prompt: '/exit', command_name: 'exit', command_source: 'builtin' }, at(5))]);
  const kinds = ['k-prompt', 'k-agent', 'k-merge', 'k-end'];
  for (const k of kinds) { const b = p.canvas.findAll('fb').find(x => x.classList.contains(k)); assert.ok(b, k); b.click(); }
  p.draw();
  assert.equal(p.canvas.findAll('fb').filter(b => b.classList.contains('open')).length, 4);
  assert.equal(p.canvas.findAll('fn').length, 0);
});

test('a merged block shows one call at a time, from the latest, and stays on it as calls join', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1), ...turn(6, 2), ...turn(10, 3)];
  const answers = new Map([1, 6, 11].map((i, n) => [evs[i].id, { ...SENT, texts: [said('sent ' + (n + 1))] }]));
  const p = page(evs, answers);
  p.block('m:b1').click();
  await p.settle();
  const nav = () => p.note('m:b1').findAll('fn-nav')[0], step = c => p.note('m:b1').findAll(c)[0];
  assert.equal(nav().textContent, '‹3 of 3›');
  assert.deepEqual(p.asked, [evs[11].id, evs[12].id], 'only the call shown is read');
  assert.equal(step('fn-next').getAttribute('disabled'), '');
  p.add(turn(14, 4));
  await p.settle();
  assert.equal(nav().textContent, '‹3 of 4›', 'the note does not change under its reader');
  step('fn-prev').click();
  await p.settle();
  assert.equal(nav().textContent, '‹2 of 4›');
  assert.deepEqual(p.texts(p.note('m:b1')), ['sent 2']);
  p.add(turn(18, 5));
  await p.settle();
  assert.equal(nav().textContent, '‹2 of 5›');
  step('fn-next').click();
  await p.settle();
  assert.deepEqual(p.texts(p.note('m:b1')), ['sent 3']);
});

test('several notes and explanations share the column, none over another, and each keeps its own', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1), ...turn(6, 2, { tool: false })];
  const p = page(evs, new Map([[evs[1].id, { ...SENT, texts: [said('long line\n'.repeat(30))] }], [evs[6].id, SENT]]));
  const explained = { state: 'done', open: false, model: 'claude-haiku-5-5', data: { summary: 'Runs a step.', explanation: '', risk: 'none', concerns: [] } };
  p.pg.Flow.F.notes.set('f1', new Map([['t:u1', explained]]));
  p.block('m:b1').click();
  p.block('m:b2').click();
  await p.settle();
  const placed = p.canvas.findAll('fn').map(n => [n.dataset.note, Number(/top:(\d+)/.exec(n.getAttribute('style'))[1])]);
  assert.deepEqual(placed.map(x => x[0]), ['m:b1', 't:u1', 'm:b2']);
  const F = p.pg.Flow, notes = F.F.callNotes;
  assert.ok(placed[1][1] >= placed[0][1] + F.noteHeight(notes.get('m:b1')), 'the explanation clears the note above');
  assert.ok(placed[2][1] >= placed[1][1] + F.noteHeight(explained));
  assert.equal(p.canvas.findAll('fn-title')[0].textContent, 'Model calls · Explanations');
  // Opened, a text pushes what is below it down.
  p.note('m:b1').findAll('fn-more')[0].click();
  p.draw();
  assert.ok(Number(/top:(\d+)/.exec(p.note('t:u1').getAttribute('style'))[1]) > placed[1][1]);
  // Closing the notes leaves the explanation, and dismissing it leaves them.
  p.block('m:b1').click(); p.block('m:b2').click();
  p.draw();
  assert.deepEqual(p.canvas.findAll('fn').map(n => n.dataset.note), ['t:u1']);
  assert.equal(p.canvas.findAll('fn-title')[0].textContent, 'Explanations');
  p.block('m:b2').click();
  p.pg.Flow.dismiss('t:u1');
  p.draw();
  assert.deepEqual(p.canvas.findAll('fn').map(n => n.dataset.note), ['m:b2']);
  // Another session shows none of them, and coming back opens none by itself.
  p.add([log('user_prompt', { prompt: 'other' }, { ts: T(0), session: 'f2' })]);
  p.draw('f2');
  p.draw('f1');
  assert.equal(p.canvas.findAll('fn').length, 0);
});

test('a long text is trimmed until opened, and says how much of it was left out', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1)];
  const p = page(evs, new Map([[evs[1].id, { ...SENT, texts: [{ text: 'x'.repeat(4000), chars: 16345 }, said('short')], more_texts: 1, more_results: 2 }], [evs[2].id, GOT]]));
  p.block('m:b1').click();
  await p.settle();
  let [long, short] = p.note('m:b1').findAll('fn-t'), [more, none] = p.note('m:b1').findAll('fn-more');
  assert.equal(long.getAttribute('style'), 'max-height:85px');
  assert.ok(long.classList.contains('clip'));
  assert.equal(more.getAttribute('hidden'), null);
  assert.equal(none.getAttribute('hidden'), '', 'nothing more to show of a short one');
  assert.ok(p.lines(p.note('m:b1')).includes('… and 3 more texts or results'));
  assert.ok(p.lines(p.note('m:b1')).includes('An empty response.'));
  more.click();
  p.draw();
  [long, short] = p.note('m:b1').findAll('fn-t'); [more] = p.note('m:b1').findAll('fn-more');
  assert.equal(long.getAttribute('style'), null);
  assert.ok(short.classList.contains('clip'), 'the other stays as it was');
  assert.match(long.textContent, /x… 12,345 more characters: the call's row in the session list has it all$/);
  assert.equal(more.textContent, 'less');
  more.click();
  p.draw();
  assert.ok(p.note('m:b1').findAll('fn-t')[0].classList.contains('clip'));
});

test('a call in flight says so, and its answer comes in when it ends', async () => {
  const [req, resp, end] = turn(2, 1);
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), req], new Map([[req.id, { ...SENT, texts: [said('go')] }], [resp.id, { ...GOT, text: said('Done.') }]]));
  p.block('m:b1').click();
  await p.settle();
  assert.ok(p.lines(p.note('m:b1')).includes('⏳ waiting for the response…'));
  assert.ok(!p.lines(p.note('m:b1')).some(t => /Not logged/.test(t)), 'nothing is missing yet');
  p.add([resp, end]);
  await p.settle();
  assert.deepEqual(p.texts(p.note('m:b1')), ['go', 'Done.']);
  assert.ok(!p.lines(p.note('m:b1')).some(t => /waiting/.test(t)));
});

test('how a call went wrong comes first', async () => {
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), log('api_error', { ...Q, request_id: 'r1', status_code: 529, error: 'overloaded', duration_ms: 500 }, at(2)),
    log('user_prompt', { prompt: 'again' }, at(5)), log('api_request', { ...Q, request_id: 'r2', duration_ms: 500, request_status: 'failed' }, at(7))]);
  p.block('m:r1').click(); p.block('m:r2').click();
  await p.settle();
  assert.deepEqual(p.lines(p.note('m:r1')), ['Not logged: needs OTEL_LOG_RAW_API_BODIES (see Setup).', '✗ 529 overloaded']);
  assert.match(p.lines(p.note('m:r2'))[1], /^✂ response cut off/);
});

test('without bodies, the note shows what the agent logged of the answer, and says so', async () => {
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1).slice(2), log('assistant_response', { request_id: 'r1', response: 'On it.' }, at(3)),
    ...turn(6, 2, { tool: false }).slice(2), log('assistant_response', { request_id: 'r2', response: '<REDACTED>' }, at(7.5))]);
  p.block('m:r1').click(); p.block('m:r2').click();
  await p.settle();
  const n = p.note('m:r1');
  assert.deepEqual([p.labels(n), p.texts(n)], [['text', '→ Bash'], ['On it.', 'step 1']]);
  assert.deepEqual(p.lines(n), ['Not logged: needs OTEL_LOG_RAW_API_BODIES (see Setup).',
    "From the agent's logs, which may hold less than the response: needs OTEL_LOG_RAW_API_BODIES (see Setup)."]);
  assert.deepEqual([p.texts(p.note('m:r2')), p.lines(p.note('m:r2')).length], [[], 2], 'a redacted text is not logged');
  assert.deepEqual(p.asked, []);
});

test('a Codex call says that its telemetry holds no bodies, and shows its text and tools', async () => {
  const cx = (name, attrs, s) => log(name, { 'conversation.id': 'f1', ...attrs }, at(s));
  const p = page([cx('codex.user_prompt', { prompt: 'go' }, 0), cx('codex.websocket_request', { model: 'gpt-5.5', success: 'true' }, 2),
    cx('codex.tool_result', { tool_name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"ls"}', output: 'a', success: 'true' }, 3),
    cx('codex.sse_event', { 'event.kind': 'response.completed', model: 'gpt-5.5', input_token_count: 10, output_token_count: 5, ttft_ms: 5 }, 4),
    cx('codex.agent_response', { response: 'Listed.' }, 4.5)]);
  const b = p.canvas.findAll('fb').find(x => x.classList.contains('k-model'));
  b.click();
  await p.settle();
  const n = p.note(b.dataset.id);
  assert.deepEqual(p.texts(n), ['Listed.', 'ls']);
  assert.match(p.lines(n)[0], /^Not logged: Codex's telemetry holds no request or response bodies/);
});

test('of a call both records hold, the body the proxy recorded is read; one it kept no body of says so', async () => {
  const P = { ...Q, 'inspector.source': 'proxy' };
  const logged = turn(2, 1, { tool: false }), relayed = body(log('api_request_body', { ...P, request_body_id: 'p1' }, at(2, { summary: { wording: 'w' } })));
  logged[0].summary = { wording: 'w' };
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), ...logged, relayed,
    log('api_request', { ...P, request_body_id: 'p1', request_id: 'r1', 'inspector.ending': 'complete' }, at(3)),
    log('user_prompt', { prompt: 'and?' }, at(5)), log('api_request_body', { ...P, request_body_id: 'p2' }, at(6, { summary: {} })), log('api_request', { ...P, request_body_id: 'p2', request_id: 'r9', 'inspector.ending': 'complete' }, at(7))]);
  for (const b of p.canvas.findAll('fb')) if (b.classList.contains('k-model')) b.click();
  p.draw();
  assert.ok(p.asked.includes(relayed.id) && !p.asked.includes(logged[0].id), String(p.asked));
  assert.ok(p.canvas.findAll('fn-line').some(l => l.textContent === 'Not logged: the proxy recorded no body of it.'));
});

test('a body that can\'t be read says why, and a failed fetch is tried again', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1, { tool: false })];
  const p = page(evs, new Map([[evs[1].id, { error: 'body_missing' }], [evs[2].id, new Error('offline')]]));
  p.block('m:b1').click();
  await p.settle();
  assert.deepEqual(p.lines(p.note('m:b1')), ['Not shown: its body is no longer in the data folder.', 'Not shown: it could not be fetched: offline.']);
  p.answers.set(evs[2].id, 500);
  p.block('m:b1').click(); p.block('m:b1').click();
  await p.settle();
  assert.match(p.lines(p.note('m:b1'))[1], /the inspector answered HTTP 500/);
  p.answers.set(evs[2].id, { ...GOT, text: said('Here.') });
  p.block('m:b1').click(); p.block('m:b1').click();
  await p.settle();
  assert.deepEqual(p.texts(p.note('m:b1')), ['Here.']);
  assert.deepEqual(p.asked, [evs[1].id, evs[2].id, evs[2].id, evs[2].id], 'a body that is gone is not asked for again');
});

test('the note says all it leaves out, and what a request that continues a thread does not send', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1)];
  evs[1].summary = { thread: 'continue' };
  const p = page(evs, new Map([[evs[1].id, { ...SENT, others: ['image', 'image'], more_others: 2, results: [{ id: '', ...said('r'), error: false }] }],
    [evs[2].id, { ...GOT, thinking: said('Let me see.'), others: ['web_search_tool_result'], more_others: 1, tools: [{ id: 'a', name: 'WebFetch', ...said('url: x') }], more_tools: 3 }]]));
  p.block('m:b1').click();
  await p.settle();
  const n = p.note('m:b1');
  assert.deepEqual(p.labels(n), ['result of a tool call', 'thinking', '→ WebFetch']);
  assert.deepEqual(p.lines(n), ['Also new, not shown: image ×2 and 2 more', 'It goes on from an earlier response, without sending the conversation before it.',
    '… and 3 more tool calls', 'Not shown: web_search_tool_result and 1 more']);
});

test('a request that adds nothing says so, and one whose body never came does not', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1, { tool: false }), log('user_prompt', { prompt: 'on' }, at(5)), ...turn(6, 2, { tool: false })];
  evs[5].has_payload = false;
  const p = page(evs, new Map([[evs[1].id, SENT], [evs[6].id, { error: 'something new' }]]));
  p.block('m:b1').click(); p.block('m:b2').click();
  await p.settle();
  assert.ok(p.lines(p.note('m:b1')).includes('No new text or tool result.'));
  assert.deepEqual(p.lines(p.note('m:b2')), ['Not logged: its body did not arrive with it.', 'Not shown: something new.']);
});

test('a refusal and a gap in the response stream are said before the answer', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1, { tool: false })];
  evs[2].summary = { model: Q.model, stop_reason: 'refusal', stop_details: { category: 'cyber' }, stream_integrity: { status: 'incomplete' } };
  const p = page(evs, new Map([[evs[2].id, { ...GOT, stop_reason: 'refusal' }]]));
  p.block('m:b1').click();
  await p.settle();
  const l = p.lines(p.note('m:b1'));
  assert.match(l[1], /refused.*cyber/);
  assert.deepEqual(l.slice(2), ['⚠ incomplete response stream (block indices discontinuous)', 'Stop reason: refusal']);
});

test('of many logged tool calls the note lists the first, and counts the rest', async () => {
  const many = Array.from({ length: 33 }, (_, i) => log('tool_decision', { request_id: 'r1', tool_use_id: 'w' + i, tool_name: 'Read', decision: 'accept' }, at(4)));
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), turn(2, 1)[2], ...many]);
  p.block('m:r1').click();
  await p.settle();
  assert.equal(p.labels(p.note('m:r1')).length, 30);
  assert.ok(p.lines(p.note('m:r1')).includes('… and 3 more tool calls'));
});

test('once laid out, a text offers "more" by what overflows, not by the estimate', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1)];
  const p = page(evs, new Map([[evs[1].id, { ...SENT, texts: [said('short')] }]]));
  p.block('m:b1').click();
  await p.settle();
  const n = p.note('m:b1'), t = n.findAll('fn-t')[0], more = n.findAll('fn-more')[0];
  Object.assign(t, { scrollHeight: 140, clientHeight: 85 }); n.fit();
  assert.deepEqual([more.hidden, t.classList.contains('over')], [false, true]);
  Object.assign(t, { scrollHeight: 85 }); n.fit();
  assert.deepEqual([more.hidden, t.classList.contains('over')], [true, false]);
});

test('a response its agent went on without says so in its call\'s note', async () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...turn(2, 1, { tool: false }), ...turn(6, 2, { tool: false }), ...turn(10, 3, { tool: false })];
  const sent = (i, n, anchor, keys) => { evs[i].summary = { n_messages: n, thread: 'create', anchor: [anchor], keys }; };
  sent(1, 1, 'q1', ['q1']); evs[2].summary = { id: 'msg1', keys: ['x1'] };
  sent(4, 3, 'q2', ['q1', 'x1', 'q2']); evs[5].summary = { id: 'msg2', keys: ['x2'] };
  sent(7, 3, 'q2', ['q1', 'x1', 'q2']); evs[8].summary = { id: 'msg3', keys: ['x3'] };   // the second call, sent again
  const p = page(evs);
  p.block('m:b1').click();
  p.draw();
  assert.ok(!p.lines(p.note('m:b1')).some(t => /discarded/.test(t)));
  p.note('m:b1').findAll('fn-prev')[0].click();
  p.draw();
  assert.match(p.lines(p.note('m:b1'))[1], /^⚠ response discarded/);
});

test('a logged text that reached the page cut off is read whole', async () => {
  const text = log('assistant_response', { request_id: 'r1', response: 'The start…' }, at(3));
  text.truncated = true;
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), turn(2, 1)[2], text], new Map(), { [text.id]: { ...text, attrs: { ...text.attrs, response: 'The start and the rest' } } });
  p.block('m:r1').click();
  p.draw();
  assert.deepEqual(p.texts(p.note('m:r1')), ['The start…']);
  await p.settle();
  assert.deepEqual(p.texts(p.note('m:r1')), ['The start and the rest']);
});

// ------------------------------------------------------------------ asked for together, and how they ran
// Commands one response asked for, each [id, from, to] in seconds; `extra`: attributes of a call's events.
const asks = (rq, s, cmds, { listed = true, extra = {} } = {}) => [
  body(log('api_response_body', { ...Q, request_body_id: 'b' + rq, request_id: rq }, at(s, { summary: listed ? { tool_uses: cmds.map(([id]) => ({ id, name: 'Bash' })) } : {} }))),
  log('api_request', { ...Q, request_id: rq, duration_ms: 1000 }, at(s)),
  ...cmds.flatMap(([id, from, to]) => {
    const a = { request_id: rq, tool_use_id: id, tool_name: 'Bash', tool_parameters: JSON.stringify({ full_command: 'run ' + id }), ...extra[id] };
    return [log('tool_decision', { decision: 'accept', ...a }, at(from)), ...(to == null ? [] : [log('tool_result', { success: 'true', duration_ms: (to - from) * 1000, ...a }, at(to))])];
  })];
const got = cmds => ({ ...GOT, stop_reason: 'tool_use', tools: cmds.map(([id]) => ({ id, name: 'Bash', ...said('command: run ' + id) })) });
const foots = p => p.canvas.findAll('fb').filter(b => b.classList.contains('k-tool')).map(b => b.findAll('fb-f')[0].textContent);
async function askedPage(cmds, o) {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...asks('r1', 2, cmds, o), log('user_prompt', { prompt: 'next' }, at(50)),
    log('api_request', { ...Q, request_id: 'later', duration_ms: 1000 }, at(55))];
  const p = page(evs, new Map([[evs[1].id, got(cmds)]]));
  const text = () => p.block('m:br1').findAll('fb-x')[0].textContent;
  const shown = text();
  p.block('m:br1').click();
  await p.settle();
  return { p, text: shown, head: p.lines(p.note('m:br1')).find(t => /asked for .* together/i.test(t)) };
}
const HEAD = n => `Asked for ${n} tool calls together, in one response, without waiting for a result.`;

test('calls asked for in one response say so, and that they ran at the same time', async () => {
  const five = ['a', 'b', 'c', 'd', 'e'].map((id, i) => [id, 3 + i / 1000, 4 + i / 1000]);
  const { p, text, head } = await askedPage(five);
  assert.equal(text, '→ Bash ×5 · asked together, ran at the same time');
  assert.equal(head, `${HEAD(5)} The agent ran them at the same time.`);
  // Five side by side share four branches: the block that holds two does not read as two in a row.
  assert.deepEqual(foots(p), ['1 call · 1.0s', '1 call · 1.0s', '1 call · 1.0s', '2 calls · 2.0s · asked together, ran at the same time']);
});

test('a response with text says in its last line how many tools it asked for together', () => {
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), ...asks('r1', 2, [['a', 3, 4], ['b', 3, 4]])];
  evs[1].summary.text = 'Looking.';
  const p = page(evs);
  assert.equal(p.block('m:br1').findAll('fb-x')[0].textContent, 'Looking.');
  assert.match(p.block('m:br1').findAll('fb-f')[0].textContent, / · 2 tools asked together$/);
});

test('calls asked for together that ran in turn, or partly so, say that too', async () => {
  let r = await askedPage([['a', 3, 4], ['b', 4, 6]]);
  assert.equal(r.text, '→ Bash ×2 · asked together, ran one at a time');
  assert.equal(r.head, 'One response asked for 2 tool calls together. They ran one at a time.');
  assert.deepEqual(foots(r.p), ['1 call · 1.0s', '1 call · 2.0s'], 'a block each, in a frame that says it');
  reset();
  r = await askedPage([['a', 3, 4], ['b', 5, 7], ['c', 5.5, 6]]);
  assert.equal(r.text, '→ Bash ×3 · asked together, ran partly one at a time');
  assert.equal(r.head, 'One response asked for 3 tool calls together. They ran partly one at a time.');
});

test('the flow says no more than the list of calls whose times do not show that one was held back', async () => {
  // The first ended 30 ms after the response: the second may just have been on its way.
  const { p, text, head } = await askedPage([['a', 2.01, 2.03], ['b', 2.04, 3]]);
  assert.equal(p.pg.S.sessions.get('f1').rows.find(r => r.type === 'api').several.kind, 'unknown');
  assert.equal(text, '→ Bash ×2 · asked together');
  assert.equal(head, HEAD(2));
  assert.deepEqual(foots(p), ['2 calls · 980ms · asked together']);
});

test('that one Codex response asked for several calls is marked as inferred', async () => {
  const cx = (name, attrs, s) => ({ ...log(name, { 'event.name': name, 'conversation.id': 'f1', model: 'gpt-t', ...attrs }, at(s)), seq: null, resource: { 'service.name': 'codex_exec' } });
  const run = (id, from, to) => [cx('codex.tool_decision', { call_id: id, tool_name: 'exec_command', decision: 'approved', source: 'Config' }, from),
    cx('codex.tool_result', { call_id: id, tool_name: 'exec_command', arguments: `{"cmd":"run ${id}"}`, output: 'ok', success: 'true', duration_ms: String((to - from) * 1000) }, to)];
  const p = page([cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 1),
    cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '10', output_token_count: '5', ttft_ms: 9 }, 2), ...run('a', 3, 5), ...run('b', 3.5, 5.5)]);
  const think = p.canvas.findAll('fb').find(b => b.classList.contains('k-model'));
  assert.match(think.findAll('fb-x')[0].textContent, /×2 · likely asked together, ran at the same time$/);
  think.click();
  await p.settle();
  assert.ok(p.lines(p.note(think.dataset.id)).includes('Likely asked for 2 tool calls together, in one response, without waiting for a result. The agent ran them at the same time.'));
});

test('a run that is not known is not guessed: only the calls whose run was logged are counted', async () => {
  const three = [['a', 3, 5], ['b', 3.5, 4.5], ['c', 3.6, null]];
  let r = await askedPage(three);
  assert.equal(r.text, '→ Bash ×3 · asked together');
  assert.equal(r.head, `${HEAD(3)} The agent ran 2 of them at the same time.`);
  reset();
  // A rejected call never ran.
  r = await askedPage([['a', 3, 5], ['b', 3.5, null]], { extra: { b: { decision: 'reject' } } });
  assert.equal(r.head, HEAD(2));
});

test('a single call, and calls of separate responses, are not asked for together', async () => {
  const { text, head, p } = await askedPage([['a', 3, 4]]);
  assert.deepEqual([text, head], ['→ Bash', undefined]);
  assert.deepEqual(foots(p), ['1 call · 1.0s']);
  reset();
  const q = page([log('user_prompt', { prompt: 'go' }, at(0)), ...asks('r1', 2, [['a', 3, 4]]), ...asks('r2', 6, [['b', 7, 8]])]);
  assert.equal(q.block('m:br1').findAll('fb-x')[0].textContent, '→ Bash ×2 · over 2 responses');
  assert.deepEqual(foots(q), ['2 calls · 2.0s'], 'one response at a time: nothing to add');
  reset();
  // Merged turns of which one asked for two, whose times don't tell how they ran.
  const m = page([log('user_prompt', { prompt: 'go' }, at(0)), ...asks('r1', 2, [['a', 3, 4]]), ...asks('r2', 6, [['b', 6.01, 6.03], ['c', 6.04, 7.02]])]);
  assert.deepEqual(foots(m), ['3 calls · 2.0s · some asked together']);
  reset();
  // Two turns of two: four calls, but no response asked for all of them.
  const w = page([log('user_prompt', { prompt: 'go' }, at(0)), ...asks('r1', 2, [['a', 2.01, 2.03], ['b', 2.04, 3.02]]), ...asks('r2', 6, [['c', 6.01, 6.03], ['d', 6.04, 7.02]])]);
  assert.deepEqual(foots(w), ['4 calls · 2.0s · some asked together']);
});

test('without a response body, the calls that name its request tell what was asked for together', async () => {
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), ...asks('r1', 2, [['a', 3, 5], ['b', 3.1, 5]]).slice(1)]);
  p.block('m:r1').click();
  await p.settle();
  assert.ok(p.lines(p.note('m:r1')).includes(`${HEAD(2)} The agent ran them at the same time.`));
});

test('what the provider or a code-mode script ran was not asked for together with the rest', async () => {
  const two = [['srvtoolu_1', 3, 4], ['a', 3, 4]];
  assert.equal((await askedPage(two)).head, undefined);
  reset();
  const id = 'exec-01234567-89ab-cdef-0123-456789abcdef';
  assert.equal((await askedPage([['a', 3, 4], [id, 3, 4]], { listed: false })).head, undefined);
});

test('subagents started together count by their whole runs', async () => {
  const agent = (id, x, from, to) => [log('tool_decision', { request_id: 'r1', tool_use_id: id, tool_name: 'Agent', decision: 'accept' }, at(from)),
    log('api_request', { model: Q.model, query_source: 'agent:custom', agent_id: x, request_id: 'q' + x, duration_ms: 500 }, at(from + 1)),
    log('subagent_completed', { agent_id: x, agent_type: 'general-purpose', duration_ms: (to - from) * 1000 }, at(to)),
    log('tool_result', { request_id: 'r1', tool_use_id: id, tool_name: 'Agent', success: 'true', duration_ms: (to - from) * 1000 }, at(to))];
  const evs = [log('user_prompt', { prompt: 'go' }, at(0)), body(log('api_response_body', { ...Q, request_body_id: 'b1', request_id: 'r1' }, at(2, { summary: { tool_uses: [{ id: 'g1', name: 'Agent' }, { id: 'g2', name: 'Agent' }] } }))),
    log('api_request', { ...Q, request_id: 'r1', duration_ms: 1000 }, at(2)), ...agent('g1', 'a1111111111111111', 3, 9), ...agent('g2', 'a2222222222222222', 3.2, 12)];
  const p = page(evs);
  assert.match(p.block('m:b1').findAll('fb-x')[0].textContent, /asked together, ran at the same time$/);
});

// ------------------------------------------------------------------ actions
const did = (asked, result, o = {}) => ({ asked: asked == null ? null : said(asked), from_response: true, ran: null, ran_cut: [],
  result: result == null ? null : { ...said(result), error: false, note: null }, missing: result == null ? 'not_logged' : null, ...o });
const secs = n => n.findAll('fn-sec').map(x => x.textContent);
// Terminal commands [id, attributes of its result, or null while it runs], each asked for by a turn of its own.
const commands = (...cmds) => [log('user_prompt', { prompt: 'go' }, at(0)), ...cmds.flatMap(([id, end], i) => {
  const a = { tool_use_id: id, tool_name: 'Bash', tool_parameters: JSON.stringify({ full_command: 'run ' + id }) };
  return [log('tool_decision', { ...a, decision: 'accept', source: 'config' }, at(2 + 4 * i)), ...(end ? [log('tool_result', { ...a, success: 'true', duration_ms: 1000, ...end }, at(3 + 4 * i))] : [])];
})];

test('a click on an action block opens it and a note of its latest call: what was asked for, and the result', async () => {
  const p = page(commands(['a', {}], ['b', {}], ['c', { success: 'false', error: 'Shell command failed', exit_code: '2' }]), undefined, {},
    { a: { start: did('command: run a', 'first') }, b: { start: did('command: run b', '') }, c: { start: did('command: run c\ndescription: Try', 'boom', { result: { ...said('boom'), error: true, note: null } }) } });
  assert.deepEqual(p.actions, [], 'nothing is read before the click');
  p.block('t:a').click();
  p.draw();
  assert.ok(p.block('t:a').classList.contains('open'), 'the block still lists its calls');
  assert.equal(p.block('t:a').findAll('fb-d')[0].children.length, 3);
  assert.equal(p.lines(p.note('t:a')).filter(t => t === 'Loading…').length, 2);
  await p.settle();
  let n = p.note('t:a');
  assert.deepEqual(p.actions, ['f1 c start'], 'only the call shown is read');
  assert.deepEqual([secs(n), p.labels(n), p.texts(n)], [['Action requested', 'Result'], ['input', 'output'], ['command: run c\ndescription: Try', 'boom']]);
  const outcome = n.findAll('fn-line')[0];
  assert.equal(outcome.textContent, 'accept (config) · ✗ failed: exit code 2 (Shell command failed)', 'the outcome in the words of the list');
  assert.ok(outcome.classList.contains('bad') && n.findAll('fn-ph')[1].classList.contains('bad'));
  assert.equal(n.findAll('fn-m')[0].textContent, 'Bash');
  assert.match(n.findAll('fn-meta')[0].textContent, / · 1\.0s$/);
  assert.equal(p.canvas.findAll('fn-title')[0].textContent, 'Actions');
  // The arrows step through the block's calls.
  const step = c => p.note('t:a').findAll(c)[0], nav = () => step('fn-nav').textContent;
  assert.deepEqual([nav(), step('fn-next').getAttribute('disabled'), step('fn-prev').getAttribute('title')], ['‹3 of 3›', '', 'Previous action']);
  step('fn-prev').click();
  await p.settle();
  assert.deepEqual([nav(), p.texts(p.note('t:a'))], ['‹2 of 3›', ['command: run b']]);
  assert.deepEqual(p.lines(p.note('t:a')), ['accept (config) · ✓ success', 'An empty result.']);
  step('fn-prev').click();
  await p.settle();
  assert.deepEqual([nav(), step('fn-prev').getAttribute('disabled'), p.texts(p.note('t:a'))[1]], ['‹1 of 3›', '', 'first']);
  // A call that joins the block leaves the note on its own.
  p.add(commands(['d', {}]).slice(1).map(e => ({ ...e, ts_ms: e.ts_ms + 12_000 })));
  await p.settle();
  assert.equal(nav(), '‹1 of 4›');
  step('fn-close').click();
  p.draw();
  assert.equal(p.note('t:a'), undefined);
  assert.equal(p.block('t:a').classList.contains('open'), false);
});

test('a long text is loaded whole only once it is opened, and keeps its place in its box', async () => {
  const whole = 'x'.repeat(5000), start = { text: 'x'.repeat(1000), chars: 5000 };
  const acts = { a: { start: did('command: run a', '', { result: { ...start, error: false, note: null } }), result: new Error('offline') } };
  const p = page(commands(['a', {}]), undefined, {}, acts);
  p.block('t:a').click();
  await p.settle();
  const more = () => p.note('t:a').findAll('fn-more'), box = () => p.note('t:a').findAll('whole')[0];
  assert.deepEqual(more().map(b => b.getAttribute('hidden')), ['', null], 'only the long text offers more');
  assert.deepEqual(p.actions, ['f1 a start']);
  more()[1].click();
  p.draw();
  assert.ok(p.lines(p.note('t:a')).includes('Loading the rest…'));
  await p.settle();
  assert.ok(p.lines(p.note('t:a')).includes('The rest is not shown: it could not be fetched: offline.'));
  // Closed and opened again, it is tried again.
  acts.a.result = { text: whole, chars: 5000 };
  more()[1].click(); p.draw(); more()[1].click();
  await p.settle();
  assert.equal(box().textContent, whole);
  assert.deepEqual(p.actions, ['f1 a start', 'f1 a result', 'f1 a result']);
  assert.equal(p.lines(p.note('t:a')).length, 1, 'nothing is left out');
  box().scrollTop = 300; for (const fn of box().listeners.scroll) fn();
  p.add(commands(['z', {}]).slice(1).map(e => ({ ...e, ts_ms: e.ts_ms + 8_000 })));
  p.draw();
  assert.equal(box().scrollTop, 300, 'drawn again where it was');
  assert.equal(p.actions.length, 3, 'while it is open it is not loaded again');
  // Closed, stepped away from or closed with its block, its whole text is let go.
  const kept = () => [...p.pg.S.done.values()].flatMap(r => Object.keys(r.whole)).length;
  const reopen = async () => { more()[1].click(); await p.settle(); assert.equal(box().textContent, whole); assert.equal(kept(), 1); };
  assert.equal(kept(), 1);
  more()[1].click(); p.draw();
  assert.equal(kept(), 0);
  await reopen();
  p.note('t:a').findAll('fn-next')[0].click(); p.draw();
  assert.equal(kept(), 0);
  p.note('t:a').findAll('fn-prev')[0].click(); p.draw();
  await reopen();
  p.block('t:a').click(); p.draw();
  assert.equal(kept(), 0);
});

test('a text past the limit of what is shown whole says how much is left out', async () => {
  const start = { text: 'y'.repeat(1000), chars: 3000 };
  const p = page(commands(['a', {}]), undefined, {}, { a: { start: did('', 'ok', { asked: start }), asked: { text: 'y'.repeat(2000), chars: 3000 } } });
  p.block('t:a').click();
  await p.settle();
  p.note('t:a').findAll('fn-more')[0].click();
  await p.settle();
  assert.ok(p.lines(p.note('t:a')).includes('… 1,000 more characters: too long to show whole here'));
});

test('a running action says so, and its result comes in with the request that brings it back', async () => {
  const acts = { a: { start: did('command: run a', null) } }, evs = commands(['a', null]);
  const p = page(evs, undefined, {}, acts);
  p.block('t:a').click();
  await p.settle();
  assert.deepEqual(p.lines(p.note('t:a')), ['accept (config) · running…'], 'nothing is missing yet');
  p.add(commands(['a', {}]).slice(2));
  await p.settle();
  assert.equal(p.lines(p.note('t:a'))[1], 'Not logged: needs OTEL_LOG_RAW_API_BODIES (see Setup).');
  const back = n => body(log('api_request_body', { ...Q, request_body_id: n }, at(5, { summary: { anchor: [p.pg.Flow.fnv64('r:a')], keys: [] } })));
  // The request that brings it back can't be read.
  acts.a.start = did('command: run a', null, { missing: 'body_missing' });
  p.add([back('x')]);
  await p.settle();
  assert.match(p.lines(p.note('t:a'))[1], /^Not shown: a request that may hold it could not be read/);
  p.draw();
  assert.equal(p.actions.length, 3, 'nothing new was logged');
  // A later one that holds it only in its history does, without a click.
  acts.a.start = did('command: run a', 'done');
  p.add([body(log('api_request_body', { ...Q, request_body_id: 'y' }, at(6, { summary: { anchor: ['other'], keys: [p.pg.Flow.fnv64('r:a'), 'other'] } })))]);
  await p.settle();
  assert.equal(p.texts(p.note('t:a'))[1], 'done');
  assert.equal(p.actions.length, 4);
  p.add([back('z')]);
  await p.settle();
  assert.equal(p.actions.length, 4, 'a result known whole is not read again');
});

test('a result that is not there says why, and is looked for again at the next click', async () => {
  const acts = { a: { start: did(null, null, { from_response: false, missing: 'body_missing' }) } };
  const p = page(commands(['a', {}]), undefined, {}, acts), lines = () => p.lines(p.note('t:a'));
  const again = async v => { acts.a.start = v; p.block('t:a').click(); p.block('t:a').click(); await p.settle(); };
  p.block('t:a').click();
  await p.settle();
  assert.deepEqual(lines(), ['Not logged: needs OTEL_LOG_TOOL_DETAILS or OTEL_LOG_RAW_API_BODIES (see Setup).', 'accept (config) · ✓ success',
    'Not shown: a request that may hold it could not be read (its body is no longer in the data folder).']);
  await again(did('command: ru…[900 chars]', null, { from_response: false, missing: 'not_read' }));
  assert.deepEqual([lines()[0], lines()[2]], ["From the agent's logs, which cut long values.", "Not looked up: it was not found before the inspector's lookup limit, so it may have been logged."]);
  // A failed fetch keeps what was shown, and says so.
  await again(500);
  assert.equal(lines()[3], 'What was logged since is not shown: it could not be fetched: the inspector answered HTTP 500.');
  await again(did('command: run a', 'part', { result: { ...said('part'), error: false, note: 'Cut by telemetry' } }));
  assert.deepEqual([p.texts(p.note('t:a')), lines()], [['command: run a', 'part'], ['accept (config) · ✓ success', 'Cut by telemetry.']]);
  reset();
  const q = page(commands(['a', {}]), undefined, {}, { a: { start: 404 } });
  q.block('t:a').click();
  await q.settle();
  assert.equal(q.lines(q.note('t:a'))[0], 'Not shown: it could not be fetched: the inspector answered HTTP 404.');
});

test('an action rewritten before it ran shows what was asked for and what ran; a rejected one never ran', async () => {
  const rewritten = did('command: rm x', 'ok', { ran: said('command: ls'), ran_cut: ['content'] });
  const p = page(commands(['a', {}]), undefined, {}, { a: { start: rewritten } });
  p.block('t:a').click();
  await p.settle();
  assert.deepEqual([p.labels(p.note('t:a')), p.texts(p.note('t:a'))], [['asked for', 'what ran', 'output'], ['command: rm x', 'command: ls', 'ok']]);
  assert.match(p.lines(p.note('t:a'))[0], /^↻ It ran with another input than its model asked for/);
  assert.equal(p.lines(p.note('t:a'))[1], 'Of what ran, not logged whole: content.');
  reset();
  const evs = commands(['a', null]);
  evs[1].attrs.decision = 'reject';
  const q = page(evs, undefined, {}, { a: { start: rewritten } });
  q.block('t:a').click();
  await q.settle();
  assert.deepEqual(q.labels(q.note('t:a')), ['input', 'what its model was told instead']);
});

test('a question to you shows what was asked and your answer', async () => {
  const a = { tool_use_id: 'q', tool_name: 'AskUserQuestion', tool_input: '{"question":"Which?"}' };
  const p = page([log('user_prompt', { prompt: 'go' }, at(0)), log('tool_decision', { ...a, decision: 'accept' }, at(2)), log('tool_result', { ...a, success: 'true' }, at(9))],
    undefined, {}, { q: { start: did('question: Which?', 'This one') } });
  p.block('t:q').click();
  await p.settle();
  const n = p.note('t:q');
  assert.ok(n.classList.contains('k-ask'));
  assert.deepEqual([p.labels(n), p.texts(n)], [['input', 'answer'], ['question: Which?', 'This one']]);
});

test('an action and its explanation are both shown, the explanation below', async () => {
  const p = page(commands(['a', {}]), undefined, {}, { a: { start: did('command: run a', 'done') } });
  p.pg.Flow.F.notes.set('f1', new Map([['t:a', { state: 'done', open: false, model: 'claude-haiku-5-5', data: { summary: 'Runs a step.', explanation: '', risk: 'none', concerns: [] } }]]));
  p.block('t:a').click();
  await p.settle();
  const [own, explained] = p.canvas.findAll('fn'), top = n => Number(/top:(\d+)/.exec(n.getAttribute('style'))[1]);
  assert.deepEqual([own.classList.contains('call'), explained.classList.contains('call')], [true, false]);
  assert.ok(top(explained) >= top(own) + p.pg.Flow.noteHeight(p.pg.Flow.F.callNotes.get('t:a')), 'neither covers the other');
  assert.equal(p.canvas.findAll('fn-title')[0].textContent, 'Actions · Explanations');
  p.block('t:a').click();
  p.draw();
  assert.deepEqual(p.canvas.findAll('fn').map(n => n.classList.contains('call')), [false]);
});

test('a Codex action is asked for in its own thread, and one that no call id names is not asked for', async () => {
  const cx = (name, attrs, s) => log(name, { 'conversation.id': 'f1', ...attrs }, at(s));
  const p = page([cx('codex.user_prompt', { prompt: 'go' }, 0),
    cx('codex.tool_result', { tool_name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"ls"}', output: '', success: 'true' }, 3)], undefined, {}, { c1: { start: did(null, null) } });
  p.block('t:c1').click();
  await p.settle();
  assert.deepEqual(p.actions, ['f1 c1 start']);
  assert.deepEqual(p.lines(p.note('t:c1')).filter(t => /^Not/.test(t)), ["Not logged: Codex's telemetry holds no input of it.", "Not logged: Codex's telemetry holds no output of it."]);
  reset();
  const q = page([log('user_prompt', { prompt: 'go' }, at(0)), log('tool_result', { tool_name: 'Bash', success: 'true', tool_parameters: '{"full_command":"ls"}' }, at(2))]);
  const b = q.canvas.findAll('fb').find(x => x.classList.contains('k-tool'));
  b.click();
  await q.settle();
  assert.deepEqual([q.actions, q.texts(q.note(b.dataset.id)), q.lines(q.note(b.dataset.id)).at(-1)], [[], ['ls'], 'Not shown: its events name no call.']);
});

test('an output Codex cut is not looked for again in later requests, which can\'t complete it', async () => {
  const cx = (name, attrs, s) => log(name, { 'conversation.id': 'f1', ...attrs }, at(s));
  const p = page([cx('codex.user_prompt', { prompt: 'go' }, 0), cx('codex.tool_result', { tool_name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"ls"}', output: 'a', success: 'true' }, 3)],
    undefined, {}, { c1: { start: did('cmd: ls', '', { from_response: false, result: { ...said('a'), error: false, note: 'Cut' } }) } });
  p.block('t:c1').click();
  await p.settle();
  p.add([body(log('api_request_body', { 'inspector.source': 'proxy', request_body_id: 'p1' }, at(5, { summary: {} })))]);
  await p.settle();
  assert.ok(p.lines(p.note('t:c1')).includes('Cut.'));
  assert.equal(p.actions.length, 1);
});
