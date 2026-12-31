mod launch;
#[cfg(test)]
mod test_util;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        ConnectInfo, DefaultBodyLimit, Path as AxPath, Query, State, WebSocketUpgrade, ws::Message,
        ws::WebSocket,
    },
    http::{HeaderMap, StatusCode, header},
    middleware,
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use clap::{CommandFactory, FromArgMatches, Parser};
use coding_agent_inspector::bodies::{
    BodyErr, Dirs, confine, full_payload, incoming_candidate, load_body, read_body_file,
    stored_candidate,
};
use coding_agent_inspector::model::Event;
use coding_agent_inspector::proxy::record::Recorder;
use coding_agent_inspector::proxy::relay::{self, Relay, Upstreams};
use coding_agent_inspector::store::Store;
use coding_agent_inspector::web::{self, check_host};
use coding_agent_inspector::{
    action, codex, data_dir, digest, explain, model, otlp, provenance, proxy,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;

const INDEX_HTML: &str = include_str!("../assets/index.html");
/// The largest OTLP request body accepted, both as sent and once decompressed, so a small
/// compressed body cannot expand without bound in memory.
const MAX_BODY: usize = 512 * 1024 * 1024;
const GRAPH_JS: &str = include_str!("../assets/graph.js");
const CODEX_JS: &str = include_str!("../assets/codex.js");
const FLOW_JS: &str = include_str!("../assets/flow.js");
const PROXY_JS: &str = include_str!("../assets/proxy.js");

const AGENTS_HELP: &str = "\
Run an agent and watch it:
  coding-agent-inspector [OPTIONS] claude [CLAUDE'S ARGUMENTS]
  coding-agent-inspector [OPTIONS] codex [CODEX'S ARGUMENTS]

This starts the inspector in the background unless one runs, opens its page and runs the agent.
With --proxy, the agent's model calls go through the proxy. Without a command, the inspector runs
in this terminal until Ctrl+C.";

#[derive(Parser, Debug)]
#[command(version, about, disable_help_subcommand = true, after_help = AGENTS_HELP)]
struct Args {
    /// Address to bind both servers to.
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    /// Port of the web UI.
    #[arg(long, default_value_t = 7070)]
    ui_port: u16,
    /// Port of the OTLP/HTTP receiver (point Claude Code's OTEL_EXPORTER_OTLP_ENDPOINT, or
    /// Codex's otel.exporter, here).
    #[arg(long, default_value_t = 4318)]
    otlp_port: u16,
    /// Folder where received events are stored (and loaded from on start). Default:
    /// .coding-agent-inspector in your home folder. Without this and --raw-bodies-dir, sessions
    /// that earlier versions left in a local data folder are moved there.
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Folder Claude Code writes raw API bodies to (OTEL_LOG_RAW_API_BODIES=file:<dir>).
    /// Body files are only ever read from inside it. Default: <data-dir>/raw-bodies.
    #[arg(long)]
    raw_bodies_dir: Option<PathBuf>,
    /// Extra Host name the servers accept (`name` or `name:port`; repeatable), e.g. when binding
    /// to a LAN address. 127.0.0.1, localhost and [::1] are always accepted.
    #[arg(long = "allow-host")]
    allow_host: Vec<String>,
    /// Model that explains terminal commands in the flow view. The feature is on only when the
    /// INSPECTOR_ANTHROPIC_API_KEY environment variable holds an Anthropic API key.
    #[arg(long, env = "INSPECTOR_EXPLAIN_MODEL", default_value = explain::DEFAULT_MODEL)]
    explain_model: String,
    /// Reads stored events (bodies inline) from standard input, writes the provenance of their
    /// tool calls to standard output, and exits. Used by scripts/export-session.mjs.
    #[arg(long, hide = true)]
    provenance_stdin: bool,
    /// Reads stored events the proxy recorded (bodies inline) from standard input, writes the
    /// bodies in the inspector's format to standard output, and exits. Used by
    /// scripts/export-session.mjs.
    #[arg(long, hide = true)]
    convert_stdin: bool,
    /// Also run a local proxy that records the model calls sent through it (see docs/proxy.md).
    /// Only agents whose base URL names it use it.
    #[arg(long)]
    proxy: bool,
    /// Port of the proxy. It listens on 127.0.0.1 only, whatever --host says.
    #[arg(long, default_value_t = 4320)]
    proxy_port: u16,
    /// Another provider the proxy may pass calls to, as name=url (repeatable), e.g.
    /// openrouter=https://openrouter.ai/api. A built-in name (anthropic, openai, chatgpt) gets
    /// this address instead of its own.
    #[arg(long = "proxy-upstream", value_name = "NAME=URL")]
    proxy_upstream: Vec<String>,
    /// Keep no request or response bodies, nor text from them: only models, sizes, tokens and
    /// timing.
    #[arg(long)]
    proxy_no_bodies: bool,
    /// With claude or codex: don't open the page in the browser.
    #[arg(long)]
    no_open: bool,
    /// Run as the inspector that `claude` or `codex` starts in the background.
    #[arg(long, hide = true)]
    background: bool,
    #[command(subcommand)]
    command: Option<launch::Cmd>,
}

struct AppState {
    store: Arc<Store>,
    /// Where bodies are read from: those Claude Code wrote, and those the proxy did.
    dirs: Dirs,
    data_dir: PathBuf,
    otlp_endpoint: String,
    /// Origins allowed to open the websocket (the UI's own addresses).
    ui_origins: HashSet<String>,
    /// Sessions of Codex agent-to-agent messages (see codex.rs).
    messages: codex::Messages,
    /// Explains terminal commands (see explain.rs); None without an API key.
    explainer: Option<Arc<explain::Explainer>>,
    /// The contexts of tool calls already read for /api/provenance (see provenance.rs).
    provenance: provenance::Cache,
    /// Each session's bodies asked about by /api/provenance, kept and added to.
    prov_bodies: ProvBodies,
    /// The proxy, when it runs.
    proxy: Option<ProxyState>,
    /// What to change after sessions were moved at this start (see `moved_notice`).
    notice: Option<String>,
    /// Asks the inspector to stop, as Ctrl+C does.
    stop: tokio::sync::Notify,
}

struct ProxyState {
    url: String,
    upstreams: Upstreams,
    bodies: bool,
    recorder: Arc<Recorder>,
}

impl ProxyState {
    fn info(&self) -> Value {
        let h = self
            .recorder
            .health
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        json!({
            "url": self.url,
            "upstreams": self.upstreams.list().map(|(n, u)| json!({"name": n, "url": u})).collect::<Vec<_>>(),
            "bodies": self.bodies,
            "calls": h.calls,
            "unsaved": h.unsaved,
            "last_error": h.last_error,
        })
    }
}

type St = State<Arc<AppState>>;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let matches = Args::command().get_matches();
    let args = Args::from_arg_matches(&matches).unwrap_or_else(|e| e.exit());
    if let Some(cmd) = &args.command {
        std::process::exit(launch::main(&args, &matches, cmd).await);
    }
    if args.background {
        launch::outlive_terminal()?;
    }
    if args.provenance_stdin {
        let mut input = String::new();
        std::io::stdin().read_to_string(&mut input)?;
        println!("{}", provenance::run_stdin(&input)?);
        return Ok(());
    }
    if args.convert_stdin {
        let mut input = String::new();
        std::io::stdin().read_to_string(&mut input)?;
        println!("{}", proxy::convert_stdin(&input)?);
        return Ok(());
    }
    let upstreams = Upstreams::new(&args.proxy_upstream, args.proxy_port)?;
    let explainer = explain::Explainer::new(
        std::env::var(explain::KEY_VAR).ok(),
        &args.explain_model,
        std::env::var(explain::BASE_URL_VAR).ok(),
    )?
    .map(Arc::new);

    // Before the data folder is touched: an inspector that already runs keeps its ports, so this
    // one stops here and moves nothing from under it.
    let ui_addr: SocketAddr = format!("{}:{}", args.host, args.ui_port).parse()?;
    let otlp_addr: SocketAddr = format!("{}:{}", args.host, args.otlp_port).parse()?;
    let ui_listener = listen(ui_addr, "--ui-port").await?;
    let otlp_listener = listen(otlp_addr, "--otlp-port").await?;
    // Never on another address, whatever --host says: it passes on whatever key it is sent.
    let relay_listener = if args.proxy {
        Some(listen(([127, 0, 0, 1], args.proxy_port).into(), "--proxy-port").await?)
    } else {
        None
    };

    let data_dir = args
        .data_dir
        .clone()
        .map_or_else(data_dir::default_dir, Ok)?;
    std::fs::create_dir_all(&data_dir)
        .map_err(|e| format!("cannot create the data folder {}: {e}", data_dir.display()))?;
    let data_dir = data_dir.canonicalize()?;
    let moved_from = if args.data_dir.is_none() && args.raw_bodies_dir.is_none() {
        move_local_data(&data_dir)
    } else {
        Vec::new()
    };
    let raw_dir = args
        .raw_bodies_dir
        .clone()
        .unwrap_or_else(|| data_dir.join("raw-bodies"));
    std::fs::create_dir_all(&raw_dir)?;
    // Canonical, so containment checks compare real paths.
    let raw_dir = raw_dir.canonicalize()?;
    if args.background {
        // Every path is whole by now. It must not keep the project it was started in busy.
        std::env::set_current_dir(&data_dir)?;
    }
    let notice = (!moved_from.is_empty()).then(|| moved_notice(&moved_from, &data_dir, &raw_dir));
    let store = Store::open(data_dir.join("events"))?;
    let dirs = Dirs::new(raw_dir.clone(), &data_dir);
    let proxy = if args.proxy {
        let bodies = !args.proxy_no_bodies;
        Some(ProxyState {
            url: format!("http://127.0.0.1:{}", args.proxy_port),
            upstreams: upstreams.clone(),
            bodies,
            recorder: Recorder::start(store.clone(), bodies.then(|| dirs.proxy.clone()))?,
        })
    } else {
        None
    };

    let otlp_endpoint = format!("http://{}:{}", reachable(&args.host), args.otlp_port);
    let ui_hosts = Arc::new(allowed_hosts(&args, args.ui_port));
    let otlp_hosts = Arc::new(allowed_hosts(&args, args.otlp_port));
    let ui_origins = ui_hosts.iter().map(|h| format!("http://{h}")).collect();
    let state = Arc::new(AppState {
        store: store.clone(),
        dirs,
        data_dir: data_dir.clone(),
        otlp_endpoint: otlp_endpoint.clone(),
        ui_origins,
        messages: store.with_events(|evs| codex::Messages::new(evs.iter().map(|e| &**e))),
        explainer: explainer.clone(),
        provenance: provenance::Cache::default(),
        prov_bodies: ProvBodies::default(),
        proxy,
        notice,
        stop: tokio::sync::Notify::new(),
    });

    let ui = Router::new()
        .route("/", get(|| async { Html(INDEX_HTML) }))
        .route(
            "/graph.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    GRAPH_JS,
                )
            }),
        )
        .route(
            "/flow.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    FLOW_JS,
                )
            }),
        )
        .route(
            "/codex.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    CODEX_JS,
                )
            }),
        )
        .route(
            "/proxy.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    PROXY_JS,
                )
            }),
        )
        .route("/ws", get(ws_handler))
        .route("/api/events/{id}", get(get_event))
        .route("/api/digest/{id}", get(digest_handler))
        .route("/api/action", get(action_handler))
        .route("/api/info", get(info))
        .route("/api/provenance", get(provenance_handler))
        .route("/api/explain", post(explain_handler))
        .route("/api/stop", post(stop_handler))
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(ui_hosts, check_host));

    let otlp = Router::new()
        .route("/v1/logs", post(otlp_logs))
        .route("/v1/traces", post(otlp_traces))
        .route("/v1/metrics", post(otlp_metrics))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(otlp_hosts, check_host));

    let relay = match (&state.proxy, relay_listener) {
        (Some(p), Some(l)) => {
            let hosts = Arc::new(web::allowed_hosts("127.0.0.1", &[], args.proxy_port));
            let app = Router::new()
                .fallback(relay::handle)
                .with_state(Relay::new(upstreams, p.recorder.clone())?)
                .layer(middleware::from_fn_with_state(hosts, check_host));
            Some((l, app))
        }
        _ => None,
    };

    println!(
        "Coding Agent Inspector {} by Ion Ionascu",
        env!("CARGO_PKG_VERSION")
    );
    println!(
        "  data dir : {} ({} events, {} sessions loaded)",
        data_dir::shown(&data_dir),
        store.len(),
        store.session_count()
    );
    println!("  web UI   : http://{ui_addr}");
    println!("  OTLP     : {otlp_endpoint}  (http/protobuf or http/json)");
    match &explainer {
        Some(x) => println!("  explain  : on, with {} (flow view)", x.model),
        None => println!(
            "  explain  : off (set {} to explain terminal commands)",
            explain::KEY_VAR
        ),
    }
    match &state.proxy {
        Some(p) => println!(
            "  proxy    : {}/<upstream>  ({}{})",
            p.url,
            p.upstreams
                .list()
                .map(|(n, _)| n)
                .collect::<Vec<_>>()
                .join(", "),
            if p.bodies { "" } else { "; no bodies kept" }
        ),
        None => println!("  proxy    : off (start with --proxy to record model calls themselves)"),
    }
    println!();
    println!(
        "Run Claude Code with these environment variables (e.g. in your shell or ~/.claude/settings.json \"env\"):"
    );
    println!();
    for (k, v) in env_vars(&otlp_endpoint, &raw_dir) {
        println!("  export {k}={v}");
    }
    println!();
    println!(
        "Run Codex with this Bash command (or set these keys without the otel. prefix under [otel] in ~/.codex/config.toml):"
    );
    println!();
    print!("  codex");
    for (k, v) in codex_settings(&otlp_endpoint) {
        print!(" \\\n    -c '{k}={v}'");
    }
    println!("\n");
    if let Some(p) = &state.proxy {
        println!("To record their model calls through the proxy too, add:");
        println!();
        println!("  export ANTHROPIC_BASE_URL={}/anthropic", p.url);
        println!("  -c 'openai_base_url=\"{}/codex\"'", p.url);
        println!();
    }
    // Last, where it is seen.
    if let Some(notice) = &state.notice {
        println!("{notice}");
    }

    // The OTLP server shuts down gracefully so in-flight requests (which wait for their disk
    // write) can finish. The UI server is just stopped: open websockets would keep it alive.
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let mut relay_stop = stop_rx.clone();
    let mut otlp_task = tokio::spawn(
        axum::serve(otlp_listener, otlp)
            .with_graceful_shutdown(async move {
                let _ = stop_rx.wait_for(|stop| *stop).await;
            })
            .into_future(),
    );
    // Calls that still run when the inspector stops get the same time to end.
    let mut relay_task = tokio::spawn(async move {
        let Some((listener, app)) = relay else {
            return std::future::pending().await;
        };
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = relay_stop.wait_for(|stop| *stop).await;
            })
            .await
    });
    let mut ui_task = tokio::spawn(
        axum::serve(
            ui_listener,
            ui.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .into_future(),
    );

    let outcome: Result<(), Box<dyn std::error::Error>> = tokio::select! {
        r = &mut ui_task => Err(format!("web UI server stopped: {r:?}").into()),
        r = &mut otlp_task => Err(format!("OTLP server stopped: {r:?}").into()),
        r = &mut relay_task => Err(format!("proxy stopped: {r:?}").into()),
        _ = tokio::signal::ctrl_c() => Ok(()),
        () = state.stop.notified() => Ok(()),
    };

    println!("shutting down: finishing in-flight OTLP requests and pending writes…");
    let _ = stop_tx.send(true);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    if let Some(p) = &state.proxy {
        if !relay_task.is_finished()
            && tokio::time::timeout_at(deadline, &mut relay_task)
                .await
                .is_err()
        {
            eprintln!(
                "warning: model calls still running through the proxy after 10s; stopping anyway"
            );
        }
        // What was relayed is saved while the store still takes it.
        let recorder = p.recorder.clone();
        tokio::task::spawn_blocking(move || recorder.shutdown()).await?;
    }
    relay_task.abort();
    if !otlp_task.is_finished()
        && tokio::time::timeout_at(deadline, &mut otlp_task)
            .await
            .is_err()
    {
        eprintln!("warning: OTLP requests still running after 10s; stopping anyway");
        otlp_task.abort();
    }
    // Finishes every queued write; nothing new can be queued after this.
    tokio::task::spawn_blocking(move || store.shutdown()).await?;
    // Last: `coding-agent-inspector stop` takes the free port as the sign that all is written.
    ui_task.abort();
    println!(
        "all events written to {}",
        data_dir.join("events").display()
    );
    outcome
}

