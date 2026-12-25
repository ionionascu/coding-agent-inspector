// The page: which sessions are shown (named in the address, so a comparison can be bookmarked), the
// grid, the details panel and the questions. Everything captured is shown as text, never as HTML.
import { createInspector } from './logic.js';
import { MAX_SESSIONS, OUTCOMES, TOOL_OUTCOMES, addEstimates, align, asked, buildColumn, cyberUnknown, letter, needsEstimate, notesOf, resultOf, samePrompt } from './cells.js';
import { DENSITY, plan, sizes } from './sizes.js';

const $ = id => document.getElementById(id);
const S = {
  ids: [], by: 'request', density: 'normal', side: false, subagents: true,
  columns: new Map(),      // asked id -> { column } | { error } | { loading }
  info: null, sessions: null,
  open: null, picked: new Set(),   // cells, as cellId names them; the key "about" is a column's first cell
  panel: false,            // whether the panel shows them: closing it keeps what is selected
  talks: new Map(),        // what was asked about the same cells: [{ question, answer, … }]
};
const ABOUT = 'about';

function h(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'vars') for (const [name, x] of Object.entries(v)) n.style.setProperty('--' + name, x);
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat().filter(k => k != null && k !== false && k !== ''));
  return n;
}
const fmtTok = n => (n == null ? '–' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const fmtCost = c => (c == null ? '' : c === 0 ? '$0' : '$' + c.toFixed(c < 0.01 ? 4 : c < 1 ? 3 : 2));
const fmtDur = ms => (ms == null ? '' : ms < 1000 ? Math.round(ms) + 'ms' : ms < 6e4 ? (ms / 1000).toFixed(1) + 's' : ms < 36e5 ? `${Math.floor(ms / 6e4)}m ${Math.round(ms % 6e4 / 1000)}s` : `${Math.floor(ms / 36e5)}h ${Math.round(ms % 36e5 / 6e4)}m`);
const fmtEstimate = c => '≈' + fmtCost(c);
const ESTIMATE = 'Worked out from the tokens, at the providers\' public list prices. A subscription or a discount costs something else.';
// What a session cost: what was logged, and apart from it what was estimated.
function cost({ cost: logged, estimate: e }) {
  if (e?.error) return [logged == null ? 'not logged' : fmtCost(logged), h('span', { class: 'warn' }, ` (could not estimate the rest: ${e.error})`)];
  if (!e) return [logged == null ? 'not logged' : fmtCost(logged)];
  const left = e.without.map(([why, n]) => `${plural(n, 'request')} (${why})`).join(', ');
  return [e.calls === 0 ? (logged == null ? 'not logged' : fmtCost(logged)) : h('span', { title: ESTIMATE }, (logged ? `${fmtCost(logged)} logged + ` : '') + `${fmtEstimate(e.usd)} estimated`),
    h('span', { class: 'dim' }, e.calls > 0 && ` at list prices of ${e.checked}`, left && `. Not estimated: ${left}`)];
}
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const hue = i => Math.round((i * 137.5 + 200) % 360);
const badge = a => h('span', { class: `agent a-${a.cls}`, title: a.name, role: 'img', 'aria-label': a.name }, a.glyph);

// Where a session was recorded, as the inspector's list labels it.
const sourceLabel = source => { const { text, tip } = createInspectorOnce().SOURCES[source]; return h('span', { class: 'src src-' + source, title: tip, role: 'img', 'aria-label': tip }, text); };
// What a column can't show for how it was recorded, so that it isn't taken for something its agent did.
const RECORDED = {
  telemetry: ['from telemetry'],
  proxy: ['by the proxy only. ', 'Approvals, run times, cost and some tool calls and failures are not known.'],
  both: ['from telemetry and by the proxy'],
};

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const v = await r.json().catch(() => null);
  if (!r.ok) throw new Error(v?.error ?? `the server answered ${r.status}`);
  return v;
}

