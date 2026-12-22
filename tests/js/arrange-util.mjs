// Shared by the auto-arrange tests (arrange*.test.mjs): the page loaded with a fixed clock, the
// sessions they arrange, and checks of where You goes. The tests are in three files, so that
// node runs them side by side: arranging a busy session takes seconds.
import assert from 'node:assert/strict';
import { load, log, session } from './harness.mjs';

export const NOW = 1_800_000_000_000;
export const app = load({ now: NOW });
export const { Graph } = app;
export const T = s => NOW - 60_000 + s * 100;
export const CELL = { x: 250, y: 210 };

export const graph = events => Graph.buildGraph(session(app, events));
export const P = obj => new Map(Object.entries(obj).map(([k, [x, y]]) => [k, { x, y }]));
export const plain = m => Object.fromEntries([...m].map(([k, p]) => [k, [p.x, p.y]]));

// A session with `n` subagents (some spawned by other subagents), each calling a model and
// several tool groups, so the default layout is tangled.
export const TOOLS = ['Bash', 'Read', 'Edit', 'Grep', 'WebFetch', 'TodoWrite', 'Skill', 'AskUserQuestion', 'mcp__gh__x', 'mcp__slack__y', 'Custom1', 'Custom2'];
export const MODELS = ['claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5'];
export function busy(n) {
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
export const defaultLayout = g => { const m = new Map(); Graph.placeNodes(g, m); return m; };
// An arrangement given a budget of `left`: its positions, what it spent and what was left.
export const spend = (g, pos, fresh, left) => { const w = { left }; const out = Graph.arrange(g, pos, fresh, w); return { out, spent: left - w.left, left: w.left }; };
// The full arrangement of busy(n), from nothing (Reset layout) or from the default layout, with
// the budget an arrangement has. Several tests check the same drawing, which takes seconds to
// work out, so each is worked out once: arrange is deterministic and leaves its input alone
// (both tested in arrange.test.mjs), and every caller gets its own copy of the positions.
const fulls = new Map();
export function arranged(n, from) {
  const k = n + ':' + from;
  if (!fulls.has(k)) {
    const g = busy(n);
    fulls.set(k, spend(g, from === 'default' ? defaultLayout(g) : new Map(), true, Graph.ARR.work));
  }
  const r = fulls.get(k);
  return { ...r, out: new Map(r.out) };
}

// Main, two models and two tools: one link each from Claude Code.
export const star = () => graph([
  log('api_request', { request_id: 'r1', model: 'claude-opus-5-5' }, { ts: T(1) }),
  log('api_request', { request_id: 'r2', model: 'claude-haiku-5-5' }, { ts: T(2) }),
  log('tool_result', { tool_use_id: 'a', tool_name: 'Read', success: 'true' }, { ts: T(3) }),
  log('tool_result', { tool_use_id: 'b', tool_name: 'Grep', success: 'true' }, { ts: T(4) }),
]);

// "You" sits in Claude Code's row, to its left, so the prompt arrow runs straight across.
// Auto-arrange puts it in the grid cell just left of Claude Code's.
export function assertYouLeft(pos, what, cell = false) {
  const u = pos.get('user'), m = pos.get('main');
  assert.ok(u && m, `${what}: You and Claude Code are placed`);
  assert.equal(u.y, m.y, `${what}: You is in Claude Code's row`);
  if (cell) assert.equal(u.x, m.x - CELL.x, `${what}: You is in the cell left of Claude Code`);
  else assert.ok(u.x < m.x, `${what}: You is left of Claude Code`);
  const taken = new Set([...pos.values()].map(p => p.x + ',' + p.y));
  assert.equal(taken.size, pos.size, `${what}: no two icons share a place`);
}
