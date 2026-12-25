// What the proxy recorded, joined with the agents' telemetry (assets/proxy.js): the same synthetic
// session as telemetry alone, the proxy alone and both, in any order.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const NOW = 1_800_000_000_000;
const T = s => NOW - 60_000 + s * 100;
const plain = v => JSON.parse(JSON.stringify(v));
const eq = (actual, expected, ...msg) => assert.deepEqual(plain(actual), expected, ...msg);
beforeEach(() => reset());

// ------------------------------------------------------------------ one Claude Code session, twice
const Q = [
  { model: 'claude-test-1', n_messages: 1, n_tools: 3, last_user_text: 'List the files', anchor: ['p:List the files'], fingerprint: 'f1' },
  { model: 'claude-test-1', n_messages: 3, n_tools: 3, last_user_tool_results: 1, anchor: ['r:t1'], fingerprint: 'f2' },
];
const R = [
  { id: 'msg_1', model: 'claude-test-1', text: 'Looking', stop_reason: 'tool_use', tool_uses: [{ id: 't1', name: 'Bash' }], content_keys: ['t:t1'] },
  { id: 'msg_2', model: 'claude-test-1', text: 'Two files', stop_reason: 'end_turn', tool_uses: [], content_keys: ['x:1'] },
];
const USE = [{ input_tokens: 10, output_tokens: 5, cache_read_tokens: 100, cache_creation_tokens: 7 }, { input_tokens: 3, output_tokens: 9, cache_read_tokens: 117, cache_creation_tokens: 0 }];
const body = (e, ref) => Object.assign(e, { has_payload: true, payload_ref: ref });

function telemetry({ bodies = true } = {}) {
  const out = [log('user_prompt', { prompt: 'List the files', 'prompt.id': 'p1' }, { ts: T(0), seq: 1 })];
  [0, 1].forEach(i => {
    const at = 1 + i * 20, rb = `rb${i}`, rq = `req_${i}`, seq = 2 + i * 10;
    if (bodies) out.push(body(log('api_request_body', { request_body_id: rb, model: 'claude-test-1', query_source: 'repl_main_thread', 'prompt.id': 'p1' }, { ts: T(at), seq, summary: Q[i] }), `${rb}.json`));
    if (bodies) out.push(body(log('api_response_body', { request_body_id: rb, request_id: rq, model: 'claude-test-1', query_source: 'repl_main_thread' }, { ts: T(at + 9), seq: seq + 1, summary: R[i] }), `${rq}.json`));
    out.push(log('api_request', { request_id: rq, model: 'claude-test-1', query_source: 'repl_main_thread', 'prompt.id': 'p1', cost_usd: 0.25, duration_ms: 900, ...USE[i] }, { ts: T(at + 9), seq: seq + 2 }));
  });
  out.push(log('tool_decision', { tool_use_id: 't1', tool_name: 'Bash', decision: 'accept', source: 'config', request_id: 'req_0', tool_input: '{"command":"ls"}' }, { ts: T(11), seq: 6 }));
  out.push(log('tool_result', { tool_use_id: 't1', tool_name: 'Bash', success: 'true', duration_ms: 40, request_id: 'req_0', tool_input: '{"command":"ls"}' }, { ts: T(12), seq: 7 }));
  return out;
}
const px = (name, i, attrs = {}, o = {}) => log(name, { 'inspector.source': 'proxy', 'inspector.api': 'messages', 'inspector.transport': 'http', 'inspector.upstream': 'anthropic',
  'inspector.session_source': 'agent', request_body_id: `proxy:${i}`, model: 'claude-test-1', ...attrs }, o);
const pReq = (i, a, o) => body(px('api_request_body', i, { url: 'https://api.example/v1/messages', ...a }, { ts: T(1 + i * 20) + 4, summary: Q[i], ...o }), `${i}.request.json`);
const pResp = (i, a, o) => body(px('api_response_body', i, { request_id: `req_${i}`, ...a }, { ts: T(10 + i * 20) - 3, summary: R[i], ...o }), `${i}.response.json`);
const pEnd = (i, a, o) => px('api_request', i, { request_id: `req_${i}`, 'inspector.ending': 'complete', duration_ms: 893, first_byte_ms: 300, status_code: 200, ...USE[i], ...a }, { ts: T(10 + i * 20) - 3, ...o });
const relayed = () => [
  ...[0, 1].flatMap(i => [pReq(i), pResp(i), pEnd(i)]),
  px('proxy_tool_call', 0, { request_id: 'req_0', tool_use_id: 't1', tool_name: 'Bash', tool_input: '{"command":"ls"}' }, { ts: T(10) - 3 }),
  px('proxy_tool_result', 0, { request_id: 'req_0', tool_use_id: 't1', tool_name: 'Bash', tool_input: '{"command":"ls"}', success: true, outcome: 'returned', tool_result_size_bytes: 12 }, { ts: T(21) + 4 }),
];
const shuffle = a => a.map((e, i) => [(i * 7 + 3) % a.length, e]).sort((x, y) => x[0] - y[0]).map(x => x[1]);
const totals = s => ({ cost: s.cost, tin: s.tin, tout: s.tout, tcr: s.tcr, tcw: s.tcw, apis: s.apis, prompts: s.prompts });
const keys = s => s.rows.map(r => r.key);
const row = (s, k) => s.rows.find(r => r.key === k);
const pills = r => [r.view.maybe && 'maybe', r.view.src, r.view.diff && 'diff'].filter(Boolean);
const text = e => e.textContent.replace(/\s+/g, ' ');

test('the same session from telemetry, the proxy and both: the joined totals are telemetry\'s', () => {
  const app = load({ now: NOW });
  const otel = telemetry(), prox = relayed();
  const a = session(app, otel);
  eq(totals(a), { cost: 0.5, tin: 13, tout: 14, tcr: 217, tcw: 7, apis: 2, prompts: 1 });
  assert.equal(a.capture, null);
  const order = [[...otel, ...prox], [...prox, ...otel], shuffle([...otel, ...prox])];
  for (const evs of order) {
    const both = session(app, evs);
    eq(totals(both), plain(totals(a)));
    eq(keys(both), plain(keys(a)));   // the same rows, under the same keys
    eq(both.rows.map(r => r.events.length), plain(a.rows.map(r => r.events.length)));
    eq([both.capture.both, both.capture.proxy, both.capture.telemetry, both.capture.maybe], [2, 0, 0, 0]);
    eq(both.capture.diffs, []);
    eq(both.rows.flatMap(pills), []);
    assert.equal(row(both, 'tool:t1').reported, false);
  }
  const p = session(app, prox);
  eq(totals(p), { cost: 0, tin: 13, tout: 14, tcr: 217, tcw: 7, apis: 2, prompts: 1 });
  assert.equal(p.noCost, true);
  assert.equal(session(app, order[0]).noCost, false);
  const facts = s => app.Graph.buildGraph(s).facts;
  assert.equal(facts(p).calls.length, facts(a).calls.length);
});

test('telemetry without bodies gets them from the proxy, and its calls keep one row each', () => {
  const app = load({ now: NOW });
  const s = session(app, [...telemetry({ bodies: false }), ...relayed()]);
  eq(totals(s), { cost: 0.5, tin: 13, tout: 14, tcr: 217, tcw: 7, apis: 2, prompts: 1 });
  const r = s.rows.filter(r => r.type === 'api');
  assert.equal(r.length, 2);
  const q = r[0].events.find(e => e.name === 'api_request_body');
  assert.equal(q.payload_ref, '0.request.json');
  assert.ok(r[0].events.some(e => e.name === 'api_request' && e.attrs.cost_usd === 0.25));
});

test('a call of one record only says which, in the list and the capture report', () => {
  const app = load({ now: NOW });
  const otel = telemetry(), prox = relayed();
  const of = (e, i) => e.attrs.request_body_id === `proxy:${i}` || e.attrs.request_id === `req_${i}` || e.attrs.request_body_id === `rb${i}`;
  const s = session(app, [...otel.filter(e => !of(e, 1)), ...prox.filter(e => !of(e, 0)), ...otel.filter(e => e.attrs.request_id === 'zz')]);
  eq([s.capture.both, s.capture.proxy, s.capture.telemetry], [0, 1, 1]);
  eq(s.rows.filter(r => r.type === 'api').map(pills), [['telemetry only'], ['proxy only']]);
  eq(totals(s), { cost: 0.25, tin: 13, tout: 14, tcr: 217, tcw: 7, apis: 2, prompts: 1 });
});