// ------------------------------------------------------------------ the address
function readAddress() {
  const q = new URLSearchParams(location.search);
  S.ids = [...new Set(q.getAll('s').filter(Boolean))].slice(0, MAX_SESSIONS);
  S.by = q.get('by') === 'prompt' ? 'prompt' : 'request';
  S.density = Object.hasOwn(DENSITY, q.get('rows')) ? q.get('rows') : 'normal';
  S.side = q.get('side') === '1';
  S.subagents = q.get('subagents') !== '0';
}
function writeAddress(push = false) {
  const q = new URLSearchParams();
  for (const id of S.ids) q.append('s', id);
  if (S.by !== 'request') q.set('by', S.by);
  if (S.density !== 'normal') q.set('rows', S.density);
  if (S.side) q.set('side', '1');
  if (!S.subagents) q.set('subagents', '0');
  history[push ? 'pushState' : 'replaceState'](null, '', location.pathname + (q.size ? '?' + q : ''));
}

// ------------------------------------------------------------------ sessions
async function load(id, again = false) {
  const had = S.columns.get(id);
  // Read before (a session removed and added again, say): shown as it was read.
  if (had && !had.error && !again) { settle(id); return; }
  if (!had?.column) S.columns.set(id, { loading: true });
  render();
  let now;
  try { const v = await api('/api/sessions/' + encodeURIComponent(id)); now = { column: buildColumn(createInspector(), v.id, v.events) }; }
  catch (e) { now = { error: e.message }; }
  if (now.column && needsEstimate(now.column)) {
    try { addEstimates(now.column, await api('/api/estimates', { cells: [asked(now.column, 0, [], true)] })); }
    catch (e) { now.column.totals.estimate = { error: e.message }; }
  }
  S.columns.set(id, now);
  settle(id);
}
// Draws a session that was read. The same one named twice (by its id and by the start of it) is one column.
function settle(id) {
  const c = columnOf(id);
  if (c && S.ids.some(x => x !== id && columnOf(x)?.id === c.id)) { S.ids = S.ids.filter(x => x !== id); writeAddress(); dropGone(); }
  render();
}
const loadAll = again => Promise.all(S.ids.map(id => load(id, again)));
function add(id) {
  if (!id || S.ids.includes(id) || S.ids.length >= MAX_SESSIONS) return;
  S.ids.push(id);
  writeAddress(true);
  load(id);
}
function remove(id) {
  S.ids = S.ids.filter(x => x !== id);
  writeAddress(true);
  dropGone();
  render(); renderPanel();
}
// Forgets what is selected or open in sessions no longer shown.
function dropGone() {
  const gone = k => !S.ids.includes(split(k)[0]);
  for (const k of [...S.picked]) if (gone(k)) S.picked.delete(k);
  if (S.open && gone(S.open)) S.open = null;
}
const columnOf = id => S.columns.get(id)?.column ?? null;

