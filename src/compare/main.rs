//! session-compare: two to four stored sessions side by side, a row per model request.
//!
//! A server apart from the inspector. It only reads the inspector's data folder (capture.rs), and
//! serves one page that asks for its data and draws it in the browser: the sessions are named in
//! the page's address (`/?s=<id>&s=<id>`), and no page is made for them. The page judges calls
//! with the inspector's own page logic, which `/logic.js` hands it (`logic_js`), so both
//! programs say the same of a call. What a call costs whose agent logged no cost is estimated from
//! public prices (prices.rs). With an API key it can ask a Claude model about cells (ask.rs).

mod ask;
mod capture;
mod prices;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path as AxPath, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use capture::{Capture, Missing};
use clap::Parser;
use coding_agent_inspector::data_dir;
use coding_agent_inspector::explain::{self, Explainer};
use coding_agent_inspector::web::{allowed_hosts, check_host, from_own_page};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

/// The page's files: name, content type, and the copy built in.
const FILES: [(&str, &str, &str); 6] = [
    (
        "index.html",
        "text/html",
        include_str!("../../assets/compare/index.html"),
    ),
    (
        "style.css",
        "text/css",
        include_str!("../../assets/compare/style.css"),
    ),
    (
        "app.js",
        "text/javascript",
        include_str!("../../assets/compare/app.js"),
    ),
    (
        "cells.js",
        "text/javascript",
        include_str!("../../assets/compare/cells.js"),
    ),
    (
        "sizes.js",
        "text/javascript",
        include_str!("../../assets/compare/sizes.js"),
    ),
    (
        "logic.js",
        "text/javascript",
        include_str!("../../assets/compare/logic.js"),
    ),
];
/// The page runs only its own files, and shows captured text only as text.
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; \
    img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_REQUEST: usize = 4 << 20;

#[derive(Parser, Debug)]
#[command(
    name = "session-compare",
    version,
    about = "Shows 2 to 4 captured coding agent sessions side by side, a row per model request."
)]
struct Args {
    /// Sessions to compare: 2 to 4 ids, or the start of each. Without any, pick them in the page.
    sessions: Vec<String>,
    /// Address to bind to.
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    /// Port of the page.
    #[arg(long, default_value_t = 7071)]
    port: u16,
    /// The inspector's data folder. It is only read. Default: .coding-agent-inspector in your home
    /// folder.
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Folder of the raw API bodies. Default: <data-dir>/raw-bodies.
    #[arg(long)]
    raw_bodies_dir: Option<PathBuf>,
    /// Extra Host name to accept (`name` or `name:port`; repeatable).
    #[arg(long = "allow-host")]
    allow_host: Vec<String>,
    /// Model that answers questions about cells. On only when the INSPECTOR_ANTHROPIC_API_KEY
    /// environment variable holds an Anthropic API key.
    #[arg(long, env = "INSPECTOR_EXPLAIN_MODEL", default_value = explain::DEFAULT_MODEL)]
    explain_model: String,
    /// Serve the page's files from this folder instead of the built-in copies, read again on each
    /// load: to change the page without rebuilding (assets/compare in a source checkout).
    #[arg(long)]
    web_dir: Option<PathBuf>,
}

struct App {
    capture: Capture,
    data_dir: PathBuf,
    origins: HashSet<String>,
    explainer: Option<Explainer>,
    web_dir: Option<PathBuf>,
}

type St = State<Arc<App>>;

/// `assets/compare/logic.js` with the inspector's page logic in it: codex.js, proxy.js, graph.js, flow.js and
/// the script of index.html, as scripts/export-session.mjs runs them.
fn logic_js(template: &str) -> String {
    let html = include_str!("../../assets/index.html");
    let script = html
        .split_once("<script>")
        .and_then(|(_, rest)| rest.split_once("</script>"))
        .map_or("", |(script, _)| script);
    let logic = [
        include_str!("../../assets/codex.js"),
        include_str!("../../assets/proxy.js"),
        include_str!("../../assets/graph.js"),
        include_str!("../../assets/flow.js"),
        script,
    ]
    .join("\n");
    template.replacen("/* INSPECTOR LOGIC */", &logic, 1)
}

