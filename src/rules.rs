//! The rules that say what a terminal command does to files: `rules/shell.toml` (programs),
//! `rules/powershell.toml` (cmdlets) and `rules/code.toml` (calls in inline code). They are
//! built into the binary and checked when it starts; `cargo test` runs every example they hold.
//! `effects` reads a command with them.

use regex::Regex;
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

const SHELL: &str = include_str!("../rules/shell.toml");
const POWERSHELL: &str = include_str!("../rules/powershell.toml");
const CODE: &str = include_str!("../rules/code.toml");

/// The rules built into the binary. A rules file that does not load is a build error caught by
/// the tests (`the_built_in_rules_load`), so this cannot fail in a released binary.
pub static RULES: LazyLock<Rules> =
    LazyLock::new(|| Rules::parse(SHELL, POWERSHELL, CODE).expect("the built-in rules load"));

/// What a file, folder or URL is to a command.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Read,
    Write,
    Search,
    Web,
    #[default]
    None,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OptionStyle {
    #[default]
    Gnu,
    Words,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CodeOperands {
    First,
    All,
}

/// What an option's value is: a role for the whole value, or a table that says more.
#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum OptionRole {
    Whole(Role),
    Detail(OptionDetail),
}

/// `{ role = "read", pattern = '^@(.+)', value = 1 }`: the target is the first group of the
/// pattern in the value (else the whole value), and of an option with two values (pair_options)
/// it is in the one `value` says (1 or 2; else the last).
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OptionDetail {
    pub role: Role,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub value: Option<usize>,
    #[serde(skip)]
    pub re: Option<Regex>,
}

impl OptionRole {
    pub fn role(&self) -> Role {
        match self {
            OptionRole::Whole(r) | OptionRole::Detail(OptionDetail { role: r, .. }) => *r,
        }
    }
    /// The target among an option's values: in the one the rule says, else the last.
    pub fn pick<'a>(&self, vals: &'a [String]) -> Option<&'a str> {
        let at = match self {
            // 1 or 2: `prepare` refuses any other.
            OptionRole::Detail(OptionDetail { value: Some(n), .. }) => {
                vals.get(n.saturating_sub(1))
            }
            _ => vals.last(),
        };
        at.and_then(|v| self.target(v))
    }
    /// The target in an option's value: the value, or the part the pattern finds.
    pub fn target<'a>(&self, value: &'a str) -> Option<&'a str> {
        match self {
            OptionRole::Detail(OptionDetail { re: Some(re), .. }) => re
                .captures(value)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str()),
            _ => Some(value),
        }
    }
}

/// A command line and exactly what it yields (read by the examples' test).
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Example {
    pub cmd: String,
    #[serde(default)]
    pub read: Vec<String>,
    #[serde(default)]
    pub write: Vec<String>,
    #[serde(default)]
    pub search: Vec<String>,
    #[serde(default)]
    pub web: Vec<String>,
    #[serde(default)]
    pub runs: Vec<String>,
}

/// A program of `rules/shell.toml` (see the key list at the top of that file).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Program {
    pub aliases: Vec<String>,
    pub option_style: OptionStyle,
    pub value_options: Vec<String>,
    pub pair_options: Vec<String>,
    pub attached_options: Vec<String>,
    pub options: BTreeMap<String, OptionRole>,
    pub options_end_at_operand: bool,
    pub stop_at: Vec<String>,
    pub operands: Role,
    pub ignore_operands: Option<String>,
    #[serde(skip)]
    pub ignore_re: Option<Regex>,
    pub drop_first_if: Vec<String>,
    pub skip_operands: usize,
    pub skip_unless: Vec<String>,
    pub positional: Vec<Role>,
    pub last_operand: Option<Role>,
    pub last_operand_unless: Vec<String>,
    pub after_dashdash: Option<Role>,
    pub in_place: Vec<String>,
    pub no_operands: Option<String>,
    pub no_operands_needs: Vec<String>,
    pub subcommands: BTreeMap<String, Program>,
    pub language: Option<String>,
    pub code_options: Vec<String>,
    pub code_rest_options: Vec<String>,
    pub code_operands: Option<CodeOperands>,
    pub script_options: Vec<String>,
    pub module_options: Vec<String>,
    pub script_operand: bool,
    pub handler: Option<String>,
    pub examples: Vec<Example>,
}

