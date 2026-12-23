//! Which session a relayed call belongs to, and which agent made it.
//!
//! In order: an id the agent sends (Claude Code's session, Codex's thread: the ids their telemetry
//! uses, so both records meet), the name you gave (`x-inspector-session`, or `/s/<name>/` in the
//! base URL), the captured response the request names, then the conversation it repeats. The last
//! is inferred, and says so.

use crate::model::{Event, UNKNOWN_SESSION, fnv64};
use axum::http::HeaderMap;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// The longest session name taken from a request.
const MAX_NAME: usize = 200;
/// Conversations and responses remembered; past it the index starts over.
const MAX_KNOWN: usize = 200_000;

/// A name a request may give its session.
pub fn session_name(s: &str) -> Option<String> {
    let s = s.trim();
    let ok = !s.is_empty()
        && s.len() <= MAX_NAME
        && s != UNKNOWN_SESSION
        && !s.chars().any(char::is_control);
    ok.then(|| s.to_string())
}

/// What a request says of its agent.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Agent {
    /// The session its telemetry names too.
    pub session: Option<String>,
    /// Attributes named as its telemetry names them (`agent_id`, `conversation.id`, …).
    pub attrs: Map<String, Value>,
    /// `service.name` and `service.version` of an agent known by what it sends, and the
    /// User-Agent of any.
    pub resource: Map<String, Value>,
}

pub fn header<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub fn agent(headers: &HeaderMap, body: &Value) -> Agent {
    let mut a = Agent::default();
    let ua = header(headers, "user-agent").unwrap_or("");
    if !ua.is_empty() {
        a.resource.insert("user_agent.original".into(), ua.into());
    }
    let version = |ua: &str| -> Option<String> {
        let v = ua.split_once('/')?.1;
        let v = v.split([' ', '(']).next()?;
        (!v.is_empty()).then(|| v.to_string())
    };
    let named = |a: &mut Agent, name: &str, version: Option<String>| {
        a.resource.insert("service.name".into(), name.into());
        if let Some(v) = version {
            a.resource.insert("service.version".into(), v.into());
        }
    };
    let mut set = |k: &str, v: Option<&str>| {
        if let Some(v) = v.filter(|v| !v.is_empty()) {
            a.attrs.insert(k.into(), v.into());
        }
    };
    let meta = |k: &str| {
        body.pointer("/client_metadata")
            .and_then(|m| m.get(k))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    };
    let originator = meta("originator").or_else(|| header(headers, "originator"));

    // Claude Code (headers seen in 2.1.356).
    if ua.starts_with("claude-cli/") || headers.contains_key("x-claude-code-session-id") {
        for (k, h) in [
            ("agent_id", "x-claude-code-agent-id"),
            ("parent_agent_id", "x-claude-code-parent-agent-id"),
            ("agent.name", "x-claude-code-agent-type"),
            ("prompt.id", "x-claude-code-prompt-id"),
        ] {
            set(k, header(headers, h));
        }
        let of_body = || {
            let id = body.pointer("/metadata/user_id")?.as_str()?;
            match serde_json::from_str::<Value>(id) {
                Ok(v) => v.get("session_id")?.as_str().map(str::to_string),
                Err(_) => id.rsplit_once("_session_").map(|x| x.1.to_string()),
            }
        };
        a.session = header(headers, "x-claude-code-session-id")
            .map(str::to_string)
            .or_else(of_body)
            .and_then(|s| session_name(&s));
        named(&mut a, "claude-code", version(ua));
        return a;
    }
    // Codex (headers and `client_metadata` seen in 0.179.0). A WebSocket serves many requests, so
    // what a request itself says goes before the headers it was opened with.
    if originator.is_some_and(|o| o.to_ascii_lowercase().starts_with("codex"))
        || ua.to_ascii_lowercase().starts_with("codex")
    {
        let turn: Value = meta("x-codex-turn-metadata")
            .or_else(|| header(headers, "x-codex-turn-metadata"))
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let of_turn = |k: &str| turn.get(k).and_then(Value::as_str);
        let thread = meta("thread_id")
            .or_else(|| header(headers, "thread-id"))
            .or_else(|| of_turn("thread_id"));
        let root = meta("session_id")
            .or_else(|| header(headers, "session-id"))
            .or_else(|| of_turn("session_id"));
        // Each subagent runs in a thread of its own: the one that started it, else the root.
        let parent = of_turn("parent_thread_id")
            .or_else(|| header(headers, "x-codex-parent-thread-id"))
            .or(root)
            .filter(|p| Some(*p) != thread);
        set("conversation.id", thread);
        if thread.is_some() {
            set("parent.conversation.id", parent);
        }
        set("agent_name", of_turn("agent_name"));
        // The very time the request's own event carries (codex.websocket_request).
        let start = meta("x-codex-ws-stream-request-start-ms").and_then(|s| s.parse::<i64>().ok());
        if let Some(s) = start {
            a.attrs.insert("inspector.agent_start_ms".into(), s.into());
        }
        a.session = thread.or(root).and_then(session_name);
        let v = header(headers, "version").map(str::to_string);
        let name = originator.unwrap_or("codex");
        named(&mut a, name, v.or_else(|| version(ua)));
        return a;
    }
    a.session = ["x-session-id", "session-id", "session_id"]
        .iter()
        .find_map(|h| header(headers, h))
        .and_then(session_name);
    a
}