test('a call still running is one row, joined by its body until its end is logged', () => {
  const app = load({ now: NOW });
  const open = e => e.name === 'api_request_body' || e.name === 'user_prompt';
  const otel = telemetry().filter(open), prox = relayed().filter(open);
  const s = session(app, [...otel, ...prox]);
  assert.equal(s.rows.filter(r => r.type === 'api').length, 2);
  assert.equal(s.capture.both, 2);
  // Another body, or the same one long before: another call.
  const other = pReq(0, { request_body_id: 'proxy:9' }, { summary: { ...Q[0], fingerprint: 'zz', anchor: ['p:other'] } });
  const old = pReq(0, { request_body_id: 'proxy:8' }, { ts: T(1) - 120e3 });
  eq(session(app, [otel[1], other]).capture.both, 0);
  eq(session(app, [otel[1], old]).capture.both, 0);
  // Two the same: the nearest in time.
  const near = session(app, [otel[1], pReq(0, { request_body_id: 'proxy:7' }, { ts: T(1) + 900 }), prox[0]]);
  eq([near.capture.both, near.capture.proxy], [1, 1]);
  assert.equal(near.rows.find(r => r.src === 'both').events[0].relayed.attrs.request_body_id, 'proxy:0');
});

test('requests that share their last message but not the rest are not one call', () => {
  const app = load({ now: NOW });
  const [tel] = telemetry().filter(e => e.name === 'api_request_body');
  const both = (a, b) => session(app, [{ ...tel, summary: { ...tel.summary, ...a } }, pReq(0, {}, { summary: { ...Q[0], ...b } })]).capture.both;
  // Another system prompt, other tools or another history: only the whole request tells.
  eq(both({ fingerprint: 'f1' }, { fingerprint: 'other' }), 0);
  eq(both({ fingerprint: 'f1', wording: 'w1' }, { fingerprint: 'f1', wording: 'w2' }), 0);
  // Claude Code logs its thinking redacted, so the whole texts differ where only that does.
  eq(both({ fingerprint: 'redacted', wording: 'w1' }, { fingerprint: 'sent', wording: 'w1' }), 1);
  // The same new messages, sent on from another answer.
  eq(both({ wording: 'w1', thread: 'continue', previous_message_id: 'a' }, { wording: 'w1', thread: 'continue', previous_message_id: 'b' }), 0);
  // Nothing to tell it by.
  eq(both({ fingerprint: undefined }, { fingerprint: undefined }), 0);
});

test('the proxy says how a call ended, and the two records\' disagreements are shown', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const { differences } = app.Relay;
  const o = a => ({ name: 'api_request', attrs: { model: 'claude-test-1[1m]', ...a } }), p = (a, name = 'api_request') => ({ name, attrs: { model: 'claude-test-1-20260101', 'inspector.ending': 'complete', ...a } });
  eq(differences(o({ input_tokens: '5' }), p({ input_tokens: 5 })), []);
  eq(differences(o({ output_tokens: 5 }), p({ output_tokens: 6 })), [{ what: 'output tokens', telemetry: 5, proxy: 6 }]);
  eq(differences(o({ model: 'a' }), p({ model: 'b' })), [{ what: 'model', telemetry: 'a', proxy: 'b' }]);
  eq(differences(o({ request_status: 'failed' }), p({ request_status: 'cancelled', 'inspector.ending': 'cancelled' })), [{ what: 'how it ended', telemetry: 'failed', proxy: 'cancelled' }]);
  eq(differences(o({}), p({}, 'api_error')), [{ what: 'how it ended', telemetry: 'complete', proxy: 'error' }]);
  // An older release does not deny an early end, and one the proxy did not see denies nothing.
  eq(differences(o({}), p({ request_status: 'failed', 'inspector.ending': 'cut_off' })), []);
  eq(differences(o({ request_status: 'failed' }), p({ request_status: 'failed', 'inspector.ending': 'unknown' })), []);

  const cut = [...telemetry(), ...relayed().filter(e => !(e.name === 'api_request' && e.attrs.request_id === 'req_1')), pEnd(1, { 'inspector.ending': 'cut_off', request_status: 'failed', output_tokens: 8 })];
  const s = session(app, cut), r = row(s, 'api:rb:rb1');
  assert.equal(r.endedEarly, 'failed');
  assert.equal(s.cutOff, 1);
  assert.equal(s.tout, 14);   // telemetry's count
  eq(pills(r), ['diff']);
  eq(r.diff, [{ what: 'output tokens', telemetry: 9, proxy: 8 }]);
  const said = text(app.overviewTab(r, r.events, s));
  assert.match(said, /Joined from telemetry and the proxy/);
  assert.match(said, /≠ output tokens ?9 \(telemetry\) · 8 \(proxy\)/);
  assert.match(text(app.captureLine(s)), /1 disagree/);
});

test('the proxy\'s word on how a call ended goes before telemetry\'s, which is shown beside it', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const run = (status, end, name = 'api_request') => {
    const tel = telemetry().map(e => e.name === 'api_request' && e.attrs.request_id === 'req_1' && status ? { ...e, attrs: { ...e.attrs, request_status: status } } : e);
    const s = session(app, [...tel, ...relayed().filter(e => !(e.name === 'api_request' && e.attrs.request_id === 'req_1')), { ...pEnd(1, end), name }]);
    return { s, r: row(s, 'api:rb:rb1') };
  };
  for (const status of ['failed', 'cancelled']) {
    const { s, r } = run(status, {});
    eq([r.endedEarly, r.view.badge, s.cutOff, s.stopped], [null, 'api', 0, 0], status);
    eq(r.diff, [{ what: 'how it ended', telemetry: status, proxy: 'complete' }]);
    eq(totals(s), plain(totals(session(app, telemetry()))));
    assert.ok(!app.Graph.buildGraph(s).facts.evs.some(e => app.Graph.requestStatus(e.attrs)));
  }
  // An error in the stream is no whole answer, also where telemetry logged one.
  const err = run(null, { 'inspector.ending': 'error', error: 'overloaded_error' }, 'api_error');
  eq([err.r.endedEarly, err.r.view.badge], ['failed', 'cut off']);
  assert.match(err.r.view.l1, /an error in the response/);
  eq(totals(err.s), plain(totals(session(app, telemetry()))));
  // An end the proxy did not see leaves telemetry's word, in the row and its details.
  for (const [status, badge] of [[null, 'api'], ['failed', 'cut off']]) {
    const { s, r } = run(status, { 'inspector.ending': 'unknown', request_status: 'failed' });
    eq([r.view.badge, r.diff], [badge, []], String(status));
    assert.match(text(app.overviewTab(r, r.events, s)), new RegExp(`how it ended${status ?? 'complete'} · telemetry \\(the proxy did not see it\\)`));
  }
});

test('the session line tells where the session was recorded: telemetry, the proxy or both', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const label = s => {
    const h = dom.document.createElement('div');
    app.renderSessionHead(s, h);
    const [l, ...more] = h.findAll('src');
    assert.equal(more.length, 0);
    assert.equal(l.getAttribute('aria-label'), l.getAttribute('title'));
    return [l.dataset.source, l.className, l.textContent, l.getAttribute('title')];
  };
  const otlp = ['telemetry', 'src src-telemetry', 'OTLP', 'Recorded from the agent\'s telemetry (OTLP) only'];
  eq(label(session(app, telemetry())), otlp);
  eq(label(session(app, relayed())), ['proxy', 'src src-proxy', 'PROXY', 'Recorded by the proxy only: no telemetry (OTLP) arrived']);
  // Both, whichever came first, and also when no call of one is the other's.
  const both = ['both', 'src src-both', 'BOTH', 'Recorded from the agent\'s telemetry (OTLP) and by the proxy'];
  for (const evs of [[...telemetry(), ...relayed()], [...relayed(), ...telemetry()], [telemetry()[0], pReq(0)]]) eq(label(session(app, evs)), both);
  // Codex's events, mapped before they are joined, are telemetry too.
  eq(label(session(app, [log('codex.user_prompt', { 'conversation.id': 's1', prompt: 'hi' })])), otlp);
  assert.equal(app.Relay.sourceOf([]), null);
});

test('a session the proxy alone recorded has no cost, also before a call ended or when all failed', () => {
  const dom = fakeDom(), app = load({ now: NOW, dom });
  const failed = { ...pEnd(0, { 'inspector.ending': 'http_error', status_code: 529, error: 'overloaded_error: Busy' }), name: 'api_error' };
  const gap = log('proxy_gap', { 'inspector.source': 'proxy', unsaved_records: 2, error: 'disk full' }, { ts: T(2) });
  for (const evs of [[pReq(0)], [pReq(0), failed], [gap]]) {
    const s = session(app, evs);
    eq([s.apis, s.noCost], [0, true]);
    app.renderStats([s]);
    assert.match(dom.document.getElementById('stats').textContent, /no cost logged/);
    const h = dom.document.createElement('div');
    app.renderSessionHead(s, h);
    assert.match(text(h), /no cost/);
    assert.doesNotMatch(text(h), /\$0/);
    const said = h.findAll('s-totals')[0].children.find(c => c.textContent === 'no cost').getAttribute('title');
    assert.match(said, /The proxy sees tokens, not prices/);
    const g = app.Graph.buildGraph(s);
    assert.doesNotMatch(JSON.stringify([...g.nodes.values()].map(n => [n.sub, n.sub2, n.title])), /\$0/);
  }
  // With telemetry, which prices each call, it is as with telemetry alone.
  const [asked, sent] = telemetry(), err = log('api_error', { request_id: 'req_0', model: 'claude-test-1', error: 'Overloaded', status_code: 529 }, { ts: T(10), seq: 4 });
  for (const [tel, prox] of [[[asked, sent], [pReq(0)]], [[asked, sent, err], [pReq(0), failed]]]) {
    eq([session(app, tel).noCost, session(app, [...tel, ...prox]).noCost], [false, false]);
  }
});