impl Program {
    /// Whether an option takes a value, and how many.
    pub fn values_of(&self, name: &str) -> usize {
        let is = |list: &[String]| list.iter().any(|o| self.same(o, name));
        if is(&self.pair_options) {
            2
        } else if is(&self.value_options)
            || is(&self.code_options)
            || is(&self.script_options)
            || is(&self.module_options)
            || self.options.keys().any(|o| self.same(o, name))
        {
            1
        } else {
            0
        }
    }
    /// Two spellings of an option name the same option (case is ignored in the words style).
    pub fn same(&self, a: &str, b: &str) -> bool {
        match self.option_style {
            OptionStyle::Gnu => a == b,
            OptionStyle::Words => a.eq_ignore_ascii_case(b),
        }
    }
    pub fn option_role(&self, name: &str) -> Option<&OptionRole> {
        self.options
            .iter()
            .find(|(o, _)| self.same(o, name))
            .map(|(_, r)| r)
    }
}

/// A program that runs the command after it (sudo, env, timeout).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Prefix {
    pub value_options: Vec<String>,
    pub skip_words: usize,
    pub examples: Vec<Example>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ShellFile {
    #[serde(default)]
    prefix: BTreeMap<String, Prefix>,
    #[serde(default)]
    program: BTreeMap<String, Program>,
}

/// A PowerShell cmdlet of `rules/powershell.toml`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Cmdlet {
    pub aliases: Vec<String>,
    pub positional: Vec<String>,
    pub roles: BTreeMap<String, Role>,
    pub default_path: Option<String>,
    pub handler: Option<String>,
    pub examples: Vec<Example>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct PowerShellFile {
    #[serde(default)]
    value_parameters: Vec<String>,
    #[serde(default)]
    parameter_aliases: BTreeMap<String, String>,
    #[serde(default)]
    native_aliases: Vec<String>,
    #[serde(default)]
    cmdlet: BTreeMap<String, Cmdlet>,
}

/// The patterns of one language of `rules/code.toml`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Language {
    pub read: Vec<String>,
    pub write: Vec<String>,
    pub search: Vec<String>,
    pub web: Vec<String>,
    pub examples: Vec<Example>,
    #[serde(skip)]
    pub compiled: Vec<(Role, Regex)>,
}

/// The handlers written in Rust (see `effects`).
pub const PROGRAM_HANDLERS: &[&str] = &["find"];
pub const CMDLET_HANDLERS: &[&str] = &["new-item"];
/// Languages read as commands rather than with patterns.
pub const SHELL_LANGUAGES: &[&str] = &["shell", "powershell"];

/// A string literal in a code pattern (`@FILE@`: its text is the target; `@STR@`: it is not).
/// Python's prefixes (f'…', r"…") are allowed before the quote.
const FILE_LITERAL: &str = r#"(?:[rRbBfFuU]{1,2})?(?:'([^'\n]+)'|"([^"\n]+)"|`([^`\n]+)`)"#;
const STR_LITERAL: &str = r#"(?:[rRbBfFuU]{1,2})?(?:'[^'\n]+'|"[^"\n]+"|`[^`\n]+`)"#;

#[cfg_attr(not(test), allow(dead_code))] // the *_entries are read by the examples' test
pub struct Rules {
    pub prefixes: HashMap<String, Prefix>,
    /// Programs by every name they answer to.
    programs: HashMap<String, Program>,
    /// The entries as written, for the examples.
    pub program_entries: BTreeMap<String, Program>,
    pub prefix_entries: BTreeMap<String, Prefix>,
    pub ps_value_parameters: Vec<String>,
    pub ps_parameter_aliases: BTreeMap<String, String>,
    pub ps_native_aliases: Vec<String>,
    cmdlets: HashMap<String, Cmdlet>,
    pub cmdlet_entries: BTreeMap<String, Cmdlet>,
    pub languages: BTreeMap<String, Language>,
}

fn compile(what: &str, re: &str) -> Result<Regex, String> {
    Regex::new(re).map_err(|e| format!("{what}: {e}"))
}

