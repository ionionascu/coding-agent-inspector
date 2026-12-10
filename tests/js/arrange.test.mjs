// Auto-arrange (assets/graph.js): icons on a grid, placed so that arrows cross as little as
// possible and run around icons, re-run as new icons appear.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, log, session, reset } from './harness.mjs';

const NOW = 1_800_000_000_000;
const app = load({ now: NOW });
const { Graph } = app;
const T = s => NOW - 60_000 + s * 100;
const CELL = { x: 250, y: 210 };
beforeEach(reset);

const graph = events => Graph.buildGraph(session(app, events));
const P = obj => new Map(Object.entries(obj).map(([k, [x, y]]) => [k, { x, y }]));
const plain = m => Object.fromEntries([...m].map(([k, p]) => [k, [p.x, p.y]]));

// A session with `n` subagents (some spawned by other subagents), each calling a model and
// several tool groups, so the default layout is tangled.
const TOOLS = ['Bash', 'Read', 'Edit', 'Grep', 'WebFetch', 'TodoWrite', 'Skill', 'AskUserQuestion', 'mcp__gh__x', 'mcp__slack__y', 'Custom1', 'Custom2'];
const MODELS = ['claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5'];
function busy(n) {
  const ev = [log('user_prompt', { prompt: 'hi' }, { ts: T(0) })];
  let t = 1, id = 0;
  const agents = [null, ...Array.from({ length: n }, (_, i) => 'a' + String(i + 1).repeat(16).slice(0, 16))];
  agents.forEach((ag, i) => {
    const base = ag ? { agent_id: ag, ...(i > 3 ? { parent_agent_id: agents[i - 3] } : {}) } : {};
    ev.push(log('api_request', { ...base, request_id: 'r' + i, model: MODELS[i % 3], input_tokens: 10 }, { ts: T(t++) }));
    for (let j = 0; j < 4; j++) {
      const tn = TOOLS[(i * 5 + j * 3) % TOOLS.length];
      ev.push(log('tool_result', { ...base, tool_use_id: 'tu' + id++, tool_name: tn, success: 'true',
        tool_parameters: tn === 'Bash' ? '{"full_command":"cat a > b"}' : '{}' },
        { ts: T(t++), effects: tn === 'Bash' ? { read: ['a'], write: ['b'] } : undefined }));
    }
  });
  ev.push(log('assistant_response', {}, { ts: T(t++) }));
  return graph(ev);
}
const defaultLayout = g => { const m = new Map(); Graph.placeNodes(g, m); return m; };

// Main, two models and two tools: one link each from Claude Code.
const star = () => graph([
  log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
  log('api_request', { request_id: 'r2', model: 'claude-haiku-5-5' }, { ts: T(2) }),
  log('tool_result', { tool_use_id: 'a', tool_name: 'Read', success: 'true' }, { ts: T(3) }),
  log('tool_result', { tool_use_id: 'b', tool_name: 'Grep', success: 'true' }, { ts: T(4) }),
]);

// ------------------------------------------------------------------ measuring a drawing

// Tool calls for the label tests: `cmd` makes it a terminal command, `effects` what the server read in it.
const toolCall = (id, name, cmd, effects) => log('tool_result', { tool_use_id: id, tool_name: name, success: 'true',
  ...(cmd ? { tool_parameters: JSON.stringify({ full_command: cmd }) } : {}) }, { ts: T(1), effects });
// A Bash grep (a terminal arc from Terminal to Search files) and a WebFetch. Placed like this,
// Search files sits beside the arrows between Claude Code and the Terminal, and one of their
// labels lands on it, while no arrow runs through it: nothing else is wrong.
const shellAndWeb = () => graph([toolCall('a', 'Bash', 'grep -rn foo src', { search: ['src'] }), toolCall('b', 'WebFetch')]);
const labelOverSearch = () => P({ main: [0, 0], 'tool:terminal': [250, -420], 'tool:search': [250, -210], 'tool:web': [0, -210] });