test('two requests of one moment give their prompts in the order they were stored', () => {
  const app = load({ now: NOW });
  const at = (i, t) => pReq(0, { request_body_id: 'proxy:' + i }, { ts: T(3), summary: { ...Q[0], last_user_text: t, anchor: ['p:' + t] } });
  const [a, b] = [at(1, 'one'), at(2, 'two')];
  eq(session(app, [b, a]).rows.filter(r => r.type === 'prompt').map(r => r.events[0].attrs.prompt), ['one', 'two']);
});

test('a session without telemetry has its prompts and tool calls from the bodies, labelled so', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const side = [pReq(0, { request_body_id: 'proxy:t' }, { ts: T(2), summary: { ...Q[0], n_tools: 0, last_user_text: 'Write a title', anchor: ['p:title'] } })];
  const again = [pReq(0, { request_body_id: 'proxy:r' }, { ts: T(1) + 5 })];
  const agent = [pReq(0, { request_body_id: 'proxy:s', agent_id: 'a1' }, { ts: T(4), summary: { ...Q[0], last_user_text: 'A task', anchor: ['p:task'] } })];
  const s = session(app, [...relayed(), ...side, ...again, ...agent]);
  const prompts = s.rows.filter(r => r.type === 'prompt');
  eq(prompts.map(r => [r.view.l1, r.view.l2, r.reported]), [['List the files', 'read from the request', true]]);
  const t = row(s, 'tool:t1');
  assert.equal(t.reported, true);
  assert.match(t.view.l2, /reported by the agent/);
  assert.match(t.view.l2, /✓ returned a result/);
  assert.doesNotMatch(t.view.l2, /success|accept/);
  assert.match(text(app.overviewTab(t, t.events, s)), /whether you approved it, how long it ran and whether it ran as asked are not known/);
  // Not yet answered, and failed.
  const calls = relayed().filter(e => e.name !== 'proxy_tool_result' && e.attrs.request_body_id === 'proxy:0');
  assert.match(row(session(app, calls), 'tool:t1').view.l2, /reported by the agent/);
  const failed = [...calls, px('proxy_tool_result', 0, { request_id: 'req_0', tool_use_id: 't1', tool_name: 'Bash', success: false, exit_code: 2, error: 'exit code 2', outcome: 'returned' }, { ts: T(21) })];
  const f = row(session(app, failed), 'tool:t1');
  assert.equal(f.view.failed, true);
  assert.match(f.view.l2, /✗ failed: exit code 2/);
  // A link to the call that asked for it, as any tool has.
  app.linkRows(s);
  assert.match(text(app.linkCell(s, t)), /#1/);
});

test('a title and a suggestion the proxy alone saw are named as telemetry names them, for Claude Code only', () => {
  const app = load({ now: NOW });
  const ask = (i, t, n_tools, last_user_text, o = {}) => [pReq(0, { request_body_id: 'proxy:' + i, ...o.a }, { ts: T(t), summary: { ...Q[0], n_tools, last_user_text, anchor: ['p:' + i] } }),
    pResp(0, { request_body_id: 'proxy:' + i, request_id: 'rq' + i }, { ts: T(t + 1), summary: { ...R[1], text: o.text ?? 'ok' } })].map(e => ({ ...e, resource: { 'service.name': o.service ?? 'claude-code' } }));
  const suggest = '[SUGGESTION MODE: Suggest what comes next]', titled = '{"title": "List files"}';
  const read = evs => { const s = session(app, evs); return { q: s.rows.filter(r => r.type === 'api').map(r => r.view.qsrc ?? null), prompts: s.rows.filter(r => r.type === 'prompt').map(r => r.events[0].attrs.prompt), s }; };
  const x = read([...ask(1, 1, 0, '<session>\nList\n</session>'), ...ask(2, 3, 0, 'List', { text: titled }), ...ask(3, 5, 3, 'List'), ...ask(4, 7, 3, suggest), ...ask(5, 9, 3, 'Thanks'), ...ask(6, 11, 0, 'quota')]);
  eq(x.q, ['generate_session_title', 'generate_session_title', null, 'prompt_suggestion', null, null]);
  eq(x.prompts, ['List', 'Thanks']);
  // Every event of the call says so, also once it is read whole; what is stored doesn't.
  const r = x.s.rows.find(r => r.view.qsrc === 'prompt_suggestion');
  eq(r.events.map(e => [e.attrs.query_source, app.Relay.whole(e, null, e.relayed).attrs.query_source, e.relayed.attrs.query_source ?? null]), [['prompt_suggestion', 'prompt_suggestion', null], ['prompt_suggestion', 'prompt_suggestion', null]]);
  // An answer of that form to a request with tools is an answer, and another agent's words are its own.
  eq(read(ask(1, 1, 3, 'Give me JSON', { text: titled })).q, [null]);
  const other = read(ask(1, 1, 3, suggest, { service: 'my-agent' }));
  eq([other.q, other.prompts], [[null], [suggest]]);
  eq(read(ask(1, 1, 3, suggest, { a: { agent_id: 'a1' } })).q, [null]);
});

test('the diagrams draw a reported call as one, and never say it succeeded', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const s = session(app, relayed()), m = app.Flow.build(s);
  const all = [];
  const walk = n => { if (n.type === 'block') all.push(n); (n.items ?? []).forEach(x => x.type && walk(x)); (n.branches ?? []).forEach(walk); };
  walk(m.root);
  eq(all.map(b => b.kind), ['prompt', 'model', 'tool', 'model']);
  const b = all[2];
  assert.equal(b.items[0].reported, true);
  assert.match(JSON.stringify(b), /reported by the agent/);
  const ask = app.Flow.askFor(m, b.id);
  assert.equal(ask.actions[0].status, 'returned');
  eq([ask.actions[0].duration_ms, ask.prompt_event], [null, null]);
  assert.equal(ask.actions[0].events.every(id => s.events.some(e => e.id === id)), true);
  assert.equal(ask.turns[0].response_event, s.events.find(e => e.name === 'api_response_body').id);
  // Telemetry's own call reads as before.
  const both = app.Flow.build(session(app, [...telemetry(), ...relayed()]));
  assert.doesNotMatch(JSON.stringify(both.root, (k, v) => (k === 'reported' ? undefined : v)), /reported by the agent/);
});

test('a call that brings a subagent\'s result back comes after the subagent, not beside it', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const sub = { agent_id: 'a1' }, use = { tool_use_id: 'ag', tool_name: 'Agent', tool_input: '{"subagent_type":"Explore","description":"look"}', request_id: 'req_0' };
  const evs = [pReq(0), pResp(0, {}, { summary: { ...R[0], tool_uses: [{ id: 'ag', name: 'Agent' }] } }), pEnd(0), px('proxy_tool_call', 0, use, { ts: T(10) - 3 }),
    pReq(0, { ...sub, request_body_id: 'proxy:s' }, { ts: T(11) }), pEnd(0, { ...sub, request_body_id: 'proxy:s', request_id: 'req_s' }, { ts: T(15) }),
    pReq(1, {}, { summary: { ...Q[1], anchor: ['r:ag'] } }), px('proxy_tool_result', 0, { ...use, success: true, outcome: 'returned' }, { ts: T(21) + 4 }), pResp(1), pEnd(1)];
  const kinds = n => (n.type === 'wait' ? '…' : n.type === 'block' ? n.kind : n.type === 'par' ? `[${n.branches.map(kinds).join('|')}]` : (n.items ?? []).map(kinds).join('>'));
  assert.equal(kinds(app.Flow.build(session(app, evs)).root), 'prompt>model>[…|agent>model]>merge>model');
});

test('one tool logged by telemetry is not reported again, and the others are', () => {
  const app = load({ now: NOW });
  const more = px('proxy_tool_call', 1, { request_id: 'req_1', tool_use_id: 't2', tool_name: 'Read', tool_input: '{}' }, { ts: T(30) });
  const s = session(app, [...telemetry(), ...relayed(), more]);
  eq(s.rows.filter(r => r.type === 'tool').map(r => [r.key, r.reported]), [['tool:t1', false], ['tool:t2', true]]);
  // Its span alone tells its run too.
  const sp = span('claude_code.tool', { 'gen_ai.tool.call.id': 't1', tool_name: 'Bash' }, { ts: T(11) });
  const q = session(app, [...telemetry().filter(e => !e.name.startsWith('tool_')), sp, ...relayed()]);
  assert.ok(!q.rows.some(r => r.key === 'tool:t1' && r.reported));
});

