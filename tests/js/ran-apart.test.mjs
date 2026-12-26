// Tool calls that one response asked for together and that its agent ran one after another (ranApart
// in assets/index.html): when that is said, in the list, its details and the flow, and when the logged
// times do not show it.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000, T = ms => NOW - 60_000 + ms;
const app = load({ now: NOW });
const plain = v => JSON.parse(JSON.stringify(v));
beforeEach(() => { reset(); app.S.provSinks = null; });

const claude = events => events.map(e => ({ ...e, resource: { 'service.name': 'claude-code' } }));
// A response that ended at `end` (ms) and asked for the calls `ids`; `body: false`: no response body logged.
const response = (ids, { rq = 'r1', end = 1000, body = true, name = 'Bash' } = {}) => [
  log('api_request', { request_id: rq, model: 'claude-opus-5-6', duration_ms: 500, query_source: 'repl_main_thread' }, { ts: T(end) }),
  ...(body ? [log('api_response_body', { request_id: rq }, { ts: T(end), summary: { model: 'claude-opus-5-6', stop_reason: 'tool_use', tool_uses: ids.map(id => ({ id, name, input: {} })) } })] : []),
];
const decided = (id, at, { rq = 'r1', name = 'Bash', decision = 'accept', source = 'config', input } = {}) =>
  log('tool_decision', { request_id: rq, tool_use_id: id, tool_name: name, decision, source, tool_parameters: JSON.stringify({ full_command: 'run ' + id }), ...(input ? { tool_input: JSON.stringify(input) } : {}) }, { ts: T(at) });
const ran = (id, from, to, o = {}) => [decided(id, from, o),
  log('tool_result', { request_id: o.rq ?? 'r1', tool_use_id: id, tool_name: o.name ?? 'Bash', success: 'true', duration_ms: o.dur ?? to - from, ...(o.input ? { tool_input: JSON.stringify(o.input) } : {}) }, { ts: T(to) })];
const rowsOf = events => session(app, claude(events));
const row = (s, key) => s.rows.find(r => r.key === key);
// What is said of the first response: null, or its kind, how many calls it asked for, and those that waited.
function said(events) {
  const r = rowsOf(events).rows.find(r => r.type === 'api').ran?.ran;
  return r ? [r.kind, r.n, plain(r.calls.filter(c => c.waited).map(c => c.id))] : null;
}

test('calls asked for together that ran one after another say so on the response and on each call', () => {
  const s = rowsOf([...response(['a', 'b', 'c']), ...ran('a', 1002, 1100), ...ran('b', 1103, 1200), ...ran('c', 1214, 1300)]);
  const api = s.rows.find(r => r.type === 'api');
  assert.deepEqual(plain(api.view.ran), { kind: 'one', n: 3 });
  assert.deepEqual(['a', 'b', 'c'].map(id => row(s, 'tool:' + id).view.ran.nth), [1, 2, 3]);
  assert.deepEqual(['a', 'b', 'c'].map(id => row(s, 'tool:' + id).view.ran.how),
    ['ran first', 'started 3ms after the one before it had ended', 'started 14ms after those before it had ended']);
  assert.ok(app.rowVisible(api) && api.view.search.includes('ran one at a time') && row(s, 'tool:b').view.search.includes('one at a time'), 'found by the filter');
});

test('calls that overlapped throughout, or were asked for by separate responses, say nothing', () => {
  assert.equal(said([...response(['a', 'b']), ...ran('a', 1001, 1500), ...ran('b', 1002, 1400)]), null);
  assert.equal(said([...response(['a']), ...ran('a', 1001, 1100), ...response(['b'], { rq: 'r2', end: 2000 }), ...ran('b', 2001, 2100, { rq: 'r2' })]), null);
  assert.equal(said([...response(['a']), ...ran('a', 1001, 1100)]), null);
});

test('calls of which only some ran at the same time ran partly one at a time', () => {
  assert.deepEqual(said([...response(['a', 'b', 'c']), ...ran('a', 1001, 1300), ...ran('b', 1002, 1200), ...ran('c', 1301, 1400)]), ['partly', 3, ['c']]);
});

