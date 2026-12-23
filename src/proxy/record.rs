//! Stores a copy of each relayed call. The relay hands copies over and never waits: one thread
//! reads, converts and saves them in the order they came. When one can't be saved, the calls go on
//! and a `proxy_gap` event says so once saving works again.

use super::convert::{self, Api, Outcome};
use super::session::{self, ANSWERED, ASKED, Conversation, Known, Source};
use super::{API, GAP, SOURCE, TOOL_CALL, TOOL_RESULT, decode::decode, is_proxy};
use crate::model::Event;
use crate::store::Store;
use axum::body::Bytes;
use axum::http::HeaderMap;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use tokio::sync::mpsc;

/// The largest body copied, as sent and once decoded, and how much may wait to be saved.
pub const MAX_COPY: usize = 64 << 20;
const MAX_WAITING: usize = 256 << 20;

/// A copy of a body as it passes. It counts against what may wait, until it is dropped.
pub struct Copied {
    chunks: Vec<Bytes>,
    size: usize,
    /// Why the copy was given up.
    lost: Option<String>,
    waiting: Arc<AtomicUsize>,
}

impl Copied {
    pub fn new(waiting: &Arc<AtomicUsize>) -> Copied {
        Copied {
            chunks: vec![],
            size: 0,
            lost: None,
            waiting: waiting.clone(),
        }
    }
    pub fn push(&mut self, b: &Bytes) {
        self.size += b.len();
        if self.lost.is_some() {
            return;
        }
        let waiting = self.waiting.fetch_add(b.len(), Ordering::Relaxed) + b.len();
        self.chunks.push(b.clone());
        if self.size > MAX_COPY {
            self.give_up(format!("larger than {} MiB", MAX_COPY >> 20));
        } else if waiting > MAX_WAITING {
            self.give_up("saving fell too far behind".into());
        }
    }
    pub fn give_up(&mut self, why: String) {
        self.release();
        self.lost = Some(why);
    }
    fn release(&mut self) {
        let held: usize = self.chunks.drain(..).map(|c| c.len()).sum();
        self.waiting.fetch_sub(held, Ordering::Relaxed);
    }
    /// How many bytes passed.
    pub fn size(&self) -> usize {
        self.size
    }
    fn text(&self, encoding: &str) -> Result<String, String> {
        if let Some(why) = &self.lost {
            return Err(why.clone());
        }
        let raw = decode(encoding, self.chunks.concat(), MAX_COPY)?;
        Ok(match String::from_utf8(raw) {
            Ok(s) => s,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        })
    }
}

impl Drop for Copied {
    fn drop(&mut self) {
        self.release();
    }
}

/// A request, once it was sent.
pub struct Sent {
    pub id: String,
    pub api: Api,
    pub upstream: String,
    pub transport: &'static str,
    /// The path asked for, with its query values left out.
    pub url: String,
    pub headers: Arc<HeaderMap>,
    /// The name you gave the session, and where.
    pub named: Option<(String, Source)>,
    pub ts_ms: i64,
    pub body: Copied,
}

/// How a call ended, as the relay saw it.
#[derive(Clone, Debug, PartialEq)]
pub enum How {
    /// The answer passed whole.
    Whole,
    /// The provider's side broke off.
    Broken(String),
    /// The agent went away.
    Left,
    /// No answer came: the provider can't be reached.
    Unreachable(String),
    /// The inspector stopped, or lost track of the connection.
    Unknown(String),
}

pub struct Ended {
    pub id: String,
    pub ts_ms: i64,
    pub first_byte_ms: Option<i64>,
    pub status: Option<u16>,
    pub headers: HeaderMap,
    pub body: Copied,
    pub how: How,
}

enum Msg {
    Sent(Box<Sent>),
    Ended(Box<Ended>),
    /// Calls that passed unread, by the headers of their connection, and why.
    Missed(Arc<HeaderMap>, String),
}