test('the capture report counts what was seen, saved and missed', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const gap = px('proxy_gap', 0, { request_body_id: undefined, unsaved_records: 3, error: 'disk full' }, { ts: T(5) });
  gap.end_ts_ms = T(8);
  const lost = pReq(1, { request_body_id: 'proxy:l', 'inspector.body_error': 'not saved: x', 'inspector.session_source': 'history', fine_grained_tool_streaming: true, request_headers: { 'anthropic-beta': 'b, a' } }, { ts: T(50) });
  Object.assign(lost, { has_payload: false, payload_ref: null });
  const s = session(app, [...relayed(), gap, lost]);
  const c = s.capture;
  eq([c.calls, c.bodies, c.unsaved], [3, 2, 1]);
  eq(c.endings, { complete: 2, 'in progress': 1 });
  eq(c.sessionSource, { agent: 2, history: 1 });
  eq([c.streaming, c.betas], [{ on: 1 }, ['a', 'b']]);
  eq(session(app, [pReq(0, { fine_grained_tool_streaming: false })]).capture.streaming, { off: 1 });
  // A way to find a session that this page does not know yet is named as it is.
  assert.equal(app.captureFacts(session(app, [pReq(0, { 'inspector.session_source': 'later' })]).capture)['session found by'], 'later (1)');
  const twice = app.captureLine(session(app, [...relayed(), gap, { ...gap, id: gap.id + 0.5, ts_ms: T(9) }]));
  assert.match(text(twice), /2 gaps/);
  eq(c.gaps, [{ at: T(5), until: T(8), records: 3, error: 'disk full' }]);
  const line = app.captureLine(s), said = text(line);
  for (const t of ['0 calls seen by both', '3 by the proxy only', 'session inferred', '1 gap, 1 without bodies', 'request bodies saved2 of 3', 'inferred from the conversation it repeats (1)', '3 records, disk full']) assert.ok(said.includes(t), `${t}: ${said}`);
  assert.equal(app.captureLine(s), line);   // unchanged: the same element, so an open one stays open
  assert.equal(app.captureLine(session(app, telemetry())), null);
  const said1 = s.rows.find(r => /disk full/.test(r.view.l1)).view;
  assert.match(said1.l1, /^⚠ the proxy could not save 3 records of model calls until .*: disk full$/);
  eq([said1.badge, said1.cls], ['gap', 'b-error']);
  const bare = session(app, [...relayed(), px('proxy_gap', 0, { request_body_id: undefined, error: 'unreadable' }, { ts: T(5) })]);
  assert.ok(bare.rows.some(r => r.view.l1 === '⚠ the proxy could not save some model calls: unreadable'));
  eq(app.captureFacts(bare.capture).gaps.replace(/^[^ ]+( [AP]M)?: /, ''), 'unreadable');
});

test('a full event is joined from both full records, and Raw JSON shows each as it was stored', async () => {
  const app = load({ now: NOW, dom: fakeDom(), fetch: async url => ({ ok: true, json: async () => plain(full.get(Number(/\d+$/.exec(url)[0]))) }) });
  const evs = [...telemetry(), ...relayed()];
  const full = new Map(evs.map(e => [e.id, { ...e }]));
  const pq = evs.find(e => e.attrs.request_body_id === 'proxy:0' && e.name === 'api_request_body');
  Object.assign(full.get(pq.id), { payload: { messages: [{ role: 'user', content: 'converted' }] }, original: { input: 'as sent' }, earlier: { messages: [], missing: 'resp_0' } });
  const s = session(app, evs), r = row(s, 'api:rb:rb0');
  const got = await Promise.all(r.events.map(app.fetchFull));
  const q = got.find(e => e.name === 'api_request_body');
  eq(q.payload.messages[0].content, 'converted');
  assert.match(text(app.requestTab(q)), /resp_0\) was not captured/);
  const raw = text(app.rawTab(got));
  assert.match(raw, /as sent/);
  assert.match(raw, /"request_body_id": "rb0"/);
  assert.match(raw, /"request_body_id": "proxy:0"/);
  assert.doesNotMatch(raw, /converted/);
});

test('each row says which record it was read from, and its details what each fact is from', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const drawn = s => { const box = app.document?.createElement('div') ?? fakeDom().document.createElement('div'); app.renderRows(s, box, s.rows); return text(box); };
  const details = (s, r) => text(app.overviewTab(r, r.events, s));
  const api = (s, i = 0) => s.rows.filter(r => r.type === 'api')[i];

  const only = session(app, relayed().map(e => e.name === 'api_request' ? { ...e, attrs: { ...e.attrs, 'inspector.ending_detail': 'as sent' } } : e));
  assert.match(drawn(only), /Capture · 0 calls seen by both · 2 by the proxy only.*proxy only.*read from the request/);
  assert.match(details(only, api(only)), /Recorded by the proxy only.*complete \(as sent\) · proxy.*not logged \(never worked out from the tokens\).*http · https:\/\/api\.example\/v1\/messages.*an id the agent sent/);
  assert.match(details(only, row(only, 'tool:t1')), /Reported by the agent.*No telemetry logged the call/);

  // A body that could not be saved says why.
  const lost = session(app, relayed().map(e => e.name === 'api_request_body' ? { ...e, has_payload: false, payload_ref: null, attrs: { ...e.attrs, 'inspector.body_error': 'disk full' } } : e));
  assert.match(details(lost, api(lost)), /proxy, not kept: disk full/);

  // Telemetry alone knows the first call, and the two disagree on the second.
  const mixed = session(app, [...telemetry(), ...relayed().filter(e => e.attrs.request_body_id === 'proxy:1' && e.name !== 'api_request'), pEnd(1, { output_tokens: 8 })]);
  assert.match(drawn(mixed), /telemetry only.*≠ sources disagree/);
  assert.match(details(mixed, api(mixed)), /Logged by telemetry only: the proxy did not see it/);
  assert.match(text(app.captureLine(mixed)), /output tokens 9 \(telemetry\), 8 \(proxy\)/);
  // A tool telemetry logged has no such note.
  assert.doesNotMatch(details(mixed, row(mixed, 'tool:t1')), /Reported by the agent|Joined from/);

  const c = codex(load({ now: NOW, dom: fakeDom() }), [start(T(1)), done(T(4)), start(T(5)), done(T(9)), ...codexCall(0, T(3))]);
  assert.match(drawn(c), /1 possibly the same.*possibly the same call/);
  assert.match(details(c, c.rows.find(r => r.maybe)), /Recorded by the proxy, possibly logged by telemetry too.*counts in no total/);
});

test('a joined call names the record each of its facts is really from', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const said = evs => { const s = session(app, evs), r = s.rows.find(r => r.type === 'api'); assert.equal(r.src, 'both'); return text(app.overviewTab(r, r.events, s)); };
  const of0 = e => !/1$/.test(e.attrs.request_body_id ?? e.attrs.request_id ?? '');
  const tel = telemetry().filter(of0), prox = relayed().filter(of0), noTokens = e => ({ ...e, attrs: Object.fromEntries(Object.entries(e.attrs).filter(([k]) => !/_tokens$/.test(k))) });
  assert.match(said([...tel, ...prox]), /bodiesproxy.*tokenstelemetry/);
  // Telemetry has not logged the end yet, or logged it without tokens.
  assert.match(said([...tel.filter(e => e.name === 'api_request_body'), ...prox]), /tokensproxy/);
  assert.match(said([...tel.map(noTokens), ...prox]), /tokensproxy/);
  // Some of them from each.
  assert.match(said([...tel.map(e => { const { cache_read_tokens, ...attrs } = e.attrs; return { ...e, attrs }; }), ...prox]), /tokenstelemetry and proxy/);
  // --proxy-no-bodies: telemetry's are the ones shown.
  const bare = e => /_body$/.test(e.name) ? { ...e, has_payload: false, payload_ref: null, summary: { model: 'claude-test-1' } } : e;
  assert.match(said([...tel, ...prox.map(bare)]), /bodiestelemetry/);
  assert.match(said([...telemetry({ bodies: false }).filter(of0), ...prox.map(bare)]), /bodiesproxy, not kept/);
  // One of the two bodies only.
  assert.match(said([...tel, ...prox.map(e => e.name === 'api_request_body' ? bare(e) : e)]), /request bodytelemetry.*response bodyproxy/);
  // No end of it logged at all: nothing is said of tokens.
  assert.doesNotMatch(said([...tel, ...prox].filter(e => e.name === 'api_request_body')), /tokens(proxy|telemetry)/);
  // Its span alone tells them, or its response body.
  const sp = span('claude_code.llm_request', { request_id: 'req_0', model: 'claude-test-1', input_tokens: 10, output_tokens: 5, success: 'true' }, { ts: T(1), end: T(10) });
  assert.match(said([sp, ...prox.map(noTokens)]), /tokenstelemetry/);
  assert.match(said([...tel.filter(e => e.name === 'api_request_body'), ...prox.map(noTokens).map(e => e.name === 'api_response_body' ? { ...e, summary: { ...e.summary, usage: { input_tokens: 1 } } } : e)]), /tokensproxy/);
});

