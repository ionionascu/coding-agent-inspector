# Contributing

Anyone can open an issue or submit a pull request from a fork. Ion Ionascu reviews changes to the upstream project. Contributions are distributed under the project's MIT license.

For a bug report, include the inspector version (`coding-agent-inspector --version`), Claude Code version (`claude --version`) or Codex version (`codex --version`), OS, CPU architecture, browser, steps to reproduce, and expected and actual results. Use a synthetic session. Captures, terminal logs and screenshots may contain prompts, credentials, file paths or proprietary code. Report vulnerabilities through the [security policy](SECURITY.md).

For a change, create a branch in your fork, add a test that exercises the affected behavior, and open a PR against `main`. Explain what changed and how you verified it. Keep earlier Claude Code and Codex releases working: read a changed event format beside the old one. If a change needs a newer release anyway, say so in the PR and list it under [Supported versions](docs/limitations.md#supported-versions). The project uses stable Rust, Node 22 or later, and Chrome for the browser test. Run these checks from the repository root.

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
node --test tests/js/*.test.mjs
cargo build --locked
node --test tests/e2e/*.test.mjs
```

The tests create temporary directories and start the inspector on separate free ports, so they leave a running inspector and its `data/` alone. The browser test is skipped without Chrome; set `CHROME` if it isn't found. Measure coverage with `cargo llvm-cov --summary-only` and `node --test --experimental-test-coverage tests/js/*.test.mjs`. CI also measures Rust line coverage and exercises each packaged executable and launcher. See [AGENTS.md](AGENTS.md) for the storage, telemetry, UI and test requirements.
