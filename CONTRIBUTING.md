# Contributing

Anyone can open an issue or submit a pull request from a fork. Ion Ionascu reviews changes to the upstream project. Contributions are distributed under the project's MIT license.

For a bug report, include the inspector version (`coding-agent-inspector --version`, or `session-compare --version`), Claude Code version (`claude --version`) or Codex version (`codex --version`), OS, CPU architecture, browser, steps to reproduce, and expected and actual results. Use a synthetic session. Captures, terminal logs and screenshots may contain prompts, credentials, file paths or proprietary code. Report vulnerabilities through the [security policy](SECURITY.md).

For a change, create a branch in your fork, add a test that exercises the affected behavior, update the docs it affects (the README, [`docs/`](docs), [SECURITY.md](SECURITY.md)), and open a PR against `main`. Keep it to one change. Explain what changed and how you verified it. Keep earlier Claude Code and Codex releases working: read a changed event format beside the old one. If a change needs a newer release anyway, say so in the PR and list it under [Supported versions](docs/limitations.md#supported-versions). The project uses stable Rust, Node 22 or later, and Chrome for the browser tests. Run these checks from the repository root, in this order: the export's tests run the binary that `cargo build` makes.

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
node --test tests/js/*.test.mjs
node --test tests/e2e/*.test.mjs
```

CI runs three more, which matter only when a change touches what they cover:

- **A launcher:** `shellcheck claude-with-inspector.sh codex-with-inspector.sh`. Keep an agent's `.sh` and `.cmd` launchers alike.
- **A dependency:** CI builds the third-party notices with `cargo about`, which fails unless every dependency's license is one that [`about.toml`](about.toml) accepts. Add a dependency only when the standard library and the crates already used don't do it, and say in `Cargo.toml` why it is there. The pages and scripts take none: they are plain HTML, CSS and JavaScript, with no packages and no build step.
- **Release packaging** ([`.github/release/`](.github/release), the workflows): `bash tests/release/macos.sh`, on macOS, and `python3 tests/release/homebrew.py`.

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

[`rules/prices.toml`](rules/prices.toml) holds the list prices from which `session-compare` [estimates costs](docs/compare.md#estimated-costs) that were not logged. Copy a price from the provider's own page, which the file names, never from memory or another list, and set `checked` to the day you compared the whole file with both pages. A new kind of price needs an example: a call's tokens and what it costs. `cargo test prices` checks them. The arithmetic is in [`src/compare/prices.rs`](src/compare/prices.rs).

The tests create temporary directories and start the inspector on separate free ports, so they leave a running inspector and its data folder alone. The browser tests are skipped without Chrome; set `CHROME` if it isn't found. Use synthetic data in tests, never a real capture. Measure coverage with `cargo llvm-cov --locked --summary-only --fail-under-lines 95` and `node --test --experimental-test-coverage tests/js/*.test.mjs`: CI requires Rust line coverage of at least 95%, and exercises both packaged executables and the launchers of each download.

[AGENTS.md](AGENTS.md) holds the requirements a change must keep (storage, telemetry, the pages, provenance, the proxy, tests) and the project's coding practices. Coding agents read it by themselves. It holds for a change written by hand too.
