//! Splits a command line into its simple commands, as a POSIX shell or PowerShell reads it.
//! Quotes and escapes are removed, comments skipped; pipes, lists, subshells and blocks only
//! separate commands. A command substitution, quoted or not, adds the commands inside it, and
//! stays in its word as written. A here-document's body, and a here-string, are kept as the
//! command's input (code for `python3 -`, commands for `bash`). Variables are kept apart in their
//! words, so `effects` can put in the values the line gave them. `ps` reads PowerShell: the
//! backtick escapes, a backslash is a path separator, `{ }` are script blocks, `$x` is text.

/// A piece of a word.
#[derive(Clone, Debug, PartialEq)]
pub enum Part {
    Lit(String),
    /// `$name` or `${name}`; `raw` as written.
    Var {
        name: String,
        raw: String,
    },
    /// `$( … )` or `` `…` ``, as written.
    Subst(String),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Word {
    pub parts: Vec<Part>,
}

impl Word {
    fn push_str(&mut self, s: &str) {
        if let Some(Part::Lit(l)) = self.parts.last_mut() {
            l.push_str(s);
        } else {
            self.parts.push(Part::Lit(s.to_string()));
        }
    }
    fn push(&mut self, c: char) {
        self.push_str(c.encode_utf8(&mut [0; 4]));
    }
    /// The word as written, its quotes removed.
    pub fn text(&self) -> String {
        self.parts
            .iter()
            .map(|p| match p {
                Part::Lit(s) | Part::Subst(s) => s.as_str(),
                Part::Var { raw, .. } => raw.as_str(),
            })
            .collect()
    }
    /// The word, when it is plain text.
    pub fn literal(&self) -> Option<String> {
        self.parts
            .iter()
            .all(|p| matches!(p, Part::Lit(_)))
            .then(|| self.text())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Redir {
    pub op: String,
    pub target: Word,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Command {
    pub words: Vec<Word>,
    pub redirs: Vec<Redir>,
    /// A here-document's body or a here-string: what the command reads on its input.
    pub input: Option<String>,
}

struct Heredoc {
    delim: String,
    tabs: bool,
    cmd: usize,
}

struct Parser<'a> {
    s: &'a [char],
    ps: bool,
    /// How many substitutions deep this text is.
    depth: usize,
    /// Whether a substitution was nested too deep to be read.
    too_deep: bool,
    esc: char,
    cmds: Vec<(usize, Command)>,
    heredocs: Vec<Heredoc>,
    cur: Command,
    cur_id: usize,
    next_id: usize,
    word: Option<Word>,
    redir: Option<String>,
}

/// The index of the `)` that closes the parenthesis opened before `i`, or the end.
fn close_paren(s: &[char], mut i: usize, esc: char) -> usize {
    let mut depth = 1;
    while i < s.len() {
        let c = s[i];
        if c == esc {
            i += 2;
        } else if c == '\'' {
            i = s[i + 1..]
                .iter()
                .position(|&x| x == '\'')
                .map_or(s.len(), |k| i + 1 + k + 1);
        } else if c == '"' {
            i += 1;
            while i < s.len() && s[i] != '"' {
                i += if s[i] == esc { 2 } else { 1 };
            }
            i += 1;
        } else if c == '(' {
            depth += 1;
            i += 1;
        } else if c == ')' {
            depth -= 1;
            if depth == 0 {
                return i;
            }
            i += 1;
        } else {
            i += 1;
        }
    }
    s.len()
}

fn is_name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_'
}
fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

impl<'a> Parser<'a> {
    fn word(&mut self) -> &mut Word {
        self.word.get_or_insert_with(Word::default)
    }

    fn end_word(&mut self) {
        let Some(w) = self.word.take() else { return };
        match self.redir.take() {
            None => self.cur.words.push(w),
            Some(op) if op == "<<" || op == "<<-" => self.heredocs.push(Heredoc {
                delim: w.text(),
                tabs: op == "<<-",
                cmd: self.cur_id,
            }),
            Some(op) if op == "<<<" => self.cur.input = Some(w.text()),
            Some(op) => self.cur.redirs.push(Redir { op, target: w }),
        }
    }

