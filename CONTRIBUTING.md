# Contributing

Anyone can open an issue or submit a pull request from a fork. Ion Ionascu reviews changes to the upstream project. Contributions are distributed under the project's MIT license.

For a bug report, include the inspector version (`coding-agent-inspector --version`), Claude Code version (`claude --version`) or Codex version (`codex --version`), OS, CPU architecture, browser, steps to reproduce, and expected and actual results. Use a synthetic session. Captures, terminal logs and screenshots may contain prompts, credentials, file paths or proprietary code. Report vulnerabilities through the [security policy](SECURITY.md).

For a change, create a branch in your fork, add a test that exercises the affected behavior, and open a PR against `main`. Explain what changed and how you verified it. Keep earlier Claude Code and Codex releases working: read a changed event format beside the old one. If a change needs a newer release anyway, say so in the PR and list it under [Supported versions](docs/limitations.md#supported-versions). The project uses stable Rust, Node 22 or later, and Chrome for the browser test. Run these checks from the repository root.

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
node --test tests/js/*.test.mjs
node --test tests/e2e/*.test.mjs
```

## Teach the inspector a command

The visual view draws what a terminal command reads, writes, searches or fetches from the rules in [`rules/`](rules). They are plain TOML files, and you don't need to know Rust to change them:

- [`rules/shell.toml`](rules/shell.toml): programs (`cat`, `sed -i`, `curl -o`, `git checkout -- FILE`), the programs that run another command (`sudo`, `timeout`), and the programs that run code (`bash -c`, `python3 -c`, `node script.js`).
- [`rules/powershell.toml`](rules/powershell.toml): PowerShell cmdlets and their aliases.
- [`rules/code.toml`](rules/code.toml): patterns that find files and URLs in inline code (`open('a.txt', 'w')` in `python3 -c …`).

Each file starts with the keys it takes. To add a program, copy an entry that works the same way and add at least one example: a command line and exactly what it should yield. For example:

```toml
[program.unzip]
value_options = ["-x", "-P"]
options = { "-d" = "write" }   # the folder it extracts to
positional = ["read"]          # the archive; the operands after it name files inside it

[[program.unzip.examples]]
cmd = "unzip -o release.zip -d out"
read = ["release.zip"]
write = ["out"]
```

`cargo test` checks every example, subcommands' included (an entry under `[program.git.subcommands.rm]` needs its own `[[program.git.subcommands.rm.examples]]`), and also catches keys that don't exist, broken regular expressions and names used twice. Run `cargo test rules` and `cargo test effects` for a quick check. The rules are built into the binary, so rebuild to try them in the app. The inspector reads stored sessions again with its current rules. When a program needs more than the keys allow, add a `handler` in [`src/effects.rs`](src/effects.rs) for only that part, as `find` has for telling its paths from its expression: its other keys, such as `find`'s file options, stay in the rules file. Shell syntax (quotes, pipes, variables, here-documents) is read in [`src/shell.rs`](src/shell.rs).

[`rules/provenance.toml`](rules/provenance.toml) sets what [Provenance](docs/ui-guide.md#provenance) compares: which tools' results are untrusted sources, which tool calls are checked, which of their fields and which fields a check needs, the kinds of fragment (URLs, domains, paths, long tokens) with their minimum lengths, the top-level domains that make a host name written alone a domain, the common values to ignore, and the input fields Claude Code logs as "<N chars; not recorded>" once a call ran. Every entry has examples too: a text and the fragments it yields, a tool call and the fragments read from it (or that it lacks what the check needs), a tool that is or isn't a source (or, for a command too long or complex to read or a call without one, may be), or a logged value and whether it stands for text not recorded. `cargo test provenance` checks them. The matching itself is in [`src/provenance.rs`](src/provenance.rs).

The tests create temporary directories and start the inspector on separate free ports, so they leave a running inspector and its `data/` alone. The browser test is skipped without Chrome; set `CHROME` if it isn't found. Measure coverage with `cargo llvm-cov --summary-only` and `node --test --experimental-test-coverage tests/js/*.test.mjs`. CI also measures Rust line coverage and exercises each packaged executable and launcher. See [AGENTS.md](AGENTS.md) for the storage, telemetry, UI and test requirements.