// ------------------------------------------------------------------ the grid
function render() {
  const grid = $('grid'), keep = [grid.scrollLeft, grid.scrollTop];
  for (const b of document.querySelectorAll('[data-by]')) b.setAttribute('aria-pressed', b.dataset.by === S.by);
  for (const b of document.querySelectorAll('[data-density]')) b.setAttribute('aria-pressed', b.dataset.density === S.density);
  $('side').checked = S.side; $('subagents').checked = S.subagents;
  const full = S.ids.length >= MAX_SESSIONS;
  $('addId').disabled = full;
  $('addId').placeholder = full ? `${MAX_SESSIONS} sessions at most: remove one to add another` : 'Add a session: id, or search';
  if (!S.ids.length) {
    grid.replaceChildren(h('div', { class: 'msg' }, h('h2', {}, 'Compare 2 to 4 sessions'),
      'Add sessions above by id, by the start of an id, or by searching their first prompt, agent or model. Each becomes a column, with a row per model request.'));
    return;
  }
  const z = size(), columns = S.ids.map(columnOf), same = samePrompt(columns);
  const sheet = h('div', { class: 'sheet' });
  sheet.style.gridTemplateColumns = `var(--gutter) repeat(${S.ids.length}, var(--column))`;
  sheet.append(h('div', { class: 'corner' }));
  S.ids.forEach((id, i) => sheet.append(nameBar(id, i)));
  sheet.append(h('div', { class: 'no' }));
  S.ids.forEach((id, i) => sheet.append(about(id, i, same[i], columns.some(c => c?.cyber.length))));
  align(columns, S).forEach((row, n) => {
    if (row.turn) sheet.append(h('div', { class: 'turn' }, `Prompt ${row.turn}`));
    const calls = row.cells.map((c, i) => (c && c.kind !== 'end' ? cellId(S.ids[i], c.key) : null)).filter(Boolean);
    sheet.append(h('div', { class: 'no' }, String(n + 1), calls.length > 1 && h('button', { title: 'Select every request of this row', 'aria-label': `Select row ${n + 1}`, onclick: () => pick(calls) }, '⇄')));
    row.cells.forEach((c, i) => sheet.append(c ? cell(S.ids[i], columns[i], c, z) : h('div', { class: 'gap' })));
  });
  grid.replaceChildren(sheet);
  if (S.ids.length === 1) grid.append(h('div', { class: 'msg' }, 'Add another session above to compare it with.'));
  grid.scrollTo(...keep);
  mark();
}
// The grid's sizes for the room it has now, set as CSS variables.
function size() {
  const g = $('grid'), z = sizes({ width: g.clientWidth, height: g.clientHeight, count: S.ids.length, density: S.density });
  for (const k of ['gutter', 'gap', 'column', 'font', 'line', 'cell']) g.style.setProperty('--' + k, z[k] + 'px');
  return z;
}
// A session's id may hold any character: encoded, it holds no "|".
const cellId = (id, key) => encodeURIComponent(id) + '|' + key;
const label = key => { const [id, k] = split(key), i = S.ids.indexOf(id); return k === ABOUT ? `${letter(i)}, whole session` : cellOf(key)?.kind === 'end' ? `${letter(i)}, end` : `${letter(i)} #${cellOf(key)?.tag ?? '?'}`; };
const split = key => { const i = key.indexOf('|'); return [decodeURIComponent(key.slice(0, i)), key.slice(i + 1)]; };
const cellOf = key => { const [id, k] = split(key); return columnOf(id)?.cells.find(c => c.key === k) ?? null; };

function nameBar(id, i) {
  const c = columnOf(id);
  return h('div', { class: 'name' }, h('b', {}, letter(i)), c && badge(c.agent), c && sourceLabel(c.source), h('span', { class: 't', title: c?.id ?? id }, c ? c.title || c.prompt || c.id : id),
    h('button', { title: 'Remove this session', 'aria-label': `Remove session ${letter(i)}`, onclick: () => remove(id) }, '✕'));
}
const SEVERAL = 'Read from the logged times. Why calls did not run at the same time is not logged. Without a captured response, the tool calls that name the same request are taken as asked for together.';
// `cyber`: whether some session shown has its cyber access captured.
function about(id, i, same, cyber) {
  const st = S.columns.get(id), c = st?.column;
  if (!c) return h('div', { class: 'cell about', 'data-column': i }, st?.error ? h('span', { class: 'bad' }, st.error) : h('span', { class: 'dim' }, 'Reading the session…'));
  const t = c.totals, dl = h('dl'), row = (k, ...v) => dl.append(h('dt', {}, k), h('dd', {}, ...v.filter(Boolean)));
  row('Agent', badge(c.agent), ` ${c.agent.name}${c.version ? ' ' + c.version : ''}`);
  row('Recorded', RECORDED[c.source][0], h('span', { class: 'dim' }, RECORDED[c.source][1] ?? ''), c.gaps > 0 && h('span', { class: 'warn' }, ` ⚠ ${plural(c.gaps, 'gap')}: some model calls could not be saved.`));
  row(c.models.length === 1 ? 'Model' : 'Models', c.models.join(', ') || '–');
  // Beside a session that has it, one without says so: a difference in safeguards must not go unseen.
  if (cyber) row('Cyber access', ...(c.cyber.length ? c.cyber.map(t => h('div', {}, t)) : ['not logged. ', h('span', { class: 'dim' }, cyberUnknown(c))]));
  row('Work', `${plural(t.calls, 'request')}, ${plural(t.tools, 'tool call')}, ${plural(t.prompts, 'prompt')}`);
  // How often its agent ran one after another what was asked for together. The calls whose times don't tell are
  // said, so that few marks don't read as calls that ran at the same time.
  const v = t.several, all = v.one + v.partly + v.together + v.unknown;
  if (all) row('Several tools', h('span', { title: SEVERAL }, `${v.likely ? 'likely ' : ''}asked for together by ${plural(all, 'request')}: `
    + [[v.one, 'ran them one at a time'], [v.partly, 'partly one at a time'], [v.together, 'at the same time'], [v.unknown, 'not known']].filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(', ')));
  row('Tokens', `${fmtTok(t.input + t.output)} total: ${fmtTok(t.input)} in (${fmtTok(t.cached)} cached), ${fmtTok(t.output)} out`);
  row('Cost', ...cost(t));
  row('Time', `${new Date(c.started).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}, ${fmtDur(c.last - c.started)}`);
  const wrong = [[t.refused, 'refused'], [t.errors, 'API error'], [t.rejected, 'rejected'], [t.failed, 'failed']].filter(([n]) => n);
  if (wrong.length) row('Trouble', h('span', { class: 'bad' }, wrong.map(([n, w]) => (w === 'API error' ? plural(n, w) : w === 'refused' ? `${n} refused` : `${plural(n, 'tool call')} ${w}`)).join(', ')));
  if (c.subagents.length) row('Subagents', h('div', { class: 'subs' }, c.subagents.map(s => h('div', { title: s.task },
    h('span', { class: 'chip sub', vars: { hue: hue(s.index) } }, s.name), ` ${plural(s.calls, 'request')}, ${fmtTok(s.tokens)}`))));
  const key = cellId(id, ABOUT);
  return button('about', key, i, h('div', { class: 'top' }, h('b', {}, `Session ${letter(i)}`), same.length > 0 && h('span', { class: 'chip good' }, `same prompt as ${same.join(', ')}`), h('span', { class: 'grow' }), check(key)),
    c.title && h('h2', {}, c.title), h('div', { class: 'id' }, c.id),
    c.prompt && h('div', { class: 'in you clamp', vars: { n: 4 }, title: 'The first prompt' }, c.prompt), dl);
}