/// Checks a program entry and compiles its patterns.
fn prepare(
    name: &str,
    p: &mut Program,
    languages: &BTreeMap<String, Language>,
) -> Result<(), String> {
    if let Some(re) = &p.ignore_operands {
        p.ignore_re = Some(compile(&format!("program {name}: ignore_operands"), re)?);
    }
    let counts: Vec<usize> = p.options.keys().map(|o| p.values_of(o)).collect();
    for ((opt, role), n) in p.options.iter_mut().zip(counts) {
        if let OptionRole::Detail(d) = role {
            if let Some(pattern) = &d.pattern {
                d.re = Some(compile(&format!("program {name}: option {opt}"), pattern)?);
            }
            if d.value.is_some_and(|v| v == 0 || v > n) {
                return Err(format!(
                    "program {name}: option {opt} has {n} values, so no value {}",
                    d.value.unwrap_or(0)
                ));
            }
        }
    }
    if let Some(h) = &p.handler
        && !PROGRAM_HANDLERS.contains(&h.as_str())
    {
        return Err(format!("program {name}: no handler named {h:?}"));
    }
    if p.handler.as_deref() == Some("find") && p.option_style != OptionStyle::Words {
        return Err(format!(
            "program {name}: the find handler reads options as words (option_style = \"words\")"
        ));
    }
    if let Some(l) = &p.language
        && !SHELL_LANGUAGES.contains(&l.as_str())
        && !languages.contains_key(l)
    {
        return Err(format!(
            "program {name}: no language {l:?} in rules/code.toml"
        ));
    }
    let runs_code = !p.code_options.is_empty()
        || !p.code_rest_options.is_empty()
        || p.code_operands.is_some()
        || p.script_operand
        || !p.script_options.is_empty()
        || !p.module_options.is_empty();
    if runs_code && p.language.is_none() {
        return Err(format!("program {name}: runs code, but names no language"));
    }
    let all_options = p
        .options
        .keys()
        .chain(&p.value_options)
        .chain(&p.pair_options)
        .chain(&p.attached_options)
        .chain(&p.code_options)
        .chain(&p.code_rest_options)
        .chain(&p.script_options)
        .chain(&p.module_options)
        .chain(&p.skip_unless)
        .chain(&p.last_operand_unless)
        .chain(&p.no_operands_needs)
        .chain(&p.in_place);
    for o in all_options {
        if !o.starts_with('-') || o.len() < 2 {
            return Err(format!(
                "program {name}: {o:?} is not an option (start it with -)"
            ));
        }
    }
    for (sub, sp) in p.subcommands.iter_mut() {
        prepare(&format!("{name} {sub}"), sp, languages)?;
    }
    Ok(())
}

impl Rules {
    pub fn parse(shell: &str, powershell: &str, code: &str) -> Result<Rules, String> {
        let shell: ShellFile =
            toml::from_str(shell).map_err(|e| format!("rules/shell.toml: {e}"))?;
        let ps: PowerShellFile =
            toml::from_str(powershell).map_err(|e| format!("rules/powershell.toml: {e}"))?;
        let mut languages: BTreeMap<String, Language> =
            toml::from_str(code).map_err(|e| format!("rules/code.toml: {e}"))?;
        for (lang, l) in languages.iter_mut() {
            if SHELL_LANGUAGES.contains(&lang.as_str()) {
                return Err(format!(
                    "rules/code.toml: {lang} is read as commands, not patterns"
                ));
            }
            let groups = [
                (Role::Read, &l.read),
                (Role::Write, &l.write),
                (Role::Search, &l.search),
                (Role::Web, &l.web),
            ];
            let mut compiled = vec![];
            for (role, list) in groups {
                for p in list {
                    let re = p
                        .replace("@FILE@", FILE_LITERAL)
                        .replace("@STR@", STR_LITERAL);
                    compiled.push((role, compile(&format!("rules/code.toml: {lang}"), &re)?));
                }
            }
            l.compiled = compiled;
        }

        let mut program_entries = shell.program;
        let mut programs = HashMap::new();
        for (name, p) in program_entries.iter_mut() {
            prepare(name, p, &languages)?;
        }
        for (name, p) in &program_entries {
            for n in std::iter::once(name).chain(&p.aliases) {
                if programs.insert(n.clone(), p.clone()).is_some() {
                    return Err(format!("rules/shell.toml: {n} is named twice"));
                }
            }
        }
        let mut cmdlets = HashMap::new();
        for (name, c) in &ps.cmdlet {
            if let Some(h) = &c.handler
                && !CMDLET_HANDLERS.contains(&h.as_str())
            {
                return Err(format!("cmdlet {name}: no handler named {h:?}"));
            }
            for n in std::iter::once(name).chain(&c.aliases) {
                if n.to_lowercase() != *n {
                    return Err(format!("rules/powershell.toml: write {n} in lower case"));
                }
                if cmdlets.insert(n.clone(), c.clone()).is_some() {
                    return Err(format!("rules/powershell.toml: {n} is named twice"));
                }
            }
        }
        Ok(Rules {
            prefixes: shell.prefix.clone().into_iter().collect(),
            programs,
            program_entries,
            prefix_entries: shell.prefix,
            ps_value_parameters: ps.value_parameters,
            ps_parameter_aliases: ps.parameter_aliases,
            ps_native_aliases: ps.native_aliases,
            cmdlets,
            cmdlet_entries: ps.cmdlet,
            languages,
        })
    }

