mod codex;
mod effects;
mod explain;
mod model;
mod otlp;
mod provenance;
mod rules;
mod shell;
mod store;
#[cfg(test)]
mod test_util;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        DefaultBodyLimit, Path as AxPath, Query, Request, State, WebSocketUpgrade, ws::Message,
        ws::WebSocket,
    },
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use model::Event;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use store::Store;
use tokio::sync::broadcast::error::RecvError;

const INDEX_HTML: &str = include_str!("../assets/index.html");
/// The largest OTLP request body accepted, both as sent and once decompressed, so a small
/// compressed body cannot expand without bound in memory.
const MAX_BODY: usize = 512 * 1024 * 1024;
const GRAPH_JS: &str = include_str!("../assets/graph.js");
const CODEX_JS: &str = include_str!("../assets/codex.js");
const FLOW_JS: &str = include_str!("../assets/flow.js");

#[derive(Parser, Debug)]
#[command(version, about)]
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
    /// Folder where received events are stored (and loaded from on start).
    #[arg(long, default_value = "./data")]
    data_dir: PathBuf,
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
}

struct AppState {
    store: Arc<Store>,
    raw_dir: PathBuf,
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
}

type St = State<Arc<AppState>>;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    if args.provenance_stdin {
        let mut input = String::new();
        std::io::stdin().read_to_string(&mut input)?;
        println!("{}", provenance::run_stdin(&input)?);
        return Ok(());
    }
    std::fs::create_dir_all(&args.data_dir)?;
    let data_dir = args.data_dir.canonicalize()?;
    let raw_dir = args
        .raw_bodies_dir
        .clone()
        .unwrap_or_else(|| data_dir.join("raw-bodies"));
    std::fs::create_dir_all(&raw_dir)?;
    // Canonical, so containment checks compare real paths.
    let raw_dir = raw_dir.canonicalize()?;
    let store = Store::open(data_dir.join("events"))?;

    let explainer = explain::Explainer::new(
        std::env::var(explain::KEY_VAR).ok(),
        &args.explain_model,
        std::env::var(explain::BASE_URL_VAR).ok(),
    )?
    .map(Arc::new);

    let otlp_endpoint = format!("http://{}:{}", args.host, args.otlp_port);
    let ui_hosts = Arc::new(allowed_hosts(&args, args.ui_port));
    let otlp_hosts = Arc::new(allowed_hosts(&args, args.otlp_port));
    let ui_origins = ui_hosts.iter().map(|h| format!("http://{h}")).collect();
    let state = Arc::new(AppState {
        store: store.clone(),
        raw_dir: raw_dir.clone(),
        data_dir: data_dir.clone(),
        otlp_endpoint: otlp_endpoint.clone(),
        ui_origins,
        messages: store.with_events(|evs| codex::Messages::new(evs.iter().map(|e| &**e))),
        explainer: explainer.clone(),
        provenance: provenance::Cache::default(),
        prov_bodies: ProvBodies::default(),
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
        .route("/ws", get(ws_handler))
        .route("/api/events/{id}", get(get_event))
        .route("/api/info", get(info))
        .route("/api/provenance", get(provenance_handler))
        .route("/api/explain", post(explain_handler))
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(ui_hosts, check_host));

    let otlp = Router::new()
        .route("/v1/logs", post(otlp_logs))
        .route("/v1/traces", post(otlp_traces))
        .route("/v1/metrics", post(otlp_metrics))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(otlp_hosts, check_host));

    let ui_addr: SocketAddr = format!("{}:{}", args.host, args.ui_port).parse()?;
    let otlp_addr: SocketAddr = format!("{}:{}", args.host, args.otlp_port).parse()?;
    let ui_listener = tokio::net::TcpListener::bind(ui_addr).await?;
    let otlp_listener = tokio::net::TcpListener::bind(otlp_addr).await?;

    println!(
        "Coding Agent Inspector {} by Ion Ionascu",
        env!("CARGO_PKG_VERSION")
    );
    println!(
        "  data dir : {} ({} events, {} sessions loaded)",
        data_dir.display(),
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
        "Run Codex with these settings (in the [otel] table of ~/.codex/config.toml, or each as -c key=value):"
    );
    println!();
    for (k, v) in codex_settings(&otlp_endpoint) {
        println!("  -c '{k}={v}'");
    }
    println!();

    // The OTLP server shuts down gracefully so in-flight requests (which wait for their disk
    // write) can finish. The UI server is just stopped: open websockets would keep it alive.
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let mut otlp_task = tokio::spawn(
        axum::serve(otlp_listener, otlp)
            .with_graceful_shutdown(async move {
                let _ = stop_rx.wait_for(|stop| *stop).await;
            })
            .into_future(),
    );
    let mut ui_task = tokio::spawn(axum::serve(ui_listener, ui).into_future());

    let outcome: Result<(), Box<dyn std::error::Error>> = tokio::select! {
        r = &mut ui_task => Err(format!("web UI server stopped: {r:?}").into()),
        r = &mut otlp_task => Err(format!("OTLP server stopped: {r:?}").into()),
        _ = tokio::signal::ctrl_c() => Ok(()),
    };

    println!("shutting down: finishing in-flight OTLP requests and pending writes…");
    let _ = stop_tx.send(true);
    if !otlp_task.is_finished()
        && tokio::time::timeout(Duration::from_secs(10), &mut otlp_task)
            .await
            .is_err()
    {
        eprintln!("warning: OTLP requests still running after 10s; stopping anyway");
        otlp_task.abort();
    }
    ui_task.abort();
    // Finishes every queued write; nothing new can be queued after this.
    tokio::task::spawn_blocking(move || store.shutdown()).await?;
    println!(
        "all events written to {}",
        data_dir.join("events").display()
    );
    outcome
}