// A cell that opens its details. It is no <button>: it holds a checkbox.
function button(cls, key, i, ...kids) {
  const open = e => { if (e.target.closest('input')) return; if (e.metaKey || e.ctrlKey) pick([key], !S.picked.has(key)); else show(key); };
  return h('div', { class: 'cell ' + cls, 'data-cell': key, 'data-column': i, tabindex: 0, role: 'button', onclick: open,
    onkeydown: e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(e); } } }, ...kids);
}
const check = key => h('input', { type: 'checkbox', 'aria-label': `Select ${label(key)}`, title: 'Select, to compare it with other cells', onchange: e => pick([key], e.target.checked) });

function cell(id, column, c, z) {
  const i = S.ids.indexOf(id), since = '+' + (fmtDur(c.ts - column.started) || '0ms');
  const key = cellId(id, c.key);
  if (c.kind === 'end') {
    const kids = [h('b', {}, c.text), h('div', { class: 'clamp', vars: { n: z.lines } }, [...c.prompts.map(p => 'Not answered: ' + p), ...notesOf(c)].join('\n'))];
    // It opens only for tool calls no request shows: the rest it says itself.
    return c.strays.length ? button('end', key, i, ...kids) : h('div', { class: 'cell end', 'data-column': i }, ...kids);
  }
  const [word, look] = OUTCOMES[c.outcome];
  const chars = z.column / (z.font * 0.52), need = s => (s ? s.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / chars)), 0) : 0);
  // What went in: your prompt, else what else the request added, else whose results it carries.
  const given = c.prompts.join('\n') || c.input, notes = notesOf(c).join('\n');
  const said = c.why || c.text, thought = !said && !c.tools.length ? c.thinking : '';
  const n = plan(z, { notes: need(notes), given: need(given), answer: need(said || thought), tools: c.tools.map(t => !!resultOf(t)) });
  const tools = toolLines(c.tools, n);
  const foot = [since, c.dur != null && fmtDur(c.dur), c.tin != null && `${fmtTok(c.tin)} in`, c.tout != null && `${fmtTok(c.tout)} out`, c.cost != null ? fmtCost(c.cost) : c.estimate != null && `${fmtEstimate(c.estimate)} est.`];
  return button([c.sub && 'sub', c.side && 'side', look === 'bad' && 'o-bad', look === 'warn' && 'o-warn'].filter(Boolean).join(' '), key, i,
    h('div', { class: 'top' }, c.tag && h('span', { class: 'tag' }, '#' + c.tag), c.sub && h('span', { class: 'chip sub', title: c.sub.task || c.sub.name }, c.sub.name),
      c.purpose && h('span', { class: 'dim' }, c.purpose.replace(/_/g, ' ')), h('span', { class: 'model', title: c.model }, (c.model ?? '').replace(/^claude-/, '')),
      h('span', { class: 'grow' }), c.ran && h('span', { class: 'chip ran', title: c.ran.note }, `⇣ ${c.ran.short}`), word && h('span', { class: `chip ${look}` }, word), c.stop === 'max_tokens' && h('span', { class: 'chip warn' }, 'max tokens'), check(key)),
    n.notes > 0 && h('div', { class: 'in clamp', vars: { n: n.notes } }, notes),
    // Notes without a line of their own follow the text, where its … tells there is more.
    given && h('div', { class: 'in clamp' + (c.prompts.length ? ' you' : ''), vars: { n: n.given } }, notes && !n.notes ? given + '\n' + notes : given),
    said && h('div', { class: 'clamp' + (c.why ? ' ' + look : ''), vars: { n: n.answer } }, said),
    thought && h('div', { class: 'think clamp', vars: { n: n.answer } }, thought),
    tools.length > 0 && h('div', {}, tools), h('div', { class: 'foot' }, foot.filter(Boolean).join(' · ')));
}
// The tool calls of a cell, on the lines `plan` gave them.
function toolLines(tools, { shown, more, inline, results }) {
  const out = tools.slice(0, shown).flatMap((t, i) => {
    const [word, look] = TOOL_OUTCOMES[t.outcome], code = t.exitCode != null && t.exitCode !== 0 ? ` (exit ${t.exitCode})` : '';
    return [h('div', { class: 'tool', title: t.what }, inline && h('span', { class: 'dim' }, `${plural(tools.length, 'tool call')}, first: `), t.after && h('span', { class: 'ran', title: 'It started only after another tool call of this request had ended' }, '⇣ '), h('span', { class: look }, word + code), ' ', h('b', {}, t.name), ' ', (t.subagent ? `→ ${t.subagent.name} ` : '') + t.what.replace(/\s+/g, ' ').slice(0, 300)),
      results[i] && h('div', { class: 'tool res' + (look === 'bad' ? ' bad' : '') }, resultOf(t).slice(0, 300))];
  });
  if (more && !inline) out.push(h('div', { class: 'tool dim' }, `+ ${plural(more, 'more tool call')}`));
  return out;
}
// Colours need the subagent's hue on the cell; and which cells are open or selected.
function mark() {
  for (const n of document.querySelectorAll('[data-cell]')) {
    const key = n.dataset.cell, c = cellOf(key), box = n.querySelector('input');
    n.classList.toggle('open', S.open === key);
    n.classList.toggle('picked', S.picked.has(key));
    if (box) box.checked = S.picked.has(key);
    if (c?.sub) n.style.setProperty('--hue', hue(c.sub.index));
  }
}

