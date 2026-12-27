//! One command for everything: `coding-agent-inspector claude` (or `codex`) starts the inspector in
//! the background unless one runs, opens its page and runs the agent with its telemetry sent there.
//! `coding-agent-inspector stop` ends that inspector.
//!
//! What the agent is started with comes from the running inspector (`/api/info`), which knows its
//! ports and folders, never from settings written again here.

use crate::{Args, reachable};
use clap::ArgMatches;
use clap::parser::ValueSource;
use coding_agent_inspector::{data_dir, explain, web};
use serde_json::Value;
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, IsTerminal};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// Where an inspector in the background prints, in its data folder.
const LOG: &str = "inspector.log";
/// How long one question to the inspector may take. Windows takes two seconds to say that nothing
/// listens on a port of this computer.
const ASK: Duration = Duration::from_secs(5);
/// How long to wait for a program that has the page's port and doesn't answer: another
/// `coding-agent-inspector claude` may have started an inspector that still loads its sessions.
const PATIENCE: Duration = Duration::from_secs(60);
/// How long an inspector may take to stop. It gives running requests ten seconds.
const STOPPING: Duration = Duration::from_secs(20);
const BASE_URL: &str = "ANTHROPIC_BASE_URL";

#[derive(clap::Subcommand, Debug)]
pub enum Cmd {
    /// Stop the inspector that runs on --ui-port, also one in the background
    Stop,
    /// The agent to run and its arguments, all as they were given.
    #[command(external_subcommand)]
    Agent(Vec<OsString>),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Agent {
    Claude,
    Codex,
}

impl Agent {
    fn named(name: &OsStr) -> Option<Agent> {
        match name.to_str() {
            Some("claude") => Some(Agent::Claude),
            Some("codex") => Some(Agent::Codex),
            _ => None,
        }
    }

    fn program(self) -> &'static str {
        match self {
            Agent::Claude => "claude",
            Agent::Codex => "codex",
        }
    }
}

/// Runs the command, and returns the exit code. What it says goes to standard error: standard
/// output is the agent's.
pub async fn main(args: &Args, matches: &ArgMatches, cmd: &Cmd) -> i32 {
    let done = match cmd {
        Cmd::Stop => stop(args).await,
        Cmd::Agent(words) => run(args, matches, words).await,
    };
    done.unwrap_or_else(|e| {
        eprintln!("coding-agent-inspector: {e}");
        1
    })
}

async fn run(args: &Args, matches: &ArgMatches, words: &[OsString]) -> Result<i32, String> {
    let (name, agent_args) = words.split_first().ok_or("name an agent to run")?;
    let agent = Agent::named(name).ok_or_else(|| {
        format!(
            "there is no command {name:?}: run claude, codex or stop, with the inspector's own \
             options before it (see --help)"
        )
    })?;
    // Before anything is started for it.
    let program = find_program(agent.program(), std::env::var_os("PATH").as_deref())
        .ok_or_else(|| format!("{} is not installed, or not on your PATH", agent.program()))?;

    let url = page_url(args);
    // The options before the agent's name are the inspector's.
    let given: Vec<OsString> = std::env::args_os().skip(1).collect();
    let own = &given[..given.len().saturating_sub(words.len())];
    let (info, started) = running_inspector(args, &url, own).await?;
    if !started {
        let other = conflicts(args, matches, &info);
        if !other.is_empty() {
            return Err(format!(
                "the inspector at {url} already runs with other settings than {}. Leave these \
                 options out, or stop it first: {}",
                other.join(", "),
                stop_command(args)
            ));
        }
        let version = info["version"]
            .as_str()
            .unwrap_or("0.1.0-alpha.9 or earlier");
        if version != env!("CARGO_PKG_VERSION") {
            eprintln!(
                "The inspector that runs is version {version}, and this is {}. To change over, \
                 stop it and run this again.",
                env!("CARGO_PKG_VERSION")
            );
        }
    }
    let gateway = std::env::var(BASE_URL).ok();
    let mut command = agent_command(agent, &program, &info, args.proxy, gateway.as_deref())?;
    command.args(agent_args);

    eprintln!(
        "Inspector: {url} (it keeps running; to stop it: {})",
        stop_command(args)
    );
    if !args.no_open && info["pages"].as_u64().unwrap_or(0) == 0 {
        open_page(&url);
    }
    if started && let Some(notice) = info["notice"].as_str() {
        eprintln!("{notice}");
        let dir = shown(info["data_dir"].as_str().unwrap_or_default());
        eprintln!(
            "The export line is in {}.",
            Path::new(&dir).join(LOG).display()
        );
        // The agent's own screen would push it out of sight.
        if std::io::stdin().is_terminal() && std::io::stderr().is_terminal() {
            eprintln!("Press Enter to start {}.", agent.program());
            std::io::stdin()
                .lock()
                .read_line(&mut String::new())
                .map_err(|e| format!("cannot read from the terminal: {e}"))?;
        }
    }
    become_agent(command).await
}