/// Whether saving works, for the page.
#[derive(Default)]
pub struct Health {
    pub calls: usize,
    pub unsaved: usize,
    pub last_error: Option<String>,
}

pub struct Recorder {
    tx: Mutex<Option<mpsc::UnboundedSender<Msg>>>,
    pub waiting: Arc<AtomicUsize>,
    pub health: Arc<Mutex<Health>>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Recorder {
    /// Must be called within a tokio runtime. `dir`: where bodies go; None keeps none, only sizes,
    /// tokens and timing.
    pub fn start(store: Arc<Store>, dir: Option<PathBuf>) -> std::io::Result<Arc<Recorder>> {
        let (tx, mut rx) = mpsc::unbounded_channel::<Msg>();
        let health = Arc::new(Mutex::new(Health::default()));
        let mut w = Writer::new(store, dir, health.clone());
        let rt = tokio::runtime::Handle::current();
        let thread = std::thread::Builder::new()
            .name("proxy-recorder".into())
            .spawn(move || {
                rt.block_on(w.close_left_open());
                while let Some(m) = rx.blocking_recv() {
                    match m {
                        Msg::Sent(s) => rt.block_on(w.sent(*s)),
                        Msg::Ended(e) => rt.block_on(w.ended(*e)),
                        Msg::Missed(h, why) => rt.block_on(w.missed(&h, why)),
                    }
                }
                // The inspector stops, whatever still runs.
                w.left_open = w.open.values().map(Open::never_ended).collect();
                rt.block_on(w.close_left_open());
            })?;
        Ok(Arc::new(Recorder {
            tx: Mutex::new(Some(tx)),
            waiting: Arc::default(),
            health,
            thread: Mutex::new(Some(thread)),
        }))
    }
    pub fn sent(&self, s: Sent) {
        self.send(Msg::Sent(Box::new(s)));
    }
    pub fn ended(&self, e: Ended) {
        self.send(Msg::Ended(Box::new(e)));
    }
    pub fn missed(&self, headers: Arc<HeaderMap>, why: String) {
        self.send(Msg::Missed(headers, why));
    }
    fn send(&self, m: Msg) {
        if let Some(tx) = &*lock(&self.tx) {
            let _ = tx.send(m);
        }
    }
    /// Saves what waits, and stops. Blocking: call from `spawn_blocking`, before the store stops.
    pub fn shutdown(&self) {
        drop(lock(&self.tx).take());
        if let Some(t) = lock(&self.thread).take() {
            let _ = t.join();
        }
    }
}

/// A call whose end has not come.
struct Open {
    api: Api,
    session: String,
    /// What every event of the call carries.
    attrs: Map<String, Value>,
    resource: Map<String, Value>,
    ts_ms: i64,
    model: Value,
    conversation: Conversation,
    /// Its conversation's key.
    asked: Option<String>,
}

impl Open {
    /// The end of a call the inspector did not see end: it has no `request_status`, since nothing
    /// says that it was cut off.
    fn never_ended(&self) -> Event {
        let mut attrs = self.attrs.clone();
        let mut set = |k: &str, v: Value| attrs.insert(k.to_string(), v);
        set("request_id", self.attrs["request_body_id"].clone());
        set("model", self.model.clone());
        set("inspector.ending", "unknown".into());
        set(
            "inspector.ending_detail",
            "the inspector stopped before the call ended".into(),
        );
        event(
            "api_request",
            self.ts_ms,
            &self.session,
            attrs,
            &self.resource,
        )
    }
}

/// A tool call whose result has not come.
struct Asked {
    attrs: Map<String, Value>,
}

struct Gap {
    calls: usize,
    since: i64,
    error: String,
    attrs: Map<String, Value>,
    resource: Map<String, Value>,
}

struct Writer {
    store: Arc<Store>,
    dir: Option<PathBuf>,
    health: Arc<Mutex<Health>>,
    known: Known,
    open: HashMap<String, Open>,
    /// By session and tool call id.
    tools: HashMap<(String, String), Asked>,
    /// Calls that could not be saved, by session.
    gaps: HashMap<String, Gap>,
    /// Calls an earlier run left without an end: their events, to be written first.
    left_open: Vec<Event>,
}

/// Tool calls remembered until their result comes; past it they start over.
const MAX_TOOLS: usize = 100_000;

/// The headers kept: names here, and those that start with a prefix. Never a credential, an
/// account or a cookie: what is not listed is left out.
const HEADERS: [&str; 41] = [
    "accept",
    "accept-encoding",
    "anthropic-beta",
    "anthropic-version",
    "cf-ray",
    "content-encoding",
    "content-length",
    "content-type",
    "date",
    "openai-beta",
    "openai-model",
    "openai-processing-ms",
    "openai-version",
    "originator",
    "request-id",
    "retry-after",
    "server",
    "session-id",
    "thread-id",
    "user-agent",
    "version",
    "x-app",
    "x-claude-code-agent-id",
    "x-claude-code-agent-type",
    "x-claude-code-auxiliary-type",
    "x-claude-code-parent-agent-id",
    "x-claude-code-prompt-id",
    "x-claude-code-request-class",
    "x-claude-code-session-id",
    "x-client-request-id",
    "x-codex-beta-features",
    "x-codex-exclude",
    "x-codex-exclude-stream-fields",
    "x-codex-parent-thread-id",
    "x-codex-window-id",
    "x-openai-subagent",
    "x-request-id",
    "x-session-id",
    "x-should-retry",
    "session_id",
    "sec-websocket-extensions",
];
const HEADER_PREFIXES: [&str; 3] = ["x-stainless-", "anthropic-ratelimit-", "x-ratelimit-"];

fn kept_headers(h: &HeaderMap) -> Value {
    let mut out = Map::new();
    for name in h.keys() {
        let n = name.as_str();
        if HEADERS.contains(&n) || HEADER_PREFIXES.iter().any(|p| n.starts_with(p)) {
            let all: Vec<_> = h
                .get_all(name)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .collect();
            out.insert(n.into(), all.join(", ").into());
        }
    }
    Value::Object(out)
}

fn event(
    name: &str,
    ts_ms: i64,
    session: &str,
    attrs: Map<String, Value>,
    resource: &Map<String, Value>,
) -> Event {
    Event {
        id: 0,
        kind: "log".into(),
        name: name.into(),
        ts_ms,
        end_ts_ms: None,
        seq: None,
        time_ns: None,
        session_id: session.into(),
        received_ms: chrono::Utc::now().timestamp_millis(),
        ingest_seq: 0,
        attrs,
        resource: resource.clone(),
        body: None,
        span: None,
        payload: None,
        payload_ref: None,
        summary: None,
    }
}

fn parse(text: String) -> Value {
    serde_json::from_str(&text).unwrap_or(Value::String(text))
}

/// What a summary keeps when no bodies are kept: names, sizes and settings, nothing of what was
/// said, not even hashed.
fn sizes_only(summary: &mut Option<Value>) {
    const KEEP: [&str; 12] = [
        "id",
        "model",
        "max_tokens",
        "stream",
        "n_messages",
        "n_tools",
        "system_chars",
        "thinking",
        "stop_reason",
        "usage",
        "last_user_tool_results",
        "thread",
    ];
    if let Some(Value::Object(o)) = summary {
        o.retain(|k, _| KEEP.contains(&k.as_str()));
    }
}

impl Writer {
    fn new(store: Arc<Store>, dir: Option<PathBuf>, health: Arc<Mutex<Health>>) -> Writer {
        let mut w = Writer {
            store: store.clone(),
            dir,
            health,
            known: Known::default(),
            open: HashMap::new(),
            tools: HashMap::new(),
            gaps: HashMap::new(),
            left_open: vec![],
        };
        store.with_events(|evs| {
            let mut open: HashMap<&str, &Arc<Event>> = HashMap::new();
            for e in evs.iter().filter(|e| is_proxy(e)) {
                w.known.learn(e);
                let of = |k: &str| e.attrs.get(k).and_then(Value::as_str);
                let tool = || Some((e.session_id.clone(), of("tool_use_id")?.to_string()));
                let call = of("request_body_id").unwrap_or("");
                match e.name.as_str() {
                    "api_request_body" => {
                        open.insert(call, e);
                    }
                    "api_request" | "api_error" => {
                        open.remove(call);
                    }
                    TOOL_CALL => {
                        if let Some(k) = tool() {
                            let attrs = e.attrs.clone();
                            w.tools.insert(k, Asked { attrs });
                        }
                    }
                    TOOL_RESULT => {
                        if let Some(k) = tool() {
                            w.tools.remove(&k);
                        }
                    }
                    _ => {}
                }
            }
            // Calls an inspector that was killed never saw the end of.
            for e in open.into_values() {
                let mut attrs = e.attrs.clone();
                let own = ["url", "request_headers", "request_bytes", ASKED];
                attrs.retain(|k, _| !own.contains(&k.as_str()));
                let call = Open {
                    api: Api::Messages,
                    session: e.session_id.clone(),
                    model: attrs.get("model").cloned().unwrap_or_default(),
                    attrs,
                    resource: e.resource.clone(),
                    ts_ms: e.ts_ms,
                    conversation: Conversation::default(),
                    asked: None,
                };
                w.left_open.push(call.never_ended());
            }
        });
        w
    }

