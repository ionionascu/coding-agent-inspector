//! What a terminal command names as its targets: the files it reads or writes, the places it
//! searches, the URLs it fetches, and the code it runs. Read from the command's text with the
//! rules of `rules` (see rules/shell.toml), never from what ran: the telemetry logs only the
//! text. The page draws the Terminal icon's arrows from it (`command_effects`, sent with each
//! event that carries a terminal command, see `Event::lite_json`), so it is computed from the
//! whole command, also when the page gets the event cut off, and with the rules of the running
//! inspector, also for sessions stored before.

use crate::model::Event;
use crate::proxy::{TOOL_CALL, TOOL_RESULT};
use crate::rules::{Cmdlet, CodeOperands, OptionStyle, Program, RULES, Role, Rules};
use crate::shell::{self, Command, Part, Word};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

// Limits. The server reads a command as it takes in its event (see `Event::lite_json`), so
// reading one must stay quick whatever its text. A command line longer than MAX_COMMAND_BYTES,
// or one whose reading reaches any of the limits below, is not read at all: like a script file,
// it is only listed as code run (`Effects::unread`), never read in part.

/// A command line is read up to this long.
const MAX_COMMAND_BYTES: usize = 1 << 20;
/// Code inside code (bash -c "python3 -c …") is read this many levels deep.
const MAX_DEPTH: usize = 6;
/// A for loop goes over at most this many values, and a word stands for at most this many.
const MAX_VALUES: usize = 256;
/// The work one command line may take, all its parts together: each command read (once per
/// value of a loop's variable) costs 1 and 1 per argument, a word built from variables 1 per KiB,
/// and code read again or searched 1 per KiB. Nested loops multiply.
const MAX_WORK: usize = 1 << 16;
/// A word built from variables is at most this long.
const MAX_WORD_BYTES: usize = 64 * 1024;
/// A command passes at most this many arguments on to its program.
const MAX_ARGS: usize = 10_000;
/// A command line names at most this many targets of each kind, and runs this much code.
const MAX_TARGETS: usize = 1000;
/// Shell words that come before a command, not commands themselves.
const KEYWORDS: &[&str] = &[
    "then", "do", "else", "elif", "if", "while", "until", "!", "{", "}",
];
/// Builtins whose arguments are assignments (export A=1).
const ASSIGNERS: &[&str] = &["export", "local", "readonly", "declare", "typeset"];

/// Code a command runs: a script file, a module, or code given inline.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize)]
pub struct Run {
    pub program: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub inline: bool,
    /// Too long or complex to read: what it names is not known.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unread: bool,
}

