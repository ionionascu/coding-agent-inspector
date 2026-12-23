//! Passes each call on to its provider, unchanged, and hands a copy to the recorder.
//!
//! `http://127.0.0.1:4320/<upstream>/<path>` goes to `<path>` of an upstream fixed at startup;
//! `/s/<name>/<upstream>/<path>` also names the call's session. Request bodies, answers, streams
//! and errors pass as they come. Left out: headers that hold for one connection only, `Host`, and
//! the inspector's own (`x-inspector-*`).

use super::convert::Api;
use super::record::{Copied, Ended, How, MAX_COPY, Recorder, Sent};
use super::session::{Source, header, session_name};
use super::ws::{Deflate, Message, Reader};
use crate::web;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header as names};
use axum::response::{IntoResponse, Response};
use futures_util::{StreamExt, stream};
use hyper_util::rt::TokioIo;
use reqwest::Url;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::error::Error as _;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

/// The header that names a call's session.
pub const SESSION_HEADER: &str = "x-inspector-session";
/// Every header of the inspector's own; none reaches a provider.
const OWN_PREFIX: &str = "x-inspector-";
/// Codex uses one of two providers, by its login. This name picks the one a request is meant for.
const CODEX: &str = "codex";

/// Headers that hold for one connection only (RFC 9110, 7.6.1), and `Expect`, which this server
/// answers itself.
const PER_CONNECTION: [&str; 9] = [
    "connection",
    "expect",
    "keep-alive",
    "proxy-authenticate",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The upstreams calls may go to, by name. Nothing a request says adds one.
#[derive(Clone, Debug)]
pub struct Upstreams(BTreeMap<String, Url>);

impl Upstreams {
    /// The built-in ones, and those of `--proxy-upstream name=url`, which may replace one.
    pub fn new(extra: &[String], own_port: u16) -> Result<Upstreams, String> {
        let mut all = BTreeMap::new();
        let built_in = [
            "anthropic=https://api.anthropic.com",
            "openai=https://api.openai.com",
            "chatgpt=https://chatgpt.com/backend-api/codex",
        ];
        for spec in built_in.into_iter().chain(extra.iter().map(String::as_str)) {
            let bad = |why: &str| format!("--proxy-upstream {spec}: {why}");
            let (name, url) = spec
                .split_once('=')
                .ok_or_else(|| bad("must be name=url"))?;
            let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
            if name.is_empty() || !name.bytes().all(plain) {
                return Err(bad("a name has only a-z, 0-9 and -"));
            }
            if name == "s" || name == CODEX {
                return Err(bad("this name has a meaning of its own"));
            }
            let url = Url::parse(url.trim_end_matches('/')).map_err(|e| bad(&e.to_string()))?;
            match url.scheme() {
                "https" => {}
                "http" if web::is_loopback(&url) => {}
                "http" => {
                    return Err(bad(
                        "must use https://: keys would cross the network in cleartext (http:// is accepted only for this computer)",
                    ));
                }
                _ => return Err(bad("must be an https:// address")),
            }
            if !url.username().is_empty() || url.password().is_some() {
                return Err(bad("must not hold a user name or password"));
            }
            if url.query().is_some() || url.fragment().is_some() {
                return Err(bad("must not have a query"));
            }
            if web::is_loopback(&url) && url.port_or_known_default() == Some(own_port) {
                return Err(bad("is this proxy itself"));
            }
            all.insert(name.to_string(), url);
        }
        Ok(Upstreams(all))
    }

    pub fn list(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }
}

/// Where a call goes.
#[derive(Debug, PartialEq)]
struct Route {
    upstream: String,
    url: Url,
    session: Option<String>,
    /// The address as recorded.
    shown: String,
}

fn route(
    ups: &Upstreams,
    path: &str,
    query: Option<&str>,
    headers: &HeaderMap,
) -> Result<Route, String> {
    let mut rest = path.strip_prefix('/').unwrap_or(path);
    let mut session = None;
    if let Some(r) = rest.strip_prefix("s/") {
        let (name, r) = r.split_once('/').unwrap_or((r, ""));
        let name = percent_decoded(name).and_then(|n| session_name(&n));
        session = Some(name.ok_or("the session name after /s/ can't be used")?);
        rest = r;
    }
    let (name, rest) = rest.split_once('/').unwrap_or((rest, ""));
    let (name, rest) = match name {
        CODEX if headers.contains_key("chatgpt-account-id") => ("chatgpt", rest.to_string()),
        CODEX => ("openai", format!("v1/{rest}")),
        n => (n, rest.to_string()),
    };
    let Some(base) = ups.0.get(name) else {
        let all: Vec<&str> = ups.0.keys().map(String::as_str).chain([CODEX]).collect();
        return Err(format!(
            "no upstream is named {name:?}: the base URL is http://127.0.0.1:<port>/<upstream>, with one of {}",
            all.join(", ")
        ));
    };
    // A path that climbs would leave the upstream's own.
    let climbs = rest.contains('\\')
        || rest.split('/').any(|s| {
            let s = s.to_ascii_lowercase().replace("%2e", ".");
            s == "." || s == ".."
        });
    if climbs {
        return Err("the path has a . or .. in it".into());
    }
    let mut url = base.clone();
    let full = format!("{}/{rest}", base.path().trim_end_matches('/'));
    url.set_path(&full);
    url.set_query(query);
    let mut shown = format!(
        "{}{}",
        base.as_str().trim_end_matches('/'),
        if rest.is_empty() {
            String::new()
        } else {
            format!("/{rest}")
        }
    );
    if let Some(q) = query {
        shown = format!("{shown}?{}", redacted(q));
    }
    Ok(Route {
        upstream: name.to_string(),
        url,
        session,
        shown,
    })
}

/// A query with the values left out that are not known to be harmless: some providers take a key
/// there.
fn redacted(query: &str) -> String {
    let part = |p: &str| match p.split_once('=') {
        Some((k, _)) if !matches!(k, "beta" | "api-version") => format!("{k}=…"),
        Some(_) => p.to_string(),
        None if p.is_empty() => String::new(),
        None => "…".to_string(),
    };
    query.split('&').map(part).collect::<Vec<_>>().join("&")
}

fn percent_decoded(s: &str) -> Option<String> {
    let mut out = vec![];
    let mut b = s.bytes();
    while let Some(c) = b.next() {
        if c == b'%' {
            let hex = [b.next()?, b.next()?];
            out.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        } else {
            out.push(c);
        }
    }
    String::from_utf8(out).ok()
}

/// The headers passed on, in either direction.
fn passed(h: &HeaderMap) -> HeaderMap {
    let named: Vec<String> = h
        .get_all(names::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|n| n.trim().to_ascii_lowercase())
        .collect();
    let mut out = HeaderMap::with_capacity(h.len());
    for (k, v) in h {
        let n = k.as_str();
        let drop = PER_CONNECTION.contains(&n)
            || named.iter().any(|c| c == n)
            || n == "host"
            || n.starts_with(OWN_PREFIX);
        if !drop {
            out.append(k.clone(), v.clone());
        }
    }
    out
}

pub struct Relay {
    upstreams: Upstreams,
    http: reqwest::Client,
    recorder: Arc<Recorder>,
}

impl Relay {
    pub fn new(upstreams: Upstreams, recorder: Arc<Recorder>) -> reqwest::Result<Arc<Relay>> {
        web::install_tls();
        let http = reqwest::Client::builder()
            // The agent decides what to do about a redirect.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(30))
            // A body that streams can't be sent again when an idle connection turns out closed.
            .pool_idle_timeout(Duration::from_secs(15))
            .build()?;
        Ok(Arc::new(Relay {
            upstreams,
            http,
            recorder,
        }))
    }
}

/// An error of the relay's own, in the shape both Anthropic's and OpenAI's clients read.
fn refuse(status: StatusCode, msg: &str) -> Response {
    let body = json!({"type": "error", "error": {"type": "inspector_proxy_error", "message": format!("Coding Agent Inspector proxy: {msg}")}});
    (status, axum::Json(body)).into_response()
}

/// What went wrong, down to its first cause, without the address (reqwest names it whole).
fn cause(e: reqwest::Error) -> String {
    let e = e.without_url();
    let mut out = e.to_string();
    let mut at = e.source();
    while let Some(s) = at {
        out = s.to_string();
        at = s.source();
    }
    out
}

pub async fn handle(State(relay): State<Arc<Relay>>, req: Request) -> Response {
    // A web page must not spend your keys, nor reach a provider through this port.
    if req.headers().contains_key(names::ORIGIN) || req.headers().contains_key("sec-fetch-site") {
        return refuse(
            StatusCode::FORBIDDEN,
            "refused: it takes no requests from a browser",
        );
    }
    let (mut parts, body) = req.into_parts();
    let to = match route(
        &relay.upstreams,
        parts.uri.path(),
        parts.uri.query(),
        &parts.headers,
    ) {
        Ok(r) => r,
        Err(e) => return refuse(StatusCode::BAD_REQUEST, &e),
    };
    let api = Api::of_path(to.url.path());
    let named = header(&parts.headers, SESSION_HEADER)
        .and_then(session_name)
        .map(|n| (n, Source::Header))
        .or_else(|| to.session.clone().map(|n| (n, Source::Path)));
    let call = Call {
        api,
        upstream: to.upstream.clone(),
        url: to.shown.clone(),
        headers: Arc::new(parts.headers.clone()),
        named,
        recorder: relay.recorder.clone(),
    };
    let upgrade =
        header(&parts.headers, "upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    if upgrade {
        let client = parts.extensions.remove::<hyper::upgrade::OnUpgrade>();
        return websocket(relay, to, call, client).await;
    }

    let exchange = (parts.method == Method::POST)
        .then(|| call.exchange("http", content_length(&parts.headers)))
        .flatten();
    let mut out = relay
        .http
        .request(parts.method, to.url)
        .headers(passed(&parts.headers));
    let has_body = parts.headers.contains_key(names::CONTENT_LENGTH)
        || parts.headers.contains_key(names::TRANSFER_ENCODING);
    if has_body {
        let ex = exchange.as_ref().map(|g| g.0.clone());
        let done = ex.clone();
        let copied = body.into_data_stream().inspect(move |b| {
            if let (Some(ex), Ok(b)) = (&ex, b) {
                ex.request(b);
            }
        });
        // Asked for only once the body ended: a request sent in chunks names no length, and is
        // whole then. It adds nothing to what is passed on.
        let end = stream::once(async move {
            if let Some(ex) = done {
                ex.request_ended();
            }
        })
        .filter_map(|()| async { None });
        out = out.body(reqwest::Body::wrap_stream(copied.chain(end)));
    }
    let answer = match out.send().await {
        Ok(a) => a,
        Err(e) => {
            let e = cause(e);
            if let Some(g) = &exchange {
                g.0.finish(How::Unreachable(e.clone()));
            }
            let msg = format!("could not reach {} ({e})", to.upstream);
            return refuse(StatusCode::BAD_GATEWAY, &msg);
        }
    };
    if let Some(g) = &exchange {
        g.0.answer(answer.status().as_u16(), answer.headers());
    }
    pass_answer(answer, exchange)
}

fn content_length(h: &HeaderMap) -> Option<usize> {
    header(h, "content-length")?.parse().ok()
}

fn pass_answer(answer: reqwest::Response, exchange: Option<Guard>) -> Response {
    let status = answer.status();
    let headers = passed(answer.headers());
    let from = (Box::pin(answer.bytes_stream()), exchange, false);
    let body = Body::from_stream(stream::unfold(from, |(mut s, g, over)| async move {
        if over {
            return None;
        }
        let ex = g.as_ref().map(|g| &g.0);
        match s.next().await {
            Some(Ok(b)) => {
                if let Some(ex) = ex {
                    ex.response(&b);
                }
                Some((Ok(b), (s, g, false)))
            }
            Some(Err(e)) => {
                let e = cause(e);
                if let Some(ex) = ex {
                    ex.finish(How::Broken(e.clone()));
                }
                // Breaks off the agent's connection too, as the provider's did.
                Some((Err(std::io::Error::other(e)), (s, g, true)))
            }
            None => {
                if let Some(ex) = ex {
                    ex.finish(How::Whole);
                }
                None
            }
        }
    }));
    let mut out = Response::new(body);
    *out.status_mut() = status;
    *out.headers_mut() = headers;
    out
}

/// What the calls of one request, or of one WebSocket, share.
struct Call {
    api: Option<Api>,
    upstream: String,
    url: String,
    headers: Arc<HeaderMap>,
    named: Option<(String, Source)>,
    recorder: Arc<Recorder>,
}

impl Call {
    /// A call to record; None for a path no model answers. `length`: the request body's.
    fn exchange(&self, transport: &'static str, length: Option<usize>) -> Option<Guard> {
        let id = format!("proxy:{:016x}{:016x}", rand(), rand());
        let copy = || Copied::new(&self.recorder.waiting);
        Some(Guard(Arc::new(Exchange {
            recorder: self.recorder.clone(),
            length,
            state: Mutex::new((
                Some(Sent {
                    id: id.clone(),
                    api: self.api?,
                    upstream: self.upstream.clone(),
                    transport,
                    url: self.url.clone(),
                    headers: self.headers.clone(),
                    named: self.named.clone(),
                    ts_ms: now_ms(),
                    body: copy(),
                }),
                Some(Ended {
                    id,
                    ts_ms: 0,
                    first_byte_ms: None,
                    status: None,
                    headers: HeaderMap::new(),
                    body: copy(),
                    how: How::Whole,
                }),
            )),
        })))
    }
}

/// A number no other call has, without a crate for it: the standard library seeds each of these
/// at random.
fn rand() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_i64(now_ms());
    h.finish()
}

