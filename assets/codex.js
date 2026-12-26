'use strict';
// Codex sessions (OpenAI's coding agent). Codex logs its own events (codex.user_prompt,
// codex.sse_event, codex.tool_result …), not Claude Code's. This adapter maps them onto the events
// the list and the visual view read, so a Codex session shows the same rows, details and diagram.
// Each mapped event keeps the event Codex logged (`raw`, shown in Raw JSON and Overview) and
// adds the fields the page reads. What Codex does not log stays empty, never guessed:
// - No request or response bodies, so no Request or Response tab and no discarded-response check.
// - No cost. A call shows a cost only if its event carries one (usage.estimated_usd).
// - No request ids. A model call is a request start (codex.websocket_request, or the HTTP
//   codex.api_request to /responses) followed by its end in the same thread (codex.sse_event
//   response.completed, or an error). A thread samples one response at a time, so a request
//   started while another is open ends that one (interrupted, no end logged).
// - Subagents run in threads of their own (their own conversation.id). The page files each
//   thread's events with the conversation that spawned it (threadLink); here a subagent's events
//   get its thread id as agent_id, and the spawning thread as parent_agent_id (none for the root).
// Codex event names and attributes as logged by Codex CLI 0.174 (see the README).

const Codex = (() => {
  const PREFIX = 'codex.';
  const isCodex = e => typeof e?.name === 'string' && e.name.startsWith(PREFIX);
  const truthy = v => v === true || String(v) === 'true';
  const failed = a => a.success != null && !truthy(a.success);
  const toNum = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);
  const parse = s => { if (typeof s !== 'string') return s; try { return JSON.parse(s); } catch { return null; } };
  // UTF-8 length of a string, as Claude Code's tool_result_size_bytes counts it.
  const utf8Len = s => { let n = 0; for (const ch of String(s)) { const c = ch.codePointAt(0); n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; } return n; };

  // Events Codex logs about its own workings, hidden until "minor events" is ticked.
  const UNKNOWN_SESSION = 'unknown';   // the server's session for events that name none (model::UNKNOWN_SESSION)
  const MINOR = new Set(['codex.startup_phase', 'codex.guardian_probe_comparison', 'codex.websocket_connect', 'codex.turn_ttft',
    'codex.api_request', 'codex.sse_event', 'codex.websocket_event', 'codex.websocket_request', 'codex.tool_result_ready']);

  // A subagent thread and the thread that spawned it, from one event: the spawn message
  // (codex.agent_communication kind=spawn names both threads) or an event of the subagent that
  // names its parent conversation (its codex.agent_response does). null for any other event.
  // A Codex call the proxy relayed (proxy.js) names both threads as Codex's own events do.
  const isRelayed = e => e?.attrs?.['inspector.source'] === 'proxy' && !!e.attrs['conversation.id'];
  function threadLink(e) {
    if (!isCodex(e) && !isRelayed(e)) return null;
    const a = e.attrs || {};
    if (e.name === 'codex.agent_communication' && a.kind === 'spawn' && a.sender_thread_id && a.receiver_thread_id
      && a.sender_thread_id !== a.receiver_thread_id) return { child: String(a.receiver_thread_id), parent: String(a.sender_thread_id) };
    const c = a['conversation.id'], p = a['parent.conversation.id'];
    return c && p && c !== p ? { child: String(c), parent: String(p) } : null;
  }

  // Which tool calls run a terminal command, and the command they run.
  const TERMINAL = new Set(['exec_command', 'shell', 'local_shell', 'shell_command', 'container.exec', 'unified_exec']);
  // Tools whose output can end a terminal command and give its exit code: the command itself, or
  // write_stdin polling one that is still running (it reports the code when the process exits).
  const EXIT_TOOLS = new Set([...TERMINAL, 'write_stdin']);
  function commandOf(args) {
    if (!args || typeof args !== 'object') return null;
    const c = args.cmd ?? args.command;
    if (typeof c === 'string') return c;
    if (Array.isArray(c) && c.length) {
      // ["bash", "-lc", "<command>"]: the shell's command string is the command.
      const i = c.findIndex(x => /^-\w*c$/.test(String(x)));
      return i > 0 && i === c.length - 2 ? String(c[i + 1]) : c.map(String).join(' ');
    }
    return null;
  }
  // The files an apply_patch names: `*** Add File: x`, `*** Update File: x`, `*** Delete File: x`.
  const patchFiles = s => [...String(s ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(m => m[1].trim());
  // The exit code a terminal call reports in its output (Codex formats it in the text).
  const exitCode = out => { const m = String(out ?? '').match(/(?:Process exited with code|Exit code:) (-?\d+)/); return m ? Number(m[1]) : null; };
  const lastSegment = p => String(p).split('/').filter(Boolean).pop() || String(p);

  // Fields a tool call adds to its events: tool_use_id, tool_input (Codex's arguments),
  // tool_parameters (what the page previews: the command, the patched files, the MCP server).
  // `sum`: what the server took from the whole event when the websocket sent it cut off (its
  // arguments parsed, with long strings cut; the patched files; the output's size).
  function toolFields(a, sum) {
    const name = a.tool_name || 'tool';
    const args = sum?.args ?? parse(a.arguments);
    const params = {};
    const cmd = TERMINAL.has(name) ? commandOf(args) : null;
    if (cmd != null) params.full_command = cmd;
    if (name === 'apply_patch') {
      const files = sum?.files ?? patchFiles(typeof args === 'object' && args ? args.input ?? args.patch : a.arguments);
      if (files.length) { params.file_path = files[0]; params.files = files; }
    }
    if (a.mcp_server) { params.mcp_server_name = a.mcp_server; params.mcp_tool_name = name; }
    // A code-mode script is JavaScript, not JSON: preview its text.
    if (name === 'exec' && typeof a.arguments === 'string' && (args == null || typeof args !== 'object')) params.code = a.arguments;
    if (name === 'spawn_agent' && args && typeof args === 'object') {
      const task = args.task_name ?? args.agent_type ?? args.name;
      if (task != null) { params.subagent_type = String(task); params.description = String(task); }
    }
    const out = { tool_use_id: a.call_id, tool_name: name };
    // Arguments that reached the browser cut off are no JSON any more: the row reads the server's
    // parsed copy (its long strings cut), and Raw JSON still shows what Codex logged.
    if (a.arguments != null) out.tool_input = sum?.args !== undefined ? JSON.stringify(sum.args) : a.arguments;
    if (Object.keys(params).length) out.tool_parameters = JSON.stringify(params);
    return out;
  }

  // One Codex event in the page's terms, given what the session pass found out about it (ctx):
  // its thread's agent fields, and the model call (request_id, start) it belongs to.
  function mapOne(e, ctx = {}) {
    if (!isCodex(e)) return e;
    const a = e.attrs || {};
    let name = e.name, minor = MINOR.has(e.name);
    const x = {};
    if (ctx.agent_id) x.agent_id = ctx.agent_id;
    if (ctx.parent_agent_id) x.parent_agent_id = ctx.parent_agent_id;
    if (ctx.agent_name) x['agent.name'] = ctx.agent_name;
    if (ctx.request_id) x.request_id = ctx.request_id;
    if (ctx.query_source) x.query_source = ctx.query_source;
    switch (ctx.role) {
      case 'start':
        name = 'api_request_body'; minor = false;
        break;
      case 'end': {
        name = 'api_request'; minor = false;
        const input = toNum(a.input_token_count), cached = toNum(a.cached_token_count) || 0;
        // OpenAI counts cached tokens inside the input; the page counts them apart (cache read).
        if (input != null) x.input_tokens = Math.max(0, input - cached);
        x.cache_read_tokens = cached;
        x.cache_creation_tokens = toNum(a.cache_write_token_count) || 0;
        if (a.output_token_count != null) x.output_tokens = toNum(a.output_token_count);
        const cost = toNum(a['usage.estimated_usd'] ?? a.cost_usd);
        if (cost != null) x.cost_usd = cost;
        if (ctx.duration_ms != null) x.duration_ms = ctx.duration_ms;
        break;
      }
      case 'error':
        name = 'api_error'; minor = false;
        x.error = a['error.message'] ?? a.error ?? (a['event.kind'] ? `${a['event.kind']} failed` : 'request failed');
        if (a['http.response.status_code'] != null) x.status_code = a['http.response.status_code'];
        if (ctx.duration_ms != null) x.duration_ms = ctx.duration_ms;
        break;
    }
    if (!ctx.role) switch (e.name) {
      case 'codex.user_prompt': {
        name = 'user_prompt';
        const p = a.prompt;
        x.prompt = p == null || p === '' || /^\[?redacted\]?$/i.test(String(p)) ? '<REDACTED>' : p;
        break;
      }
      case 'codex.agent_response':
        name = 'assistant_response';
        break;
      case 'codex.tool_decision': {
        name = 'tool_decision';
        Object.assign(x, toolFields(a));
        // approved, approved_for_session, approved_with_amendment … ; denied, abort …
        x.decision = /^(denied|abort|reject)/i.test(String(a.decision ?? '')) ? 'reject' : 'accept';
        break;
      }
      case 'codex.tool_result': {
        name = 'tool_result';
        Object.assign(x, toolFields(a, e.summary));
        if (a.output != null) x.tool_result_size_bytes = e.summary?.output_bytes ?? utf8Len(a.output);
        // A terminal command that exits non-zero ran, and Codex logs success=true; the page
        // counts it as failed, as Claude Code does for its terminal tools.
        const code = EXIT_TOOLS.has(a.tool_name) ? exitCode(a.output) : null;
        if (failed(a)) { x.success = false; x.error = a.output != null ? String(a.output).slice(0, 2000) : 'failed'; }
        else if (code != null && code !== 0) { x.success = false; x.error = `exit code ${code}`; x.exit_code = code; }
        else { x.success = true; if (code != null) x.exit_code = code; }
        break;
      }
      case 'codex.agent_communication':
        // A subagent's result, sent back to the thread that spawned it, ends the subagent's run
        // (which lasted from the thread's first event). Other messages repeat what the spawn_agent
        // call and the subagent's own events show, their content encrypted: minor.
        if (a.kind === 'result' && a.state === 'send' && ctx.agent_id) {
          name = 'subagent_completed';
          if (ctx.agent_name) x.agent_type = ctx.agent_name;
          if (ctx.since != null) x.duration_ms = e.ts_ms - ctx.since;
        } else minor = true;
        break;
    }
    const out = { ...e, name, attrs: { ...a, ...x }, raw: e, rawName: e.name, ctx };
    if (minor) out.minor = true;
    return out;
  }

  // Whether an event starts or ends a model call, or is a failed request (start and end at once).
  function callRole(e) {
    const a = e.attrs || {};
    switch (e.name) {
      case 'codex.websocket_request': return failed(a) ? 'failed' : 'start';
      case 'codex.api_request':
        if (!/\/responses\b/.test(String(a.endpoint ?? ''))) return null;   // /models and the like
        return failed(a) || a['error.message'] ? 'failed' : 'start';
      case 'codex.sse_event':
        if (a['event.kind'] === 'response.completed' && !failed(a) && !a['error.message']) return 'end';
        return failed(a) || a['error.message'] || a['event.kind'] === 'response.failed' ? 'error' : null;
      case 'codex.websocket_event':
        return failed(a) || a['error.message'] ? 'error' : null;
    }
    return null;
  }

  // The events of one session (already sorted, as the list sorts them) in the page's terms.
  // `root`: the session's id, its root thread. `links`: the thread links the list accepted
  // (child -> parent, see linkThread), so both views agree; without them, the session's own links
  // in time order, the first for each thread, none that would close a loop. Events of other
  // agents pass through unchanged.
  function canonical(events, root, links) {
    if (!events.some(e => isCodex(e) || isRelayed(e) || codexDebug(e))) return events;
    const threadOf = e => String(e.attrs?.['conversation.id'] || e.session_id || root);
    // Thread tree: each subagent thread and its parent, and each thread's agent path (/root/name).
    const parent = links ?? new Map(), path = new Map();
    const above = t => { const seen = new Set([t]); for (let p = parent.get(t); p != null && !seen.has(p); p = parent.get(p)) seen.add(p); return seen; };
    for (const e of events) {
      const l = !links && threadLink(e);
      if (l && !parent.has(l.child) && !above(l.parent).has(l.child)) parent.set(l.child, l.parent);
      if (!isCodex(e) && !isRelayed(e)) continue;
      const a = e.attrs || {};
      if (a.agent_name && !path.has(threadOf(e))) path.set(threadOf(e), String(a.agent_name));
    }
    const agentCtx = thread => {
      if (thread === root) return {};
      const p = parent.get(thread), nm = path.get(thread);
      return { agent_id: thread, ...(p && p !== root ? { parent_agent_id: p } : {}), ...(nm ? { agent_name: lastSegment(nm) } : {}) };
    };
    // Model calls, per thread: the open request, and the last call that ended. A tool call
    // belongs to the response that asked for it: the open one (Codex starts a tool while the
    // response still streams), else the last that ended. The final answer follows its call's end.
    const open = new Map(), lastEnded = new Map(), ctxs = new Map(), since = new Map();
    for (const e of events) {
      if (!isCodex(e)) continue;
      // A message's sender is the thread that logged it (the event has no conversation.id).
      const message = e.name === 'codex.agent_communication';
      const thread = message ? String(e.attrs?.sender_thread_id || e.session_id || root) : threadOf(e);
      // A message's receive is logged by the receiver but filed under the sender's thread (the
      // server files it with its send): it is no activity of the sender's, whose run may be over.
      if (message && e.attrs?.state === 'receive') { ctxs.set(e.id, {}); continue; }
      const ctx = agentCtx(thread);
      if (!since.has(thread)) since.set(thread, e.ts_ms);
      if (ctx.agent_id) ctx.since = since.get(thread);
      const role = callRole(e);
      // A new request, sent or failed, interrupts the one its thread still had open.
      if (role === 'start' || role === 'failed') {
        const prev = open.get(thread);
        if (prev) { prev.ctx.interrupted = true; open.delete(thread); }
      }
      if (role === 'start') {
        ctx.role = 'start'; ctx.request_id = 'codex:' + e.id; ctx.tools = [];
        open.set(thread, { e, ctx });
      } else if (role === 'end' || role === 'error') {
        const o = open.get(thread);
        ctx.role = role;
        if (o) { ctx.request_id = o.ctx.request_id; ctx.duration_ms = e.ts_ms - o.e.ts_ms; open.delete(thread); }
        else ctx.request_id = 'codex:' + e.id;
        // Codex warms its connection up with an empty request: no output, no first token.
        if (role === 'end' && toNum(e.attrs?.output_token_count) === 0 && e.attrs?.ttft_ms == null) ctx.query_source = 'warmup';
        if (o) o.ctx.query_source = ctx.query_source;
        if (role === 'end') { ctx.tools = o ? o.ctx.tools : []; lastEnded.set(thread, ctx); }
      } else if (role === 'failed') {
        ctx.role = 'error'; ctx.request_id = 'codex:' + e.id;
        if (toNum(e.attrs?.duration_ms) != null) ctx.duration_ms = toNum(e.attrs.duration_ms);
      } else if (e.name === 'codex.agent_response' || e.name === 'codex.tool_decision' || e.name === 'codex.tool_result') {
        const call = e.name === 'codex.agent_response' ? lastEnded.get(thread) : open.get(thread)?.ctx ?? lastEnded.get(thread);
        if (call) {
          ctx.request_id = call.request_id;
          const t = e.attrs?.tool_name;
          if (t && e.name !== 'codex.agent_response' && !call.tools.includes(t)) call.tools.push(t);
        }
      }
      ctxs.set(e.id, ctx);
    }
    // Outside any conversation, Codex's events are about Codex itself (its model list, its
    // start-up): minor, whatever they are.
    const loose = e => e.session_id === UNKNOWN_SESSION ? { ...e, minor: true } : e;
    // A relayed call is its thread's too. The rest of it is as the page reads it already.
    const relayed = e => {
      const c = agentCtx(threadOf(e));
      return c.agent_id ? { ...e, attrs: { ...e.attrs, agent_id: c.agent_id, ...(c.parent_agent_id ? { parent_agent_id: c.parent_agent_id } : {}), ...(c.agent_name ? { 'agent.name': c.agent_name } : {}) } } : e;
    };
    return events.map(e => isCodex(e) ? loose(mapOne(e, ctxs.get(e.id))) : isRelayed(e) ? relayed(e) : codexDebug(e) ? { ...e, minor: true } : e);
  }
  // A debug log of Codex's own (named after its source line, "event otel/src/…"): minor.
  // A log of Codex's own workings that is no codex.* event: its debug and trace logs, and any
  // log outside a conversation (the server's session for events that name none).
  const codexDebug = e => e.kind === 'log' && /codex/i.test(String(e.resource?.['service.name'] ?? ''))
    && (/^(DEBUG|TRACE)/i.test(String(e.attrs?.['otel.severity'] ?? '')) || e.session_id === UNKNOWN_SESSION);

  // A request a later request of its thread interrupted: it will never see an end.
  const interrupted = e => !!e?.ctx?.interrupted;

  // Whether a tool call was made by a code-mode script, not asked for by a response: it has an id of
  // Codex's own (exec-<uuid>, seen in 0.179.0).
  const scripted = id => /^exec-[0-9a-f]{8}-/.test(id);

  return { isCodex, scripted, threadLink, canonical, mapOne, interrupted, commandOf, patchFiles, exitCode, toolFields, MINOR };
})();