    /// A program by name. A name with a version (python3.12, ruby3.2) falls back to the name
    /// without it.
    pub fn program(&self, name: &str) -> Option<&Program> {
        self.programs.get(name).or_else(|| {
            let base = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
            (base.len() < name.len() && !base.is_empty())
                .then(|| self.programs.get(base))
                .flatten()
        })
    }

    pub fn cmdlet(&self, name: &str) -> Option<&Cmdlet> {
        self.cmdlets.get(name)
    }

    /// Every example, with where it is written and whether it is PowerShell, subcommands' too.
    #[cfg(test)]
    pub fn examples(&self) -> Vec<(String, &Example, bool)> {
        fn program<'a>(name: &str, p: &'a Program, out: &mut Vec<(String, &'a Example, bool)>) {
            let at = format!("rules/shell.toml program {name}");
            out.extend(p.examples.iter().map(|e| (at.clone(), e, false)));
            for (sub, sp) in &p.subcommands {
                program(&format!("{name} {sub}"), sp, out);
            }
        }
        let mut out = vec![];
        for (n, p) in &self.prefix_entries {
            let at = format!("rules/shell.toml prefix {n}");
            out.extend(p.examples.iter().map(|e| (at.clone(), e, false)));
        }
        for (n, p) in &self.program_entries {
            program(n, p, &mut out);
        }
        for (n, c) in &self.cmdlet_entries {
            let at = format!("rules/powershell.toml cmdlet {n}");
            out.extend(c.examples.iter().map(|e| (at.clone(), e, true)));
        }
        for (n, l) in &self.languages {
            let at = format!("rules/code.toml {n}");
            out.extend(l.examples.iter().map(|e| (at.clone(), e, false)));
        }
        out
    }