test('layoutStats counts arrows that cross and arrows through an icon', () => {
  const g = star();
  // Both models on one side and both tools on the other: nothing crosses.
  const clean = P({ main: [0, 0], 'model:claude-opus-5-5': [500, -200], 'model:claude-haiku-5-5': [500, 200], 'tool:read': [-500, -200], 'tool:search': [-500, 200] });
  assert.deepEqual({ ...Graph.layoutStats(g, clean), length: 0, cost: 0 }, { crossings: 0, through: 0, covered: 0, overlaps: 0, length: 0, cost: 0 });
  // The Read icon right on the way to the Opus icon: one arrow through an icon.
  const through = P({ main: [0, 0], 'model:claude-opus-5-5': [600, 0], 'model:claude-haiku-5-5': [0, 500], 'tool:read': [300, 0], 'tool:search': [-500, 200] });
  assert.equal(Graph.layoutStats(g, through).through, 1);
  assert.equal(Graph.layoutStats(g, through).crossings, 0);
  // Arrows meeting at an icon do not cross; arrows between four other icons do.
  const g2 = graph([
    log('api_request', { agent_id: 'a1111111111111111', request_id: 'x', model: 'm1' }, { ts: T(1) }),
    log('api_request', { agent_id: 'a2222222222222222', request_id: 'y', model: 'm2' }, { ts: T(2) }),
  ]);
  const crossed = P({ main: [0, -600], 'agent:a1111111111111111': [-300, 0], 'agent:a2222222222222222': [300, 0], 'model:m1': [300, 400], 'model:m2': [-300, 400] });
  const st = Graph.layoutStats(g2, crossed);
  assert.equal(st.crossings, 1);
  assert.ok(st.cost > Graph.layoutStats(g2, P({ ...plain(crossed), 'model:m1': [-300, 400], 'model:m2': [300, 400] })).cost);
  assert.throws(() => Graph.layoutStats(g2, P({ main: [0, 0] })), /no position/);
});

test('layoutStats counts an arrow label that covers another icon', () => {
  const g = shellAndWeb();
  assert.deepEqual({ ...Graph.layoutStats(g, labelOverSearch()), length: 0, cost: 0 }, { crossings: 0, through: 0, covered: 1, overlaps: 0, length: 0, cost: 0 });
  // Search files a column further out: nothing covered, and the drawing costs less.
  const clear = new Map([...labelOverSearch(), ['tool:search', { x: 500, y: -210 }]]);
  assert.deepEqual({ ...Graph.layoutStats(g, clear), length: 0, cost: 0 }, { crossings: 0, through: 0, covered: 0, overlaps: 0, length: 0, cost: 0 });
  assert.ok(Graph.layoutStats(g, clear).cost < Graph.layoutStats(g, labelOverSearch()).cost);
});

test('auto-arrange moves icons so no arrow label covers an icon', () => {
  const g = shellAndWeb();
  // Not a fresh arrangement: it starts from these places, and every icon pays to move.
  const out = Graph.arrange(g, labelOverSearch());
  assert.deepEqual({ ...Graph.layoutStats(g, out), length: 0, cost: 0 }, { crossings: 0, through: 0, covered: 0, overlaps: 0, length: 0, cost: 0 });
});

// Two terminal arcs with long labels bend up from the Terminal, to Read files on the left and
// Search files on the right, and their labels land on each other above it. Neither covers an
// icon and nothing else is wrong.
test('layoutStats counts arrow labels that cover each other, and auto-arrange separates them', () => {
  const g = graph([toolCall('c', 'Bash', 'cat release-notes.txt changelog-2026.md', { read: ['release-notes.txt', 'changelog-2026.md'] }),
    toolCall('d', 'Bash', 'grep -rn foo src/components tests/integration', { search: ['src/components', 'tests/integration'] })]);
  const meet = P({ main: [0, 0], 'tool:terminal': [0, -210], 'tool:read': [-250, -420], 'tool:search': [250, -420] });
  assert.deepEqual({ ...Graph.layoutStats(g, meet), length: 0, cost: 0 }, { crossings: 0, through: 0, covered: 0, overlaps: 1, length: 0, cost: 0 });
  // Search files a row lower: the labels part.
  assert.equal(Graph.layoutStats(g, new Map([...meet, ['tool:search', { x: 250, y: -210 }]])).overlaps, 0);
  const out = Graph.arrange(g, meet);
  assert.deepEqual({ ...Graph.layoutStats(g, out), length: 0, cost: 0 }, { crossings: 0, through: 0, covered: 0, overlaps: 0, length: 0, cost: 0 });
});

test('a terminal arrow between two tool icons counts as the arc it is drawn as', () => {
  const g = graph([
    log('tool_result', { tool_use_id: 'a', tool_name: 'Bash', success: 'true', tool_parameters: '{"full_command":"cat a.txt"}' }, { ts: T(1), effects: { read: ['a.txt'] } }),
    log('tool_result', { tool_use_id: 'b', tool_name: 'WebFetch', success: 'true' }, { ts: T(2) }),
  ]);
  const at = webY => P({ main: [0, 0], 'tool:terminal': [-500, -400], 'tool:read': [500, -400], 'tool:web': [0, webY] });
  // Web sits on the straight line from Terminal to Read, but the arc bends over it, away from Claude Code.
  assert.equal(Graph.layoutStats(g, at(-400)).through, 0);
  // Higher up, the arc runs through it.
  assert.equal(Graph.layoutStats(g, at(-470)).through, 1);
});

