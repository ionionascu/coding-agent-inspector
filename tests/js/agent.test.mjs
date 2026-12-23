// The badge at the left of each session in the list (assets/index.html): it tells which coding
// agent the session comes from, by the service.name resource attribute of its telemetry.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const plain = v => JSON.parse(JSON.stringify(v));
beforeEach(() => reset());

// An event as the exporter of `service` (and `version`) sends it; none when service is undefined.
const from = (e, service, version) => {
  if (service !== undefined) e.resource['service.name'] = service;
  if (version) e.resource['service.version'] = version;
  return e;
};

test('known agents get their own badge, whatever spelling their exporter uses', () => {
  const app = load();
  for (const sv of ['claude-code', 'Claude Code', 'claude_code']) assert.deepEqual(plain(app.agentOf(sv)), { name: 'Claude Code', cls: 'claude', glyph: '✻' }, sv);
  for (const sv of ['codex_cli_rs', 'codex', 'codex-exec', 'Codex']) assert.equal(app.agentOf(sv).cls, 'codex', sv);
  assert.equal(app.agentOf('gemini-cli').name, 'Gemini CLI');
  // Only a service that starts with claude-code is Claude Code: another tool that mentions it is not.
  assert.equal(app.agentOf('my-claude-code-wrapper').cls, 'other');
});

test('any other service shows the first letter of its name; none shows a question mark', () => {
  const app = load();
  assert.deepEqual(plain(app.agentOf('opencode')), { name: 'opencode', cls: 'other', glyph: 'O' });
  // The first character, not the first UTF-16 unit, so a name starting with an emoji keeps it whole.
  assert.equal(app.agentOf('🦀crab').glyph, '🦀');
  for (const sv of [undefined, null, '', '   ']) assert.deepEqual(plain(app.agentOf(sv)), { name: 'Unknown agent', cls: 'unknown', glyph: '?' }, String(sv));
});

// The session head drawn into a fake DOM, and its badge.
function badge(events) {
  const dom = fakeDom(), app = load({ dom });
  const s = session(app, events);
  const head = dom.document.createElement('div');
  app.renderSessionHead(s, head);
  return { head, badge: head.findAll('agent')[0] };
}

test('the badge sits at the left of the session line, after the caret and before the title', () => {
  const { head, badge: b } = badge([from(log('user_prompt', { prompt: 'hello' }), 'claude-code', '2.1.0')]);
  assert.deepEqual(head.children.map(c => c.className), ['caret', 'who', 's-title', 's-totals']);
  assert.deepEqual(head.children[1].children.map(c => c.className), ['agent a-claude', 'src src-telemetry'], 'its source is under it');
  assert.equal(b.textContent, '✻');
  assert.equal(b.dataset.agent, 'claude');
  assert.equal(b.getAttribute('title'), 'Claude Code v2.1.0 (service.name: claude-code)');
  assert.equal(b.getAttribute('aria-label'), b.getAttribute('title'));
  assert.equal(b.getAttribute('role'), 'img');
});

test('the badge follows the service of the first event that names one, a span too', () => {
  // The first event carries no resource: the agent comes from the next one that does.
  const { badge: b } = badge([log('user_prompt', { prompt: 'hi' }, { ts: 1 }), from(span('claude_code.interaction', {}, { ts: 2 }), 'codex_cli_rs')]);
  assert.equal(b.className, 'agent a-codex');
  assert.equal(b.textContent, '>_');
  assert.equal(b.getAttribute('title'), 'Codex (service.name: codex_cli_rs)');
});

test('a session without a service.name says so instead of guessing an agent', () => {
  const { badge: b } = badge([log('user_prompt', { prompt: 'hi' })]);
  assert.equal(b.className, 'agent a-unknown');
  assert.equal(b.textContent, '?');
  assert.equal(b.getAttribute('title'), 'Unknown agent (no service.name in its telemetry)');
});

test('an unrecognised service is named in full in the tooltip', () => {
  const { badge: b } = badge([from(log('user_prompt', { prompt: 'hi' }), 'opencode', '0.9')]);
  assert.equal(b.className, 'agent a-other');
  assert.equal(b.textContent, 'O');
  assert.equal(b.getAttribute('title'), 'opencode v0.9 (service.name: opencode)');
});

// The rest of the session line, beside the badge: its title, active mark and totals.
test('the session line names the session, marks it active while recent, and lists only the counts it has', () => {
  const now = 10_000_000;
  const dom = fakeDom(), app = load({ dom, now });
  const head = () => dom.document.createElement('div');
  const draw = s => { const h = head(); app.renderSessionHead(s, h); return h; };
  const base = { id: 'abcdef1234567890', title: null, first: now - 60000, last: now - 300000, exited: null, prompts: 0, apis: 0,
    tin: 0, tout: 0, tcr: 0, tcw: 0, cost: 0, refused: 0, discarded: 0, fellBack: 0, models: [], meta: {} };
  const title = h => h.findAll('t')[0].children[0].textContent;
  const totals = h => h.findAll('s-totals')[0].children.map(c => c.className);

  let h = draw(base);
  assert.equal(title(h), 'Session abcdef12');
  assert.equal(h.findAll('live').length, 0, 'not active five minutes on');
  assert.deepEqual(totals(h), ['', '', '', '', 'btn']);
  assert.equal(h.findAll('agent')[0].dataset.agent, 'unknown');

  h = draw({ ...base, id: 'unknown' });
  assert.equal(title(h), '(no session id)');

  h = draw({ ...base, title: 'fix the bug', last: now - 1000, refused: 1, discarded: 2, fellBack: 3, models: ['claude-opus-5-5'],
    meta: { service: 'claude-code', version: '2.1.0', entry: 'cli', terminal: 'iTerm' } });
  assert.equal(title(h), 'fix the bug');
  assert.equal(h.findAll('live').length, 1, 'active within two minutes');
  assert.deepEqual(totals(h), ['', '', '', '', 'refused', 'discarded', 'fellback', 'btn']);
  assert.match(h.findAll('m')[0].textContent, /claude-code {2}· {2}v2\.1\.0 {2}· {2}cli {2}· {2}iTerm {2}· {2}claude-opus-5-5$/);

  // An exited session is not active, however recent.
  h = draw({ ...base, last: now - 1000, exited: now - 1000 });
  assert.equal(h.findAll('live').length, 0);
});