test('a call whose request was not saved is still one call, joined by its request id', () => {
  const app = load({ now: NOW });
  const rest = relayed().filter(e => e.name !== 'api_request_body');
  const s = session(app, [...telemetry(), ...rest]);
  eq(totals(s), { cost: 0.5, tin: 13, tout: 14, tcr: 217, tcw: 7, apis: 2, prompts: 1 });
  eq([s.capture.both, s.capture.bodies, s.capture.calls], [2, 0, 2]);
  eq(session(app, rest).capture.sessionSource, { agent: 2 });
  // Of Codex, nothing says when it was sent: it is paired with none.
  eq(cap(codex(load({ now: NOW }), [start(T(1)), done(T(4)), ...codexCall(0, T(1)).slice(1)])), [0, 1, 1, 0]);
  // One of which only the response is left.
  eq(session(app, [pResp(0)]).capture.endings, { 'in progress': 1 });
  eq(app.Relay.differences(null, pEnd(0)), []);
});

test('a request with tools, a system prompt and pictures shows all of it, whatever format it was sent in', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const said = text(app.requestTab({ ...pReq(0), payload: { model: 'gpt-t', max_tokens: 5, system: 'Be brief', tools: [{ name: 'shell', description: 'Runs a command', input_schema: {} }], messages: [
    { role: 'user', content: 'plain' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'url', url: 'u' } }, { type: 'document', title: 'a.pdf' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'tool_use', id: 'c1', name: 'shell', input: { cmd: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'a.txt', is_error: true }, { type: 'odd', x: 1 }] },
    { role: 'user', content: '' }, { role: 'user', content: { odd: true } },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>be kind</system-reminder>' }] },
  ] } }));
  for (const t of ['system · 1 block(s) · 8 chars', 'tools · 1: shell', 'Runs a command', 'Messages (7)', '🔧 shell', '↩ result', '[image]', '[odd]']) assert.ok(said.includes(t), `${t}: ${said}`);
  assert.match(text(app.requestTab({ ...pReq(0), payload: null })), /Body not available/);
  assert.match(text(app.requestTab({ ...pReq(0), payload: 'no JSON' })), /no JSON/);
});

test('an open call has a tab for what was sent and what came back, and says which record each event is from', async () => {
  const bodies = { api_request_body: { model: 'claude-test-1', messages: [{ role: 'user', content: 'List the files' }] }, api_response_body: { model: 'claude-test-1', role: 'assistant', stop_reason: 'tool_use', content: [
    { type: 'text', text: 'Looking', cache_control: { type: 'ephemeral', ttl: '1h' } }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } };
  const full = new Map();
  const app = load({ now: NOW, dom: fakeDom(), fetch: async url => ({ ok: true, json: async () => plain(full.get(Number(/\d+$/.exec(url)[0]))) }) });
  const sp = span('claude_code.llm_request', { request_id: 'req_0', success: 'true' }, { ts: T(1), end: T(10) });
  sp.span.events = [{ name: 'first_token', attrs: { ms: 300 } }];
  const evs = [...telemetry(), ...relayed(), sp];
  for (const e of evs) full.set(e.id, { ...e, ...(bodies[e.name] ? { payload: bodies[e.name] } : {}) });
  const s = session(app, evs), r = row(s, 'api:rb:rb0'), box = fakeDom().document.createElement('div');
  await app.buildDetail(r, box, s);
  const tabs = box.findAll('tab');
  eq(tabs.map(text), ['Overview', 'Request', 'Response', 'Span events', 'Raw JSON']);
  const open = name => { tabs.find(t => text(t) === name).click(); assert.ok(tabs.find(t => text(t) === name).classList.contains('active')); return text(box); };
  const over = text(box);
  assert.match(over, /from telemetry · /);
  assert.match(over, /from the proxy · /);
  assert.match(open('Request'), /file: 0\.request\.json.*Messages \(1\).*List the files/);
  assert.match(open('Response'), /file: 0\.response\.json.*stop_reasontool_use.*text · cache_control=ephemeral\/1h.*Looking.*Bash/);
  assert.match(open('Span events'), /first_token.*ms300/);
  assert.match(open('Raw JSON'), /"request_body_id": "proxy:0"/);
  // The tab stays open when the row is drawn again.
  const again = fakeDom().document.createElement('div');
  await app.buildDetail(r, again, s);
  assert.ok(again.findAll('tab').find(t => text(t) === 'Raw JSON').classList.contains('active'));
});

test('the conversation a request goes on from is shown apart from what it sent', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const ask = earlier => app.requestTab({ ...pReq(0), payload: { model: 'm', messages: [{ role: 'user', content: 'and now' }] }, earlier });
  const said = ask({ messages: [{ role: 'user', content: 'before' }, { role: 'assistant', content: 'an answer' }], missing: 'resp_9' });
  assert.match(text(said), /earlier conversation · 2 messages.*not in this request: rebuilt from the calls captured before it/);
  // Drawn when it is opened, and once.
  const box = said.findAll('msg').find(d => /earlier conversation/.test(text(d))), toggle = () => box.listeners.toggle.forEach(f => f());
  assert.doesNotMatch(text(box), /an answer/);
  box.open = false; toggle();
  assert.doesNotMatch(text(box), /an answer/);
  box.open = true; toggle(); toggle();
  assert.equal(text(box).split('Unknown before this').length, 2);
  assert.match(text(box), /assistant · an answer/);
  assert.doesNotMatch(text(ask(undefined)), /earlier conversation|was not captured/);
});

test('a refusal only the proxy saw is shown as one, with what the API said', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const said = { ...R[1], stop_reason: 'refusal', text: '', stop_details: { category: 'cyber', explanation: 'policy', recommended_model: 'claude-test-2' } };
  const s = session(app, [pReq(0), pResp(0, {}, { summary: said }), pEnd(0)]), r = s.rows.find(r => r.type === 'api');
  assert.equal(s.refused, 1);
  assert.match(text(app.overviewTab(r, r.events, s)), /The model refused this request.*refused byclaude-test-1.*categorycyber.*explanationpolicy.*recommended modelclaude-test-2/);
  // Another model answered.
  const f = session(app, [pReq(0), pResp(0, {}, { summary: { ...R[0], model: 'claude-test-2' } }), pEnd(0)]), q = f.rows.find(r => r.type === 'api');
  assert.equal(f.fellBack, 1);
  assert.match(text(app.overviewTab(q, q.events, f)), /answered with another model.*model asked forclaude-test-1.*answered byclaude-test-2/);
});

test('a model answering under its dated name is the model that was asked', () => {
  const app = load({ now: NOW });
  for (const [asked, served] of [['gpt-t', 'gpt-t-2026-01-31'], ['claude-test-1', 'claude-test-1-20260131']]) {
    const s = session(app, [pReq(0, { model: asked }, { summary: { ...Q[0], model: asked } }), pResp(0, { model: served }, { summary: { ...R[0], model: served } }), pEnd(0, { model: served })]);
    eq([s.fellBack, s.rows.find(r => r.type === 'api').view.refusal ?? null], [0, null], served);
  }
  const { sameModel } = app.Relay;
  eq([['claude-x[1m]', 'claude-x-20260131'], ['m-latest', 'm-20260131'], ['m-20260131', 'm-20260201'], ['gpt-5', 'gpt-5-mini'], ['m-2', 'm-20']].map(([a, b]) => sameModel(a, b)), [true, true, true, false, false]);
  // A router chose the model: nobody refused.
  const chat = { 'inspector.api': 'chat' };
  const s = session(app, [pReq(0, { ...chat, model: 'auto' }, { summary: { ...Q[0], model: 'auto' } }), pResp(0, chat, { summary: { ...R[0], model: 'some/model' } }), pEnd(0, chat)]);
  assert.equal(s.fellBack, 0);
});

test('a call the proxy sees running is running, whatever its agent does meanwhile', () => {
  const app = load({ now: NOW });
  // The next call of the same agent ended: without the proxy, that says the first was given up.
  const q = { query_source: 'repl_main_thread' };
  const alone = session(app, telemetry().filter(e => !(e.attrs.request_id === 'req_0' || e.name.startsWith('tool_'))));
  assert.equal(row(alone, 'api:rb:rb0').superseded, true);
  const s = session(app, [pReq(0, q), pReq(1, q), pResp(1, q), pEnd(1, q)]);
  const r = s.rows.find(r => r.events[0].attrs.request_body_id === 'proxy:0');
  assert.ok(!r.superseded && !r.retried && !r.cancelled);
  assert.match(r.view.l1, /waiting|in flight/);
  // In the flow too: its model block still runs.
  const models = [], walk = n => { if (n.type === 'block' && n.kind === 'model') models.push(...n.items); (n.items ?? []).forEach(x => x.type && walk(x)); (n.branches ?? []).forEach(walk); };
  walk(app.Flow.build(s).root);
  eq(models.map(m => !!m.running).sort(), [false, true]);
});

