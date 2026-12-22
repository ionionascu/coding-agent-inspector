// Auto-arrange (assets/graph.js): how much work one arrangement does, so that it cannot freeze the page.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { log, reset } from './harness.mjs';
import { Graph, T, CELL, graph, plain, busy, defaultLayout, spend, arranged, assertYouLeft } from './arrange-util.mjs';

beforeEach(reset);

// ------------------------------------------------------------------ how much work one arrangement does

// One cost evaluation in these sessions compares less than this: no budget is overrun by more.
const ONE_EVAL = 50e3;

test('every search of an arrangement draws on one budget, so settling cannot multiply it', () => {
  // Reported: each search of a full arrangement (its starts, the try for You, every round of
  // settling) had a budget of its own, so opening a session, Reset layout or re-enabling
  // auto-arrange could pause the page many times as long as one search.
  // A budget this session runs out of, an eighth of ARR.work: any such budget shows it, and a
  // full ARR.work takes seconds.
  const big = busy(40), W = Graph.ARR.work / 8;
  for (const [what, pos] of [['from nothing (reset layout)', new Map()], ['from the default layout', defaultLayout(big)]]) {
    const { out, spent } = spend(big, pos, true, W);
    assert.ok(spent >= W && spent < W + ONE_EVAL, `${what}: spent ${spent} of ${W}`);
    assert.equal(out.size, big.nodes.size, what);
    assertYouLeft(out, what, true);
  }
  // Without a budget given, an arrangement has ARR.work (lowered to W for the check).
  const work = Graph.ARR.work;
  try {
    Graph.ARR.work = W;
    const def = Graph.arrange(big, new Map(), true);
    assert.deepEqual(plain(def), plain(spend(big, new Map(), true, W).out));
    assert.notDeepEqual(plain(def), plain(spend(big, new Map(), true, W / 2).out), 'the budget changes the drawing');
  } finally { Graph.ARR.work = work; }
  // Arranging for a new icon draws on its budget too.
  const { spent } = spend(big, defaultLayout(big), false, 1e6);
  assert.ok(spent >= 1e6 && spent < 1e6 + ONE_EVAL, `a new icon: spent ${spent}`);
});

test('a session of some 30 icons settles within the budget', () => {
  const g = busy(14), first = arranged(14, 'nothing');
  assert.ok(g.nodes.size >= 30, `${g.nodes.size} icons`);
  assert.ok(first.spent < Graph.ARR.work, `spent ${first.spent} of ${Graph.ARR.work}`);
  const again = spend(g, first.out, true, Graph.ARR.work);
  assert.ok(again.spent < Graph.ARR.work);
  assert.deepEqual(plain(again.out), plain(first.out), 'arranging again changes nothing');
});

test('a full arrangement brings back icons dragged far away without freezing the page', () => {
  // Reported: turning auto-arrange back on starts from where the icons were dragged, and
  // snapping an icon far outside the drawing into it searched every cell of ever larger squares
  // around it, outside the work budget: six icons some 200 cells away took about 17 seconds.
  const g = graph([
    log('user_prompt', { prompt: 'hi' }, { ts: T(0) }),
    log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
    log('api_request', { request_id: 'r2', model: 'claude-haiku-5-5' }, { ts: T(2) }),
    log('tool_result', { tool_use_id: 'a', tool_name: 'Read', success: 'true' }, { ts: T(3) }),
    log('tool_result', { tool_use_id: 'b', tool_name: 'Grep', success: 'true' }, { ts: T(4) }),
  ]);
  const far = new Map([...g.nodes.keys()].map((k, i) => [k, { x: (i % 2 ? 1 : -1) * i * CELL.x * 50, y: i * CELL.y * 50 }]));
  const t0 = performance.now(), out = Graph.arrange(g, far, true), ms = performance.now() - t0;
  assert.ok(ms < 2000, `arranged in ${Math.round(ms)} ms`);
  assertYouLeft(out, 'icons dragged far away', true);
  // Brought back together: the drawing is as compact as one arranged from nothing.
  const span = m => { const xs = [...m.values()].map(p => p.x), ys = [...m.values()].map(p => p.y); return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)]; };
  const [w, h] = span(out), [w0, h0] = span(Graph.arrange(g, new Map(), true));
  assert.ok(w <= Math.max(w0, 3 * CELL.x) && h <= Math.max(h0, 3 * CELL.y), `${w} x ${h}, from nothing ${w0} x ${h0}`);
});

test('an arrangement that runs out of work still gives each icon its own cell, You beside Claude Code', () => {
  const g = busy(8);
  for (const left of [0, 1, 2e5, 2e6]) for (const fresh of [true, false]) {
    const what = `budget ${left}, ${fresh ? 'full' : 'new icon'}`;
    const r = spend(g, fresh ? new Map() : defaultLayout(g), fresh, left);
    assert.equal(r.out.size, g.nodes.size, what);
    assertYouLeft(r.out, what, true);
    assert.ok(r.left > -ONE_EVAL, `${what}: overran by ${-r.left}`);
  }
  // With nothing to spend nothing is searched, and a full arrangement does not settle.
  assert.equal(spend(g, new Map(), true, 0).spent, 0);
  assert.equal(spend(g, defaultLayout(g), false, -5).spent, 0);
});