// ------------------------------------------------------------------ arranging

test('arrange untangles a drawing: no crossings and no arrow through an icon', () => {
  const g = star();
  const tangled = P({ main: [0, 0], 'model:claude-opus-5-5': [600, 0], 'model:claude-haiku-5-5': [0, 600], 'tool:read': [300, 0], 'tool:search': [0, 300] });
  assert.ok(Graph.layoutStats(g, tangled).through > 0);
  const out = Graph.arrange(g, tangled);
  const st = Graph.layoutStats(g, out);
  assert.equal(st.crossings, 0);
  assert.equal(st.through, 0);
});

test('arrange puts every icon in its own grid cell and leaves the input alone', () => {
  const g = busy(6);
  const start = defaultLayout(g);
  start.set('main', { x: 37, y: -12 });
  const before = plain(start);
  const out = Graph.arrange(g, start, true);
  assert.deepEqual(plain(start), before, 'the input map is not changed');
  assert.deepEqual([...out.keys()].sort(), [...g.nodes.keys()].sort());
  const m = out.get('main'), cells = new Set();
  for (const p of out.values()) {
    const c = (p.x - m.x) / CELL.x, r = (p.y - m.y) / CELL.y;
    assert.ok(Number.isInteger(Math.round(c * 1e6) / 1e6) && Number.isInteger(Math.round(r * 1e6) / 1e6), `${p.x},${p.y} is on the grid`);
    cells.add(Math.round(c) + ',' + Math.round(r));
  }
  assert.equal(cells.size, out.size, 'no two icons share a cell');
});

test('icons that do not move keep their exact place', () => {
  const g = busy(3), a = Graph.arrange(g, new Map(), true);
  // Claude Code's icon dragged far away (along the grid): re-arranging brings it back, on the
  // same grid, and nearly everything else stays exactly where it was.
  const m = a.get('main'), dragged = new Map(a);
  dragged.set('main', { x: m.x + 9 * CELL.x, y: m.y + 7 * CELL.y });
  const b = Graph.arrange(g, dragged);
  const stayed = [...a].filter(([k, p]) => k !== 'main' && b.get(k).x === p.x && b.get(k).y === p.y).length;
  assert.ok(stayed >= (a.size - 1) * 0.7, `${stayed} of ${a.size - 1} stayed`);
  for (const p of b.values()) {
    const c = (p.x - m.x) / CELL.x, r = (p.y - m.y) / CELL.y;
    assert.ok(Math.abs(c - Math.round(c)) < 1e-9 && Math.abs(r - Math.round(r)) < 1e-9, `${p.x},${p.y} is on the grid`);
  }
  assert.ok(Math.abs(b.get('main').x - m.x) < 4 * CELL.x);
});

test('arrows that are not drawn do not count', () => {
  const nodes = new Map([['main', { key: 'main', kind: 'main', label: 'Claude Code', first: 0 }],
    ['x', { key: 'x', kind: 'tool', label: 'X', first: 1 }], ['y', { key: 'y', kind: 'tool', label: 'Y', first: 2 }],
    ['z', { key: 'z', kind: 'tool', label: 'Z', first: 3 }]]);
  const e = (from, to, solid, pend = 0) => [from + '>' + to, { key: from + '>' + to, from, to, cls: 'tout', solid, pend }];
  const pos = P({ main: [0, 0], x: [600, 0], y: [300, 0], z: [300, 300] });
  const drawn = { nodes, edges: new Map([e('main', 'x', true)]) };
  const pending = { nodes, edges: new Map([e('main', 'x', false, 1)]) };
  const neither = { nodes, edges: new Map([e('main', 'x', false)]) };
  assert.equal(Graph.layoutStats(drawn, pos).through, 1);
  assert.equal(Graph.layoutStats(pending, pos).through, 1);
  assert.equal(Graph.layoutStats(neither, pos).through, 0);
  assert.notEqual(Graph.arrangeSig(neither), Graph.arrangeSig(drawn));
});

test('a full arrangement stays compact: about two and a half cells per icon, wider than high', () => {
  for (const n of [2, 7, 12]) {
    const g = busy(n), out = Graph.arrange(g, defaultLayout(g), true), N = g.nodes.size;
    const xs = [...out.values()].map(p => p.x), ys = [...out.values()].map(p => p.y);
    const w = Math.round((Math.max(...xs) - Math.min(...xs)) / CELL.x) + 1, h = Math.round((Math.max(...ys) - Math.min(...ys)) / CELL.y) + 1;
    const cols = Math.max(3, Math.ceil(Math.sqrt(N * 2.5 * 1.6))), rows = Math.max(3, Math.ceil(N * 2.5 / cols));
    assert.ok(w <= cols && h <= rows, `${N} icons in ${w} x ${h} cells (at most ${cols} x ${rows})`);
  }
});