test('a call whose end nobody saw says so, and is not called cut off by its provider', () => {
  const app = load({ now: NOW });
  const s = session(app, [pReq(0), px('api_request', 0, { request_id: 'proxy:0', request_status: 'failed', 'inspector.ending': 'unknown' }, { ts: T(9) })]);
  const v = s.rows.find(r => r.type === 'api').view;
  assert.equal(v.badge, 'end unknown');
  assert.match(v.l1 + v.l2, /how it ended is not known/);
  const cut = session(app, [pReq(0), pEnd(0, { request_status: 'cancelled', 'inspector.ending': 'cancelled' })]);
  assert.match(JSON.stringify(cut.rows.find(r => r.type === 'api').view), /the agent closed the connection/);
});

test('an end nobody saw is no cut-off in any count, diagram or summary', () => {
  const app = load({ now: NOW });
  // As stored now, and as an earlier build of the proxy stored it.
  for (const old of [{}, { request_status: 'failed' }]) {
    const s = session(app, [pReq(0), px('api_request', 0, { request_id: 'proxy:0', 'inspector.ending': 'unknown', ...old }, { ts: T(9) })]);
    eq([s.cutOff, s.stopped, s.rows.find(r => r.type === 'api').endedEarly], [0, 0, null]);
    const g = app.Graph.buildGraph(s), m = [...g.nodes.values()].find(n => n.kind === 'model');
    eq([m.cuts, m.unseen], [0, 1]);
    const models = [], walk = n => { if (n.type === 'block' && n.kind === 'model') models.push(n); (n.items ?? []).forEach(x => x.type && walk(x)); (n.branches ?? []).forEach(walk); };
    walk(app.Flow.build(s).root);
    eq(models[0].items.map(i => [i.cut, i.unseen]), [[false, true]]);
    const said = JSON.stringify(models[0]);
    assert.match(said, /1 end unknown/);
    assert.doesNotMatch(said, /cut off/);
  }
});

test('Setup says how to use the proxy, or how to start it', () => {
  const { setupProxy } = load({ dom: fakeDom() });
  const said = p => setupProxy(p).map(text).join(' ');
  assert.match(said(null), /Off\. Start the inspector with --proxy/);
  const p = { url: 'http://127.0.0.1:4320', bodies: true, unsaved: 0, last_error: null, upstreams: [{ name: 'anthropic', url: 'https://api.anthropic.com' }] };
  assert.match(said(p), /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:4320\/anthropic/);
  assert.match(said(p), /they can hold secrets/);
  assert.doesNotMatch(said(p), /Saving failed/);
  assert.match(said({ ...p, bodies: false, unsaved: 2, last_error: 'disk full' }), /No bodies are kept.*Saving failed for 2 record\(s\).*disk full/);
});

test('a call known only by its span is joined by request id, with its request by the body', () => {
  const app = load({ now: NOW });
  const sp = span('claude_code.llm_request', { request_id: 'req_0', model: 'claude-test-1', input_tokens: 10, output_tokens: 5, cache_read_tokens: 100, cache_creation_tokens: 7, success: 'true' }, { ts: T(1), end: T(10) });
  const one = relayed().filter(e => e.attrs.request_body_id === 'proxy:0' && e.name.startsWith('api_'));
  const got = evs => { const s = session(app, evs); return [s.capture.both, s.capture.proxy, s.apis, s.tin, s.rows.filter(r => r.type === 'api').length]; };
  eq(got([sp, ...one]), [1, 0, 1, 10, 1]);
  // Its request logged too, which no response body ties to the span.
  const req = telemetry().find(e => e.name === 'api_request_body');
  eq(got([sp, req, ...one]), [1, 0, 1, 10, 1]);
  eq(got([...one, req, sp]), [1, 0, 1, 10, 1]);
});

test('a call whose response body was not logged is counted once, by its end and its request', () => {
  const app = load({ now: NOW });
  const s = session(app, [...telemetry().filter(e => e.name !== 'api_response_body'), ...relayed()]);
  eq(totals(s), { cost: 0.5, tin: 13, tout: 14, tcr: 217, tcw: 7, apis: 2, prompts: 1 });
  eq([s.capture.both, s.rows.filter(r => r.type === 'api').length], [2, 2]);
  eq(s.rows.filter(r => r.type === 'api').map(r => r.events.map(e => e.name).sort()), Array(2).fill(['api_request', 'api_request_body', 'api_response_body']));
});

test('a response body telemetry names but could not store is read from the proxy', () => {
  const app = load({ now: NOW });
  const gone = telemetry().map(e => e.name === 'api_response_body' ? { ...e, has_payload: false, payload_ref: undefined, summary: { unavailable: true } } : e);
  const s = session(app, [...gone, ...relayed()]);
  const e = s.rows.find(r => r.type === 'api').events.find(e => e.name === 'api_response_body');
  eq([e.payload_ref, e.summary.text, e.ts_ms, app.Relay.hasBody(e)], ['0.response.json', 'Looking', T(10), true]);
  assert.equal(e.id, e.relayed.id);   // asked of the server under the id that has the body
  // Neither has it: nothing is made up.
  const none = session(app, [...gone, ...relayed().filter(e => e.name !== 'api_response_body')]);
  assert.ok(!app.Relay.hasBody(none.rows.find(r => r.type === 'api').events.find(e => e.name === 'api_response_body')));
});

test('a proxy that keeps no bodies takes none away from telemetry', () => {
  const app = load({ now: NOW });
  const sizes = relayed().map(e => /_body$/.test(e.name) ? { ...e, has_payload: false, payload_ref: null, summary: { model: 'claude-test-1' } } : e);
  const s = session(app, [...telemetry(), ...sizes]), evs = s.rows.find(r => r.type === 'api').events;
  const q = evs.find(e => e.name === 'api_request_body'), a = evs.find(e => e.name === 'api_response_body');
  eq([q.payload_ref, q.summary.last_user_text, a.payload_ref, a.summary.text], ['rb0.json', 'List the files', 'req_0.json', 'Looking']);
  eq([s.capture.both, s.capture.bodies], [2, 0]);
});

test('regression: a long command of a joined event is fetched once, then read whole', async () => {
  const input = JSON.stringify({ command: 'x'.repeat(800), run_in_background: true }), full = new Map(), fetched = [];
  const app = load({ now: NOW, fetch: async url => { fetched.push(url); return { ok: true, json: async () => plain(full.get(Number(/\d+$/.exec(url)?.[0])) ?? {}) }; } });
  fetched.length = 0;   // the page's own request when it loads
  const evs = relayed();
  for (const e of evs) if (e.attrs.tool_input) {
    full.set(e.id, { ...e, attrs: { ...e.attrs, tool_input: input } });
    e.attrs = { ...e.attrs, tool_input: input.slice(0, 500) + '…' }; e.truncated = true;
  }
  const s = session(app, evs), bg = () => app.Graph.buildGraph(s).edges.get('main>tool:terminal').bg;
  assert.equal(bg(), 0, 'unknown until the full event is in');
  await new Promise(r => setImmediate(r));
  const asked = fetched.length;
  assert.ok(asked > 0);
  const seen = [];
  for (let i = 0; i < 5; i++) { app.buildSession(s); seen.push(bg()); await new Promise(r => setImmediate(r)); }
  eq(seen, [1, 1, 1, 1, 1]);
  assert.equal(fetched.length, asked, 'nothing is fetched again');
  // A new snapshot may give its number to another event: that one is read anew.
  app.S.full.clear();
  bg();
  assert.ok(fetched.length > asked);
});