    /// The entries that have no example, subcommands included.
    #[cfg(test)]
    pub fn entries_without_examples(&self) -> Vec<String> {
        fn program(name: &str, p: &Program, out: &mut Vec<String>) {
            if p.examples.is_empty() {
                out.push(format!("program {name}"));
            }
            for (sub, sp) in &p.subcommands {
                program(&format!("{name} {sub}"), sp, out);
            }
        }
        let mut out = vec![];
        for (n, p) in &self.prefix_entries {
            if p.examples.is_empty() {
                out.push(format!("prefix {n}"));
            }
        }
        for (n, p) in &self.program_entries {
            program(n, p, &mut out);
        }
        for (n, c) in &self.cmdlet_entries {
            if c.examples.is_empty() {
                out.push(format!("cmdlet {n}"));
            }
        }
        for (n, l) in &self.languages {
            if l.examples.is_empty() {
                out.push(format!("language {n}"));
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_built_in_rules_load() {
        let r = &*RULES;
        assert!(r.program("cat").is_some());
        assert!(r.program("gsed").is_some(), "an alias");
        assert!(r.cmdlet("gc").is_some());
        assert!(r.languages.contains_key("python"));
        assert!(r.prefixes.contains_key("sudo"));
    }

    fn v(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_versioned_name_falls_back_to_the_program() {
        let r = &*RULES;
        assert!(r.program("python3.12").is_some());
        assert!(r.program("ruby3.2").is_some());
        assert!(r.program("md5").is_some(), "an exact name wins");
        assert!(r.program("3.12").is_none());
        assert!(r.program("nosuch1").is_none());
    }

    #[test]
    fn every_entry_has_an_example() {
        assert_eq!(RULES.entries_without_examples(), Vec::<String>::new());
    }

    #[test]
    fn a_subcommand_needs_an_example_too() {
        let r = Rules::parse(
            "[prefix.p]\n[program.x]\n[[program.x.examples]]\ncmd = \"x\"\n\
             [program.x.subcommands.y]\noperands = \"read\"\n\
             [program.x.subcommands.y.subcommands.z]\n\
             [[program.x.subcommands.y.subcommands.z.examples]]\ncmd = \"x y z\"\n",
            "[cmdlet.c]\n",
            "[l]\n",
        )
        .unwrap();
        assert_eq!(
            r.entries_without_examples(),
            vec!["prefix p", "program x y", "cmdlet c", "language l"]
        );
        let all: Vec<(String, String)> = r
            .examples()
            .into_iter()
            .map(|(w, e, _)| (w, e.cmd.clone()))
            .collect();
        assert_eq!(
            all,
            vec![
                ("rules/shell.toml program x".to_string(), "x".to_string()),
                (
                    "rules/shell.toml program x y z".to_string(),
                    "x y z".to_string()
                )
            ]
        );
    }

    fn err(shell: &str, ps: &str, code: &str) -> String {
        Rules::parse(shell, ps, code).err().expect("an error")
    }

    #[test]
    fn mistakes_in_a_rules_file_are_reported() {
        // A key that does not exist (a typo) is an error, not ignored.
        assert!(err("[program.x]\noperand = \"read\"\n", "", "").contains("unknown field"));
        assert!(err("[program.x]\noperands = \"reed\"\n", "", "").contains("rules/shell.toml"));
        // An option's table: a key that does not exist, a value it does not have.
        let opt = |t: &str| {
            err(
                &format!("[program.x]\npair_options = [\"-p\"]\noptions = {{ \"-p\" = {t} }}\n"),
                "",
                "",
            )
        };
        assert!(opt("{ role = \"write\", vlaue = 1 }").contains("rules/shell.toml"));
        assert!(opt("{ role = \"write\", value = 3 }").contains("-p has 2 values"));
        assert!(opt("{ role = \"write\", value = 0 }").contains("-p has 2 values"));
        assert!(err("", "[cmdlet.x]\nrole = {}\n", "").contains("rules/powershell.toml"));
        assert!(err("", "", "[python]\nraed = []\n").contains("rules/code.toml"));
        assert!(err("[program.x]\nignore_operands = '('\n", "", "").contains("ignore_operands"));
        assert!(
            err(
                "[program.x]\noptions = { \"-d\" = { role = \"read\", pattern = '(' } }\n",
                "",
                ""
            )
            .contains("option -d")
        );
        assert!(err("", "", "[python]\nread = ['(']\n").contains("python"));
        assert!(err("[program.x]\nhandler = \"nope\"\n", "", "").contains("no handler"));
        assert!(err("[program.x]\nhandler = \"find\"\n", "", "").contains("option_style"));
        assert!(err("", "[cmdlet.x]\nhandler = \"nope\"\n", "").contains("no handler"));
        assert!(err("[program.x]\nlanguage = \"cobol\"\n", "", "").contains("no language"));
        assert!(err("[program.x]\nscript_operand = true\n", "", "").contains("names no language"));
        assert!(err("[program.x]\nvalue_options = [\"o\"]\n", "", "").contains("is not an option"));
        assert!(
            err(
                "[program.x]\n[program.x.subcommands.y]\nskip_unless = [\"e\"]\n",
                "",
                ""
            )
            .contains("program x y")
        );
        assert!(
            err("[program.x]\naliases = [\"y\"]\n[program.y]\n", "", "").contains("named twice")
        );
        assert!(err("", "[cmdlet.x]\naliases = [\"Y\"]\n", "").contains("lower case"));
        assert!(err("", "[cmdlet.x]\n[cmdlet.y]\naliases = [\"x\"]\n", "").contains("named twice"));
        assert!(err("", "", "[shell]\n").contains("read as commands"));
    }

    #[test]
    fn an_option_role_finds_its_target() {
        let r = &*RULES;
        let curl = r.program("curl").unwrap();
        let d = curl.option_role("-d").unwrap();
        assert_eq!(d.role(), Role::Read);
        assert_eq!(d.target("@body.json"), Some("body.json"));
        assert_eq!(d.target("a=1"), None);
        let o = curl.option_role("-o").unwrap();
        assert_eq!((o.role(), o.target("x")), (Role::Write, Some("x")));
        assert_eq!(curl.values_of("-o"), 1);
        assert_eq!(curl.values_of("-s"), 0);
        let jq = r.program("jq").unwrap();
        assert_eq!(jq.values_of("--arg"), 2);
        // Of two values, the last is the target, or the one the rule says.
        let two = v(&["NAME", "file.json"]);
        assert_eq!(
            jq.option_role("--slurpfile").unwrap().pick(&two),
            Some("file.json")
        );
        let find = r.program("find").unwrap();
        assert_eq!(find.values_of("-fprintf"), 2);
        assert_eq!(
            find.option_role("-fprintf")
                .unwrap()
                .pick(&v(&["out.txt", "%p"])),
            Some("out.txt")
        );
        assert_eq!(find.option_role("-fprintf").unwrap().pick(&[]), None);
        let plutil = r.program("plutil").unwrap();
        assert!(plutil.same("-Convert", "-convert"), "words: case ignored");
        assert!(!curl.same("-O", "-o"), "gnu: case counts");
    }
}