fn page_url(args: &Args) -> String {
    format!("http://{}:{}", reachable(&args.host), args.ui_port)
}

fn stop_command(args: &Args) -> String {
    let mut c = "coding-agent-inspector".to_string();
    if args.host != "127.0.0.1" {
        c += &format!(" --host {}", args.host);
    }
    if args.ui_port != 7070 {
        c += &format!(" --ui-port {}", args.ui_port);
    }
    c + " stop"
}

// ---------------- the inspector ----------------

/// What answers at the page's address.
#[derive(Debug)]
enum Found {
    /// An inspector, with its `/api/info`.
    Inspector(Value),
    Nothing,
    /// Something took the connection and says nothing: an inspector still loading its sessions does.
    Silent,
    /// Another program, or an inspector that refuses this address.
    Other,
}

fn client() -> Result<reqwest::Client, String> {
    web::install_tls();
    reqwest::Client::builder()
        .timeout(ASK)
        // The inspector is on this computer: HTTP_PROXY is for other places.
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("cannot set up HTTP: {e}"))
}

async fn ask(http: &reqwest::Client, url: &str) -> Found {
    let answer = match http.get(format!("{url}/api/info")).send().await {
        Ok(r) => r.json::<Value>().await,
        Err(e) => Err(e),
    };
    match answer {
        Ok(info) if info["otlp_endpoint"].is_string() && info["env"].is_object() => {
            Found::Inspector(info)
        }
        Ok(_) => Found::Other,
        Err(e) if e.is_timeout() => Found::Silent,
        Err(e) if e.is_connect() => Found::Nothing,
        Err(e) if e.is_decode() => Found::Other,
        // The connection broke: it is starting or stopping.
        Err(_) => Found::Silent,
    }
}