/// The host a program on this computer reaches a server bound to `host` at: "every address" is not
/// one to ask for, and `web::allowed_hosts` refuses it.
fn reachable(host: &str) -> &str {
    match host {
        "0.0.0.0" => "127.0.0.1",
        "[::]" => "[::1]",
        host => host,
    }
}

async fn listen(addr: SocketAddr, option: &str) -> Result<tokio::net::TcpListener, String> {
    tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("cannot listen on {addr} (change it with {option}): {e}"))
}

/// Moves the sessions earlier versions left in a local data folder into `into`, and says so.
/// Returns the folders they came from, without one that nothing could be moved from.
fn move_local_data(into: &Path) -> Vec<PathBuf> {
    let mut from = Vec::new();
    for local in data_dir::find_local(&data_dir::local_places(), into) {
        match local {
            data_dir::Local::Link(link) => {
                let link = data_dir::shown(&link);
                eprintln!(
                    "warning: {link} is a link to a data folder, so its sessions were left there. \
                     To use them, start with --data-dir and that path."
                );
            }
            data_dir::Local::Folder(dir) => {
                println!(
                    "moving the sessions in {} to {} …",
                    data_dir::shown(&dir),
                    data_dir::shown(into)
                );
                let moved = data_dir::move_into(&dir, into);
                println!("moved {} files", moved.files);
                for problem in moved.problems {
                    eprintln!("warning: {problem}");
                }
                if moved.files > 0 || !dir.exists() {
                    from.push(dir);
                }
            }
        }
    }
    from
}

