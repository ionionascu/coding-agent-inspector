// How big the grid's parts are, for a screen of any size: no DOM here, so the tests can ask.

// How much a row may show at most, as shares of the height of the screen, with limits in pixels.
export const DENSITY = {
  compact: { share: 0.17, min: 96, max: 170 },
  normal: { share: 0.3, min: 150, max: 300 },
  roomy: { share: 0.48, min: 230, max: 560 },
};
// Beside its texts a cell holds (style.css) padding and border (14), the title line (18), the line of
// numbers (16) and the gaps between its at most six parts (15).
const AROUND = 63;
const GUTTER = 34, GAP = 8, MIN_COLUMN = 250, NARROW = 640;

// `width`, `height`: the room the grid has; `count`: how many columns it shows.
// - Columns share the width. Where that leaves less than MIN_COLUMN each, they keep a readable width
//   and the grid scrolls sideways; on a phone one column nearly fills the screen, with the edge of
//   the next in view.
// - A row is as high as its fullest cell needs, up to `cell`, so all cells of a row are equally high.
//   What a cell shows is cut to the lines that fit in it.
export function sizes({ width, height, count, density = 'normal' }) {
  const n = Math.max(1, count), d = DENSITY[density] ?? DENSITY.normal;
  const narrow = width < NARROW, gutter = narrow ? 22 : GUTTER, gap = narrow ? 5 : GAP;
  const room = width - gutter - gap * (n + 1);
  const share = Math.floor(room / n);
  const least = narrow ? Math.max(200, Math.floor((width - gutter) * 0.86)) : MIN_COLUMN;
  const column = Math.max(share, n === 1 && narrow ? share : least);
  const font = narrow || column < 300 ? 11.5 : 12.5;
  const line = Math.round(font * 1.42);
  // Never lower than three lines of text need.
  const cell = Math.round(Math.max(AROUND + 3 * line, Math.min(d.max, Math.max(d.min, height * d.share))));
  const lines = Math.floor((cell - AROUND) / line);
  return { gutter, gap, column, font, line, cell, scrolls: column > share, narrow, ...split(lines) };
}

// The lines of one cell, given to its three parts: what went in, what the model said, and its tool
// calls (each one line, and its result one line when there is room for two each).
function split(lines) {
  const input = Math.max(1, Math.round(lines * 0.25)), tools = Math.max(1, Math.round(lines * 0.45));
  return { lines, input, answer: Math.max(1, lines - input - tools), tools };
}

// How many lines each part of a cell gets: a part that needs fewer leaves the rest to the others.
export function share(size, { input, answer, tools }) {
  const got = { input: Math.min(input, size.input), answer: Math.min(answer, size.answer), tools: Math.min(tools, size.tools) };
  let left = size.lines - got.input - got.answer - got.tools;
  for (const [k, want] of [['tools', tools], ['answer', answer], ['input', input]]) {
    const more = Math.max(0, Math.min(left, want - got[k]));
    got[k] += more; left -= more;
  }
  return got;
}

// The lines a cell gives each of its texts, never more than fit in it (`size.lines`) in all. Wanted: the lines
// of its notes, of what was given, of the answer, and for each tool call whether it has a result to show.
// - Notes beside a given text get one line, or none when there is no room for both.
// - A tool call has a line, and its result another while there is room. Calls left out are counted
//   on a line of their own, or on the line of the only call shown (`inline`).
export function plan(size, { notes = 0, given = 0, answer = 0, tools = [] }) {
  const noted = given ? Math.min(1, notes) : notes, n = tools.length;
  const got = share(size, { input: given + noted, answer, tools: n + tools.filter(Boolean).length });
  const noteLines = given && got.input < 2 ? 0 : given ? noted : got.input;
  const shown = n <= got.tools ? n : Math.max(1, got.tools - 1), more = n - shown, inline = more > 0 && got.tools < 2;
  let left = got.tools - shown - (more && !inline ? 1 : 0);
  return { notes: noteLines, given: given ? got.input - noteLines : 0, answer: got.answer, shown, more, inline, results: tools.slice(0, shown).map(r => r && left > 0 && left-- > 0) };
}
