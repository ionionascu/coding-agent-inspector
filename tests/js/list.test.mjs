// The session list's paging (assets/index.html): at most S.limit sessions are shown, newest
// first, and "Show more" / "Show all" raise the limit. The filter applies before the limit.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, span, session, reset, fakeDom } from './harness.mjs';

const plain = v => JSON.parse(JSON.stringify(v));
let app;
beforeEach(() => { reset(); app = load(); });

// n sessions s1 … sn, one prompt each; a higher number is more recent. Returned newest first, as the page sorts them.
function sessions(n, prompt = i => 'prompt ' + i) {
  const list = [];
  for (let i = 1; i <= n; i++) list.push(session(app, [log('user_prompt', { prompt: prompt(i) }, { ts: i * 1000, session: 's' + i })]));
  return list.sort((a, b) => b.last - a.last);
}
const shownIds = pg => pg.items.filter(it => it.shown).map(it => it.s.id);

test('the list starts with the 20 most recent sessions', () => {
  assert.equal(app.PAGE_SIZE, 20);
  assert.equal(app.S.limit, 20);
  const pg = app.listPage(sessions(25));
  assert.deepEqual(plain(shownIds(pg)), Array.from({ length: 20 }, (_, i) => 's' + (25 - i)));
  assert.equal(pg.matching, 25);
  assert.equal(pg.shown, 20);
  // Every session keeps its place in the list, shown or not, so its element stays in order.
  assert.equal(pg.items.length, 25);
});

test('fewer sessions than the limit are all shown, with nothing more to show', () => {
  const pg = app.listPage(sessions(3));
  assert.deepEqual(plain(shownIds(pg)), ['s3', 's2', 's1']);
  assert.equal(pg.matching, 3);
  assert.equal(pg.shown, 3);
  assert.deepEqual(plain(app.listPage([])), { items: [], matching: 0, shown: 0 });
});

test('Show more adds 20 sessions; Show all shows every one', () => {
  const list = sessions(45);
  app.showMore(false);
  assert.equal(app.S.limit, 40);
  let pg = app.listPage(list);
  assert.equal(pg.shown, 40);
  assert.deepEqual(plain(shownIds(pg).slice(-1)), ['s6']);
  app.showMore(false);
  pg = app.listPage(list);
  assert.equal(pg.shown, 45);
  assert.ok(pg.items.every(it => it.shown));
  app.S.limit = 20;
  app.showMore(true);
  pg = app.listPage(list);
  assert.equal(pg.shown, 45);
  assert.equal(pg.matching, 45);
});

test('a new session goes on top and pushes the oldest shown one off the page', () => {
  const list = sessions(20);
  assert.ok(app.listPage(list).items.every(it => it.shown));
  const newer = session(app, [log('user_prompt', { prompt: 'newest' }, { ts: 99000, session: 's99' })]);
  const pg = app.listPage([newer, ...list]);
  assert.equal(shownIds(pg)[0], 's99');
  assert.equal(pg.shown, 20);
  assert.equal(pg.items.find(it => it.s.id === 's1').shown, false);
});

test('the filter applies before the limit: the 20 newest matching sessions are shown', () => {
  // Even-numbered sessions mention "needle".
  const list = sessions(60, i => i % 2 ? 'hay ' + i : 'needle ' + i);
  app.S.q = 'needle';
  const pg = app.listPage(list);
  assert.equal(pg.matching, 30);
  assert.equal(pg.shown, 20);
  assert.deepEqual(plain(shownIds(pg)), Array.from({ length: 20 }, (_, i) => 's' + (60 - 2 * i)));
  // A session the filter does not match is never shown, whatever the limit.
  app.showMore(true);
  const all = app.listPage(list);
  assert.equal(all.shown, 30);
  assert.ok(all.items.filter(it => it.shown).every(it => Number(it.s.id.slice(1)) % 2 === 0));
});

test('rows to draw: the filter\'s rows, or all of them when only the session id matches', () => {
  const s = session(app, [
    log('user_prompt', { prompt: 'hello' }, { ts: 1, session: 'abc-123' }),
    span('claude_code.interaction', {}, { ts: 2, session: 'abc-123' }),
  ]);
  let [it] = app.listPage([s]).items;
  assert.deepEqual(plain(it.rows.map(r => r.type)), ['prompt']);
  app.S.q = 'abc-1';
  [it] = app.listPage([s]).items;
  assert.equal(it.shown, true);
  assert.deepEqual(plain(it.rows.map(r => r.type)), ['prompt']);
  app.S.showSpans = true;
  [it] = app.listPage([s]).items;
  assert.deepEqual(plain(it.rows.map(r => r.type)), ['prompt', 'span']);
  app.S.q = 'nothing like it';
  [it] = app.listPage([s]).items;
  assert.equal(it.shown, false);
});

test('below the list, Show more says how many are left, and Show all only when more than a page is', () => {
  const dom = fakeDom(), dapp = load({ dom });
  const id = k => dom.document.getElementById(k);
  const more = (matching, shown) => {
    dapp.renderMore({ matching, shown });
    return id('more').hidden ? null : [id('moreText').textContent, id('moreNext').textContent, id('moreAll').hidden ? null : id('moreAll').textContent];
  };
  assert.equal(more(20, 20), null, 'nothing more to show');
  assert.equal(more(0, 0), null);
  assert.deepEqual(more(25, 20), ['Showing 20 of 25 sessions', 'Show 5 more', null]);
  assert.deepEqual(more(40, 20), ['Showing 20 of 40 sessions', 'Show 20 more', null]);
  assert.deepEqual(more(41, 20), ['Showing 20 of 41 sessions', 'Show 20 more', 'Show all 41']);
  assert.deepEqual(more(100, 60), ['Showing 60 of 100 sessions', 'Show 20 more', 'Show all 100']);
});