// ------------------------------------------------------------------ selecting
// Where the panel lies over the grid (style.css), selecting a cell doesn't open it: the others stay in reach.
const covers = matchMedia('(max-width: 900px)');
function pick(keys, on = true) {
  for (const k of keys) if (on) S.picked.add(k); else S.picked.delete(k);
  if (on && !covers.matches) S.panel = true;
  mark(); renderPanel();
}
function show(key) {
  S.open = S.open === key ? null : key;
  if (S.open) S.panel = true;
  mark(); renderPanel();
}
function closePanel() { S.open = null; S.panel = false; mark(); renderPanel(); }
function clearPicks() { S.picked.clear(); mark(); renderPanel(); }
// The cells a question is about: those selected, else the one open. In the order of the columns.
function scope() {
  const keys = S.picked.size ? [...S.picked] : S.open ? [S.open] : [], place = k => { const [id, c] = split(k); return S.ids.indexOf(id) * 1e6 + (c === ABOUT ? -1 : columnOf(id)?.cells.findIndex(x => x.key === c) ?? 0); };
  return keys.filter(k => columnOf(split(k)[0]) && (split(k)[1] === ABOUT || cellOf(k))).sort((a, b) => place(a) - place(b));
}
function request(key) {
  const [id, k] = split(key), c = columnOf(id), i = S.ids.indexOf(id);
  return k === ABOUT ? asked(c, i, [], true) : asked(c, i, [cellOf(key)]);
}