test('a call that ended while the response still streamed does not show that the next one waited', () => {
  // The next call may not have been asked for yet.
  assert.equal(said([...response(['a', 'b'], { end: 1500 }), ...ran('a', 1001, 1100), ...ran('b', 1400, 1600)]), null);
  assert.equal(said([...response(['a', 'b'], { end: 1500 }), ...ran('a', 1001, 1500), ...ran('b', 1501, 1600)]), null, 'as the response ended');
  assert.deepEqual(said([...response(['a', 'b', 'c'], { end: 1500 }), ...ran('a', 1001, 1100), ...ran('b', 1400, 1600), ...ran('c', 1601, 1700)]), ['one', 3, ['c']]);
  // Nor is anything said before the response is known to have ended.
  assert.equal(said([log('api_request_body', { request_body_id: 'b1', model: 'm' }, { ts: T(100) }), ...ran('a', 1001, 1100), ...ran('b', 1101, 1200)]), null);
});

test('a rejected call never ran, and one without a logged run leaves the order partly known', () => {
  const s = rowsOf([...response(['no', 'a', 'b']), decided('no', 1001, { decision: 'reject' }), ...ran('a', 1002, 1100), ...ran('b', 1101, 1200)]);
  assert.deepEqual(plain(s.rows.find(r => r.type === 'api').view.ran), { kind: 'one', n: 3 });
  assert.equal(row(s, 'tool:no').view.ran, null, 'no place in the order');
  assert.deepEqual(said([...response(['a', 'b', 'lost']), ...ran('a', 1002, 1100), ...ran('b', 1101, 1200)]), ['partly', 3, ['b']]);
  assert.equal(said([...response(['no', 'a']), decided('no', 1001, { decision: 'reject' }), ...ran('a', 1002, 1100)]), null, 'only one ran');
});

test('while a call still runs, those to come contradict nothing', () => {
  const running = () => [...response(['a', 'b', 'c']), ...ran('a', 1002, 1100), decided('b', 1103)];
  assert.deepEqual(said(running()), ['one', 3, ['b']]);
  // Of a tool provenance checks, a call to come has a row already: it was asked for, and nothing more.
  app.S.provSinks = { tools: ['Bash'], prefixes: [] };
  assert.deepEqual(said(running()), ['one', 3, ['b']]);
  const s = rowsOf(running());
  assert.ok(row(s, 'tool:c').proposal);
  assert.match(row(s, 'tool:c').view.l2, /no tool event/);
  app.linkRows(s);
  assert.match(plain(app.ranLines(s, row(s, 'api:rq:r1').ran.ran)).at(-1).when, /^no start logged yet$/);
  // Once the last one that ran has ended, it is a call whose run is not known.
  assert.deepEqual(said([...running(), ran('b', 1103, 1200)[1]]), ['partly', 3, ['b']]);
  // The proxy tells of it too, before telemetry logs its start.
  app.S.provSinks = null;
  const relayed = log('proxy_tool_call', { request_id: 'r1', tool_use_id: 'c', tool_name: 'Bash', 'inspector.source': 'proxy' }, { ts: T(1000) });
  assert.deepEqual(said([...running(), relayed]), ['one', 3, ['b']]);
});

test('a call that ended just after its response does not show that the next one waited', () => {
  // Calls that ran at the same time start up to about 50 ms after the response's logged end.
  assert.equal(said([...response(['a', 'b']), ...ran('a', 1001, 1005), ...ran('b', 1016, 1300)]), null);
  assert.equal(said([...response(['a', 'b']), ...ran('a', 1001, 1050), ...ran('b', 1051, 1300)]), null);
  assert.deepEqual(said([...response(['a', 'b']), ...ran('a', 1001, 1051), ...ran('b', 1052, 1300)]), ['one', 2, ['b']]);
  // One that waited for a later call still shows it.
  assert.deepEqual(said([...response(['a', 'b', 'c']), ...ran('a', 1001, 1005), ...ran('b', 1016, 1300), ...ran('c', 1302, 1400)]), ['one', 3, ['c']]);
});