    fn end_cmd(&mut self) {
        self.end_word();
        self.redir = None;
        let cur = std::mem::take(&mut self.cur);
        if !cur.words.is_empty() || !cur.redirs.is_empty() || cur.input.is_some() {
            self.cmds.push((self.cur_id, cur));
        }
        self.cur_id = self.next_id;
        self.next_id += 1;
    }

    /// The commands of a substitution, unless it is nested deeper than any command would be.
    fn inner(&mut self, src: &str) {
        if self.depth < MAX_SUBST_DEPTH {
            let (cmds, too_deep) = parse_at(src, self.ps, self.depth + 1);
            self.too_deep |= too_deep;
            for c in cmds {
                self.cmds.push((usize::MAX, c));
            }
        } else {
            self.too_deep = true;
        }
    }

    /// `$( … )` at `j` (also `$(( … ))`, arithmetic, which holds no command): the index after it.
    fn subst(&mut self, j: usize) -> usize {
        let end = close_paren(self.s, j + 2, self.esc);
        let inner_end = end.min(self.s.len());
        let raw: String = self.s[j..(end + 1).min(self.s.len())].iter().collect();
        if self.s.get(j + 2) != Some(&'(') {
            let inner: String = self.s[(j + 2).min(inner_end)..inner_end].iter().collect();
            self.inner(&inner);
            self.word().parts.push(Part::Subst(raw));
        } else {
            self.word().push_str(&raw);
        }
        end + 1
    }

    /// `` `…` `` at `j` (POSIX shells only).
    fn backtick(&mut self, j: usize) -> usize {
        let n = self.s.len();
        let mut k = j + 1;
        while k < n && self.s[k] != '`' {
            k += if self.s[k] == '\\' { 2 } else { 1 };
        }
        let k = k.min(n);
        let inner: String = self.s[j + 1..k].iter().collect();
        let mut unescaped = String::new();
        let mut it = inner.chars().peekable();
        while let Some(c) = it.next() {
            if c == '\\' && matches!(it.peek(), Some('$' | '`' | '\\')) {
                unescaped.push(it.next().unwrap_or('\\'));
            } else {
                unescaped.push(c);
            }
        }
        self.inner(&unescaped);
        let raw: String = self.s[j..(k + 1).min(n)].iter().collect();
        self.word().parts.push(Part::Subst(raw));
        k + 1
    }

    /// `$` at `i`, outside single quotes (POSIX shells only): a variable, or plain text.
    fn dollar(&mut self, i: usize) -> usize {
        let s = self.s;
        match s.get(i + 1) {
            Some(&c) if is_name_start(c) => {
                let mut k = i + 1;
                while k < s.len() && is_name_char(s[k]) {
                    k += 1;
                }
                let name: String = s[i + 1..k].iter().collect();
                let raw = format!("${name}");
                self.word().parts.push(Part::Var { name, raw });
                k
            }
            Some('{') => {
                let end = s[i + 2..]
                    .iter()
                    .position(|&x| x == '}')
                    .map_or(s.len(), |p| i + 2 + p);
                let inner: String = s[i + 2..end].iter().collect();
                let raw: String = s[i..(end + 1).min(s.len())].iter().collect();
                let simple = inner.chars().next().is_some_and(is_name_start)
                    && inner.chars().all(is_name_char);
                if simple {
                    self.word().parts.push(Part::Var { name: inner, raw });
                } else {
                    self.word().push_str(&raw);
                }
                end + 1
            }
            Some(&c) if "0123456789@*#?$!-".contains(c) => {
                self.word().push_str(&format!("${c}"));
                i + 2
            }
            _ => {
                self.word().push('$');
                i + 1
            }
        }
    }