/// What to change after a move. Claude Code writes raw bodies to the folder its settings name, and
/// makes it again when it is gone (seen in 2.1.358), so a setting left as it was brings the old
/// folder back, and this notice with it at the next start.
fn moved_notice(from: &[PathBuf], data_dir: &Path, raw_dir: &Path) -> String {
    let rule = "=".repeat(80);
    let list = |of: fn(&Path) -> PathBuf| {
        from.iter()
            .map(|d| format!("    {}\n", data_dir::shown(&of(d))))
            .collect::<String>()
    };
    let value = json!(raw_bodies_var(raw_dir));
    format!(
        "{rule}\n\
         ACTION NEEDED: YOUR DATA FOLDER HAS MOVED\n\n\
         Sessions are kept in your home folder from this version on, in\n    {}\n\
         and were moved there from\n{}\n\
         If you set up Claude Code yourself, in ~/.claude/settings.json or your shell, look for\n\
         {RAW_BODIES_VAR}. If it names\n{}\
         replace it with this line (settings.json; for a shell, see the export line above):\n\n    \
         \"{RAW_BODIES_VAR}\": {value}\n\n\
         Then restart Claude Code. Until you do, its requests show here without their content.\n\
         There is nothing to change if you only run \"coding-agent-inspector claude\", or this version's\n\
         claude-with-inspector launcher.\n\
         {rule}",
        data_dir::shown(data_dir),
        list(Path::to_path_buf),
        list(|d| d.join("raw-bodies")),
    )
}

/// The Host names each server accepts (see `web::allowed_hosts`).
fn allowed_hosts(args: &Args, port: u16) -> HashSet<String> {
    web::allowed_hosts(&args.host, &args.allow_host, port)
}

const RAW_BODIES_VAR: &str = "OTEL_LOG_RAW_API_BODIES";

fn raw_bodies_var(raw_dir: &Path) -> String {
    format!("file:{}", data_dir::shown(raw_dir))
}

fn env_vars(endpoint: &str, raw_dir: &Path) -> Vec<(&'static str, String)> {
    vec![
        ("CLAUDE_CODE_ENABLE_TELEMETRY", "1".into()),
        ("OTEL_LOGS_EXPORTER", "otlp".into()),
        ("OTEL_METRICS_EXPORTER", "none".into()),
        ("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf".into()),
        ("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint.into()),
        ("OTEL_LOGS_EXPORT_INTERVAL", "1000".into()),
        ("OTEL_LOG_USER_PROMPTS", "1".into()),
        ("OTEL_LOG_ASSISTANT_RESPONSES", "1".into()),
        ("OTEL_LOG_TOOL_DETAILS", "1".into()),
        (RAW_BODIES_VAR, raw_bodies_var(raw_dir)),
    ]
}

/// Codex settings that send its logs here, as `otel.<key>` and a TOML value: `-c key=value` on
/// the command line, or the same keys in the `[otel]` table of ~/.codex/config.toml. Codex's
/// OTLP/HTTP exporter posts to the endpoint as given, so it names the logs path. Codex has no
/// raw API bodies to log. Tool results are cut at `max_bytes` (2 KiB by default), and SSE
/// deltas are not needed. Traces stay off: Codex's spans trace its internals, mostly without a
/// conversation id (see the README).
fn codex_settings(endpoint: &str) -> Vec<(&'static str, String)> {
    vec![
        (
            "otel.exporter",
            format!(
                "{{otlp-http={{endpoint=\"{}/v1/logs\",protocol=\"binary\"}}}}",
                endpoint.trim_end_matches('/')
            ),
        ),
        ("otel.log_user_prompt", "true".into()),
        ("otel.log_agent_responses", "true".into()),
        ("otel.log_sse_deltas", "false".into()),
        ("otel.tool_result.max_bytes", "65536".into()),
    ]
}

/// The same settings as a `[otel]` table for ~/.codex/config.toml.
fn codex_toml(endpoint: &str) -> String {
    let mut out = String::from("[otel]\n");
    let mut tool = Vec::new();
    for (k, v) in codex_settings(endpoint) {
        let k = k.trim_start_matches("otel.");
        if let Some(sub) = k.strip_prefix("tool_result.") {
            tool.push(format!("{sub} = {v}"));
        } else if k == "exporter" {
            // An inline table, written with spaces as the Codex docs do.
            out += &format!(
                "exporter = {{ otlp-http = {{ endpoint = \"{}/v1/logs\", protocol = \"binary\" }} }}\n",
                endpoint.trim_end_matches('/')
            );
        } else {
            out += &format!("{k} = {v}\n");
        }
    }
    if !tool.is_empty() {
        out += &format!("\n[otel.tool_result]\n{}\n", tool.join("\n"));
    }
    out
}

// ---------------- UI server ----------------

async fn info(State(st): St) -> Json<Value> {
    let env: serde_json::Map<String, Value> = env_vars(&st.otlp_endpoint, &st.dirs.raw)
        .into_iter()
        .map(|(k, v)| (k.to_string(), Value::String(v)))
        .collect();
    let codex: serde_json::Map<String, Value> = codex_settings(&st.otlp_endpoint)
        .into_iter()
        .map(|(k, v)| (k.to_string(), Value::String(v)))
        .collect();
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        // How many pages show it, so `coding-agent-inspector claude` opens no second one.
        "pages": st.store.tx.receiver_count(),
        "notice": st.notice,
        "otlp_endpoint": st.otlp_endpoint,
        "data_dir": data_dir::shown(&st.data_dir),
        "raw_dir": st.dirs.raw,
        "proxy": st.proxy.as_ref().map(ProxyState::info),
        "env": env,
        "codex": codex,
        "codex_toml": codex_toml(&st.otlp_endpoint),
        "explain": st.explainer.as_ref().map(|x| json!({"model": x.model})),
        // The tools whose calls provenance checks (see provenance.rs).
        "provenance": {
            "sinks": provenance::RULES.sink_names(),
        },
    }))
}

/// Stops the inspector as Ctrl+C does, for `coding-agent-inspector stop`.
async fn stop_handler(
    State(st): St,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !may_stop(peer, &headers) {
        eprintln!("refused to stop for {peer}");
        return (StatusCode::FORBIDDEN, "only a program on this computer may").into_response();
    }
    st.stop.notify_one();
    "stopping".into_response()
}

/// Only a program on this computer may stop the inspector: no web page, which a browser marks, and
/// nobody else on a network that --host opened it to.
fn may_stop(peer: SocketAddr, headers: &HeaderMap) -> bool {
    peer.ip().to_canonical().is_loopback()
        && !headers.contains_key(header::ORIGIN)
        && !headers.contains_key("sec-fetch-site")
}

/// What a stored request body adds to its conversation, or what a response body says, for the flow's
/// note of its call (see digest.rs): `{"error": …}`, a reason's code, when it can't be read.
async fn digest_handler(State(st): St, AxPath(id): AxPath<u64>) -> Response {
    let Some(e) = st.store.get(id).filter(|e| e.is_body_event()) else {
        return (StatusCode::NOT_FOUND, "no such body").into_response();
    };
    let v = tokio::task::spawn_blocking(move || {
        let max = provenance::Limits::default().body_bytes;
        let body = load_body(&e, st.dirs.of(&e), max)?;
        digest::for_page(e.name == "api_request_body", &body).ok_or(provenance::Reason::Unparsed)
    })
    .await;
    // Reading that panicked read nothing.
    let v = v.unwrap_or(Err(provenance::Reason::Unparsed));
    Json(v.unwrap_or_else(|why| json!({"error": why.code()}))).into_response()
}