/// The inspector at `url`, started in the background with the options `own` when there is none,
/// and whether it was.
async fn running_inspector(
    args: &Args,
    url: &str,
    own: &[OsString],
) -> Result<(Value, bool), String> {
    let http = client()?;
    let mut started: Option<Background> = None;
    let begun = Instant::now();
    loop {
        let found = ask(&http, url).await;
        let ended = match &mut started {
            Some(b) => b.ended()?,
            None => false,
        };
        match found {
            // Another start can have taken the port first: then that one answers.
            Found::Inspector(info) => {
                let own = started.is_some_and(|b| info["pid"] == b.child.id());
                return Ok((info, own));
            }
            Found::Other => {
                return Err(format!(
                    "another program answers at {url}. Choose another port for the page: \
                     coding-agent-inspector --ui-port <port> …"
                ));
            }
            Found::Nothing => match &started {
                None => {
                    eprintln!("Starting the inspector…");
                    started = Some(Background::start(args, own)?);
                }
                Some(b) if ended => return Err(b.why_not()),
                Some(_) => {}
            },
            // The one started here gets the time it needs to load its sessions.
            Found::Silent if started.is_some() && !ended => {}
            Found::Silent if begun.elapsed() > PATIENCE => {
                return Err(format!(
                    "a program has the port of {url} and doesn't answer. Stop it, or choose \
                     another port for the page: coding-agent-inspector --ui-port <port> …"
                ));
            }
            Found::Silent => {}
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The log of a new start, emptied: each start tells its own story, and nothing grows for good.
fn open_log(path: &Path) -> std::io::Result<fs::File> {
    // Emptied by an open of its own: Windows lets nobody shorten a file that is open to append.
    fs::write(path, "")?;
    OpenOptions::new().append(true).open(path)
}

/// An inspector started here, which goes on without this process.
struct Background {
    child: Child,
    log: PathBuf,
}

impl Background {
    fn start(args: &Args, own: &[OsString]) -> Result<Background, String> {
        let dir = args
            .data_dir
            .clone()
            .map_or_else(data_dir::default_dir, Ok)?;
        fs::create_dir_all(&dir)
            .map_err(|e| format!("cannot create the data folder {}: {e}", dir.display()))?;
        let log = dir.join(LOG);
        let cannot = |e| format!("cannot write {}: {e}", log.display());
        let out = open_log(&log).map_err(cannot)?;
        let program = std::env::current_exe()
            .map_err(|e| format!("cannot tell where this program is: {e}"))?;
        let mut command = Command::new(&program);
        command
            .arg("--background")
            .args(own)
            .stdin(Stdio::null())
            .stderr(out.try_clone().map_err(cannot)?)
            .stdout(out);
        // Out of reach of the Ctrl+C meant for the agent.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
        }
        let child = command
            .spawn()
            .map_err(|e| format!("cannot start {}: {e}", program.display()))?;
        Ok(Background { child, log })
    }

    fn ended(&mut self) -> Result<bool, String> {
        self.child
            .try_wait()
            .map(|status| status.is_some())
            .map_err(|e| format!("cannot tell whether the inspector runs: {e}"))
    }

    fn why_not(&self) -> String {
        let said = fs::read_to_string(&self.log)
            .unwrap_or_else(|e| format!("cannot read {}: {e}", self.log.display()));
        format!("the inspector did not start:\n{}", said.trim_end())
    }
}

/// Lets an inspector in the background live on when the terminal it was started from closes.
#[cfg(unix)]
pub fn outlive_terminal() -> std::io::Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    // Once taken, the signal no longer ends the process, also with nobody waiting for it.
    signal(SignalKind::hangup()).map(drop)
}

/// It has no console of its own to close (`CREATE_NO_WINDOW`).
#[cfg(not(unix))]
pub fn outlive_terminal() -> std::io::Result<()> {
    Ok(())
}

/// The options given for this start that the running inspector doesn't follow: it keeps those it
/// was started with. One it follows by chance is no conflict.
fn conflicts(args: &Args, matches: &ArgMatches, info: &Value) -> Vec<&'static str> {
    let given = |id| matches.value_source(id) == Some(ValueSource::CommandLine);
    let is = |v: &Value, path: &Option<PathBuf>| {
        path.as_deref()
            .and_then(|p| p.canonicalize().ok())
            .is_some_and(|p| v.as_str().is_some_and(|v| shown(v) == data_dir::shown(&p)))
    };
    let proxy = &info["proxy"];
    let mut out = Vec::new();
    let mut check = |option, ok: bool| {
        if !ok {
            out.push(option);
        }
    };
    let otlp = format!("http://{}:{}", reachable(&args.host), args.otlp_port);
    check(
        "--otlp-port",
        !given("otlp_port") || info["otlp_endpoint"] == otlp,
    );
    check(
        "--data-dir",
        !given("data_dir") || is(&info["data_dir"], &args.data_dir),
    );
    check(
        "--raw-bodies-dir",
        !given("raw_bodies_dir") || is(&info["raw_dir"], &args.raw_bodies_dir),
    );
    let model = &info["explain"]["model"];
    check(
        "--explain-model",
        !given("explain_model") || model.is_null() || *model == args.explain_model,
    );
    check("--proxy", !args.proxy || proxy.is_object());
    if args.proxy && proxy.is_object() {
        let at = format!("http://127.0.0.1:{}", args.proxy_port);
        check("--proxy-port", !given("proxy_port") || proxy["url"] == at);
        check(
            "--proxy-no-bodies",
            !args.proxy_no_bodies || proxy["bodies"] == false,
        );
        check(
            "--proxy-upstream",
            args.proxy_upstream.iter().all(|spec| {
                spec.split_once('=')
                    .is_some_and(|(name, url)| upstream_for(proxy, url) == Some(name))
            }),
        );
    }
    out
}