/// `host:port` values accepted in the Host header. Checking it defeats DNS rebinding, where a
/// web page's own domain is pointed at 127.0.0.1 to read from local servers.
fn allowed_hosts(args: &Args, port: u16) -> HashSet<String> {
    let mut names = vec![
        "127.0.0.1".to_string(),
        "localhost".to_string(),
        "[::1]".to_string(),
    ];
    let bind = args.host.to_ascii_lowercase();
    if bind != "0.0.0.0" && bind != "::" {
        names.push(if bind.contains(':') && !bind.starts_with('[') {
            format!("[{bind}]")
        } else {
            bind
        });
    }
    let mut set: HashSet<String> = names.into_iter().map(|n| format!("{n}:{port}")).collect();
    for extra in &args.allow_host {
        let e = extra.to_ascii_lowercase();
        let has_port = e.rsplit_once(':').is_some_and(|(h, p)| {
            !h.is_empty()
                && !p.is_empty()
                && p.bytes().all(|b| b.is_ascii_digit())
                && (!e.starts_with('[') || h.ends_with(']'))
        });
        set.insert(if has_port { e } else { format!("{e}:{port}") });
    }
    set
}

async fn check_host(
    State(allowed): State<Arc<HashSet<String>>>,
    req: Request,
    next: Next,
) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_ascii_lowercase);
    match host {
        Some(h) if allowed.contains(&h) => next.run(req).await,
        other => {
            eprintln!(
                "refused request with Host {:?} (use --allow-host to permit it)",
                other.unwrap_or_default()
            );
            (StatusCode::FORBIDDEN, "host not allowed").into_response()
        }
    }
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
        (
            "OTEL_LOG_RAW_API_BODIES",
            format!("file:{}", raw_dir.display()),
        ),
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
    let env: serde_json::Map<String, Value> = env_vars(&st.otlp_endpoint, &st.raw_dir)
        .into_iter()
        .map(|(k, v)| (k.to_string(), Value::String(v)))
        .collect();
    let codex: serde_json::Map<String, Value> = codex_settings(&st.otlp_endpoint)
        .into_iter()
        .map(|(k, v)| (k.to_string(), Value::String(v)))
        .collect();
    Json(json!({
        "otlp_endpoint": st.otlp_endpoint,
        "data_dir": st.data_dir,
        "raw_dir": st.raw_dir,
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
        raw_dir: &st.raw_dir,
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
    raw_dir: &'a Path,
    max: u64,
}

impl provenance::Loader for BodyFiles<'_> {
    fn load(&self, e: &Event) -> Result<Value, provenance::Reason> {
        load_body(e, self.raw_dir, self.max)
    }
    fn stamp(&self, e: &Event) -> provenance::Stamp {
        body_stamp(e, self.raw_dir)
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

/// A stored body event's body for provenance, when it is no larger than `max` bytes: inline, or
/// read from its file inside the raw-bodies folder (symlinks resolved).
fn load_body(e: &Event, raw_dir: &Path, max: u64) -> Result<Value, provenance::Reason> {
    use provenance::Reason;
    if let Some(b) = provenance::inline_body(e, max) {
        return b;
    }
    let r = e.payload_ref.as_deref().ok_or(Reason::BodyMissing)?;
    let candidate = stored_candidate(r, raw_dir).map_err(|_| Reason::BodyMissing)?;
    let real = confine(raw_dir, &candidate).map_err(|_| Reason::BodyMissing)?;
    // A file gone since it was found fails to be read just below.
    let len = std::fs::metadata(&real).map_or(0, |m| m.len());
    if len > max {
        return Err(Reason::TooLarge);
    }
    let text = std::fs::read_to_string(&real).map_err(|_| Reason::BodyMissing)?;
    Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

/// The raw API body of an event: inline, or read from its file in the raw-bodies folder.
async fn full_payload(ev: Arc<Event>, raw_dir: PathBuf) -> Option<Value> {
    if let Some(p) = &ev.payload {
        return Some(p.clone());
    }
    let candidate = stored_candidate(ev.payload_ref.as_deref()?, &raw_dir).ok()?;
    read_body_file(&candidate, &raw_dir, 1)
        .await
        .ok()
        .map(|(_, v)| v)
}

/// Explains terminal commands of the flow view (see explain.rs). Each question spends the API
/// key, so a browser request from another origin (which browsers always mark with Origin on a
/// POST) is refused, as is one with no Origin at all. That keeps other web pages out, but it is
/// no authentication: a program on this computer can send any Origin. What it can ask is
/// bounded instead: a question names stored events of one session, bound to their calls, and
/// holds no text of the caller's (see `explain::questions`).
async fn explain_handler(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    let origin_ok = headers
        .get(header::ORIGIN)
        .and_then(|o| o.to_str().ok())
        .is_some_and(|o| st.ui_origins.contains(&o.to_ascii_lowercase()));
    if !origin_ok {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error": "refused: not from the inspector's page"})),
        )
            .into_response();
    }
    let json_body = headers
        .get(header::CONTENT_TYPE)
        .and_then(|c| c.to_str().ok())
        .is_some_and(|c| {
            c.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        });
    if !json_body {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Json(json!({"error": "expected application/json"})),
        )
            .into_response();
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
    let raw_dir = st.raw_dir.clone();
    let read = move |e: Arc<Event>| -> futures_util::future::BoxFuture<'static, Option<Value>> {
        Box::pin(full_payload(e, raw_dir.clone()))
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
        let outcome = match stored_candidate(r, &st.raw_dir) {
            Ok(candidate) => read_body_file(&candidate, &st.raw_dir, 1)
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
    // What a response stream's block indices say of it, read from the body itself: a summary
    // stored before the inspector looked for gaps says it too.
    ev.refresh_stream_integrity();
    Json(ev).into_response()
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
        attach_payload(e, &st.raw_dir).await;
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
            let events: Vec<Event> = spans
                .into_iter()
                .map(|s| model::from_span(s, now))
                .collect();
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

enum BodyErr {
    /// The file does not exist (yet); worth retrying.
    NotYet(String),
    /// Not allowed or not readable; never retried.
    Refused(String),
}

impl BodyErr {
    fn message(self) -> String {
        match self {
            BodyErr::NotYet(m) | BodyErr::Refused(m) => m,
        }
    }
}

fn only_normal_components(p: &Path) -> bool {
    p.components().all(|c| matches!(c, Component::Normal(_)))
}

/// A `body_ref` from an incoming (untrusted) event: an absolute path, or a path relative to the
/// raw-bodies folder that cannot climb out of it. `confine` still checks where it really leads.
fn incoming_candidate(r: &str, raw_dir: &Path) -> Result<PathBuf, String> {
    let r = r.strip_prefix("file://").unwrap_or(r);
    let p = Path::new(r);
    if p.is_absolute() {
        Ok(p.to_path_buf())
    } else if only_normal_components(p) {
        Ok(raw_dir.join(p))
    } else {
        Err(format!("invalid body_ref {r:?}"))
    }
}

/// A reference stored in our own event files. Relative ones are resolved in the raw-bodies
/// folder. Absolute ones (written by older versions) keep only their file name, so they cannot
/// point elsewhere and still resolve after the data folder is moved.
fn stored_candidate(r: &str, raw_dir: &Path) -> Result<PathBuf, String> {
    let p = Path::new(r);
    if p.is_absolute() {
        p.file_name()
            .map(|n| raw_dir.join(n))
            .ok_or_else(|| format!("invalid body reference {r:?}"))
    } else if only_normal_components(p) {
        Ok(raw_dir.join(p))
    } else {
        Err(format!("invalid body reference {r:?}"))
    }
}

/// Returns the real path of `candidate` if it is a `.json` file inside `raw_dir` (which must be
/// canonical). Symlinks and `..` are resolved before the check, so neither can escape the folder.
fn confine(raw_dir: &Path, candidate: &Path) -> Result<PathBuf, BodyErr> {
    if candidate.extension().and_then(|e| e.to_str()) != Some("json") {
        return Err(BodyErr::Refused(format!(
            "not a .json file: {}",
            candidate.display()
        )));
    }
    let outside = || {
        BodyErr::Refused(format!(
            "outside the raw-bodies folder {}: {}",
            raw_dir.display(),
            candidate.display()
        ))
    };
    match candidate.canonicalize() {
        Ok(real) if real.starts_with(raw_dir) && real.is_file() => Ok(real),
        Ok(_) => Err(outside()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Not written yet. If its folder already lies outside raw_dir, refuse right away.
            match candidate.parent().map(Path::canonicalize) {
                Some(Ok(parent)) if !parent.starts_with(raw_dir) => Err(outside()),
                _ => Err(BodyErr::NotYet(format!(
                    "{}: not found",
                    candidate.display()
                ))),
            }
        }
        Err(e) => Err(BodyErr::Refused(format!("{}: {e}", candidate.display()))),
    }
}

/// Read a raw API body file, confined to `raw_dir`. Returns its real path and content.
async fn read_body_file(
    candidate: &Path,
    raw_dir: &Path,
    attempts: u32,
) -> Result<(PathBuf, Value), BodyErr> {
    let mut last_err = BodyErr::NotYet(format!("{}: not found", candidate.display()));
    let mut last_text = None;
    for i in 0..attempts.max(1) {
        if i > 0 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let real = match confine(raw_dir, candidate) {
            Ok(real) => real,
            Err(BodyErr::Refused(m)) => return Err(BodyErr::Refused(m)),
            Err(not_yet) => {
                last_err = not_yet;
                continue;
            }
        };
        match tokio::fs::read_to_string(&real).await {
            Ok(s) => match serde_json::from_str::<Value>(&s) {
                Ok(v) => return Ok((real, v)),
                // Possibly still being written, or not JSON (e.g. a raw SSE stream).
                Err(_) => last_text = Some((real, s)),
            },
            Err(err) => last_err = BodyErr::Refused(format!("{}: {err}", real.display())),
        }
    }
    match last_text {
        Some((real, s)) => Ok((real, Value::String(s))),
        None => Err(last_err),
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
