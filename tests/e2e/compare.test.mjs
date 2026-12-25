// Browser test of session-compare: the real binary (scratch port and data folder, a stand-in for the
// Messages API) and its page in headless Chrome. Covers what only a real page shows: equal cell heights,
// sizes on screens of any width, finding and removing sessions, the details panel and questions.
//
// Needs a built binary (`cargo build`; override with COMPARE_BIN) and Chrome (override with CHROME).
// Skipped when Chrome is not found.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const BIN = process.env.COMPARE_BIN || path.join(root, 'target/debug/session-compare');
const CHROME = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => p && fs.existsSync(p));
const skip = CHROME ? false : 'Chrome not found (set CHROME)';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

let api, asked = [], server, chrome, page, port, dir, chromeDir;

// ------------------------------------------------------------------ sessions, as the inspector stores them
const T0 = 1_800_000_000_000;
function session(id, { service = 'claude-code', model = 'claude-opus-5-6', prompt, calls, at = 0, note, unanswered = 0, lost = false }) {
  let seq = 0;
  const events = [], raw = path.join(dir, 'raw-bodies');
  const add = (name, attrs, body, summary) => {
    seq++;
    const e = { kind: 'log', name, ts_ms: T0 + at + seq * 1000, seq, session_id: id, received_ms: 1, attrs: { model, query_source: 'repl_main_thread', ...attrs }, resource: { 'service.name': service, 'service.version': '1.0.0' }, summary };
    if (body) { e.payload_ref = `${id}-${seq}.json`; fs.writeFileSync(path.join(raw, e.payload_ref), JSON.stringify(body)); }
    events.push(e);
  };
  if (note) add('sandbox_started', { box: 'x' });
  add('user_prompt', { prompt });
  const messages = [{ role: 'user', content: prompt }];
  calls.forEach((c, i) => {
    const who = c.agent ? { agent_id: c.agent, query_source: c.source ?? 'agent:builtin:Explore' } : c.source ? { query_source: c.source } : {}, tools = c.tools ?? [];
    // `gone`: the request was not captured, only its tool calls.
    if (!c.gone) add('api_request_body', { request_body_id: `b${i}`, ...who }, { model, messages: c.agent ? [{ role: 'user', content: 'Subagent task' }] : messages });
    if (!c.gone) add('api_request', { request_id: `r${i}`, request_body_id: `b${i}`, input_tokens: 1000, output_tokens: 50, cost_usd: 0.01, duration_ms: 700, ...who });
    const content = [{ type: 'text', text: c.text ?? '' }, ...tools.map((cmd, k) => ({ type: 'tool_use', id: `t${i}-${k}`, name: 'Bash', input: { command: cmd } }))];
    if (!c.gone) add('api_response_body', { request_id: `r${i}`, request_body_id: `b${i}`, ...who }, { model, stop_reason: c.stop ?? 'end_turn', content }, { model, stop_reason: c.stop ?? 'end_turn' });
    for (const [k, cmd] of tools.entries()) {
      const t = { tool_use_id: `t${i}-${k}`, tool_name: 'Bash', request_id: `r${i}`, ...who };
      add('tool_decision', { ...t, decision: 'accept', source: 'config' });
      if (!lost) add('tool_result', { ...t, success: 'true', duration_ms: 5, tool_input: JSON.stringify({ command: cmd }) });
    }
    if (!c.agent) messages.push({ role: 'assistant', content }, { role: 'user', content: tools.map((_, k) => ({ type: 'tool_result', tool_use_id: `t${i}-${k}`, content: `result ${i}-${k} <img src=x onerror=boom>` })) });
  });
  for (let i = 0; i < unanswered; i++) add('user_prompt', { prompt: `Left over ${i}. ` + 'More of it. '.repeat(30) });
  fs.writeFileSync(path.join(dir, 'events', id + '.jsonl'), events.map(e => JSON.stringify(e) + '\n').join(''));
}
// A Codex session with a turn at each of the seconds `turns`: its requests have no ids of their own.
function codex(id, turns) {
  const event = (name, t, attrs) => ({ kind: 'log', name, ts_ms: T0 + t * 1000, time_ns: t, session_id: id, received_ms: 1, attrs: { 'conversation.id': id, model: 'gpt-6', ...attrs }, resource: { 'service.name': 'codex_cli_rs' } });
  const lines = turns.flatMap(t => [event('codex.user_prompt', t, { prompt: `Prompt at ${t}` }), event('codex.websocket_request', t + 1, { success: 'true', duration_ms: '0' }),
    event('codex.sse_event', t + 3, { 'event.kind': 'response.completed', input_token_count: '10', output_token_count: '5', 'usage.estimated_usd': '0.01' })]);
  fs.appendFileSync(path.join(dir, 'events', id + '.jsonl'), lines.map(e => JSON.stringify(e) + '\n').join(''));
}
// A session of the proxy's record of one call, with what it could not save; `also`: beside telemetry, which counted
// other output tokens.
function relayed(id, at, also) {
  const event = (name, t, attrs, summary, body) => {
    const e = { kind: 'log', name, ts_ms: T0 + at + t, session_id: id, received_ms: 1, resource: { 'service.name': 'claude-code', 'service.version': '1.0.0' }, summary,
      attrs: { 'inspector.source': 'proxy', 'inspector.api': 'messages', request_body_id: 'proxy:1', model: 'claude-opus-5-6', ...attrs } };
    if (body) { e.payload_ref = `${id}-${name}.json`; fs.writeFileSync(path.join(dir, 'proxy-bodies', e.payload_ref), JSON.stringify(body)); }
    return e;
  };
  const lines = [event('api_request_body', 2002, {}, { n_messages: 1, n_tools: 1, last_user_text: 'Say hello', last_user_tool_results: 0 }, { messages: [{ role: 'user', content: 'Say hello' }] }),
    event('api_request', 3000, { request_id: 'r0', 'inspector.ending': 'complete', input_tokens: 1000, output_tokens: 7, duration_ms: 900 }),
    event('proxy_gap', 9000, { request_body_id: undefined, unsaved_records: 2, error: 'disk full' })];
  if (also) session(id, { prompt: 'Say hello', at, calls: [{ text: 'Hello.' }] });
  fs.appendFileSync(path.join(dir, 'events', id + '.jsonl'), lines.map(e => JSON.stringify(e) + '\n').join(''));
}
// The proxy saw an attempt cut off, and the same request sent again. Telemetry logged the second one alone.
function resent(id, at) {
  const own = n => ({ 'inspector.source': 'proxy', 'inspector.api': 'messages', request_body_id: 'proxy:' + n });
  const event = (name, t, attrs, summary) => ({ kind: 'log', name, ts_ms: T0 + at + t, session_id: id, received_ms: 1, resource: { 'service.name': 'claude-code' }, summary, attrs: { model: 'claude-opus-5-6', ...attrs } });
  const call = (n, t, ending) => [event('api_request_body', t, own(n), { n_messages: 1, n_tools: 1, last_user_text: 'Go', last_user_tool_results: 0, fingerprint: 'same' }),
    event('api_request', t + 900, { ...own(n), request_id: 'r' + n, input_tokens: 1000, output_tokens: 3, ...ending })];
  const lines = [event('user_prompt', 0, { prompt: 'Go' }), ...call(1, 1000, { 'inspector.ending': 'cut_off', request_status: 'failed' }), ...call(2, 3000, { 'inspector.ending': 'complete' }),
    event('api_request', 3901, { request_id: 'r2', input_tokens: 1000, output_tokens: 3, cost_usd: 0.009 })];
  fs.appendFileSync(path.join(dir, 'events', id + '.jsonl'), lines.map(e => JSON.stringify(e) + '\n').join(''));
}
// The proxy's record of one Codex request sent with Daybreak on.
function daybreak(id, at) {
  const access_programs = { cyber: 'daybreak_blue' };
  const event = (name, t, attrs, body) => ({ kind: 'log', name, ts_ms: T0 + at + t, session_id: id, received_ms: 1, resource: { 'service.name': 'codex_cli_rs' }, summary: { n_messages: 1 }, payload: body,
    attrs: { 'inspector.source': 'proxy', 'inspector.api': 'responses', request_body_id: 'proxy:1', model: 'gpt-6', 'conversation.id': id, ...attrs } });
  const lines = [event('api_request_body', 0, {}, { model: 'gpt-6', access_programs, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check this' }] }] }),
    event('api_request', 900, { request_id: 'resp_1', 'inspector.ending': 'complete' }),
    event('api_response_body', 901, { request_id: 'resp_1' }, [{ type: 'response.metadata', metadata: { openai_chatgpt_moderation_metadata: { final_answer: { daybreakBlueApplied: true } } } },
      { type: 'response.completed', response: { id: 'resp_1', model: 'gpt-6', status: 'completed', access_programs, output: [] } }])];
  fs.writeFileSync(path.join(dir, 'events', id + '.jsonl'), lines.map(e => JSON.stringify(e) + '\n').join(''));
}
const long = n => Array.from({ length: n }, (_, i) => `Sentence ${i} of a long answer that a cell can only show the start of.`).join(' ');

// ------------------------------------------------------------------ DevTools protocol
async function connectPage(devPort) {
  const targets = await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json();
  const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map(), errors = [];
  ws.onmessage = m => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    // A script or style the page's own policy refuses, too.
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && msg.params.entry.source !== 'network') errors.push(msg.params.entry.text);
  };
  const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(`${expression}: ${r.result.exceptionDetails.exception?.description}`);
    return r.result.result.value;
  };
  return { ws, send, evaluate, errors };
}
async function waitFor(expr, what = expr, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await page.evaluate(expr); if (last) return last; } catch (e) { last = e.message; }
    await sleep(40);
  }
  assert.fail(`timed out waiting for ${what} (last value: ${JSON.stringify(last)})`);
}
const screen = (width, height = 900) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
async function open(query, columns) {
  await page.send('Page.navigate', { url: 'about:blank' });
  await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/${query}` });
  await waitFor(`document.querySelectorAll('.name').length === ${columns} && document.querySelectorAll('.about dl').length === ${columns}`, 'the columns');
}
const type = async (sel, text) => { await page.evaluate(`document.querySelector('${sel}').focus()`); await page.send('Input.insertText', { text }); };
async function key(name) { for (const t of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type: t, key: name, code: name, windowsVirtualKeyCode: name === 'Enter' ? 13 : 27, ...(name === 'Enter' && t === 'keyDown' ? { text: '\r' } : {}) }); }
const cell = (col, n) => `[...document.querySelectorAll('.cell[data-column="${col}"]:not(.about):not(.end)')][${n}]`;
const panel = `document.getElementById('panel')`;
const picks = `(b => b.hidden ? null : [...b.children].map(x => x.textContent).join(' | '))(document.getElementById('picks'))`;

before(async () => {
  if (!CHROME) return;
  assert.ok(fs.existsSync(BIN), `${BIN} not found: run \`cargo build\` first (or set COMPARE_BIN)`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-compare-e2e-'));
  chromeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-compare-e2e-chrome-'));
  for (const d of ['events', 'raw-bodies', 'proxy-bodies']) fs.mkdirSync(path.join(dir, d));
  session('aaaa-1', { prompt: 'List the files', calls: [{ text: long(40), tools: ['ls -la'], stop: 'tool_use' }, { agent: 'a1111111111111111', text: 'From the subagent' }, { text: 'Two files.' }] });
  session('bbbb-2', { prompt: 'List the files', model: 'claude-haiku-5-5', at: 1e5, calls: [{ text: '', tools: Array.from({ length: 20 }, (_, i) => `echo ${i}`), stop: 'tool_use' }, { text: 'Done.' }] });
  session('cccc-3', { prompt: 'Something else', service: 'my-agent', at: 2e5, calls: [{ text: 'No.', stop: 'refusal' }] });
  session('dddd-4', { prompt: 'Find me by search', at: 3e5, calls: [{ text: 'Here.' }] });
  // The least room a cell has: a note, a prompt, an answer and several tool calls. And prompts never answered.
  session('tight-5', { prompt: 'Look around', service: 'my-agent', at: 4e5, note: true, unanswered: 6, calls: [{ text: long(5), tools: ['ls', 'pwd', 'id'], stop: 'tool_use' }, { text: 'Done.', source: 'custom_loop' }, { text: '{"title": "Tour"}', source: 'generate_session_title' }] });
  session('lost-7', { prompt: 'Look', at: 5e5, lost: true, calls: [{ text: 'Looking.', tools: ['ls'], stop: 'tool_use' }, { text: 'Seen.' }] });
  session('odd|8', { prompt: 'An odd id', at: 6e5, calls: [{ text: 'Odd.' }] });
  session('gone-9', { prompt: 'Look twice', at: 7e5, calls: [{ text: 'First.', tools: ['ls'], stop: 'tool_use' }, { gone: true, tools: ['cat lost.txt'] }, { text: 'Second.' }, { gone: true, tools: ['echo last'] }] });
  session('narrow-13', { prompt: 'Look', at: 11e5, calls: [{ agent: 'a2222222222222222', source: 'agent:builtin:general-purpose-reviewer', text: 'Looking.', tools: ['ls', 'pwd'], stop: 'max_tokens' }] });
  codex('codex-6', [20]);
  relayed('relay-10', 8e5, false);
  relayed('mixed-11', 9e5, true);
  resent('resent-12', 1e6);
  api = http.createServer((q, s) => {
    let body = '';
    q.on('data', d => { body += d; }).on('end', () => {
      asked.push(JSON.parse(body));
      s.setHeader('Content-Type', 'application/json');
      s.end(JSON.stringify({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: `Answer ${asked.length} <b>plain</b>` }], usage: { input_tokens: 100, output_tokens: 20 } }));
    });
  });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  port = await freePort();
  server = spawn(BIN, ['--port', port, '--data-dir', dir], { stdio: 'ignore',
    env: { ...process.env, INSPECTOR_ANTHROPIC_API_KEY: 'sk-test-key', INSPECTOR_ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`, INSPECTOR_EXPLAIN_MODEL: 'claude-haiku-5-5' } });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/info`)).ok) break; } catch {}
    assert.ok(i < 200, 'server did not start');
    await sleep(50);
  }
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${chromeDir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const devPort = await new Promise((res, rej) => {
    let buf = '';
    chrome.stderr.on('data', d => { buf += d; const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(buf); if (m) res(Number(m[1])); });
    chrome.on('exit', () => rej(new Error('Chrome exited: ' + buf)));
  });
  page = await connectPage(devPort);
  await page.send('Runtime.enable');
  await page.send('Log.enable');
});
const stop = p => p && p.exitCode == null && p.signalCode == null ? new Promise(res => { p.once('exit', res); p.kill(); }) : Promise.resolve();
after(async () => {
  page?.ws.close();
  await Promise.all([stop(chrome), stop(server)]);
  api?.close();
  for (const d of [dir, chromeDir]) if (d) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

test('columns with cells of one height per row, that hold what they show, on any screen', { skip }, async () => {
  for (const [width, height] of [[390, 800], [820, 1100], [1440, 900], [2560, 1300]]) for (const rows of ['compact', 'normal', 'roomy']) {
    await screen(width, height);
    await open(`?s=aaaa-1&s=bbbb-2&s=cccc-3&rows=${rows}`, 3);
    const what = `${width}x${height} ${rows}`;
    const boxes = await page.evaluate(`[...document.querySelectorAll('.sheet > .cell')].map(c => { const r = c.getBoundingClientRect(); return { col: c.dataset.column, top: Math.round(r.top), h: Math.round(r.height), w: Math.round(r.width), over: c.scrollHeight - c.clientHeight, about: c.classList.contains('about') }; })`);
    const byRow = Map.groupBy(boxes, b => b.top);
    assert.deepEqual([...byRow.values()].map(r => r.length), [3, 3, 3, 2, 1], what);
    for (const r of byRow.values()) assert.equal(new Set(r.map(b => b.h)).size, 1, `equal heights at ${what}`);
    assert.equal(new Set(boxes.map(b => b.w)).size, 1, `equal widths at ${what}`);
    for (const b of boxes) assert.ok(b.over <= 1, `a cell cut off by ${b.over}px at ${what}`);
    for (const b of boxes.filter(b => !b.about)) assert.ok(b.h < height * 0.62, `a cell ${b.h}px high at ${what}`);
    assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `only the grid scrolls sideways at ${what}`);
  }
  await screen(1440);
});

test('the first cells describe the sessions, the next ones the requests, refusals and subagents marked', { skip }, async () => {
  await open('?s=aaaa-1&s=bbbb&s=cccc-3', 3);
  const text = await page.evaluate(`[...document.querySelectorAll('.about')].map(a => a.innerText)`);
  assert.match(text[0], /aaaa-1[\s\S]*List the files[\s\S]*Claude Code 1\.0\.0[\s\S]*claude-opus-5-6[\s\S]*3 requests[\s\S]*\$0\.030[\s\S]*Subagents/);
  assert.match(text[0], /same prompt as B/);
  assert.match(text[1], /bbbb-2[\s\S]*claude-haiku-5-5/, 'found by the start of its id');
  assert.match(text[2], /my-agent[\s\S]*1 refused/);
  assert.doesNotMatch(text[2], /same prompt/);
  assert.match(await page.evaluate(`${cell(2, 0)}.innerText`), /refused/);
  assert.match(await page.evaluate(`${cell(1, 0)}.innerText`), /echo 0[\s\S]*more tool calls/);
  assert.match(await page.evaluate(`${cell(0, 0)}.innerText`), /List the files[\s\S]*Sentence 0[\s\S]*ls -la[\s\S]*result 0-0 <img/, 'captured text is text');
  assert.equal(await page.evaluate(`${cell(0, 1)}.classList.contains('sub') && ${cell(0, 1)}.innerText.includes('Subagent task')`), true);
  await page.evaluate(`document.getElementById('subagents').click()`);
  assert.equal(await page.evaluate(`document.querySelectorAll('.cell.sub').length`), 0);
  assert.match(await page.evaluate('location.search'), /subagents=0/, 'the address keeps what is shown');
  assert.equal(await page.evaluate(`document.querySelectorAll('#grid img').length`), 0);
});

test('a request whose tool calls ran one after another says so, before each that waited and in its details', { skip }, async () => {
  await open('?s=aaaa-1&s=tight-5', 2);
  const cell = `document.querySelector('[data-column="1"] .chip.ran')?.closest('.cell')`;
  assert.deepEqual(await page.evaluate(`[document.querySelectorAll('.chip.ran').length, ${cell}.querySelector('.chip.ran').textContent]`), [1, '⇣ one at a time'], 'a request of a single tool call has no mark');
  await page.evaluate(`document.querySelector('[data-density="roomy"]').click()`);
  await waitFor(`[...${cell}.querySelectorAll('.tool:not(.res)')].map(t => t.textContent.startsWith('⇣')).join() === 'false,true,true'`, 'the calls that waited');
  await page.evaluate(`${cell}.click()`);
  await waitFor(`document.querySelector('#details h3.ran')?.textContent === '⇣ 3 asked for together · ran one at a time'`, 'its details');
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('#details h3.ran ~ ol li')].map(l => l.firstChild.textContent + ' ' + l.childNodes[2].textContent + (/ran first$/.test(l.textContent) ? ', first' : /started .* after .* had ended$/.test(l.textContent) ? ', after' : ''))`), ['Bash ls, first', 'Bash pwd, after', 'Bash id, after']);
  assert.match(await page.evaluate(`document.getElementById('details').textContent`), /Why they did not run at the same time is not logged/);
  // The first cell of each session counts them, where a request asked for several.
  const about = i => page.evaluate(`document.querySelector('.about[data-column="${i}"]').innerText.replace(/\\s+/g, ' ')`);
  assert.match(await about(1), /Several tools asked for together by 1 request: 1 ran them one at a time/);
  assert.doesNotMatch(await about(0), /Several tools/);
});

test('sessions are found by their prompt, added, and removed; at most four', { skip }, async () => {
  await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await waitFor(`document.getElementById('grid')?.innerText.includes('Compare 2 to 4 sessions')`);
  await type('#addId', 'by search');
  await waitFor(`document.querySelectorAll('.hit').length === 1 && document.querySelector('.hit').innerText.includes('Find me')`);
  await key('Enter');
  await waitFor(`document.querySelectorAll('.about dl').length === 1`);
  for (const id of ['aaaa-1', 'bbbb-2', 'cccc-3']) {
    await type('#addId', id);
    await waitFor(`document.querySelectorAll('.hit').length === 1 && document.querySelector('.hit').innerText.includes('${id.slice(0, 8)}')`);
    await key('Enter');
    await waitFor(`location.search.includes('${id}')`);
  }
  await waitFor(`document.querySelectorAll('.about dl').length === 4`);
  assert.equal(await page.evaluate(`document.getElementById('addId').disabled`), true);
  await page.evaluate(`document.querySelector('.name button').click()`);
  assert.equal(await page.evaluate(`document.querySelectorAll('.name').length`), 3);
  await page.evaluate('history.back()');
  await waitFor(`document.querySelectorAll('.about dl').length === 4`, 'Back to bring it back');
  await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/?s=aaaa-1&s=nope` });
  await waitFor(`document.querySelectorAll('.about')[1]?.innerText.includes('no session "nope"')`, 'the reason a session is missing');
  assert.equal(await page.evaluate(`document.querySelectorAll('.about dl').length`), 1, 'the other one is shown');
});