/// A call in progress: its request and its answer, each until it was handed to the recorder.
struct Exchange {
    recorder: Arc<Recorder>,
    length: Option<usize>,
    state: Mutex<(Option<Sent>, Option<Ended>)>,
}

impl Exchange {
    fn state(&self) -> std::sync::MutexGuard<'_, (Option<Sent>, Option<Ended>)> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// A piece of the request. Handed over once it is whole: the call then shows as in flight.
    fn request(&self, b: &Bytes) {
        let mut s = self.state();
        if let Some(sent) = &mut s.0 {
            sent.body.push(b);
            if self.length == Some(sent.body.size())
                && let Some(sent) = s.0.take()
            {
                self.recorder.sent(sent);
            }
        }
    }
    /// The request is whole, whether or not it named its length.
    fn request_ended(&self) {
        if let Some(sent) = self.state().0.take() {
            self.recorder.sent(sent);
        }
    }
    fn answer(&self, status: u16, headers: &HeaderMap) {
        self.request_ended();
        let mut s = self.state();
        if let Some(e) = &mut s.1 {
            e.status = Some(status);
            e.headers = headers.clone();
        }
        drop(s);
        // Nor does the server ask for a body that has no length: the answer is whole already.
        if content_length(headers) == Some(0) {
            self.finish(How::Whole);
        }
    }
    fn response(&self, b: &Bytes) {
        let mut s = self.state();
        let Some(e) = &mut s.1 else { return };
        e.first_byte_ms.get_or_insert_with(now_ms);
        e.body.push(b);
        // The server may drop the body once its length went out, without asking for its end.
        let whole = content_length(&e.headers) == Some(e.body.size());
        drop(s);
        if whole {
            self.finish(How::Whole);
        }
    }
    fn finish(&self, how: How) {
        let mut s = self.state();
        if let Some(sent) = s.0.take() {
            self.recorder.sent(sent);
        }
        if let Some(mut e) = s.1.take() {
            e.ts_ms = now_ms();
            e.how = how;
            self.recorder.ended(e);
        }
    }
}