test('regression: a call cut off before any answer is one row with --proxy-no-bodies too', () => {
  const app = load({ now: NOW });
  const bare = e => /_body$/.test(e.name) ? { ...e, has_payload: false, payload_ref: null, summary: { model: 'claude-test-1', n_messages: 1, n_tools: 3 } } : e;
  const tel = status => telemetry().slice(0, 4).filter(e => e.name !== 'api_response_body').map(e => e.name === 'api_request' ? { ...e, attrs: { ...e.attrs, ...status } } : e);
  const prox = [pReq(0), pEnd(0, { 'inspector.ending': 'cut_off', request_status: 'failed' })].map(bare);
  // Also where telemetry does not say that it ended early (before Claude Code 2.1.349).
  for (const status of [{ request_status: 'failed' }, {}]) for (const evs of [[...tel(status), ...prox], [...prox, ...tel(status)]]) {
    const s = session(app, evs), api = s.rows.filter(r => r.type === 'api');
    eq(api.map(r => [r.key, r.endedEarly, r.src]), [['api:rb:rb0', 'failed', 'both']]);
    eq([s.capture.both, s.capture.proxy, s.capture.telemetry, s.cutOff], [1, 0, 0, 1]);
    eq(totals(s), plain(totals(session(app, tel({ request_status: 'failed' })))));
  }
  // The request before it, already told by its own end, is not taken for it.
  const next = [log('api_request_body', { request_body_id: 'rb9', model: 'claude-test-1', query_source: 'repl_main_thread' }, { ts: T(12), seq: 9, summary: Q[1] })];
  const s = session(app, [...tel({ request_status: 'failed' }), ...next, ...prox]);
  eq(s.rows.filter(r => r.type === 'api').map(r => r.key), ['api:rb:rb0', 'api:rb:rb9']);
  // Telemetry that logs no bodies has no request of its own to give it.
  const none = session(app, [...tel({ request_status: 'failed' }).filter(e => e.name !== 'api_request_body'), ...prox]);
  eq(none.rows.filter(r => r.type === 'api').map(r => [r.key, r.endedEarly, r.src]), [['api:rb:proxy:0', 'failed', 'both']]);
});

test('the full record of an event only the proxy has keeps how it was joined', () => {
  const app = load({ now: NOW });
  const full = e => ({ ...e.relayed, attrs: { ...e.relayed.attrs, extra: 'whole' } });
  const s = session(app, relayed());
  const again = e => app.Relay.whole(e, null, full(e));
  const tool = again(row(s, 'tool:t1').events.find(e => e.name === 'tool_result'));
  eq([tool.name, tool.reported, tool.attrs.extra, tool.also.map(x => x.from)], ['tool_result', true, 'whole', ['proxy']]);
  const call = again(s.rows.find(r => r.type === 'api').events[0]);
  eq([call.src, call.maybe ?? null, call.attrs.extra], ['proxy', null, 'whole']);
  const c = codex(load({ now: NOW }), [start(T(1)), done(T(4)), start(T(5)), done(T(9)), ...codexCall(0, T(3))]);
  const apart = again(c.rows.find(r => r.maybe).events[0]);
  assert.ok(apart.maybe && apart.attrs.extra === 'whole');
});

// ------------------------------------------------------------------ Codex
const cx = (name, attrs = {}, { ts, thread = 'th' } = {}) => {
  const e = log(name, { 'conversation.id': thread, model: 'gpt-t', originator: 'codex_exec', ...attrs }, { ts, session: thread });
  return { ...e, resource: { 'service.name': 'codex_exec' } };
};
const start = ts => cx('codex.websocket_request', { duration_ms: '0', success: 'true' }, { ts });
const done = (ts, a = {}) => cx('codex.sse_event', { 'event.kind': 'response.completed', input_token_count: '100', cached_token_count: 60, output_token_count: '7', ...a }, { ts });
const codexCall = (i, ts, { own, tokens = [40, 60, 7], tools = [], end = 5, thread = 'th' } = {}) => {
  const a = { 'conversation.id': thread, model: 'gpt-t', 'inspector.api': 'responses', 'inspector.transport': 'websocket', 'inspector.upstream': 'chatgpt', request_id: `proxy:${i}`, ...(own != null ? { 'inspector.agent_start_ms': own } : {}) };
  const [input_tokens, cache_read_tokens, output_tokens] = tokens;
  return [
    body(px('api_request_body', i, a, { ts, session: thread, summary: { model: 'gpt-t', n_messages: 1, n_tools: 1, last_user_text: 'go', anchor: ['p:go'] } }), `${i}.request.json`),
    body(px('api_response_body', i, a, { ts: ts + end * 100, session: thread, summary: { id: `resp_${i}`, tool_uses: tools.map(id => ({ id, name: 'shell' })) } }), `${i}.response.json`),
    px('api_request', i, { ...a, 'inspector.ending': 'complete', input_tokens, cache_read_tokens, output_tokens }, { ts: ts + end * 100, session: thread }),
  ];
};
const cap = s => [s.capture.both, s.capture.proxy, s.capture.telemetry, s.capture.maybe];
const codex = (app, evs) => { app.addEvents(evs); const s = app.S.sessions.get('th'); app.buildSession(s); return s; };

test('a Codex call is the one its request says started at the same time', () => {
  const prompt = () => cx('codex.user_prompt', { prompt: 'go', prompt_length: '2' }, { ts: T(0) });
  const tel = () => [prompt(), start(T(1)), done(T(6)), start(T(7)), done(T(12))];
  const alone = codex(load({ now: NOW }), tel());
  const two = [...codexCall(0, T(1) + 3, { own: T(1) }), ...codexCall(1, T(7) + 3, { own: T(7) })];
  const both = codex(load({ now: NOW }), [...two, ...tel()]);
  eq(cap(both), [2, 0, 0, 0]);
  eq(totals(both), plain(totals(alone)));
  eq(both.apis, 2);
  assert.ok(both.rows.filter(r => r.type === 'api').every(r => r.events.some(e => e.name === 'api_request_body' && e.has_payload)));
});

test('a response body the proxy recorded says which tool calls Codex was asked for together: nothing is inferred', () => {
  const tool = (id, at, end) => [cx('codex.tool_decision', { call_id: id, tool_name: 'shell', decision: 'approved' }, { ts: T(at) }),
    cx('codex.tool_result', { call_id: id, tool_name: 'shell', arguments: '{}', output: 'ok', success: 'true', duration_ms: String((end - at) * 100) }, { ts: T(end) })];
  const tel = () => [start(T(1)), done(T(6)), ...tool('c1', 7, 9), ...tool('c2', 10, 12)];
  const several = evs => plain(codex(load({ now: NOW }), evs).rows.find(r => r.type === 'api').several);
  eq(several(tel()), { kind: 'one', likely: true });
  eq(several([...tel(), ...codexCall(0, T(1) + 3, { own: T(1), tools: ['c1', 'c2'] })]), { kind: 'one', likely: false });
});

test('without its start, a Codex call is told by its tokens or tools, or as the only one there', () => {
  const near = [start(T(1)), done(T(4)), start(T(5)), done(T(9), { output_token_count: '8' })];
  const got = (evs, more) => cap(codex(load({ now: NOW }), [...evs, ...more]));
  eq(got(near, codexCall(0, T(3), { tokens: [40, 60, 8] })), [1, 0, 1, 0]);
  eq(got([start(T(1)), done(T(4))], codexCall(0, T(3))), [1, 0, 0, 0]);
  const tool = cx('codex.tool_decision', { call_id: 'c1', tool_name: 'shell', decision: 'approved' }, { ts: T(2) });
  eq(got([start(T(1)), tool, done(T(4)), start(T(5)), done(T(9))], codexCall(0, T(3), { tools: ['c1'] })), [1, 0, 1, 0]);
  // Beside one still running, whose tokens nobody knows, the one with the same tokens.
  eq(got([start(T(1)), done(T(2)), start(T(3))], codexCall(0, T(3), { end: 1 })), [1, 0, 1, 0]);
  // Still running itself: the only call it can be.
  eq(got([start(T(1))], codexCall(0, T(3)).slice(0, 1)), [1, 0, 0, 0]);
  // Too far apart, of another thread or another model: another call.
  eq(got([start(T(1)), done(T(4))], codexCall(0, T(30))), [0, 1, 1, 0]);
});

test('regression: a Codex call that started at another time, or asked for other tools, is another call', () => {
  const got = (evs, more) => cap(codex(load({ now: NOW }), [...evs, ...more]));
  const ran = (id, name = 'shell') => cx('codex.tool_decision', { call_id: id, tool_name: name, decision: 'approved' }, { ts: T(2) });
  const tel = (...tools) => [start(T(1)), ...tools, done(T(4))];
  // The same tokens, and near in time: what contradicts it goes first.
  eq(got(tel(), codexCall(0, T(5), { own: T(5) })), [0, 1, 1, 0]);
  eq(got(tel(ran('c1')), codexCall(0, T(1), { tools: ['c2'] })), [0, 1, 1, 0]);
  eq(got(tel(ran('c1')), codexCall(0, T(5), { own: T(5), tools: ['c2'] })), [0, 1, 1, 0]);
  // Both count: neither is taken for the other.
  eq(totals(codex(load({ now: NOW }), [...tel(), ...codexCall(0, T(5), { own: T(5) })])).tout, 14);
  // One of the two says that it is the same call, the other that it is not: nothing tells for sure.
  eq(got(tel(ran('c1')), codexCall(0, T(1), { own: T(1), tools: ['c2'] })), [0, 0, 1, 1]);
  eq(got(tel(ran('c1')), codexCall(0, T(5), { own: T(5), tools: ['c1'] })), [0, 0, 1, 1]);
  // Codex logs a request once it was sent, a little after the start that the request names.
  eq(got(tel(), codexCall(0, T(1), { own: T(1) - 2 })), [1, 0, 0, 0]);
  const slow = cx('codex.websocket_request', { duration_ms: '202', success: 'true' }, { ts: T(4) });
  eq(got([slow, done(T(6))], codexCall(0, T(2), { own: T(4) - 202 })), [1, 0, 0, 0]);
  // What a code-mode script ran is in no response: it contradicts nothing.
  const nested = ran('exec-0a1b2c3d-0000-4000-8000-000000000000', 'exec_command');
  eq(got(tel(nested), codexCall(0, T(1), { tools: ['c2'] })), [1, 0, 0, 0]);
});