test('how calls asked for together ran is told apart from times that do not tell', () => {
  const several = events => plain(rowsOf(events).rows.find(r => r.type === 'api').several);
  const is = (kind, events) => assert.deepEqual(several(events), { kind, likely: false });
  is('one', [...response(['a', 'b']), ...ran('a', 1001, 1100), ...ran('b', 1101, 1200)]);
  is('partly', [...response(['a', 'b', 'c']), ...ran('a', 1001, 1300), ...ran('b', 1002, 1200), ...ran('c', 1301, 1400)]);
  is('together', [...response(['a', 'b']), ...ran('a', 1001, 1500), ...ran('b', 1002, 1400)]);
  is('unknown', [...response(['a', 'b']), ...ran('a', 1001, 1005), ...ran('b', 1016, 1300)]);
  is('unknown', response(['a', 'b']));
  is('unknown', [...response([], { body: false }), ...ran('code', 1001, 1300), ...ran('a', 1010, 1100)]);
  assert.equal(several([...response(['a']), ...ran('a', 1001, 1100)]), null, 'one call alone');
});

// A Codex request and its tools: nothing logged says that they belong together.
const cx = (name, attrs, ts) => ({ ...log(name, { 'event.name': name, 'conversation.id': 's1', model: 'gpt-t', ...attrs }, { ts: T(ts) }), seq: null, resource: { 'service.name': 'codex_exec' } });
const cxTool = (id, from, to) => [cx('codex.tool_decision', { call_id: id, tool_name: 'exec_command', decision: 'approved', source: 'Config' }, from),
  cx('codex.tool_result', { call_id: id, tool_name: 'exec_command', arguments: `{"cmd":"run ${id}"}`, output: 'ok', success: 'true', duration_ms: String(to - from) }, to)];
const codexTurn = () => [cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, 100), cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '10', output_token_count: '5', ttft_ms: 9 }, 1000),
  ...cxTool('a', 1002, 1100), ...cxTool('b', 1103, 1200)];

test('for Codex, that one response asked for them is labelled as inferred, in the list and the flow', () => {
  const page = load({ now: NOW, dom: fakeDom() }), s = session(page, codexTurn());
  const api = s.rows.find(r => r.type === 'api' && r.ran), body = page.document?.createElement?.('div') ?? fakeDom().document.createElement('div');
  assert.deepEqual([api.ran.ran.kind, api.ran.ran.likely, plain(api.several)], ['one', true, { kind: 'one', likely: true }]);
  page.renderRows(s, body, s.rows);
  const pills = body.findAll('pill').filter(p => p.classList.contains('ran'));
  assert.equal(pills[0].textContent, '⇣ 2 likely asked for together · ran one at a time');
  for (const p of pills) assert.match(p.getAttribute('title'), /^One response likely asked for 2 tool calls together\. They ran one at a time\. Codex does not log which response asked for a tool call: this goes by the order of events\./);
  assert.match(page.overviewTab(api, api.events, s).findAll('ran')[0].textContent, /likely asked for together.*Codex does not log/);
  const frame = page.Flow.layout(page.Flow.build(s).root).frames[0];
  assert.equal(frame.title, '⇣ 2 likely asked for together · ran one at a time');
  assert.match(frame.note, /Codex does not log/);
});

test('a background task or a subagent may go on after its call, so nothing counts as waiting for it', () => {
  const bg = { input: { command: 'serve', run_in_background: true } };
  assert.equal(said([...response(['a', 'b']), ...ran('a', 1001, 1100, bg), ...ran('b', 1101, 1200)]), null);
  assert.equal(said([...response(['a', 'b']), ...ran('a', 1001, 1100, { name: 'Agent' }), ...ran('b', 1101, 1200)]), null);
  assert.deepEqual(said([...response(['a', 'b', 'c']), ...ran('a', 1001, 1100, bg), ...ran('b', 1101, 1200), ...ran('c', 1201, 1300)]), ['partly', 3, ['c']]);
  assert.deepEqual(said([...response(['a', 'b']), ...ran('a', 1001, 1100), ...ran('b', 1101, 1200, bg)]), ['one', 2, ['b']], 'it can wait itself');
  // Launched in the background, as only the next request's body tells.
  assert.equal(said([...response(['a', 'b']), ...ran('a', 1001, 1100), ...ran('b', 1101, 1200),
    log('api_request_body', { request_body_id: 'b2', model: 'm' }, { ts: T(1300), summary: { task_launches: [{ tool_use_id: 'a', task_id: 't1' }] } })]), null);
});