test('a click opens all of a request; selected cells are asked about, and asked on', { skip }, async () => {
  await open('?s=aaaa-1&s=bbbb-2', 2);
  await waitFor(`!document.getElementById('askForm').hidden`);
  asked = [];
  await page.evaluate(`${cell(0, 0)}.click()`);
  await waitFor(`document.getElementById('details').innerText.includes('Sentence 39')`, 'the whole answer');
  assert.equal(await page.evaluate(`document.getElementById('askBtn').textContent`), 'Explain');
  await page.evaluate(`document.getElementById('askBtn').click()`);
  await waitFor(`document.querySelector('.qa .a')?.textContent === 'Answer 1 <b>plain</b>'`);
  assert.match(asked[0].messages[0].content[0].text, /Sentence 39/);

  // The first row of both sessions, with a question typed.
  await page.evaluate(`document.querySelector('.no button').click()`);
  assert.equal(await page.evaluate(`document.getElementById('pTitle').textContent + document.querySelectorAll('.qa').length`), '2 cells selected0');
  await type('#question', 'Which is faster?');
  await key('Enter');
  await waitFor(`document.querySelector('.qa .a')?.textContent.startsWith('Answer 2')`);
  assert.equal(asked[1].messages[0].content[1].text, 'Which is faster?');
  assert.match(asked[1].messages[0].content[0].text, /"column":"A"[\s\S]*"column":"B"/);
  await type('#question', 'Why?');
  await key('Enter');
  await waitFor(`document.querySelectorAll('.qa .a').length === 2`);
  assert.deepEqual(asked[2].messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(asked[2].messages[0], asked[1].messages[0]);

  // Closing the panel keeps what is selected, with a way back to it.
  await page.evaluate(`document.getElementById('pClose').click()`);
  assert.equal(await page.evaluate(`${panel}.hidden && document.querySelectorAll('.picked').length`), 2);
  assert.equal(await page.evaluate(picks), '2 cells selected | Compare | Clear');
  await page.evaluate(`document.getElementById('picksOpen').click()`);
  assert.equal(await page.evaluate(`!${panel}.hidden && document.getElementById('picks').hidden && document.querySelectorAll('.qa .a').length`), 2, 'with its answers');
  await page.evaluate(`document.getElementById('pClose').click()`);
  await page.evaluate(`document.getElementById('picksClear').click()`);
  assert.equal(await page.evaluate(`${panel}.hidden && document.getElementById('picks').hidden && !document.querySelector('.picked')`), true);

  // Whole sessions, by their first cells.
  await page.evaluate(`document.querySelectorAll('.about input').forEach(i => i.click())`);
  await page.evaluate(`document.getElementById('askBtn').click()`);
  await waitFor(`document.querySelector('.qa .a')?.textContent.startsWith('Answer 4')`);
  const data = JSON.parse(/<session_data>\n([\s\S]*)\n<\/session_data>/.exec(asked[3].messages[0].content[0].text)[1]);
  assert.deepEqual(data.map(c => [c.whole_session, c.requests.length]), [[true, 3], [true, 2]]);
});

test('in a narrow column the title line of a cell keeps its checkbox and its marks in view', { skip }, async () => {
  await screen(1040);
  await open('?s=narrow-13&s=aaaa-1&s=bbbb-2&s=cccc-3', 4);
  const c = `document.querySelector('.cell[data-column="0"].sub')`;
  assert.deepEqual(await page.evaluate(`[...${c}.querySelectorAll('.chip')].map(x => x.classList[1])`), ['sub', 'ran', 'warn']);
  const inside = await page.evaluate(`(() => { const c = ${c}, r = c.getBoundingClientRect(), of = e => { const b = e.getBoundingClientRect(); return b.left >= r.left && b.right <= r.right && b.width > 8; };
    return { width: Math.round(r.width), all: [...c.querySelectorAll('.chip, input')].map(of) }; })()`);
  assert.ok(inside.width <= 260, `a narrow column: ${inside.width}`);
  assert.deepEqual(inside.all, [true, true, true, true]);
  await screen(1440);
});

test('a cell with the least room still holds all it shows', { skip }, async () => {
  for (const [width, height] of [[1280, 640], [390, 500]]) for (const rows of ['compact', 'normal']) {
    await screen(width, height);
    await open(`?s=tight-5&s=aaaa-1&rows=${rows}`, 2);
    const over = await page.evaluate(`[...document.querySelectorAll('.cell:not(.about)')].map(c => c.scrollHeight - c.clientHeight)`);
    assert.ok(over.every(o => o <= 1), `cut off by ${over} at ${width}x${height} ${rows}`);
  }
  await screen(1280, 640);
  await open('?s=tight-5&s=aaaa-1&rows=compact', 2);
  assert.match(await page.evaluate(`${cell(0, 0)}.innerText`), /Look around[\s\S]*Sentence 0[\s\S]*3 tool calls, first: ✓ Bash ls/);
  await screen(1440);
});

test('a session removed and added again is drawn again, as one column', { skip }, async () => {
  await open('?s=aaaa-1&s=bbbb-2', 2);
  await page.evaluate(`document.querySelectorAll('.name button')[1].click()`);
  assert.equal(await page.evaluate(`document.querySelectorAll('.name').length`), 1);
  await type('#addId', 'bbbb-2');
  await waitFor(`document.querySelectorAll('.hit').length === 1`);
  await key('Enter');
  await waitFor(`location.search.includes('bbbb-2') && document.querySelectorAll('.about dl').length === 2`, 'its column');
});

test('a selected Codex request stays the same one after a reload that finds earlier ones', { skip }, async () => {
  await open('?s=codex-6&s=aaaa-1', 2);
  await waitFor(`!document.getElementById('askForm').hidden`);
  await page.evaluate(`${cell(0, 0)}.querySelector('input').click()`);
  codex('codex-6', [1]);
  await page.evaluate(`document.getElementById('reload').click()`);
  await waitFor(`${cell(0, 0)}?.innerText.includes('Prompt at 1')`, 'the earlier request');
  assert.match(await page.evaluate(`document.querySelector('.picked').innerText`), /Prompt at 20/);
  asked = [];
  await page.evaluate(`document.getElementById('askBtn').click()`);
  await waitFor(`document.querySelector('.qa .a')`);
  const data = JSON.parse(/<session_data>\n([\s\S]*)\n<\/session_data>/.exec(asked[0].messages[0].content[0].text)[1])[0].requests;
  assert.deepEqual(data.map(r => [r.prompt, r.duration_ms, r.cost_usd]), [[['Prompt at 20'], 2000, 0.01]]);
});

test('a question about a whole session has all its requests, whatever the grid hides', { skip }, async () => {
  await open('?s=tight-5&s=aaaa-1&subagents=0', 2);
  await waitFor(`!document.getElementById('askForm').hidden`);
  assert.equal(await page.evaluate(`document.querySelectorAll('.cell.side, .cell.sub').length`), 0);
  asked = [];
  await page.evaluate(`document.querySelectorAll('.about input').forEach(i => i.click())`);
  await page.evaluate(`document.getElementById('askBtn').click()`);
  await waitFor(`document.querySelector('.qa .a')`);
  const data = JSON.parse(/<session_data>\n([\s\S]*)\n<\/session_data>/.exec(asked[0].messages[0].content[0].text)[1]);
  assert.deepEqual(data.map(c => c.requests.length), [3, 3]);
  assert.equal(data[0].prompts_without_a_request.length, 6);
});

test('on a phone cells of several columns are selected before the panel covers them', { skip }, async () => {
  await screen(390, 800);
  await open('?s=aaaa-1&s=bbbb-2', 2);
  await waitFor(`!document.getElementById('askForm').hidden`);
  await page.evaluate(`${cell(0, 0)}.querySelector('input').click()`);
  assert.equal(await page.evaluate(`${panel}.hidden`), true, 'ticking covers nothing');
  assert.equal(await page.evaluate(picks), '1 cell selected | Explain | Clear');
  // Reading another cell shows that one, and closing it keeps the selection.
  await page.evaluate(`${cell(1, 1)}.click()`);
  await waitFor(`document.getElementById('details').innerText.includes('Done.')`);
  assert.match(await page.evaluate(`document.querySelector('#details h2').textContent`), /^B #2$/);
  await page.evaluate(`document.getElementById('pClose').click()`);
  assert.equal(await page.evaluate(`document.querySelectorAll('.picked').length`), 1);
  await page.evaluate(`${cell(1, 0)}.querySelector('input').click()`);
  assert.equal(await page.evaluate(picks), '2 cells selected | Compare | Clear');
  const box = await page.evaluate(`(r => ({ left: r.left, right: r.right, bottom: r.bottom }))(document.getElementById('picks').getBoundingClientRect())`);
  assert.ok(box.left >= 0 && box.right <= 390 && box.bottom <= 800, JSON.stringify(box));
  // The end of the grid can be scrolled clear of the bar.
  assert.ok(await page.evaluate(`(g => { g.scrollTop = g.scrollHeight; return Math.max(...[...document.querySelectorAll('.cell')].map(c => c.getBoundingClientRect().bottom)) <= document.getElementById('picks').getBoundingClientRect().top; })(document.getElementById('grid'))`));
  asked = [];
  await page.evaluate(`document.getElementById('picksOpen').click()`);
  assert.deepEqual([await page.evaluate(`!${panel}.hidden`), asked.length], [true, 0], 'nothing is sent before you ask');
  await page.evaluate(`document.getElementById('askBtn').click()`);
  await waitFor(`document.querySelector('.qa .a')`);
  assert.match(asked[0].messages[0].content[0].text, /"column":"A"[\s\S]*"column":"B"/);
  await screen(1440);
});

test('Back leaves no selection of a session that is no longer shown', { skip }, async () => {
  await open('?s=aaaa-1&s=bbbb-2', 2);
  await waitFor(`!document.getElementById('askForm').hidden`);
  await page.evaluate(`${cell(0, 0)}.querySelector('input').click()`);
  await type('#addId', 'cccc-3');
  await waitFor(`document.querySelectorAll('.hit').length === 1`);
  await key('Enter');
  await waitFor(`document.querySelectorAll('.about dl').length === 3`);
  await page.evaluate(`${cell(2, 0)}.click()`);
  await page.evaluate(`${cell(2, 0)}.querySelector('input').click()`);
  assert.match(await page.evaluate(`document.getElementById('scope').innerText`), /C #1/);
  await page.evaluate('history.back()');
  await waitFor(`document.querySelectorAll('.name').length === 2`);
  const scope = await waitFor(`(t => !t.includes('#?') && !/C #|undefined/.test(t) && t)(document.getElementById('scope').innerText)`, 'the panel without C');
  assert.match(scope, /A #1/, 'the rest stays selected');
  asked = [];
  await page.evaluate(`document.getElementById('askBtn').click()`);
  await waitFor(`document.querySelector('.qa .a')`);
  assert.equal(await page.evaluate(`document.querySelectorAll('.qa .bad').length`), 0);
  // With only C selected, nothing is left to show.
  await page.evaluate('history.forward()');
  await waitFor(`document.querySelectorAll('.about dl').length === 3`);
  assert.equal(await page.evaluate(`document.querySelectorAll('.picked').length`), 1);
  await page.evaluate(`${cell(0, 0)}.querySelector('input').click()`);
  await page.evaluate(`${cell(2, 0)}.querySelector('input').click()`);
  await page.evaluate('history.back()');
  await waitFor(`${panel}.hidden && document.querySelectorAll('.name').length === 2`);
  assert.equal(await page.evaluate(picks), null);
});

test('a tool call whose result event was lost is not shown without one', { skip }, async () => {
  await open('?s=lost-7&s=aaaa-1', 2);
  const text = await page.evaluate(`${cell(0, 0)}.innerText`);
  assert.match(text, /✓ Bash\s+result 0-0/);
  assert.doesNotMatch(text, /no result/);
});

test('a session id may hold any character', { skip }, async () => {
  await open('?s=odd%7C8&s=aaaa-1', 2);
  await page.evaluate(`${cell(0, 0)}.click()`);
  await waitFor(`document.getElementById('details').innerText.includes('Odd.')`);
  assert.equal(await page.evaluate(`document.getElementById('pTitle').textContent`), 'A #1');
  await page.evaluate(`document.querySelector('.name button').click()`);
  assert.equal(await page.evaluate(`${panel}.hidden`), true);
});

test('a tool call whose request was not captured shifts no request off its row, and still opens', { skip }, async () => {
  for (const [width, height] of [[1440, 900], [390, 500]]) {
    await screen(width, height);
    await open('?s=gone-9&s=bbbb-2&rows=compact', 2);
    const over = await page.evaluate(`[...document.querySelectorAll('.cell:not(.about)')].map(c => c.scrollHeight - c.clientHeight)`);
    assert.ok(over.every(o => o <= 1), `cut off by ${over} at ${width}x${height}`);
  }
  await screen(1440);
  await open('?s=gone-9&s=bbbb-2', 2);
  const rows = await page.evaluate(`Object.values(Object.groupBy([...document.querySelectorAll('.sheet > .cell:not(.about)')], c => Math.round(c.getBoundingClientRect().top))).map(r => r.map(c => c.querySelector('.tag')?.textContent ?? 'end'))`);
  assert.deepEqual(rows, [['#1', '#1'], ['#2', '#2'], ['end', 'end']]);
  assert.match(await page.evaluate(`${cell(0, 1)}.innerText`), /request not captured: ✓ Bash cat lost\.txt → result 1-0[\s\S]*Second\./);
  await page.evaluate(`${cell(0, 1)}.click()`);
  await waitFor(`/Bash: succeeded, 5ms\\. Its request was not captured\\s+cat lost\\.txt\\s+Result\\s+result 1-0/i.test(document.getElementById('details').innerText)`, 'the tool call in the details');
  // No request follows the last one: the session's last cell has it, and opens for it.
  const end = `document.querySelector('.cell.end[data-column="0"]')`;
  assert.match(await page.evaluate(`${end}.innerText`), /request not captured: ✓ Bash echo last/);
  await page.evaluate(`${end}.click()`);
  await waitFor(`document.getElementById('details').innerText.includes('echo last')`, 'the last tool call in the details');
  assert.equal(await page.evaluate(`document.getElementById('pTitle').textContent`), 'A, end');
  assert.equal(await page.evaluate(`document.querySelector('.cell.end[data-column="1"]').getAttribute('role')`), null, 'an end with nothing more to show does not open');
  // Selecting the row compares the same request of both.
  await page.evaluate(`document.querySelectorAll('.no button')[1].click()`);
  assert.match(await page.evaluate(`document.getElementById('scope').innerText`), /A #2[\s\S]*B #2/);
});

test('a session says where it was recorded, in its column, its first cell and the search', { skip }, async () => {
  await open('?s=aaaa-1&s=relay-10&s=mixed-11', 3);
  const names = `[...document.querySelectorAll('.name')]`;
  assert.deepEqual(await page.evaluate(`${names}.map(n => n.querySelector('.src').textContent)`), ['OTLP', 'PROXY', 'BOTH']);
  assert.equal(await page.evaluate(`new Set(${names}.map(n => Math.round(n.getBoundingClientRect().height))).size`), 1, 'no bar is taller for it');
  const text = await page.evaluate(`[...document.querySelectorAll('.about')].map(a => a.innerText)`);
  assert.match(text[0], /Recorded\s+from telemetry\n/);
  assert.match(text[1], /by the proxy only\. Approvals, run times, cost and some tool calls and failures are not known\. ⚠ 1 gap: /);
  assert.match(text[2], /from telemetry and by the proxy ⚠ 1 gap/);
  // Where the two disagree, the details say both.
  await page.evaluate(`${cell(2, 0)}.click()`);
  await waitFor(`${panel}.innerText.includes('≠ output tokens: 50 (telemetry), 7 (proxy)')`);
  await page.evaluate(`${cell(1, 0)}.click()`);
  await waitFor(`!${panel}.innerText.includes('≠') && ${panel}.innerText.includes('Say hello')`);
  await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await waitFor(`document.getElementById('grid')?.innerText.includes('Compare 2 to 4 sessions')`);
  await type('#addId', 'proxy');
  await waitFor(`document.querySelectorAll('.hit').length === 1 && document.querySelector('.hit .src')?.textContent === 'PROXY' && document.querySelector('.hit').innerText.includes('Say hello')`);
});

test('the first cells tell the cyber access, once one of the sessions has it', { skip }, async t => {
  daybreak('daybreak-14', 12e5);
  t.after(() => fs.rmSync(path.join(dir, 'events', 'daybreak-14.jsonl')));
  const access = `[...document.querySelectorAll('.about')].map(a => [...a.querySelectorAll('dt')].find(d => d.textContent === 'Cyber access')?.nextElementSibling.innerText ?? null)`;
  await open('?s=daybreak-14&s=codex-6&s=mixed-11', 3);
  assert.deepEqual(await page.evaluate(access), ['Daybreak Blue: asked for by 1 request, named in 1 answer\nDaybreak Blue applied, says the moderation record of 1 answer',
    'not logged. Codex\'s telemetry leaves it out: only the proxy records it.', 'not logged. Claude\'s API tells it only when it refuses a request.']);
  await open('?s=codex-6&s=mixed-11', 2);
  assert.deepEqual(await page.evaluate(access), [null, null], 'none has it: nothing to compare');
});

test('a cost that was not logged is estimated, and says so wherever it shows', { skip }, async () => {
  await open('?s=aaaa-1&s=relay-10', 2);
  const cost = i => page.evaluate(`[...document.querySelectorAll('.about')[${i}].querySelectorAll('dt')].find(d => d.textContent === 'Cost').nextSibling.innerText`);
  assert.match(await cost(0), /^\$[\d.]+$/, 'logged, so nothing is estimated');
  // 1,000 tokens in at $4 a million, 7 out at $20.
  assert.match(await cost(1), /^≈\$0\.0041 estimated at list prices of \d{4}-\d\d-\d\d$/);
  const foot = col => page.evaluate(`${cell(col, 0)}.querySelector('.foot').textContent`);
  assert.match(await foot(0), / · \$0\.010$/);
  assert.match(await foot(1), / · ≈\$0\.0041 est\.$/);
  await page.evaluate(`${cell(1, 0)}.click()`);
  await waitFor(`/Cost: not logged, ≈\\$0\\.0041 estimated at list prices of [\\s\\S]*The estimate assumes: the standard service tier/.test(${panel}.innerText)`);
  await page.evaluate(`${cell(0, 0)}.click()`);
  await waitFor(`${panel}.innerText.includes('Cost: $0.010') && !${panel}.innerText.includes('estimate')`);
});

test('an attempt that was sent again is not estimated beside the logged cost that may hold its own', { skip }, async () => {
  await open('?s=resent-12', 1);
  const why = 'its cost may already be in the logged one of the same request sent again';
  assert.equal(await page.evaluate(`[...document.querySelectorAll('.about dt')].find(d => d.textContent === 'Cost').nextSibling.innerText`), `$0.0090. Not estimated: 1 request (${why})`);
  assert.doesNotMatch(await page.evaluate(`${cell(0, 0)}.querySelector('.foot').textContent`), /\$/);
  await page.evaluate(`${cell(0, 0)}.click()`);
  await waitFor(`${panel}.innerText.includes(${JSON.stringify('Cost: not logged, and not estimated: ' + why)})`);
});

test('the page ran without an error', { skip }, () => assert.deepEqual(page.errors, []));
