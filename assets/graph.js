'use strict';
// Visual view of one session (route #/graph/<session id>): Claude Code, its subagents, the models
// they call and the tools they use, drawn as a graph whose icons can be dragged around.
// It is rebuilt from the same events as the list view, so it updates live with the websocket.
// Uses the helpers and state defined in index.html (S, el, num, fmtTok, fmtCost, fmtDur, …).

const Graph = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const MAIN = 'main', USER = 'user';
  // A subagent or tool call with no end event counts as still running for this long.
  const RUNNING_WINDOW = 10 * 60e3;
  // Why a model call without a logged end no longer waits for one, most specific first, as the
  // list, the graph and the flow word it: "no response logged (…)".
  const NO_RESPONSE = {
    dropped: 'the next prompt was sent, so the suggestion was dropped',
    interrupted: 'interrupted: its thread sent a new request',
    retried: 'the same request was sent again',
    cancelled: 'you sent a new prompt: likely cancelled',
    superseded: 'a later call has already ended',
    exited: 'the session exited',
    window: `not within ${RUNNING_WINDOW / 60e3} minutes`,
  };
  // What the list and a call's details say about a call you likely cancelled.
  const CANCELLED_WHY = 'You sent a new prompt after this request, and Claude Code then sent its next request: this one got no reply.'
    + ' Claude Code logs nothing when you cancel a request (Esc) before its reply arrives: no api_request, no error, no response body.'
    + ' So its tokens and cost are unknown, and none are counted.';
  const R ={ main: 40, agent: 30, model: 34, tool: 26, user: 24 };
  // Tools that start a subagent: Claude Code's Agent (formerly Task), Codex's spawn_agent.
  const AGENT_TOOLS = new Set(['Agent', 'Task', 'spawn_agent']);
  // Codex logs no cost: its sessions say so instead of $0 (set per session by buildGraph).
  let noCost = false;
  const money = c => noCost ? 'no cost logged' : fmtCost(c) || '$0';

  const TOOL_GROUPS = [
    // Claude Code's tool names, then Codex's.
    ['terminal', 'Terminal', 'terminal', ['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'KillBash', 'Monitor',
      'exec_command', 'write_stdin', 'shell', 'local_shell', 'shell_command', 'container.exec', 'unified_exec']],
    ['read', 'Read files', 'read', ['Read', 'NotebookRead', 'view_image', 'read_file']],
    ['write', 'Write / edit files', 'write', ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']],
    ['search', 'Search files', 'search', ['Grep', 'Glob', 'LS', 'grep_files', 'list_dir']],
    ['web', 'Web', 'web', ['WebFetch', 'WebSearch', 'web_search']],
    ['tasks', 'Tasks / todos', 'todo', ['TodoWrite', 'TodoRead', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput', 'TaskStop', 'update_plan']],
    ['skill', 'Skills', 'skill', ['Skill']],
    ['ask', 'Plan / questions', 'ask', ['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'request_user_input']],
    // Codex: a code-mode script (JavaScript that calls the other tools), and its subagent controls.
    ['code', 'Code mode scripts', 'code', ['exec']],
    ['agents', 'Subagent control', 'agents', ['wait_agent', 'send_input', 'close_agent', 'resume_agent', 'list_agents']],
  ];
  const GROUP_OF = new Map();
  for (const [key, label, icon, names] of TOOL_GROUPS) for (const n of names) GROUP_OF.set(n, { key: 'tool:' + key, label, icon });

  const ICONS = {
    terminal: 'M4 6l5 5-5 5M12 17h8',
    read: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
    write: 'M4 20l4-1L19 8l-3-3L5 16zM14 7l3 3',
    search: 'M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13zM15.5 15.5L20 20',
    web: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18',
    mcp: 'M9 3v5M15 3v5M7 8h10v4a5 5 0 0 1-10 0zM12 17v4',
    todo: 'M4 6l2 2 3-3M12 7h8M4 13l2 2 3-3M12 14h8M5 20h1M12 20h8',
    skill: 'M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z',
    ask: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17v.5',
    tool: 'M14.5 4a4.5 4.5 0 0 0-4.2 6.1L4 16.4 7.6 20l6.3-6.3A4.5 4.5 0 0 0 20 9.5l-2.8 2.8-3.5-3.5L16.5 6A4.5 4.5 0 0 0 14.5 4z',
    user: 'M12 4a4 4 0 1 0 0 8a4 4 0 1 0 0-8zM4 21c0-4 4-6 8-6s8 2 8 6',
    code: 'M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16',
    agents: 'M8 4a3 3 0 1 0 0 6a3 3 0 1 0 0-6zM2 20c0-3 3-5 6-5s6 2 6 5M17 6a2.5 2.5 0 1 0 0 5M16 15c3 0 6 1.5 6 5',
  };

  // ------------------------------------------------------------ small helpers
  function sv(tag, attrs, ...kids) {
    const e = document.createElementNS(NS, tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'text') e.textContent = v; else e.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return e;
  }
  const $ = id => document.getElementById(id);
  const plural = (n, w, pl = w + 's') => `${n.toLocaleString()} ${n === 1 ? w : pl}`;
  // What went wrong on the way to a model: errors, refusals, refusals another model answered,
  // responses Claude Code discarded (see discardedCalls), and requests that are over without a
  // response logged (cancelled, dropped, or ended while nothing was logged: `lost`).
  const modelTrouble = x => [x.errors ? plural(x.errors, 'error') : '', x.refusals ? `🚫 ${x.refusals} refused` : '',
    x.fallbacks ? `↪ ${x.fallbacks} to fallback` : '', x.discards ? `⚠ ${x.discards} discarded` : '',
    x.lost ? `∅ ${x.lost} no response` : ''].filter(Boolean);
  const troubleLines = x => (x.errors ? `\n${plural(x.errors, 'error')}` : '') + (x.refusals ? `\n${x.refusals} refused (the call ended in a refusal)` : '')
    + (x.fallbacks ? `\n${x.fallbacks} refused, then answered by another model (server-side fallback)` : '')
    + (x.discards ? `\n${x.discards} discarded (Claude Code left the response out of the conversation)` : '')
    + (x.lost ? `\n${x.lost} sent, no response logged (cancelled, dropped, or not logged): tokens and cost unknown` : '');
  const fmtBytes = n => n < 1000 ? n + ' B' : fmtTok(n) + 'B';
  const obj = v => { const o = tryJson(v); return o && typeof o === 'object' ? o : {}; };
  const norm = s => s ? stripReminders(String(s)).replace(/\s+/g, ' ').trim().toLowerCase() : '';
  const short = (s, n) => { s = oneLine(s, 1000); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const hue = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; };

  // One field of a JSON object string. Long values reach the browser cut off (the string no longer
  // parses), so fall back to reading the field's text directly.
  function field(s, key) {
    if (s == null) return null;
    const o = typeof s === 'object' ? s : tryJson(s);
    if (o && typeof o === 'object') return o[key] ?? null;
    const m = String(s).match(new RegExp('"' + key + '"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"?|-?[\\d.]+|true|false)'));
    if (!m) return null;
    let v = m[1];
    if (!v.startsWith('"')) { try { return JSON.parse(v); } catch { return v; } }
    if (v.length === 1 || !v.endsWith('"')) v += '"';
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }

  function modelShort(m) {
    let s = String(m || '').toLowerCase().replace(/\[.*?\]/g, '').replace(/^.*?claude-/, '');
    const fam = (s.match(/opus|sonnet|haiku|fable/) || [])[0];
    if (!fam) return m || 'unknown model';
    s = s.replace(fam, '').replace(/-v\d.*$/, '').replace(/-?\d{8}$/, '');
    const ver = s.split(/[-.@:]/).filter(x => /^\d{1,2}$/.test(x)).join('.');
    return fam[0].toUpperCase() + fam.slice(1) + (ver ? ' ' + ver : '');
  }
  function modelColor(m) {
    const s = String(m).toLowerCase();
    return s.includes('opus') ? 'var(--purple)' : s.includes('sonnet') ? 'var(--blue)' : s.includes('haiku') ? 'var(--green)'
      : s.includes('fable') ? 'var(--yellow)' : /^(gpt|o\d|codex)/.test(s) ? 'var(--text)' : 'var(--muted)';
  }

  // The text in a model's icon: "gpt" for OpenAI's GPT models, else the label's first letter.
  function modelMark(label) {
    const s = String(label ?? '');
    return /^gpt/i.test(s) ? 'gpt' : s[0] || '?';
  }

  function toolGroup(name, params) {
    if (name === 'mcp_tool' || String(name).startsWith('mcp__') || params.mcp_server_name) {
      const server = params.mcp_server_name || (String(name).startsWith('mcp__') ? String(name).split('__')[1] : '') || 'MCP';
      return { key: 'tool:mcp:' + server, label: server + ' (MCP)', icon: 'mcp' };
    }
    return GROUP_OF.get(name) || { key: 'tool:name:' + name, label: name || 'tool', icon: 'tool' };
  }

  // ------------------------------------------------------------ terminal commands
  // Claude Code logs the text of a terminal command, not the files it touched, so the view reads
  // the command: its redirections and the files it hands to well-known programs (cat, sed -i, tee,
  // cp, grep, curl …) or PowerShell cmdlets (Get-Content, Set-Content …). What it finds is only a
  // target named in the text: a branch that did not run or a command that failed still names it.
  // Whatever a script or program opens by itself (python x.py, make, git) is not visible.
  // Variables, globs and command substitutions are kept as written.

  // The index of the `)` closing the `(` just before src[i], skipping quoted text (src.length if none).
  function closeParen(src, i, esc) {
    let depth = 1;
    while (i < src.length) {
      const c = src[i];
      if (c === esc) i += 2;
      else if (c === "'") { const j = src.indexOf("'", i + 1); i = j < 0 ? src.length : j + 1; }
      else if (c === '"') { i++; while (i < src.length && src[i] !== '"') i += src[i] === esc ? 2 : 1; i++; }
      else if (c === '(') { depth++; i++; }
      else if (c === ')') { if (--depth === 0) return i; i++; }
      else i++;
    }
    return src.length;
  }

  // The simple commands of a command line: [{ words, redirs: [{ op, target }] }]. Quotes and
  // escapes are removed, comments and here-document bodies skipped; pipes, lists, subshells and
  // blocks only separate commands. A command substitution, quoted or not, adds the commands inside
  // it, and stays in its word as written. `ps` reads PowerShell instead of a POSIX shell: the
  // backtick escapes, a backslash is a path separator, `{ }` are script blocks.
  function shellCommands(src, ps = false) {
    const cmds = [], heredocs = [], esc = ps ? '`' : '\\';
    let cur = { words: [], redirs: [] }, word = null, redir = null;
    const endWord = () => {
      if (word == null) return;
      if (!redir) cur.words.push(word);
      else if (redir === '<<' || redir === '<<-') heredocs.push({ delim: word, tabs: redir === '<<-' });
      else if (redir !== '<<<') cur.redirs.push({ op: redir, target: word });
      word = null; redir = null;
    };
    const endCmd = () => { endWord(); redir = null; if (cur.words.length || cur.redirs.length) cmds.push(cur); cur = { words: [], redirs: [] }; };
    const n = src.length;
    // $( … ) at src[j] (also $(( … )), arithmetic, which holds no command): returns the index after it.
    const subst = j => {
      const end = closeParen(src, j + 2, esc);
      if (src[j + 2] !== '(') cmds.push(...shellCommands(src.slice(j + 2, end), ps));
      word = (word ?? '') + src.slice(j, end + 1);
      return end + 1;
    };
    // `…` at src[j] (POSIX shells only).
    const backtick = j => {
      let k = j + 1;
      while (k < n && src[k] !== '`') k += src[k] === '\\' ? 2 : 1;
      cmds.push(...shellCommands(src.slice(j + 1, k).replace(/\\([$`\\])/g, '$1'), ps));
      word = (word ?? '') + src.slice(j, k + 1);
      return k + 1;
    };
    let i = 0;
    while (i < n) {
      const c = src[i];
      if (c === esc) { if (src[i + 1] !== '\n' && src[i + 1] !== '\r') word = (word ?? '') + (src[i + 1] ?? ''); i += src[i + 1] === '\r' && src[i + 2] === '\n' ? 3 : 2; }
      else if (c === "'") {
        word ??= '';
        let j = i + 1;
        for (;;) {
          let k = src.indexOf("'", j); if (k < 0) k = n;
          word += src.slice(j, k); j = k + 1;
          if (ps && src[j] === "'") { word += "'"; j++; } else break;   // '' is a quote in PowerShell
        }
        i = j;
      } else if (c === '"') {
        word ??= '';
        let j = i + 1;
        while (j < n && src[j] !== '"') {
          if (src[j] === esc && j + 1 < n) {
            const d = src[j + 1];
            if (d === '\n') { /* line continuation */ } else if (ps || '$`"\\'.includes(d)) word += d; else word += src[j] + d;
            j += 2;
          } else if (src[j] === '$' && src[j + 1] === '(') j = subst(j);
          else if (!ps && src[j] === '`') j = backtick(j);
          else word += src[j++];
        }
        i = j + 1;
      } else if (ps && c === '@' && (src[i + 1] === '"' || src[i + 1] === "'") && /^\r?\n/.test(src.slice(i + 2, i + 4))) {
        // A here-string: a value, never a file.
        const end = src.indexOf('\n' + src[i + 1] + '@', i + 2);
        word = (word ?? '') + '@here-string'; i = end < 0 ? n : end + 3;
      } else if (c === '\n') {
        endCmd(); i++;
        for (const h of heredocs.splice(0)) {
          while (i < n) {
            let j = src.indexOf('\n', i); if (j < 0) j = n;
            const line = src.slice(i, j); i = j + 1;
            if ((h.tabs ? line.replace(/^\t+/, '') : line).trim() === h.delim) break;
          }
        }
      } else if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; }
      else if (ps && c === '<' && src[i + 1] === '#') { const j = src.indexOf('#>', i + 2); i = j < 0 ? n : j + 2; }
      else if (c === '#' && word == null) { while (i < n && src[i] !== '\n') i++; }
      else if (c === '$' && src[i + 1] === '(') i = subst(i);
      else if (!ps && c === '`') i = backtick(i);
      else if (!ps && c === '&' && src[i + 1] === '>') { endWord(); i += 2; redir = '>'; if (src[i] === '>') i++; }
      else if (';|&()'.includes(c) || ps && '{}'.includes(c)) { endCmd(); i++; }
      else if (c === '>' || c === '<' && !ps) {
        if (word != null && /^(\d+|\*)$/.test(word)) word = null; else endWord();   // the fd number of 2>file (*> in PowerShell)
        let op = c; i++;
        if (c === '<' && src[i] === '<') { op = '<<'; i++; if (src[i] === '<') { op = '<<<'; i++; } else if (src[i] === '-') { op = '<<-'; i++; } }
        else if (c === '>' && (src[i] === '>' || src[i] === '|')) { if (src[i] === '>') op = '>>'; i++; }
        else if (c === '<' && src[i] === '>') { op = '<>'; i++; }
        if (src[i] === '&') { i++; while (i < n && /[\d-]/.test(src[i])) i++; continue; }   // 2>&1: no file
        while (src[i] === ' ' || src[i] === '\t') i++;
        redir = op;
      } else { word = (word ?? '') + c; i++; }
    }
    endCmd();
    return cmds;
  }

  // Splits a program's arguments into options and operands. `spec` names the options that take a
  // value: `s` short letters, `l` long names, `two` long names with two values (jq --arg NAME V),
  // `opt` short letters whose value can only be attached (sed -i.bak). opts: [[name, value…]].
  function parseArgs(args, spec = {}) {
    const so = spec.s || '', lo = new Set((spec.l || '').split(' ')), l2 = new Set((spec.two || '').split(' '));
    const opts = [], ops = [];
    let dd = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (dd || a.length < 2 || a[0] !== '-') ops.push(a);
      else if (a === '--') dd = true;
      else if (a.startsWith('--')) {
        const eq = a.indexOf('='), name = eq < 0 ? a.slice(2) : a.slice(2, eq);
        if (eq >= 0) opts.push([name, a.slice(eq + 1)]);
        else if (l2.has(name)) { opts.push([name, args[i + 1], args[i + 2]]); i += 2; }
        else if (lo.has(name)) opts.push([name, args[++i]]);
        else opts.push([name]);
      } else {
        for (let j = 1; j < a.length; j++) {   // -abc, -n5, -o file
          const ch = a[j];
          if (so.includes(ch)) { opts.push([ch, j + 1 < a.length ? a.slice(j + 1) : args[++i]]); break; }
          if (spec.opt?.includes(ch)) { opts.push([ch, a.slice(j + 1)]); break; }
          opts.push([ch]);
        }
      }
    }
    const has = (...names) => opts.some(o => names.includes(o[0]));
    const vals = (...names) => opts.filter(o => names.includes(o[0])).map(o => o[1]).filter(v => v != null);
    return { opts, ops, has, vals };
  }

  const SH_READ = new Set('cat tac head tail less more bat wc nl od xxd hexdump strings file stat diff cmp sort uniq cut column paste comm join fold fmt rev base64 md5 md5sum shasum sha1sum sha256sum iconv plutil source .'.split(' '));
  const SH_SCRIPT = new Set('sed gsed awk gawk jq yq'.split(' '));   // first operand is a program, not a file
  const SH_GREP = new Set('grep egrep fgrep rg ag ack'.split(' '));
  const SH_LIST = new Set('find ls tree fd du mdfind locate'.split(' '));
  const SH_WRITE = new Set('tee touch mkdir rm rmdir mv truncate chmod chown'.split(' '));
  const SH_COPY = new Set('cp ln install rsync'.split(' '));   // the last operand is written, the others read
  const SH_WEB = new Set('curl wget http https xh'.split(' '));
  const SH_PREFIX = new Set('sudo env time nohup nice exec command builtin xargs timeout then do else elif if while until ! { }'.split(' '));
  const SH_SKIP = new Set('for case select function'.split(' '));
  // Options of a prefix command that take a value (xargs -I {} cat {}).
  const PREFIX_OPTS = { sudo: 'ugCDhpRrT', env: 'uCS', xargs: 'IinPLdEsa', timeout: 'sk', nice: 'n', exec: 'a', time: 'fo' };
  // The options that take a value, per program (see parseArgs).
  const GREP_OPTS = 'regexp file max-count after-context before-context context include exclude exclude-dir include-dir binary-files devices directories label exclude-from';
  const SH_OPTS = {
    sed: { s: 'efl', l: 'expression file line-length', opt: 'i' },
    awk: { s: 'fvFi', l: 'file assign field-separator include load' },
    jq: { s: 'fL', l: 'from-file indent', two: 'arg argjson slurpfile rawfile' },
    yq: { s: 'oIp', l: 'output-format input-format indent from-file' },
    sort: { s: 'okStT', l: 'output key field-separator buffer-size temporary-directory files0-from parallel compress-program random-source batch-size sort' },
    head: { s: 'nc', l: 'lines bytes' }, tail: { s: 'ncs', l: 'lines bytes sleep-interval pid' }, tac: { s: 's', l: 'separator' },
    cut: { s: 'dfcb', l: 'delimiter fields characters bytes output-delimiter' },
    bat: { s: 'lrHm', l: 'language line-range highlight-line style theme map-syntax tabs wrap terminal-width color decorations paging pager' },
    wc: { l: 'files0-from' }, nl: { s: 'bdfhilnsvw' }, od: { s: 'AjNtw', l: 'address-radix skip-bytes read-bytes format width' },
    xxd: { s: 'lscgon' }, hexdump: { s: 'efns' }, strings: { s: 'nt' }, stat: { s: 'fct', l: 'format printf' }, file: { s: 'mfF' },
    diff: { s: 'UCxXILFD', l: 'unified context exclude exclude-from ignore-matching-lines label from-file to-file show-function-line ifdef' },
    cmp: { s: 'in' }, uniq: { s: 'fsw', l: 'skip-fields skip-chars check-chars group' }, column: { s: 'sc' }, paste: { s: 'd' },
    join: { s: 'tjoe12av' }, fold: { s: 'w' }, fmt: { s: 'wp' }, base64: { s: 'wbo' }, md5: { s: 's' }, shasum: { s: 'a' },
    iconv: { s: 'fto', l: 'from-code to-code output' },
    grep: { s: 'efmABCdD', l: GREP_OPTS },
    rg: { s: 'efmABCgtTjMErd', l: GREP_OPTS + ' glob iglob type type-not threads max-columns encoding replace max-depth max-filesize type-add pre ignore-file sort sortr' },
    ag: { s: 'ABCGgm', l: 'after before context ignore ignore-dir file-search-regex max-count depth' },
    ack: { s: 'ABCm', l: 'after-context before-context context type max-count ignore-dir ignore-file' },
    fd: { s: 'etEdxXSjc', l: 'extension type exclude max-depth min-depth exact-depth exec exec-batch size changed-within changed-before owner base-directory search-path color threads max-results ignore-file path-separator' },
    ls: { s: 'IwT', l: 'color sort time-style format hide ignore width' }, tree: { s: 'LIPo', l: 'filelimit sort' },
    du: { s: 'dBtX', l: 'max-depth exclude block-size threshold' },
    touch: { s: 'trd', l: 'reference date' }, mkdir: { s: 'm', l: 'mode' }, truncate: { s: 'sr', l: 'size reference' },
    chmod: { l: 'reference' }, chown: { l: 'reference from' },
    mv: { s: 'tS', l: 'target-directory suffix' }, cp: { s: 'tS', l: 'target-directory suffix' }, ln: { s: 'tS', l: 'target-directory suffix' },
    install: { s: 'tSmogC', l: 'target-directory suffix mode owner group' },
    rsync: { s: 'eBfT', l: 'rsh exclude include exclude-from include-from filter files-from rsync-path timeout chmod chown log-file partial-dir temp-dir backup-dir compare-dest link-dest copy-dest password-file port bwlimit' },
    curl: { s: 'odHXAbceFTKmrwxECuUYyzQPtD', l: 'output data data-binary data-raw data-urlencode data-ascii json header request user-agent cookie cookie-jar referer form form-string upload-file config max-time range write-out proxy cert continue-at user url connect-timeout retry retry-delay retry-max-time dump-header cacert capath key key-type cert-type resolve connect-to interface output-dir limit-rate max-filesize oauth2-bearer proxy-user stderr trace trace-ascii unix-socket aws-sigv4 variable libcurl' },
    wget: { s: 'OoaiPUtTeQwlAR', l: 'output-document output-file append-output input-file directory-prefix user-agent tries timeout header post-data post-file body-file body-data load-cookies save-cookies execute quota wait level accept reject user password method' },
    http: { s: 'aoA', l: 'auth output auth-type session session-read-only verify cert cert-key timeout' },
  };
  for (const [alias, of] of [['gsed', 'sed'], ['gawk', 'awk'], ['egrep', 'grep'], ['fgrep', 'grep'], ['https', 'http'], ['xh', 'http'],
    ['md5sum', 'md5'], ['sha1sum', 'md5'], ['sha256sum', 'md5'], ['less', 'cat'], ['more', 'cat']]) SH_OPTS[alias] ||= SH_OPTS[of];
  const isDev = f => /^\/dev\//.test(f);

  // What one simple command does to files, added to fx. `name` is the program's base name.
  function programEffects(name, args, fx) {
    const add = (set, list) => { for (const f of list) if (f != null && f !== '' && f !== '-' && f !== '{}' && !isDev(f)) set.add(f); };   // {}: xargs -I {}
    if (name === 'find') {   // find [PATH…] EXPRESSION
      let end = args.findIndex(a => /^[-!(]/.test(a));
      if (end < 0) end = args.length;
      const paths = args.slice(0, end);
      if (paths.length) add(fx.search, paths); else fx.search.add('.');
      const out = args.findIndex(a => /^-f(print|print0|printf|ls)$/.test(a));   // find … -fprint FILE
      if (out >= 0) add(fx.write, [args[out + 1]]);
      return;
    }
    if (name === 'plutil') {   // plutil's options are whole words: -convert xml1 -o out.plist in.plist
      const counts = { convert: 1, o: 1, e: 1, extract: 2, insert: 1, replace: 1, remove: 1, r: 0, s: 0, p: 0, lint: 0, help: 0 };
      const ops = [];
      for (let i = 0; i < args.length; i++) {
        const m = /^-(\w+)$/.exec(args[i]);
        if (!m) { ops.push(args[i]); continue; }
        if (m[1] === 'o') add(fx.write, [args[i + 1]]);
        i += counts[m[1]] ?? 0;
      }
      add(fx.read, ops);
      return;
    }
    if (name === 'jq') {   // after --args / --jsonargs the operands are values, not files
      const k = args.findIndex(a => a === '--args' || a === '--jsonargs');
      if (k >= 0) args = args.slice(0, k);
    }
    const p = parseArgs(args, SH_OPTS[name]);
    let { ops } = p;
    const { has, vals } = p;
    if (name === 'head' || name === 'tail') ops = ops.filter(a => !/^[+-]?\d+$/.test(a));
    if (SH_SCRIPT.has(name)) {
      if (name === 'yq' && /^(e|eval|ea|eval-all)$/.test(ops[0] || '')) ops = ops.slice(1);
      let fromFile, inPlace = false;
      if (name === 'sed' || name === 'gsed') {
        fromFile = vals('f', 'file'); inPlace = has('i', 'in-place');
        ops = ops.filter(a => a !== '');   // '' : the backup suffix of macOS sed -i ''
        if (!has('e', 'expression') && !fromFile.length) ops = ops.slice(1);
      } else if (name === 'awk' || name === 'gawk') {
        fromFile = vals('f', 'file'); inPlace = vals('i', 'include').includes('inplace');
        ops = (fromFile.length ? ops : ops.slice(1)).filter(a => !/^[A-Za-z_]\w*=/.test(a));   // var=value operands
      } else if (name === 'jq') {
        fromFile = vals('f', 'from-file');
        add(fx.read, p.opts.filter(o => o[0] === 'slurpfile' || o[0] === 'rawfile').map(o => o[2]));
        ops = fromFile.length ? ops : ops.slice(1);
      } else {   // yq
        fromFile = vals('from-file'); inPlace = has('i', 'inplace');
        ops = fromFile.length ? ops : ops.slice(1);
      }
      add(fx.read, fromFile);
      add(inPlace ? fx.write : fx.read, ops);
    } else if (SH_GREP.has(name)) {
      add(fx.read, vals('f', 'file').filter(() => name !== 'ag'));   // a file of patterns
      const files = ops.slice(has('e', 'f', 'regexp', 'file', 'files') ? 0 : 1);
      if (files.length) add(fx.search, files);
      else if (!/grep$/.test(name) || has('r', 'R', 'recursive', 'dereference-recursive')) fx.search.add('.');
    } else if (SH_LIST.has(name)) {
      const paths = name === 'fd' ? [...ops.slice(1), ...vals('base-directory', 'search-path')] : ops;   // fd PATTERN [PATH…]
      if (paths.length) add(fx.search, paths); else fx.search.add('.');
      if (name === 'tree') add(fx.write, vals('o'));
    } else if (SH_WRITE.has(name)) {
      if (name === 'chmod' || name === 'chown') add(fx.write, has('reference') ? ops : ops.slice(1));
      else add(fx.write, ops);
      add(fx.write, vals('t', 'target-directory').filter(() => name === 'mv'));
      add(fx.read, vals('r', 'reference').filter(() => name === 'touch' || name === 'truncate'));
    } else if (SH_COPY.has(name)) {
      const dir = vals('t', 'target-directory');
      if (dir.length) { add(fx.read, ops); add(fx.write, dir); }
      else if (ops.length) { add(fx.read, ops.slice(0, -1)); add(fx.write, [ops[ops.length - 1]]); }
    } else if (SH_WEB.has(name)) {
      const urls = [...vals('url'), ...ops];
      const url = urls.find(a => /^https?:\/\//.test(a)) || urls.find(a => !/^[A-Z]+$/.test(a));   // httpie: [METHOD] URL
      if (url != null) fx.web.add(url);
      if (name === 'wget') {
        add(fx.write, vals('O', 'output-document', 'o', 'output-file', 'a', 'append-output', 'save-cookies'));
        add(fx.read, vals('i', 'input-file', 'post-file', 'body-file', 'load-cookies'));
      } else if (name === 'curl') {
        add(fx.write, vals('o', 'output', 'c', 'cookie-jar', 'D', 'dump-header', 'stderr', 'trace', 'trace-ascii', 'libcurl'));
        add(fx.read, vals('T', 'upload-file', 'K', 'config'));
        add(fx.read, vals('d', 'data', 'data-binary', 'data-ascii', 'json').map(v => /^@(.+)/.exec(v)?.[1]));   // -d @file
        add(fx.read, vals('data-urlencode').map(v => /^[^=]*@(.+)/.exec(v)?.[1]));   // [name]@file
        add(fx.read, vals('F', 'form').map(v => /=[@<]([^;]+)/.exec(v)?.[1]));
      } else add(fx.write, vals('o', 'output'));
    } else if (SH_READ.has(name)) {
      if (name === 'uniq' || name === 'xxd') { add(fx.read, ops.slice(0, 1)); add(fx.write, ops.slice(1, 2)); }   // [INPUT [OUTPUT]]
      else add(fx.read, ops);
      add(fx.read, vals('files0-from', 'from-file', 'to-file'));
      if (name === 'sort' || name === 'iconv' || name === 'base64') add(fx.write, vals('o', 'output'));
    }
  }

  // PowerShell cmdlets and their usual aliases: their positional parameters in order, and what
  // each path parameter does (read, write, search or web).
  const PS_CMDLETS = new Map();
  for (const [names, pos, roles] of [
    ['get-content gc type cat import-csv ipcsv import-clixml get-filehash', ['path'], { path: 'read', literalpath: 'read' }],
    ['set-content sc add-content ac', ['path', 'value'], { path: 'write', literalpath: 'write' }],
    ['out-file', ['filepath', 'encoding'], { filepath: 'write', literalpath: 'write' }],
    ['tee-object tee', ['filepath'], { filepath: 'write', literalpath: 'write' }],
    ['export-csv epcsv export-clixml', ['path'], { path: 'write', literalpath: 'write' }],
    ['new-item ni mkdir md', ['path'], { path: 'write', name: 'write' }],
    ['remove-item rm del erase ri rd rmdir clear-content clc', ['path'], { path: 'write', literalpath: 'write' }],
    ['copy-item cp copy cpi', ['path', 'destination'], { path: 'read', literalpath: 'read', destination: 'write' }],
    ['move-item mv move mi', ['path', 'destination'], { path: 'write', literalpath: 'write', destination: 'write' }],
    ['rename-item ren rni', ['path', 'newname'], { path: 'write', literalpath: 'write', newname: 'write' }],
    ['select-string sls', ['pattern', 'path'], { path: 'search', literalpath: 'search' }],
    ['get-childitem gci ls dir', ['path', 'filter'], { path: 'search', literalpath: 'search' }],
    ['invoke-webrequest iwr invoke-restmethod irm curl wget', ['uri'], { uri: 'web', outfile: 'write', infile: 'read' }],
    ['expand-archive compress-archive', ['path', 'destinationpath'], { path: 'read', literalpath: 'read', destinationpath: 'write' }],
  ]) for (const nm of names.split(' ')) PS_CMDLETS.set(nm, { pos, roles });
  // Named parameters that take a value; any other -Name is a switch (-Recurse, -Force, -Raw).
  const PS_VALUE = new Set(('path literalpath destination filepath outfile infile value encoding filter include exclude pattern uri method headers body '
    + 'itemtype name newname delimiter tail totalcount head first last depth inputobject width contenttype destinationpath compressionlevel '
    + 'algorithm stream readcount credential useragent timeoutsec property culture context').split(' '));
  const PS_ALIAS = { lp: 'literalpath', pspath: 'literalpath', fullname: 'path', dest: 'destination', url: 'uri' };
  // Unix-named aliases also name native programs (pwsh on macOS and Linux runs the program);
  // without PowerShell-style parameters (-Path, -Recurse) they are read as the program.
  const PS_UNIX = new Set('cat ls cp mv rm rmdir mkdir tee curl wget sort'.split(' '));

  function cmdletEffects(name, args, fx) {
    const def = PS_CMDLETS.get(name);
    const add = (role, v) => {
      if (v == null || !role) return;
      for (const f of String(v).split(',').map(s => s.trim())) {
        if (f && f !== '-' && !/^\$null$/i.test(f) && !isDev(f)) fx[role].add(f);
      }
    };
    // A list given as a, b or a ,b arrives as several words: join them back.
    const words = [];
    for (const a of args) {
      if (words.length && (words[words.length - 1].endsWith(',') || a.startsWith(','))) words[words.length - 1] += a;
      else words.push(a);
    }
    const named = new Map(), pos = [];
    for (let i = 0; i < words.length; i++) {
      const m = /^-([A-Za-z][\w-]*)(?::(.*))?$/.exec(words[i]);
      if (!m) { pos.push(words[i]); continue; }
      let p = m[1].toLowerCase();
      p = PS_ALIAS[p] || p;
      if (!PS_VALUE.has(p) && !def.roles[p] && p.length >= 3) {   // an abbreviation of a path parameter
        const full = Object.keys(def.roles).filter(r => r.startsWith(p));
        if (full.length === 1) p = full[0];
      }
      if (m[2] != null) named.set(p, m[2]);
      else if (PS_VALUE.has(p) || def.roles[p]) named.set(p, words[++i]);
    }
    const free = def.pos.filter(p => !named.has(p));
    pos.forEach((v, k) => { if (free[k] && !named.has(free[k])) named.set(free[k], v); });
    if (name.startsWith('new-item') || name === 'ni' || name === 'mkdir' || name === 'md') {
      const dir = named.get('path'), nm = named.get('name');
      add('write', nm != null ? (dir ? String(dir).replace(/[\\/]$/, '') + '/' : '') + nm : dir);
      return;
    }
    for (const [p, v] of named) add(def.roles[p], v);
    if (def.roles.path === 'search' && name !== 'select-string' && name !== 'sls' && !named.has('path') && !named.has('literalpath')) fx.search.add('.');
  }

  // What one command line does to files: { read, write, search, web }, each a Set of the file names
  // it names ('.' when it searches the current folder without naming one).
  function shellEffects(cmdline, ps = false) {
    const fx = { read: new Set(), write: new Set(), search: new Set(), web: new Set() };
    for (const { words, redirs } of shellCommands(String(cmdline || ''), ps)) {
      for (const r of redirs) {
        if (!r.target || isDev(r.target) || ps && /^\$null$/i.test(r.target)) continue;
        (r.op === '<' ? fx.read : fx.write).add(r.target);
      }
      let k = 0;
      while (k < words.length) {
        const w = words[k];
        if (/^[A-Za-z_]\w*=/.test(w) && !ps) { k++; continue; }
        if (!SH_PREFIX.has(w) || ps) break;
        k++;
        const so = PREFIX_OPTS[w] || '';
        while (k < words.length && /^-./.test(words[k])) { const o = words[k++]; if (o.length === 2 && so.includes(o[1])) k++; }
        if (w === 'timeout' && k < words.length) k++;   // the duration
      }
      if (k >= words.length) continue;
      const args = words.slice(k + 1);
      if (ps) {
        let nm = words[k].split('\\').pop().toLowerCase();
        if (nm.endsWith('.exe')) nm = nm.slice(0, -4);
        if (PS_CMDLETS.has(nm) && (!PS_UNIX.has(nm) || args.some(a => /^-[A-Z][a-z]/.test(a)))) { cmdletEffects(nm, args, fx); continue; }
        programEffects(nm.split('/').pop(), args, fx);
        continue;
      }
      const name = words[k].split('/').pop();
      if (!SH_SKIP.has(name)) programEffects(name, args, fx);
    }
    return fx;
  }

  // ------------------------------------------------------------ trace spans
  const API_DONE = new Set(['api_request', 'api_error', 'api_refusal', 'api_retries_exhausted']);
  const truthy = v => v === true || String(v) === 'true';
  const spanFailed = sp => { const c = sp?.span?.status?.code; return c === 2 || c === 'STATUS_CODE_ERROR'; };

  // A span may write a subagent's id with a label after the leading `a` (`acompact-3f2c1b4d5e6f7a80`
  // for the event id `a3f2c1b4d5e6f7a80`), so every id is reduced to the plain form: one agent,
  // one icon, whichever export recorded the call.
  // No capture here shows the labeled form, and the release that logs it is not known. Claude Code
  // 2.1.340 wrote the plain id on both spans and logs for a subagent, and no agent id at all for
  // /compact in print mode. Kept for releases or cases not yet checked (auto-compaction, other
  // forked agents) and for captures that may hold the labeled form.
  const LABELED_AGENT = /^a[a-z_][\w-]*?-([0-9a-f]{8,})$/i;
  const canonAgent = id => {
    if (id == null || id === '') return id;
    const m = LABELED_AGENT.exec(String(id));
    return m ? 'a' + m[1] : id;
  };
  const canonEvent = e => {
    const a = e.attrs;
    if (!a) return e;
    const id = canonAgent(a.agent_id), pid = canonAgent(a.parent_agent_id);
    if (id === a.agent_id && pid === a.parent_agent_id) return e;
    const attrs = { ...a };
    if (a.agent_id != null) attrs.agent_id = id;
    if (a.parent_agent_id != null) attrs.parent_agent_id = pid;
    return { ...e, attrs };
  };

  // The graph is built from log events. A trace span stands in for the log event it duplicates
  // (a model call, a tool call, a prompt) when no log event records that call, so sessions whose
  // only record of a call is a span still show it.
  function graphEvents(all) {
    return rawGraphEvents(all).map(canonEvent);
  }
  function rawGraphEvents(all) {
    const logs = [], spans = [];
    for (const e of all) if (e.kind === 'span') spans.push(e); else if (e.kind === 'log') logs.push(e);
    if (!spans.length) return logs;
    // A tool call's log events: its decision (tool_use_id -> the decision log) and whether a
    // tool_result was logged. The span supplies whichever of the two is missing.
    const rqs = new Set(), decided = new Map(), resulted = new Set(), prompts = new Set();
    let promptLogs = false;
    for (const e of logs) {
      const a = e.attrs || {};
      if (API_DONE.has(e.name)) { if (a.request_id) rqs.add(a.request_id); if (a.client_request_id) rqs.add(a.client_request_id); }
      else if (e.name === 'tool_decision') { if (a.tool_use_id) decided.set(a.tool_use_id, e); }
      else if (e.name === 'tool_result') { if (a.tool_use_id) resulted.add(a.tool_use_id); }
      else if (e.name === 'user_prompt') { promptLogs = true; if (a['prompt.id']) prompts.add(a['prompt.id']); }
    }
    const kids = new Map(), execs = new Map();
    for (const sp of spans) {
      const p = sp.span?.parent_span_id;
      if (p) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(sp); }
      if (sp.name === 'claude_code.tool.execution' && sp.attrs?.tool_use_id) execs.set(sp.attrs.tool_use_id, sp);
    }
    const out = logs.slice();
    // `truncated` and `has_payload` stay, so the full span can still be fetched (fetchFull).
    const add = (sp, name, ts, attrs) => out.push({ id: sp.id, kind: 'log', name, ts_ms: ts, attrs, fromSpan: true, truncated: sp.truncated, has_payload: sp.has_payload });
    for (const sp of spans) {
      const a = sp.attrs || {}, end = sp.end_ts_ms ?? sp.ts_ms;
      if (sp.name === 'claude_code.llm_request') {
        if ((a.request_id && rqs.has(a.request_id)) || (a.client_request_id && rqs.has(a.client_request_id))) continue;
        const failed = a.success != null ? !truthy(a.success) : (spanFailed(sp) || a.error != null);
        add(sp, failed ? 'api_error' : 'api_request', end, a);
      } else if (sp.name === 'claude_code.tool' && a.tool_use_id && !resulted.has(a.tool_use_id)) {
        // A logged result settles the call. Without one, the ended span still carries the
        // outcome, also when the decision itself was logged (the decision log then wins).
        const ch = kids.get(sp.span?.span_id) || [];
        const ex = ch.find(k => k.name === 'claude_code.tool.execution') || execs.get(a.tool_use_id);
        const bl = ch.find(k => k.name === 'claude_code.tool.blocked_on_user');
        const params = {};
        for (const k of ['full_command', 'file_path', 'skill_name', 'subagent_type']) if (a[k] != null) params[k] = a[k];
        const base = { ...a, tool_parameters: JSON.stringify(params) };
        const dl = decided.get(a.tool_use_id);
        const rejected = dl ? dl.attrs.decision === 'reject' : !!(bl?.attrs?.decision && bl.attrs.decision !== 'accept');
        if (!dl) add(sp, 'tool_decision', sp.ts_ms, { ...base, decision: rejected ? 'reject' : 'accept' });
        if (!rejected) {
          const ea = ex?.attrs || {};
          const ok = ea.success != null ? truthy(ea.success) : !(spanFailed(ex || sp) || ea.error);
          // The logged decision has the full tool_parameters; the span's subset must not replace them.
          add(sp, 'tool_result', end, { ...(dl ? a : base), success: ok, duration_ms: ea.duration_ms ?? a.duration_ms, error: ea.error });
        }
      } else if (sp.name === 'claude_code.interaction') {
        const pid = a['prompt.id'];
        if (pid ? prompts.has(pid) : promptLogs) continue;
        add(sp, 'user_prompt', sp.ts_ms, { ...a, prompt: a.user_prompt, prompt_length: a.user_prompt_length });
      }
    }
    return out.sort((x, y) => x.ts_ms - y.ts_ms);
  }

  // The latest calls of an arrow, one per line, for its tooltip.
  function callLines(list, max = 12) {
    if (!list.length) return '';
    const lines = list.slice(-max).reverse().map(c => {
      const st = c.rejected ? ' ✗ rejected' : c.running ? ' ⏳' : c.result || c.end ? (c.ok ? '' : ' ✗ ' + failure(c)) : ' · no result seen';
      const args = oneLine(toolParamsPreview(c.a), 70), bg = bgNote(c);
      return `${fmtTime(c.ts)} ${c.label}${st}${bg ? ` (${bg})` : ''}${args ? ': ' + args : ''}`;
    });
    return `\n\n${list.length > max ? `Latest ${max} of ${list.length}` : 'Calls'} (click the icon for details):\n` + lines.join('\n');
  }

  // How a terminal arrow names what a command's text points at. These are targets, not facts:
  // the text says nothing about whether the command got that far.
  const SHELL_KIND = {
    read: { label: 'read target', what: 'file to read' },
    write: { label: 'write target', what: 'file to write' },
    search: { label: 'search target', what: 'place to search' },
    web: { label: 'URL target', what: 'URL to fetch' },
  };
  const shellStatus = c => c.running ? ' ⏳' : c.result ? (c.ok ? ' ✓' : ' ✗') : ' ·';

  // The text of a terminal command. Long values reach the browser cut off (the websocket sends a
  // preview), so a command that was cut is read from its stored event, fetched once; until it
  // arrives the command is left out rather than read from the preview.
  const fullEvs = new Map();   // event id -> { p: the fetch, attrs: its attributes, null while fetching, false if it failed }
  let fullVer = 0;
  // The attributes of a cut-off event, fetched once; null until they arrive, false if the fetch failed.
  function fullAttrs(e) {
    let f = fullEvs.get(e.id);
    // A new snapshot (S.full cleared) may reuse ids for other events: fetch again.
    if (!f || (S.full.get(e.id) !== f.p && f.attrs !== null)) {
      const p = fetchFull(e);
      f = { p, attrs: null };
      fullEvs.set(e.id, f);
      p.then(full => {
        f.attrs = full.attrs?.['inspector.fetch_error'] ? false : (full.attrs || {});
        fullVer++;
        scheduleRender();
      });
    }
    return f.attrs;
  }
  const cmdOf = a => field(a.tool_parameters, 'full_command') ?? field(a.tool_input, 'command') ?? a.full_command ?? null;
  function terminalCommand(c) {
    const preview = cmdOf(c.a);
    const cut = [c.decision, c.result].filter(e => e?.truncated);
    if (!cut.length || (preview != null && !String(preview).endsWith('…'))) return preview;
    let best = null, waiting = false;
    for (const e of cut) {
      const fa = fullAttrs(e), v = fa ? cmdOf(fa) : null;
      if (fa === null) waiting = true;
      else if (v != null && (best == null || String(v).length > best.length)) best = String(v);
    }
    return best ?? (waiting ? null : preview);
  }

  // ------------------------------------------------------------ background tasks
  // Some tool calls start work that goes on after the call returns: Monitor always, a terminal
  // command with run_in_background. The call's result only says the task started. When the task
  // ends, Claude Code hands the agent a <task-notification> naming the call's tool_use_id. It logs
  // it as a user_prompt when the notification starts a turn of its own. One that arrives while the
  // agent is working reaches it only in its next request, and only the request body tells: the
  // server lists it in the body's summary (task_notices; seen in Claude Code 2.1.339). A Monitor
  // may also notify while it still runs (one per event it streams).

  // Whether a notification's status says the task is over (completed, failed, killed …).
  const endStatus = status => !!status && !/^(running|pending|queued|started|in[_ ]progress)$/i.test(status);
  // The notification a prompt carries: { toolUseId, taskId, status, summary, end }, or null for an
  // ordinary prompt. Only the start of a long prompt reaches the browser, so a field cut off is null.
  function taskNotice(prompt) {
    const s = String(prompt ?? '').trimStart();
    if (!s.startsWith('<task-notification>')) return null;
    const tag = (t, cut = false) => {
      const m = s.match(new RegExp(`<${t}>([^<]*)(</${t}>)?`));
      return m && (m[2] || cut) ? m[1].replace(/…$/, '').trim() : null;
    };
    const status = tag('status');
    return { toolUseId: tag('tool-use-id'), taskId: tag('task-id'), status, summary: tag('summary', true), end: endStatus(status) };
  }
  // The notifications a request body hands its agent, in taskNotice's terms: [] for any other
  // event, and for a body summarized before the server listed them.
  function bodyNotices(e) {
    const list = e?.name === 'api_request_body' ? e.summary?.task_notices : null;
    if (!Array.isArray(list)) return [];
    const str = v => typeof v === 'string' && v ? v : null;
    return list.filter(n => str(n?.tool_use_id)).map(n => ({ toolUseId: n.tool_use_id, taskId: str(n.task_id),
      status: str(n.status), summary: str(n.summary), end: endStatus(str(n.status)) }));
  }
  // A task the agent stops itself (TaskStop, naming its task id) gets no notification (seen in
  // Claude Code 2.1.340). Only the launch's result tells a task's id: the server lists the ids a
  // request's tool results name as started (task_launches). The tasks a request body lists:
  // [{ toolUseId, taskId }], [] for any other event and for a body summarized before the server did.
  function bodyLaunches(e) {
    const list = e?.name === 'api_request_body' ? e.summary?.task_launches : null;
    if (!Array.isArray(list)) return [];
    const str = v => typeof v === 'string' && v ? v : null;
    return list.filter(n => str(n?.tool_use_id) && str(n?.task_id)).map(n => ({ toolUseId: n.tool_use_id, taskId: n.task_id }));
  }

  // ------------------------------------------------------------ messages from agents
  // A message another agent sent this one reaches it as a user_prompt that is not yours:
  // <agent-message from="<agent id>">…</agent-message>. Seen in Claude Code 2.1.337, where a subagent
  // ends by calling SubagentHandback with its report, which reaches the parent this way (framed by a
  // "[Subagent hand-back] … The report follows:" note, the report indented). Older versions return
  // the report as the Agent call's result and log neither, so nothing here is needed to read them.
  const HANDBACK_TOOLS = new Set(['SubagentHandback']);
  const HANDBACK_FRAME = /^\[Subagent hand-back\][\s\S]*?report follows:[^\n]*\n/i;
  // The message a prompt carries: { from, text } (from: the sender's agent id, or null), or null
  // for an ordinary prompt. Only the start of a long prompt reaches the browser: text keeps what arrived.
  function agentMessage(prompt) {
    const s = String(prompt ?? '').trimStart();
    const open = s.match(/^<agent-message(?=[\s>])([^>]*)(>|$)/);
    if (!open) return null;
    const from = open[2] ? open[1].match(/\bfrom\s*=\s*(["'])([^"']*)\1/)?.[2] || null : null;
    let text = open[2] ? s.slice(open[0].length) : '';
    text = text.replace(/\s*<\/agent-message>\s*$/, '').replace(/^\n/, '');
    if (HANDBACK_FRAME.test(text)) {
      const lines = text.replace(HANDBACK_FRAME, '').split('\n');
      // The report's lines are indented by the frame (two spaces): take that indent off again.
      const ind = Math.min(...lines.filter(l => l.trim()).map(l => l.match(/^ */)[0].length));
      text = lines.map(l => l.slice(Number.isFinite(ind) ? ind : 0)).join('\n');
    }
    return { from: from && canonAgent(from), text: text.trim() };
  }

  // One field of a call's input, which sits on its tool_result. When the browser got the input cut
  // off before the field's value ended, the full event is read (fetched once): undefined until it
  // arrives, null if the fetch failed or the field is absent.
  function inputField(c, key) {
    const ti = c.result?.attrs?.tool_input;
    if (ti == null || typeof ti === 'object' || !c.result.truncated || !String(ti).endsWith('…')) return field(ti, key);
    const whole = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|-?[\\d.]+|true|false|null)\\s*[,}]`);
    if (whole.test(ti)) return field(ti, key);
    const fa = fullAttrs(c.result);
    return fa === null ? undefined : fa ? field(fa.tool_input, key) : null;
  }
  // Whether a call's input asks to run it in the background. Only a terminal tool can.
  function launchedInBackground(c) {
    if (c.name === 'Monitor') return true;
    return GROUP_OF.get(c.name)?.key === 'tool:terminal' && truthy(inputField(c, 'run_in_background'));
  }
  // Why a call that did not go well failed: its error, or the end status of its background task.
  const failure = c => (c.end && (!c.result || truthy(c.result.attrs.success)) ? c.end.status : c.a.error_type) || 'failed';
  // A background task's own state, after the call's: how long it ran, or that it still runs.
  const bgNote = c => !c.bg ? '' : c.running ? 'running in the background'
    : c.end ? `background task ${c.end.status} after ${fmtDur(c.end.e.ts_ms - c.ts)}`
    : 'background task, no end notification seen';

  // ------------------------------------------------------------ session end
  // Claude Code logs no end of a session, but /exit (or its alias /quit, logged as typed) is a
  // user_prompt naming the built-in command. So is /clear, after which the conversation goes on
  // under a new session id: the cleared session logs nothing more. The session ended there unless
  // a log came after it: /restart and resuming the session log their start-up events again. Spans
  // don't count: the exit's own claude_code.interaction span can start just after its prompt.
  // Logs are ordered as the list orders them, by (ts_ms, seq, id): logs of one millisecond keep
  // the order Claude Code gave them (event.sequence).
  // Returns the time of the exit, or null while the session has not exited.
  const EXIT_COMMANDS = new Set(['exit', 'quit', 'clear']);
  const logAfter = (a, b) => a.ts_ms - b.ts_ms || (a.seq ?? 0) - (b.seq ?? 0) || a.id - b.id;
  function exitedAt(events) {
    let last = null;
    for (const e of events) if (e.kind === 'log' && (last == null || logAfter(e, last) > 0)) last = e;
    const a = last?.attrs || {};
    return last?.name === 'user_prompt' && EXIT_COMMANDS.has(a.command_name) && (a.command_source ?? 'builtin') === 'builtin'
      ? last.ts_ms : null;
  }

  // ------------------------------------------------------------ model calls without an end
  // Where a request stands in its agent's conversation: the assistant message a "continue"
  // request builds on, or else how many messages a full request sends. Calls running in
  // parallel stand at the same place; the agent's next call stands further on.
  const convPos = s => s?.previous_message_id ? 'm:' + s.previous_message_id : s?.n_messages != null ? 'n:' + s.n_messages : null;

  // Calls whose end was never logged, but whose agent has moved past them: the same agent, for
  // the same query source, has ended a call sent later from another place in the conversation.
  // Calls in parallel (same place) and calls sent at the same instant never end each other.
  // items: { id, ts, who, qsrc, pos (convPos), ended }. Returns the ids of the calls that are over.
  function supersededCalls(items) {
    const over = new Set(), groups = new Map();
    for (const c of items) {
      if (c.pos == null) continue;
      const k = c.who + '|' + (c.qsrc || '');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(c);
    }
    for (const list of groups.values()) {
      list.sort((x, y) => y.ts - x.ts);   // newest first
      // Places of the ended calls sent later than the current one; two distinct ones are enough,
      // since every place differs from at least one of them.
      const later = new Set();
      for (let i = 0; i < list.length;) {
        let j = i;
        while (j < list.length && list[j].ts === list[i].ts) j++;
        const now = list.slice(i, j);
        for (const c of now) if (!c.ended && [...later].some(p => p !== c.pos)) over.add(c.id);
        for (const c of now) if (c.ended && later.size < 2) later.add(c.pos);
        i = j;
      }
    }
    return over;
  }

  // A prompt suggestion drafts the user's next prompt in the background. Claude Code drops it,
  // logging nothing, once the user sends a prompt of their own: a suggestion without an end is
  // over once a user prompt is logged after it was sent.
  // items: { id, ts, qsrc, ended }; prompts: the user prompts' times. Returns the ids that are over.
  function dismissedSuggestions(items, prompts) {
    let last = -Infinity;
    for (const t of prompts) if (t > last) last = t;
    return new Set(items.filter(c => c.qsrc === 'prompt_suggestion' && !c.ended && last > c.ts).map(c => c.id));
  }

  // A request you cancel (Esc) before its reply arrives leaves no trace: Claude Code withdraws it
  // and logs no api_request, api_error, response body or span for it, and its transcript records
  // no interruption either (seen in Claude Code 2.1.340). When you then send a prompt, the main
  // loop sends its next request. That loop runs one request at a time, and a request that ends
  // logs its end before the next one goes out, so a main-session call without an end is over
  // once, after it was sent, a prompt of yours was logged and the same agent then sent another
  // request for the same query source. Parallel calls with no prompt of yours in between stay in
  // flight (supersededCalls decides those); subagents get no prompts of yours; Codex has its own
  // rule (Codex.interrupted).
  // Times are compared in log order when both are logs: (ts_ms, event.sequence, id), so a request
  // logged just before your prompt in the same millisecond was sent before it. A span's time (a
  // plain number) has no sequence: a prompt in the call's own millisecond counts as before the call,
  // and a request in the prompt's millisecond as after the prompt.
  // items: { id, ts, sent?, who, qsrc, ended, main } (sent: the request body's log order; main: a
  // call of Claude Code's main session); prompts: your prompts' times (userPromptTimes), each a
  // triple or a plain number. Returns the ids of the calls that are over.
  const comesAfter = (a, b, tie) => {
    if (Array.isArray(a) && Array.isArray(b)) return logOrder(a, b) > 0;
    const d = [].concat(a)[0] - [].concat(b)[0];
    return d > 0 || (d === 0 && tie);
  };
  function cancelledCalls(items, prompts) {
    const latest = new Map(), over = new Set();
    const key = c => c.who + '|' + (c.qsrc || ''), at = c => c.sent ?? c.ts;
    for (const c of items) {
      if (!c.main) continue;
      const last = latest.get(key(c));
      if (last == null || comesAfter(at(c), last, false)) latest.set(key(c), at(c));
    }
    for (const c of items) {
      if (!c.main || c.ended) continue;
      const last = latest.get(key(c));
      if (prompts.some(p => comesAfter(p, at(c), false) && comesAfter(last, p, true))) over.add(c.id);
    }
    return over;
  }
  // A request Claude Code sent again by itself. When a response stream fails before anything
  // usable arrived (cut off before any content or inside a lone tool call, or ended by an error
  // event after only thinking), Claude Code logs nothing for the attempt: no api_request,
  // api_error or response body. After a short wait it sends the identical request again, and the
  // retry's cost_usd includes the failed attempts' (seen in Claude Code 2.1.340, alike on the
  // Anthropic API, Vertex and Foundry). A call with no end is over once the same agent sent the
  // identical request (same fingerprint: model, system prompt, tools and messages) for the same
  // query source later. This is told apart before cancelledCalls and supersededCalls, which
  // would otherwise word it as cancelled or overtaken. For a call of the main session, a prompt
  // of yours logged in between means something else: you cancelled the call (Claude Code then
  // withdraws it) and sent the same prompt again, so the next request can be identical.
  // items: { id, ts, sent?, who, qsrc, fp (fingerprint), ended, main }; prompts as for
  // cancelledCalls. Returns the ids of the calls that are over.
  function retriedCalls(items, prompts = []) {
    const over = new Set(), byReq = new Map(), at = c => c.sent ?? c.ts;
    for (const c of items) {
      if (!c.fp) continue;
      const k = [c.who, c.qsrc || '', c.fp].join('|');
      if (!byReq.has(k)) byReq.set(k, []);
      byReq.get(k).push(c);
    }
    for (const list of byReq.values()) {
      for (const c of list) {
        if (c.ended) continue;
        const cancelled = d => c.main && prompts.some(p => comesAfter(p, at(c), false) && comesAfter(at(d), p, true));
        if (list.some(d => d !== c && comesAfter(at(d), at(c), false) && !cancelled(d))) over.add(c.id);
      }
    }
    return over;
  }
  // The times of the prompts you sent: user_prompt logs (in log order) and claude_code.interaction
  // spans (which stand in for prompts not logged), not a message from another agent, a background
  // task's notification, or a prompt of a subagent (agent_id, or agent.name in older Claude Code).
  function userPromptTimes(events) {
    const out = [];
    for (const e of events) {
      const a = e.attrs || {};
      const log = e.kind === 'log' && e.name === 'user_prompt', sp = e.kind === 'span' && e.name === 'claude_code.interaction';
      if (!log && !sp) continue;
      const p = log ? a.prompt ?? a.prompt_text : a.user_prompt;
      if (a.agent_id || a['agent.name'] || agentMessage(p) || taskNotice(p)) continue;
      out.push(log ? [e.ts_ms, e.seq ?? 0, e.id] : e.ts_ms);
    }
    return out;
  }

  // ------------------------------------------------------------ responses Claude Code discarded
  // Claude Code logs no error when it drops a response it had started to receive: a stream cut off
  // mid-response (the Mac went to sleep, the network dropped) ends in a normal api_request with
  // cost and tokens and a response body holding what arrived (seen in Claude Code 2.1.337). Claude
  // Code then shows the user an API error, or retries by itself (a subagent was seen to resend at
  // once, asking for "the complete response again"), and the agent's next request goes on
  // without the response:
  // - (a) a "continue" request that builds on another message than the response, or
  // - (b) a new thread ("create") that resends the conversation up to the call's last message
  //   (its anchor: the tool results or prompt it sent) but holds no part of the response.
  // The request and response summaries (src/model.rs) carry hashed content keys: tool ids,
  // thinking signatures and texts, enough to tell what a conversation holds.
  // Not a discard:
  // - Compaction stays in the session, then starts a new thread whose summary turns earlier tool
  //   calls into text, so it never holds the call's tool results verbatim. A compaction (the
  //   `compaction` event or a call of query source "compact") by the same agent between the call's
  //   end and its next request excuses even a prompt kept verbatim.
  // - A rewind to an earlier prompt resends less than the call's last message.
  // - Side calls whose responses never join a conversation of their own, such as prompt
  //   suggestions (each drafts from the main conversation anew) or session titles: an agent's
  //   calls of one query source are judged only once one of its requests has kept an earlier
  //   response of the same agent and query source (a continue from it, or holding its keys).
  // - Parallel calls, other agents and query sources: only the first request the same agent sends
  //   for the same query source after the call ended judges it. /clear starts a new session, which
  //   is never compared with this one.
  // A call without a follow-up yet, without response keys (no content, or saved before keys
  // existed) or without an anchor is never judged; nor is a follow-up saved without keys, or one
  // of a thread type other than "continue" and "create". A request without a thread is a plain
  // Messages API request, which sends the whole conversation, and is judged like "create".
  // Times are compared in the order the list gives logs: (ts_ms, event.sequence, id), since logs
  // of one millisecond keep Claude Code's order. A time is that triple, or a plain number.
  // calls: { id, who, qsrc, sent, end, req (request summary), resp (response summary) };
  // compactions: { ts, who }. Returns a Map from each discarded call's id to its follow-up's id.
  const logOrder = (a, b) => {
    a = [].concat(a); b = [].concat(b);
    for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? 0) - (b[i] ?? 0); if (d) return d; }
    return 0;
  };
  const JUDGED_THREADS = new Set(['continue', 'create', null, undefined]);
  function discardedCalls(calls, compactions = []) {
    const groups = new Map(), out = new Map();
    for (const c of calls) {
      if (c.sent == null) continue;
      const k = c.who + '|' + (c.qsrc || '');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(c);
    }
    for (const list of groups.values()) {
      list.sort((x, y) => logOrder(x.sent, y.sent));
      const ids = new Set(), owned = new Set();
      for (const c of list) { if (c.resp?.id) ids.add(c.resp.id); for (const k of c.resp?.keys || []) owned.add(k); }
      if (!list.some(x => ids.has(x.req?.previous_message_id) || (x.req?.keys || []).some(k => owned.has(k)))) continue;
      for (const c of list) {
        const keys = c.resp?.keys, anchor = c.req?.anchor;
        if (c.end == null || !c.resp?.id || !keys?.length || !anchor?.length) continue;
        const next = list.find(x => x !== c && logOrder(x.sent, c.end) > 0);
        const held = next?.req?.keys;
        if (!Array.isArray(held) || !JUDGED_THREADS.has(next.req.thread) || next.req.previous_message_id === c.resp.id) continue;
        if (compactions.some(p => p.who === c.who && logOrder(p.ts, c.end) > 0 && logOrder(p.ts, next.sent) < 0)) continue;
        const has = new Set(held);
        if (anchor.every(k => has.has(k)) && !keys.some(k => has.has(k))) out.set(c.id, next.id);
      }
    }
    return out;
  }
  // The input of discardedCalls from a session's events: one call per request body (by
  // request_body_id), ended by its response body, and the compactions. The agent that made a call
  // comes from the whole request: its request body, its response body, or any other event (log or
  // span) of the same request_id, as the graph finds it. Shared by the list and the graph.
  // Returns a Map from each discarded call's request_body_id to its follow-up's.
  function discardedBodies(events) {
    const calls = new Map(), compactions = [], rqAgent = new Map();
    const at = e => [e.ts_ms, e.seq ?? 0, e.id];
    for (const e of events) {
      const a = e.attrs || {};
      if (a.request_id && a.agent_id && !rqAgent.has(a.request_id)) rqAgent.set(a.request_id, a.agent_id);
      if (e.kind !== 'log') continue;
      if (e.name === 'compaction') { compactions.push({ ts: at(e), who: canonAgent(a.agent_id) || '' }); continue; }
      if (!a.request_body_id || (e.name !== 'api_request_body' && e.name !== 'api_response_body')) continue;
      let c = calls.get(a.request_body_id);
      if (!c) calls.set(a.request_body_id, c = { id: a.request_body_id, who: '', qsrc: null, sent: null, end: null, req: null, resp: null, named: null, rq: null });
      c.named ||= a.agent_id || null;
      c.rq ||= a.request_id || null;
      if (e.name === 'api_response_body') { c.end = at(e); c.resp = e.summary; continue; }
      Object.assign(c, { qsrc: a.query_source, sent: at(e), req: e.summary });
    }
    for (const c of calls.values()) {
      c.who = canonAgent(c.named || (c.rq && rqAgent.get(c.rq))) || '';
      if (c.qsrc === 'compact' && c.sent) compactions.push({ ts: c.sent, who: c.who });
    }
    return discardedCalls([...calls.values()], compactions);
  }

  // ------------------------------------------------------------ tool calls without a result
  // An agent sends its next model request only once every tool its last response asked for has
  // returned. So a tool call whose result was never logged (it ended while the inspector was down,
  // say) is over once the same agent, for the query source of the call that asked for the tool,
  // has sent a model request after it. Other query sources (a permission classifier, a title)
  // can run while a tool does and say nothing about it.
  // tools: { id, ts, who, qsrc } (qsrc unknown: never over); sends: { ts, who, qsrc }.
  // Returns the ids of the tool calls that are over.
  function finishedTools(tools, sends) {
    const latest = new Map();
    for (const s of sends) {
      const k = s.who + '|' + (s.qsrc || '');
      if (!(latest.get(k) >= s.ts)) latest.set(k, s.ts);
    }
    const over = new Set();
    for (const t of tools) if (t.qsrc != null && latest.get(t.who + '|' + t.qsrc) > t.ts) over.add(t.id);
    return over;
  }
  // The query source of the call that asked for a tool (its decision event `d`), for
  // finishedTools; undefined when unknown. Codex has no query sources: each of its threads runs
  // one query, so a Codex tool's query is the thread's ('', as its requests carry none).
  const toolQuery = (d, rqSrc) => rqSrc.get(d?.attrs?.request_id) ?? (d?.rawName ? '' : undefined);
  // When a model request was sent: its body's time, or the end of its api_request / api_error
  // minus its duration. null when that can't be told.
  const sentAt = e => e.name === 'api_request_body' ? e.ts_ms
    : num(e.attrs?.duration_ms) != null ? e.ts_ms - num(e.attrs.duration_ms) : null;

  // ------------------------------------------------------------ graph model
  function buildGraph(s) {
    // The session's events in the page's terms (Codex's mapped by codex.js; see buildSession).
    const all = s.cevents ?? s.events;
    const evs = graphEvents(all);
    const now = Date.now();
    noCost = !!s.noCost;
    // The main icon is the session's agent: the one its service.name names, as the badge in the
    // list does. Without one, the events tell: Codex's are codex.*, the rest are Claude Code's.
    const agentName = s.meta?.service ? agentOf(s.meta.service).name : all.some(e => e.rawName) ? 'Codex' : 'Claude Code';
    // A session that exited runs nothing any more: no call is in flight, no task in the background.
    const exited = exitedAt(all) != null;
    const sessionActive = !exited && now - s.last < RUNNING_WINDOW;

    // request_id -> agent, request_body_id -> request_id
    const rq2agent = new Map(), rb2rq = new Map();
    for (const e of evs) {
      const a = e.attrs || {};
      if (a.request_id && a.agent_id) rq2agent.set(a.request_id, a.agent_id);
      if (e.name === 'api_response_body' && a.request_id && a.request_body_id) rb2rq.set(a.request_body_id, a.request_id);
    }
    // Node key of the agent that raised an event. Subagent events carry agent_id; events that
    // only carry a request_id inherit it from another event of the same request. Older Claude
    // Code versions only name the subagent type (agent.name), so fall back to that.
    const agentId = e => {
      const a = e.attrs || {};
      const rq = a.request_id || rb2rq.get(a.request_body_id);
      return a.agent_id || (rq && rq2agent.get(rq)) || (a['agent.name'] ? 'name:' + a['agent.name'] : null);
    };
    const keyOf = id => id ? 'agent:' + id : MAIN;

    const g = { nodes: new Map(), edges: new Map() };
    const node = (key, init) => {
      let n = g.nodes.get(key);
      if (!n) { n = { key, first: Infinity, calls: 0, cost: 0, fails: 0, refusals: 0, fallbacks: 0, discards: 0, lost: 0, list: [], ...init() }; g.nodes.set(key, n); }
      return n;
    };
    const edge = (from, to, cls) => {
      const k = from + '>' + to;
      let x = g.edges.get(k);
      if (!x) {
        x = { key: k, from, to, cls, n: 0, tin: 0, cr: 0, cw: 0, tout: 0, cost: 0, errors: 0, refusals: 0, fallbacks: 0, discards: 0, lost: 0, bytes: 0, fails: 0, rejects: 0, inflight: 0, bg: 0, msgs: 0 };
        g.edges.set(k, x);
      }
      return x;
    };
    const modelNode = (model, ts) => {
      const n = node('model:' + (model || 'unknown'), () => ({ kind: 'model', model: model || 'unknown' }));
      n.first = Math.min(n.first, ts);
      return n;
    };
    // The model calls behind a model icon, for its details panel: the keys under which the list
    // view files the call's row (see buildSession), and the agent that made it.
    const noteCall = (m, e, who) => {
      const a = e.attrs || {}, rb = a.request_body_id, rq = a.request_id || rb2rq.get(rb);
      m.list.push({ keys: [rb && 'api:rb:' + rb, rq && 'api:rq:' + rq, 'ev:' + e.id].filter(Boolean), who, ts: e.ts_ms });
    };
    const main = node(MAIN, () => ({ kind: 'main' }));
    main.first = s.first;

    // Per agent: first and last event, and `active`, the last event that shows it working
    // (everything but subagent_completed), to tell a finished run from a resumed one.
    const agents = new Map();
    const agentRec = (id, ts) => {
      let r = agents.get(id);
      if (!r) { r = { id, first: ts, last: ts, active: -Infinity, parent: null, start: null, types: new Set(), inflight: 0 }; agents.set(id, r); }
      r.first = Math.min(r.first, ts); r.last = Math.max(r.last, ts);
      return r;
    };
    const calls = new Map();   // tool_use_id -> merged tool_decision/tool_result
    const taskOf = new Map();  // background task id -> tool_use_id of the call that started it
    const bodies = [], ends = [];   // request bodies, and the events that end a model call
    // Calls whose response Claude Code discarded, by request_id: still calls (they were billed),
    // counted apart from errors.
    const discarded = new Set([...discardedBodies(evs).keys()].map(rb => rb2rq.get(rb)).filter(Boolean));

    for (const e of evs) {
      const a = e.attrs || {};
      const id = agentId(e), who = keyOf(id);
      if (id) {
        const r = agentRec(id, e.ts_ms);
        // parent_agent_id names the agent that spawned *or last resumed* this one (absent: the main
        // session), so only the agent's earliest own event tells who spawned it. Events that only
        // inherit the agent through request_id, and subagent_completed, don't count. tool_decision
        // is the first event to lose parent_agent_id when the attribute count is limited, so any
        // other event wins over it.
        if (a.agent_id === id && e.name !== 'subagent_completed') {
          const weak = e.name === 'tool_decision', st = r.start;
          if (!st || (st.weak && !weak) || (st.weak === weak && e.ts_ms < st.ts)) r.start = { ts: e.ts_ms, weak, parent: a.parent_agent_id || null };
        }
        if (a['agent.name']) r.types.add(a['agent.name']);
        if (e.name !== 'subagent_completed') r.active = Math.max(r.active, e.ts_ms);
      }
      switch (e.name) {
        case 'user_prompt': {
          // A background task's notification is not a prompt of yours: it belongs to the tool call
          // that started the task (Agent calls keep theirs: their subagent tells how they end).
          const tn = taskNotice(a.prompt ?? a.prompt_text), tc = tn?.toolUseId && calls.get(tn.toolUseId);
          if (tc && !AGENT_TOOLS.has(tc.name)) { (tc.notices ||= []).push({ ...tn, e }); break; }
          // Nor is a message from another agent: a subagent's hand-back rides on its result arrow,
          // a SendMessage on its sender's message arrow.
          if (agentMessage(a.prompt ?? a.prompt_text)) break;
          const u = node(USER, () => ({ kind: 'user' }));
          u.first = Math.min(u.first, e.ts_ms);
          u.list.push(e);
          edge(USER, MAIN, 'user').n++;
          break;
        }
        case 'assistant_response':
          if (!id) {
            const u = node(USER, () => ({ kind: 'user' }));
            u.first = Math.min(u.first, e.ts_ms);
            edge(MAIN, USER, 'reply').n++;
          }
          break;
        case 'api_request': {
          const m = modelNode(a.model, e.ts_ms);
          const tin = num(a.input_tokens) || 0, cr = num(a.cache_read_tokens) || 0, cw = num(a.cache_creation_tokens) || 0;
          const out = num(a.output_tokens) || 0, cost = num(a.cost_usd) || 0;
          const up = edge(who, m.key, 'mout'), down = edge(m.key, who, 'min');
          up.n++; up.tin += tin; up.cr += cr; up.cw += cw; up.cost += cost;
          down.n++; down.tout += out;
          m.calls++; m.cost += cost;
          if (discarded.has(a.request_id)) { up.discards++; m.discards++; }
          noteCall(m, e, who);
          const caller = node(who, () => ({ kind: 'agent' }));
          caller.calls++; caller.cost += cost;
          ends.push({ e, who });
          break;
        }
        case 'api_error': {
          const m = modelNode(a.model, e.ts_ms);
          edge(who, m.key, 'mout').errors++;
          m.fails++;
          noteCall(m, e, who);
          ends.push({ e, who });
          break;
        }
        case 'api_refusal': {
          // A refusal is not an error. With server_fallback_hop=true the API retried it on
          // another model, which answered; otherwise the call ended in the refusal.
          const m = modelNode(a.model, e.ts_ms), up = edge(who, m.key, 'mout');
          if (truthy(a.server_fallback_hop)) { up.fallbacks++; m.fallbacks++; } else { up.refusals++; m.refusals++; }
          noteCall(m, e, who);
          break;
        }
        case 'api_request_body':
          bodies.push({ e, who, aid: id, id: a.request_body_id || 'ev' + e.id });
          // Notifications that reached the agent mid-turn, which no user_prompt logged. A request
          // that resends the whole conversation repeats earlier ones: once a task ended, later
          // notices of it change nothing.
          for (const tn of bodyNotices(e)) {
            const tc = calls.get(tn.toolUseId);
            if (tc && !AGENT_TOOLS.has(tc.name) && !tc.notices?.some(x => x.end)) (tc.notices ||= []).push({ ...tn, e });
          }
          // The first call a body names for a task id started it: a later output quoting its line did not.
          for (const l of bodyLaunches(e)) if (!taskOf.has(l.taskId)) taskOf.set(l.taskId, l.toolUseId);
          break;
        case 'tool_decision': case 'tool_result': {
          const tid = a.tool_use_id || 'ev' + e.id;
          let c = calls.get(tid);
          if (!c) { c = { id: tid, who, ts: e.ts_ms, name: a.tool_name }; calls.set(tid, c); }
          if (e.name === 'tool_decision') c.decision = e; else c.result = e;
          c.name = c.name || a.tool_name;
          break;
        }
        case 'subagent_completed':
          if (id) {
            const r = agentRec(id, e.ts_ms);
            if (!r.completed || e.ts_ms >= r.completed.ts_ms) r.completed = e;
            if (a.agent_type) r.types.add(a.agent_type);
          }
          break;
      }
    }

    // ---- model calls in flight: a request body (of any agent) with no end yet.
    // A body ends with its response body (same request_body_id). Failed attempts have no response
    // body: an end event without one (api_error, or api_request when bodies are not paired) closes
    // the open body of the same agent that started nearest to it (end time minus duration_ms).
    const closed = new Set(rb2rq.keys()), answered = new Set(rb2rq.values());
    // A Codex request that a later request of its thread interrupted never ends.
    const interrupted = new Set(bodies.filter(b => Codex.interrupted(b.e)).map(b => b.id));
    for (const id of interrupted) closed.add(id);
    for (const { e, who } of ends) {
      if (e.name === 'api_request' && answered.has(e.attrs.request_id)) continue;
      const start = e.ts_ms - (num(e.attrs.duration_ms) || 0);
      let best = null;
      for (const b of bodies) {
        if (b.who !== who || closed.has(b.id) || b.e.ts_ms > e.ts_ms) continue;
        if (!best || Math.abs(b.e.ts_ms - start) < Math.abs(best.e.ts_ms - start)) best = b;
      }
      if (best) closed.add(best.id);
    }
    // The calls whose end was logged: their api_request or api_error counts them.
    const endLogged = new Set([...closed].filter(id => !interrupted.has(id)));
    // A call whose end was never logged (sent while the inspector was down, say) is over once its
    // agent has ended a later call further on in the conversation, once you sent a new prompt
    // and its agent the next request (a call you cancelled), once its agent sent the same request
    // again (a retry), or, a prompt suggestion, once you sent a prompt.
    const items = bodies.map(b => ({
      id: b.id, ts: b.e.ts_ms, who: b.who, qsrc: b.e.attrs.query_source, pos: convPos(b.e.summary), ended: closed.has(b.id),
      sent: [b.e.ts_ms, b.e.seq ?? 0, b.e.id], main: !b.aid && !b.e.rawName, fp: b.e.summary?.fingerprint,
    }));
    // A retry sends the same request again: an earlier attempt is over once a later one exists.
    // Only an identical request (same model, system prompt, tools and messages: the fingerprint)
    // counts; parallel calls that merely share the last user message stay in flight separately.
    const prompts = userPromptTimes(all);
    const superseded = supersededCalls(items), cancelled = cancelledCalls(items, prompts), retried = retriedCalls(items, prompts);
    const dropped = dismissedSuggestions(items, evs.filter(e => e.name === 'user_prompt').map(e => e.ts_ms));
    for (const id of [...superseded, ...cancelled, ...dropped, ...retried]) closed.add(id);
    // A sent request is one of its model's calls even before (or without) an end: one that is
    // over without an end logged still draws its model's icon and arrow, as a call with no
    // response (`lost`, with why it is over, worded as in the list), never with tokens or cost.
    // That includes a prompt suggestion dropped when you sent a prompt: it went to the model too,
    // and the list shows it as a row of its own, so the icon that lists the model's calls has it.
    const inflight = [], lost = [];
    for (const b of bodies) {
      if (endLogged.has(b.id)) continue;
      const why = dropped.has(b.id) ? 'dropped' : interrupted.has(b.id) ? 'interrupted' : retried.has(b.id) ? 'retried'
        : cancelled.has(b.id) ? 'cancelled' : superseded.has(b.id) ? 'superseded' : exited ? 'exited'
        : now - b.e.ts_ms >= RUNNING_WINDOW ? 'window' : null;
      const up = edge(b.who, modelNode(b.e.attrs.model || b.e.summary?.model, b.e.ts_ms).key, 'mout');
      if (why) { lost.push({ ...b, why, reason: NO_RESPONSE[why] }); up.lost++; g.nodes.get(up.to).lost++; continue; }
      inflight.push(b);
      up.inflight++;
      if (b.aid) agents.get(b.aid).inflight++;
    }
    for (const b of bodies) {
      const m = g.nodes.get('model:' + (b.e.attrs.model || b.e.summary?.model || 'unknown'));
      if (m) noteCall(m, b.e, b.who);
    }

    // ---- tool calls
    // A call with no result whose agent has since sent its next model request is over (finishedTools).
    const rqSrc = new Map();
    for (const e of evs) { const a = e.attrs || {}; if (a.request_id && a.query_source) rqSrc.set(a.request_id, a.query_source); }
    const sends = [...bodies, ...ends].map(({ e, who }) => ({ ts: sentAt(e), who, qsrc: e.attrs.query_source })).filter(x => x.ts != null);
    const pending = [...calls.values()].filter(c => !c.result);
    const toolsOver = finishedTools(pending.map(c => ({ id: c.id, ts: c.ts, who: c.who, qsrc: toolQuery(c.decision, rqSrc) })), sends);
    // A task its agent stopped (a successful TaskStop) ends there, as stopped: no notification
    // comes (see bodyLaunches). The task is the call that started the id TaskStop names. For a
    // launch no body names (summarized before the server listed launches, or no body logged), it
    // is the agent's only background task running then; with several, which one is unknown.
    const ongoing = c => c && !AGENT_TOOLS.has(c.name) && !c.notices?.some(x => x.end);
    const launchIds = new Set(taskOf.values());
    for (const s of calls.values()) {
      if (s.name !== 'TaskStop' || !truthy(s.result?.attrs?.success)) continue;
      const tid = inputField(s, 'task_id');
      if (typeof tid !== 'string' || !tid) continue;
      let tc = taskOf.has(tid) ? calls.get(taskOf.get(tid)) : null;
      if (!taskOf.has(tid)) {
        const running = [...calls.values()].filter(c => c.who === s.who && c.ts < s.ts && ongoing(c) && !launchIds.has(c.id)
          && truthy(c.result?.attrs?.success) && launchedInBackground(c));
        if (running.length === 1) tc = running[0];
      }
      if (ongoing(tc)) (tc.notices ||= []).push({ toolUseId: tc.id, taskId: tid, status: 'stopped', summary: null, end: true, stopped: true, e: s.result });
    }
    const agentCalls = [], sendCalls = [];
    for (const c of calls.values()) {
      c.a = { ...(c.decision?.attrs || {}), ...(c.result?.attrs || {}) };
      c.params = obj(c.a.tool_parameters);
      c.rejected = c.decision?.attrs?.decision === 'reject';
      c.ok = c.result ? truthy(c.result.attrs.success) : null;
      // User-configured MCP tools are logged as "mcp_tool"; the real name is in tool_parameters.
      c.label = c.params.mcp_tool_name || c.name;
      if (AGENT_TOOLS.has(c.name)) { agentCalls.push(c); continue; }
      // A background task runs from its call until a notification ends it, while its session is
      // active or, for a Monitor, until its own timeout has passed. A notification also settles a
      // call whose launch result was never logged.
      c.end = c.notices?.find(x => x.end) || null;
      c.bg = !c.rejected && (!!c.notices || (!!c.result && c.ok && launchedInBackground(c)));
      if (c.bg && c.end) c.ok = c.ok !== false && (c.end.stopped || /^completed$/i.test(c.end.status));
      else if (c.bg && c.ok !== false) c.bgRunning = sessionActive || (!exited && c.name === 'Monitor' && monitorLasts(c));
      if (c.name === 'SendMessage') { sendCalls.push(c); continue; }
      // A subagent's hand-back is its result, which the result arrow shows: not a tool of its own,
      // unless it was rejected and handed nothing back.
      if (HANDBACK_TOOLS.has(c.name) && !c.rejected) continue;
      addToolCall(c);
    }
    // Whether a Monitor's own timeout has not passed yet (or is still being read).
    function monitorLasts(c) {
      const t = inputField(c, 'timeout_ms');
      return t === undefined || now < c.ts + (num(t) || 0);
    }
    // All calls between one agent and one tool icon share an arrow pair; the edges list their calls.
    function addToolCall(c) {
      const grp = toolGroup(c.name, c.params);
      const n = node(grp.key, () => ({ kind: 'tool', label: grp.label, icon: grp.icon, names: new Map() }));
      n.first = Math.min(n.first, c.ts);
      n.calls++; n.names.set(c.label, (n.names.get(c.label) || 0) + 1); n.list.push(c);
      const up = edge(c.who, grp.key, 'tout');
      up.n++; up.bytes += num(c.a.tool_input_size_bytes) || 0;
      (up.calls ||= []).push(c);
      if (c.rejected) up.rejects++;
      else if ((c.result || c.end) && !c.bgRunning) {
        const down = edge(grp.key, c.who, 'tin');
        down.n++; down.bytes += num(c.a.tool_result_size_bytes) || 0;
        (down.calls ||= []).push(c);
        if (c.end) down.bg++;
        if (!c.ok) { down.fails++; n.fails++; }
      } else if (c.bgRunning || (!exited && !toolsOver.has(c.id) && now - c.ts < RUNNING_WINDOW)) {
        up.inflight++; c.running = true;
        if (c.bgRunning) { up.bg++; n.bg = (n.bg || 0) + 1; }
      } else c.noResult = noResultReason(c);
    }
    // Why a call with no result no longer runs, most specific first, worded as in the list.
    function noResultReason(c) {
      if (toolsOver.has(c.id)) return 'no result logged (its agent has already sent its next request)';
      if (exited) return 'no result logged (the session exited)';
      return `no result logged within ${RUNNING_WINDOW / 60e3} minutes`;
    }

    // ---- subagents
    // Every subagent's parent is the agent that spawned it: the parent_agent_id of its earliest own
    // event, or the main session. A later resume by another agent shows as that agent's message
    // arrow (SendMessage), never as a second spawn.
    for (const r of agents.values()) r.parent = r.start?.parent ?? null;
    for (const r of [...agents.values()]) if (r.parent && !agents.has(r.parent)) agentRec(r.parent, r.first);
    // The first prompt each subagent received, to match it to the Agent tool call that started it.
    const firstPrompt = new Map();
    for (const { e, aid } of bodies) {
      if (aid && !firstPrompt.has(aid) && e.summary?.last_user_text) firstPrompt.set(aid, norm(e.summary.last_user_text));
    }
    // No event links a subagent to its Agent tool call, so pair them. A call fits a subagent when
    // it was made by the same agent shortly before, its prompt does not contradict the subagent's
    // first prompt and its subagent_type does not contradict the subagent's type. Then, in order
    // of strength: the prompts match; the subagent's type is known (once a model call of it ends)
    // and the oldest fitting call is taken; only one call fits. A subagent matched by none of these
    // waits, unpaired, for more events, rather than borrowing another call's description.
    const callType = c => c.params.subagent_type || field(c.a.tool_input, 'subagent_type') || null;
    const realTypes = r => [r.completed?.attrs?.agent_type, ...r.types].filter(t => t && t !== 'custom');
    const promptCmp = (r, c) => {   // true: same prompt, false: different, null: can't tell
      const fp = firstPrompt.get(r.id), p = norm(field(c.a.tool_input, 'prompt'));
      const n = Math.min(60, p.length, fp ? fp.length : 0);
      return n < 12 ? null : p.slice(0, n) === fp.slice(0, n);
    };
    const fits = (r, c) => {
      if (promptCmp(r, c) === false) return false;
      const ct = callType(c), at = realTypes(r);
      return !ct || !at.length || at.includes(ct);
    };
    const used = new Set();
    const ordered = [...agents.values()].sort((x, y) => x.first - y.first);
    for (const r of ordered) r.parentKey = keyOf(r.parent);
    const open = r => agentCalls.filter(c => !used.has(c) && !c.rejected && c.who === r.parentKey && c.ts <= r.first + 5000 && fits(r, c))
      .sort((x, y) => x.ts - y.ts);
    const pair = (r, c) => { if (c) { used.add(c); r.call = c; } };
    for (const r of ordered) if (!r.call) pair(r, open(r).find(c => promptCmp(r, c)));
    for (const r of ordered) {
      if (r.call || (!r.types.size && !r.completed)) continue;
      const cs = open(r);
      pair(r, (realTypes(r).length && cs.find(c => callType(c))) || cs[0]);
    }
    for (const r of ordered) if (!r.call) { const cs = open(r); if (cs.length === 1) pair(r, cs[0]); }
    // Agent calls with no subagent events (yet): starting, rejected or failed.
    for (const c of agentCalls) {
      if (used.has(c) || c.rejected) continue;
      const r = { id: 'call:' + c.id, first: c.ts, last: c.ts, active: -Infinity, inflight: 0, parentKey: c.who, types: new Set(), call: c, noEvents: true };
      agents.set(r.id, r); ordered.push(r);
    }

    for (const r of ordered) {
      const key = keyOf(r.id);
      const c = r.call;
      const n = node(key, () => ({ kind: 'agent' }));
      Object.assign(n, { kind: 'agent', id: r.id, rec: r, parentKey: r.parentKey });
      n.first = Math.min(n.first, r.first, c ? c.ts : Infinity);
      if (c && !r.noEvents) n.altKey = 'agent:call:' + c.id;   // the placeholder this subagent replaces
      const comp = r.completed, ca = comp?.attrs || {}, res = c?.result;
      n.type = [ca.agent_type, ...r.types, c && callType(c)].find(t => t && t !== 'custom') || ca.agent_type || [...r.types][0]
        || (String(r.id).startsWith('name:') ? r.id.slice(5) : 'subagent');
      n.desc = field(c?.a?.tool_input, 'description') || c?.params?.description || '';
      n.prompt = field(c?.a?.tool_input, 'prompt') || '';
      // Done: a subagent_completed newer than the subagent's latest activity (a subagent resumed
      // under the same id is running again). A background launch returns its Agent call at once,
      // so that result says nothing about the run; a foreground call's result does, when no
      // subagent_completed was logged: it came after all the subagent's activity, none in flight.
      const bg = truthy(field(c?.a?.tool_input, 'run_in_background'));
      if (comp && comp.ts_ms >= r.active) n.status = 'done';
      else if (res && !c.ok && r.active <= res.ts_ms) n.status = 'failed';
      else if (!comp && res && c.ok && !bg && !r.noEvents && !r.inflight && r.active <= res.ts_ms) n.status = 'done';
      else n.status = sessionActive ? 'running' : 'stopped';
      n.label = n.type;
      const spawn = edge(r.parentKey, key, 'spawn'); spawn.n++;
      const back = edge(key, r.parentKey, 'join');
      back.done = n.status === 'done'; back.failed = n.status === 'failed'; back.stopped = n.status === 'stopped';
      const ended = back.done || back.failed;
      back.dur = !ended ? null : (back.done && comp ? num(ca.duration_ms) : null) ?? num(res?.attrs?.duration_ms);
      back.toolUses = back.done && comp ? num(ca.total_tool_uses) : null;
      n.duration = back.dur;
    }

    // SendMessage to a known agent is a message edge; otherwise an ordinary tool. Its `to` is a
    // subagent's id, the name the Agent call gave it (the latest agent launched with that name),
    // or "main" for the main session. A message to the agent's own parent rides on the result
    // (join) arrow, which already joins the two.
    const realIds = [...agents.keys()].filter(id => !id.startsWith('call:') && !id.startsWith('name:'));
    const named = ordered.map(r => [r.call && field(r.call.a.tool_input, 'name'), r]).filter(([nm]) => nm != null);
    for (const c of sendCalls) {
      const to = field(c.a.tool_input, 'to'), input = String(c.a.tool_input || '');
      let target = null;
      if (to != null && to !== '') {
        const t = String(to), ct = String(canonAgent(t));
        const sub = realIds.find(id => id === ct) || named.filter(([nm, r]) => String(nm) === t && r.call.ts <= c.ts).pop()?.[1].id;
        target = sub ? keyOf(sub) : t === MAIN ? MAIN : null;
      }
      if (!target) { const id = realIds.find(id => input.includes(id)); target = id ? keyOf(id) : null; }
      if (target && target !== c.who && !c.rejected) edge(c.who, target, 'spawn').msgs++;
      else addToolCall(c);
    }

    // ---- what terminal commands name as their targets, read from their text: an arrow from the
    // Terminal icon to Read files, Write / edit files, Search files or Web, one count per command.
    // A command without a result yet is drawn apart (dashed): it has not done anything so far.
    const SHELL_TO = [['read', 'Read'], ['write', 'Write'], ['search', 'Grep'], ['web', 'WebFetch']];
    for (const c of calls.values()) {
      if (c.rejected || !GROUP_OF.has(c.name) || GROUP_OF.get(c.name).key !== 'tool:terminal') continue;
      const cmd = terminalCommand(c);
      if (!cmd) continue;
      const fx = shellEffects(cmd, c.name === 'PowerShell');
      const from = GROUP_OF.get(c.name).key;
      for (const [kind, tool] of SHELL_TO) {
        if (!fx[kind].size) continue;
        const grp = GROUP_OF.get(tool);
        const n = node(grp.key, () => ({ kind: 'tool', label: grp.label, icon: grp.icon, names: new Map() }));
        n.first = Math.min(n.first, c.ts);
        const item = { c, cmd: String(cmd), files: [...fx[kind]], kind };
        (n.shell ||= []).push(item);
        const t = node(from, () => ({}));
        (t.shellOut ||= []).push(item);
        const e = edge(from, grp.key, 'shell');
        e.n++; e.kind = kind; (e.calls ||= []).push(item);
      }
    }

    // ---- per-node and per-edge text
    for (const n of g.nodes.values()) {
      if (n.first === Infinity) n.first = s.first;
      // The agent's own mark on its icons, as in the session list: Codex's prompt, else the spark.
      if (n.kind === 'main' || n.kind === 'agent') n.mark = agentName === 'Codex' ? 'codex' : 'spark';
      const toolCalls = [...calls.values()].filter(c => c.who === n.key && !AGENT_TOOLS.has(c.name)).length;
      if (n.kind === 'main') {
        n.label = agentName;
        n.sub = `${plural(n.calls, 'call')} · ${money(n.cost)}`;
        n.sub2 = toolCalls ? plural(toolCalls, 'tool call') : '';
        n.title = `${agentName} (main session)\n${plural(n.calls, 'model call')}, ${money(n.cost)}\n${plural(toolCalls, 'tool call')}`;
      } else if (n.kind === 'agent') {
        n.toolCalls = toolCalls;
        n.sub = n.desc ? short(n.desc, 30) : (String(n.id).startsWith('call:') ? 'no events yet' : 'agent ' + String(n.id).slice(0, 8));
        // subagent_completed says when more than one model served the subagent (e.g. a refusal fallback).
        const ca = n.rec?.completed?.attrs || {};
        n.swap = truthy(ca.model_swapped) ? `${ca.model || '?'} → ${ca.final_model || '?'}` : '';
        n.sub2 = { running: '● running', done: '✓ done', failed: '✗ failed', stopped: 'no end event' }[n.status]
          + (n.calls ? ` · ${plural(n.calls, 'call')}` : '') + (n.swap ? ' · ↪ switched model' : '');
        n.hue = hue(n.id || n.key);
        n.title = [`Subagent ${n.type}`, n.desc, `id: ${n.id}`, `status: ${n.status}`, `${plural(n.calls, 'model call')}, ${money(n.cost)}`, plural(toolCalls, 'tool call'), n.swap && `model switched: ${n.swap}`].filter(Boolean).join('\n');
      } else if (n.kind === 'model') {
        n.label = modelShort(n.model);
        const trouble = { errors: n.fails, refusals: n.refusals, fallbacks: n.fallbacks, discards: n.discards, lost: n.lost };
        // Only calls without a response logged: no cost is known, so none is shown.
        const unknown = !n.calls && n.lost && !n.fails && !n.refusals && !n.fallbacks;
        n.sub = unknown ? `${plural(n.lost, 'call')} · no response logged` : `${plural(n.calls, 'call')} · ${money(n.cost)}`;
        n.sub2 = modelTrouble(unknown ? { ...trouble, lost: 0 } : trouble).join(' · ');
        n.title = `${n.model}\n` + (unknown ? `${plural(n.lost, 'call')} sent, no response logged: tokens and cost unknown`
          : `${plural(n.calls, 'call')}, ${money(n.cost)}` + troubleLines(trouble));
      } else if (n.kind === 'tool') {
        const via = n.shell?.length || 0;
        n.sub = [n.calls || !via ? plural(n.calls, 'call') : '', n.fails ? `${n.fails} failed` : '', via ? `${via} via terminal` : ''].filter(Boolean).join(' · ');
        n.title = n.label + '\n' + [...n.names].map(([k, v]) => `${k}: ${v}`).join('\n')
          + (via ? `${n.names.size ? '\n' : ''}${plural(via, 'terminal command')} (read from the command text)` : '')
          + (n.bg ? `\n${plural(n.bg, 'background task')} still running` : '');
        // A task still running in the background keeps the icon busy after its call returned.
        n.sub2 = n.bg ? `⏳ ${n.bg} in background` : '';
        n.status = n.bg ? 'running' : undefined;
      } else if (n.kind === 'user') {
        n.label = 'You';
        n.sub = plural(n.list.length, 'prompt');
        n.title = 'Your prompts';
      }
    }
    // Each edge is drawn as at most two arrows: a solid one for what has finished (e.solid, with
    // e.l1/e.l2/e.title) and a dashed moving one for what is still in progress (e.pend > 0, with
    // e.pl1/e.ptitle).
    for (const e of g.edges.values()) {
      e.w = 0; e.l2 = ''; e.live = false; e.solid = true; e.pend = 0;
      switch (e.cls) {
        case 'mout': {
          const sent = e.tin + e.cr + e.cw;
          const bad = modelTrouble(e);
          e.solid = e.n + e.errors + e.refusals + e.fallbacks + e.lost > 0;
          e.l1 = e.n ? fmtTok(sent) + ' tok' : bad[0] || '';
          e.l2 = (e.n ? [plural(e.n, 'call'), ...bad] : bad.slice(1)).join(' · ');
          e.title = `Sent to the model: ${sent.toLocaleString()} tokens\n  input (uncached): ${e.tin.toLocaleString()}\n  cache read: ${e.cr.toLocaleString()}\n  cache write: ${e.cw.toLocaleString()}\n${plural(e.n, 'call')} · ${money(e.cost)}` + troubleLines(e);
          // Only calls without a response logged: no tokens or cost are known, so none are shown.
          if (!e.n && e.lost && bad.length === 1) {
            e.l1 = plural(e.lost, 'call'); e.l2 = 'no response logged';
            e.title = `${plural(e.lost, 'model request')} sent, no response logged (cancelled, dropped, or not logged): tokens and cost unknown`;
          }
          e.w = sent; e.sig = `${e.n}:${sent}:${e.errors}:${e.refusals}:${e.fallbacks}:${e.lost}:${e.discards}`;
          e.pend = e.inflight;
          e.pl1 = `⏳ ${e.inflight} in flight`;
          e.ptitle = `${plural(e.inflight, 'model request')} sent, response not received yet`;
          break;
        }
        case 'min':
          e.l1 = fmtTok(e.tout) + ' tok';
          e.title = `Received from the model: ${e.tout.toLocaleString()} output tokens over ${plural(e.n, 'call')}`;
          e.w = e.tout; e.sig = `${e.n}:${e.tout}`;
          break;
        case 'tout': {
          const done = e.n - e.inflight, finished = e.calls.filter(c => !c.running), running = e.calls.filter(c => c.running);
          e.solid = done > 0;
          e.l1 = plural(done, 'call');
          e.l2 = e.rejects ? `${e.rejects} rejected` : '';
          e.title = `${plural(done, 'call')}, ${fmtBytes(e.bytes)} of input` + (e.rejects ? ` · ${e.rejects} rejected` : '') + callLines(finished);
          e.w = done; e.sig = `${done}:${e.rejects}`;
          e.pend = e.inflight;
          e.pl1 = e.bg === e.inflight ? `⏳ ${e.bg} in background` : `⏳ ${e.inflight} running` + (e.bg ? ` (${e.bg} in background)` : '');
          e.ptitle = `${plural(e.inflight, 'call')} without a result yet`
            + (e.bg ? `\n${e.bg === e.inflight ? (e.bg === 1 ? 'It runs' : 'They run') : `${e.bg} of them run`} in the background: the call returned, the task has not reported its end yet` : '')
            + callLines(running);
          break;
        }
        case 'tin':
          e.l1 = plural(e.n, 'result');
          e.l2 = (e.fails ? `${e.fails} failed · ` : '') + fmtBytes(e.bytes);
          e.title = `${plural(e.n, 'result')}, ${fmtBytes(e.bytes)}` + (e.fails ? ` · ${e.fails} failed` : '')
            + (e.bg ? `\n${plural(e.bg, 'background task')} ended (task notification)` : '') + callLines(e.calls);
          e.w = e.n; e.sig = `${e.n}:${e.fails}`;
          break;
        case 'spawn':
          // Without a spawn, the arrow only carries SendMessage calls (which also resume a finished subagent).
          e.l1 = e.n ? 'spawn' : plural(e.msgs, 'message');
          e.l2 = e.n && e.msgs ? `+ ${plural(e.msgs, 'message')}` : '';
          e.title = e.n ? 'Subagent started by this agent' + (e.msgs ? `, then sent ${plural(e.msgs, 'message')}` : '')
            : e.to === MAIN ? `This agent sent ${agentName} ${plural(e.msgs, 'message')} (SendMessage)`
            : `This agent sent the subagent ${plural(e.msgs, 'message')} (SendMessage resumes a finished subagent)`;
          e.sig = `${e.n}:${e.msgs}`;
          break;
        case 'join':
          e.l1 = e.done ? 'result' : e.failed ? 'failed' : e.stopped ? 'no result seen' : 'running…';
          e.l2 = [e.dur != null ? fmtDur(e.dur) : '', e.toolUses != null ? plural(e.toolUses, 'tool use') : ''].filter(Boolean).join(' · ');
          e.title = e.done ? 'Subagent finished and returned its result' : e.failed ? 'The Agent tool call failed' : e.stopped ? 'No end event for this subagent' : 'Subagent still working';
          if (e.msgs) {   // SendMessage calls from the subagent to the agent that started it
            e.l2 = [e.l2, `+ ${plural(e.msgs, 'message')}`].filter(Boolean).join(' · ');
            e.title += `\nIt also sent this agent ${plural(e.msgs, 'message')} (SendMessage)`;
          }
          e.live = !e.done && !e.failed && !e.stopped; e.sig = `${e.done}:${e.failed}:${e.msgs}`;
          break;
        case 'shell': {
          // Only a target named in the text: a branch that did not run or a failed command still names it.
          const k = SHELL_KIND[e.kind];
          const done = e.calls.filter(x => !x.c.running), running = e.calls.filter(x => x.c.running);
          const files = [...new Set(done.flatMap(x => x.files))].filter(Boolean);
          const lines = list => list.slice(-12).reverse().map(x => `${fmtTime(x.c.ts)}${shellStatus(x.c)} ${x.files.join(', ') || '?'}\n    $ ${short(x.cmd, 90)}`).join('\n')
            + (list.length > 12 ? `\n… ${list.length - 12} more (click the icon)` : '');
          const note = 'inferred from the command text: a command may not have reached its target (a branch not taken, an earlier failure),'
            + ' and programs or scripts that open files themselves are not seen';
          e.solid = done.length > 0;
          e.l1 = `${k.label} · ${plural(done.length, 'cmd')}`;
          e.l2 = files.length ? short(files.slice(0, 2).map(f => f.split('/').pop() || f).join(', '), 28) + (files.length > 2 ? ` +${files.length - 2}` : '') : '';
          e.title = `${plural(done.length, 'finished terminal command')} naming a ${k.what}\n(${note})\n\n` + lines(done);
          e.w = done.length; e.sig = `${done.length}:${files.length}`;
          e.pend = running.length;
          e.pl1 = `⏳ ${running.length} running`;
          e.ptitle = `${plural(running.length, 'terminal command')} without a result yet, naming a ${k.what}: nothing is known to have happened yet\n\n` + lines(running);
          break;
        }
        case 'user':
          e.l1 = plural(e.n, 'prompt'); e.title = 'Prompts you sent'; e.sig = String(e.n);
          break;
        case 'reply':
          e.l1 = plural(e.n, 'reply', 'replies'); e.title = 'Assistant responses in the main session'; e.sig = String(e.n);
          break;
      }
    }
    // What the icons and arrows were built from, call by call, for the flow view (flow.js), which
    // lays the same session out in time: its events (spans standing in for missing logs), who made
    // each, the tool calls (merged decision and result, with their status), the model calls that
    // ended (api_request / api_error), those still in flight, those over without an end logged
    // (lost: their request bodies, with why), and the calls Claude Code discarded.
    g.facts = { evs, agentId, keyOf, agentName, now, calls: [...calls.values()], ends, inflight, lost, discarded, rb2rq };
    return g;
  }

  // ------------------------------------------------------------ view state
  const G = {
    sid: null, pos: new Map(), view: { x: 0, y: 0, k: 1 }, autoFit: true, sel: null, model: null, session: null,
    nodeEls: new Map(), sigs: new Map(), pulses: new Map(), nodeCount: 0, drawn: false, optsSig: '', panelSig: '', bound: false,
    arrange: false, arrSig: '', anim: null,
    openCalls: new Set(), callLimit: 40,   // model calls opened in the details panel ('<session>|<row key>'), and how many it lists
    callEls: new Map(), panelBody: null,   // the panel's call elements by row key, kept while unchanged, and its body
  };
  const CALL_PAGE = 40;
  const storeKey = sid => 'ccv.graph.' + sid;
  const ARRANGE_KEY = 'ccv.graph.arrange';   // auto-arrange on or off, for every session
  try { G.arrange = localStorage.getItem(ARRANGE_KEY) === '1'; } catch { /* storage disabled: off */ }

  function load(sid) {
    G.sid = sid; G.pos = new Map(); G.sel = null; G.autoFit = true; G.drawn = false; G.nodeCount = 0; G.arrSig = ''; G.anim = null;
    G.sigs.clear(); G.pulses.clear(); G.panelSig = ''; G.callEls.clear();
    for (const ne of G.nodeEls.values()) ne.g.remove();
    G.nodeEls.clear();
    $('gEdges').replaceChildren(); $('gLabels').replaceChildren();
    $('gPanel').hidden = true;
    try {
      const o = JSON.parse(localStorage.getItem(storeKey(sid)) || '{}');
      for (const [k, v] of Object.entries(o)) if (Array.isArray(v)) G.pos.set(k, { x: v[0], y: v[1] });
    } catch { /* ignore a damaged layout */ }
  }
  function save() {
    try {
      localStorage.setItem(storeKey(G.sid), JSON.stringify(Object.fromEntries([...G.pos].map(([k, p]) => [k, [Math.round(p.x), Math.round(p.y)]]))));
    } catch { /* storage full or disabled: the layout just isn't kept */ }
  }

  // Place nodes that have no position yet, in slots around the main node: the user on the left, in
  // its row (the prompt arrow runs straight across), models on the right, tools above, subagents
  // below their parent. Existing nodes never move.
  function layout(g) {
    if (placeNodes(g, G.pos)) save();
  }
  // The same on any map of positions (key -> {x, y}). Returns whether it changed the map.
  function placeNodes(g, pos) {
    let added = false;
    const alt = i => (i % 2 ? -1 : 1) * Math.ceil(i / 2);
    const free = p => { for (const q of pos.values()) if (Math.hypot(p.x - q.x, p.y - q.y) < 125) return false; return true; };
    const placeNode = n => {
      // A subagent paired with the placeholder of its Agent call takes the placeholder's place:
      // that icon was on screen first and may have been dragged.
      if (n.altKey && n.altKey !== n.key && pos.has(n.altKey)) { pos.set(n.key, pos.get(n.altKey)); pos.delete(n.altKey); added = true; return; }
      if (pos.has(n.key)) return;
      if (n.kind === 'agent' && n.parentKey && n.parentKey !== n.key && g.nodes.has(n.parentKey)) placeNode(g.nodes.get(n.parentKey));
      const m = pos.get(MAIN) || { x: 0, y: 0 };
      const p = pos.get(n.parentKey) || m;
      const slot = {
        main: () => ({ x: 0, y: 0 }),
        user: i => ({ x: m.x - 400 - 140 * i, y: m.y }),
        model: i => ({ x: m.x + 430 + 160 * Math.floor(i / 7), y: m.y + alt(i % 7) * 135 }),
        tool: i => ({ x: m.x + alt(i % 8) * 210, y: m.y - 280 - 150 * Math.floor(i / 8) }),
        agent: i => ({ x: p.x + alt(i % 7) * 170, y: p.y + 250 + 160 * Math.floor(i / 7) }),
      }[n.kind];
      let pt = slot(0);
      for (let i = 0; i < 400 && !free(pt); i++) pt = slot(i + 1);
      pos.set(n.key, pt);
      added = true;
    };
    for (const n of [...g.nodes.values()].sort((a, b) => (a.kind === 'main' ? -1 : b.kind === 'main' ? 1 : a.first - b.first))) placeNode(n);
    // Positions of agent placeholders that were replaced by their real subagent.
    for (const k of [...pos.keys()]) if (k.startsWith('agent:call:') && !g.nodes.has(k)) { pos.delete(k); added = true; }
    return added;
  }

  // ------------------------------------------------------------ auto-arrange
  // Auto-arrange puts every icon on a grid and moves icons, one at a time or two by swapping,
  // until no move lowers the cost: arrows that cross, arrows that run through an icon or its
  // labels, and (a little) arrow length, so the drawing stays compact. Each pair of icons counts
  // once, as the straight line between them (the two arrows of a pair bend either side of it);
  // a terminal arc between two tool icons counts as the arc it is drawn as. Icons stay inside a
  // box sized to their number, so the drawing stays compact and readable. The search is
  // deterministic and starts from the positions it is given, so arranging again changes nothing
  // and a new icon moves only what it has to. It runs on the page's thread, so each arrangement
  // has one budget of work for all its searches: a very large session stops short, a little
  // more tangled (and arranging again may still move icons), instead of freezing the page.
  const CELL = { x: 250, y: 210 };
  // Costs: a crossing, an arrow through an icon, an arrow's label over an icon or over another
  // arrow's label, a cell of arrow length, and (when re-arranging for a new icon) an icon moved
  // away from its place. Search: how far an icon may move in one step (cells), at most how many
  // passes over all icons, rounds of settling a full arrangement, and the work one arrangement
  // may do, counted in what its cost evaluations compare (arrow against arrow or icon): enough
  // to settle a session of some 30 icons, about a second and a half on a recent laptop.
  const ARR = { cross: 100, through: 150, covered: 40, length: 3, stay: 25, reach: 3, passes: 12, settle: 6, work: 40e6 };
  // The width of a character in an arrow label's two lines (11px and 10px monospace).
  const LABEL_CH = { l1: 6.7, l2: 6.1 };
  // Where the drawing puts the label of a finished arrow along its curve (drawEdges).
  const labelT = cls => cls === 'tout' ? 0.66 : cls === 'tin' ? 0.34 : 0.5;

  // The arc a terminal-command arrow from a to b takes: tool icons share a row, so it bends
  // over the icons in between, on the side away from Claude Code (at m).
  function shellBend(a, b, m) {
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const side = (b.y - a.y) * ((a.x + b.x) / 2 - m.x) - (b.x - a.x) * ((a.y + b.y) / 2 - m.y);
    return Math.min(170, 30 + dist * 0.3) * (side >= 0 ? 1 : -1);
  }

  // The pairs of icons joined by at least one drawn arrow, each pair once:
  // [{ a, b, shell, from, to, labels }] (from and to: the direction of the terminal arc, for a
  // shell link; labels: the labels of its finished arrows, { from, to, along, shell, w1, w2 } with
  // the length of each line of text).
  function links(g) {
    const m = new Map();
    for (const e of g.edges.values()) {
      if (e.from === e.to || !g.nodes.has(e.from) || !g.nodes.has(e.to) || (!e.solid && !(e.pend > 0))) continue;
      const [a, b] = e.from < e.to ? [e.from, e.to] : [e.to, e.from];
      const k = a + '\n' + b;
      if (!m.has(k)) m.set(k, { a, b, shell: false, from: e.from, to: e.to, labels: [] });
      if (e.cls === 'shell') Object.assign(m.get(k), { shell: true, from: e.from, to: e.to });
      if (e.solid && e.l1) m.get(k).labels.push({ from: e.from, to: e.to, along: labelT(e.cls), shell: e.cls === 'shell', w1: e.l1.length, w2: (e.l2 || '').length });
    }
    return [...m.values()];
  }

  // The line a link is counted as (m: Claude Code's icon): its two ends, or points along a
  // terminal arc. It carries its bounding box (x0 … y1), for a quick reject, and the boxes its
  // arrows' labels cover (lbs), placed and sized the way the drawing places them (labelAt), since
  // a label can land on an icon or on another label even when the arrows themselves stay clear.
  function linkLine(l, pos, m) {
    const a = pos[l.f], b = pos[l.t];
    const pts = l.shell ? [0, 0.25, 0.5, 0.75, 1].map(curve(a, b, 0, 0, shellBend(a, b, m)).at) : [a, b];
    let x0 = pts[0].x, x1 = x0, y0 = pts[0].y, y1 = y0;
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i];
      if (p.x < x0) x0 = p.x; else if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; else if (p.y > y1) y1 = p.y;
    }
    const lbs = l.labels.map(lab => {
      const p = pos[lab.f], q = pos[lab.t];
      const bend = lab.shell ? shellBend(p, q, m) : Math.min(70, Math.hypot(q.x - p.x, q.y - p.y) * 0.2);
      const at = labelAt(curve(p, q, 0, 0, bend), lab.along), w = Math.max(lab.w1 * LABEL_CH.l1, lab.w2 * LABEL_CH.l2);
      const left = at.anchor === 'start' ? at.x : at.anchor === 'end' ? at.x - w : at.x - w / 2;
      return { x0: left, x1: left + w, y0: at.y - (lab.w2 ? 14 : 8), y1: at.y + (lab.w2 ? 16 : 8) };
    });
    return { p: pts, x0, y0, x1, y1, lbs };
  }

  // The box an icon and the labels under it cover.
  function nodeBox(n, p) {
    const r = R[n.kind] || 26;
    const text = Math.max(short(n.label || '', 28).length * 7.2, String(n.sub || '').length * 6.2, String(n.sub2 || '').length * 6.2);
    const hw = Math.max(r + 8, Math.min(110, text / 2 + 4));
    return { x0: p.x - hw, x1: p.x + hw, y0: p.y - r - 8, y1: p.y + r + (n.sub2 ? 50 : n.sub ? 37 : 24) };
  }

  const cross3 = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  // Whether segments pq and rs cross at a point inside both (touching ends do not count).
  function segsCross(p, q, r, s) {
    const d1 = cross3(r, s, p), d2 = cross3(r, s, q), d3 = cross3(p, q, r), d4 = cross3(p, q, s);
    return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
  }
  // Whether segment pq passes through box b (Liang–Barsky clipping).
  function segHitsBox(p, q, b) {
    const dx = q.x - p.x, dy = q.y - p.y;
    const lim = [0, 1];
    const clip = (den, num) => {
      if (den === 0) return num >= 0;
      const t = num / den;
      if (den < 0) { if (t > lim[1]) return false; if (t > lim[0]) lim[0] = t; } else { if (t < lim[0]) return false; if (t < lim[1]) lim[1] = t; }
      return true;
    };
    return clip(-dx, p.x - b.x0) && clip(dx, b.x1 - p.x) && clip(-dy, p.y - b.y0) && clip(dy, b.y1 - p.y) && lim[0] < lim[1];
  }
  const apart = (a, b) => a.x1 < b.x0 || b.x1 < a.x0 || a.y1 < b.y0 || b.y1 < a.y0;
  function linesCross(u, v) {
    if (apart(u, v)) return 0;
    let n = 0;
    for (let i = 1; i < u.p.length; i++) for (let j = 1; j < v.p.length; j++) if (segsCross(u.p[i - 1], u.p[i], v.p[j - 1], v.p[j])) n++;
    return n;
  }
  function lineHits(u, b) {
    if (apart(u, b)) return false;
    for (let i = 1; i < u.p.length; i++) if (segHitsBox(u.p[i - 1], u.p[i], b)) return true;
    return false;
  }
  const shares = (l, o) => l.a === o.a || l.a === o.b || l.b === o.a || l.b === o.b;
  // Whether one of a link's labels covers box b, and how many of the labels of two links overlap.
  const labelHits = (u, b) => u.lbs.some(x => !apart(x, b));
  const labelsMeet = (u, v) => { let n = 0; for (const x of u.lbs) for (const y of v.lbs) if (!apart(x, y)) n++; return n; };

  // A graph by index, for the cost: nodes, links ({ a, b, f(rom), t(o), shell } as node indexes)
  // and, per node, the links that touch it.
  function tangle(g, order = [...g.nodes.values()]) {
    const nodes = order, idx = new Map(nodes.map((n, i) => [n.key, i]));
    const ls = links(g).map(l => ({ a: idx.get(l.a), b: idx.get(l.b), f: idx.get(l.from), t: idx.get(l.to), shell: l.shell,
      labels: l.labels.map(x => ({ ...x, f: idx.get(x.from), t: idx.get(x.to) })) }));
    const inc = nodes.map(() => []);
    ls.forEach((l, j) => { inc[l.a].push(j); if (l.b !== l.a) inc[l.b].push(j); });
    return { nodes, ls, inc, main: idx.get(MAIN) ?? -1, shells: ls.flatMap((l, j) => l.shell ? [j] : []) };
  }
  const ORIGIN = { x: 0, y: 0 };
  const lineFor = (tg, j, pos) => linkLine(tg.ls[j], pos, tg.main >= 0 ? pos[tg.main] : ORIGIN);
  const linkLen = (l, pos) => Math.hypot(pos[l.a].x - pos[l.b].x, pos[l.a].y - pos[l.b].y) / CELL.x;

  // How tangled a drawing is: { crossings, through (arrows through an icon), covered (arrow
  // labels over an icon), overlaps (arrow labels over each other), length (in cells), cost }.
  function layoutStats(g, posMap) {
    const tg = tangle(g), pos = tg.nodes.map(n => posMap.get(n.key));
    if (pos.some(p => !p)) throw new Error('layoutStats: a node has no position');
    const lines = tg.ls.map((l, j) => lineFor(tg, j, pos)), boxes = tg.nodes.map((n, i) => nodeBox(n, pos[i]));
    let crossings = 0, through = 0, covered = 0, overlaps = 0, length = 0;
    tg.ls.forEach((l, i) => {
      for (let j = i + 1; j < tg.ls.length; j++) {
        if (!shares(l, tg.ls[j])) crossings += linesCross(lines[i], lines[j]);
        overlaps += labelsMeet(lines[i], lines[j]);
      }
      boxes.forEach((b, n) => {
        if (n === l.a || n === l.b) return;
        if (lineHits(lines[i], b)) through++;
        if (labelHits(lines[i], b)) covered++;
      });
      length += linkLen(l, pos);
    });
    return { crossings, through, covered, overlaps, length, cost: crossings * ARR.cross + through * ARR.through + (covered + overlaps) * ARR.covered + length * ARR.length };
  }

  // New positions for every node: the arrangement of `pos` (and, with `fresh`, also of the
  // default layout, keeping whichever is less tangled). Nodes without a position are placed
  // first as the default layout would. The grid is anchored at Claude Code's icon as it was, so
  // the drawing stays put and an icon that does not move keeps its exact place. The user's icon
  // always ends in the cell just left of Claude Code's. Every search draws on `work` (its `left`
  // goes down by what each cost evaluation compares); none starts or goes on once it is spent.
  function arrange(g, pos = new Map(), fresh = false, work = { left: ARR.work }) {
    const starts = [new Map(pos)];
    if (fresh && pos.size) starts.push(new Map());
    let best = null;
    for (const s of starts) {
      // Only a full arrangement (fresh) may move everything freely: a new icon moves only what it has to.
      const known = new Set(s.keys());
      placeNodes(g, s);
      const r = optimize(g, s, fresh ? new Set() : known, work);
      if (!best || r.cost < best.cost - 1e-6) best = r;
      // Starting over, a full arrangement also arranges with the user's icon anywhere, then
      // moves it beside Claude Code (swapping with the icon there) and arranges from that: the
      // pair is hard to move through a crowded drawing.
      if (fresh && !known.size && g.nodes.has(USER) && g.nodes.has(MAIN)) {
        const u = optimize(g, s, new Set(), work, false).pos, m = u.get(MAIN), you = u.get(USER);
        const to = { x: m.x - CELL.x, y: m.y };
        for (const [k, p] of u) if (k !== USER && p.x === to.x && p.y === to.y) u.set(k, you);
        u.set(USER, to);
        const r2 = optimize(g, u, new Set(), work);
        if (r2.cost < best.cost - 1e-6) best = r2;
      }
    }
    // A full arrangement settles: it is arranged again, fully and as a new icon would have it,
    // until neither changes it, so that arranging again changes nothing. Each round lowers the
    // cost, so this ends; so does running out of work.
    const all = new Set(g.nodes.keys());
    for (let i = 0; fresh && i < ARR.settle && work.left > 0; i++) {
      let next = null;
      for (const pay of [false, true]) {
        const r = optimize(g, new Map(best.pos), pay ? all : new Set(), work);
        if (r.cost < (next || best).cost - 1e-6) next = r;
      }
      if (!next) break;
      best = next;
    }
    return best.pos;
  }

  // stay: the nodes that cost ARR.stay to move from the cell they start in.
  // work: the budget it shares with the other searches of one arrangement (see arrange).
  // pinYou: keep the user's icon just left of Claude Code's (off only for a first try, in arrange).
  function optimize(g, start, stay = new Set(), work = { left: ARR.work }, pinYou = true) {
    const order = [...g.nodes.values()].sort((a, b) => (a.kind === 'main' ? -1 : b.kind === 'main' ? 1 : a.first - b.first || (a.key < b.key ? -1 : 1)));
    const tg = tangle(g, order), { nodes, ls, inc } = tg, N = nodes.length, L = ls.length;
    const at = new Map(), cell = [];   // "c,r" -> node index; node index -> [c, r]
    const ck = (c, r) => c + ',' + r;
    // The grid is anchored at Claude Code's icon. Icons stay inside a box of about two cells per
    // icon, a little wider than high like the screen, around the middle of the drawing, so that
    // the drawing stays compact and readable. When icons pay to move (stay), the box is centred on
    // them instead, so that it depends only on where they are, and grows if they do not fit: a
    // new icon never pushes the others in.
    const o = start.get(MAIN) || start.get(nodes[0]?.key) || ORIGIN;
    const fcell = nodes.map(n => { const p = start.get(n.key); return [(p.x - o.x) / CELL.x, (p.y - o.y) / CELL.y]; });
    const cols = Math.max(3, Math.ceil(Math.sqrt(N * 2.5 * 1.6))), rows = Math.max(3, Math.ceil(N * 2.5 / cols));
    const mid = k => Math.round(fcell.reduce((s, f) => s + f[k], 0) / (N || 1));
    const box = { c0: mid(0) - Math.floor((cols - 1) / 2), r0: mid(1) - Math.floor((rows - 1) / 2) };
    box.c1 = box.c0 + cols - 1; box.r1 = box.r0 + rows - 1;
    // The user's icon is not searched for (unless pinYou is off): it stays in the cell just left
    // of Claude Code's, so the prompt arrow runs straight across.
    const ui = nodes.findIndex(n => n.key === USER), mi = tg.main, youApart = pinYou && ui >= 0 && mi >= 0, placed = i => !(youApart && i === ui);
    const held = nodes.flatMap((n, i) => stay.has(n.key) && placed(i) ? [fcell[i].map(Math.round)] : []);
    if (held.length) {
      const hold = (k, lo, hi) => {
        const a = Math.min(...held.map(h => h[k])), b = Math.max(...held.map(h => h[k])), w = box[hi] - box[lo];
        if (b - a >= w) { box[lo] = a; box[hi] = b; return; }
        box[lo] = a - Math.floor((w - (b - a)) / 2); box[hi] = box[lo] + w;
      };
      hold(0, 'c0', 'c1'); hold(1, 'r0', 'r1');
    }
    const inBox = (c, r) => c >= box.c0 && c <= box.c1 && r >= box.r0 && r <= box.r1;
    // Snap to the grid; a cell outside the box or taken sends the node to the nearest free one.
    nodes.forEach((n, i) => {
      if (!placed(i)) return;
      const [fc, fr] = fcell[i];
      let c = Math.round(fc), r = Math.round(fr);
      if (at.has(ck(c, r)) || !inBox(c, r)) {
        let bestD = Infinity, bc = c, br = r;
        const far = Math.max(box.c1 - box.c0, box.r1 - box.r0) + Math.abs(c - box.c0) + Math.abs(r - box.r0) + 2;
        for (let rad = 1; rad <= far && (bestD === Infinity || rad <= Math.ceil(Math.sqrt(bestD)) + 1); rad++) {
          for (let dc = -rad; dc <= rad; dc++) for (let dr = -rad; dr <= rad; dr++) {
            if (Math.max(Math.abs(dc), Math.abs(dr)) !== rad || at.has(ck(c + dc, r + dr)) || !inBox(c + dc, r + dr)) continue;
            const d = (c + dc - fc) ** 2 + (r + dr - fr) ** 2;
            if (d < bestD - 1e-9) { bestD = d; bc = c + dc; br = r + dr; }
          }
        }
        c = bc; r = br;
      }
      at.set(ck(c, r), i); cell[i] = [c, r];
      if (youApart && i === mi) { at.set(ck(c - 1, r), ui); cell[ui] = [c - 1, r]; }
    });
    // Moves are [node, column, row]. The user's icon follows Claude Code (withYou adds its move);
    // a move is made only if no two icons end up in one cell.
    const youAt = (mv = []) => { const m = mv.find(x => x[0] === mi)?.slice(1) ?? cell[mi]; return [m[0] - 1, m[1]]; };
    const withYou = mv => {
      if (!youApart) return mv;
      const [c, r] = youAt(mv);
      return c === cell[ui][0] && r === cell[ui][1] ? mv : [...mv, [ui, c, r]];
    };
    const fitsGrid = mv => {
      const moving = new Set(mv.map(m => m[0])), to = new Set();
      for (const [, c, r] of mv) {
        const k = ck(c, r), w = at.get(k);
        if (to.has(k) || (w != null && !moving.has(w))) return false;
        to.add(k);
      }
      return true;
    };
    const pos = [], boxes = [];
    const put = (i, c, r) => { cell[i] = [c, r]; pos[i] = { x: c * CELL.x, y: r * CELL.y }; boxes[i] = nodeBox(nodes[i], pos[i]); };
    const moveTo = (i, c, r) => { at.set(ck(c, r), i); put(i, c, r); };
    const apply = mv => { for (const [i] of mv) at.delete(ck(...cell[i])); for (const [i, c, r] of mv) moveTo(i, c, r); };
    for (let i = 0; i < N; i++) put(i, ...cell[i]);
    const home = cell.map((c, i) => stay.has(nodes[i].key) ? c : null);
    const lines = ls.map((l, j) => lineFor(tg, j, pos));
    // The links whose line changes when the nodes in S move (marked in inT while in use).
    const inT = new Uint8Array(L);
    const touched = S => {
      const T = [];
      const add = j => { if (!inT[j]) { inT[j] = 1; T.push(j); } };
      for (const i of S) inc[i].forEach(add);
      if (S.includes(tg.main)) tg.shells.forEach(add);
      return T;
    };
    // The cost terms that change when the nodes in S move: links touching S against every link,
    // links touching S through every icon, every other link through the icons in S. Each takes
    // from the work budget what it compares.
    const partial = (S, T) => {
      work.left -= T.length * (L + T.length + N) + S.length * L;
      const tl = T.map(j => lineFor(tg, j, pos));
      let cost = 0;
      for (let i = 0; i < T.length; i++) {
        const l = ls[T[i]], u = tl[i];
        for (let j = 0; j < L; j++) if (!inT[j] && !shares(l, ls[j])) cost += ARR.cross * linesCross(u, lines[j]);
        for (let j = i + 1; j < T.length; j++) if (!shares(l, ls[T[j]])) cost += ARR.cross * linesCross(u, tl[j]);
        if (u.lbs.length) {
          for (let j = 0; j < L; j++) if (!inT[j]) cost += ARR.covered * labelsMeet(u, lines[j]);
          for (let j = i + 1; j < T.length; j++) cost += ARR.covered * labelsMeet(u, tl[j]);
        }
        for (let n = 0; n < N; n++) {
          if (n === l.a || n === l.b) continue;
          if (lineHits(u, boxes[n])) cost += ARR.through;
          if (labelHits(u, boxes[n])) cost += ARR.covered;
        }
        cost += ARR.length * linkLen(l, pos);
      }
      for (const n of S) {
        for (let j = 0; j < L; j++) {
          if (inT[j] || ls[j].a === n || ls[j].b === n) continue;
          if (lineHits(lines[j], boxes[n])) cost += ARR.through;
          if (labelHits(lines[j], boxes[n])) cost += ARR.covered;
        }
        if (home[n] && (home[n][0] !== cell[n][0] || home[n][1] !== cell[n][1])) cost += ARR.stay;
      }
      return cost;
    };
    for (let pass = 0; pass < ARR.passes && work.left > 0; pass++) {
      let improved = false;
      for (let k = 0; k < N && work.left > 0; k++) {
        if (!placed(k)) continue;
        const [c0, r0] = cell[k];
        // Candidate cells: around the node, and around the middle of the nodes it links to.
        const cand = new Set();
        for (let dc = -ARR.reach; dc <= ARR.reach; dc++) for (let dr = -ARR.reach; dr <= ARR.reach; dr++) if (dc || dr) cand.add(ck(c0 + dc, r0 + dr));
        if (inc[k].length) {
          const nb = inc[k].map(j => cell[ls[j].a === k ? ls[j].b : ls[j].a]);
          const bc = Math.round(nb.reduce((s, x) => s + x[0], 0) / nb.length), br = Math.round(nb.reduce((s, x) => s + x[1], 0) / nb.length);
          for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) if (bc + dc !== c0 || br + dr !== r0) cand.add(ck(bc + dc, br + dr));
        }
        let best = null, alone = null;   // alone: the cost terms of k by itself, the same for every free cell
        for (const key of cand) {
          if (work.left <= 0) break;
          const [c, r] = key.split(',').map(Number), u = at.get(key);
          if (!inBox(c, r) || (u != null && !placed(u))) continue;
          // k to the cell, swapping with the node there; Claude Code takes the user's icon along.
          const mv = withYou(u == null ? [[k, c, r]] : [[k, c, r], [u, c0, r0]]);
          if (!fitsGrid(mv) || !mv.every(m => inBox(m[1], m[2]))) continue;
          const S = mv.map(m => m[0]), T = touched(S), single = mv.length === 1;
          if (single && alone == null) alone = partial(S, T);
          const before = single ? alone : partial(S, T), back = mv.map(([i]) => [i, ...cell[i]]);
          apply(mv);
          const delta = partial(S, T) - before;
          apply(back);
          for (const j of T) inT[j] = 0;
          if (delta < -1e-6 && (!best || delta < best.delta - 1e-6)) best = { delta, mv, T };
        }
        if (best) {
          apply(best.mv);
          for (const j of best.T) lines[j] = lineFor(tg, j, pos);
          improved = true;
        }
      }
      if (!improved) break;
    }
    const out = new Map(nodes.map((n, i) => [n.key, { x: pos[i].x + o.x, y: pos[i].y + o.y }]));
    return { pos: out, cost: layoutStats(g, out).cost };   // compared without the cost of moving
  }
  // What a new arrangement is needed for: the icons and which of them are linked.
  const arrangeSig = g => [...g.nodes.keys()].sort().join('|') + '#' + links(g).map(l => l.a + '>' + l.b).sort().join('|');

  // ------------------------------------------------------------ drawing
  function spark(r, color) {
    let d = '';
    for (let i = 0; i < 12; i++) {
      const a = -Math.PI / 2 + i * Math.PI / 6 + (((i * 37) % 7) - 3) * 0.03;
      const len = r * (0.7 + 0.3 * (((i * 5) % 4) / 3));
      d += `M${(Math.cos(a) * r * 0.15).toFixed(1)} ${(Math.sin(a) * r * 0.15).toFixed(1)}L${(Math.cos(a) * len).toFixed(1)} ${(Math.sin(a) * len).toFixed(1)}`;
    }
    return sv('path', { d, class: 'spark', stroke: color, 'stroke-width': (r * 0.2).toFixed(1) });
  }
  // Codex's mark: a terminal prompt (>_), drawn in the spark's place and stroke.
  function prompt(r, color) {
    const p = v => (v * r).toFixed(1);
    return sv('path', { d: `M${p(-0.7)} ${p(-0.5)}L${p(-0.15)} 0L${p(-0.7)} ${p(0.5)}M${p(0)} ${p(0.55)}L${p(0.7)} ${p(0.55)}`,
      class: 'spark prompt', stroke: color, 'stroke-width': (r * 0.2).toFixed(1), 'stroke-linejoin': 'round' });
  }
  const mark = (n, r, color) => (n.mark === 'codex' ? prompt : spark)(r, color);
  const icon = (name, r) => sv('path', { class: 'icon', d: ICONS[name] || ICONS.tool, transform: `translate(${-r * 0.6} ${-r * 0.6}) scale(${(r * 1.2 / 24).toFixed(3)})` });

  function nodeContent(n) {
    const r = R[n.kind] || 26;
    const kids = [sv('circle', { class: 'halo', r: r + 7 })];
    if (n.kind === 'main') {
      kids.push(sv('circle', { class: 'body', r }), mark(n, r * 0.7, 'var(--ag)'));
    } else if (n.kind === 'agent') {
      const c = `hsl(${n.hue} 65% 60%)`;
      kids.push(sv('circle', { class: 'body', r, style: `stroke:${c}` }), mark(n, r * 0.62, c));
      if (n.status === 'running') kids.push(sv('circle', { class: 'spin', r: r + 4, style: `stroke:${c}` }));
      if (n.status === 'done' || n.status === 'failed') {
        kids.push(sv('circle', { class: 'badge-dot ' + n.status, cx: r * 0.72, cy: -r * 0.72, r: 8 }),
          sv('text', { class: 'badge-txt', x: r * 0.72, y: -r * 0.72 + 3.5, text: n.status === 'done' ? '✓' : '✗' }));
      }
    } else if (n.kind === 'model') {
      const c = modelColor(n.model);
      kids.push(sv('circle', { class: 'body', r, style: `stroke:${c}` }),
        sv('text', { class: modelMark(n.label).length > 1 ? 'model-ini wide' : 'model-ini', y: 8, style: `fill:${c}`, text: modelMark(n.label) }));
    } else if (n.kind === 'tool') {
      kids.push(sv('rect', { class: 'body', x: -r, y: -r, width: 2 * r, height: 2 * r, rx: 12 }), icon(n.icon, r));
      // Around the corners of the square: a task of this tool still runs in the background.
      if (n.status === 'running') kids.push(sv('circle', { class: 'spin', r: r + 7, style: 'stroke:var(--purple)' }));
    } else {
      kids.push(sv('circle', { class: 'ring', r: r + 5 }), sv('circle', { class: 'body', r }), icon('user', r));
    }
    kids.push(sv('text', { class: 'lbl', y: r + 18, text: short(n.label, 28) }));
    if (n.sub) kids.push(sv('text', { class: 'sub', y: r + 32, text: n.sub }));
    if (n.sub2) kids.push(sv('text', { class: 'sub', y: r + 45, text: n.sub2 }));
    kids.push(sv('title', { text: n.title || n.label }));
    return kids;
  }

  function drawNodes(g) {
    const layer = $('gNodes');
    for (const [k, ne] of G.nodeEls) if (!g.nodes.has(k)) { ne.g.remove(); G.nodeEls.delete(k); }
    for (const n of g.nodes.values()) {
      let ne = G.nodeEls.get(n.key);
      if (!ne) {
        ne = { g: sv('g', { 'data-key': n.key }), sig: null };
        bindNode(ne.g, n.key);
        layer.append(ne.g);
        G.nodeEls.set(n.key, ne);
        if (G.drawn) ne.appear = true;
      }
      const sel = G.sel === n.key;
      const sig = JSON.stringify([n.label, n.sub, n.sub2, n.status, n.title, n.hue, n.mark, sel]);
      if (ne.sig !== sig) {
        ne.sig = sig;
        ne.g.replaceChildren(...nodeContent(n));
        ne.g.setAttribute('class', `gn k-${n.kind}${n.mark ? ' m-' + n.mark : ''}${n.status ? ' st-' + n.status : ''}${sel ? ' sel' : ''}${ne.appear ? ' appear' : ''}`);
        ne.appear = false;
      }
      const p = shownPos(n.key);
      ne.g.setAttribute('transform', `translate(${p.x} ${p.y})`);
    }
  }

  // Where an icon is drawn: its position, or on its way there while an arrangement animates.
  function shownPos(k) {
    const p = G.pos.get(k), a = G.anim;
    if (!a || !p) return p;
    const f = a.from.get(k);
    if (!f) return p;
    const t = a.t;
    return { x: f.x + (p.x - f.x) * t, y: f.y + (p.y - f.y) * t };
  }

  function strokeWidth(e) {
    if (e.cls === 'mout' || e.cls === 'min') return 1.3 + Math.min(5, Math.log10(1 + e.w) * 0.8);
    if (e.cls === 'tout' || e.cls === 'tin' || e.cls === 'shell') return 1.3 + Math.min(3.5, Math.log2(1 + e.w) * 0.55);
    return 1.8;
  }

  // A quadratic curve from node a to node b, bent `bend` px to the left of its direction, so the
  // two arrows of a pair (a→b and b→a) separate. at(t) is a point on the curve, for its label;
  // nx is the x part of the direction the curve bends toward.
  function curve(a, b, ra, rb, bend) {
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    const c = { x: (a.x + b.x) / 2 + (dy / d) * bend, y: (a.y + b.y) / 2 - (dx / d) * bend };
    const toward = (p, q, dist) => { const l = Math.hypot(q.x - p.x, q.y - p.y) || 1; return { x: p.x + (q.x - p.x) / l * dist, y: p.y + (q.y - p.y) / l * dist }; };
    const p0 = toward(a, c, ra + 5), p2 = toward(b, c, rb + 9);
    return {
      d: `M${p0.x.toFixed(1)} ${p0.y.toFixed(1)}Q${c.x.toFixed(1)} ${c.y.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
      at: t => ({ x: (1 - t) ** 2 * p0.x + 2 * t * (1 - t) * c.x + t * t * p2.x, y: (1 - t) ** 2 * p0.y + 2 * t * (1 - t) * c.y + t * t * p2.y }),
      nx: Math.sign(bend) * dy / d,
    };
  }
  // A label at point t of a curve. On a steep arrow the text sits on the side the arrow bends
  // toward, so the labels of neighbouring arrows don't cover each other.
  function labelAt(cv, t) {
    const p = cv.at(t);
    if (cv.nx > 0.35) return { x: p.x + 5, y: p.y, anchor: 'start' };
    if (cv.nx < -0.35) return { x: p.x - 5, y: p.y, anchor: 'end' };
    return { x: p.x, y: p.y, anchor: null };
  }

  function drawEdges() {
    const g = G.model;
    if (!g) return;
    const now = performance.now();
    const paths = [], labels = [];
    // Flash an arrow whose numbers changed since the last frame (not on the first draw).
    const pulse = (key, sig) => {
      if (G.drawn && G.sigs.get(key) !== sig) G.pulses.set(key, now);
      G.sigs.set(key, sig);
      const t = G.pulses.get(key);
      return t != null && now - t < 1600 ? t : null;
    };
    const path = (cv, cls, width, t, title) => sv('path', {
      class: cls + (t != null ? ' pulse' : ''), d: cv.d, 'stroke-width': width.toFixed(2),
      'marker-end': `url(#mk-${cls.match(/\be-(\w+)/)[1]})`, style: t != null ? `animation-delay:${-(now - t)}ms` : null,
    }, sv('title', { text: title || '' }));
    for (const e of g.edges.values()) {
      const a = shownPos(e.from), b = shownPos(e.to);
      const na = g.nodes.get(e.from), nb = g.nodes.get(e.to);
      if (!a || !b || !na || !nb) continue;
      const ra = R[na.kind] || 26, rb = R[nb.kind] || 26;
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      let base = Math.min(70, dist * 0.2);
      if (e.cls === 'shell') base = shellBend(a, b, shownPos(MAIN) || { x: 0, y: 0 });
      const dim = G.sel && e.from !== G.sel && e.to !== G.sel;
      const cls = `edge e-${e.cls}${dim ? ' dim' : ''}`;
      // At most two arrows per direction: finished (solid) and in progress (dashed, further out).
      if (e.solid) {
        const cv = curve(a, b, ra, rb, base);
        const allRejected = e.cls === 'tout' && e.rejects === e.n - e.pend;
        paths.push(path(cv, cls + (e.live ? ' live' : '') + (e.cls === 'tin' && e.fails ? ' has-fail' : '') + (allRejected ? ' rej' : ''),
          strokeWidth(e), pulse(e.key, e.sig), e.title));
        if (e.l1) {
          // Arrows to tool icons crowd near the agent, so their labels go nearer the tool.
          const m = labelAt(cv, e.cls === 'tout' ? 0.66 : e.cls === 'tin' ? 0.34 : 0.5);
          labels.push(sv('text', { class: `elbl l-${e.cls}${dim ? ' dim' : ''}`, x: m.x.toFixed(1), y: (m.y - (e.l2 ? 3 : -4)).toFixed(1), style: m.anchor && 'text-anchor:' + m.anchor },
            sv('tspan', { class: 'l1', text: e.l1 }),
            e.l2 ? sv('tspan', { class: 'l2' + (e.fails || e.errors || e.rejects || e.refusals || e.fallbacks || e.discards ? ' bad' : ''), x: m.x.toFixed(1), dy: 13, text: e.l2 }) : null,
            sv('title', { text: e.title || '' })));
        }
      }
      if (e.pend > 0) {
        // Further out on the same side (a terminal arc can bend either way, so base may be negative).
        const cv = curve(a, b, ra, rb, e.solid ? base * 1.8 + (base < 0 ? -26 : 26) : base);
        paths.push(path(cv, cls + ' live', 1.8, pulse(e.key + '#pend', String(e.pend)), e.ptitle));
        // Its label sits off the solid arrow's, so the two don't line up.
        const m = labelAt(cv, !e.solid ? (e.cls === 'tout' ? 0.66 : 0.5) : e.cls === 'tout' ? 0.4 : e.cls === 'shell' ? 0.5 : 0.3);
        labels.push(sv('text', { class: `elbl l-${e.cls}${dim ? ' dim' : ''}`, x: m.x.toFixed(1), y: (m.y + 4).toFixed(1), style: m.anchor && 'text-anchor:' + m.anchor },
          sv('tspan', { class: 'l1', text: e.pl1 }), sv('title', { text: e.ptitle || '' })));
      }
    }
    $('gEdges').replaceChildren(...paths);
    $('gLabels').replaceChildren(...labels);
  }

  function applyView() {
    $('gViewport').setAttribute('transform', `translate(${G.view.x} ${G.view.y}) scale(${G.view.k})`);
  }
  function fit(pos = G.pos) {
    const svg = $('gSvg');
    const w = svg.clientWidth, h = svg.clientHeight;
    if (!w || !h || !pos.size) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    // Room above tool icons for the arcs of terminal-command arrows between them.
    const arcs = new Set();
    if (G.model) for (const e of G.model.edges.values()) if (e.cls === 'shell') { arcs.add(e.from); arcs.add(e.to); }
    for (const [k, p] of pos) {
      if (G.model && !G.model.nodes.has(k)) continue;
      x0 = Math.min(x0, p.x - 100); x1 = Math.max(x1, p.x + 100); y0 = Math.min(y0, p.y - (arcs.has(k) ? 140 : 60)); y1 = Math.max(y1, p.y + 125);
    }
    if (x0 === Infinity) return;
    const legend = 56;
    const k = Math.min(1.3, w / (x1 - x0), (h - legend) / (y1 - y0));
    G.view = { k, x: w / 2 - (x0 + x1) / 2 * k, y: (h - legend) / 2 - (y0 + y1) / 2 * k };
    applyView();
  }
  const toGraph = (cx, cy) => {
    const r = $('gSvg').getBoundingClientRect();
    return { x: (cx - r.left - G.view.x) / G.view.k, y: (cy - r.top - G.view.y) / G.view.k };
  };

  // ------------------------------------------------------------ interaction
  function bindNode(gEl, key) {
    let drag = null;
    gEl.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      gEl.setPointerCapture(ev.pointerId);
      settle();
      const p = G.pos.get(key), q = toGraph(ev.clientX, ev.clientY);
      drag = { dx: q.x - p.x, dy: q.y - p.y, sx: ev.clientX, sy: ev.clientY, moved: false };
      gEl.classList.add('dragging');
    });
    gEl.addEventListener('pointermove', ev => {
      if (!drag) return;
      if (!drag.moved && Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) < 4) return;
      drag.moved = true;
      const q = toGraph(ev.clientX, ev.clientY);
      const p = { x: q.x - drag.dx, y: q.y - drag.dy };
      G.pos.set(key, p);
      gEl.setAttribute('transform', `translate(${p.x} ${p.y})`);
      drawEdges();
    });
    const end = ev => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      gEl.classList.remove('dragging');
      if (gEl.hasPointerCapture(ev.pointerId)) gEl.releasePointerCapture(ev.pointerId);
      if (moved) { G.autoFit = false; setArrange(false); save(); } else if (ev.type === 'pointerup') select(G.sel === key ? null : key);
    };
    gEl.addEventListener('pointerup', end);
    gEl.addEventListener('pointercancel', end);
  }

  function bindOnce() {
    if (G.bound) return;
    G.bound = true;
    const svg = $('gSvg');
    let pan = null;
    svg.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      svg.setPointerCapture(ev.pointerId);
      pan = { sx: ev.clientX, sy: ev.clientY, x: G.view.x, y: G.view.y, moved: false };
      svg.classList.add('panning');
    });
    svg.addEventListener('pointermove', ev => {
      if (!pan) return;
      const dx = ev.clientX - pan.sx, dy = ev.clientY - pan.sy;
      if (!pan.moved && Math.hypot(dx, dy) < 4) return;
      pan.moved = true; G.autoFit = false;
      G.view.x = pan.x + dx; G.view.y = pan.y + dy;
      applyView();
    });
    const endPan = ev => {
      if (!pan) return;
      if (!pan.moved && ev.type === 'pointerup') select(null);
      pan = null;
      svg.classList.remove('panning');
    };
    svg.addEventListener('pointerup', endPan);
    svg.addEventListener('pointercancel', endPan);
    svg.addEventListener('wheel', ev => {
      ev.preventDefault();
      zoomAt(ev.clientX, ev.clientY, Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015)));
    }, { passive: false });
    $('gFit').addEventListener('click', () => { G.autoFit = true; fit(); });
    $('gZoomIn').addEventListener('click', () => zoomCenter(1.25));
    $('gZoomOut').addEventListener('click', () => zoomCenter(0.8));
    $('gReset').addEventListener('click', () => {
      G.pos.clear(); G.anim = null;
      try { localStorage.removeItem(storeKey(G.sid)); } catch { /* ignore */ }
      G.autoFit = true; G.nodeCount = 0; G.arrSig = '';
      scheduleRender();
    });
    $('gArrange').addEventListener('click', () => {
      setArrange(!G.arrange);
      if (G.arrange && G.model) { G.autoFit = true; G.arrSig = arrangeSig(G.model); arrangeTo(arrange(G.model, G.pos, true)); }
    });
    setArrange(G.arrange);
    $('gPanel').addEventListener('pointerdown', ev => ev.stopPropagation());
    // Refit when the drawing area changes size: window resizes, and the Setup panel opening or closing.
    new ResizeObserver(() => { if (G.autoFit && route.graph && !route.flow && G.model) fit(); }).observe(svg);
  }
  function setArrange(on) {
    G.arrange = on;
    const b = $('gArrange');
    b.setAttribute('aria-pressed', String(on));
    b.classList.toggle('on', on);
    try { localStorage.setItem(ARRANGE_KEY, on ? '1' : '0'); } catch { /* the choice just isn't kept */ }
  }
  // Move the icons to new positions, gliding there unless the system asks for less motion.
  function arrangeTo(target) {
    settle();
    const from = new Map();
    let moved = false;
    for (const [k, p] of target) {
      const q = G.pos.get(k);
      if (q) { from.set(k, q); if (q.x !== p.x || q.y !== p.y) moved = true; }
      G.pos.set(k, p);
    }
    save();
    if (G.autoFit) fit();
    if (!moved || !G.model) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { drawNodes(G.model); drawEdges(); return; }
    const t0 = performance.now(), anim = { from, t: 0 };
    G.anim = anim;
    const step = now => {
      if (G.anim !== anim) return;
      const u = Math.min(1, Math.max(0, (now - t0) / 450));
      anim.t = 1 - (1 - u) ** 3;
      if (u >= 1) G.anim = null;
      if (G.model) { drawNodes(G.model); drawEdges(); }
      if (G.anim === anim) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  // Ends an arrangement's animation at once (the icons jump to where they are going).
  function settle() {
    if (!G.anim) return;
    G.anim = null;
    if (G.model) { drawNodes(G.model); drawEdges(); }
  }

  function zoomAt(cx, cy, f) {
    const r = $('gSvg').getBoundingClientRect();
    const k = Math.max(0.15, Math.min(3, G.view.k * f));
    const px = cx - r.left, py = cy - r.top;
    G.view.x = px - (px - G.view.x) * (k / G.view.k);
    G.view.y = py - (py - G.view.y) * (k / G.view.k);
    G.view.k = k; G.autoFit = false;
    applyView();
  }
  function zoomCenter(f) { const r = $('gSvg').getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, f); }

  function select(key) {
    if (key !== G.sel) { G.callLimit = CALL_PAGE; G.callEls.clear(); }
    G.sel = key; G.panelSig = '';
    if (G.model) { drawNodes(G.model); drawEdges(); }
    renderPanel();
  }

  // ------------------------------------------------------------ details panel
  function nodeName(key) {
    const n = G.model?.nodes.get(key);
    if (!n) return key;
    return n.kind === 'agent' ? `${n.label}${n.desc ? ': ' + short(n.desc, 40) : ''}` : n.label;
  }

  function table(head, rows) {
    return el('table', { class: 'gtable' }, el('tr', null, head.map(h => el('th', { text: h }))),
      rows.map(r => el('tr', null, r.map(c => el('td', null, c)))));
  }

  function callList(list, max = 40) {
    const rows = list.slice(-max).reverse().map(c => {
      const st = c.rejected ? el('span', { class: 'bad', text: 'rejected' }) : c.running && c.bg ? el('span', { class: 'warn', text: 'running in the background' })
        : c.result || c.end ? (c.ok ? el('span', { class: 'ok', text: '✓' }) : el('span', { class: 'bad', text: '✗ ' + failure(c) }))
        : c.noResult ? el('span', { class: 'muted', text: c.noResult }) : el('span', { class: 'warn', text: 'running' });
      // A background task's end: how long it ran and what its notification said.
      const bg = c.bg && !c.running ? bgNote(c) + (c.end?.summary ? ': ' + c.end.summary : '') : '';
      return el('div', { class: 'gcall' },
        el('div', null, el('span', { class: 'time', text: fmtTime(c.ts) }), ' ', el('span', { class: 'toolname', text: c.label }), ' ', st,
          c.who !== MAIN ? el('span', { class: 'muted', text: ' · ' + nodeName(c.who) }) : null),
        el('div', { class: 'muted mono', text: oneLine((GROUP_OF.get(c.name)?.key === 'tool:terminal' && terminalCommand(c)) || toolParamsPreview(c.a), 200) }),
        bg ? el('div', { class: 'muted', text: oneLine(bg, 200) }) : null);
    });
    return [el('h4', { text: list.length > max ? `Latest ${max} of ${list.length} calls` : `Calls (${list.length})` }), ...rows];
  }

  // The list view's rows (session.rows) for the calls behind a model icon, newest first, each
  // once, with the agent that made it. A call whose row is missing is left out.
  function modelCalls(n, rows) {
    const byKey = new Map();
    for (const r of rows || []) if (r.type === 'api') for (const k of r.aliases) byKey.set(k, r);
    const seen = new Map();
    for (const c of n.list) {
      const r = c.keys.map(k => byKey.get(k)).find(Boolean);
      if (r) seen.set(r, c.who);
    }
    return [...seen].map(([row, who]) => ({ row, who })).sort((x, y) => y.row.ts - x.row.ts);
  }

  // One model call: the facts of its list row, and on a click (or Enter or Space) the same
  // details (Overview, Request, Response, Raw JSON) as the row has in the list. A call is open
  // under every key of its row, so it stays open when a response body merges its rows. The panel
  // is rebuilt on every new event of the session: a call whose row is unchanged keeps its element,
  // and open details whose events are unchanged keep theirs, so what was expanded in them stays.
  function modelCallEl(row, who, next) {
    const v = row.view, ids = [...row.aliases].map(k => G.sid + '|' + k), open = ids.some(id => G.openCalls.has(id));
    const name = nodeName(who), sig = [row.events.map(e => e.id).join(','), open, name, v.badge, v.l1, v.l2].join('|');
    const prev = G.callEls.get(row.key);
    if (prev && prev.sig === sig) { next.set(row.key, prev); return prev.el; }
    const head = el('div', { class: 'gch', tabindex: 0, role: 'button', 'aria-expanded': String(open) },
      el('div', null, el('span', { class: 'time', text: fmtTime(v.time), title: new Date(v.time).toISOString() }), ' ',
        el('span', { class: 'badge ' + v.cls, text: v.badge }), ' ',
        v.qsrc && v.qsrc !== 'main' ? el('span', { class: 'pill', text: v.qsrc }) : null,
        v.stop && v.stop !== 'end_turn' && v.stop !== 'tool_use' && !(v.stop === 'refusal' && v.refusal) ? el('span', { class: 'pill warn', text: v.stop }) : null,
        el('span', { class: 'muted', text: name })),
      el('div', { class: 'gstats' }, tokCell(v.tokens), v.cost != null ? ' · ' + fmtCost(v.cost) : '', v.dur != null ? ' · ' + fmtDur(v.dur) : ''),
      v.l1 ? el('div', { class: 'mono', text: oneLine(v.l1, 240) }) : null,
      v.l2 ? el('div', { class: 'muted', text: v.l2 }) : null);
    const box = el('div', { class: 'gcall gmcall' + (open ? ' open' : ''), 'data-row': row.key }, head);
    const toggle = () => {
      for (const id of ids) open ? G.openCalls.delete(id) : G.openCalls.add(id);
      G.panelSig = ''; renderPanel();
    };
    head.addEventListener('click', () => {
      if (window.getSelection().toString()) return;   // don't toggle when selecting text
      toggle();
    });
    head.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.preventDefault();   // Space would scroll the panel
      toggle();
    });
    const entry = { sig, el: box, head };
    if (open) {
      const detSig = row.events.map(e => e.id).join(',');
      entry.detSig = detSig;
      entry.det = prev?.det && prev.detSig === detSig ? prev.det : el('div', { class: 'r-detail' }, el('div', { class: 'muted', text: 'loading…' }));
      if (entry.det !== prev?.det) buildDetail(row, entry.det);
      box.append(entry.det);
    }
    next.set(row.key, entry);
    return box;
  }

  function modelCallList(n, rows) {
    const list = modelCalls(n, rows);
    const next = new Map();
    const shown = list.slice(0, G.callLimit).map(x => modelCallEl(x.row, x.who, next));
    // A call that newer ones pushed behind Show more keeps its element for when it is shown again.
    for (const x of list.slice(G.callLimit)) { const e = G.callEls.get(x.row.key); if (e) next.set(x.row.key, e); }
    G.callEls = next;
    if (!list.length) return [];
    const max = G.callLimit;
    const more = el('button', { class: 'gmore', text: `Show ${Math.min(CALL_PAGE, list.length - max)} more` });
    more.addEventListener('click', () => { G.callLimit += CALL_PAGE; G.panelSig = ''; renderPanel(); });
    return [el('h4', { text: list.length > max ? `Latest ${max} of ${list.length} calls` : `Calls (${list.length}), newest first` }),
      el('div', { class: 'muted', text: 'Click a call, or press Enter on it, for its request and response.' }),
      ...shown,
      list.length > max ? more : null];
  }

  // Puts `wanted` in `parent` in order, leaving an element that stays where it is: one that is
  // moved or taken out of the page loses its scroll positions.
  function reconcile(parent, wanted) {
    const keep = new Set(wanted);
    for (const c of [...parent.childNodes]) if (!keep.has(c)) c.remove();
    let cur = parent.firstChild;
    for (const w of wanted) {
      if (cur === w) { cur = cur.nextSibling; continue; }
      parent.insertBefore(w, cur);
    }
  }

  function shellList(list, max = 40) {
    const rows = list.slice(-max).reverse().map(x => el('div', { class: 'gcall' },
      el('div', null, el('span', { class: 'time', text: fmtTime(x.c.ts) }), shellStatus(x.c), ' ', el('span', { class: 'mono', text: x.files.join(', ') || '?' }),
        x.c.who !== MAIN ? el('span', { class: 'muted', text: ' · ' + nodeName(x.c.who) }) : null),
      el('div', { class: 'muted mono', text: '$ ' + oneLine(x.cmd, 200) })));
    return [el('h4', { text: (list.length > max ? `Latest ${max} of ${list.length}` : `${list.length}`) + ' via terminal commands (read from the command text)' }), ...rows];
  }

  // What the open panel shows depends on: the icon, its session's events, the full events read so
  // far, and how many of its calls still run (a call stops running as time passes, with no event).
  const panelKey = (sel, n, s) => [sel, s?.events.length || 0, fullVer, (n.list || []).filter(c => c.running).length].join('|');

  function renderPanel() {
    const panel = $('gPanel');
    const g = G.model, n = G.sel && g?.nodes.get(G.sel);
    if (!n) { panel.hidden = true; return; }
    const sig = panelKey(G.sel, n, G.session);
    if (sig === G.panelSig && !panel.hidden) return;
    G.panelSig = sig;
    const scroll = panel.scrollTop;
    const close = el('button', { class: 'gclose', text: '×', title: 'Close' });
    close.addEventListener('click', () => select(null));
    const body = [];
    const outEdges = [...g.edges.values()].filter(e => e.from === n.key), inEdges = [...g.edges.values()].filter(e => e.to === n.key);
    const tokRows = (edges, which) => edges.filter(e => e.cls === 'mout').map(e => {
      const down = g.edges.get(e.to + '>' + e.from);
      const other = which === 'model' ? nodeName(e.from) : g.nodes.get(e.to).label;
      return [other, String(e.n), fmtTok(e.tin + e.cr + e.cw), fmtTok(down?.tout || 0), money(e.cost)];
    });
    if (n.kind === 'main' || n.kind === 'agent') {
      const facts = n.kind === 'main'
        ? { session: G.sid, prompts: g.nodes.get(USER)?.list.length || 0, model_calls: n.calls, cost: money(n.cost), 'session total cost (incl. subagents)': money(G.session.cost) }
        : { type: n.type, description: n.desc, agent_id: n.id, started_by: nodeName(n.parentKey), status: n.status, started: fmtDate(n.first),
          duration: n.duration != null ? fmtDur(n.duration) : '', model_calls: n.calls, cost: money(n.cost), tool_calls: n.toolCalls,
          'tool uses (subagent_completed)': n.rec?.completed?.attrs?.total_tool_uses, 'model switched': n.swap || null };
      body.push(kvGrid(facts));
      if (n.prompt) body.push(el('h4', { text: 'Prompt (from the Agent tool call)' }), el('pre', { class: 'code', text: n.prompt }));
      const mrows = tokRows(outEdges, 'agent');
      if (mrows.length) body.push(el('h4', { text: 'Model calls' }), table(['model', 'calls', 'sent', 'received', 'cost'], mrows));
      const trows = outEdges.filter(e => e.cls === 'tout').map(e => {
        const back = g.edges.get(e.to + '>' + e.from);
        return [g.nodes.get(e.to).label, String(e.n), String(back?.fails || 0), fmtBytes(back?.bytes || 0)];
      });
      if (trows.length) body.push(el('h4', { text: 'Tools' }), table(['tool', 'calls', 'failed', 'result size'], trows));
      const subs = outEdges.filter(e => e.cls === 'spawn' && e.n).map(e => [nodeName(e.to), g.nodes.get(e.to).status || '']);
      if (subs.length) body.push(el('h4', { text: 'Subagents started' }), table(['subagent', 'status'], subs));
    } else if (n.kind === 'model') {
      body.push(kvGrid({ model: n.model, calls: n.calls, errors: n.fails, refused: n.refusals || null,
        'refused, then answered by another model': n.fallbacks || null, 'discarded by Claude Code': n.discards || null, cost: money(n.cost) }));
      body.push(el('h4', { text: 'Callers' }), table(['agent', 'calls', 'sent', 'received', 'cost'], tokRows(inEdges, 'model')));
      body.push(...modelCallList(n, G.session?.rows));
    } else if (n.kind === 'tool') {
      if (n.names.size) body.push(table(['tool', 'calls'], [...n.names].map(([k, v]) => [k, String(v)])));
      const by = inEdges.filter(e => e.cls === 'tout').map(e => [nodeName(e.from), String(e.n)]);
      if (by.length > 1) body.push(el('h4', { text: 'Callers' }), table(['agent', 'calls'], by));
      if (n.shellOut?.length) {
        // Per file: what the terminal commands did to it.
        const files = new Map();
        for (const x of n.shellOut) for (const f of x.files) {
          if (!f) continue;
          const r = files.get(f) || { read: 0, write: 0, search: 0, web: 0 };
          r[x.kind]++; files.set(f, r);
        }
        const cols = Object.entries(SHELL_KIND).map(([k, v]) => [k, v.label]).filter(([k]) => n.shellOut.some(x => x.kind === k));
        body.push(el('h4', { text: `Files and URLs named in commands (${files.size})` }),
          el('div', { class: 'muted', text: 'Targets named in the command text (redirections and the files given to cat, sed, tee, cp, grep, curl, Get-Content and the like), counted per command. A command may not have reached its target: a branch not taken, a failure.' }),
          table(['file', ...cols.map(([, h]) => h)], [...files].slice(0, 200).map(([f, r]) =>
            [el('span', { class: 'path', text: f }), ...cols.map(([k]) => r[k] ? String(r[k]) : '')])));
      }
      if (n.shell?.length) body.push(...shellList(n.shell));
      if (n.list.length || !n.shell?.length) body.push(...callList(n.list));
    } else if (n.kind === 'user') {
      body.push(el('h4', { text: `Prompts (${n.list.length})` }));
      for (const e of n.list.slice(-30).reverse()) {
        const p = e.attrs.prompt ?? e.attrs.prompt_text;
        body.push(el('div', { class: 'gcall' }, el('span', { class: 'time', text: fmtTime(e.ts_ms) }), ' ',
          (p && p !== '<REDACTED>') ? oneLine(p, 300) : el('span', { class: 'muted', text: `(hidden, ${e.attrs.prompt_length ?? '?'} chars)` })));
      }
    }
    // A call whose head has the focus keeps it, also when its element is rebuilt (opened, closed, changed).
    const fe = document.activeElement, focusRow = fe?.classList?.contains('gch') && panel.contains(fe) ? fe.parentNode.getAttribute('data-row') : null;
    const head = el('div', { class: 'ghead' }, el('b', { text: nodeName(n.key) }), close);
    if (!G.panelBody || G.panelBody.parentNode !== panel) {
      G.panelBody = el('div', { class: 'gbody' });
      panel.replaceChildren(head, G.panelBody);
    } else panel.replaceChild(head, panel.firstChild);
    reconcile(G.panelBody, body.filter(Boolean));
    const focusHead = focusRow && G.callEls.get(focusRow)?.head;
    if (focusHead && document.activeElement !== focusHead) focusHead.focus();
    // Wider while a call's details are open: they hold request and response bodies.
    panel.classList.toggle('wide', !!panel.querySelector('.gmcall.open'));
    panel.hidden = false;
    panel.scrollTop = scroll;
  }

  // ------------------------------------------------------------ entry point
  function updateSessionSelect(list, sid) {
    const sel = $('gSession');
    const sig = sid + '|' + list.map(s => s.id + (s.title || '')).join('|');
    if (sig === G.optsSig) return;
    G.optsSig = sig;
    const opts = list.map(s => el('option', { value: s.id, text: `${fmtDate(s.first)} · ${s.title ? oneLine(s.title, 70) : 'Session ' + s.id.slice(0, 8)}` }));
    if (!list.some(s => s.id === sid)) opts.unshift(el('option', { value: sid, text: 'Session ' + sid }));
    sel.replaceChildren(...opts);
    sel.value = sid;
  }

  // The session's title and whether it is active, in the bar both visual views share.
  function headline(s) {
    $('gTitle').textContent = s ? (s.title ? oneLine(s.title, 120) : 'Session ' + s.id.slice(0, 8)) : '';
    $('gLive').textContent = s && s.exited == null && Date.now() - s.last < 120000 ? '● active' : '';
  }

  function render(list, sid) {
    bindOnce();
    if (sid !== G.sid) load(sid);
    updateSessionSelect(list, sid);
    const s = S.sessions.get(sid);
    G.session = s || null;
    const empty = $('gEmpty');
    if (!s) {
      G.model = null;
      drawNodes({ nodes: new Map() }); $('gEdges').replaceChildren(); $('gLabels').replaceChildren();
      headline(null);
      empty.hidden = false;
      empty.textContent = S.loaded ? 'No session with this id. It may have been deleted from data/.' : 'Loading…';
      return;
    }
    empty.hidden = true;
    const g = buildGraph(s);
    G.model = g;
    layout(g);
    if (G.arrange) {
      const sig = arrangeSig(g);
      // The first arrangement of a session (opened, reloaded or reset) is a full one; after that
      // a new icon or link moves only what it has to.
      if (sig !== G.arrSig) { const full = !G.arrSig; G.arrSig = sig; arrangeTo(arrange(g, G.pos, full)); }
    }
    drawNodes(g);
    drawEdges();
    const nAgents = [...g.nodes.values()].filter(n => n.kind === 'agent').length;
    const nModels = [...g.nodes.values()].filter(n => n.kind === 'model').length;
    const nTools = [...g.nodes.values()].filter(n => n.kind === 'tool').length;
    headline(s);
    $('gTotals').textContent = `${plural(nAgents, 'subagent')} · ${plural(nModels, 'model')} · ${plural(nTools, 'tool group')} · ${plural(s.apis, 'API call')} · ${money(s.cost)}`;
    if (G.autoFit && g.nodes.size !== G.nodeCount) fit();
    else applyView();
    G.nodeCount = g.nodes.size;
    G.drawn = true;
    renderPanel();
  }

  // graphEvents, canonAgent, shellEffects, taskNotice, callList, panelKey, modelCalls, modelCallList and reconcile are exported for the tests (tests/js); convPos,
  // supersededCalls, dismissedSuggestions, cancelledCalls, retriedCalls, userPromptTimes, NO_RESPONSE, CANCELLED_WHY, discardedCalls,
  // discardedBodies, finishedTools, sentAt and exitedAt are shared with the list view.
  // arrange, layoutStats and placeNodes (the default layout) are exported for the tests too.
  // toolGroup, AGENT_TOOLS, HANDBACK_TOOLS, updateSessionSelect, headline, field, taskNotice, bodyNotices and agentMessage are shared with the
  // flow view (flow.js).
  return { ARR, render, buildGraph, toolGroup, AGENT_TOOLS, HANDBACK_TOOLS, updateSessionSelect, headline, field, taskNotice, bodyNotices, bodyLaunches, agentMessage, callList, panelKey, modelCalls, modelCallList, reconcile, modelShort, modelColor, modelMark, toolQuery, graphEvents, canonAgent, shellEffects, convPos, supersededCalls, dismissedSuggestions, cancelledCalls, retriedCalls, userPromptTimes, NO_RESPONSE, CANCELLED_WHY, discardedCalls, discardedBodies, finishedTools, sentAt, exitedAt, arrange, layoutStats, placeNodes, arrangeSig };
})();