/// How a call's session was found, as its events say (`inspector.session_source`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Agent,
    Header,
    Path,
    /// It names a captured response as the one it builds on.
    Response,
    /// Inferred: it repeats a captured conversation and goes on from there.
    History,
    /// Nothing tells: the first call of a session of its own.
    New,
}

impl Source {
    pub fn name(self) -> &'static str {
        match self {
            Source::Agent => "agent",
            Source::Header => "header",
            Source::Path => "path",
            Source::Response => "response",
            Source::History => "history",
            Source::New => "new",
        }
    }
}

/// What tells a message again when a later request repeats it: its role, texts and the ids of its
/// tool calls and results. Thinking is left out, as many agents don't send it back.
fn identity(m: &Value) -> Option<String> {
    let role = m.get("role").and_then(Value::as_str).unwrap_or("");
    let one;
    let blocks: &[Value] = match m.get("content") {
        Some(Value::Array(a)) => a,
        Some(t @ Value::String(_)) => {
            one = [json!({"type": "text", "text": t})];
            &one
        }
        _ => &[],
    };
    let mut out = String::new();
    for b in blocks {
        let of = |k: &str| b.get(k).and_then(Value::as_str).unwrap_or("");
        let part = match of("type") {
            "text" => of("text").trim(),
            "tool_use" => of("id"),
            "tool_result" => of("tool_use_id"),
            _ => continue,
        };
        if !part.is_empty() {
            out.push_str(of("type"));
            out.push('\0');
            out.push_str(part);
            out.push('\0');
        }
    }
    (!out.is_empty()).then(|| format!("{role}\0{out}"))
}

/// The key of a conversation: `before`, the key of what came before, and one message more.
fn chain(before: &str, id: &str) -> String {
    fnv64(format!("{before}\0{id}").as_bytes())
}

/// The conversations and responses captured, by which later requests are placed.
#[derive(Default)]
pub struct Known {
    /// A conversation up to an answer of its model, by its key.
    answered: HashMap<String, String>,
    /// A conversation as a request sent it, and whether that call was answered.
    asked: HashMap<String, (String, bool)>,
    /// Response ids.
    responses: HashMap<String, String>,
}

/// A request's conversation, for `Known`.
#[derive(Debug, Default)]
pub struct Conversation {
    /// The key after each message, and whether the next one is the model's.
    keys: Vec<(String, bool)>,
    previous: Option<String>,
}