/// A path `/api/info` gives, as a user types it.
fn shown(path: &str) -> String {
    data_dir::shown(Path::new(path))
}

// ---------------- the agent ----------------

/// The agent, with its telemetry sent to the inspector `info` tells of and, with `proxy`, its model
/// calls through that inspector's proxy. The settings are for this process alone, and go before
/// the user's own arguments.
fn agent_command(
    agent: Agent,
    program: &Path,
    info: &Value,
    proxy: bool,
    gateway: Option<&str>,
) -> Result<Command, String> {
    let settings = |of: &str| -> Vec<(String, String)> {
        let all = info[of].as_object().into_iter().flatten();
        all.filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
            .collect()
    };
    let relay = &info["proxy"];
    let relay_url = relay["url"].as_str().unwrap_or_default();
    let mut c = Command::new(program);
    // The key is the inspector's: an agent under watch has no use for it.
    c.env_remove(explain::KEY_VAR);
    match agent {
        Agent::Claude => {
            c.envs(settings("env"));
            // One for logs alone would go before the inspector's address.
            let endpoint = info["otlp_endpoint"].as_str().unwrap_or_default();
            c.env(
                "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
                format!("{endpoint}/v1/logs"),
            );
            if proxy {
                c.env(BASE_URL, claude_base(relay, relay_url, gateway)?);
            }
        }
        Agent::Codex => {
            if proxy {
                c.args(["-c", &format!("openai_base_url=\"{relay_url}/codex\"")]);
            }
            for (k, v) in settings("codex") {
                c.args(["-c", &format!("{k}={v}")]);
            }
        }
    }
    Ok(c)
}

/// Where Claude Code sends its model calls: through the proxy, to Anthropic or the gateway
/// ANTHROPIC_BASE_URL names. Its key is for that gateway, so no other may get it.
fn claude_base(relay: &Value, relay_url: &str, gateway: Option<&str>) -> Result<String, String> {
    let gateway = gateway.map(|g| g.trim_end_matches('/')).unwrap_or_default();
    if gateway.is_empty() {
        return Ok(format!("{relay_url}/anthropic"));
    }
    if gateway.starts_with(&format!("{relay_url}/")) {
        return Ok(gateway.to_string());
    }
    upstream_for(relay, gateway)
        .map(|name| format!("{relay_url}/{name}"))
        .ok_or_else(|| {
            format!(
                "{BASE_URL} is set to {gateway}, which the proxy doesn't know. Name it before the \
                 agent, with --proxy --proxy-upstream NAME={gateway}, and stop an inspector that \
                 already runs"
            )
        })
}

/// The name under which the proxy passes calls to `url`.
fn upstream_for<'a>(relay: &'a Value, url: &str) -> Option<&'a str> {
    let url = url.trim_end_matches('/');
    relay["upstreams"].as_array()?.iter().find_map(|u| {
        let at = u["url"].as_str()?.trim_end_matches('/');
        (at == url).then(|| u["name"].as_str())?
    })
}

/// The program a shell would run for `name`. On Windows that can be a script (`codex.cmd`), which
/// starting a process by its name alone doesn't find.
fn find_program(name: &str, path: Option<&OsStr>) -> Option<PathBuf> {
    let endings: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    std::env::split_paths(path?)
        .flat_map(|dir| endings.iter().map(move |e| dir.join(format!("{name}{e}"))))
        .find(|p| is_program(p))
}