    async fn close_left_open(&mut self) {
        let left = std::mem::take(&mut self.left_open);
        if !left.is_empty()
            && let Err(e) = self.store.add(left).await
        {
            eprintln!("warning: proxy: could not mark the calls an earlier run left open: {e}");
        }
    }

    /// Writes a body beside the others; what its event then says of it.
    fn save(&self, id: &str, part: &str, text: &str, e: &mut Event) {
        let Some(dir) = &self.dir else { return };
        let name = format!("{}.{part}.json", id.trim_start_matches("proxy:"));
        match write(dir, &name, text) {
            Ok(()) => e.payload_ref = Some(name),
            Err(err) => {
                self.warn(&err);
                e.attrs.insert(
                    "inspector.body_error".into(),
                    format!("not saved: {err}").into(),
                );
            }
        }
    }

    fn warn(&self, err: &str) {
        eprintln!("warning: proxy: a call goes on, but could not be saved: {err}");
        lock(&self.health).last_error = Some(err.to_string());
    }

    async fn sent(&mut self, s: Sent) {
        lock(&self.health).calls += 1;
        let encoding = session::header(&s.headers, "content-encoding").unwrap_or("");
        let text = s.body.text(encoding);
        let original = text.as_ref().map(|t| parse(t.clone())).unwrap_or_default();
        let body = convert::request(s.api, &original);
        let agent = session::agent(&s.headers, &original);
        let conversation = Conversation::of(&body);
        let (session, source) = agent
            .session
            .map(|id| (id, Source::Agent))
            .or(s.named)
            .or_else(|| self.known.find(&conversation))
            .unwrap_or_else(|| (s.id.replace("proxy:", "proxy-"), Source::New));
        let asked = conversation.asked().map(str::to_string);
        self.known.asked(asked.as_deref(), &session);

        let mut attrs = agent.attrs;
        let mut set = |k: &str, v: Value| attrs.insert(k.to_string(), v);
        set(SOURCE, "proxy".into());
        set(API, s.api.name().into());
        set("inspector.upstream", s.upstream.into());
        set("inspector.transport", s.transport.into());
        set("inspector.session_source", source.name().into());
        set("request_body_id", s.id.clone().into());
        // Codex opens a conversation with a request that asks for no answer.
        if original.get("generate") == Some(&json!(false)) {
            set("query_source", "warmup".into());
        }
        let model = body.get("model").cloned().unwrap_or_default();
        let call = attrs.clone();
        let mut set = |k: &str, v: Value| attrs.insert(k.to_string(), v);
        set("model", model.clone());
        set("url", s.url.into());
        set("request_headers", kept_headers(&s.headers));
        set("request_bytes", s.body.size().into());
        // Whether tool inputs are streamed as they are written, which Claude Code turns off by
        // default for a base URL that is not Anthropic's own.
        if s.api == Api::Messages {
            let eager = |t: &Value| t.get("eager_input_streaming") == Some(&json!(true));
            let tools = body.get("tools").and_then(Value::as_array);
            set(
                "fine_grained_tool_streaming",
                tools.is_some_and(|t| t.iter().any(eager)).into(),
            );
        }
        if let (Some(k), true) = (&asked, self.dir.is_some()) {
            set(ASKED, k.clone().into());
        }
        let mut e = event(
            "api_request_body",
            s.ts_ms,
            &session,
            attrs,
            &agent.resource,
        );
        e.summarize(&body);
        match &text {
            Ok(t) => self.save(&s.id, "request", t, &mut e),
            Err(why) => {
                e.attrs
                    .insert("inspector.body_error".into(), why.clone().into());
            }
        }
        if self.dir.is_none() {
            sizes_only(&mut e.summary);
        }
        let mut events = vec![e];
        if self.dir.is_some() {
            events.extend(self.tool_results(&body, &session, s.ts_ms, &agent.resource));
        }
        let open = Open {
            api: s.api,
            session,
            attrs: call,
            resource: agent.resource,
            ts_ms: s.ts_ms,
            model,
            conversation,
            asked,
        };
        self.add(events, &open).await;
        self.open.insert(s.id, open);
    }