    fn run(mut self) -> (Vec<Command>, bool) {
        let s = self.s;
        let n = s.len();
        let (ps, esc) = (self.ps, self.esc);
        let mut i = 0;
        while i < n {
            let c = s[i];
            if c == esc {
                let next = s.get(i + 1).copied();
                if let Some(d) = next.filter(|&d| d != '\n' && d != '\r') {
                    self.word().push(d);
                }
                i += if next == Some('\r') && s.get(i + 2) == Some(&'\n') {
                    3
                } else {
                    2
                };
            } else if c == '\'' {
                self.word();
                let mut j = i + 1;
                loop {
                    let k = s[j.min(n)..]
                        .iter()
                        .position(|&x| x == '\'')
                        .map_or(n, |p| j + p);
                    let text: String = s[j.min(n)..k].iter().collect();
                    self.word().push_str(&text);
                    j = k + 1;
                    if ps && s.get(j) == Some(&'\'') {
                        self.word().push('\''); // '' is a quote in PowerShell
                        j += 1;
                    } else {
                        break;
                    }
                }
                i = j;
            } else if c == '"' {
                self.word();
                let mut j = i + 1;
                while j < n && s[j] != '"' {
                    if s[j] == esc && j + 1 < n {
                        let d = s[j + 1];
                        if d == '\n' {
                            // a line continuation
                        } else if ps || "$`\"\\".contains(d) {
                            self.word().push(d);
                        } else {
                            self.word().push(s[j]);
                            self.word().push(d);
                        }
                        j += 2;
                    } else if s[j] == '$' && s.get(j + 1) == Some(&'(') {
                        j = self.subst(j);
                    } else if !ps && s[j] == '`' {
                        j = self.backtick(j);
                    } else if !ps && s[j] == '$' {
                        j = self.dollar(j);
                    } else {
                        self.word().push(s[j]);
                        j += 1;
                    }
                }
                i = j + 1;
            } else if ps
                && c == '@'
                && matches!(s.get(i + 1), Some('"' | '\''))
                && (s.get(i + 2) == Some(&'\n')
                    || (s.get(i + 2) == Some(&'\r') && s.get(i + 3) == Some(&'\n')))
            {
                // A here-string: a value, never a file.
                let q = s[i + 1];
                let end = (i + 2..n.saturating_sub(2))
                    .find(|&k| s[k] == '\n' && s[k + 1] == q && s[k + 2] == '@');
                self.word().push_str("@here-string");
                i = end.map_or(n, |e| e + 3);
            } else if c == '\n' {
                self.end_cmd();
                i += 1;
                for h in std::mem::take(&mut self.heredocs) {
                    let mut body = vec![];
                    while i < n {
                        let j = s[i..].iter().position(|&x| x == '\n').map_or(n, |p| i + p);
                        let line: String = s[i..j].iter().collect();
                        i = j + 1;
                        let bare = if h.tabs {
                            line.trim_start_matches('\t')
                        } else {
                            &line
                        };
                        if bare.trim() == h.delim {
                            break;
                        }
                        body.push(line);
                    }
                    if let Some((_, cmd)) = self.cmds.iter_mut().rev().find(|(id, _)| *id == h.cmd)
                    {
                        cmd.input = Some(body.join("\n"));
                    }
                }
            } else if c == ' ' || c == '\t' || c == '\r' {
                self.end_word();
                i += 1;
            } else if ps && c == '<' && s.get(i + 1) == Some(&'#') {
                i = (i + 2..n.saturating_sub(1))
                    .find(|&k| s[k] == '#' && s[k + 1] == '>')
                    .map_or(n, |k| k + 2);
            } else if c == '#' && self.word.is_none() {
                while i < n && s[i] != '\n' {
                    i += 1;
                }
            } else if c == '$' && s.get(i + 1) == Some(&'(') {
                i = self.subst(i);
            } else if !ps && c == '`' {
                i = self.backtick(i);
            } else if !ps && c == '$' {
                i = self.dollar(i);
            } else if !ps && c == '&' && s.get(i + 1) == Some(&'>') {
                self.end_word();
                i += 2;
                self.redir = Some(">".into());
                if s.get(i) == Some(&'>') {
                    i += 1;
                }
            } else if ";|&()".contains(c) || (ps && "{}".contains(c)) {
                self.end_cmd();
                i += 1;
            } else if c == '>' || (c == '<' && !ps) {
                // The fd number of 2>file (*> in PowerShell) is not a word.
                let fd = self.word.as_ref().and_then(Word::literal).is_some_and(|w| {
                    w == "*" || (!w.is_empty() && w.chars().all(|c| c.is_ascii_digit()))
                });
                if fd {
                    self.word = None;
                } else {
                    self.end_word();
                }
                let mut op = c.to_string();
                i += 1;
                let at = |k: usize| s.get(k).copied();
                if c == '<' && at(i) == Some('<') {
                    op = "<<".into();
                    i += 1;
                    if at(i) == Some('<') {
                        op = "<<<".into();
                        i += 1;
                    } else if at(i) == Some('-') {
                        op = "<<-".into();
                        i += 1;
                    }
                } else if c == '>' && matches!(at(i), Some('>' | '|')) {
                    if at(i) == Some('>') {
                        op = ">>".into();
                    }
                    i += 1;
                } else if c == '<' && at(i) == Some('>') {
                    op = "<>".into();
                    i += 1;
                }
                if at(i) == Some('&') {
                    // 2>&1: no file
                    i += 1;
                    while i < n && (s[i].is_ascii_digit() || s[i] == '-') {
                        i += 1;
                    }
                    continue;
                }
                while i < n && (s[i] == ' ' || s[i] == '\t') {
                    i += 1;
                }
                self.redir = Some(op);
            } else {
                self.word().push(c);
                i += 1;
            }
        }
        self.end_cmd();
        (
            self.cmds.into_iter().map(|(_, c)| c).collect(),
            self.too_deep,
        )
    }
}

/// The simple commands of a command line, in the order they appear (the commands of a
/// substitution come before the command that holds it).
#[cfg(test)]
pub fn parse(src: &str, ps: bool) -> Vec<Command> {
    parse_checked(src, ps).0
}

/// The simple commands of a command line, and whether some of its substitutions were nested too
/// deep to be read (MAX_SUBST_DEPTH): its commands are then not all there.
pub fn parse_checked(src: &str, ps: bool) -> (Vec<Command>, bool) {
    parse_at(src, ps, 0)
}

/// Substitutions inside substitutions are read this many levels deep: each level is read again
/// (and parsed by a call inside a call), so text nested deeper is not followed.
const MAX_SUBST_DEPTH: usize = 8;

fn parse_at(src: &str, ps: bool, depth: usize) -> (Vec<Command>, bool) {
    let chars: Vec<char> = src.chars().collect();
    Parser {
        s: &chars,
        ps,
        depth,
        too_deep: false,
        esc: if ps { '`' } else { '\\' },
        cmds: vec![],
        heredocs: vec![],
        cur: Command::default(),
        cur_id: 0,
        next_id: 1,
        word: None,
        redir: None,
    }
    .run()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(src: &str, ps: bool) -> Vec<Vec<String>> {
        parse(src, ps)
            .iter()
            .map(|c| c.words.iter().map(Word::text).collect())
            .collect()
    }

    #[test]
    fn substitutions_nested_deeper_than_any_command_are_not_followed() {
        let n = 100_000;
        let src = format!("echo {}cat deep.txt{}", "$(".repeat(n), ")".repeat(n));
        let cmds = parse(&src, false);
        assert_eq!(cmds.last().unwrap().words[0].text(), "echo");
        assert!(cmds.iter().all(|c| c.words[0].text() != "cat"));
        assert!(parse_checked(&src, false).1, "it says so");
        assert!(!parse_checked("echo $(cat $(ls a))", false).1);
        let src = format!("echo {}cat deep.txt{}", "$(".repeat(n), "");
        assert_eq!(parse(&src, false).last().unwrap().words[0].text(), "echo");
        let src = format!(
            "Write-Output {}gc deep.txt{}",
            "$(".repeat(n),
            ")".repeat(n)
        );
        assert_eq!(
            parse(&src, true).last().unwrap().words[0].text(),
            "Write-Output"
        );
        // A few levels are followed.
        assert_eq!(
            texts("echo $(cat $(ls $(pwd)))", false),
            vec![
                vec!["pwd"],
                vec!["ls", "$(pwd)"],
                vec!["cat", "$(ls $(pwd))"],
                vec!["echo", "$(cat $(ls $(pwd)))"]
            ]
        );
    }

    #[test]
    fn splits_lists_pipes_and_subshells() {
        assert_eq!(
            texts("cd repo && (cat a | wc -l); echo done", false),
            vec![
                vec!["cd", "repo"],
                vec!["cat", "a"],
                vec!["wc", "-l"],
                vec!["echo", "done"]
            ]
        );
        assert_eq!(texts("# only a comment", false), Vec::<Vec<String>>::new());
        assert_eq!(texts("echo a#b # c", false), vec![vec!["echo", "a#b"]]);
    }

    #[test]
    fn removes_quotes_and_escapes() {
        assert_eq!(
            texts(r#"echo 'a b' "c \"d\" \n" e\ f g\"#, false),
            vec![vec!["echo", "a b", r#"c "d" \n"#, "e f", "g"]]
        );
        assert_eq!(texts("echo a \\\n  b", false), vec![vec!["echo", "a", "b"]]);
        assert_eq!(
            texts("echo a \\\r\n  b", false),
            vec![vec!["echo", "a", "b"]]
        );
        assert_eq!(texts("echo \"a\\\nb\"", false), vec![vec!["echo", "ab"]]);
        assert_eq!(texts("echo '' \"\"", false), vec![vec!["echo", "", ""]]);
        assert_eq!(texts("echo 'open", false), vec![vec!["echo", "open"]]);
    }

    #[test]
    fn reads_redirections() {
        let c = &parse("cat <in.txt >out.txt 2>>err.log 2>&1 &>all.log <>rw", false)[0];
        let r: Vec<(&str, String)> = c
            .redirs
            .iter()
            .map(|r| (r.op.as_str(), r.target.text()))
            .collect();
        assert_eq!(
            r,
            vec![
                ("<", "in.txt".into()),
                (">", "out.txt".into()),
                (">>", "err.log".into()),
                (">", "all.log".into()),
                ("<>", "rw".into())
            ]
        );
        assert_eq!(c.words.len(), 1);
        let c = &parse("echo x >| forced.txt &>> both.log", false)[0];
        assert_eq!(c.redirs[0].target.text(), "forced.txt");
        assert_eq!(
            (c.redirs[1].op.as_str(), c.redirs[1].target.text()),
            (">", "both.log".into())
        );
    }

    #[test]
    fn keeps_here_documents_and_here_strings_as_input() {
        let cmds = parse(
            "python3 - <<'EOF' && echo ok\nprint(1)\n  EOF\nchmod +x a.sh",
            false,
        );
        assert_eq!(cmds[0].input.as_deref(), Some("print(1)"));
        assert_eq!(cmds[1].words[0].text(), "echo");
        assert_eq!(cmds[2].words[0].text(), "chmod");
        let cmds = parse("cat <<-END\n\tline\n\tEND\n", false);
        assert_eq!(cmds[0].input.as_deref(), Some("\tline"));
        let cmds = parse("python3 <<< \"print(2)\"", false);
        assert_eq!(cmds[0].input.as_deref(), Some("print(2)"));
        // A body that never ends runs to the end of the text.
        let cmds = parse("cat <<EOF\na\nb", false);
        assert_eq!(cmds[0].input.as_deref(), Some("a\nb"));
        // A here-document of a command that has no words is dropped.
        assert_eq!(parse("<<EOF\nx\nEOF", false).len(), 0);
    }

    #[test]
    fn keeps_variables_apart() {
        let c = &parse(r#"cat "$dir/${name}.txt" '$lit' $1 ${x:-y} $ \$esc"#, false)[0];
        assert_eq!(
            c.words[1].parts,
            vec![
                Part::Var {
                    name: "dir".into(),
                    raw: "$dir".into()
                },
                Part::Lit("/".into()),
                Part::Var {
                    name: "name".into(),
                    raw: "${name}".into()
                },
                Part::Lit(".txt".into()),
            ]
        );
        assert_eq!(c.words[1].text(), "$dir/${name}.txt");
        assert_eq!(c.words[1].literal(), None);
        assert_eq!(c.words[2].literal().as_deref(), Some("$lit"));
        assert_eq!(c.words[3].literal().as_deref(), Some("$1"));
        assert_eq!(c.words[4].literal().as_deref(), Some("${x:-y}"));
        assert_eq!(c.words[5].literal().as_deref(), Some("$"));
        assert_eq!(c.words[6].literal().as_deref(), Some("$esc"));
        // PowerShell variables are text.
        assert_eq!(
            parse("Get-Content $f", true)[0].words[1]
                .literal()
                .as_deref(),
            Some("$f")
        );
        // An unclosed ${ runs to the end.
        assert_eq!(parse("echo ${x", false)[0].words[1].text(), "${x");
    }

    #[test]
    fn reads_the_commands_inside_substitutions() {
        let cmds = parse(
            r#"echo "$(cat inner.txt)" `cat old.txt` $((1 + 2)) "\`x\`""#,
            false,
        );
        assert_eq!(
            cmds[0].words.iter().map(Word::text).collect::<Vec<_>>(),
            vec!["cat", "inner.txt"]
        );
        assert_eq!(
            cmds[1].words.iter().map(Word::text).collect::<Vec<_>>(),
            vec!["cat", "old.txt"]
        );
        let echo = &cmds[2];
        assert_eq!(
            echo.words[1].parts,
            vec![Part::Subst("$(cat inner.txt)".into())]
        );
        assert_eq!(
            echo.words[2].parts,
            vec![Part::Subst("`cat old.txt`".into())]
        );
        assert_eq!(echo.words[3].literal().as_deref(), Some("$((1 + 2))"));
        assert_eq!(echo.words[4].literal().as_deref(), Some("`x`"));
        // Escapes inside backticks, and parentheses and quotes inside $( ).
        let cmds = parse(r#"a `cat \$x \\y` $(cat ')' "(" \) z)"#, false);
        assert_eq!(cmds[0].words[1].text(), "$x");
        assert_eq!(cmds[0].words[2].text(), "y");
        assert_eq!(
            cmds[1].words.iter().map(Word::text).collect::<Vec<_>>(),
            vec!["cat", ")", "(", ")", "z"]
        );
        // Unclosed substitutions run to the end.
        assert_eq!(parse("echo $(cat a", false)[0].words[1].text(), "a");
        assert_eq!(parse("echo `cat b", false)[0].words[1].text(), "b");
        assert_eq!(parse("echo $(", false).len(), 1);
    }

    #[test]
    fn reads_powershell() {
        assert_eq!(
            texts(
                "Get-Content `\n  a.txt; Write-Output 'it''s' \"a`\"b\" { x }",
                true
            ),
            vec![
                vec!["Get-Content", "a.txt"],
                vec!["Write-Output", "it's", "a\"b"],
                vec!["x"]
            ]
        );
        assert_eq!(
            texts("<# block\ncomment #> gc a.txt", true),
            vec![vec!["gc", "a.txt"]]
        );
        assert_eq!(texts("<# never closed", true), Vec::<Vec<String>>::new());
        let c = &parse("$s = @'\nnot > a file\n'@\nSet-Content x $s", true);
        assert_eq!(
            c[0].words.iter().map(Word::text).collect::<Vec<_>>(),
            vec!["$s", "=", "@here-string"]
        );
        assert!(c[0].redirs.is_empty());
        let c = &parse("$s = @\"\r\nnever closed", true);
        assert_eq!(c[0].words[2].text(), "@here-string");
        // < is not a redirection; *> and 2> are.
        let c = &parse("x *> all.txt 2> $null", true)[0];
        assert_eq!(
            c.redirs.iter().map(|r| r.target.text()).collect::<Vec<_>>(),
            vec!["all.txt", "$null"]
        );
        assert_eq!(parse("a < b", true)[0].words.len(), 3);
    }
}