async fn file(st: &App, name: &str) -> Response {
    let Some((name, kind, built_in)) = FILES.iter().find(|f| f.0 == name) else {
        return (StatusCode::NOT_FOUND, "no such file").into_response();
    };
    let mut text = built_in.to_string();
    if let Some(dir) = &st.web_dir {
        match tokio::fs::read_to_string(dir.join(name)).await {
            Ok(t) => text = t,
            Err(e) => {
                return (StatusCode::NOT_FOUND, format!("--web-dir: {name}: {e}")).into_response();
            }
        }
    }
    if *name == "logic.js" {
        text = logic_js(&text);
    }
    let mut r = text.into_response();
    let h = r.headers_mut();
    let kind = HeaderValue::from_str(&format!("{kind}; charset=utf-8"));
    h.insert(header::CONTENT_TYPE, kind.expect("a plain content type"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    r
}

fn refused(status: StatusCode, why: impl Into<String>) -> Response {
    (status, Json(json!({"error": why.into()}))).into_response()
}

/// `f` on a thread that may block: reading a long session takes a while.
async fn reading<T: Send + 'static>(
    st: &Arc<App>,
    f: impl FnOnce(&App) -> Result<T, Response> + Send + 'static,
) -> Result<T, Response> {
    let st = st.clone();
    tokio::task::spawn_blocking(move || f(&st))
        .await
        .expect("reading the capture doesn't panic")
}

fn unreadable(e: std::io::Error) -> Response {
    refused(
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("could not read the capture: {e}"),
    )
}

async fn info(State(st): St) -> Json<Value> {
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "data_dir": st.data_dir,
        "ask": st.explainer.as_ref().map(|x| json!({"model": x.model})),
        "key_var": explain::KEY_VAR,
    }))
}

async fn sessions(State(st): St) -> Response {
    match reading(&st, |st| st.capture.sessions().map_err(unreadable)).await {
        Ok(list) => Json(json!({ "sessions": list })).into_response(),
        Err(r) => r,
    }
}

/// One session, by its id or the start of it, with the events the page builds its column from.
async fn session(State(st): St, AxPath(id): AxPath<String>) -> Response {
    let found = reading(&st, move |st| {
        let id = match st.capture.find(&id).map_err(unreadable)? {
            Ok(id) => id,
            Err(Missing::Unknown) => {
                let why = format!("no session \"{id}\" in the capture");
                return Err(refused(StatusCode::NOT_FOUND, why));
            }
            Err(Missing::Several(ids)) => {
                let some = ids.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
                let why = format!("\"{id}\" is the start of {} sessions: {some}", ids.len());
                return Err(refused(StatusCode::CONFLICT, why));
            }
        };
        let events = st.capture.events(&id).map_err(unreadable)?;
        Ok(json!({"id": id, "events": st.capture.page_events(&events)}))
    });
    match found.await {
        Ok(v) => Json(v).into_response(),
        Err(r) => r,
    }
}