// ------------------------------------------------------------------ the panel
let detailsFor = null;
function renderPanel() {
  const keys = scope(), was = $('panel').hidden;
  if (!keys.length) S.panel = false;
  $('panel').hidden = !S.panel;
  if (was !== $('panel').hidden) resized();
  // With the panel closed, a bar over the grid keeps what is selected at hand.
  $('picks').hidden = S.panel || !keys.length;
  $('picksText').textContent = plural(keys.length, 'cell') + ' selected';
  $('picksOpen').textContent = keys.length > 1 ? 'Compare' : 'Explain';
  if (!S.panel) { detailsFor = null; return; }
  $('pTitle').textContent = S.open && keys.includes(S.open) && keys.length === 1 ? label(S.open) : plural(keys.length, 'cell') + ' selected';
  $('scope').replaceChildren(h('span', { class: 'dim' }, 'About'), ...keys.map(k => (S.picked.has(k) ? h('button', { title: 'Take out', onclick: () => pick([k], false) }, label(k) + ' ✕') : h('b', {}, label(k)))),
    S.picked.size > 1 ? h('button', { onclick: clearPicks }, 'Clear') : h('span', { class: 'dim' }, S.picked.size ? '' : '(tick other cells to compare them)'));
  const on = !!S.info?.ask, talk = S.talks.get(keys.join('\n')) ?? [];
  $('askForm').hidden = !on; $('askOff').hidden = on;
  $('askOff').textContent = `To ask a Claude model about these cells, start session-compare with ${S.info?.key_var ?? 'an API key'} set.`;
  const busy = talk.some(t => t.busy);
  $('askBtn').disabled = busy;
  $('askBtn').textContent = busy ? 'Asking…' : talk.length ? 'Ask' : keys.length > 1 ? 'Compare' : 'Explain';
  $('question').placeholder = talk.length ? 'Ask more about these cells' : keys.length > 1 ? 'What differs, and why? Or ask your own question' : 'What happened here? Or ask your own question';
  $('answers').replaceChildren(...talk.map(t => h('div', { class: 'qa' }, h('div', { class: 'q' }, t.question || (keys.length > 1 ? 'Compare these cells' : 'Explain this')),
    t.busy ? h('div', { class: 'dim' }, `Asking ${S.info.ask.model}…`) : t.error ? h('div', { class: 'a bad' }, t.error) : h('div', { class: 'a' }, t.answer),
    t.answer && h('div', { class: 'dim' }, `${t.model}, ${fmtTok(t.tokens)} tokens${t.cut ? '. Some captured text was shortened to fit the question.' : ''}`))));
  // The cell opened last is shown also when the question is about others: it is then named.
  const shown = S.open && cellOf(S.open) ? S.open : keys.length === 1 ? keys[0] : null;
  renderDetails(shown, shown && !(keys.length === 1 && keys[0] === shown) ? label(shown) : '');
}
async function ask() {
  const keys = scope(), id = keys.join('\n'), question = $('question').value.trim();
  if (!keys.length || !S.info?.ask) return;
  const talk = S.talks.get(id) ?? [];
  if (talk.some(t => t.busy)) return;
  const t = { question, busy: true };
  S.talks.set(id, [...talk, t]);
  $('question').value = '';
  renderPanel();
  try {
    const v = await api('/api/ask', { cells: keys.map(request), question, before: talk.filter(x => x.answer).map(x => ({ question: x.question, answer: x.answer })) });
    const u = v.usage ?? {};
    Object.assign(t, { answer: v.answer, model: v.model, cut: v.cut, tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0) });
  } catch (e) { t.error = e.message; }
  t.busy = false;
  renderPanel();
}