test('arrange places icons that have no position yet; Claude Code keeps its place', () => {
  const g = star();
  const out = Graph.arrange(g, P({ main: [37, -12] }));
  assert.equal(out.size, g.nodes.size);
  assert.deepEqual({ ...out.get('main') }, { x: 37, y: -12 });
  assert.equal(Graph.layoutStats(g, out).crossings, 0);
  // And with no positions at all.
  assert.equal(Graph.arrange(g).size, g.nodes.size);
});

test('arrange is deterministic, and arranging again changes nothing', () => {
  const g = busy(5);
  const a = Graph.arrange(g, defaultLayout(g), true);
  assert.deepEqual(plain(Graph.arrange(g, defaultLayout(g), true)), plain(a));
  assert.deepEqual(plain(Graph.arrange(g, a)), plain(a));
  assert.deepEqual(plain(Graph.arrange(g, a, true)), plain(a));
});

test('arrange removes most of the tangle of a busy session', () => {
  for (const n of [3, 8, 14]) {
    const g = busy(n), def = defaultLayout(g);
    const s0 = Graph.layoutStats(g, def), s1 = Graph.layoutStats(g, Graph.arrange(g, def, true));
    assert.ok(s0.crossings > 50, `the default layout of ${n} subagents is tangled (${s0.crossings})`);
    assert.ok(s1.crossings * 10 < s0.crossings, `${n} subagents: ${s0.crossings} -> ${s1.crossings} crossings`);
    assert.ok(s1.through * 2 < s0.through, `${n} subagents: ${s0.through} -> ${s1.through} arrows through icons`);
    assert.ok(s1.cost < s0.cost);
  }
});

test('a full arrangement also starts over from the default layout, so a bad layout does not hold it back', () => {
  const g = busy(4);
  // Icons scattered far apart: a local search moves each only a few cells at a time.
  const far = new Map([...g.nodes.keys()].map((k, i) => [k, { x: i * CELL.x * 20, y: i * CELL.y * 20 }]));
  const warm = Graph.layoutStats(g, Graph.arrange(g, far)).cost;
  const full = Graph.layoutStats(g, Graph.arrange(g, far, true)).cost;
  assert.ok(full < warm * 0.75, `${full} < ${warm}`);
  assert.ok(full <= Graph.layoutStats(g, Graph.arrange(g, new Map(), true)).cost);
});

test('as new icons appear, re-arranging moves only a few of the others and stays untangled', () => {
  let a = Graph.arrange(busy(3), new Map(), true), moved = 0, seen = 0;
  for (let n = 4; n <= 10; n++) {
    const g = busy(n), b = Graph.arrange(g, a);
    assert.equal(b.size, g.nodes.size);
    moved += [...a].filter(([k, p]) => b.get(k).x !== p.x || b.get(k).y !== p.y).length;
    seen += a.size;
    a = b;
  }
  assert.ok(moved < seen / 5, `${moved} of ${seen} icons moved`);
  const g = busy(10), grown = Graph.layoutStats(g, a), def = Graph.layoutStats(g, defaultLayout(g));
  assert.ok(grown.crossings * 10 < def.crossings, `${def.crossings} -> ${grown.crossings} crossings`);
});

test('arrangeSig changes with the icons and their links, not with the numbers on them', () => {
  const one = Graph.arrangeSig(star());
  const more = Graph.arrangeSig(graph([
    log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
    log('api_request', { request_id: 'r1b', model: 'claude-opus-5-5' }, { ts: T(1) }),
    log('api_request', { request_id: 'r2', model: 'claude-haiku-5-5' }, { ts: T(2) }),
    log('tool_result', { tool_use_id: 'a', tool_name: 'Read', success: 'true' }, { ts: T(3) }),
    log('tool_result', { tool_use_id: 'b', tool_name: 'Grep', success: 'true' }, { ts: T(4) }),
  ]));
  assert.equal(more, one);
  const extra = Graph.arrangeSig(graph([
    log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
    log('api_request', { request_id: 'r2', model: 'claude-haiku-5-5' }, { ts: T(2) }),
    log('tool_result', { tool_use_id: 'a', tool_name: 'Read', success: 'true' }, { ts: T(3) }),
    log('tool_result', { tool_use_id: 'b', tool_name: 'Grep', success: 'true' }, { ts: T(4) }),
    log('tool_result', { tool_use_id: 'c', tool_name: 'Edit', success: 'true' }, { ts: T(5) }),
  ]));
  assert.notEqual(extra, one);
});