impl Conversation {
    /// Of a request in the inspector's format.
    pub fn of(request: &Value) -> Conversation {
        let none = vec![];
        let msgs = request.get("messages").and_then(Value::as_array);
        let ids: Vec<(bool, String)> = msgs
            .unwrap_or(&none)
            .iter()
            .filter_map(|m| {
                let model = m.get("role").and_then(Value::as_str) == Some("assistant");
                Some((model, identity(m)?))
            })
            .collect();
        let mut at = String::new();
        let mut keys = vec![];
        for (i, (_, id)) in ids.iter().enumerate() {
            at = chain(&at, id);
            keys.push((at.clone(), ids.get(i + 1).is_some_and(|n| n.0)));
        }
        let previous = request.pointer("/thread/previous_message_id");
        Conversation {
            keys,
            previous: previous.and_then(Value::as_str).map(str::to_string),
        }
    }
    /// The key of the whole conversation.
    pub fn asked(&self) -> Option<&str> {
        self.keys.last().map(|k| k.0.as_str())
    }
    /// Its key once its model answered with `response`. None for a request that continues a
    /// thread: it holds only a part of its conversation.
    pub fn answered(&self, response: &Value) -> Option<String> {
        if self.previous.is_some() {
            return None;
        }
        let m = json!({"role": "assistant", "content": response.get("content")?});
        Some(chain(self.asked()?, &identity(&m)?))
    }
}

impl Known {
    /// The session of a conversation that names none, and how it was told.
    pub fn find(&self, c: &Conversation) -> Option<(String, Source)> {
        if let Some(p) = &c.previous {
            // Without that response, what it sends is a part that tells nothing of the rest.
            return Some((self.responses.get(p)?.clone(), Source::Response));
        }
        let whole = c.keys.len();
        c.keys
            .iter()
            .enumerate()
            .rev()
            .find_map(|(i, (key, model_next))| {
                let found = self.answered.get(key).or_else(|| {
                    let (s, answered) = self.asked.get(key)?;
                    // The same request again is a retry only of one with no answer: two sessions may
                    // open with the same words. One that goes on after the model's turn is the same
                    // conversation, its answer sent back changed.
                    (!answered || (i + 1 < whole && *model_next)).then_some(s)
                });
                found.map(|s| (s.clone(), Source::History))
            })
    }

    pub fn asked(&mut self, key: Option<&str>, session: &str) {
        if let Some(k) = key {
            room(&mut self.asked);
            self.asked
                .insert(k.to_string(), (session.to_string(), false));
        }
    }

    pub fn answered(
        &mut self,
        asked: Option<&str>,
        answered: Option<&str>,
        response: Option<&str>,
        session: &str,
    ) {
        if let Some(a) = asked.and_then(|k| self.asked.get_mut(k)) {
            a.1 = true;
        }
        if let Some(k) = answered {
            room(&mut self.answered);
            self.answered.insert(k.to_string(), session.to_string());
        }
        if let Some(r) = response {
            room(&mut self.responses);
            self.responses.insert(r.to_string(), session.to_string());
        }
    }

    /// Learns from a stored event, after a restart.
    pub fn learn(&mut self, e: &Event) {
        let of = |k: &str| e.attrs.get(k).and_then(Value::as_str);
        if e.name == "api_request_body" {
            self.asked(of(ASKED), &e.session_id);
        } else if e.name == "api_response_body" {
            let id = e.summary.as_ref().and_then(|s| s.get("id")?.as_str());
            self.answered(of(ASKED), of(ANSWERED), id, &e.session_id);
        }
    }
}

/// Attributes that keep a conversation's keys, so sessions go on after a restart.
pub const ASKED: &str = "inspector.asked";
pub const ANSWERED: &str = "inspector.answered";

fn room<T>(m: &mut HashMap<String, T>) {
    if m.len() >= MAX_KNOWN {
        m.clear();
    }
}