test('a server tool in the response is none of the calls its agent ran', () => {
  const withServer = (ids, types) => response(ids).map(e => (e.summary ? { ...e, summary: { ...e.summary, block_types: types } } : e));
  const inTurn = [...ran('a', 1001, 1100), ...ran('b', 1101, 1200)];
  assert.deepEqual(said([...withServer(['srv', 'a', 'b'], ['text', 'server_tool_use', 'tool_use', 'tool_use']), ...inTurn]), ['one', 2, ['b']]);
  assert.deepEqual(said([...withServer(['a', 'srv', 'b'], ['tool_use', 'server_tool_use', 'web_search_tool_result', 'text', 'tool_use']), ...inTurn]), ['one', 2, ['b']]);
  // Beside one tool call, it makes no two asked for together.
  assert.equal(rowsOf([...withServer(['srv', 'a'], ['server_tool_use', 'tool_use']), ...ran('a', 1001, 1100)]).rows.find(r => r.type === 'api').several, null);
});

test('a background command whose input reached the browser cut off is known by what the server says of it', () => {
  const cut = (id, from, to, bg) => ran(id, from, to, { input: {} }).map(e => (e.name === 'tool_result'
    ? { ...e, truncated: true, run_in_background: bg, attrs: { ...e.attrs, tool_input: '{"command":"serve ' + 'x'.repeat(580) + '…' } } : e));
  assert.equal(said([...response(['a', 'b']), ...cut('a', 1001, 1100, true), ...ran('b', 1101, 1200)]), null);
  assert.deepEqual(said([...response(['a', 'b']), ...cut('a', 1001, 1100, false), ...ran('b', 1101, 1200)]), ['one', 2, ['b']]);
});

test('without a response body the calls that name its request count, unless one ran inside another', () => {
  const none = { body: false };
  assert.deepEqual(said([...response([], none), ...ran('a', 1001, 1100), ...ran('b', 1101, 1200)]), ['one', 2, ['b']]);
  // Code that `code` ran made a and b: no response asked for those.
  assert.equal(said([...response([], none), ...ran('code', 1001, 1300), ...ran('a', 1010, 1100), ...ran('b', 1101, 1200)]), null);
  assert.equal(said([...response([], none), ...ran('exec-1', 1001, 1100), ...ran('exec-2', 1101, 1200)]), null, 'Codex\'s script');
  // With a body, only what it lists was asked for.
  assert.equal(said([...response(['code']), ...ran('code', 1001, 1300), ...ran('a', 1010, 1100), ...ran('b', 1101, 1200)]), null);
});

test('a run whose logged start and duration contradict each other is not relied on', () => {
  assert.equal(said([...response(['a', 'b']), ...ran('a', 1001, 1100), ...ran('b', 1200, 1300, { dur: 900 })]), null);
});

test('a call known only by its span counts, one the agent reported does not', () => {
  const sp = (id, from, to) => span('claude_code.tool', { tool_use_id: id, tool_name: 'Bash', request_id: 'r1' }, { ts: T(from), end: T(to) });
  assert.deepEqual(said([...response(['a', 'b']), sp('a', 1001, 1100), sp('b', 1101, 1200)]), ['one', 2, ['b']]);
  const relayed = (id, name, ts) => log(name, { request_id: 'r1', tool_use_id: id, tool_name: 'Bash', 'inspector.source': 'proxy' }, { ts: T(ts) });
  const events = [...response(['a', 'b']).map(e => ({ ...e, attrs: { ...e.attrs, 'inspector.source': 'proxy' } })),
    relayed('a', 'proxy_tool_call', 1000), relayed('b', 'proxy_tool_call', 1000), relayed('a', 'proxy_tool_result', 1500), relayed('b', 'proxy_tool_result', 1500)];
  assert.equal(said(events), null, 'no run time is known');
});