#[cfg_attr(not(test), allow(dead_code))] // read by the examples' test
impl Run {
    /// As the rules' examples write it.
    pub fn describe(&self) -> String {
        if self.unread {
            format!("{} (not read: too long or complex)", self.program)
        } else if let Some(s) = &self.script {
            format!("{} {s}", self.program)
        } else if let Some(m) = &self.module {
            format!("{} module {m}", self.program)
        } else if self.inline {
            format!(
                "{} (inline {})",
                self.program,
                self.language.as_deref().unwrap_or("code")
            )
        } else {
            self.program.clone()
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Effects {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub read: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub write: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub search: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub web: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<Run>,
    /// What the lists hold, to keep each target once.
    #[serde(skip)]
    seen: HashSet<(Role, String)>,
    #[serde(skip)]
    seen_runs: HashSet<Run>,
    /// A list reached MAX_TARGETS.
    #[serde(skip)]
    full: bool,
}

/// Not a target: nothing, stdin, xargs' {}, a device, $null, or a word that is only a command
/// substitution (its own commands are read instead).
fn is_target(v: &str) -> bool {
    let subst = (v.starts_with("$(") && v.ends_with(')'))
        || (v.len() > 1 && v.starts_with('`') && v.ends_with('`'));
    !(v.is_empty()
        || v == "-"
        || v == "{}"
        || v.starts_with("/dev/")
        || v.eq_ignore_ascii_case("$null")
        || subst)
}

impl Effects {
    fn add(&mut self, role: Role, v: &str) {
        let list = match role {
            Role::Read => &mut self.read,
            Role::Write => &mut self.write,
            Role::Search => &mut self.search,
            Role::Web => &mut self.web,
            Role::None => return,
        };
        if is_target(v) && self.seen.insert((role, v.to_string())) {
            if list.len() < MAX_TARGETS {
                list.push(v.to_string());
            } else {
                self.full = true;
            }
        }
    }
    fn run(&mut self, r: Run) {
        if self.seen_runs.insert(r.clone()) {
            if self.runs.len() < MAX_TARGETS {
                self.runs.push(r);
            } else {
                self.full = true;
            }
        }
    }
    /// A command line too long or complex to read: only that its code runs is known.
    fn unread(ps: bool) -> Effects {
        let shell = if ps { "powershell" } else { "shell" };
        Effects {
            runs: vec![Run {
                program: shell.to_string(),
                language: Some(shell.to_string()),
                inline: true,
                unread: true,
                ..Run::default()
            }],
            ..Effects::default()
        }
    }
    /// A command line too long or complex to read (see `unread`): what it names is unknown,
    /// not nothing.
    pub fn is_unread(&self) -> bool {
        self.runs.iter().any(|r| r.unread)
    }
    pub fn is_empty(&self) -> bool {
        self.read.is_empty()
            && self.write.is_empty()
            && self.search.is_empty()
            && self.web.is_empty()
            && self.runs.is_empty()
    }
    pub fn to_json(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// A program's arguments, split.
#[derive(Default)]
struct Parsed {
    /// Options with their values, as named (`-o`, `--output`).
    opts: Vec<(String, Vec<String>)>,
    ops: Vec<String>,
    /// Where the operands after `--` start in `ops`.
    dashdash: Option<usize>,
    /// The index in the arguments of the first operand.
    first_operand: Option<usize>,
    /// The arguments after a code_rest_options option.
    code_rest: Option<Vec<String>>,
}

impl Parsed {
    /// Whether an option of the list is given ("NAME=VALUE": with that value).
    fn has(&self, p: &Program, list: &[String]) -> bool {
        self.opts.iter().any(|(n, vals)| {
            list.iter().any(|e| match e.split_once('=') {
                Some((en, ev)) => p.same(en, n) && vals.last().is_some_and(|v| v == ev),
                None => p.same(e, n),
            })
        })
    }
    fn value(&self, p: &Program, list: &[String]) -> Option<String> {
        self.opts
            .iter()
            .rev()
            .find(|(n, _)| list.iter().any(|e| p.same(e, n)))
            .and_then(|(_, v)| v.last().cloned())
    }
}

fn parse_args(p: &Program, args: &[String]) -> Parsed {
    let mut r = Parsed::default();
    let mut dd = false;
    let mut i = 0;
    let take = |i: &mut usize, n: usize| -> Vec<String> {
        let vals: Vec<String> = args.iter().skip(*i + 1).take(n).cloned().collect();
        *i += n;
        vals
    };
    while i < args.len() {
        let a = &args[i];
        if dd || a.len() < 2 || !a.starts_with('-') {
            r.first_operand.get_or_insert(i);
            r.ops.push(a.clone());
            if p.options_end_at_operand && !dd {
                r.ops.extend(args[i + 1..].iter().cloned());
                break;
            }
        } else if a == "--" {
            dd = true;
            r.dashdash = Some(r.ops.len());
        } else if p.code_rest_options.iter().any(|o| p.same(o, a)) {
            r.code_rest = Some(args[i + 1..].to_vec());
            break;
        } else if a.starts_with("--") || p.option_style == OptionStyle::Words {
            match a.split_once('=').filter(|_| a.starts_with("--")) {
                Some((name, v)) => r.opts.push((name.to_string(), vec![v.to_string()])),
                None => {
                    let vals = take(&mut i, p.values_of(a));
                    r.opts.push((a.clone(), vals));
                }
            }
        } else {
            // -abc, -n5, -o file
            let chars: Vec<char> = a.chars().skip(1).collect();
            for (j, ch) in chars.iter().enumerate() {
                let name = format!("-{ch}");
                // The rest of the cluster is built only for the option that takes it as its
                // value: building it for every flag would take time in the square of its length.
                let rest = || chars[j + 1..].iter().collect::<String>();
                if p.values_of(&name) > 0 {
                    let vals = if j + 1 == chars.len() {
                        take(&mut i, 1)
                    } else {
                        vec![rest()]
                    };
                    r.opts.push((name, vals));
                    break;
                }
                if p.attached_options.contains(&name) {
                    r.opts.push((name, vec![rest()]));
                    break;
                }
                r.opts.push((name, vec![]));
            }
        }
        i += 1;
    }
    r
}

/// `find [-H|-L|-P|-D OPTS|-OLEVEL] [PATH…] EXPRESSION`: the paths are its operands, and the
/// expression is read as options with their values (`-fprint FILE`), as the rule says; the
/// other words of the expression (tests, `(`, `!`) are not operands. The command of `-exec`,
/// `-execdir`, `-ok` and `-okdir` (to `;`, or `{} +`) is not find's: it is returned apart, to be
/// read as a command of its own.
fn find_args(p: &Program, args: &[String]) -> (Parsed, Vec<Vec<String>>) {
    let mut i = 0;
    while let Some(a) = args.get(i) {
        match a.as_str() {
            "-H" | "-L" | "-P" => i += 1,
            "-D" => i += 2,
            o if o.starts_with("-O") => i += 1,
            _ => break,
        }
    }
    let i = i.min(args.len());
    let paths = args[i..]
        .iter()
        .take_while(|a| !a.starts_with(['-', '!', '(', ')']))
        .count();
    let (mut expr, mut nested) = (vec![], vec![]);
    let mut j = i + paths;
    while j < args.len() {
        // A test's arguments go with it (-name '-exec' is a name), as many as the rule says.
        let n = p.values_of(&args[j]);
        if n > 0 {
            let to = (j + 1 + n).min(args.len());
            expr.extend_from_slice(&args[j..to]);
            j = to;
        } else if matches!(args[j].as_str(), "-exec" | "-execdir" | "-ok" | "-okdir") {
            let from = j + 1;
            let mut k = from;
            while k < args.len() && !(args[k] == ";" || (args[k] == "+" && args[k - 1] == "{}")) {
                k += 1;
            }
            nested.push(args[from..k].to_vec());
            j = k + 1;
        } else {
            expr.push(args[j].clone());
            j += 1;
        }
    }
    let mut r = parse_args(p, &expr);
    r.ops = args[i..i + paths].to_vec();
    r.dashdash = None;
    r.first_operand = None;
    (r, nested)
}

/// The name a program is known by: the last part of its path, without `.exe`.
fn base_name(word: &str, ps: bool) -> String {
    let seps: &[char] = if ps { &['/', '\\'] } else { &['/'] };
    let base = word.rsplit(seps).next().unwrap_or(word);
    match base.len().checked_sub(4) {
        Some(k) if base.is_char_boundary(k) && base[k..].eq_ignore_ascii_case(".exe") => {
            base[..k].to_string()
        }
        _ => base.to_string(),
    }
}

/// `NAME=value`: the name and the value's word.
fn assignment(w: &Word) -> Option<(String, Word)> {
    let Some(Part::Lit(first)) = w.parts.first() else {
        return None;
    };
    let (name, rest) = first.split_once('=')?;
    let mut chars = name.chars();
    if !chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return None;
    }
    let mut parts = vec![];
    if !rest.is_empty() {
        parts.push(Part::Lit(rest.to_string()));
    }
    parts.extend(w.parts[1..].iter().cloned());
    Some((name.to_string(), Word { parts }))
}

/// Whether the literal a code pattern found, ending at `end` (before its closing quote), is a
/// whole argument: the argument, statement or line ends after it, or a word follows (Ruby's
/// `do`, Perl's `or`). Not when an operator builds a longer name from it ('dir/' + name,
/// '{}.txt'.format(n)): its text is then only a part of the name. Inside a call's parentheses
/// (`in_call`) a line break ends nothing, so what follows it counts.
fn whole_literal(code: &str, end: usize, in_call: bool) -> bool {
    let mut rest = code[end..].chars().peekable();
    if matches!(rest.peek(), Some('\'' | '"' | '`')) {
        rest.next();
    }
    let blank = |c: &char| matches!(c, ' ' | '\t') || (in_call && matches!(c, '\n' | '\r'));
    match rest.find(|c| !blank(c)) {
        None | Some('\n' | '\r' | ',' | ')' | ']' | '}' | ';') => true,
        Some(c) => c.is_alphabetic() || c == '_',
    }
}

/// Whether a pattern's match opens a bracket before the literal it found (`open(`, `Dir[`).
/// Brackets inside quoted text ('draft).txt') open or close nothing.
fn opens_call(before: &str) -> bool {
    let (mut depth, mut quote, mut escaped) = (0i64, None, false);
    for c in before.chars() {
        match quote {
            _ if escaped => escaped = false,
            Some(_) if c == '\\' => escaped = true,
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None => match c {
                '\'' | '"' | '`' => quote = Some(c),
                '(' | '[' => depth += 1,
                ')' | ']' => depth -= 1,
                _ => {}
            },
        }
    }
    depth > 0
}

struct Walk<'r> {
    rules: &'r Rules,
    fx: Effects,
    /// The values the line gave its variables so far (a for loop gives several).
    env: HashMap<String, Vec<String>>,
    depth: usize,
    /// The work done so far (see MAX_WORK).
    work: usize,
    /// A limit was reached: the line is not read (see MAX_COMMAND_BYTES).
    over: bool,
}

impl<'r> Walk<'r> {
    fn new(rules: &'r Rules) -> Self {
        Walk {
            rules,
            fx: Effects::default(),
            env: HashMap::new(),
            depth: 0,
            work: 0,
            over: false,
        }
    }

    /// What the line named, unless reading it reached a limit.
    fn finish(self, ps: bool) -> Effects {
        if self.over || self.fx.full {
            Effects::unread(ps)
        } else {
            self.fx
        }
    }

    /// Spend `n` of the work budget: false once it is spent, or another limit was reached.
    fn spend(&mut self, n: usize) -> bool {
        self.work = self.work.saturating_add(n);
        self.over |= self.work > MAX_WORK;
        !self.over
    }

    fn line(&mut self, src: &str, ps: bool) {
        self.over |= self.depth > MAX_DEPTH;
        if !self.spend(1 + src.len() / 1024) {
            return;
        }
        self.depth += 1;
        let (cmds, too_deep) = shell::parse_checked(src, ps);
        self.over |= too_deep;
        for c in cmds {
            self.command(&c, ps);
        }
        self.depth -= 1;
    }

    /// The values of a word: a variable the line set is put in, any other stays as written.
    fn expand(&mut self, w: &Word) -> Vec<String> {
        self.values(w).unwrap_or_else(|| vec![w.text()])
    }

    /// The values of a word, or `None` when building them reaches a limit (more than MAX_VALUES
    /// of them, or one longer than MAX_WORD_BYTES). The bytes are charged to the work budget
    /// before they are built: assignments that each double a value cost one command each, but
    /// their value grows exponentially. Each value is built once, from its parts.
    fn values(&mut self, w: &Word) -> Option<Vec<String>> {
        let env = &self.env;
        // The values of each part that is a variable the line set.
        let vals: Vec<Option<&Vec<String>>> = w
            .parts
            .iter()
            .map(|p| match p {
                Part::Var { name, .. } => env.get(name).filter(|v| !v.is_empty()),
                _ => None,
            })
            .collect();
        let (mut count, mut longest, mut vars) = (1usize, 0usize, false);
        for (p, v) in w.parts.iter().zip(&vals) {
            match (p, v) {
                (_, Some(v)) => {
                    vars = true;
                    count = count.saturating_mul(v.len());
                    let most = v.iter().map(String::len).max().unwrap_or(0);
                    longest = longest.saturating_add(most);
                }
                (Part::Lit(s) | Part::Subst(s) | Part::Var { raw: s, .. }, None) => {
                    longest = longest.saturating_add(s.len());
                }
            }
        }
        if !vars {
            return Some(vec![w.text()]);
        }
        // As `spend`, field by field: `env` is still borrowed.
        self.work = self
            .work
            .saturating_add(count.saturating_mul(longest) / 1024);
        self.over |= count > MAX_VALUES || longest > MAX_WORD_BYTES || self.work > MAX_WORK;
        if self.over {
            return None;
        }
        // Value k takes, of each variable with several values, the value its digit in k gives
        // (the last one's digit changing fastest), as a shell expands the words of nested loops.
        let several: Vec<usize> = (0..vals.len())
            .filter(|&i| vals[i].is_some_and(|v| v.len() > 1))
            .collect();
        let mut pick = vec![0; vals.len()];
        let out = (0..count)
            .map(|k| {
                let mut rest = k;
                for &i in several.iter().rev() {
                    let n = vals[i].map_or(1, Vec::len);
                    pick[i] = rest % n;
                    rest /= n;
                }
                let mut out = String::with_capacity(longest);
                for (i, (p, v)) in w.parts.iter().zip(&vals).enumerate() {
                    match (p, v) {
                        (_, Some(v)) => out.push_str(&v[pick[i]]),
                        (Part::Lit(s) | Part::Subst(s) | Part::Var { raw: s, .. }, None) => {
                            out.push_str(s);
                        }
                    }
                }
                out
            })
            .collect();
        Some(out)
    }

    /// The values of a word, when all of it is known (and not too long).
    fn resolved(&mut self, w: &Word) -> Option<Vec<String>> {
        let known = w.parts.iter().all(|p| match p {
            Part::Lit(_) => true,
            Part::Var { name, .. } => self.env.get(name).is_some_and(|v| !v.is_empty()),
            Part::Subst(_) => false,
        });
        if known { self.values(w) } else { None }
    }

    fn set(&mut self, name: String, value: &Word) {
        match self.resolved(value) {
            Some(v) if v.len() == 1 => {
                self.env.insert(name, v);
            }
            _ => {
                self.env.remove(&name);
            }
        }
    }

    /// A command, once for each value of a variable it uses that holds several (a for loop's).
    fn command(&mut self, cmd: &Command, ps: bool) {
        if !self.spend(1) {
            return;
        }
        let words = cmd.words.iter().chain(cmd.redirs.iter().map(|r| &r.target));
        let multi = words.flat_map(|w| &w.parts).find_map(|p| match p {
            Part::Var { name, .. } if self.env.get(name).is_some_and(|v| v.len() > 1) => {
                Some(name.clone())
            }
            _ => None,
        });
        let Some(name) = multi else {
            return self.simple(cmd, ps);
        };
        let vals = self.env[&name].clone();
        for v in &vals {
            self.env.insert(name.clone(), vec![v.clone()]);
            self.command(cmd, ps);
        }
        // The loop goes on for the commands after this one, unless this one set the variable.
        if self
            .env
            .get(&name)
            .is_some_and(|v| v.len() == 1 && Some(&v[0]) == vals.last())
        {
            self.env.insert(name, vals);
        }
    }

    fn simple(&mut self, cmd: &Command, ps: bool) {
        for r in &cmd.redirs {
            let role = if r.op == "<" { Role::Read } else { Role::Write };
            for t in self.expand(&r.target) {
                self.fx.add(role, &t);
            }
        }
        let words = &cmd.words;
        if words.is_empty() {
            return;
        }
        // Only assignments (after keywords: `do f=x`) set the line's variables.
        let is_keyword = |w: &Word| w.literal().is_some_and(|l| KEYWORDS.contains(&l.as_str()));
        let assigns = &words[words.iter().take_while(|w| is_keyword(w)).count()..];
        if !ps && !assigns.is_empty() && assigns.iter().all(|w| assignment(w).is_some()) {
            for (name, value) in assigns.iter().filter_map(assignment) {
                self.set(name, &value);
            }
            return;
        }
        let mut k = 0;
        while k < words.len() && !ps {
            if assignment(&words[k]).is_some() {
                k += 1;
                continue;
            }
            let Some(name) = words[k].literal() else {
                break;
            };
            if KEYWORDS.contains(&name.as_str()) {
                k += 1;
                continue;
            }
            let Some(prefix) = self.rules.prefixes.get(&name) else {
                break;
            };
            k += 1;
            while let Some(o) = words
                .get(k)
                .and_then(Word::literal)
                .filter(|o| o.len() > 1 && o.starts_with('-'))
            {
                k += 1;
                if prefix.value_options.contains(&o) {
                    k += 1;
                }
            }
            k += prefix.skip_words;
        }
        let Some(head) = words.get(k) else { return };
        let Some(prog) = self.resolved(head).and_then(|v| v.into_iter().next()) else {
            return;
        };
        let rest = &words[k + 1..];
        if !ps {
            match prog.as_str() {
                "for" => return self.for_loop(rest),
                "read" => {
                    for w in rest.iter().filter_map(Word::literal) {
                        self.env.remove(&w);
                    }
                    return;
                }
                "case" | "select" | "function" => return,
                p if ASSIGNERS.contains(&p) => {
                    for (name, value) in rest.iter().filter_map(assignment) {
                        self.set(name, &value);
                    }
                    return;
                }
                _ => {}
            }
        }
        let args: Vec<String> = rest
            .iter()
            .flat_map(|w| self.expand(w))
            .take(MAX_ARGS + 1)
            .collect();
        self.over |= args.len() > MAX_ARGS;
        if !self.spend(args.len()) {
            return;
        }
        let base = base_name(&prog, ps);
        let seps: &[char] = if ps { &['/', '\\'] } else { &['/'] };
        let shown = prog.rsplit(seps).next().unwrap_or(&prog).to_string();
        if ps {
            let lower = base.to_lowercase();
            let rules = self.rules;
            if let Some(c) = rules.cmdlet(&lower) {
                let native = rules.ps_native_aliases.contains(&lower);
                // -Path, -Recurse: PowerShell-style parameters
                let ps_params = args.iter().any(|a| {
                    let mut ch = a.chars();
                    ch.next() == Some('-')
                        && ch.next().is_some_and(|c| c.is_ascii_uppercase())
                        && ch.next().is_some_and(|c| c.is_ascii_lowercase())
                });
                if !native || ps_params {
                    return self.cmdlet(c, &args);
                }
            }
            return self.program(&lower, &shown, &prog, &args, cmd.input.as_deref());
        }
        self.program(&base, &shown, &prog, &args, cmd.input.as_deref());
    }

    /// `for NAME in WORDS`: NAME takes each of the words, when all of them are known.
    fn for_loop(&mut self, rest: &[Word]) {
        let Some(name) = rest.first().and_then(Word::literal) else {
            return;
        };
        let mut vals = vec![];
        let listed = rest
            .get(1)
            .and_then(Word::literal)
            .is_some_and(|w| w == "in");
        for w in rest.iter().skip(2) {
            match self.resolved(w).filter(|_| listed) {
                Some(v) => vals.extend(v),
                None => {
                    vals.clear();
                    break;
                }
            }
        }
        if listed && !vals.is_empty() {
            self.over |= vals.len() > MAX_VALUES;
            self.env.insert(name, vals);
        } else {
            self.env.remove(&name);
        }
    }

    /// A program by the name it is looked up by (`name`) and shown as (`shown`); `word` is the
    /// command word as written.
    fn program(
        &mut self,
        name: &str,
        shown: &str,
        word: &str,
        args: &[String],
        input: Option<&str>,
    ) {
        let rules = self.rules;
        match rules.program(name) {
            Some(p) => self.apply(p, shown, args, input),
            // A program run by its path (./deploy.sh) runs code of its own.
            None if word.contains('/') => self.fx.run(Run {
                program: word.to_string(),
                ..Run::default()
            }),
            None => {}
        }
    }

    fn apply(&mut self, p: &Program, shown: &str, args: &[String], input: Option<&str>) {
        let end = args
            .iter()
            .position(|a| p.stop_at.iter().any(|s| p.same(s, a)))
            .unwrap_or(args.len());
        let args = &args[..end];
        let parsed = match p.handler.as_deref() {
            Some("find") => {
                let (parsed, nested) = find_args(p, args);
                for words in nested {
                    let words = words.into_iter().map(|a| Word {
                        parts: vec![Part::Lit(a)],
                    });
                    let cmd = Command {
                        words: words.collect(),
                        ..Command::default()
                    };
                    self.command(&cmd, false);
                }
                parsed
            }
            _ => parse_args(p, args),
        };
        if !p.subcommands.is_empty() {
            if let Some(i) = parsed.first_operand
                && let Some(sp) = p.subcommands.get(&args[i])
            {
                self.apply(sp, shown, &args[i + 1..], input);
            }
            return;
        }
        let mut named: HashSet<Role> = HashSet::new();
        let mut target = |fx: &mut Effects, role: Role, v: &str| {
            named.insert(role);
            fx.add(role, v);
        };
        for (name, vals) in &parsed.opts {
            if let Some(r) = p.option_role(name)
                && let Some(t) = r.pick(vals)
            {
                target(&mut self.fx, r.role(), t);
            }
        }
        let keep = |v: &String| !p.ignore_re.as_ref().is_some_and(|re| re.is_match(v));
        let split = parsed
            .dashdash
            .filter(|_| p.after_dashdash.is_some())
            .unwrap_or(parsed.ops.len());
        let mut ops: Vec<String> = parsed.ops[..split]
            .iter()
            .filter(|v| keep(v))
            .cloned()
            .collect();
        let after: Vec<String> = parsed.ops[split..]
            .iter()
            .filter(|v| keep(v))
            .cloned()
            .collect();

        if let Some(lang) = &p.language {
            let mut code = parsed.value(p, &p.code_options);
            if let Some(rest) = &parsed.code_rest {
                code = Some(rest.join(" "));
            }
            match p.code_operands {
                Some(CodeOperands::First) if code.is_none() && !ops.is_empty() => {
                    code = Some(ops.remove(0));
                }
                Some(CodeOperands::All) if code.is_none() => {
                    code = Some(args.join(" "));
                    ops.clear();
                }
                _ => {}
            }
            let module = parsed.value(p, &p.module_options);
            let mut script = parsed.value(p, &p.script_options);
            if code.is_none()
                && module.is_none()
                && script.is_none()
                && p.script_operand
                && !ops.is_empty()
            {
                script = Some(ops.remove(0)).filter(|s| s != "-");
            }
            if code.is_none() && module.is_none() && script.is_none() {
                code = input.map(str::to_string);
            }
            if let Some(c) = code {
                self.code(lang, shown, &c);
            }
            let run = |r: Run| Run {
                program: shown.to_string(),
                language: Some(lang.clone()),
                ..r
            };
            if let Some(s) = script {
                self.fx.add(Role::Read, &s);
                self.fx.run(run(Run {
                    script: Some(s),
                    ..Run::default()
                }));
            }
            if let Some(m) = module {
                self.fx.run(run(Run {
                    module: Some(m),
                    ..Run::default()
                }));
            }
        }

        if ops.first().is_some_and(|o| p.drop_first_if.contains(o)) {
            ops.remove(0);
        }
        if p.skip_operands > 0 && !parsed.has(p, &p.skip_unless) {
            ops.drain(..p.skip_operands.min(ops.len()));
        }
        let rest_at = p.positional.len().min(ops.len());
        for (role, v) in p.positional.iter().zip(&ops) {
            target(&mut self.fx, *role, v);
        }
        let mut ops = ops.split_off(rest_at);
        let role = if p.operands != Role::None && parsed.has(p, &p.in_place) {
            Role::Write
        } else {
            p.operands
        };
        if let Some(last_role) = p.last_operand
            && !parsed.has(p, &p.last_operand_unless)
            && let Some(last) = ops.pop()
        {
            target(&mut self.fx, last_role, &last);
        }
        for v in &ops {
            target(&mut self.fx, role, v);
        }
        for v in &after {
            target(&mut self.fx, p.after_dashdash.unwrap_or(role), v);
        }
        let default_role = if p.operands == Role::None {
            Role::Search
        } else {
            p.operands
        };
        if let Some(d) = &p.no_operands
            && !named.contains(&default_role)
            && (p.no_operands_needs.is_empty() || parsed.has(p, &p.no_operands_needs))
        {
            self.fx.add(default_role, d);
        }
    }

    /// Code a program runs inline: commands are read as commands, other code with the patterns
    /// of rules/code.toml.
    fn code(&mut self, lang: &str, program: &str, code: &str) {
        self.fx.run(Run {
            program: program.to_string(),
            language: Some(lang.to_string()),
            inline: true,
            ..Run::default()
        });
        match lang {
            "shell" => self.line(code, false),
            "powershell" => self.line(code, true),
            _ => {
                let rules = self.rules;
                if let Some(l) = rules.languages.get(lang)
                    && self.spend(1 + code.len() / 1024)
                {
                    for (role, re) in &l.compiled {
                        for c in re.captures_iter(code) {
                            if let Some(m) = c.iter().skip(1).flatten().next()
                                && let Some(all) = c.get(0)
                                && whole_literal(
                                    code,
                                    m.end(),
                                    opens_call(&code[all.start()..m.start()]),
                                )
                            {
                                self.fx.add(*role, m.as_str());
                            }
                        }
                    }
                }
            }
        }
    }

    /// A PowerShell cmdlet: its parameters, named, abbreviated or by position.
    fn cmdlet(&mut self, c: &Cmdlet, args: &[String]) {
        let rules = self.rules;
        // A list given as a, b or a ,b arrives as several words: join them back.
        let mut words: Vec<String> = vec![];
        for a in args {
            match words.last_mut() {
                Some(last) if last.ends_with(',') || a.starts_with(',') => last.push_str(a),
                _ => words.push(a.clone()),
            }
        }
        let mut named: Vec<(String, Option<String>)> = vec![];
        let set =
            |named: &mut Vec<(String, Option<String>)>, k: String, v: Option<String>| match named
                .iter_mut()
                .find(|(n, _)| *n == k)
            {
                Some(e) => e.1 = v,
                None => named.push((k, v)),
            };
        let mut pos = vec![];
        let mut i = 0;
        while i < words.len() {
            let w = &words[i];
            let param = w.strip_prefix('-').filter(|r| {
                let mut ch = r.chars();
                ch.next().is_some_and(|c| c.is_ascii_alphabetic())
            });
            let Some(param) = param else {
                pos.push(w.clone());
                i += 1;
                continue;
            };
            let (pname, value) = match param.split_once(':') {
                Some((n, v)) => (n, Some(v.to_string())),
                None => (param, None),
            };
            let mut p = pname.to_lowercase();
            if let Some(full) = rules.ps_parameter_aliases.get(&p) {
                p = full.clone();
            }
            let takes =
                |p: &String| rules.ps_value_parameters.contains(p) || c.roles.contains_key(p);
            if !takes(&p) && p.len() >= 3 {
                // an abbreviation of a path parameter
                let full: Vec<&String> = c.roles.keys().filter(|r| r.starts_with(&p)).collect();
                if let [one] = full[..] {
                    p = one.clone();
                }
            }
            if value.is_some() {
                set(&mut named, p, value);
            } else if takes(&p) {
                i += 1;
                set(&mut named, p, words.get(i).cloned());
            }
            i += 1;
        }
        let has = |named: &[(String, Option<String>)], k: &str| named.iter().any(|(n, _)| n == k);
        let free: Vec<&String> = c.positional.iter().filter(|p| !has(&named, p)).collect();
        for (k, v) in free.into_iter().zip(pos) {
            set(&mut named, k.clone(), Some(v));
        }
        let get = |k: &str| {
            named
                .iter()
                .find(|(n, _)| n == k)
                .and_then(|(_, v)| v.clone())
        };
        let mut add = |role: Role, v: &str| {
            for f in v.split(',').map(str::trim) {
                self.fx.add(role, f);
            }
        };
        if c.handler.as_deref() == Some("new-item") {
            let (dir, name) = (get("path"), get("name"));
            let target = match (dir, name) {
                (Some(d), Some(n)) => format!("{}/{n}", d.trim_end_matches(['/', '\\'])),
                (None, Some(n)) => n,
                (Some(d), None) => d,
                (None, None) => return,
            };
            return add(Role::Write, &target);
        }
        for (p, v) in &named {
            if let (Some(role), Some(v)) = (c.roles.get(p), v) {
                add(*role, v);
            }
        }
        if let Some(d) = &c.default_path
            && !has(&named, "path")
            && !has(&named, "literalpath")
        {
            add(c.roles.get("path").copied().unwrap_or(Role::Search), d);
        }
    }
}

/// What a command line names, read as a POSIX shell (or PowerShell, `ps`) reads it.
pub fn command_effects(src: &str, ps: bool) -> Effects {
    command_effects_with(&RULES, src, ps)
}

pub fn command_effects_with(rules: &Rules, src: &str, ps: bool) -> Effects {
    if src.len() > MAX_COMMAND_BYTES {
        return Effects::unread(ps);
    }
    let mut w = Walk::new(rules);
    w.line(src, ps);
    w.finish(ps)
}

/// What a command given as its words names. The agent's own shell running a command line
/// (Codex's ["bash", "-lc", "…"]) is how the command runs, not code the command runs: the line is
/// read as the command.
pub fn argv_effects(argv: &[String]) -> Effects {
    if let Some((line, ps)) = agent_shell(argv) {
        return command_effects(line, ps);
    }
    let mut w = Walk::new(&RULES);
    let words = argv
        .iter()
        .map(|a| Word {
            parts: vec![Part::Lit(a.clone())],
        })
        .collect();
    if argv.iter().map(String::len).sum::<usize>() > MAX_COMMAND_BYTES {
        return Effects::unread(false);
    }
    w.command(
        &Command {
            words,
            ..Command::default()
        },
        false,
    );
    w.finish(false)
}

/// `[SHELL, FLAG…, LINE]` where the last flag gives the line to run: `-c` (`-lc`, …) for a POSIX
/// shell, `-Command` (`-c`) for PowerShell.
fn agent_shell(argv: &[String]) -> Option<(&str, bool)> {
    let (shell, rest) = argv.split_first()?;
    let (line, flags) = rest.split_last()?;
    let last = flags.last()?;
    if !flags.iter().all(|f| f.starts_with('-')) {
        return None;
    }
    match base_name(shell, true).to_ascii_lowercase().as_str() {
        "bash" | "sh" | "zsh" | "dash" | "ksh" | "ash" | "mksh"
            if !last.starts_with("--")
                && last.ends_with('c')
                && last[1..].chars().all(|c| c.is_ascii_alphabetic()) =>
        {
            Some((line, false))
        }
        "pwsh" | "powershell"
            if last.eq_ignore_ascii_case("-command") || last.eq_ignore_ascii_case("-c") =>
        {
            Some((line, true))
        }
        _ => None,
    }
}

/// Claude Code's tools that run a terminal command (Bash, PowerShell; Monitor watches one).
const CLAUDE_TERMINAL: &[&str] = &[
    "Bash",
    "PowerShell",
    "BashOutput",
    "KillShell",
    "KillBash",
    "Monitor",
];
/// Codex's tools that run one (as `assets/codex.js` lists them).
const CODEX_TERMINAL: &[&str] = &[
    "exec_command",
    "shell",
    "local_shell",
    "shell_command",
    "container.exec",
    "unified_exec",
];

/// Whether a tool event is of a tool the page draws as a terminal (the Terminal group of
/// `TOOL_GROUPS` in assets/graph.js): one that runs a command, or Codex's `write_stdin`, which
/// writes to one still running. Not an MCP server's tool of the same name (Codex names its
/// server in `mcp_server`), which the page draws as its server's.
pub fn terminal_tool(e: &Event) -> bool {
    let a = &e.attrs;
    a.get("tool_name").and_then(Value::as_str).is_some_and(|t| {
        CLAUDE_TERMINAL.contains(&t) || CODEX_TERMINAL.contains(&t) || t == "write_stdin"
    }) && a.get("mcp_server").is_none_or(|v| v.is_null() || v == "")
}

/// A JSON object, logged as text or as an object.
fn object(v: Option<&Value>) -> Option<Map<String, Value>> {
    match v? {
        Value::Object(o) => Some(o.clone()),
        Value::String(s) => match serde_json::from_str(s).ok()? {
            Value::Object(o) => Some(o),
            _ => None,
        },
        _ => None,
    }
}

/// What the terminal command of a tool event names, for the page (`None`: not a terminal
/// command, or one that names nothing). Claude Code logs the command in `tool_parameters`
/// (`full_command`, with OTEL_LOG_TOOL_DETAILS=1), its tool input, or the `claude_code.tool`
/// span's `full_command`; Codex in its arguments (`cmd` or `command`, text or words).
pub fn event_effects(e: &Event) -> Option<Value> {
    let a = &e.attrs;
    let tool = a.get("tool_name")?.as_str()?;
    let str_of = |o: Option<Map<String, Value>>, k: &str| {
        o.and_then(|o| o.get(k)?.as_str().map(str::to_string))
    };
    let fx = match (e.kind.as_str(), e.name.as_str()) {
        ("log", "tool_decision" | "tool_result") | ("span", "claude_code.tool")
            if CLAUDE_TERMINAL.contains(&tool) =>
        {
            let cmd = str_of(object(a.get("tool_parameters")), "full_command")
                .or_else(|| str_of(object(a.get("tool_input")), "command"))
                .or_else(|| a.get("full_command")?.as_str().map(str::to_string))?;
            command_effects(&cmd, tool == "PowerShell")
        }
        // A call the proxy read from a response: Claude Code's tools by name, any other agent's
        // terminal tool by the names Codex gives its own.
        ("log", TOOL_CALL | TOOL_RESULT) if CLAUDE_TERMINAL.contains(&tool) => {
            let cmd = str_of(object(a.get("tool_input")), "command")?;
            command_effects(&cmd, tool == "PowerShell")
        }
        ("log", "codex.tool_decision" | "codex.tool_result" | TOOL_CALL | TOOL_RESULT)
            if CODEX_TERMINAL.contains(&tool) =>
        {
            let args = object(a.get("arguments").or_else(|| a.get("tool_input")))?;
            match args.get("cmd").or_else(|| args.get("command"))? {
                Value::String(s) => command_effects(s, false),
                Value::Array(v) => argv_effects(
                    &v.iter()
                        .map(|x| x.as_str().map_or_else(|| x.to_string(), str::to_string))
                        .collect::<Vec<_>>(),
                ),
                _ => return None,
            }
        }
        _ => return None,
    };
    (!fx.is_empty()).then(|| fx.to_json())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::Example;
    use serde_json::json;

    /// The server's terminal tools are the page's Terminal group (`TOOL_GROUPS` in
    /// assets/graph.js), so `/api/explain` takes the commands the page offers, and only those.
    #[test]
    fn terminal_tools_are_the_pages() {
        let js = include_str!("../assets/graph.js");
        let start = js.find("['terminal', 'Terminal', 'terminal', [").unwrap();
        let group = &js[start..start + js[start..].find("]]").unwrap()];
        let names: Vec<&str> = group.split('\'').skip(7).step_by(2).collect();
        assert_eq!(
            (names.first(), names.last()),
            (Some(&"Bash"), Some(&"unified_exec"))
        );
        let tool = |t: &str| event("log", "tool_result", json!({"tool_name": t}));
        for t in &names {
            assert!(terminal_tool(&tool(t)), "{t}");
        }
        for t in ["Read", "Agent", "exec", "apply_patch", "mcp__x__Bash", ""] {
            assert!(!terminal_tool(&tool(t)), "{t}");
        }
    }

    fn sorted(v: &[String]) -> Vec<String> {
        let mut v = v.to_vec();
        v.sort();
        v
    }

    /// The effects as an example writes them, sorted.
    fn as_example(fx: &Effects) -> [Vec<String>; 5] {
        let mut runs: Vec<String> = fx.runs.iter().map(Run::describe).collect();
        runs.sort();
        [
            sorted(&fx.read),
            sorted(&fx.write),
            sorted(&fx.search),
            sorted(&fx.web),
            runs,
        ]
    }
    fn expected(e: &Example) -> [Vec<String>; 5] {
        [
            sorted(&e.read),
            sorted(&e.write),
            sorted(&e.search),
            sorted(&e.web),
            sorted(&e.runs),
        ]
    }

    fn check(rules: &Rules, where_: &str, e: &Example, ps: bool, failures: &mut Vec<String>) {
        let got = as_example(&command_effects_with(rules, &e.cmd, ps));
        if got != expected(e) {
            failures.push(format!(
                "{where_}: {:?}\n  expected read {:?} write {:?} search {:?} web {:?} runs {:?}\n  got      read {:?} write {:?} search {:?} web {:?} runs {:?}",
                e.cmd, e.read, e.write, e.search, e.web, e.runs, got[0], got[1], got[2], got[3], got[4]
            ));
        }
    }

    /// The examples of a set of rules that do not hold, and how many there are.
    fn example_failures(rules: &Rules) -> (Vec<String>, usize) {
        let mut failures = vec![];
        let all = rules.examples();
        for (where_, e, ps) in &all {
            check(rules, where_, e, *ps, &mut failures);
        }
        (failures, all.len())
    }

    #[test]
    fn every_example_in_the_rules_holds() {
        let (failures, n) = example_failures(&RULES);
        assert!(
            failures.is_empty(),
            "{} of {n} examples fail:\n{}",
            failures.len(),
            failures.join("\n")
        );
        assert!(n > 100, "the examples ran ({n})");
    }

    #[test]
    fn an_example_that_does_not_hold_is_reported() {
        let e = Example {
            cmd: "cat a.txt".into(),
            write: vec!["a.txt".into()],
            ..Example::default()
        };
        let mut failures = vec![];
        check(&RULES, "here", &e, false, &mut failures);
        assert_eq!(failures.len(), 1);
        assert!(
            failures[0].contains("here: \"cat a.txt\""),
            "{}",
            failures[0]
        );
        // Also one of a subcommand's, at any depth.
        let rules = Rules::parse(
            "[program.x]\n[[program.x.examples]]\ncmd = \"x\"\n\
             [program.x.subcommands.y]\noperands = \"read\"\n\
             [[program.x.subcommands.y.examples]]\ncmd = \"x y a\"\nwrite = [\"a\"]\n\
             [program.x.subcommands.y.subcommands.z]\noperands = \"read\"\n\
             [[program.x.subcommands.y.subcommands.z.examples]]\ncmd = \"x y z b\"\nread = [\"b\"]\n",
            "",
            "",
        )
        .unwrap();
        let (failures, n) = example_failures(&rules);
        assert_eq!(n, 3);
        assert_eq!(failures.len(), 1, "{failures:?}");
        assert!(
            failures[0].starts_with("rules/shell.toml program x y: \"x y a\""),
            "{}",
            failures[0]
        );
    }

    fn fx(cmd: &str) -> [Vec<String>; 5] {
        as_example(&command_effects(cmd, false))
    }
    fn ps(cmd: &str) -> [Vec<String>; 5] {
        as_example(&command_effects(cmd, true))
    }
    fn v(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }
    const NONE: [Vec<String>; 5] = [vec![], vec![], vec![], vec![], vec![]];
    /// A command line too long or complex to read.
    fn unread() -> [Vec<String>; 5] {
        [
            vec![],
            vec![],
            vec![],
            vec![],
            v(&["shell (not read: too long or complex)"]),
        ]
    }

    #[test]
    fn follows_prefixes_lists_substitutions_quotes_and_heredocs() {
        assert_eq!(
            fx("cd repo && sudo -u bob cat secret.txt; echo done")[0],
            v(&["secret.txt"])
        );
        assert_eq!(
            fx("echo \"$(cat inner.txt)\" > \"my file.txt\"")[..2],
            [v(&["inner.txt"]), v(&["my file.txt"])]
        );
        assert_eq!(fx("echo `cat old.txt`")[0], v(&["old.txt"]));
        assert_eq!(
            fx("cat > script.sh <<'EOF'\ncat not-a-file.txt\nEOF\nchmod +x script.sh"),
            [vec![], v(&["script.sh"]), vec![], vec![], vec![]]
        );
        assert_eq!(fx("# just a comment"), NONE);
        assert_eq!(fx("echo a \\\n  > out.txt")[1], v(&["out.txt"]));
        assert_eq!(
            fx("echo \"a \\\"q\\\" \\n\" > \"x\\$y.txt\"")[1],
            v(&["x$y.txt"])
        );
        assert_eq!(fx("echo $((1 + 2)) > n.txt")[1], v(&["n.txt"]));
        assert_eq!(
            fx("if true; then cat a.txt; fi; ! grep -q x b.txt")[0],
            v(&["a.txt"])
        );
        assert_eq!(fx("git status"), NONE);
        assert_eq!(fx(""), NONE);
        // A prefix with nothing after it, and a program the rules do not know.
        assert_eq!(fx("sudo"), NONE);
        assert_eq!(fx("cargo build > build.log")[1], v(&["build.log"]));
    }

    #[test]
    fn a_word_that_is_only_a_substitution_is_no_file() {
        assert_eq!(
            fx("cat $(ls *.md)"),
            [vec![], vec![], v(&["*.md"]), vec![], vec![]]
        );
        assert_eq!(fx("wc -l `git ls-files`")[2], v(&["."]));
        assert_eq!(fx("cat \"$(pwd)/a.txt\"")[0], v(&["$(pwd)/a.txt"]));
    }

    #[test]
    fn puts_in_the_variables_the_line_sets() {
        assert_eq!(fx("f=notes.md; cat \"$f\"")[0], v(&["notes.md"]));
        assert_eq!(
            fx("d=src f=\"$d/a.txt\"; cat $f ${d}/b.txt")[0],
            v(&["src/a.txt", "src/b.txt"])
        );
        assert_eq!(
            fx("export OUT=build/log.txt; make > \"$OUT\"")[1],
            v(&["build/log.txt"])
        );
        // A value that is not known (a substitution, an outside variable) keeps the name.
        assert_eq!(fx("f=$(mktemp); cat $f")[0], v(&["$f"]));
        assert_eq!(fx("f=a.txt; f=$HOME/x; cat $f")[0], v(&["$f"]));
        assert_eq!(fx("cat $HOME/.zshrc")[0], v(&["$HOME/.zshrc"]));
        // An assignment before a command is that command's environment, not the line's.
        assert_eq!(fx("f=a.txt cat $f")[0], v(&["$f"]));
        // read sets a variable to a value the text does not hold.
        assert_eq!(fx("f=a.txt; read f; cat $f")[0], v(&["$f"]));
        // A program named by a variable is not known.
        assert_eq!(fx("$EDITOR notes.md"), NONE);
        assert_eq!(fx("t=cat; $t a.txt")[0], v(&["a.txt"]));
    }

    #[test]
    fn a_loop_whose_body_sets_its_variable_leaves_the_last_value() {
        assert_eq!(
            fx("for f in a b; do f=$f.txt; done; cat $f")[0],
            v(&["b.txt"])
        );
    }

    #[test]
    fn a_for_loop_gives_its_variable_each_value() {
        assert_eq!(
            fx("for f in *.txt; do wc -l \"$f\"; done")[0],
            v(&["*.txt"])
        );
        assert_eq!(
            fx("for f in a.rs b.rs; do sed -i 's/x/y/' $f; done")[1],
            v(&["a.rs", "b.rs"])
        );
        assert_eq!(
            fx("for f in a b\ndo\n  cp $f $f.bak\ndone")[..2],
            [v(&["a", "b"]), v(&["a.bak", "b.bak"])]
        );
        // A list that is not known keeps the name.
        assert_eq!(fx("for f in $(ls); do cat $f; done")[0], v(&["$f"]));
        assert_eq!(fx("for f; do cat $f; done")[0], v(&["$f"]));
        assert_eq!(fx("f=x; for f in; do cat $f; done")[0], v(&["$f"]));
        assert_eq!(fx("for; do :; done"), NONE);
        assert_eq!(fx("case x in a) cat a.txt;; esac")[0], v(&["a.txt"]));
        // Nested loops: each pair of values.
        assert_eq!(
            fx("for a in 1 2; do for b in x y; do cat $a$b > $a.out; done; done")[..2],
            [v(&["1x", "1y", "2x", "2y"]), v(&["1.out", "2.out"])]
        );
        // A command in the loop that sets the variable ends the loop's values.
        assert_eq!(fx("for f in a b; do f=x; cat $f; done")[0], v(&["x"]));
    }

    #[test]
    fn reads_code_run_inline_and_by_file() {
        let r = fx("bash -c 'python3 -c \"open(\\\"x.txt\\\", \\\"w\\\")\"'");
        assert_eq!(r[1], v(&["x.txt"]));
        assert_eq!(r[4], v(&["bash (inline shell)", "python3 (inline python)"]));
        assert_eq!(fx("./deploy.sh --prod")[4], v(&["./deploy.sh"]));
        assert_eq!(
            fx("bin/run > out.txt")[..5],
            [vec![], v(&["out.txt"]), vec![], vec![], v(&["bin/run"])]
        );
        assert_eq!(fx("python3 - < job.py")[0], v(&["job.py"]));
        assert_eq!(
            fx("python3 x.py <<EOF\nopen('no.txt')\nEOF")[0],
            v(&["x.py"]),
            "a script's input is data"
        );
        // Code inside code inside code … stops at some depth.
        let mut deep = "cat deep.txt".to_string();
        for _ in 0..10 {
            deep = format!("eval {}", shell_quote(&deep));
        }
        assert_eq!(fx(&deep), unread(), "not read at all, not in part");
        let mut shallow = "cat ok.txt".to_string();
        for _ in 0..3 {
            shallow = format!("eval {}", shell_quote(&shallow));
        }
        assert_eq!(fx(&shallow)[0], v(&["ok.txt"]));
    }

    fn shell_quote(s: &str) -> String {
        format!("'{}'", s.replace('\'', "'\\''"))
    }

    #[test]
    fn reads_powershell_syntax() {
        assert_eq!(
            ps("$s = @'\nnot > a file\n'@\nSet-Content -Pa notes.txt -Value $s")[1],
            v(&["notes.txt"])
        );
        assert_eq!(
            ps("<# block\ncomment #> Get-Content `\n  a.txt")[0],
            v(&["a.txt"])
        );
        assert_eq!(
            ps("C:\\tools\\curl.exe -o out.bin https://x.example")[..4],
            [vec![], v(&["out.bin"]), vec![], v(&["https://x.example"])]
        );
        assert_eq!(ps("\"x\" > out.txt 2> $null")[1], v(&["out.txt"]));
        assert_eq!(
            ps("Get-Content -LiteralPath:a.txt, b.txt")[0],
            v(&["a.txt", "b.txt"])
        );
        assert_eq!(
            ps("Get-Content -Path a.txt ,b.txt")[0],
            v(&["a.txt", "b.txt"])
        );
        assert_eq!(ps("gc -lp x.txt")[0], v(&["x.txt"]));
        assert_eq!(
            ps("Copy-Item -Dest out a.txt")[..2],
            [v(&["a.txt"]), v(&["out"])]
        );
        assert_eq!(
            ps("Get-ChildItem -Recurse -Filter *.cs -Path src")[2],
            v(&["src"])
        );
        assert_eq!(ps("New-Item -Name only.txt")[1], v(&["only.txt"]));
        assert_eq!(ps("New-Item -ItemType Directory"), NONE);
        assert_eq!(
            ps("Set-Content -Path"),
            NONE,
            "a parameter without its value"
        );
        assert_eq!(ps("bash -c 'cat a.txt'")[0], v(&["a.txt"]));
        assert_eq!(ps("Get-Process -Name x"), NONE);
        assert_eq!(ps("- -- -9"), NONE);
    }

    #[test]
    fn parses_options() {
        let r = &*RULES;
        let curl = r.program("curl").unwrap();
        let p = parse_args(
            curl,
            &v(&[
                "-sSo",
                "out",
                "--data=@b.json",
                "-X",
                "POST",
                "--",
                "-weird",
                "url",
            ]),
        );
        assert_eq!(p.opts[2], ("-o".to_string(), v(&["out"])));
        assert_eq!(p.opts[3], ("--data".to_string(), v(&["@b.json"])));
        assert_eq!(p.ops, v(&["-weird", "url"]));
        assert_eq!((p.dashdash, p.first_operand), (Some(0), Some(6)));
        // A value option at the end has no value.
        let p = parse_args(curl, &v(&["-o"]));
        assert_eq!(p.opts, vec![("-o".to_string(), vec![])]);
        let p = parse_args(curl, &v(&["--output"]));
        assert_eq!(p.opts, vec![("--output".to_string(), vec![])]);
        let jq = r.program("jq").unwrap();
        let p = parse_args(jq, &v(&["--arg", "a", "1", ".", "f.json"]));
        assert_eq!(p.opts[0], ("--arg".to_string(), v(&["a", "1"])));
        let sed = r.program("sed").unwrap();
        let p = parse_args(sed, &v(&["-ni.bak", "p", "f"]));
        assert_eq!(
            p.opts,
            vec![("-n".to_string(), vec![]), ("-i".to_string(), v(&[".bak"]))]
        );
        assert!(p.has(sed, &v(&["-i"])));
        assert_eq!(p.value(sed, &v(&["-i"])).as_deref(), Some(".bak"));
        assert_eq!(p.value(sed, &v(&["-e"])), None);
        let pwsh = r.program("pwsh").unwrap();
        let p = parse_args(
            pwsh,
            &v(&[
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "Get-Item",
                "x",
            ]),
        );
        assert_eq!(p.code_rest, Some(v(&["Get-Item", "x"])));
        assert_eq!(p.opts[1], ("-ExecutionPolicy".to_string(), v(&["Bypass"])));
    }

    #[test]
    fn names_programs_by_their_base_name() {
        assert_eq!(base_name("/usr/bin/cat", false), "cat");
        assert_eq!(base_name("C:\\tools\\curl.exe", true), "curl");
        assert_eq!(base_name("C:\\tools\\curl.EXE", false), "C:\\tools\\curl");
        assert_eq!(base_name("pwsh.exe", false), "pwsh");
        assert_eq!(base_name(".exe", false), "");
        assert_eq!(base_name("éxe", false), "éxe");
    }

    #[test]
    fn describes_what_code_runs() {
        let r = Run {
            program: "p".into(),
            ..Run::default()
        };
        assert_eq!(r.describe(), "p");
        assert_eq!(
            Run {
                inline: true,
                ..r.clone()
            }
            .describe(),
            "p (inline code)"
        );
        assert_eq!(
            Run {
                module: Some("m".into()),
                ..r.clone()
            }
            .describe(),
            "p module m"
        );
    }

    #[test]
    fn effects_as_json_leave_out_what_is_empty() {
        let fx = command_effects("python3 tool.py > out.txt", false);
        assert_eq!(
            fx.to_json(),
            json!({"read": ["tool.py"], "write": ["out.txt"], "runs": [{"program": "python3", "language": "python", "script": "tool.py"}]})
        );
        assert!(!fx.is_empty());
        assert!(Effects::default().is_empty());
        assert_eq!(
            command_effects("python3 -c pass", false).to_json()["runs"][0]["inline"],
            true
        );
        // The same target or run twice is listed once.
        let fx = command_effects("cat a; cat a; python3 -c 1; python3 -c 1", false);
        assert_eq!((fx.read.len(), fx.runs.len()), (1, 1));
    }

    #[test]
    fn rules_from_elsewhere_apply_the_same_way() {
        let rules = Rules::parse(
            "[program.mytool]\noperands = \"write\"\n[[program.mytool.examples]]\ncmd = \"mytool x\"\nwrite = [\"x\"]\n",
            "",
            "",
        )
        .unwrap();
        assert_eq!(
            command_effects_with(&rules, "mytool a b", false).write,
            v(&["a", "b"])
        );
        assert!(command_effects_with(&rules, "cat a", false).is_empty());
        // A language without patterns still says the code ran.
        let rules = Rules::parse(
            "[program.php]\nlanguage = \"php\"\ncode_options = [\"-r\"]\n",
            "",
            "[php]\n",
        )
        .unwrap();
        let fx = command_effects_with(&rules, "php -r 'unlink(\"x\");'", false);
        assert_eq!(fx.runs[0].describe(), "php (inline php)");
        assert!(fx.write.is_empty());
    }

    #[test]
    fn a_command_too_long_or_complex_is_not_read_at_all() {
        use std::time::{Duration, Instant};
        let quick = |cmd: &str, ps: bool| {
            let t = Instant::now();
            let fx = as_example(&command_effects(cmd, ps));
            assert!(
                t.elapsed() < Duration::from_secs(5),
                "took {:?}",
                t.elapsed()
            );
            fx
        };
        // Four nested loops of 64 values: 16 million commands, were each combination read.
        let list: Vec<String> = (0..64).map(|i| format!("f{i}")).collect();
        let list = list.join(" ");
        let lp = |v: &str, body: &str| format!("for {v} in {list}; do {body}; done");
        let cmd = lp("a", &lp("b", &lp("c", &lp("d", "cat $a$b$c$d"))));
        assert_eq!(
            quick(&cmd, false),
            unread(),
            "nothing of what was read before the limit"
        );
        // Code read again in each pass of a loop.
        let cmd = lp("a", &lp("b", &lp("c", "bash -c \"cat $a$b$c\"")));
        assert_eq!(quick(&cmd, false), unread());
        // Two loops are fine: 4,096 commands.
        assert_eq!(
            quick(&lp("a", &lp("b", "echo $a$b >> log.txt")), false),
            [vec![], v(&["log.txt"]), vec![], vec![], vec![]]
        );
        // A loop over more values than a word may stand for.
        let many: Vec<String> = (0..300).map(|i| format!("g{i}")).collect();
        let cmd = format!("for f in {}; do cat $f; done", many.join(" "));
        assert_eq!(quick(&cmd, false), unread());
        // One command naming very many files, or too many of one kind.
        let files: Vec<String> = (0..20_000).map(|i| format!("f{i}.txt")).collect();
        assert_eq!(quick(&format!("cat {}", files.join(" ")), false), unread());
        assert_eq!(
            quick(&format!("cat {}", files[..1001].join(" ")), false),
            unread()
        );
        assert_eq!(
            quick(&format!("cat {}", files[..1000].join(" ")), false)[0].len(),
            1000
        );
        let scripts: Vec<String> = (0..1001).map(|i| format!("./s{i}")).collect();
        assert_eq!(quick(&scripts.join("; "), false), unread());
        // Substitutions nested too deep.
        let deep = format!("cat a.txt {}x{}", "$(".repeat(20), ")".repeat(20));
        assert_eq!(quick(&deep, false), unread());
        // A command line longer than 1 MiB, even a plain one; PowerShell says so as its own.
        let long = format!("cat a.txt # {}", "x".repeat(1 << 20));
        assert_eq!(quick(&long, false), unread());
        assert_eq!(
            command_effects(&long, true).runs[0].describe(),
            "powershell (not read: too long or complex)"
        );
        let mut argv = v(&["cat", "a.txt"]);
        argv.push("x".repeat(1 << 20));
        assert_eq!(as_example(&argv_effects(&argv)), unread());
        // Just under it, a long here-document is read: writing a long file is usual.
        let body = "line of the file\n".repeat(60_000);
        let cmd = format!("cat > big.py <<'EOF'\n{body}EOF");
        assert!(cmd.len() < 1 << 20);
        assert_eq!(quick(&cmd, false)[1], v(&["big.py"]));
        // So is long inline code, written as it is (no variable is put in).
        let code = format!(
            "python3 -c \"open('a.txt', 'w'); {}\"",
            "x = 1; ".repeat(20_000)
        );
        assert_eq!(quick(&code, false)[1], v(&["a.txt"]));
        // What the page gets.
        assert_eq!(
            command_effects(&deep, false).to_json(),
            json!({"runs": [{"program": "shell", "language": "shell", "inline": true, "unread": true}]})
        );
    }

    #[test]
    fn a_literal_is_a_whole_argument_or_nothing() {
        let at = |code: &str, lit: &str| {
            let end = code.find(lit).unwrap() + lit.len();
            whole_literal(code, end, opens_call(&code[..end - lit.len()]))
        };
        assert!(at("open('a.txt')", "a.txt"));
        assert!(at("open('a.txt'", "a.txt"), "the end of the code");
        assert!(
            at("open(a.txt , 'w')", "a.txt"),
            "no quote: what follows still counts"
        );
        assert!(at("File.read 'a.txt' if x", "a.txt"));
        assert!(at("open('a.txt'\n)", "a.txt"));
        assert!(
            !at("open('a/'\n + n)", "a/"),
            "a line break inside a call ends nothing"
        );
        assert!(
            at("File.read 'a.txt'\n+x", "a.txt"),
            "outside one it ends the statement"
        );
        assert!(!at("Dir['a/'\r\n + '*']", "a/"));
        assert!(at("f(g(1), 'a.txt'\n)", "a.txt"));
        assert!(!opens_call("f(g(1)) "));
        assert!(opens_call("f('a)b', \"c)\", `d)`, 'e\\')', "));
        assert!(!opens_call("f('(') "));
        assert!(!at("open('a/' + n)", "a/"));
        assert!(!at("open(a/ + n)", "a/"));
        assert!(
            !at("open('a' 'b')", "a"),
            "two literals next to each other make one"
        );
        // Code is still listed as run once the work budget is spent, but no longer searched.
        let mut w = Walk::new(&RULES);
        w.work = MAX_WORK;
        w.code("python", "python3", "open('a.txt')");
        assert!(w.fx.read.is_empty());
        assert!(w.over, "and the line is not read");
        assert_eq!(w.fx.runs[0].describe(), "python3 (inline python)");
    }

    #[test]
    fn a_value_too_long_to_expand_leaves_the_command_unread() {
        use std::time::{Duration, Instant};
        // Each assignment doubles the value: 10 bytes, then 160 MiB after 24 of them.
        let cmd = format!("a=0123456789; {} cat $a", "a=$a$a; ".repeat(24));
        let t = Instant::now();
        assert_eq!(fx(&cmd), unread());
        assert!(
            t.elapsed() < Duration::from_secs(5),
            "took {:?}",
            t.elapsed()
        );
        // One word naming a long value many times.
        let cmd = format!("b={}; cat {}", "x".repeat(60_000), "$b".repeat(2000));
        assert_eq!(fx(&cmd), unread());
        // A loop over long values.
        let long = "y".repeat(40_000);
        assert_eq!(
            fx(&format!("for f in {long} {long}z; do cat $f$f; done")),
            unread()
        );
        // Values of a usual size still are.
        assert_eq!(fx("a=ab; a=$a$a; cat $a.txt")[0], v(&["abab.txt"]));
    }

    #[test]
    fn expanding_a_word_takes_time_in_proportion_to_its_length() {
        use std::time::{Duration, Instant};
        // A word of 60,000 references to a one-byte value, 8 times: copying what was built before
        // each reference would copy 1.8 GB a time (800 ms in a debug build; 100 ms without).
        let word = Word {
            parts: (0..60_000)
                .map(|_| Part::Var {
                    name: "a".into(),
                    raw: "$a".into(),
                })
                .collect(),
        };
        let mut w = Walk::new(&RULES);
        w.env.insert("a".into(), v(&["x"]));
        let t = Instant::now();
        for _ in 0..8 {
            assert_eq!(w.expand(&word), vec!["x".repeat(60_000)]);
        }
        assert!(
            t.elapsed() < Duration::from_millis(400),
            "took {:?}",
            t.elapsed()
        );
        // Several values: each combination, in order, up to MAX_VALUES of them.
        w.env.insert("b".into(), v(&["1", "2"]));
        w.env.insert("c".into(), v(&["p", "q", "r"]));
        let word = shell::parse("x$b-$c$a", false).remove(0).words.remove(0);
        assert_eq!(
            w.expand(&word),
            v(&["x1-px", "x1-qx", "x1-rx", "x2-px", "x2-qx", "x2-rx"])
        );
        assert!(!w.over);
        // More values than a word may stand for: as written, and the line is not read.
        let many: Vec<String> = (0..100).map(|i| i.to_string()).collect();
        w.env.insert("d".into(), many);
        let word = shell::parse("$d$d", false).remove(0).words.remove(0);
        assert_eq!(w.expand(&word), v(&["$d$d"]));
        assert!(w.over);
    }

    #[test]
    fn a_long_cluster_of_short_options_takes_time_in_proportion_to_its_length() {
        use std::time::{Duration, Instant};
        // Copying the rest of the cluster after each flag would copy 20 billion characters.
        let t = Instant::now();
        let fx = command_effects(&format!("ls -{}", "l".repeat(200_000)), false);
        assert!(
            t.elapsed() < Duration::from_secs(1),
            "took {:?}",
            t.elapsed()
        );
        assert_eq!(fx.search, v(&["."]));
        // A value attached to the last flag of a long cluster is still found.
        let fx = command_effects(
            &format!("sort -{}oout.txt in.txt", "r".repeat(100_000)),
            false,
        );
        assert_eq!((fx.read, fx.write), (v(&["in.txt"]), v(&["out.txt"])));
    }

    #[test]
    fn every_url_a_program_fetches_is_named() {
        assert_eq!(
            fx("curl https://one.example https://two.example")[3],
            v(&["https://one.example", "https://two.example"])
        );
        assert_eq!(
            fx("wget https://a.example/x https://b.example/y")[3],
            v(&["https://a.example/x", "https://b.example/y"])
        );
        // HTTPie: [METHOD] URL [ITEM …], as its rule says.
        assert_eq!(
            fx("http PUT api.example.com/x name=y")[3],
            v(&["api.example.com/x"])
        );
        assert_eq!(fx("http example.com")[3], v(&["example.com"]));
    }

    #[test]
    fn find_takes_its_options_from_the_rules() {
        let rules = Rules::parse(
            "[program.find]\nhandler = \"find\"\noption_style = \"words\"\noperands = \"search\"\n\
             no_operands = \".\"\nvalue_options = [\"-name\"]\n\
             options = { \"-newer\" = \"read\", \"-fls\" = \"write\" }\n",
            "",
            "",
        )
        .unwrap();
        let fx = command_effects_with(&rules, "find src docs -newer ref.txt -fls out.txt", false);
        assert_eq!(fx.search, v(&["src", "docs"]));
        assert_eq!(fx.read, v(&["ref.txt"]));
        assert_eq!(fx.write, v(&["out.txt"]));
        let fx = command_effects_with(&rules, "find -L -newer ref.txt", false);
        assert_eq!((fx.search, fx.read), (v(&["."]), v(&["ref.txt"])));
        // The words of the expression are not paths.
        let fx = command_effects_with(&rules, "find . ( -name a -o -name b ) ! -type d", false);
        assert_eq!(fx.search, v(&["."]));
        // The command of -exec is its own: its words are not find's options.
        let fx = command_effects_with(
            &rules,
            r"find . -exec echo -fls report.txt \; -newer r.txt",
            false,
        );
        assert_eq!((fx.write, fx.read), (vec![], v(&["r.txt"])));
        let fx = command_effects_with(&rules, "find . -exec ls {} + -fls a.txt -okdir rm b", false);
        assert_eq!(fx.write, v(&["a.txt"]));
        // Both of -fprintf's arguments go with it, and the first is the file written.
        assert_eq!(
            command_effects(
                r"find . -fprintf first.txt '-exec' -fprint second.txt",
                false
            )
            .write,
            v(&["first.txt", "second.txt"])
        );
        // A test's argument is not an action, even when it reads as one.
        let fx = command_effects_with(&rules, "find . -name '-exec' -fls matches.txt", false);
        assert_eq!(fx.write, v(&["matches.txt"]));
        // The command of -exec is read as a command.
        assert_eq!(
            fx_of(&RULES, "find . -name '*.rs' -exec grep -l todo src {} +"),
            v(&["src", "."])
        );
        // The paths come after the options that go before them.
        assert_eq!(fx_of(&rules, "find -H -D tree -O2 src"), v(&["src"]));
    }
    fn fx_of(rules: &Rules, cmd: &str) -> Vec<String> {
        command_effects_with(rules, cmd, false).search
    }

    #[test]
    fn inline_code_names_only_whole_literals() {
        // A literal that is only the start of a name built at run time names nothing.
        assert_eq!(
            fx("node -e \"fs.readFileSync('dir/' + name)\"")[..4],
            NONE[..4]
        );
        assert_eq!(
            fx("python3 -c \"open('out_' + n + '.txt', 'w')\"")[..4],
            NONE[..4]
        );
        assert_eq!(
            fx("python3 -c \"open('{}.txt'.format(n))\"")[..4],
            NONE[..4]
        );
        assert_eq!(
            fx("node -e \"fetch('https://x.example/' + id)\"")[..4],
            NONE[..4]
        );
        // Also when the rest of the name is on the next line, inside the call.
        assert_eq!(
            fx("node - <<'EOF'\nfs.readFileSync('dir/'\n  + name)\nEOF")[..4],
            NONE[..4]
        );
        assert_eq!(
            fx("python3 - <<'EOF'\nopen('out_'\n     'x.txt', 'w')\nEOF")[..4],
            NONE[..4]
        );
        assert_eq!(
            fx("python3 - <<'EOF'\nopen('a.txt'\n     , 'w')\nEOF")[1],
            v(&["a.txt"])
        );
        // A bracket inside a quoted name opens or closes nothing.
        assert_eq!(
            fx("node - <<'EOF'\nfs.copyFileSync('draft).txt', 'out/'\n  + name)\nEOF")[..2],
            [v(&["draft).txt"]), vec![]]
        );
        // Outside parentheses a line ends the statement.
        assert_eq!(
            fx("ruby - <<'EOF'\nFile.delete 'gone.txt'\n[1].each { }\nEOF")[1],
            v(&["gone.txt"])
        );
        // A whole literal still does, at the end of a line or before a keyword too.
        assert_eq!(fx("python3 -c \"open('a.txt', 'w')\"")[1], v(&["a.txt"]));
        assert_eq!(fx("ruby -e \"File.read 'r.txt'\"")[0], v(&["r.txt"]));
        assert_eq!(
            fx("ruby -e \"File.open 'o.txt' do |f| end\"")[0],
            v(&["o.txt"])
        );
        assert_eq!(
            fx("perl -e 'open(F, \"<\", \"p.txt\") or die'")[0],
            v(&["p.txt"])
        );
        assert_eq!(
            fx("python3 - <<'EOF'\nf = open(\n  'm.txt'\n)\nEOF")[0],
            v(&["m.txt"])
        );
    }

    #[test]
    fn inline_shell_code_is_listed_as_code_run() {
        assert_eq!(
            fx("bash -c 'cat notes.txt'"),
            [
                v(&["notes.txt"]),
                vec![],
                vec![],
                vec![],
                v(&["bash (inline shell)"])
            ]
        );
        assert_eq!(
            fx("pwsh -Command Get-Content a.txt")[4],
            v(&["pwsh (inline powershell)"])
        );
        assert_eq!(fx("eval 'true'")[4], v(&["eval (inline shell)"]));
        assert_eq!(
            ps("powershell -c \"gc x.txt\"")[4],
            v(&["powershell (inline powershell)"])
        );
        // The agent's own shell, given as words, is not code the command runs.
        assert_eq!(
            argv_effects(&v(&["bash", "-lc", "cat a.txt"])),
            command_effects("cat a.txt", false)
        );
        assert_eq!(
            argv_effects(&v(&["/bin/zsh", "-c", "cat a.txt"])).runs,
            vec![]
        );
        assert_eq!(
            argv_effects(&v(&[
                "powershell.exe",
                "-NoProfile",
                "-Command",
                "gc a.txt"
            ])),
            command_effects("gc a.txt", true)
        );
        assert_eq!(
            argv_effects(&v(&["pwsh", "-c", "gc a.txt"])),
            command_effects("gc a.txt", true)
        );
        assert!(argv_effects(&[]).is_empty());
        assert!(argv_effects(&v(&["ls"])).search == v(&["."]));
        // A redirection alone, and a prefix's flag that takes no value.
        assert_eq!(fx("> out.txt")[1], v(&["out.txt"]));
        assert_eq!(fx("sudo -E cat a.txt")[0], v(&["a.txt"]));
        // Words that only look like it are read as they are.
        for argv in [
            v(&["bash", "--norc", "cat a.txt"]),
            v(&["bash", "-l", "x.sh"]),
            v(&["bash", "-c1", "cat a.txt"]),
            v(&["python3", "-c", "open('a.txt')"]),
            v(&["pwsh", "-File", "x.ps1"]),
        ] {
            assert!(
                !argv_effects(&argv).runs.is_empty(),
                "{argv:?} runs code of its own"
            );
        }
        assert_eq!(
            argv_effects(&v(&["bash", "deploy.sh"])).runs[0].describe(),
            "bash deploy.sh"
        );
        assert_eq!(
            argv_effects(&v(&["bash", "-c", "cat a.txt", "extra"])).runs[0].describe(),
            "bash (inline shell)"
        );
    }

    fn event(kind: &str, name: &str, attrs: Value) -> Event {
        let mut e: Event = serde_json::from_value(json!({
            "kind": kind, "name": name, "ts_ms": 1, "session_id": "s", "received_ms": 1,
        }))
        .unwrap();
        e.attrs = attrs.as_object().unwrap().clone();
        e
    }

    #[test]
    fn reads_the_command_of_each_agents_tool_events() {
        let bash = |attrs: Value| event_effects(&event("log", "tool_result", attrs));
        assert_eq!(
            bash(
                json!({"tool_name": "Bash", "tool_parameters": "{\"full_command\":\"cat a.txt\"}"})
            ),
            Some(json!({"read": ["a.txt"]}))
        );
        assert_eq!(
            bash(json!({"tool_name": "Bash", "tool_parameters": {"full_command": "rm x"}})),
            Some(json!({"write": ["x"]}))
        );
        assert_eq!(
            bash(
                json!({"tool_name": "Monitor", "tool_input": "{\"command\":\"tail -f app.log\"}"})
            ),
            Some(json!({"read": ["app.log"]}))
        );
        assert_eq!(
            bash(json!({"tool_name": "PowerShell", "tool_input": {"command": "gc a.txt"}})),
            Some(json!({"read": ["a.txt"]}))
        );
        // No command, a command that names nothing, a tool that runs none.
        assert_eq!(
            bash(json!({"tool_name": "Bash", "tool_parameters": "not json"})),
            None
        );
        assert_eq!(
            bash(json!({"tool_name": "Bash", "tool_parameters": "[1]", "tool_input": 3})),
            None
        );
        assert_eq!(
            bash(json!({"tool_name": "Bash", "tool_parameters": {"full_command": "echo hi"}})),
            None
        );
        assert_eq!(
            bash(json!({"tool_name": "Read", "tool_parameters": {"full_command": "cat a"}})),
            None
        );
        assert_eq!(
            bash(json!({"tool_parameters": {"full_command": "cat a"}})),
            None
        );
        let decision = event(
            "log",
            "tool_decision",
            json!({"tool_name": "Bash", "tool_input": {"command": "ls"}}),
        );
        assert_eq!(event_effects(&decision), Some(json!({"search": ["."]})));
        let span = event(
            "span",
            "claude_code.tool",
            json!({"tool_name": "Bash", "full_command": "touch t"}),
        );
        assert_eq!(event_effects(&span), Some(json!({"write": ["t"]})));
        let other = event(
            "span",
            "claude_code.llm_request",
            json!({"tool_name": "Bash", "full_command": "touch t"}),
        );
        assert_eq!(event_effects(&other), None);

        let codex = |args: Value| {
            event_effects(&event(
                "log",
                "codex.tool_result",
                json!({"tool_name": "exec_command", "arguments": args}),
            ))
        };
        assert_eq!(
            codex(json!("{\"cmd\":\"cat a.txt\"}")),
            Some(json!({"read": ["a.txt"]}))
        );
        assert_eq!(
            codex(json!({"command": ["bash", "-lc", "sed -i s/a/b/ x.rs"]})),
            Some(json!({"write": ["x.rs"]}))
        );
        assert_eq!(
            codex(json!({"command": ["cat", 7]})),
            Some(json!({"read": ["7"]}))
        );
        assert_eq!(codex(json!({"command": 7})), None);
        assert_eq!(codex(json!({"other": 1})), None);
        assert_eq!(codex(json!("{\"cmd\":\"cat a.txt\"")), None);
        let decision = event(
            "log",
            "codex.tool_decision",
            json!({"tool_name": "shell", "arguments": {"command": ["ls", "src"]}}),
        );
        assert_eq!(event_effects(&decision), Some(json!({"search": ["src"]})));
        let patch = event(
            "log",
            "codex.tool_result",
            json!({"tool_name": "apply_patch", "arguments": {"cmd": "cat a"}}),
        );
        assert_eq!(event_effects(&patch), None);
    }
}