/// Dropped with its answer: when that is before its end, the agent went away.
struct Guard(Arc<Exchange>);

impl Drop for Guard {
    fn drop(&mut self) {
        self.0.finish(How::Left);
    }
}

// ---------------- WebSocket ----------------

async fn websocket(
    relay: Arc<Relay>,
    to: Route,
    call: Call,
    client: Option<hyper::upgrade::OnUpgrade>,
) -> Response {
    let Some(client) = client else {
        return refuse(
            StatusCode::BAD_REQUEST,
            "this connection can't become a WebSocket",
        );
    };
    let mut headers = passed(&call.headers);
    let set = |h: &mut HeaderMap| {
        h.insert(
            names::CONNECTION,
            "Upgrade".parse().expect("a header value"),
        );
        h.insert(names::UPGRADE, "websocket".parse().expect("a header value"));
    };
    set(&mut headers);
    let answer = match relay.http.get(to.url).headers(headers).send().await {
        Ok(a) => a,
        Err(e) => {
            let msg = format!("could not reach {} ({})", to.upstream, cause(e));
            return refuse(StatusCode::BAD_GATEWAY, &msg);
        }
    };
    // The provider refused: the agent reads why, and may go on over HTTP.
    if answer.status() != StatusCode::SWITCHING_PROTOCOLS {
        return pass_answer(answer, None);
    }
    let mut out = Response::new(Body::empty());
    *out.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    *out.headers_mut() = passed(answer.headers());
    set(out.headers_mut());
    let deflate = header(answer.headers(), "sec-websocket-extensions")
        .map(Deflate::negotiated)
        .unwrap_or_default();
    tokio::spawn(async move {
        let (Ok(up), Ok(down)) = tokio::join!(answer.upgrade(), client) else {
            return;
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let reading = call
            .api
            .is_some()
            .then(|| tokio::spawn(read_calls(call, deflate, rx)));
        tunnel(TokioIo::new(down), up, tx).await;
        if let Some(r) = reading {
            let _ = r.await;
        }
    });
    out
}

/// What passed through a tunnel, for the reading beside it.
enum Passed {
    Agent(Bytes),
    Provider(Bytes),
    /// Who closed the connection.
    AgentGone,
    ProviderGone,
}

/// Copies bytes both ways until a side is gone, then closes the other.
async fn tunnel<A, B>(agent: A, provider: B, copy: mpsc::UnboundedSender<Passed>)
where
    A: AsyncRead + AsyncWrite,
    B: AsyncRead + AsyncWrite,
{
    let (mut from_agent, mut to_agent) = tokio::io::split(agent);
    let (mut from_provider, mut to_provider) = tokio::io::split(provider);
    let up = async {
        let mut buf = vec![0; 32 * 1024];
        while let Ok(n @ 1..) = from_agent.read(&mut buf).await {
            let _ = copy.send(Passed::Agent(Bytes::copy_from_slice(&buf[..n])));
            if to_provider.write_all(&buf[..n]).await.is_err() || to_provider.flush().await.is_err()
            {
                return Passed::ProviderGone;
            }
        }
        Passed::AgentGone
    };
    let down = async {
        let mut buf = vec![0; 32 * 1024];
        while let Ok(n @ 1..) = from_provider.read(&mut buf).await {
            if to_agent.write_all(&buf[..n]).await.is_err() || to_agent.flush().await.is_err() {
                return Passed::AgentGone;
            }
            let _ = copy.send(Passed::Provider(Bytes::copy_from_slice(&buf[..n])));
        }
        Passed::ProviderGone
    };
    let gone = tokio::select! { g = up => g, g = down => g };
    let _ = to_agent.shutdown().await;
    let _ = to_provider.shutdown().await;
    let _ = copy.send(gone);
}

/// Reads the calls of a WebSocket (Responses API) from the copy of its bytes: each
/// `response.create` sends one, and its events follow until the one that ends it.
async fn read_calls(call: Call, deflate: Deflate, mut rx: mpsc::UnboundedReceiver<Passed>) {
    let mut agent = Reader::new(deflate.on, deflate.client_alone, MAX_COPY);
    let mut provider = Reader::new(deflate.on, deflate.server_alone, MAX_COPY);
    let mut open: VecDeque<(Guard, bool)> = VecDeque::new();
    let end = |(g, any): (Guard, bool), how: How| {
        if any {
            g.0.response(&Bytes::from_static(b"]"));
        }
        g.0.finish(how);
    };
    while let Some(p) = rx.recv().await {
        match p {
            Passed::Agent(b) => {
                for m in agent.read(&b) {
                    let Message::Text(t) = m else { continue };
                    let v: Value = serde_json::from_str(&t).unwrap_or_default();
                    if v.get("type").and_then(Value::as_str) == Some("response.create")
                        && let Some(g) = call.exchange("websocket", Some(t.len()))
                    {
                        g.0.request(&t.into());
                        open.push_back((g, false));
                    }
                }
            }
            Passed::Provider(b) => {
                for m in provider.read(&b) {
                    let (Message::Text(t), Some((g, any))) = (m, open.front_mut()) else {
                        continue;
                    };
                    let v: Value = serde_json::from_str(&t).unwrap_or_default();
                    let sep: &'static [u8] = if *any { b",\n" } else { b"[" };
                    g.0.response(&Bytes::from_static(sep));
                    g.0.response(&if v.is_null() {
                        Bytes::from_static(b"null")
                    } else {
                        t.into()
                    });
                    *any = true;
                    let last = matches!(
                        v.get("type").and_then(Value::as_str),
                        Some(
                            "response.completed"
                                | "response.incomplete"
                                | "response.failed"
                                | "error"
                        )
                    );
                    if last && let Some(o) = open.pop_front() {
                        end(o, How::Whole);
                    }
                }
            }
            Passed::AgentGone => open.drain(..).for_each(|o| end(o, How::Left)),
            Passed::ProviderGone => {
                let why = "the provider closed the connection";
                open.drain(..).for_each(|o| end(o, How::Broken(why.into())));
            }
        }
        if agent.lost() || provider.lost() {
            let why = "the WebSocket's messages could no longer be read";
            open.drain(..)
                .for_each(|o| end(o, How::Unknown(why.into())));
            call.recorder.missed(
                call.headers.clone(),
                format!("{why}: calls that follow on this connection are missing"),
            );
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_url_shows_no_value_that_could_be_a_key() {
        for (query, shown) in [
            ("beta=true&key=abc", "beta=true&key=…"),
            (
                "api-version=2026-01-01&token=a=b",
                "api-version=2026-01-01&token=…",
            ),
            // A key may stand alone.
            ("sk-secret", "…"),
            ("", ""),
        ] {
            assert_eq!(redacted(query), shown);
        }
    }

    #[test]
    fn a_name_in_a_path_is_decoded_whole_or_not_at_all() {
        assert_eq!(percent_decoded("a%20b%C3%A9").as_deref(), Some("a bé"));
        for bad in ["%", "%2", "%zz", "%ff"] {
            assert_eq!(percent_decoded(bad), None, "{bad}");
        }
    }
}