/// Whether an event is of a relayed Codex call: it names its thread, and the one that started it,
/// as Codex's own events do.
pub fn is_codex_call(e: &Event) -> bool {
    super::is_proxy(e) && e.attrs.contains_key("conversation.id")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(h: &[(&'static str, &str)]) -> HeaderMap {
        h.iter()
            .map(|(k, v)| (k.parse().unwrap(), v.parse().unwrap()))
            .collect()
    }
    fn name<'a>(a: &'a Agent, k: &str) -> Option<&'a str> {
        a.resource.get(k).and_then(Value::as_str)
    }

    #[test]
    fn claude_code_is_known_by_its_headers_or_else_its_body() {
        let a = agent(
            &headers(&[
                ("user-agent", "claude-cli/2.1.356 (external, cli)"),
                ("x-claude-code-session-id", "s1"),
                ("x-claude-code-agent-id", "a1"),
                ("x-claude-code-parent-agent-id", "a0"),
            ]),
            &json!({}),
        );
        assert_eq!(a.session.as_deref(), Some("s1"));
        assert_eq!(
            (&a.attrs["agent_id"], &a.attrs["parent_agent_id"]),
            (&json!("a1"), &json!("a0"))
        );
        assert_eq!(
            (name(&a, "service.name"), name(&a, "service.version")),
            (Some("claude-code"), Some("2.1.356"))
        );
        // Both forms of the id in the body.
        let ua = headers(&[("user-agent", "claude-cli/2.0.1")]);
        for id in ["{\"session_id\":\"s2\"}", "user_x_account_y_session_s2"] {
            let a = agent(&ua, &json!({"metadata": {"user_id": id}}));
            assert_eq!(a.session.as_deref(), Some("s2"), "{id}");
        }
        assert_eq!(agent(&ua, &json!({})).session, None);
    }

    #[test]
    fn codex_is_known_by_its_request_before_the_headers_of_its_connection() {
        let turn =
            json!({"thread_id": "child", "parent_thread_id": "root", "agent_name": "/scout"})
                .to_string();
        let h = headers(&[
            ("originator", "codex_exec"),
            ("thread-id", "root"),
            ("version", "0.179.0"),
        ]);
        let a = agent(
            &h,
            &json!({"client_metadata": {"thread_id": "child", "session_id": "root", "x-codex-turn-metadata": turn, "x-codex-ws-stream-request-start-ms": "77"}}),
        );
        assert_eq!(a.session.as_deref(), Some("child"));
        assert_eq!(
            (
                &a.attrs["conversation.id"],
                &a.attrs["parent.conversation.id"],
                &a.attrs["agent_name"],
                &a.attrs["inspector.agent_start_ms"]
            ),
            (
                &json!("child"),
                &json!("root"),
                &json!("/scout"),
                &json!(77)
            )
        );
        assert_eq!(
            (name(&a, "service.name"), name(&a, "service.version")),
            (Some("codex_exec"), Some("0.179.0"))
        );
        // Its main thread has no parent.
        let a = agent(
            &h,
            &json!({"client_metadata": {"thread_id": "root", "session_id": "root"}}),
        );
        assert!(!a.attrs.contains_key("parent.conversation.id"));
        let a = agent(
            &headers(&[
                ("user-agent", "codex_cli_rs/0.170.0 (mac)"),
                ("thread-id", "t"),
            ]),
            &json!({}),
        );
        assert_eq!(
            (a.session.as_deref(), name(&a, "service.version")),
            (Some("t"), Some("0.170.0"))
        );
        // One that names its thread only in what it says of the turn.
        let a = agent(
            &headers(&[
                ("originator", "codex_exec"),
                (
                    "x-codex-turn-metadata",
                    r#"{"thread_id": "kid", "session_id": "top"}"#,
                ),
            ]),
            &json!({}),
        );
        assert_eq!(a.session.as_deref(), Some("kid"));
        assert_eq!(a.attrs["parent.conversation.id"], "top");
    }

    #[test]
    fn another_agent_is_not_guessed() {
        let a = agent(
            &headers(&[
                ("user-agent", "OpenAI/Python 2.1"),
                ("x-session-id", " run 1 "),
            ]),
            &json!({}),
        );
        assert_eq!(
            (a.session.as_deref(), name(&a, "service.name")),
            (Some("run 1"), None)
        );
        assert_eq!(name(&a, "user_agent.original"), Some("OpenAI/Python 2.1"));
        for bad in ["", "  ", "a\nb", UNKNOWN_SESSION, &"x".repeat(MAX_NAME + 1)] {
            assert_eq!(session_name(bad), None, "{bad:?}");
        }
    }

    fn user(t: &str) -> Value {
        json!({"role": "user", "content": t})
    }
    fn conv(m: &[Value]) -> Conversation {
        Conversation::of(&json!({"messages": m}))
    }
    fn call(k: &mut Known, c: &Conversation, answer: Option<&Value>, session: &str) {
        k.asked(c.asked(), session);
        if let Some(a) = answer {
            k.answered(
                c.asked(),
                c.answered(a).as_deref(),
                a["id"].as_str(),
                session,
            );
        }
    }

    #[test]
    fn a_conversation_goes_on_in_the_session_that_holds_its_longest_start() {
        let mut k = Known::default();
        let hi = json!({"id": "m1", "content": [{"type": "thinking", "thinking": "…"}, {"type": "text", "text": "Hi"}]});
        let q = conv(&[user("hello")]);
        assert_eq!(k.find(&q), None);
        call(&mut k, &q, Some(&hi), "a");
        // Sent back without its thinking, in another spelling of the same content.
        let next = conv(&[
            user("hello"),
            json!({"role": "assistant", "content": "Hi "}),
            user("more"),
        ]);
        assert_eq!(k.find(&next), Some(("a".into(), Source::History)));
        // Changed on its way, it still follows the model's turn.
        let changed = conv(&[
            user("hello"),
            json!({"role": "assistant", "content": "Hi, cut"}),
            user("more"),
        ]);
        assert_eq!(k.find(&changed), Some(("a".into(), Source::History)));
        // The same opening words again are another session, unless the first got no answer.
        assert_eq!(k.find(&conv(&[user("hello")])), None);
        call(&mut k, &conv(&[user("lost")]), None, "b");
        assert_eq!(
            k.find(&conv(&[user("lost")])),
            Some(("b".into(), Source::History))
        );
        // Two messages of yours in a row are no answer of a model.
        assert_eq!(k.find(&conv(&[user("hello"), user("x")])), None);
        // A branch goes with the session that has more of it.
        call(
            &mut k,
            &next,
            Some(&json!({"id": "m2", "content": [{"type": "text", "text": "Two"}]})),
            "c",
        );
        let on = conv(&[
            user("hello"),
            json!({"role": "assistant", "content": "Hi"}),
            user("more"),
            json!({"role": "assistant", "content": "Two"}),
            user("x"),
        ]);
        assert_eq!(k.find(&on), Some(("c".into(), Source::History)));
    }

    #[test]
    fn a_request_that_names_a_response_goes_with_it_or_with_nothing() {
        let mut k = Known::default();
        call(
            &mut k,
            &conv(&[user("hello")]),
            Some(&json!({"id": "r1", "content": []})),
            "a",
        );
        let go_on = |id: &str| {
            Conversation::of(
                &json!({"messages": [user("hello")], "thread": {"previous_message_id": id}}),
            )
        };
        assert_eq!(k.find(&go_on("r1")), Some(("a".into(), Source::Response)));
        assert_eq!(k.find(&go_on("r9")), None);
        assert_eq!(
            go_on("r1").answered(&json!({"content": [{"type": "text", "text": "x"}]})),
            None
        );
    }

    #[test]
    fn a_message_with_nothing_to_tell_it_by_is_none() {
        for m in [
            json!({"role": "user"}),
            json!({"role": "user", "content": " "}),
            json!({"role": "assistant", "content": [{"type": "thinking", "thinking": "x"}]}),
        ] {
            assert_eq!(identity(&m), None, "{m}");
        }
    }

    #[test]
    fn what_is_known_starts_over_when_there_is_too_much_of_it() {
        let mut m: HashMap<String, u8> = (0..MAX_KNOWN).map(|i| (i.to_string(), 0)).collect();
        room(&mut m);
        assert!(m.is_empty());
    }
}