test('the list marks the rows, and the response\'s details tell when each call ran and that why is not logged', () => {
  const page = load({ now: NOW, dom: fakeDom() });
  const s = session(page, claude([...response(['a', 'b', 'no']), ...ran('a', 1002, 1100), ...ran('b', 1103, 1200, { source: 'user_temporary' }), decided('no', 1201, { decision: 'reject' })]));
  const body = page.document?.createElement?.('div') ?? fakeDom().document.createElement('div');
  page.renderRows(s, body, s.rows);
  assert.deepEqual(body.findAll('pill').filter(p => p.classList.contains('ran')).map(p => p.textContent), ['⇣ 3 asked for together · ran one at a time', '⇣ 1 of 3', '⇣ 2 of 3']);
  for (const p of body.findAll('pill').filter(p => p.classList.contains('ran'))) assert.match(p.getAttribute('title'), /^One response asked for 3 tool calls together\. 1 was rejected and never ran, the others ran one at a time\. /);
  const api = s.rows.find(r => r.type === 'api');
  const box = page.overviewTab(api, api.events, s).findAll('ran')[0];
  assert.match(box.textContent, /3 asked for together · ran one at a time.*1 was rejected and never ran, the others ran one at a time\./);
  assert.match(box.textContent, /run a.*took 98ms · ran first.*run b.*started 3ms after the one before it had ended, once you approved it.*rejected: it never ran/);
  assert.match(box.textContent, /Why they did not run at the same time is not logged\. Claude Code can run calls at the same time when they only read/);
  api.events.forEach(e => { e.resource = {}; });
  s.meta.service = 'my-agent';
  assert.doesNotMatch(page.overviewTab(api, api.events, s).findAll('ran')[0].textContent, /Claude Code/, 'no word on how another agent runs tools');
});

test('the session line counts the calls that asked for several and had them run one after another', () => {
  const page = load({ now: NOW, dom: fakeDom() });
  const counted = events => { reset(); const h = fakeDom().document.createElement('div'); page.renderSessionHead(session(page, claude(events())), h); return h.findAll('ran').map(e => e.textContent); };
  const apart = (rq, end) => [...response([rq + 'a', rq + 'b'], { rq, end }), ...ran(rq + 'a', end + 2, end + 100, { rq }), ...ran(rq + 'b', end + 103, end + 200, { rq })];
  assert.deepEqual(counted(() => [...apart('r1', 1000), ...apart('r2', 2000), ...response(['x', 'y'], { rq: 'r3', end: 3000 }), ...ran('x', 3001, 3200, { rq: 'r3' }), ...ran('y', 3002, 3300, { rq: 'r3' })]), ['2 one at a time']);
  assert.deepEqual(counted(() => [...response(['a']), ...ran('a', 1001, 1100)]), []);
});

test('a row already shown gets its mark once a later call shows the order', () => {
  const first = rowsOf([...response(['a', 'b']), ...ran('a', 1002, 1100)]);
  const later = rowsOf([...response(['a', 'b']), ...ran('a', 1002, 1100), ...ran('b', 1103, 1200)]);
  for (const s of [first, later]) app.linkRows(s);
  const sig = s => app.rowSig(row(s, 'tool:a'), false, s).split('|').slice(2).join('|');
  assert.notEqual(sig(first), sig(later));
});

test('an open response is drawn again when only the end of one of its calls changes what its details say', () => {
  const start = [...response(['a', 'b']), ...ran('a', 1002, 1100), decided('b', 1103)];
  const [running, ended] = [start, [...start, ran('b', 1103, 1200)[1]]].map(rowsOf);
  for (const s of [running, ended]) app.linkRows(s);
  const api = s => s.rows.find(r => r.type === 'api');
  // (Its own events have new ids in the second session: only what follows them is compared.)
  const sig = (s, open) => app.rowSig(api(s), open, s).split('|').slice(2).join('|');
  assert.notEqual(sig(running, true), sig(ended, true));
  assert.equal(sig(running, false), sig(ended, false), 'closed, it says the same');
});

// ------------------------------------------------------------------ the flow
const prompt = log.bind(null, 'user_prompt', { prompt: 'go' });
const flow = events => app.Flow.build(rowsOf([prompt({ ts: T(0) }), ...events]));
const shape = n => n.type === 'block' ? n.kind + (n.items.length > 1 ? '×' + n.items.length : '') : n.type === 'seq' ? n.items.map(shape).join(' > ')
  : n.type === 'frame' ? `{${n.items.map(shape).join(' > ')}}` : n.type === 'wait' ? '…' : `[${n.branches.map(shape).join(' | ')}]`;
const blocksOf = (n, out = []) => { if (n.type === 'block') out.push(n); else (n.items ?? n.branches ?? []).forEach(x => blocksOf(x, out)); return out; };