/// The body of a POST from the page, as JSON.
#[allow(clippy::result_large_err)]
fn posted<T: serde::de::DeserializeOwned>(
    st: &App,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<T, Response> {
    from_own_page(headers, &st.origins, "session-compare's page")?;
    serde_json::from_slice(body)
        .map_err(|e| refused(StatusCode::BAD_REQUEST, format!("bad request: {e}")))
}

fn evidence(st: &App, cells: &[ask::Cell]) -> Result<Vec<Value>, Response> {
    ask::cells(&st.capture, cells).map_err(|e| refused(StatusCode::BAD_REQUEST, e))
}

/// What the selected cells stand for, whole.
async fn details(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    let ask: ask::Ask = match posted(&st, &headers, &body) {
        Ok(a) => a,
        Err(r) => return r,
    };
    match reading(&st, move |st| evidence(st, &ask.cells)).await {
        Ok(cells) => Json(json!({ "cells": cells })).into_response(),
        Err(r) => r,
    }
}

/// What the requests of the cells cost at list prices, where no cost was logged.
async fn estimates(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    let ask: ask::Ask = match posted(&st, &headers, &body) {
        Ok(a) => a,
        Err(r) => return r,
    };
    let priced = reading(&st, move |st| {
        ask::estimates(&st.capture, &ask.cells).map_err(|e| refused(StatusCode::BAD_REQUEST, e))
    });
    match priced.await {
        Ok(cells) => Json(json!({"checked": prices::checked(), "cells": cells})).into_response(),
        Err(r) => r,
    }
}

/// Asks the model about the selected cells.
async fn ask_model(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    let ask: ask::Ask = match posted(&st, &headers, &body) {
        Ok(a) => a,
        Err(r) => return r,
    };
    let Some(x) = &st.explainer else {
        let why = format!(
            "questions are off: start session-compare with {} set",
            explain::KEY_VAR
        );
        return refused(StatusCode::NOT_FOUND, why);
    };
    let model = x.model.clone();
    let asked = reading(&st, move |st| {
        ask::request(&ask, &evidence(st, &ask.cells)?, &model)
            .map_err(|e| refused(StatusCode::BAD_REQUEST, e))
    });
    let (request, cut) = match asked.await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let answered = x
        .send(&request)
        .await
        .and_then(|v| Ok((explain::response_words(&v)?, v)));
    match answered {
        Ok((text, _)) if text.trim().is_empty() => refused(
            StatusCode::BAD_GATEWAY,
            "The model's answer was empty. Ask again.",
        ),
        Ok((text, v)) => Json(json!({
            "answer": text.trim(),
            "model": v["model"],
            "usage": v["usage"],
            "cut": cut,
        }))
        .into_response(),
        Err(e) => refused(StatusCode::BAD_GATEWAY, e),
    }
}

/// A session id as it goes into the page's address.
fn in_url(id: &str) -> String {
    id.bytes()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    if !matches!(args.sessions.len(), 0 | 2..=4) {
        return Err("give 2 to 4 session ids, or none to pick them in the page".into());
    }
    let hint = match args.data_dir {
        Some(_) => "name the inspector's with --data-dir",
        None => "start the inspector once to create it, or name another with --data-dir",
    };
    let data_dir = args.data_dir.map_or_else(data_dir::default_dir, Ok)?;
    let data_dir = data_dir
        .canonicalize()
        .map_err(|e| format!("no data folder at {} ({hint}): {e}", data_dir.display()))?;
    let raw = args
        .raw_bodies_dir
        .unwrap_or_else(|| data_dir.join("raw-bodies"));
    // Without one (a capture of Codex alone, say), no body is read.
    let raw = raw.canonicalize().unwrap_or(raw);
    let explainer = Explainer::new(
        std::env::var(explain::KEY_VAR).ok(),
        &args.explain_model,
        std::env::var(explain::BASE_URL_VAR).ok(),
    )?;
    let hosts = Arc::new(allowed_hosts(&args.host, &args.allow_host, args.port));
    let st = Arc::new(App {
        capture: Capture::new(data_dir.join("events"), raw),
        data_dir,
        origins: hosts.iter().map(|h| format!("http://{h}")).collect(),
        explainer,
        web_dir: args.web_dir,
    });
    let app = Router::new()
        .route(
            "/",
            get(|State(st): St| async move { file(&st, "index.html").await }),
        )
        .route(
            "/{file}",
            get(
                |State(st): St, AxPath(name): AxPath<String>| async move { file(&st, &name).await },
            ),
        )
        .route("/api/info", get(info))
        .route("/api/sessions", get(sessions))
        .route("/api/sessions/{id}", get(session))
        .route("/api/details", post(details))
        .route("/api/estimates", post(estimates))
        .route("/api/ask", post(ask_model))
        .layer(DefaultBodyLimit::max(MAX_REQUEST))
        .with_state(st.clone())
        .layer(middleware::from_fn_with_state(hosts, check_host));
    let addr: SocketAddr = format!("{}:{}", args.host, args.port).parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await.map_err(|e| {
        format!("cannot listen on {addr} (another port can be set with --port): {e}")
    })?;
    let query: Vec<String> = args
        .sessions
        .iter()
        .map(|s| format!("s={}", in_url(s)))
        .collect();
    let query = if query.is_empty() {
        String::new()
    } else {
        format!("?{}", query.join("&"))
    };
    println!("session-compare {}", env!("CARGO_PKG_VERSION"));
    println!("  data dir  : {} (read only)", st.data_dir.display());
    match &st.explainer {
        Some(x) => println!("  questions : on, answered by {}", x.model),
        None => println!(
            "  questions : off (set {} to ask about cells)",
            explain::KEY_VAR
        ),
    }
    println!("  open      : http://{addr}/{query}");
    tokio::select! {
        r = async { axum::serve(listener, app).await } => r?,
        // Nothing to save: it only reads.
        _ = tokio::signal::ctrl_c() => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_gets_the_inspectors_own_logic() {
        let template = include_str!("../../assets/compare/logic.js");
        let js = logic_js(template);
        assert!(!js.contains("/* INSPECTOR LOGIC */"));
        for part in [
            include_str!("../../assets/codex.js"),
            include_str!("../../assets/proxy.js"),
            include_str!("../../assets/graph.js"),
            include_str!("../../assets/flow.js"),
            "function linkRows(",
        ] {
            assert!(js.contains(part));
        }
        assert!(!js.contains("</script>"));
        assert!(js.contains("export function createInspector()"));
    }

    #[test]
    fn ids_are_escaped_in_the_address() {
        assert_eq!(in_url("0a-b_c.d"), "0a-b_c.d");
        assert_eq!(in_url("a&s=é"), "a%26s%3D%C3%A9");
    }
}
