// Auto-arrange (assets/graph.js): where the user's icon (You) goes.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { log, reset } from './harness.mjs';
import { Graph, T, CELL, graph, P, TOOLS, busy, defaultLayout, arranged, star, assertYouLeft } from './arrange-util.mjs';

beforeEach(reset);

// ------------------------------------------------------------------ where "You" goes

// Claude Code calls many tools, and the prompts come after the first tools are placed.
const manyTools = () => graph([
  ...TOOLS.map((tn, i) => log('tool_result', { tool_use_id: 'm' + i, tool_name: tn, success: 'true' }, { ts: T(1 + i) })),
  log('user_prompt', { prompt: 'hi' }, { ts: T(20) }),
  log('assistant_response', {}, { ts: T(21) }),
]);

test('the default layout puts You left of Claude Code, in its row', () => {
  for (const [what, g] of [['many tools', manyTools()], ['3 subagents', busy(3)], ['8 subagents', busy(8)]]) assertYouLeft(defaultLayout(g), what);
  // Claude Code dragged away before You appeared: You still goes in its row, on its left.
  const g = manyTools(), pos = P({ main: [500, 300] });
  Graph.placeNodes(g, pos);
  assertYouLeft(pos, 'Claude Code moved');
  // The place left of Claude Code taken: You goes further left, in the same row.
  const taken = P({ main: [0, 0], 'tool:read': [-400, 0] });
  Graph.placeNodes(g, taken);
  assert.deepEqual(taken.get('tool:read'), { x: -400, y: 0 }, 'a placed icon keeps its place');
  assertYouLeft(taken, 'place taken');
  assert.ok(taken.get('user').x < -400 - 100);
});

test('a full arrangement puts You in the cell left of Claude Code', () => {
  const g = manyTools();
  assertYouLeft(Graph.arrange(g, new Map(), true), 'many tools (from nothing: reset layout)', true);
  assertYouLeft(Graph.arrange(g, defaultLayout(g), true), 'many tools (from the default layout)', true);
  for (const n of [3, 8, 14]) {
    assertYouLeft(arranged(n, 'nothing').out, `${n} subagents (from nothing: reset layout)`, true);
    assertYouLeft(arranged(n, 'default').out, `${n} subagents (from the default layout)`, true);
  }
});

test('arranging again moves You back beside Claude Code after either was dragged elsewhere', () => {
  const g = busy(4), a = arranged(4, 'nothing').out;
  const m = a.get('main');
  for (const [dx, dy] of [[3, 0], [0, -2], [1, 3], [-6, 2], [-1, 0]]) {
    const dragged = new Map(a);
    dragged.set('user', { x: m.x + dx * CELL.x, y: m.y + dy * CELL.y });
    // Re-enabling auto-arrange is a full arrangement; a new icon is a partial one.
    assertYouLeft(Graph.arrange(g, dragged, true), `You dragged to ${dx},${dy}, full`, true);
    assertYouLeft(Graph.arrange(g, dragged), `You dragged to ${dx},${dy}, partial`, true);
  }
  // An icon dragged into You's cell, and Claude Code dragged off the grid: You still ends beside it.
  const onYou = new Map(a);
  onYou.set('model:claude-haiku-5-5', { ...a.get('user') });
  assertYouLeft(Graph.arrange(g, onYou), 'an icon dragged onto You', true);
  const off = new Map(a);
  off.set('main', { x: m.x + 37, y: m.y - 12 });
  assertYouLeft(Graph.arrange(g, off), 'Claude Code off the grid', true);
});

test('as new icons appear, You stays beside Claude Code', () => {
  let a = Graph.arrange(busy(2), new Map(), true);
  for (let n = 3; n <= 8; n++) {
    a = Graph.arrange(busy(n), a);
    assertYouLeft(a, `${n} subagents`, true);
  }
});

test('a session without prompts is arranged as before', () => {
  const g = star();
  assert.ok(!g.nodes.has('user'));
  const out = Graph.arrange(g, new Map(), true);
  assert.equal(out.size, g.nodes.size);
  assert.equal(Graph.layoutStats(g, out).crossings, 0);
});