test('the flow frames them, a block each, and keeps merging the calls of separate responses', () => {
  const m = flow([...response(['a', 'b', 'c']), ...ran('a', 1002, 1100), ...ran('b', 1103, 1200), ...ran('c', 1203, 1300),
    ...response(['d'], { rq: 'r2', end: 2000 }), ...ran('d', 2001, 2100, { rq: 'r2' }), ...response(['e'], { rq: 'r3', end: 3000 }), ...ran('e', 3001, 3100, { rq: 'r3' })]);
  assert.equal(shape(m.root), 'prompt > model > {tool > tool > tool} > model×2 > tool×2');
  assert.deepEqual([m.steps, m.blocks], [9, 7]);
  assert.doesNotMatch(blocksOf(m.root)[2].view.foot, /⇣/, 'the frame says it');
  // Two responses in a row keep a frame each.
  const two = flow([...response(['a', 'b']), ...ran('a', 1002, 1100), ...ran('b', 1103, 1200), ...response(['c', 'd'], { rq: 'r2', end: 2000 }), ...ran('c', 2001, 2100, { rq: 'r2' }), ...ran('d', 2101, 2200, { rq: 'r2' })]);
  assert.equal(shape(two.root), 'prompt > model > {tool > tool} > model > {tool > tool}');
});

test('a frame holds side by side what ran at the same time', () => {
  const m = flow([...response(['a', 'b', 'c']), ...ran('a', 1001, 1300), ...ran('b', 1002, 1200), ...ran('c', 1301, 1400)]);
  assert.equal(shape(m.root), 'prompt > model > {[tool | tool] > tool}');
  assert.equal(app.Flow.layout(m.root).frames[0].title, '⇣ 3 asked for together · ran partly one at a time');
  assert.deepEqual(plain(app.Flow.peers(m.root, 't:a').map(b => b.id)), ['t:b'], 'Explain finds what ran alongside in a frame too');
});

test('a call that stands alone, its others being subagents, says so itself', () => {
  const m = flow([...response(['a', 'g']), ...ran('a', 1002, 1100), ...ran('g', 1103, 1200, { name: 'Agent', input: { subagent_type: 'Explore', prompt: 'look' } })]);
  const bs = blocksOf(m.root);
  assert.doesNotMatch(shape(m.root), /\{/);
  for (const kind of ['tool', 'agent']) assert.match(bs.find(b => b.kind === kind).view.foot, /⇣ asked for with others, ran one at a time$/);
});

test('a call that stands alone does not merge with the calls of another response', () => {
  const agent = { name: 'Agent', input: { subagent_type: 'Explore', prompt: 'look' } };
  // d was asked for by another response, right before a: only a may say that it was asked for with others.
  const m = flow([...response(['a', 'g']), ...ran('d', 1000, 1001, { rq: 'r0' }), ...ran('a', 1002, 1100), ...ran('g', 1103, 1200, agent)]);
  const tools = blocksOf(m.root).filter(b => b.kind === 'tool');
  assert.deepEqual(plain(tools.map(b => [b.items.map(i => i.id), /asked for with others/.test(b.view.foot)])), [[['t:d'], false], [['t:a'], true]]);
});

test('a frame surrounds its blocks below its title, with lines to and from it', () => {
  const m = flow([...response(['a', 'b']), ...ran('a', 1002, 1100), ...ran('b', 1103, 1200), ...response([], { rq: 'r2', end: 2000 })]);
  const lay = app.Flow.layout(m.root), f = lay.frames[0], inside = lay.blocks.filter(b => b.kind === 'tool');
  assert.equal(f.title, '⇣ 2 asked for together · ran one at a time');
  assert.equal(inside.length, 2);
  for (const b of inside) assert.ok(b.x > f.x && b.x + b.w < f.x + f.w && b.y >= f.y + app.Flow.L.HEAD && b.y + b.h < f.y + f.h);
  for (const b of lay.blocks.filter(b => b.kind !== 'tool')) assert.ok(b.y + b.h < f.y || b.y > f.y + f.h, 'the others stay outside');
  assert.ok(lay.edges.some(e => e.d.endsWith(`V${f.y}`)), 'a line to its top');
  assert.ok(lay.edges.some(e => e.d.includes(` ${f.y + f.h}V`)), 'and one from its bottom');
  assert.ok(f.x >= 0 && f.x + f.w <= lay.w);
});