// Everything captured of one request, whole. A whole session's first cell shows it all already.
async function renderDetails(key, name) {
  const what = key && key + '\n' + name;
  if (what === detailsFor) return;
  detailsFor = what;
  const box = $('details');
  if (!key || split(key)[1] === ABOUT) { box.replaceChildren(); return; }
  box.replaceChildren(h('p', { class: 'dim' }, 'Reading…'));
  let kids;
  try { const v = (await api('/api/details', { cells: [request(key)] })).cells[0]; kids = v.requests.length ? detail(v.requests[0], cellOf(key)) : detailEnd(v); }
  catch (e) { kids = [h('p', { class: 'bad' }, e.message)]; }
  if (detailsFor === what) box.replaceChildren(...(name ? [h('h2', {}, name)] : []), ...kids);
}
const text = v => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const part = (name, v, prose = false) => (v == null || v === '' ? [] : [h('h3', {}, name), h('pre', { class: prose && 'prose' }, text(v))]);
const list = v => (v ? v.join('\n\n') : null);
// Tool calls, whole. `also`: what their names say beside how they ended.
function toolParts(calls, also = '') {
  const input = v => v?.command ?? v?.cmd ?? v ?? '(input not captured)';
  // A call rewritten before it ran (a hook or a permission decision): what ran, which its result belongs to, and
  // what its model asked for.
  const toolInput = t => {
    const name = `${t.tool ?? 'Tool'}: ${t.outcome}${t.duration_ms != null ? `, ${fmtDur(t.duration_ms)}` : ''}${also}`;
    if (t.proposed_input === undefined) return part(name, input(t.input));
    const gaps = t.executed_input_not_whole ? ` (not logged whole: ${t.executed_input_not_whole.join(', ')})` : '';
    return [...part(`${name}. Rewritten before it ran, to${gaps}`, t.executed_input), ...part('What its model asked for', t.proposed_input)];
  };
  return (calls ?? []).flatMap(t => [...toolInput(t), ...part('Error', t.error), ...part('Result', t.result)]);
}
const strayParts = v => toolParts(v.tool_calls_of_missing_requests, '. Its request was not captured');
// The last cell of a session: what came after its last request.
const detailEnd = v => [...part('Not answered', list(v.prompts_without_a_request), true), ...(v.after_last_request.length ? part('Logged at the end', v.after_last_request) : []), ...strayParts(v)];
// `differs`: where telemetry and the proxy say different things of the request ({ what, telemetry, proxy }).
// `ran`: how its tool calls ran, when that was one after another (buildColumn in cells.js).
function detail(r, { differs = [], ran = null } = {}) {
  const facts = [['Outcome', r.outcome], ['Model', r.model], ['Stop reason', r.stop_reason], ['Time', new Date(r.time).toLocaleString()], ['Duration', fmtDur(r.duration_ms)],
    ['Tokens', [['in', r.input_tokens], ['cache read', r.cache_read_tokens ?? r.cached_tokens], ['cache write', r.cache_write_tokens], ['out', r.output_tokens]].filter(([, n]) => n != null).map(([w, n]) => `${n.toLocaleString()} ${w}`).join(', ')],
    ['Cost', r.cost_usd != null ? fmtCost(r.cost_usd) : r.estimated_cost_usd != null ? h('span', { title: ESTIMATE }, `not logged, ${fmtEstimate(r.estimated_cost_usd)} estimated at list prices of ${r.estimated_from_prices_of}`)
      : r.cost_not_estimated && `not logged, and not estimated: ${r.cost_not_estimated}`],
    ['The estimate assumes', r.estimate_assumes?.join(', ')]].filter(([, v]) => v);
  return [h('div', {}, facts.map(([k, v]) => h('div', {}, h('span', { class: 'dim' }, k + ': '), v))),
    ...differs.map(d => h('p', { class: 'warn' }, `≠ ${d.what}: ${d.telemetry} (telemetry), ${d.proxy} (proxy)`)),
    ...part('Refusal', r.stop_details), ...part('Errors', list(r.errors), true), ...part('Your prompt', list(r.prompt), true), ...part(r.prompt ? 'Also given' : 'Given', list(r.other_input), true),
    ...(r.tool_results_given ? [h('p', { class: 'dim' }, `Given ${plural(r.tool_results_given, 'tool result')}: see the request that asked for them.`)] : []),
    ...part('Thinking', r.thinking, true), ...part('Answer', r.answer, true),
    ...(ran ? [h('h3', { class: 'ran' }, ran.title), h('p', {}, ran.note), h('ol', {}, ran.lines.map(l => h('li', {}, h('b', {}, l.name), ' ', l.what, h('div', { class: 'dim' }, l.when)))), h('p', { class: 'dim' }, ran.why)] : []),
    ...toolParts(r.tool_calls), ...strayParts(r)];
}