test('a Codex call over HTTP is told by when it was sent, and by its model', () => {
  const http = (ts, ms, a = {}) => cx('codex.api_request', { duration_ms: String(ms), endpoint: '/responses', 'http.response.status_code': 200, success: 'true', ...a }, { ts });
  const got = (evs, more) => cap(codex(load({ now: NOW }), [...evs, ...more]));
  // Logged when its answer began, two seconds after it was sent.
  eq(got([http(T(21), 2000), done(T(26))], codexCall(0, T(1))), [1, 0, 0, 0]);
  eq(got([http(T(21), 0), done(T(26))], codexCall(0, T(1))), [0, 1, 1, 0]);
  eq(got([http(T(1), 0, { model: 'gpt-other' }), done(T(4), { model: 'gpt-other' })], codexCall(0, T(1))), [0, 1, 1, 0]);
});

test('a Codex call its thread went on without is no interrupted one when the proxy saw it end', () => {
  // No end logged, and the thread sent its next request.
  const tel = () => [start(T(1)), start(T(9)), done(T(12))];
  const first = s => s.rows.filter(r => r.type === 'api')[0];
  const alone = codex(load({ now: NOW }), tel());
  assert.match(JSON.stringify(first(alone).view), /interrupted/);
  const s = codex(load({ now: NOW }), [...tel(), ...codexCall(0, T(1) + 3, { own: T(1) })]);
  assert.doesNotMatch(JSON.stringify(first(s).view), /interrupted/);
  eq([s.capture.both, s.tout], [1, 14]);
});

test('a Codex call of which only the end was logged is told by when it began', () => {
  const got = (a, more) => cap(codex(load({ now: NOW }), [done(T(20), a), ...more]));
  eq(got({ duration_ms: '1900' }, codexCall(0, T(1), { end: 19 })), [1, 0, 0, 0]);
  eq(got({}, codexCall(0, T(1), { end: 19 })), [0, 1, 1, 0]);
});

test('a tool only the proxy saw of a Codex thread reads as Codex names it', () => {
  const s = codex(load({ now: NOW }), [...codexCall(0, T(1), { tools: ['c1'] }),
    px('proxy_tool_call', 0, { 'conversation.id': 'th', request_id: 'proxy:0', tool_use_id: 'c1', tool_name: 'exec_command', tool_input: '{"cmd":"ls -a"}' }, { ts: T(6), session: 'th' })]);
  const r = row(s, 'tool:c1');
  assert.equal(r.reported, true);
  assert.match(r.view.l1 + r.view.l2, /ls -a/);
  eq(JSON.parse(r.events[0].attrs.tool_parameters), { full_command: 'ls -a' });
});

test('a Codex call that fits two is apart as possibly the same, outside totals and diagrams', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const s = codex(app, [start(T(1)), done(T(4)), start(T(5)), done(T(9)), ...codexCall(0, T(3))]);
  eq(cap(s), [0, 0, 2, 1]);
  eq(totals(s), { cost: 0, tin: 80, tout: 14, tcr: 120, tcw: 0, apis: 2, prompts: s.prompts });
  const r = s.rows.find(r => r.maybe);
  eq(pills(r), ['maybe']);
  // Cut off, it is not one more call cut off.
  const cut = codexCall(0, T(3));
  Object.assign(cut[2].attrs, { 'inspector.ending': 'cut_off', request_status: 'failed' });
  const c = codex(load({ now: NOW }), [start(T(1)), done(T(4)), start(T(5)), done(T(9)), ...cut]);
  eq([c.rows.find(r => r.maybe).endedEarly, c.cutOff], ['failed', 0]);
  app.linkRows(s);
  assert.ok(r.link.same >= 1 && r.link.tag == null);
  assert.match(text(app.linkCell(s, r)), /≟#1/);
  assert.match(text(app.captureLine(s)), /1 possibly the same/);
  const drawn = JSON.stringify(app.Graph.buildGraph(s).facts.evs.map(e => e.attrs?.request_body_id ?? ''));
  assert.ok(!drawn.includes('proxy:0'));
  // Known for sure once its tokens tell: the same rows, whichever came first.
  const sure = codex(load({ now: NOW }), [...codexCall(0, T(3), { tokens: [40, 60, 9] }), start(T(1)), done(T(4)), start(T(5)), done(T(9), { output_token_count: '9' })]);
  eq(cap(sure), [1, 0, 1, 0]);
});

test('what an ambiguous Codex call asked for stays apart with it: no prompt, no tool in a total or diagram', () => {
  const app = load({ now: NOW, dom: fakeDom() });
  const tel = () => [start(T(1)), done(T(4)), start(T(5)), done(T(9))];
  const own = { 'conversation.id': 'th', model: 'gpt-t', request_id: 'proxy:0', tool_use_id: 'c1', tool_name: 'exec_command', tool_input: '{"cmd":"ls -a"}' };
  const asked = px('proxy_tool_call', 0, own, { ts: T(8), session: 'th' });
  const failed = px('proxy_tool_result', 0, { ...own, success: false, outcome: 'returned', exit_code: 2, error: 'exit code 2' }, { ts: T(9), session: 'th' });
  const alone = codex(load({ now: NOW }), tel());
  const s = codex(app, [...tel(), ...codexCall(0, T(3), { tools: ['c1'] }), asked, failed]);
  eq(cap(s), [0, 0, 2, 1]);
  eq(totals(s), plain(totals(alone)));
  eq([s.prompts, s.failed, s.rows.filter(r => r.type === 'prompt').length], [0, 0, 0]);
  const r = row(s, 'tool:c1');
  assert.ok(r.maybe && r.reported);
  assert.match(r.view.l2, /✗ failed: exit code 2/);
  assert.match(text(app.overviewTab(r, r.events, s)), /possibly the same call.*counts in no total/);
  assert.equal(app.Relay.whole(r.events[0], null, asked).maybe, r.maybe);
  const shape = s => { const g = app.Graph.buildGraph(s); return [[...g.nodes.keys()].sort(), g.facts.calls.length]; };
  eq(shape(s), plain(shape(alone)));
  // Nor does a call only its response lists get into the diagrams.
  const other = load({ now: NOW, dom: fakeDom() });
  other.S.provSinks = { tools: ['Bash'], prefixes: [] };
  const listed = codex(other, [...tel(), ...codexCall(0, T(3), { tools: ['c1'] }).map(e => e.name === 'api_response_body' ? { ...e, summary: { ...e.summary, tool_uses: [{ id: 'c1', name: 'Bash', input: '{"command":"ls"}' }] } } : e)]);
  eq(listed.rows.filter(r => r.proposal).map(r => [r.key, !!r.maybe]), [['tool:c1', true]]);
  assert.doesNotMatch(JSON.stringify(other.Flow.build(listed).root), /"t:c1"/);
});

test('a Codex session without telemetry is Codex\'s, with its subagent\'s thread inside it', () => {
  const app = load({ now: NOW });
  const kid = codexCall(1, T(8), { thread: 'kid' });
  for (const e of kid) e.attrs['parent.conversation.id'] = 'th';
  const all = [...codexCall(0, T(1)), ...kid];
  for (const e of all) e.resource = { 'service.name': 'codex_exec' };
  const s = codex(app, all);
  eq([...app.S.sessions.keys()], ['th']);
  assert.equal(app.agentOf(s.meta.service).cls, 'codex');
  eq(cap(s), [0, 2, 0, 0]);
  assert.equal(app.Graph.buildGraph(s).facts.evs.filter(e => e.attrs.agent_id === 'kid').length > 0, true);
});

test('a relayed call of a subagent\'s subagent is that agent\'s, under the one that started it', () => {
  const spawn = (from, to, ts) => cx('codex.agent_communication', { kind: 'spawn', state: 'send', sender_thread_id: from, receiver_thread_id: to }, { ts, thread: from });
  const s = codex(load({ now: NOW }), [start(T(1)), done(T(4)), spawn('th', 'kid', T(3)), spawn('kid', 'grandkid', T(5)),
    cx('codex.user_message', { agent_name: '/root/check/deep' }, { ts: T(6), thread: 'grandkid' }), ...codexCall(1, T(8), { thread: 'grandkid' })]);
  const r = s.rows.find(r => r.src === 'proxy');
  eq(['agent_id', 'parent_agent_id', 'agent.name'].map(k => r.events[0].attrs[k]), ['grandkid', 'kid', 'deep']);
  eq(cap(s), [0, 1, 1, 0]);
});