#[derive(serde::Deserialize)]
struct ActionQuery {
    session: String,
    call: String,
    whole: Option<action::Part>,
}

/// What a tool call was asked to do and what came back, for the flow's note of its action (see
/// action.rs): the start of each text, or one of them `whole`.
async fn action_handler(State(st): St, Query(q): Query<ActionQuery>) -> Response {
    // All of it on a blocking thread: going through a long session and reading bodies both take time.
    let shown = tokio::task::spawn_blocking(move || {
        let load = |e: Arc<Event>| -> futures_util::future::BoxFuture<
            'static,
            Result<Value, provenance::Reason>,
        > {
            let max = provenance::Limits::default().body_bytes;
            Box::pin(std::future::ready(load_body(&e, st.dirs.of(&e), max)))
        };
        let read = action::Action::read(&st.store, &load, &q.session, &q.call);
        let a = tokio::runtime::Handle::current().block_on(read)?;
        match q.whole {
            Some(part) => a.whole(part),
            None => Some(a.preview()),
        }
    })
    .await;
    match shown {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, "no such action").into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "reading it failed").into_response(),
    }
}

/// Most response bodies one /api/provenance request asks about.
const MAX_PROVENANCE_IDS: usize = 500;

#[derive(serde::Deserialize)]
struct ProvenanceQuery {
    ids: String,
}

/// The provenance of the tool calls of the response bodies `ids` (event ids, comma-separated):
/// `{id: {"tools": {tool_use_id: …}}}` (see provenance.rs). Read from the bodies with the current
/// rules, never stored. An id that is no response body gets `{"error": …}`.
async fn provenance_handler(State(st): St, Query(q): Query<ProvenanceQuery>) -> Response {
    let ids: Vec<u64> = q
        .ids
        .split(',')
        .filter_map(|s| s.trim().parse().ok())
        .take(MAX_PROVENANCE_IDS)
        .collect();
    // A check that panicked answers nothing: the page shows its calls as not checked.
    let v = tokio::task::spawn_blocking(move || provenance_of(&st, &ids)).await;
    Json(v.unwrap_or_default()).into_response()
}

fn provenance_of(st: &AppState, ids: &[u64]) -> Value {
    // The response bodies asked about and their sessions' bodies, taken while the store is
    // locked; the files are read after, so ingestion never waits for them. A session's bodies
    // are kept from one question to the next, and only the events stored since are read (see
    // `ProvBodies`): asking about a long session a batch at a time reads each event once.
    let mut asked: Vec<(u64, Option<Arc<Event>>)> = vec![];
    let mut bodies: HashMap<String, Arc<provenance::Bodies>> = HashMap::new();
    st.store.with_view(|evs| {
        for id in ids {
            let e = evs
                .get(*id)
                .filter(|e| e.kind == "log" && e.name == "api_response_body")
                .cloned();
            if let Some(e) = &e
                && !bodies.contains_key(&e.session_id)
            {
                let sid = e.session_id.clone();
                let b = st
                    .prov_bodies
                    .get(&sid, |from| evs.session_since(&sid, from));
                bodies.insert(sid, b);
            }
            asked.push((*id, e));
        }
    });
    let limits = provenance::Limits::default();
    let load = BodyFiles {
        dirs: &st.dirs,
        max: limits.body_bytes,
    };
    // Each session's responses are checked together, so the links they share are read once.
    let mut out = serde_json::Map::new();
    let mut by_session: HashMap<&str, Vec<(u64, &Event)>> = HashMap::new();
    for (id, e) in &asked {
        match e {
            Some(e) => by_session
                .entry(e.session_id.as_str())
                .or_default()
                .push((*id, e)),
            None => {
                out.insert(id.to_string(), json!({"error": "not a response body"}));
            }
        }
    }
    for (sid, list) in by_session {
        let resps: Vec<&Event> = list.iter().map(|(_, e)| *e).collect();
        let answers = provenance::check_all(
            &provenance::RULES,
            &resps,
            &bodies[sid],
            &load,
            &st.provenance,
            &limits,
        );
        for ((id, _), v) in list.into_iter().zip(answers) {
            out.insert(id.to_string(), v);
        }
    }
    Value::Object(out)
}

/// Each session's bodies for provenance (`provenance::Bodies`), with how many of its stored
/// events they were read from. A session's events are only ever added to, in order, so a question
/// reads only those stored since the last one about it.
#[derive(Default)]
struct ProvBodies(std::sync::Mutex<HashMap<String, (usize, Arc<provenance::Bodies>)>>);

impl ProvBodies {
    /// The bodies of session `sid`: `since(n)` gives how many events it has stored and those
    /// past its first `n`.
    fn get<'e, I: Iterator<Item = &'e Arc<Event>>>(
        &self,
        sid: &str,
        since: impl FnOnce(usize) -> (usize, I),
    ) -> Arc<provenance::Bodies> {
        let mut g = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (seen, b) = g.entry(sid.to_string()).or_default();
        let (len, new) = since(*seen);
        if len > *seen {
            // Copied only when a question still being answered holds the bodies as they were.
            let m = Arc::make_mut(b);
            for e in new {
                m.add(e);
            }
            *seen = len;
        }
        b.clone()
    }
}

/// Body files read for provenance (`load_body`), each stamped by what identifies it on disk, so
/// a link read from a file replaced or removed since is read again (see provenance.rs, `Stamp`).
struct BodyFiles<'a> {
    dirs: &'a Dirs,
    max: u64,
}

impl provenance::Loader for BodyFiles<'_> {
    fn load(&self, e: &Event) -> Result<Value, provenance::Reason> {
        load_body(e, self.dirs.of(e), self.max)
    }
    fn stamp(&self, e: &Event) -> provenance::Stamp {
        body_stamp(e, self.dirs.of(e))
    }
}

/// What identifies a body event's body as it is now: an inline one never changes; a file, by its
/// size and modification time and, on Unix, its inode and change time (a file replaced by one of
/// the same size within the same instant is another inode).
fn body_stamp(e: &Event, raw_dir: &Path) -> provenance::Stamp {
    use provenance::Stamp;
    if e.payload.is_some() {
        return Stamp::Fixed;
    }
    let Some(r) = e.payload_ref.as_deref() else {
        return Stamp::Gone;
    };
    let Some(real) = stored_candidate(r, raw_dir)
        .ok()
        .and_then(|c| confine(raw_dir, &c).ok())
    else {
        return Stamp::Gone;
    };
    file_stamp(&real).map_or(Stamp::Gone, Stamp::File)
}

/// A file's size, modification time and identity (inode and change time).
#[cfg(not(windows))]
fn file_stamp(path: &Path) -> Option<[u64; 4]> {
    let m = std::fs::metadata(path).ok()?;
    let mtime = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as u64);
    #[cfg(unix)]
    let (ino, ctime) = {
        use std::os::unix::fs::MetadataExt;
        (
            m.ino(),
            (m.ctime() as u64)
                .wrapping_mul(1_000_000_000)
                .wrapping_add(m.ctime_nsec() as u64),
        )
    };
    #[cfg(not(unix))]
    let (ino, ctime) = (0, 0);
    Some([m.len(), mtime, ino, ctime])
}

/// A file's size, last write time and identity (file index and volume). Times alone can't tell a
/// file replaced within one tick of the system clock (milliseconds) from the one it replaced.
#[cfg(windows)]
fn file_stamp(path: &Path) -> Option<[u64; 4]> {
    use std::os::windows::fs::OpenOptionsExt;
    // Opened only to read its attributes: no read access needed, and the default sharing lets
    // others go on writing, renaming or deleting it.
    let f = std::fs::OpenOptions::new().access_mode(0).open(path).ok()?;
    let i = winapi_util::file::information(&f).ok()?;
    Some([
        i.file_size(),
        i.last_write_time().unwrap_or(0),
        i.file_index(),
        i.volume_serial_number(),
    ])
}