#[cfg(unix)]
fn is_program(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    p.metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_program(p: &Path) -> bool {
    p.is_file()
}

/// This process becomes the agent, so signals, the terminal and the exit code are the agent's own.
#[cfg(unix)]
async fn become_agent(mut command: Command) -> Result<i32, String> {
    use std::os::unix::process::CommandExt;
    let e = command.exec();
    Err(format!(
        "cannot start {}: {e}",
        command.get_program().display()
    ))
}

#[cfg(not(unix))]
async fn become_agent(command: Command) -> Result<i32, String> {
    let program = command.get_program().to_os_string();
    let mut child = tokio::process::Command::from(command)
        .spawn()
        .map_err(|e| format!("cannot start {}: {e}", program.display()))?;
    loop {
        tokio::select! {
            status = child.wait() => {
                return status
                    .map(|s| s.code().unwrap_or(1))
                    .map_err(|e| format!("cannot wait for {}: {e}", program.display()));
            }
            // Ctrl+C is the agent's to handle: it gets it too.
            _ = tokio::signal::ctrl_c() => {}
        }
    }
}

fn open_page(url: &str) {
    let (program, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
        ("open", &[])
    } else if cfg!(windows) {
        ("rundll32", &["url.dll,FileProtocolHandler"])
    } else {
        ("xdg-open", &[])
    };
    let opened = Command::new(program)
        .args(args)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Err(e) = opened {
        eprintln!("Open the page yourself: the browser could not be started ({program}: {e}).");
    }
}

// ---------------- stop ----------------

async fn stop(args: &Args) -> Result<i32, String> {
    let http = client()?;
    let url = page_url(args);
    let info = match ask(&http, &url).await {
        Found::Inspector(info) => info,
        Found::Nothing => return Err(format!("no inspector runs at {url}")),
        Found::Silent => {
            return Err(format!(
                "the program at {url} doesn't answer. Try again soon"
            ));
        }
        Found::Other => return Err(format!("the program at {url} is not an inspector")),
    };
    match http.post(format!("{url}/api/stop")).send().await {
        Ok(r) if r.status().is_success() => {}
        Ok(r) if r.status() == reqwest::StatusCode::NOT_FOUND => {
            return Err(format!(
                "the inspector at {url} is an earlier version, which can't be stopped from here. \
                 Press Ctrl+C in the terminal it runs in"
            ));
        }
        Ok(r) => {
            return Err(format!(
                "the inspector at {url} refused to stop: {}",
                r.status()
            ));
        }
        // It can be gone before its answer is.
        Err(e) if !e.is_connect() => {}
        Err(e) => return Err(format!("cannot reach the inspector at {url}: {e}")),
    }
    let begun = Instant::now();
    // It leaves the page's port last, with everything written.
    while !matches!(ask(&http, &url).await, Found::Nothing) {
        if begun.elapsed() > STOPPING {
            return Err(format!("the inspector at {url} still runs"));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    eprintln!(
        "Stopped the inspector. Your sessions are in {}.",
        info["data_dir"].as_str().unwrap_or("its data folder")
    );
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;
    use clap::Parser;
    use serde_json::json;

    fn args(extra: &[&str]) -> Args {
        Args::parse_from(std::iter::once("x").chain(extra.iter().copied()))
    }

    /// Seen on Windows only: a log opened to append could not be emptied, so nothing started.
    #[test]
    fn each_start_empties_the_log_and_both_outputs_add_to_it() {
        use std::io::Write;
        let dir = TempDir::new();
        let log = dir.path().join(LOG);
        for start in ["first", "second"] {
            let mut out = open_log(&log).unwrap();
            let mut err = out.try_clone().unwrap();
            writeln!(out, "{start}").unwrap();
            writeln!(err, "warning").unwrap();
            writeln!(out, "end").unwrap();
            let said = fs::read_to_string(&log).unwrap();
            assert_eq!(said, format!("{start}\nwarning\nend\n"));
        }
        assert!(open_log(dir.path()).is_err());
    }

    #[test]
    fn the_page_is_asked_for_where_this_computer_reaches_it() {
        for (host, url) in [
            ("127.0.0.1", "http://127.0.0.1:7070"),
            ("0.0.0.0", "http://127.0.0.1:7070"),
            ("[::]", "http://[::1]:7070"),
            ("192.168.1.5", "http://192.168.1.5:7070"),
        ] {
            assert_eq!(page_url(&args(&["--host", host])), url);
        }
    }

    #[test]
    fn the_command_that_stops_it_names_the_same_inspector() {
        assert_eq!(stop_command(&args(&[])), "coding-agent-inspector stop");
        assert_eq!(
            stop_command(&args(&["--host", "0.0.0.0", "--ui-port", "9", "claude"])),
            "coding-agent-inspector --host 0.0.0.0 --ui-port 9 stop"
        );
    }

    #[test]
    fn everything_after_the_agents_name_is_the_agents() {
        for words in [
            &["claude", "--help"][..],
            &["codex", "--proxy", "--", "stop"],
            &["claude", "--", "-p"],
        ] {
            let a = args(&[&["--proxy"][..], words].concat());
            let Some(Cmd::Agent(got)) = &a.command else {
                panic!("{words:?} is no agent: {a:?}");
            };
            assert_eq!(got, words);
            assert!(a.proxy && !a.no_open);
        }
        assert!(matches!(args(&["stop"]).command, Some(Cmd::Stop)));
        assert!(args(&[]).command.is_none());
    }

    #[test]
    fn a_program_is_the_first_on_the_path_that_can_run() {
        let dir = TempDir::new();
        let name = if cfg!(windows) {
            "claude.cmd"
        } else {
            "claude"
        };
        let at = |d: &str| dir.path().join(d);
        for d in ["folder/claude", "plain", "first", "second"] {
            fs::create_dir_all(at(d)).unwrap();
        }
        for d in ["plain", "first", "second"] {
            fs::write(at(d).join(name), "").unwrap();
        }
        #[cfg(unix)]
        for d in ["first", "second"] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(at(d).join(name), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = |dirs: &[&str]| std::env::join_paths(dirs.iter().map(|d| at(d))).unwrap();
        let all = if cfg!(windows) {
            path(&["none", "folder", "first", "second"])
        } else {
            path(&["none", "folder", "plain", "first", "second"])
        };
        assert_eq!(
            find_program("claude", Some(&all)),
            Some(at("first").join(name))
        );
        assert_eq!(find_program("codex", Some(&all)), None);
        assert_eq!(find_program("claude", None), None);
    }

    /// The inspector tells the agent's settings, so one on other ports or in another folder gives
    /// its own.
    #[test]
    fn the_agents_settings_are_the_running_inspectors() {
        let info = json!({
            "otlp_endpoint": "http://127.0.0.1:9",
            "env": {"OTEL_LOG_RAW_API_BODIES": "file:/bodies"},
            "codex": {"otel.exporter": "{x}"},
        });
        let c = agent_command(Agent::Claude, Path::new("claude"), &info, false, None).unwrap();
        let env: Vec<_> = c
            .get_envs()
            .map(|(k, v)| (k.to_str().unwrap(), v.map(|v| v.to_str().unwrap())))
            .collect();
        assert_eq!(
            env,
            [
                ("INSPECTOR_ANTHROPIC_API_KEY", None),
                (
                    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
                    Some("http://127.0.0.1:9/v1/logs")
                ),
                ("OTEL_LOG_RAW_API_BODIES", Some("file:/bodies")),
            ]
        );
        let c = agent_command(Agent::Codex, Path::new("codex"), &info, false, None).unwrap();
        assert_eq!(
            c.get_args().collect::<Vec<_>>(),
            ["-c", "otel.exporter={x}"]
        );
    }
}
