//! Proxy mode (`--proxy`): agents send their model calls here, and each is passed on to its
//! provider unchanged while a copy is recorded. It only observes: a call goes on when it can't be
//! recorded.
//!
//! - `relay` takes the requests and passes them on, to the upstreams fixed at startup only.
//! - `record` stores a copy of each call as events the inspector already reads (`api_request_body`,
//!   `api_response_body`, `api_request`, `api_error`), marked `inspector.source = "proxy"`, with the
//!   bodies in `<data-dir>/proxy-bodies/`.
//! - `convert` puts OpenAI's bodies in the shape of Anthropic's when they are read.
//! - `session` finds the session of a call.
//! - `ws` reads the messages of a relayed WebSocket, `decode` compressed bodies.
//!
//! An agent's telemetry of the same call is stored beside these events. assets/proxy.js joins the
//! two when they are read, whichever came first.

pub mod convert;
pub mod decode;
pub mod record;
pub mod relay;
pub mod session;
pub mod ws;

use crate::bodies::{Dirs, full_payload};
use crate::model::{Event, rebuild_sse};
use crate::store::Store;
use convert::Api;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

pub const SOURCE: &str = "inspector.source";
pub const API: &str = "inspector.api";
/// The tool calls and results the bodies of a session tell, for one whose agent logs none. They
/// have names of their own: they are the agent's report to its model, no record of a run, so what
/// reads tool events to learn what ran never takes them for it.
pub const TOOL_CALL: &str = "proxy_tool_call";
pub const TOOL_RESULT: &str = "proxy_tool_result";
/// Calls that could not be saved.
pub const GAP: &str = "proxy_gap";

/// Whether the proxy recorded an event.
pub fn is_proxy(e: &Event) -> bool {
    e.attrs.get(SOURCE).and_then(Value::as_str) == Some("proxy")
}

/// A relayed body in the inspector's format; any other event's body as it is.
pub fn canonical(e: &Event, body: Value) -> Value {
    let api = e.attrs.get(API).and_then(Value::as_str).and_then(Api::of);
    match api.filter(|_| is_proxy(e)) {
        Some(api) if e.name == "api_request_body" => convert::request(api, &body),
        Some(api) if e.name == "api_response_body" => convert::response(api, &body),
        _ => body,
    }
}

/// `--convert-stdin`: reads `[stored events, bodies inline as payload]` and writes `{id: body}`
/// for those the inspector reads in another format than their own.
pub fn convert_stdin(input: &str) -> Result<Value, String> {
    let evs: Vec<Event> =
        serde_json::from_str(input).map_err(|e| format!("input is not a list of events: {e}"))?;
    let mut out = Map::new();
    for mut e in evs {
        let Some(p) = e.payload.take() else { continue };
        let c = canonical(&e, p.clone());
        if c != p {
            out.insert(e.id.to_string(), c);
        }
    }
    Ok(out.into())
}

/// Most requests read, and most bytes of messages sent, to rebuild an earlier conversation.
const MAX_EARLIER: usize = 1000;
const MAX_EARLIER_BYTES: usize = 32 << 20;

/// What a relayed request leaves out: one that names the response it goes on from sends only what
/// is new. `{"messages": [...], "missing": id?}`, read from the captured calls before it;
/// `missing` names the response where the captured ones end. None for a request that sends its
/// whole conversation.
pub async fn earlier_messages(e: &Event, store: &Store, dirs: &Dirs) -> Option<Value> {
    if !is_proxy(e) || e.name != "api_request_body" {
        return None;
    }
    let previous = |body: &Value| {
        let p = body.pointer("/thread/previous_message_id")?;
        p.as_str().map(str::to_string)
    };
    let mut next = Some(previous(e.payload.as_ref()?)?);
    // The session's calls: each request by its call, each response by its id.
    let (mut requests, mut responses) = (HashMap::new(), HashMap::new());
    store.with_events(|evs| {
        for x in evs
            .iter()
            .filter(|x| is_proxy(x) && x.session_id == e.session_id)
        {
            let call = x.attrs.get("request_body_id").and_then(Value::as_str);
            match (x.name.as_str(), call) {
                ("api_request_body", Some(c)) => {
                    requests.insert(c.to_string(), x.clone());
                }
                ("api_response_body", Some(_)) => {
                    let id = x.summary.as_ref().and_then(|s| s.get("id")?.as_str());
                    if let Some(id) = id {
                        responses.entry(id.to_string()).or_insert_with(|| x.clone());
                    }
                }
                _ => {}
            }
        }
    });
    let read = async |x: &Arc<Event>| full_payload(x.clone(), dirs.of(x).to_path_buf()).await;
    let mut turns: Vec<Vec<Value>> = vec![];
    let mut size = 0;
    while let Some(id) = &next {
        // Each response is gone through once, whatever the bodies claim.
        let Some(resp) = responses.remove(id) else {
            break;
        };
        let call = resp.attrs.get("request_body_id").and_then(Value::as_str);
        let Some(req) = call.and_then(|c| requests.get(c)) else {
            break;
        };
        let (Some(q), Some(r)) = (read(req).await, read(&resp).await) else {
            break;
        };
        let r = match r {
            Value::String(s) => rebuild_sse(&s).map(|x| x.msg).unwrap_or_default(),
            r => r,
        };
        let mut turn: Vec<Value> = q
            .get("messages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(c) = r
            .get("content")
            .filter(|c| c.as_array().is_some_and(|c| !c.is_empty()))
        {
            turn.push(json!({"role": "assistant", "content": c}));
        }
        size += turn.iter().map(|m| m.to_string().len()).sum::<usize>();
        if turns.len() == MAX_EARLIER || size > MAX_EARLIER_BYTES {
            break;
        }
        turns.push(turn);
        next = previous(&q);
    }
    turns.reverse();
    Some(json!({"messages": turns.concat(), "missing": next}))
}