/// Explains terminal commands of the flow view (see explain.rs). Each question spends the API
/// key, so a browser request from another origin (which browsers always mark with Origin on a
/// POST) is refused, as is one with no Origin at all. That keeps other web pages out, but it is
/// no authentication: a program on this computer can send any Origin. What it can ask is
/// bounded instead: a question names stored events of one session, bound to their calls, and
/// holds no text of the caller's (see `explain::questions`).
async fn explain_handler(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(refused) = web::from_own_page(&headers, &st.ui_origins, "the inspector's page") {
        return refused;
    }
    let Some(x) = st.explainer.clone() else {
        return (StatusCode::NOT_FOUND, Json(json!({"error": format!("explanations are off: start the inspector with {} set", explain::KEY_VAR)}))).into_response();
    };
    let ask: explain::Ask = match serde_json::from_slice(&body) {
        Ok(a) => a,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": format!("bad request: {e}")})),
            )
                .into_response();
        }
    };
    let dirs = st.dirs.clone();
    let read = move |e: Arc<Event>| -> futures_util::future::BoxFuture<'static, Option<Value>> {
        {
            let dir = dirs.of(&e).to_path_buf();
            Box::pin(full_payload(e, dir))
        }
    };
    let qs = match explain::questions(&ask, &st.store, &read).await {
        Ok(qs) => qs,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(json!({"error": e}))).into_response(),
    };
    match x.explain_all(&qs).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({"error": e}))).into_response(),
    }
}

async fn get_event(State(st): St, AxPath(id): AxPath<u64>) -> Response {
    let Some(ev) = st.store.get(id) else {
        return (StatusCode::NOT_FOUND, "no such event").into_response();
    };
    let mut ev: Event = (*ev).clone();
    if ev.payload.is_none()
        && let Some(r) = &ev.payload_ref
    {
        let dir = st.dirs.of(&ev);
        let outcome = match stored_candidate(r, dir) {
            Ok(candidate) => read_body_file(&candidate, dir, 1)
                .await
                .map_err(BodyErr::message),
            Err(e) => Err(e),
        };
        match outcome {
            Ok((_, v)) => ev.payload = Some(v),
            Err(e) => {
                ev.attrs
                    .insert("inspector.payload_error".into(), Value::String(e));
            }
        }
    }
    // A body the proxy relayed in another API's format: the page reads it in its own, and shows
    // the original in Raw JSON.
    let original = ev.payload.clone().and_then(|p| {
        let c = proxy::canonical(&ev, p.clone());
        (c != p).then(|| {
            ev.payload = Some(c);
            p
        })
    });
    // What a response stream's block indices say of it, read from the body itself: a summary
    // stored before the inspector looked for gaps says it too.
    ev.refresh_stream_integrity();
    let earlier = proxy::earlier_messages(&ev, &st.store, &st.dirs).await;
    let mut v = serde_json::to_value(ev).unwrap_or_default();
    if let Some(o) = original {
        v["original"] = o;
    }
    if let Some(h) = earlier {
        v["earlier"] = h;
    }
    Json(v).into_response()
}

async fn ws_handler(State(st): St, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    // Browsers let any page open a websocket to any address and always send its Origin;
    // only the inspector's own page may read the data. Clients without Origin are not browsers.
    if let Some(origin) = headers.get(header::ORIGIN) {
        let allowed = origin
            .to_str()
            .is_ok_and(|o| st.ui_origins.contains(&o.to_ascii_lowercase()));
        if !allowed {
            eprintln!("refused websocket from origin {origin:?}");
            return (StatusCode::FORBIDDEN, "cross-origin websocket refused").into_response();
        }
    }
    ws.max_message_size(1 << 30)
        .on_upgrade(move |socket| ws_session(socket, st))
}

async fn ws_session(socket: WebSocket, st: Arc<AppState>) {
    let (mut sink, mut stream) = socket.split();
    // Subscribe before taking the snapshot so nothing is missed (the client de-duplicates by id).
    let mut rx = st.store.tx.subscribe();
    if sink
        .send(Message::Text(st.store.snapshot_message().into()))
        .await
        .is_err()
    {
        return;
    }
    loop {
        tokio::select! {
            msg = rx.recv() => {
                let text = match msg {
                    Ok(m) => (*m).clone(),
                    Err(RecvError::Lagged(_)) => st.store.snapshot_message(),
                    Err(RecvError::Closed) => break,
                };
                if sink.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

// ---------------- OTLP receiver ----------------

/// Only telemetry exporters should talk to this port. Browsers send Origin on cross-site
/// requests, and can send text/plain or form bodies without asking first (no CORS preflight),
/// so refuse both. Returns whether the body is JSON (else protobuf).
fn otlp_request_kind(headers: &HeaderMap) -> Result<bool, Response> {
    if headers.contains_key(header::ORIGIN) {
        eprintln!(
            "refused OTLP request from a browser (Origin {:?})",
            headers.get(header::ORIGIN)
        );
        return Err((StatusCode::FORBIDDEN, "browser requests are not accepted").into_response());
    }
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mime = ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "application/x-protobuf" | "application/protobuf" => Ok(false),
        "application/json" => Ok(true),
        _ => {
            eprintln!("refused OTLP request with Content-Type {ct:?}");
            Err((
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "expected application/x-protobuf or application/json",
            )
                .into_response())
        }
    }
}

/// The request body, decompressed according to its Content-Encoding. Refuses a body that is
/// larger than `limit` once decompressed.
fn decompress(headers: &HeaderMap, body: &Bytes, limit: usize) -> Result<Vec<u8>, String> {
    let enc = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    match enc {
        "gzip" => inflate(flate2::read::GzDecoder::new(&body[..]), limit, "gzip"),
        "deflate" => inflate(flate2::read::ZlibDecoder::new(&body[..]), limit, "deflate"),
        "" | "identity" => Ok(body.to_vec()),
        other => Err(format!("unsupported content-encoding {other}")),
    }
}

/// Reads at most one byte past `limit`, which is enough to tell that the body is too large.
fn inflate(reader: impl Read, limit: usize, what: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("{what}: {e}"))?;
    if out.len() > limit {
        return Err(format!(
            "{what}: decompressed body is larger than {limit} bytes"
        ));
    }
    Ok(out)
}

fn otlp_ok(json: bool) -> Response {
    if json {
        ([(header::CONTENT_TYPE, "application/json")], "{}").into_response()
    } else {
        // An empty Export*ServiceResponse encodes to zero bytes.
        (
            [(header::CONTENT_TYPE, "application/x-protobuf")],
            Vec::<u8>::new(),
        )
            .into_response()
    }
}

fn otlp_err(msg: String) -> Response {
    eprintln!("OTLP request rejected: {msg}");
    (StatusCode::BAD_REQUEST, msg).into_response()
}

/// 503 is retryable for OTLP exporters, so the batch is sent again later.
fn storage_err(msg: String) -> Response {
    eprintln!("could not store batch, answering 503 so the exporter retries: {msg}");
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, "5")],
        format!("storage error: {msg}"),
    )
        .into_response()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The `inspector.` attributes are the proxy's marks: telemetry can't set them.
fn strip_own_marks(e: &mut Event) {
    e.attrs.retain(|k, _| !k.starts_with("inspector."));
}

async fn otlp_logs(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    let json = match otlp_request_kind(&headers) {
        Ok(j) => j,
        Err(r) => return r,
    };
    let data = match decompress(&headers, &body, MAX_BODY) {
        Ok(d) => d,
        Err(e) => return otlp_err(e),
    };
    let raws = match otlp::decode_logs(&data, json) {
        Ok(r) => r,
        Err(e) => return otlp_err(e),
    };
    let now = now_ms();
    let mut events: Vec<Event> = raws.into_iter().map(|r| model::from_log(r, now)).collect();
    st.messages.resolve_batch(&mut events);
    for e in &mut events {
        strip_own_marks(e);
        attach_payload(e, &st.dirs.raw).await;
    }
    log_batch("logs", &events);
    match st.store.add(events).await {
        Ok(()) => otlp_ok(json),
        Err(e) => storage_err(e),
    }
}

async fn otlp_traces(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    let json = match otlp_request_kind(&headers) {
        Ok(j) => j,
        Err(r) => return r,
    };
    let data = match decompress(&headers, &body, MAX_BODY) {
        Ok(d) => d,
        Err(e) => return otlp_err(e),
    };
    match otlp::decode_traces(&data, json) {
        Ok(spans) => {
            let now = now_ms();
            let mut events: Vec<Event> = spans
                .into_iter()
                .map(|s| model::from_span(s, now))
                .collect();
            events.iter_mut().for_each(strip_own_marks);
            log_batch("spans", &events);
            match st.store.add(events).await {
                Ok(()) => otlp_ok(json),
                Err(e) => storage_err(e),
            }
        }
        Err(e) => otlp_err(e),
    }
}

async fn otlp_metrics(headers: HeaderMap, body: Bytes) -> Response {
    let json = match otlp_request_kind(&headers) {
        Ok(j) => j,
        Err(r) => return r,
    };
    let data = match decompress(&headers, &body, MAX_BODY) {
        Ok(d) => d,
        Err(e) => return otlp_err(e),
    };
    match otlp::count_metrics(&data, json) {
        Ok(_) => otlp_ok(json), // accepted but not displayed
        Err(e) => otlp_err(e),
    }
}