test('placeNodes is the default layout: models right, tools above, the user left', () => {
  const g = graph([
    log('user_prompt', { prompt: 'hi' }, { ts: T(0) }),
    log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
    log('tool_result', { tool_use_id: 'a', tool_name: 'Read', success: 'true' }, { ts: T(2) }),
  ]);
  const m = new Map();
  assert.equal(Graph.placeNodes(g, m), true);
  assert.equal(Graph.placeNodes(g, m), false, 'nothing left to place');
  assert.deepEqual({ ...m.get('main') }, { x: 0, y: 0 });
  assert.ok(m.get('model:claude-opus-5-5').x > 0);
  assert.ok(m.get('tool:read').y < 0);
  assert.ok(m.get('user').x < 0);
});

// ------------------------------------------------------------------ where "You" goes

// "You" sits in Claude Code's row, to its left, so the prompt arrow runs straight across.
// Auto-arrange puts it in the grid cell just left of Claude Code's.
function assertYouLeft(pos, what, cell = false) {
  const u = pos.get('user'), m = pos.get('main');
  assert.ok(u && m, `${what}: You and Claude Code are placed`);
  assert.equal(u.y, m.y, `${what}: You is in Claude Code's row`);
  if (cell) assert.equal(u.x, m.x - CELL.x, `${what}: You is in the cell left of Claude Code`);
  else assert.ok(u.x < m.x, `${what}: You is left of Claude Code`);
  const taken = new Set([...pos.values()].map(p => p.x + ',' + p.y));
  assert.equal(taken.size, pos.size, `${what}: no two icons share a place`);
}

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
  for (const [what, g] of [['many tools', manyTools()], ['3 subagents', busy(3)], ['8 subagents', busy(8)], ['14 subagents', busy(14)]]) {
    assertYouLeft(Graph.arrange(g, new Map(), true), what + ' (from nothing: reset layout)', true);
    assertYouLeft(Graph.arrange(g, defaultLayout(g), true), what + ' (from the default layout)', true);
  }
});

test('arranging again moves You back beside Claude Code after either was dragged elsewhere', () => {
  const g = busy(4), a = Graph.arrange(g, new Map(), true);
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

// ------------------------------------------------------------------ how much work one arrangement does

// An arrangement given a budget of `left`: its positions, what it spent and what was left.
const spend = (g, pos, fresh, left) => { const w = { left }; const out = Graph.arrange(g, pos, fresh, w); return { out, spent: left - w.left, left: w.left }; };
// One cost evaluation in these sessions compares less than this: no budget is overrun by more.
const ONE_EVAL = 50e3;

test('every search of an arrangement draws on one budget, so settling cannot multiply it', () => {
  // Reported: each search of a full arrangement (its starts, the try for You, every round of
  // settling) had a budget of its own, so opening a session, Reset layout or re-enabling
  // auto-arrange could pause the page many times as long as one search.
  const big = busy(40), W = Graph.ARR.work;
  for (const [what, pos] of [['from nothing (reset layout)', new Map()], ['from the default layout', defaultLayout(big)]]) {
    const { out, spent } = spend(big, pos, true, W);
    assert.ok(spent >= W && spent < W + ONE_EVAL, `${what}: spent ${spent} of ${W}`);
    assert.equal(out.size, big.nodes.size, what);
    assertYouLeft(out, what, true);
  }
  // Without a budget given, an arrangement has ARR.work.
  assert.deepEqual(plain(Graph.arrange(big, new Map(), true)), plain(spend(big, new Map(), true, W).out));
  // Arranging for a new icon draws on its budget too.
  const { spent } = spend(big, defaultLayout(big), false, 1e6);
  assert.ok(spent >= 1e6 && spent < 1e6 + ONE_EVAL, `a new icon: spent ${spent}`);
});

test('a session of some 30 icons settles within the budget', () => {
  const g = busy(14), first = spend(g, new Map(), true, Graph.ARR.work);
  assert.ok(g.nodes.size >= 30, `${g.nodes.size} icons`);
  assert.ok(first.spent < Graph.ARR.work, `spent ${first.spent} of ${Graph.ARR.work}`);
  const again = spend(g, first.out, true, Graph.ARR.work);
  assert.ok(again.spent < Graph.ARR.work);
  assert.deepEqual(plain(again.out), plain(first.out), 'arranging again changes nothing');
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