    /// The results a request gives its model of calls it asked for, each told once.
    fn tool_results(
        &mut self,
        body: &Value,
        session: &str,
        ts: i64,
        resource: &Map<String, Value>,
    ) -> Vec<Event> {
        let mut out = vec![];
        let msgs = body.get("messages").and_then(Value::as_array);
        for m in msgs.into_iter().flatten() {
            for b in m
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let Some(id) = b.get("tool_use_id").and_then(Value::as_str) else {
                    continue;
                };
                let Some(asked) = self.tools.remove(&(session.to_string(), id.to_string())) else {
                    continue;
                };
                let text = match b.get("content") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Array(a)) => a
                        .iter()
                        .filter_map(|p| p.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n"),
                    _ => String::new(),
                };
                let mut attrs = asked.attrs;
                let error = b.get("is_error") == Some(&json!(true));
                let code = exit_code(&text);
                let failed = error || code.is_some_and(|c| c != 0);
                attrs.insert("success".into(), (!failed).into());
                attrs.insert(
                    "outcome".into(),
                    if error { "error" } else { "returned" }.into(),
                );
                attrs.insert("tool_result_size_bytes".into(), text.len().into());
                if let Some(c) = code {
                    attrs.insert("exit_code".into(), c.into());
                }
                if error {
                    attrs.insert(
                        "error".into(),
                        text.chars().take(2000).collect::<String>().into(),
                    );
                } else if failed {
                    attrs.insert(
                        "error".into(),
                        format!("exit code {}", code.unwrap_or(1)).into(),
                    );
                }
                out.push(event(TOOL_RESULT, ts, session, attrs, resource));
            }
        }
        out
    }

    async fn ended(&mut self, end: Ended) {
        let Some(open) = self.open.remove(&end.id) else {
            return;
        };
        let encoding = session::header(&end.headers, "content-encoding").unwrap_or("");
        let text = end.body.text(encoding);
        let original = text.as_ref().map(|t| parse(t.clone())).unwrap_or_default();
        let known = text.is_ok() && end.body.size() > 0;
        let said = if known {
            convert::outcome(open.api, &original)
        } else {
            Outcome::default()
        };
        let refused = end.status.filter(|s| *s >= 400);
        // A model's answer is never empty. (A redirect's may be: it is no answer.)
        let empty = end.body.size() == 0 && end.status.is_some_and(|s| (200..300).contains(&s));
        // An agent may go away once it read the last event, and a provider may hang up then.
        let (ending, detail) = match end.how {
            How::Unreachable(e) => ("unreachable", Some(e)),
            _ if refused.is_some() => ("http_error", None),
            _ if said.error.is_some() => ("error", None),
            _ if said.ended => ("complete", None),
            How::Whole if empty => ("cut_off", Some("the answer was empty".into())),
            // What passed could not be read, or was not kept: only that it passed is known.
            How::Whole if !known => ("complete", None),
            How::Whole => (
                "cut_off",
                Some("the answer ended before its last event".into()),
            ),
            How::Broken(e) => ("cut_off", Some(e)),
            How::Left => ("cancelled", None),
            How::Unknown(e) => ("unknown", Some(e)),
        };
        let body = convert::response(open.api, &original);
        let mut attrs = open.attrs.clone();
        let request_id = ["request-id", "x-request-id"]
            .iter()
            .find_map(|h| session::header(&end.headers, h))
            .filter(|_| attrs["inspector.transport"] == "http")
            .unwrap_or(&end.id)
            .to_string();
        attrs.insert("request_id".into(), request_id.into());
        let mut events = vec![];
        let mut answered = None;
        let mut model = open.model.clone();
        let failed = matches!(ending, "unreachable" | "http_error");
        let mut tools = vec![];
        if !failed && end.body.size() > 0 {
            let mut e = event(
                "api_response_body",
                end.ts_ms,
                &open.session,
                attrs.clone(),
                &open.resource,
            );
            e.summarize(&body);
            match &text {
                Ok(t) => self.save(&end.id, "response", t, &mut e),
                Err(why) => {
                    e.attrs
                        .insert("inspector.body_error".into(), why.clone().into());
                }
            }
            if let Some(m) = e
                .summary
                .as_ref()
                .and_then(|s| s.get("model"))
                .filter(|m| m.is_string())
            {
                model = m.clone();
            }
            let message = match &body {
                Value::String(s) => crate::model::rebuild_sse(s).map(|r| r.msg),
                b => Some(b.clone()),
            }
            .unwrap_or_default();
            if ending == "complete" {
                answered = open.conversation.answered(&message);
            }
            if self.dir.is_some() {
                tools = self.tool_calls(&message, &attrs, &open, end.ts_ms);
                for (k, v) in [(ASKED, &open.asked), (ANSWERED, &answered)] {
                    if let Some(v) = v {
                        e.attrs.insert(k.into(), v.clone().into());
                    }
                }
            } else {
                sizes_only(&mut e.summary);
            }
            let id = message.get("id").and_then(Value::as_str);
            if ending == "complete" {
                self.known.answered(
                    open.asked.as_deref(),
                    answered.as_deref(),
                    id,
                    &open.session,
                );
            }
            events.push(e);
        }

        let error = matches!(ending, "unreachable" | "http_error" | "error");
        let mut set = |k: &str, v: Value| attrs.insert(k.to_string(), v);
        set("model", model);
        set("inspector.ending", ending.into());
        if let Some(d) = &detail {
            set("inspector.ending_detail", d.clone().into());
        }
        set("duration_ms", (end.ts_ms - open.ts_ms).into());
        if let Some(t) = end.first_byte_ms {
            set("first_byte_ms", (t - open.ts_ms).into());
        }
        if let Some(s) = end.status {
            set("status_code", s.into());
        }
        set("response_bytes", end.body.size().into());
        set("response_headers", kept_headers(&end.headers));
        let n = |k: &str| said.usage.get(k).filter(|v| v.is_number()).cloned();
        for (k, of) in [
            ("input_tokens", "input_tokens"),
            ("output_tokens", "output_tokens"),
            ("cache_read_tokens", "cache_read_input_tokens"),
            ("cache_creation_tokens", "cache_creation_input_tokens"),
        ] {
            if let Some(v) = n(of) {
                set(k, v);
            }
        }
        if error {
            let what = match (&said.error, &detail) {
                (Some((kind, msg)), _) if self.dir.is_some() && !msg.is_empty() => {
                    format!("{kind}: {msg}")
                }
                (Some((kind, _)), _) => kind.clone(),
                (None, d) => d.clone().unwrap_or_else(|| "error".into()),
            };
            set("error", what.chars().take(2000).collect::<String>().into());
        } else if ending == "cancelled" {
            set("request_status", "cancelled".into());
        } else if ending == "cut_off" {
            set("request_status", "failed".into());
        }
        let name = if error { "api_error" } else { "api_request" };
        let mut e = event(name, end.ts_ms, &open.session, attrs, &open.resource);
        if failed
            && let Ok(t) = &text
            && !t.is_empty()
        {
            self.save(&end.id, "response", t, &mut e);
        }
        events.push(e);
        events.extend(tools);
        self.add(events, &open).await;
    }

    /// The tool calls a response asks for. One cut off before its input ended is none.
    fn tool_calls(
        &mut self,
        message: &Value,
        call: &Map<String, Value>,
        open: &Open,
        ts: i64,
    ) -> Vec<Event> {
        let mut out = vec![];
        for b in message
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let of = |k: &str| b.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
            let (Some("tool_use"), Some(id), Some(name), Some(input)) =
                (of("type"), of("id"), of("name"), b.get("input"))
            else {
                continue;
            };
            let mut attrs = call.clone();
            attrs.insert("tool_use_id".into(), id.into());
            attrs.insert("tool_name".into(), name.into());
            attrs.insert("tool_input".into(), input.to_string().into());
            if self.tools.len() >= MAX_TOOLS {
                self.tools.clear();
            }
            let key = (open.session.clone(), id.to_string());
            self.tools.insert(
                key,
                Asked {
                    attrs: attrs.clone(),
                },
            );
            out.push(event(TOOL_CALL, ts, &open.session, attrs, &open.resource));
        }
        out
    }

    /// Says that calls of a connection are missing.
    async fn missed(&mut self, headers: &HeaderMap, why: String) {
        self.warn(&why);
        let agent = session::agent(headers, &Value::Null);
        let Some(session) = agent.session else { return };
        let mut attrs = agent.attrs;
        attrs.insert(SOURCE.into(), "proxy".into());
        attrs.insert("error".into(), why.into());
        let now = chrono::Utc::now().timestamp_millis();
        let _ = self
            .store
            .add(vec![event(GAP, now, &session, attrs, &agent.resource)])
            .await;
    }

    async fn add(&mut self, events: Vec<Event>, call: &Open) {
        if let Err(err) = self.store.add(events).await {
            self.warn(&err);
            lock(&self.health).unsaved += 1;
            let g = self
                .gaps
                .entry(call.session.clone())
                .or_insert_with(|| Gap {
                    calls: 0,
                    since: chrono::Utc::now().timestamp_millis(),
                    error: String::new(),
                    attrs: Map::from_iter([(SOURCE.to_string(), json!("proxy"))]),
                    resource: call.resource.clone(),
                });
            g.calls += 1;
            g.error = err;
            return;
        }
        // Saving works (again): say what is missing.
        for (session, g) in std::mem::take(&mut self.gaps) {
            let mut attrs = g.attrs.clone();
            attrs.insert("unsaved_records".into(), g.calls.into());
            attrs.insert("error".into(), g.error.clone().into());
            let mut e = event(GAP, g.since, &session, attrs, &g.resource);
            e.end_ts_ms = Some(chrono::Utc::now().timestamp_millis());
            if self.store.add(vec![e]).await.is_err() {
                self.gaps.insert(session, g);
            }
        }
    }
}

