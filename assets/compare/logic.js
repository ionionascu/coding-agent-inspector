// The inspector's own page logic (assets/codex.js, proxy.js, graph.js, flow.js and the script of index.html),
// so this page says the same of a call as the inspector does: what belongs to it, whether it was
// refused, discarded, sent again or cancelled, and how Codex's events read. The server puts that
// code in the marked place below. It runs with browser globals that do nothing, as in
// scripts/export-session.mjs: it draws nothing here, opens no connection and fetches nothing.
const nothing = () => new Proxy(function () {}, {
  get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : nothing()),
  apply: () => nothing(), construct: () => nothing(), set: () => true,
});
const none = () => 0;

// A fresh copy, with no sessions in it. Each column gets its own.
export function createInspector() {
  return (function (document, window, navigator, localStorage, location, WebSocket, fetch, requestAnimationFrame, setInterval, setTimeout, clearTimeout) {
    /* INSPECTOR LOGIC */
    return { S, addEvents, buildSession, linkRows, rootThread, agentOf, toolCallers, toolParamsPreview, RAN, ranTitle, ranNote, ranLines, ranWhy, isStd, SOURCES, Graph, Codex, Flow };
  })(nothing(), nothing(), nothing(), nothing(), { hash: '', protocol: 'http:', host: '' }, class { close() {} },
    () => new Promise(() => {}), none, none, none, none);
}