// ------------------------------------------------------------------ finding sessions
let at = 0;
function found() {
  const look = createInspectorOnce(), q = $('addId').value.trim().toLowerCase(), taken = new Set(S.ids.flatMap(id => [id, columnOf(id)?.id]));
  return (S.sessions ?? []).filter(s => !s.parent && !taken.has(s.id) && s.calls > 0 && [s.id, s.title, s.service, look.SOURCES[s.source].text, ...s.models].join(' ').toLowerCase().includes(q)).slice(0, 40);
}
function renderFound(open = document.activeElement === $('addId')) {
  const list = found(), box = $('found');
  box.hidden = !open || !S.sessions;
  $('addId').setAttribute('aria-expanded', String(!box.hidden));
  if (box.hidden) return;
  at = Math.max(0, Math.min(at, list.length - 1));
  const look = createInspectorOnce();
  box.replaceChildren(...list.map((s, i) => h('div', { class: 'hit' + (i === at ? ' on' : ''), role: 'option', 'aria-selected': String(i === at), onpointerdown: e => { e.preventDefault(); choose(s.id); } },
    badge(look.agentOf(s.service)), h('div', { class: 't' }, s.title || '(no prompt logged)'),
    h('div', { class: 'm' }, sourceLabel(s.source), ` ${s.id.slice(0, 8)} · ${new Date(s.last).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · ${plural(s.calls, 'request')} · ${s.models.join(', ')}`))));
  if (!list.length) box.replaceChildren(h('div', { class: 'hit' }, h('span'), h('div', { class: 't dim' }, 'No captured session matches')));
  box.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}
let shared = null;
const createInspectorOnce = () => (shared ??= createInspector());
function choose(id) { $('addId').value = ''; at = 0; add(id); renderFound(S.ids.length < 2); }
async function refreshSessions() {
  try { S.sessions = (await api('/api/sessions')).sessions; } catch { S.sessions ??= []; }
  renderFound();
}

// ------------------------------------------------------------------ start
let resizing = 0;
// Which lines a cell shows depends on the room, so the grid is drawn again when that changes.
function resized() { cancelAnimationFrame(resizing); resizing = requestAnimationFrame(render); }
function start() {
  $('add').addEventListener('submit', e => { e.preventDefault(); const list = found(), typed = $('addId').value.trim(); const hit = list[at]; if (hit) choose(hit.id); else if (typed) choose(typed); });
  $('addId').addEventListener('focus', () => { renderFound(true); refreshSessions(); });
  $('addId').addEventListener('blur', () => renderFound(false));
  $('addId').addEventListener('input', () => { at = 0; renderFound(true); });
  $('addId').addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at += e.key === 'ArrowDown' ? 1 : -1; renderFound(true); } else if (e.key === 'Escape') renderFound(false);
  });
  const set = (k, v) => { S[k] = v; writeAddress(); render(); renderPanel(); };
  for (const b of document.querySelectorAll('[data-by]')) b.addEventListener('click', () => set('by', b.dataset.by));
  for (const b of document.querySelectorAll('[data-density]')) b.addEventListener('click', () => set('density', b.dataset.density));
  $('side').addEventListener('change', e => set('side', e.target.checked));
  $('subagents').addEventListener('change', e => set('subagents', e.target.checked));
  $('reload').addEventListener('click', () => { detailsFor = null; loadAll(true).then(renderPanel); });
  $('pClose').addEventListener('click', closePanel);
  $('picksOpen').addEventListener('click', () => { S.panel = true; renderPanel(); });
  $('picksClear').addEventListener('click', clearPicks);
  $('askForm').addEventListener('submit', e => { e.preventDefault(); ask(); });
  $('question').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(); } });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('panel').hidden && $('found').hidden) closePanel(); });
  addEventListener('popstate', () => { readAddress(); dropGone(); render(); renderPanel(); loadAll().then(renderPanel); });
  new ResizeObserver(resized).observe($('grid'));
  api('/api/info').then(v => { S.info = v; renderPanel(); }, () => {});
  readAddress();
  render();
  loadAll();
}
start();