fn log_batch(kind: &str, events: &[Event]) {
    if events.is_empty() {
        return;
    }
    let mut names: Vec<&str> = events.iter().map(|e| e.name.as_str()).collect();
    names.dedup();
    let shown: Vec<&str> = names.iter().take(6).copied().collect();
    println!(
        "{} received {} {kind}: {}{}",
        chrono::Local::now().format("%H:%M:%S"),
        events.len(),
        shown.join(", "),
        if names.len() > shown.len() {
            ", …"
        } else {
            ""
        }
    );
}

/// Move the raw API body out of the attributes (inline mode) or read it from the referenced
/// file (file mode), and compute the summary used in the row view.
async fn attach_payload(e: &mut Event, raw_dir: &Path) {
    if !e.is_body_event() {
        return;
    }
    if let Some(Value::String(s)) = e.attrs.remove("body") {
        let v = serde_json::from_str::<Value>(&s).unwrap_or(Value::String(s));
        e.summarize(&v);
        e.payload = Some(v);
        return;
    }
    let Some(r) = e
        .attrs
        .get("body_ref")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return;
    };
    let outcome = match incoming_candidate(&r, raw_dir) {
        // The file may be flushed slightly after the event is emitted; retry briefly.
        Ok(candidate) => read_body_file(&candidate, raw_dir, 20).await,
        Err(err) => Err(BodyErr::Refused(err)),
    };
    match outcome {
        Ok((path, v)) => {
            e.summarize(&v);
            // Stored relative to the raw-bodies folder, so the archive can be moved.
            e.payload_ref = path
                .strip_prefix(raw_dir)
                .ok()
                .map(|p| p.to_string_lossy().into_owned());
        }
        Err(BodyErr::NotYet(err)) => {
            // Keep a reference by file name in case it shows up later (Claude Code writes them flat).
            e.payload_ref = Path::new(&r)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned());
            e.summary = Some(json!({"unavailable": err}));
        }
        Err(BodyErr::Refused(err)) => {
            eprintln!("warning: ignoring body_ref: {err}");
            e.summary = Some(json!({"unavailable": err}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;
    use axum::http::HeaderValue;
    use std::io::Write;

    fn args(extra: &[&str]) -> Args {
        Args::parse_from(std::iter::once("x").chain(extra.iter().copied()))
    }

    fn hosts(extra: &[&str], port: u16) -> Vec<String> {
        let mut v: Vec<String> = allowed_hosts(&args(extra), port).into_iter().collect();
        v.sort();
        v
    }

    #[test]
    fn only_a_program_on_this_computer_may_stop_it() {
        let from = |ip: &str| SocketAddr::new(ip.parse().unwrap(), 5);
        let none = HeaderMap::new();
        for ip in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            assert!(may_stop(from(ip), &none), "{ip}");
        }
        for ip in ["192.168.1.9", "::ffff:192.168.1.9", "fe80::1"] {
            assert!(!may_stop(from(ip), &none), "{ip}");
        }
        for mark in [
            header::ORIGIN,
            header::HeaderName::from_static("sec-fetch-site"),
        ] {
            let marked = headers(&[(mark, "http://127.0.0.1:7070")]);
            assert!(!may_stop(from("127.0.0.1"), &marked));
        }
    }

    #[test]
    fn default_hosts_are_loopback_only() {
        assert_eq!(
            hosts(&[], 7070),
            vec!["127.0.0.1:7070", "[::1]:7070", "localhost:7070"]
        );
    }

    #[test]
    fn bind_address_and_extra_hosts_are_allowed() {
        assert!(hosts(&["--host", "192.168.1.5"], 1).contains(&"192.168.1.5:1".to_string()));
        assert!(hosts(&["--host", "::1"], 1).contains(&"[::1]:1".to_string()));
        assert!(hosts(&["--host", "FE80::1"], 1).contains(&"[fe80::1]:1".to_string()));
        assert_eq!(hosts(&["--host", "0.0.0.0"], 1).len(), 3);
        assert_eq!(hosts(&["--host", "::"], 1).len(), 3);
        let h = hosts(
            &[
                "--allow-host",
                "Box.Local",
                "--allow-host",
                "proxy:8080",
                "--allow-host",
                "[fe80::2]",
                "--allow-host",
                "[fe80::3]:9",
            ],
            7,
        );
        for want in ["box.local:7", "proxy:8080", "[fe80::2]:7", "[fe80::3]:9"] {
            assert!(h.contains(&want.to_string()), "{want} missing from {h:?}");
        }
        // Not a port: kept as part of the name.
        assert!(hosts(&["--allow-host", "a:b"], 7).contains(&"a:b:7".to_string()));
        assert!(hosts(&["--allow-host", ":9"], 7).contains(&":9:7".to_string()));
    }

    fn headers(pairs: &[(header::HeaderName, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(k.clone(), HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn otlp_accepts_only_exporter_content_types() {
        let kind = |ct: &str| {
            otlp_request_kind(&headers(&[(header::CONTENT_TYPE, ct)])).map_err(|r| r.status())
        };
        assert_eq!(kind("application/x-protobuf"), Ok(false));
        assert_eq!(kind("application/protobuf"), Ok(false));
        assert_eq!(kind("Application/JSON; charset=utf-8"), Ok(true));
        assert_eq!(kind("text/plain"), Err(StatusCode::UNSUPPORTED_MEDIA_TYPE));
        assert_eq!(
            kind("application/x-www-form-urlencoded"),
            Err(StatusCode::UNSUPPORTED_MEDIA_TYPE)
        );
        assert_eq!(
            otlp_request_kind(&HeaderMap::new()).map_err(|r| r.status()),
            Err(StatusCode::UNSUPPORTED_MEDIA_TYPE)
        );
        let browser = headers(&[
            (header::CONTENT_TYPE, "application/json"),
            (header::ORIGIN, "http://evil.example"),
        ]);
        assert_eq!(
            otlp_request_kind(&browser).map_err(|r| r.status()),
            Err(StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn decompress_handles_gzip_deflate_identity() {
        let data = b"hello otlp".to_vec();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(&data).unwrap();
        let gz = Bytes::from(gz.finish().unwrap());
        let mut zl = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        zl.write_all(&data).unwrap();
        let zl = Bytes::from(zl.finish().unwrap());
        let enc = |e: &str| headers(&[(header::CONTENT_ENCODING, e)]);
        assert_eq!(decompress(&enc("gzip"), &gz, MAX_BODY).unwrap(), data);
        assert_eq!(decompress(&enc("deflate"), &zl, MAX_BODY).unwrap(), data);
        assert_eq!(
            decompress(&enc("identity"), &Bytes::from(data.clone()), MAX_BODY).unwrap(),
            data
        );
        assert_eq!(
            decompress(&HeaderMap::new(), &Bytes::from(data.clone()), MAX_BODY).unwrap(),
            data
        );
        assert!(
            decompress(&enc("gzip"), &Bytes::from_static(b"nope"), MAX_BODY)
                .unwrap_err()
                .starts_with("gzip")
        );
        assert!(
            decompress(&enc("deflate"), &Bytes::from_static(b"nope"), MAX_BODY)
                .unwrap_err()
                .starts_with("deflate")
        );
        assert!(
            decompress(&enc("br"), &Bytes::new(), MAX_BODY)
                .unwrap_err()
                .contains("unsupported")
        );
    }

    #[test]
    fn decompress_refuses_a_body_that_expands_past_the_limit() {
        let data = vec![0u8; 10_000];
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        gz.write_all(&data).unwrap();
        let gz = Bytes::from(gz.finish().unwrap());
        let mut zl = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
        zl.write_all(&data).unwrap();
        let zl = Bytes::from(zl.finish().unwrap());
        assert!(gz.len() < 1_000 && zl.len() < 1_000);
        let enc = |e: &str| headers(&[(header::CONTENT_ENCODING, e)]);
        // Exactly at the limit is fine; one byte over is refused.
        assert_eq!(decompress(&enc("gzip"), &gz, 10_000).unwrap(), data);
        assert_eq!(decompress(&enc("deflate"), &zl, 10_000).unwrap(), data);
        for (e, body) in [("gzip", &gz), ("deflate", &zl)] {
            let err = decompress(&enc(e), body, 9_999).unwrap_err();
            assert!(
                err.starts_with(e) && err.contains("larger than 9999 bytes"),
                "{err}"
            );
        }
    }

    #[test]
    fn env_vars_point_at_the_endpoint_and_raw_dir() {
        let v: std::collections::HashMap<_, _> = env_vars("http://h:1", Path::new("/r"))
            .into_iter()
            .collect();
        assert_eq!(v["OTEL_EXPORTER_OTLP_ENDPOINT"], "http://h:1");
        assert_eq!(v["OTEL_LOG_RAW_API_BODIES"], "file:/r");
        assert_eq!(v["CLAUDE_CODE_ENABLE_TELEMETRY"], "1");
    }

    #[test]
    fn codex_settings_send_its_logs_to_the_logs_path() {
        let v: std::collections::HashMap<_, _> =
            codex_settings("http://h:1/").into_iter().collect();
        assert_eq!(
            v["otel.exporter"],
            r#"{otlp-http={endpoint="http://h:1/v1/logs",protocol="binary"}}"#
        );
        assert_eq!(v["otel.log_user_prompt"], "true");
        assert_eq!(v["otel.log_agent_responses"], "true");
        assert_eq!(v["otel.log_sse_deltas"], "false");
        assert_eq!(v["otel.tool_result.max_bytes"], "65536");
        // No trace exporter: Codex's spans are left out.
        assert!(!v.keys().any(|k| k.contains("trace")));
    }

    #[test]
    fn codex_toml_holds_the_same_settings() {
        let t = codex_toml("http://h:1");
        assert_eq!(
            t,
            "[otel]\n\
             exporter = { otlp-http = { endpoint = \"http://h:1/v1/logs\", protocol = \"binary\" } }\n\
             log_user_prompt = true\n\
             log_agent_responses = true\n\
             log_sse_deltas = false\n\
             \n[otel.tool_result]\n\
             max_bytes = 65536\n"
        );
    }

    #[test]
    fn incoming_and_stored_references() {
        let tmp = TempDir::new();
        let raw = tmp.path();
        let absolute = raw.join("sub").join("x.json");
        assert_eq!(
            incoming_candidate(absolute.to_str().unwrap(), raw).unwrap(),
            absolute
        );
        assert_eq!(
            incoming_candidate(&format!("file://{}", absolute.display()), raw).unwrap(),
            absolute
        );
        assert_eq!(incoming_candidate("sub/x.json", raw).unwrap(), absolute);
        assert!(incoming_candidate("../x.json", raw).is_err());
        assert!(incoming_candidate("./x.json", raw).is_err());

        assert_eq!(stored_candidate("x.json", raw).unwrap(), raw.join("x.json"));
        // Absolute references from older versions keep only their file name.
        assert_eq!(
            stored_candidate(absolute.to_str().unwrap(), raw).unwrap(),
            raw.join("x.json")
        );
        let root = raw.ancestors().last().unwrap();
        assert!(stored_candidate(root.to_str().unwrap(), raw).is_err());
        assert!(stored_candidate("a/../../x.json", raw).is_err());
    }

    struct Raw {
        _tmp: TempDir,
        root: PathBuf,
        raw: PathBuf,
    }

    fn raw_dir() -> Raw {
        let tmp = TempDir::new();
        let root = tmp.path().to_path_buf();
        let raw = root.join("raw");
        fs::create_dir_all(&raw).unwrap();
        Raw {
            _tmp: tmp,
            root,
            raw,
        }
    }

    use std::fs;

    #[test]
    fn confine_keeps_reads_inside_the_raw_bodies_folder() {
        let r = raw_dir();
        fs::write(r.raw.join("ok.json"), "{}").unwrap();
        fs::write(r.raw.join("ok.txt"), "{}").unwrap();
        fs::write(r.root.join("secret.json"), "{}").unwrap();
        fs::create_dir_all(r.raw.join("dir.json")).unwrap();

        assert_eq!(
            confine(&r.raw, &r.raw.join("ok.json")).ok(),
            Some(r.raw.join("ok.json"))
        );
        assert!(matches!(
            confine(&r.raw, &r.raw.join("ok.txt")),
            Err(BodyErr::Refused(_))
        ));
        assert!(matches!(
            confine(&r.raw, &r.root.join("secret.json")),
            Err(BodyErr::Refused(_))
        ));
        assert!(matches!(
            confine(&r.raw, &r.raw.join("../secret.json")),
            Err(BodyErr::Refused(_))
        ));
        assert!(matches!(
            confine(&r.raw, &r.raw.join("dir.json")),
            Err(BodyErr::Refused(_))
        ));
        // Not written yet: worth waiting for, unless its folder is outside.
        assert!(matches!(
            confine(&r.raw, &r.raw.join("later.json")),
            Err(BodyErr::NotYet(_))
        ));
        assert!(matches!(
            confine(&r.raw, &r.root.join("later.json")),
            Err(BodyErr::Refused(_))
        ));
        assert!(matches!(
            confine(&r.raw, &r.raw.join("nodir/later.json")),
            Err(BodyErr::NotYet(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn confine_resolves_symlinks_before_checking() {
        let r = raw_dir();
        fs::write(r.root.join("secret.json"), "{\"s\":1}").unwrap();
        std::os::unix::fs::symlink(r.root.join("secret.json"), r.raw.join("link.json")).unwrap();
        std::os::unix::fs::symlink(&r.root, r.raw.join("up")).unwrap();
        assert!(matches!(
            confine(&r.raw, &r.raw.join("link.json")),
            Err(BodyErr::Refused(_))
        ));
        assert!(matches!(
            confine(&r.raw, &r.raw.join("up/secret.json")),
            Err(BodyErr::Refused(_))
        ));
        assert!(matches!(
            confine(&r.raw, &r.raw.join("up/missing.json")),
            Err(BodyErr::Refused(_))
        ));
        // A link that stays inside is fine and resolves to the real file.
        fs::write(r.raw.join("real.json"), "{}").unwrap();
        std::os::unix::fs::symlink(r.raw.join("real.json"), r.raw.join("alias.json")).unwrap();
        assert_eq!(
            confine(&r.raw, &r.raw.join("alias.json")).ok(),
            Some(r.raw.join("real.json"))
        );
    }

    #[tokio::test]
    async fn read_body_file_parses_json_or_keeps_text() {
        let r = raw_dir();
        fs::write(r.raw.join("a.json"), "{\"model\":\"m\"}").unwrap();
        fs::write(r.raw.join("sse.json"), "event: x\ndata: {}\n").unwrap();
        let (p, v) = read_body_file(&r.raw.join("a.json"), &r.raw, 1)
            .await
            .ok()
            .unwrap();
        assert_eq!((p, v), (r.raw.join("a.json"), json!({"model": "m"})));
        let (_, v) = read_body_file(&r.raw.join("sse.json"), &r.raw, 2)
            .await
            .ok()
            .unwrap();
        assert_eq!(v, json!("event: x\ndata: {}\n"));
        assert!(matches!(
            read_body_file(&r.raw.join("none.json"), &r.raw, 2).await,
            Err(BodyErr::NotYet(_))
        ));
        assert!(matches!(
            read_body_file(&r.root.join("x.json"), &r.raw, 5).await,
            Err(BodyErr::Refused(_))
        ));
    }

    #[tokio::test]
    async fn read_body_file_waits_for_a_file_written_late() {
        let r = raw_dir();
        let p = r.raw.join("late.json");
        let writer = {
            let p = p.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                fs::write(p, "{\"ok\":true}").unwrap();
            })
        };
        let (_, v) = read_body_file(&p, &r.raw, 20).await.ok().unwrap();
        assert_eq!(v, json!({"ok": true}));
        writer.await.unwrap();
    }

    fn body_event(name: &str, attrs: Value) -> Event {
        let mut attrs = attrs.as_object().cloned().unwrap();
        attrs.insert("event.name".into(), json!(name));
        model::from_log(
            otlp::RawLog {
                resource: Default::default(),
                scope: String::new(),
                time_ns: 1_000_000,
                observed_ns: 0,
                severity: String::new(),
                body: None,
                attrs,
                event_name: String::new(),
            },
            0,
        )
    }

    #[tokio::test]
    async fn attach_payload_inline_body() {
        let r = raw_dir();
        let mut e = body_event(
            "api_request_body",
            json!({"body": "{\"model\":\"m\",\"messages\":[]}"}),
        );
        attach_payload(&mut e, &r.raw).await;
        assert!(!e.attrs.contains_key("body"));
        assert_eq!(e.payload, Some(json!({"model": "m", "messages": []})));
        assert_eq!(e.summary.as_ref().unwrap()["model"], "m");

        // Cut off at 60 KB: not JSON any more, kept as text, model still found.
        let mut e = body_event(
            "api_request_body",
            json!({"body": "{\"model\":\"m2\",\"messa"}),
        );
        attach_payload(&mut e, &r.raw).await;
        assert_eq!(e.payload, Some(json!("{\"model\":\"m2\",\"messa")));
        assert_eq!(e.summary.as_ref().unwrap()["model"], "m2");
    }

    #[tokio::test]
    async fn attach_payload_from_file_stores_a_relative_reference() {
        let r = raw_dir();
        fs::write(r.raw.join("b.json"), "{\"model\":\"m\",\"content\":[]}").unwrap();
        let mut e = body_event(
            "api_response_body",
            json!({"body_ref": r.raw.join("b.json").to_str().unwrap()}),
        );
        attach_payload(&mut e, &r.raw).await;
        assert_eq!(e.payload_ref.as_deref(), Some("b.json"));
        assert!(
            e.payload.is_none(),
            "file bodies are not copied into the event"
        );
        assert_eq!(e.summary.as_ref().unwrap()["model"], "m");
    }

    #[tokio::test]
    async fn attach_payload_refuses_files_outside() {
        let r = raw_dir();
        fs::write(r.root.join("secret.json"), "{}").unwrap();
        for bad in [
            r.root.join("secret.json").to_str().unwrap().to_string(),
            "../secret.json".to_string(),
        ] {
            let mut e = body_event("api_request_body", json!({"body_ref": bad}));
            attach_payload(&mut e, &r.raw).await;
            assert!(e.payload_ref.is_none());
            assert!(e.summary.as_ref().unwrap()["unavailable"].is_string());
        }
    }

    #[tokio::test]
    async fn attach_payload_keeps_a_file_name_for_a_missing_body() {
        let r = raw_dir();
        let mut e = body_event(
            "api_request_body",
            json!({"body_ref": r.raw.join("gone.json").to_str().unwrap()}),
        );
        attach_payload(&mut e, &r.raw).await;
        assert_eq!(e.payload_ref.as_deref(), Some("gone.json"));
        assert!(
            e.summary.as_ref().unwrap()["unavailable"]
                .as_str()
                .unwrap()
                .contains("not found")
        );
    }

    #[test]
    fn provenance_reads_bodies_inside_the_raw_bodies_folder_up_to_a_size() {
        use provenance::Reason;
        let raw = raw_dir();
        let mut inline = body_event("api_request_body", json!({}));
        inline.payload = Some(json!({"inline": true}));
        // An inline body has the limit of a body file: `{"inline":true}` is 15 bytes.
        assert_eq!(
            load_body(&inline, &raw.raw, 15),
            Ok(json!({"inline": true}))
        );
        assert_eq!(load_body(&inline, &raw.raw, 14), Err(Reason::TooLarge));
        fs::write(raw.raw.join("b.json"), r#"{"file":true}"#).unwrap();
        fs::write(raw.raw.join("s.json"), "data: {}").unwrap();
        fs::write(raw.root.join("out.json"), "{}").unwrap();
        let mut file = body_event("api_request_body", json!({}));
        let at = |f: &mut Event, r: &str, max| {
            f.payload_ref = Some(r.into());
            load_body(f, &raw.raw, max)
        };
        assert_eq!(at(&mut file, "b.json", 100), Ok(json!({"file": true})));
        assert_eq!(at(&mut file, "s.json", 100), Ok(json!("data: {}")));
        assert_eq!(at(&mut file, "b.json", 5), Err(Reason::TooLarge));
        assert_eq!(at(&mut file, "gone.json", 100), Err(Reason::BodyMissing));
        assert_eq!(at(&mut file, "../out.json", 100), Err(Reason::BodyMissing));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(raw.root.join("out.json"), raw.raw.join("l.json")).unwrap();
            assert_eq!(at(&mut file, "l.json", 100), Err(Reason::BodyMissing));
        }
        let none = body_event("api_request_body", json!({}));
        assert_eq!(load_body(&none, &raw.raw, 100), Err(Reason::BodyMissing));
    }

    #[test]
    fn provenance_reads_each_stored_event_of_a_session_once_however_many_questions() {
        // A session asked about a batch at a time: each question reads only the events
        // stored since the one before, not the whole session again.
        let ev = |id: u64, name: &str, rb: &str| {
            let mut e = body_event(name, json!({"request_body_id": rb}));
            e.id = id;
            e.session_id = "s".into();
            if name == "api_response_body" {
                e.summary = Some(json!({"id": format!("msg_{id}")}));
            }
            Arc::new(e)
        };
        let mut evs: Vec<Arc<Event>> = (0..1000u64)
            .map(|i| {
                ev(
                    i + 1,
                    ["api_request_body", "api_response_body", "api_request"][i as usize % 3],
                    "rb",
                )
            })
            .collect();
        let kept = ProvBodies::default();
        let read = std::cell::Cell::new(0usize);
        let ask = |evs: &[Arc<Event>]| {
            kept.get("s", |from| {
                (
                    evs.len(),
                    evs[from.min(evs.len())..]
                        .iter()
                        .inspect(|_| read.set(read.get() + 1)),
                )
            })
        };
        let first = ask(&evs);
        for _ in 0..20 {
            ask(&evs);
        }
        assert_eq!(read.get(), 1000);
        // Events stored since are added; the bodies of a question still answered stay as they were.
        evs.push(ev(1001, "api_request_body", "rb2"));
        let later = ask(&evs);
        assert_eq!(read.get(), 1001);
        assert_eq!(first.counts(), (1, 333, 0));
        assert_eq!(later.counts(), (2, 333, 0));
    }

    #[test]
    fn a_body_file_s_stamp_changes_when_it_is_replaced_or_removed() {
        use provenance::Stamp;
        let raw = raw_dir();
        let mut inline = body_event("api_request_body", json!({}));
        inline.payload = Some(json!({}));
        assert_eq!(body_stamp(&inline, &raw.raw), Stamp::Fixed);
        let none = body_event("api_request_body", json!({}));
        assert_eq!(body_stamp(&none, &raw.raw), Stamp::Gone);
        let mut file = body_event("api_request_body", json!({}));
        file.payload_ref = Some("b.json".into());
        assert_eq!(body_stamp(&file, &raw.raw), Stamp::Gone);
        fs::write(raw.raw.join("b.json"), r#"{"a":1}"#).unwrap();
        let one = body_stamp(&file, &raw.raw);
        assert!(matches!(one, Stamp::File(_)));
        assert_eq!(body_stamp(&file, &raw.raw), one);
        // Replaced by another file of the same size, as an editor or a copy would, often within
        // one tick of the clock that stamps file times (on Windows): only its identity tells.
        fs::write(raw.raw.join("c.json"), r#"{"b":2}"#).unwrap();
        fs::rename(raw.raw.join("c.json"), raw.raw.join("b.json")).unwrap();
        assert_ne!(body_stamp(&file, &raw.raw), one);
        fs::remove_file(raw.raw.join("b.json")).unwrap();
        assert_eq!(body_stamp(&file, &raw.raw), Stamp::Gone);
        // Outside the folder: as if gone.
        file.payload_ref = Some("../out.json".into());
        fs::write(raw.root.join("out.json"), "{}").unwrap();
        assert_eq!(body_stamp(&file, &raw.raw), Stamp::Gone);
    }

    #[tokio::test]
    async fn full_payload_reads_inline_bodies_and_body_files() {
        let raw = raw_dir();
        let mut inline = body_event("api_request_body", json!({}));
        inline.payload = Some(json!({"inline": true}));
        assert_eq!(
            full_payload(Arc::new(inline), raw.raw.clone()).await,
            Some(json!({"inline": true}))
        );
        std::fs::write(raw.raw.join("b.json"), r#"{"file":true}"#).unwrap();
        let mut file = body_event("api_request_body", json!({}));
        file.payload_ref = Some("b.json".into());
        assert_eq!(
            full_payload(Arc::new(file.clone()), raw.raw.clone()).await,
            Some(json!({"file": true}))
        );
        file.payload_ref = Some("../b.json".into());
        assert_eq!(full_payload(Arc::new(file), raw.raw.clone()).await, None);
        assert_eq!(
            full_payload(
                Arc::new(body_event("api_request_body", json!({}))),
                raw.raw.clone()
            )
            .await,
            None
        );
    }

    #[tokio::test]
    async fn attach_payload_ignores_other_events() {
        let r = raw_dir();
        let mut e = body_event("api_request", json!({"body": "{}"}));
        attach_payload(&mut e, &r.raw).await;
        assert!(e.payload.is_none() && e.summary.is_none());
        let mut e = body_event("api_request_body", json!({}));
        attach_payload(&mut e, &r.raw).await;
        assert!(e.payload.is_none() && e.summary.is_none());
    }
}