/// The exit code a command's result starts with or reports, as Claude Code and Codex word it.
fn exit_code(text: &str) -> Option<i64> {
    let after = |p: &str| {
        let rest = &text[text.find(p)? + p.len()..];
        let end = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '-'))
            .unwrap_or(rest.len());
        rest[..end].parse().ok()
    };
    if text.starts_with("Exit code ") {
        return after("Exit code ");
    }
    after("Process exited with code ")
}

fn write(dir: &Path, name: &str, text: &str) -> Result<(), String> {
    let path = dir.join(name);
    let done = std::fs::create_dir_all(dir).and_then(|()| std::fs::write(&path, text));
    done.map_err(|e| {
        // Part of it may be there: a body is whole or missing.
        let _ = std::fs::remove_file(&path);
        format!("{}: {e}", path.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copied(waiting: &Arc<AtomicUsize>, sizes: &[usize]) -> Copied {
        let mut c = Copied::new(waiting);
        for n in sizes {
            c.push(&Bytes::from(vec![b'a'; *n]));
        }
        c
    }

    #[test]
    fn a_copy_that_grows_too_large_is_given_up_and_its_memory_let_go() {
        let waiting = Arc::new(AtomicUsize::new(0));
        let small = copied(&waiting, &[3, 4]);
        assert_eq!(small.text("").unwrap(), "aaaaaaa");
        assert_eq!(waiting.load(Ordering::Relaxed), 7);
        let large = copied(&waiting, &[MAX_COPY, 1, 1]);
        assert_eq!(large.size(), MAX_COPY + 2, "its size is still counted");
        assert_eq!(large.text("").unwrap_err(), "larger than 64 MiB");
        assert_eq!(waiting.load(Ordering::Relaxed), 7);
        drop((small, large));
        assert_eq!(waiting.load(Ordering::Relaxed), 0);
        // Many at once, each small enough, wait for the disk.
        waiting.store(MAX_WAITING, Ordering::Relaxed);
        let late = copied(&waiting, &[1]);
        assert!(late.text("").unwrap_err().contains("fell too far behind"));
        assert_eq!(waiting.load(Ordering::Relaxed), MAX_WAITING);
    }

    #[test]
    fn a_body_that_is_no_utf_8_is_kept_readable() {
        let mut c = Copied::new(&Arc::default());
        c.push(&Bytes::from_static(b"a\xffb"));
        assert_eq!(c.text("").unwrap(), "a\u{fffd}b");
    }

    #[test]
    fn an_exit_code_is_read_only_where_an_agent_puts_it() {
        for (text, code) in [
            ("Exit code 127\nnot found", Some(127)),
            ("Output:\nProcess exited with code -1", Some(-1)),
            ("the docs say Exit code 1 is bad", None),
            ("Exit code unknown", None),
            ("", None),
        ] {
            assert_eq!(exit_code(text), code, "{text:?}");
        }
    }

    #[test]
    fn only_listed_headers_are_kept() {
        let mut h = HeaderMap::new();
        for (k, v) in [
            ("anthropic-beta", "a"),
            ("x-stainless-lang", "js"),
            ("authorization", "Bearer s"),
            ("x-api-key", "s"),
            ("cookie", "s"),
            ("set-cookie", "s"),
            ("chatgpt-account-id", "s"),
            ("openai-organization", "s"),
            ("anthropic-organization-id", "s"),
            ("proxy-authorization", "s"),
            ("x-unknown", "s"),
        ] {
            h.append(k, v.parse().unwrap());
        }
        h.append("anthropic-beta", "b".parse().unwrap());
        assert_eq!(
            kept_headers(&h),
            json!({"anthropic-beta": "a, b", "x-stainless-lang": "js"})
        );
    }
}
