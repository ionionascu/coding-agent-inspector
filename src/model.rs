//! The normalized event model stored on disk and sent to the browser, plus
//! summaries of raw Anthropic API request/response bodies.

use crate::otlp::{RawLog, RawSpan};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    #[serde(default)]
    pub id: u64,
    /// "log" (an OTel event) or "span".
    pub kind: String,
    /// Short event name (e.g. "api_request") or span name (e.g. "claude_code.llm_request").
    pub name: String,
    pub ts_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ts_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    /// When the exporter says a log record happened, in nanoseconds (its time, else its observed
    /// time). Identifies a record that has no `event.sequence` (Codex logs) for de-duplication.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_ns: Option<u64>,
    pub session_id: String,
    pub received_ms: i64,
    /// The order the store accepted the event in, across batches and restarts (see
    /// `store::Store::add`); 0 for events stored before it was kept. Ties of `received_ms` are
    /// broken by it, so the page can replay what it decided live (which Codex thread link came
    /// first) after a restart, when the events come sorted by time.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub ingest_seq: u64,
    #[serde(default)]
    pub attrs: Map<String, Value>,
    #[serde(default)]
    pub resource: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
    /// Span details (ids, status, span events).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span: Option<Value>,
    /// Inline raw API body (OTEL_LOG_RAW_API_BODIES=1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    /// Path of the raw API body file (OTEL_LOG_RAW_API_BODIES=file:<dir>).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_ref: Option<String>,
    /// Compact summary of the raw API body, used for the row view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<Value>,
}

pub const UNKNOWN_SESSION: &str = "unknown";

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// The session an event belongs to.
/// - Claude Code (and any other agent) names it in `session.id`, on the event or its resource.
/// - Codex names the conversation (its thread) in `conversation.id`. An agent-to-agent message
///   names only the thread that sent it (`sender_thread_id`), and a guardian check `thread_id`.
///   The `session.id` on Codex's spans belongs to a code-mode sandbox, not to a conversation, so
///   a Codex span never uses it (a Codex log may, last). Each Codex subagent runs in a thread of
///   its own: the page folds those threads into the conversation that spawned them.
fn session_of(
    kind: &str,
    name: &str,
    attrs: &Map<String, Value>,
    resource: &Map<String, Value>,
) -> String {
    fn id<'a>(m: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
        m.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
    }
    let found = if is_codex(name, resource) {
        let span = kind == "span";
        [
            "conversation.id",
            "sender_thread_id",
            "thread_id",
            "session.id",
        ]
        .into_iter()
        .filter(|k| !(span && *k == "session.id"))
        .find_map(|k| id(attrs, k).or_else(|| id(resource, k)))
    } else {
        ["session.id", "conversation.id"]
            .into_iter()
            .find_map(|k| id(attrs, k).or_else(|| id(resource, k)))
    };
    found.unwrap_or(UNKNOWN_SESSION).to_string()
}

/// Whether an event comes from Codex: its log events are named `codex.*`, and its exporter sets
/// a `service.name` naming Codex (`codex_cli_rs`, `codex_exec`, …), which its spans carry too.
pub fn is_codex(name: &str, resource: &Map<String, Value>) -> bool {
    name.starts_with("codex.")
        || resource
            .get("service.name")
            .and_then(Value::as_str)
            .is_some_and(|s| s.to_ascii_lowercase().contains("codex"))
}

fn as_i64(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn ns_to_ms(ns: u64) -> Option<i64> {
    (ns > 0).then_some((ns / 1_000_000) as i64)
}

pub fn from_log(r: RawLog, now_ms: i64) -> Event {
    let mut attrs = r.attrs;
    let name = attrs
        .get("event.name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .or_else(|| Some(r.event_name.clone()).filter(|s| !s.is_empty()))
        .or_else(|| r.body.as_ref().and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "log".to_string());
    let name = name
        .strip_prefix("claude_code.")
        .unwrap_or(&name)
        .to_string();

    // The OTel log body is just the event name for Claude Code events; keep it only if it differs.
    let body = r.body.filter(|b| match b.as_str() {
        Some(s) => s.strip_prefix("claude_code.").unwrap_or(s) != name,
        None => true,
    });

    let ts_ms = attrs
        .get("event.timestamp")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis())
        .or_else(|| ns_to_ms(r.time_ns))
        .or_else(|| ns_to_ms(r.observed_ns))
        .unwrap_or(now_ms);

    let seq = as_i64(attrs.get("event.sequence"));
    let time_ns = [r.time_ns, r.observed_ns].into_iter().find(|&t| t > 0);
    let session_id = session_of("log", &name, &attrs, &r.resource);
    if !r.severity.is_empty() {
        attrs
            .entry("otel.severity")
            .or_insert(Value::String(r.severity));
    }
    if !r.scope.is_empty() {
        attrs.entry("otel.scope").or_insert(Value::String(r.scope));
    }

    Event {
        id: 0,
        kind: "log".into(),
        name,
        ts_ms,
        end_ts_ms: None,
        seq,
        time_ns,
        session_id,
        received_ms: now_ms,
        ingest_seq: 0,
        attrs,
        resource: r.resource,
        body,
        span: None,
        payload: None,
        payload_ref: None,
        summary: None,
    }
}

pub fn from_span(s: RawSpan, now_ms: i64) -> Event {
    let session_id = session_of("span", &s.name, &s.attrs, &s.resource);
    let ts_ms = ns_to_ms(s.start_ns).unwrap_or(now_ms);
    Event {
        id: 0,
        kind: "span".into(),
        name: s.name,
        ts_ms,
        end_ts_ms: ns_to_ms(s.end_ns),
        seq: None,
        time_ns: None,
        session_id,
        received_ms: now_ms,
        ingest_seq: 0,
        attrs: s.attrs,
        resource: s.resource,
        body: None,
        span: Some(json!({
            "trace_id": s.trace_id,
            "span_id": s.span_id,
            "parent_span_id": s.parent_span_id,
            "kind": s.kind,
            "scope": s.scope,
            "status": s.status,
            "events": s.events,
        })),
        payload: None,
        payload_ref: None,
        summary: None,
    }
}

impl Event {
    pub fn is_body_event(&self) -> bool {
        self.kind == "log" && (self.name == "api_request_body" || self.name == "api_response_body")
    }

    /// Compute `summary` from a raw API body.
    pub fn summarize(&mut self, body: &Value) {
        self.summary = Some(if self.name == "api_request_body" {
            request_summary(body)
        } else {
            response_summary(body)
        });
    }

    /// A light version for the browser list: no raw body, long strings truncated. A Codex tool
    /// result cut this way gets a summary of what the page needs from the whole event. An event
    /// of a terminal command gets what the whole command names (`command_effects`), read with
    /// the running inspector's rules.
    pub fn lite_json(&self) -> Value {
        let has_payload = self.payload.is_some() || self.payload_ref.is_some();
        let summary = self
            .summary
            .clone()
            .or_else(|| crate::codex::tool_summary(self));
        let effects = crate::effects::event_effects(self);
        let mut v = serde_json::to_value(self).unwrap_or(Value::Null);
        let mut truncated = false;
        if let Value::Object(o) = &mut v {
            o.remove("payload");
            o.remove("summary");
            for (_, val) in o.iter_mut() {
                truncate_strings(val, PREVIEW_CHARS, &mut truncated);
            }
            o.insert("has_payload".into(), Value::Bool(has_payload));
            o.insert("truncated".into(), Value::Bool(truncated));
            if let Some(s) = summary {
                o.insert("summary".into(), s);
            }
            if let Some(fx) = effects {
                o.insert("command_effects".into(), fx);
            }
        }
        v
    }
}

/// Strings longer than this many characters reach the browser cut off (see `Event::lite_json`).
pub const PREVIEW_CHARS: usize = 600;

pub fn truncate_strings(v: &mut Value, max: usize, truncated: &mut bool) {
    match v {
        Value::String(s) => {
            if s.chars().count() > max {
                *s = preview(s, max);
                *truncated = true;
            }
        }
        Value::Array(a) => a
            .iter_mut()
            .for_each(|x| truncate_strings(x, max, truncated)),
        Value::Object(o) => o
            .values_mut()
            .for_each(|x| truncate_strings(x, max, truncated)),
        _ => {}
    }
}

pub fn preview(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if out.len() < s.len() {
        out.push('…');
    }
    out
}

// ---------- API body summaries ----------

fn content_blocks(content: &Value) -> Vec<Value> {
    match content {
        Value::String(s) => vec![json!({"type": "text", "text": s})],
        Value::Array(a) => a.clone(),
        _ => vec![],
    }
}

/// FNV-1a of `bytes` as 16 hex digits. Stable across builds, because summaries are saved to disk.
pub fn fnv64(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h = (h ^ u64::from(*b)).wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// A content block's identity, the same in the response that produced it and in every later
/// request that sends it back: a tool call's id (`t`), the id of the call a tool result answers
/// (`r`), a thinking block's signature (`s`; its text is redacted), a redacted thinking block's
/// data (`d`), or a text (`x` from the assistant, `u` otherwise). Hashed, so a whole
/// conversation's keys stay small. Other blocks (images, documents, fallbacks) have none.
fn block_key(role: &str, b: &Value) -> Option<String> {
    let t = b.get("type").and_then(Value::as_str)?;
    let get = |k: &str| b.get(k).and_then(Value::as_str);
    let (kind, value) = match t {
        "text" => (if role == "assistant" { "x" } else { "u" }, get("text")?),
        "thinking" => ("s", get("signature")?),
        "redacted_thinking" => ("d", get("data")?),
        _ if t == "tool_use" || t.ends_with("_tool_use") => ("t", get("id")?),
        _ if t.ends_with("tool_result") => ("r", get("tool_use_id")?),
        _ => return None,
    };
    Some(fnv64(format!("{kind}:{value}").as_bytes()))
}

/// The key of a tool result answering the call `tool_use_id`, as a request summary's `keys` list
/// it: the server finds the request body that carries a tool's output by it (see explain.rs).
pub fn tool_result_key(tool_use_id: &str) -> String {
    fnv64(format!("r:{tool_use_id}").as_bytes())
}

fn message_keys(m: &Value) -> Vec<String> {
    let role = m.get("role").and_then(Value::as_str).unwrap_or("");
    content_blocks(m.get("content").unwrap_or(&Value::Null))
        .iter()
        .filter_map(|b| block_key(role, b))
        .collect()
}

/// What the request's last user message sent: its tool results, or else the text that
/// `last_user_text` shows. A later request that resends the conversation up to this call holds
/// these keys; with the call's response, it also holds that response's keys.
fn anchor_keys(last_user: Option<&Value>) -> Vec<String> {
    let Some(m) = last_user else { return vec![] };
    let blocks = content_blocks(m.get("content").unwrap_or(&Value::Null));
    let results: Vec<String> = blocks
        .iter()
        .filter(|b| {
            b.get("type")
                .and_then(Value::as_str)
                .is_some_and(|t| t.ends_with("tool_result"))
        })
        .filter_map(|b| block_key("user", b))
        .collect();
    if !results.is_empty() {
        return results;
    }
    let texts: Vec<&Value> = blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .collect();
    let is_reminder = |b: &&&Value| {
        b.get("text")
            .and_then(Value::as_str)
            .is_some_and(|t| t.trim_start().starts_with("<system-reminder>"))
    };
    texts
        .iter()
        .rev()
        .find(|b| !is_reminder(b))
        .or(texts.last())
        .and_then(|b| block_key("user", b))
        .into_iter()
        .collect()
}

/// Longest task summary a request's `task_notices` keep, in characters.
const NOTICE_SUMMARY_CHARS: usize = 300;

/// The background-task notifications a request hands the model, in order: `tool_use_id`, and
/// `task_id`, `status` and `summary` when present. Claude Code logs a notification as a
/// `user_prompt` only when it starts a turn of its own. One that arrives while the agent is
/// working reaches it only inside its next request: seen in Claude Code 2.1.339 as a `system`
/// message holding one or more, each after a "[SYSTEM NOTIFICATION - NOT USER INPUT]" note. Only
/// a notification that starts a line of a text block, in a message not from the assistant, counts:
/// one quoted in a tool result or by the model is not handed to the agent.
fn task_notices(msgs: &[Value]) -> Vec<Value> {
    const OPEN: &str = "<task-notification>";
    const CLOSE: &str = "</task-notification>";
    let mut out = vec![];
    for m in msgs {
        if m.get("role").and_then(Value::as_str) == Some("assistant") {
            continue;
        }
        for b in content_blocks(m.get("content").unwrap_or(&Value::Null)) {
            if b.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            let Some(text) = b.get("text").and_then(Value::as_str) else {
                continue;
            };
            let mut at = 0;
            while let Some(i) = text[at..].find(OPEN) {
                let start = at + i;
                let inner_start = start + OPEN.len();
                let Some(len) = text[inner_start..].find(CLOSE) else {
                    break;
                };
                let inner = &text[inner_start..inner_start + len];
                at = inner_start + len + CLOSE.len();
                let before = text[..start].trim_end_matches([' ', '\t']);
                if !(before.is_empty() || before.ends_with('\n')) {
                    continue;
                }
                let tag = |t: &str| {
                    let (open, close) = (format!("<{t}>"), format!("</{t}>"));
                    let from = inner.find(&open)? + open.len();
                    let to = inner[from..].find(&close)?;
                    Some(inner[from..from + to].trim()).filter(|v| !v.is_empty())
                };
                let Some(tool_use_id) = tag("tool-use-id") else {
                    continue;
                };
                let mut n = Map::new();
                n.insert("tool_use_id".into(), tool_use_id.into());
                for (key, t) in [("task_id", "task-id"), ("status", "status")] {
                    if let Some(v) = tag(t) {
                        n.insert(key.into(), v.into());
                    }
                }
                if let Some(v) = tag("summary") {
                    n.insert("summary".into(), preview(v, NOTICE_SUMMARY_CHARS).into());
                }
                out.push(Value::Object(n));
            }
        }
    }
    out
}

/// The background tasks a request's tool results say their calls started, in order: `tool_use_id`
/// and `task_id`. The task id is what a TaskStop call names, and only the launch's result tells
/// it. Seen in Claude Code 2.1.340 as a line of the result: "Command running in background with
/// ID: <id>." (run_in_background), "Command did not complete … moved to the background (ID: <id>)."
/// (a command that outran its timeout) and "Monitor started (task <id>, …". Only a successful
/// tool result counts, and only its first such line: output quoting one mid-line is not a launch.
fn task_launches(msgs: &[Value]) -> Vec<Value> {
    let mut out = vec![];
    // Tool results come only in user messages: a model quoting the line is no launch.
    for m in msgs {
        for b in content_blocks(m.get("content").unwrap_or(&Value::Null)) {
            if b.get("type").and_then(Value::as_str) != Some("tool_result")
                || b.get("is_error").and_then(Value::as_bool) == Some(true)
            {
                continue;
            }
            let Some(tool_use_id) = b
                .get("tool_use_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let text = content_blocks(b.get("content").unwrap_or(&Value::Null))
                .iter()
                .filter_map(|t| t.get("text").and_then(Value::as_str).map(str::to_string))
                .collect::<Vec<_>>()
                .join("\n");
            if let Some(task_id) = text.lines().find_map(launched_task) {
                out.push(json!({"tool_use_id": tool_use_id, "task_id": task_id}));
            }
        }
    }
    out
}

/// The tool results a request reports as failed (`is_error`), each call once, in order:
/// `tool_use_id`, and `exit_code` when the result starts with the exit code of a terminal
/// command. Claude Code's tool_result log says only "Shell command failed" for a command that
/// exits non-zero; its result to the model starts "Exit code <n>" (seen in Claude Code 2.1.339).
/// The page shows the code beside the failure, and marks a call failed from here when no outcome
/// of it was logged.
fn tool_errors(msgs: &[Value]) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut out = vec![];
    // Tool results come only in user messages.
    for m in msgs
        .iter()
        .filter(|m| m.get("role").and_then(Value::as_str) == Some("user"))
    {
        for b in content_blocks(m.get("content").unwrap_or(&Value::Null)) {
            if b.get("type").and_then(Value::as_str) != Some("tool_result")
                || b.get("is_error").and_then(Value::as_bool) != Some(true)
            {
                continue;
            }
            let Some(id) = b
                .get("tool_use_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && seen.insert(s.to_string()))
            else {
                continue;
            };
            let first = content_blocks(b.get("content").unwrap_or(&Value::Null))
                .iter()
                .find_map(|t| t.get("text").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_default();
            let code = first
                .lines()
                .next()
                .and_then(|l| l.trim().strip_prefix("Exit code "))
                .and_then(|n| n.trim().parse::<i64>().ok());
            let mut e = json!({"tool_use_id": id});
            if let Some(c) = code {
                e["exit_code"] = c.into();
            }
            out.push(e);
        }
    }
    out
}

/// The task id a line of a tool result names as started in the background (see task_launches).
fn launched_task(line: &str) -> Option<&str> {
    const MOVED: &str = "moved to the background (ID: ";
    let line = line.trim_start();
    let rest = if let Some(r) = line.strip_prefix("Command running in background with ID: ") {
        r
    } else if let Some(r) = line.strip_prefix("Monitor started (task ") {
        r
    } else if line.starts_with("Command ") {
        &line[line.find(MOVED)? + MOVED.len()..]
    } else {
        return None;
    };
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(rest.len());
    Some(&rest[..end]).filter(|id| !id.is_empty())
}

fn request_summary(p: &Value) -> Value {
    let Value::Object(_) = p else {
        return json!({"unparsed": true, "model": sniff_model(p)});
    };
    let msgs = p
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut last_user_text = None;
    let mut tool_results = 0;
    let last_user = msgs
        .iter()
        .rev()
        .find(|m| m.get("role").and_then(Value::as_str) == Some("user"));
    if let Some(m) = last_user {
        let mut texts = vec![];
        for b in content_blocks(m.get("content").unwrap_or(&Value::Null)) {
            match b.get("type").and_then(Value::as_str) {
                Some("text") => texts.push(
                    b.get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                ),
                Some("tool_result") => tool_results += 1,
                _ => {}
            }
        }
        last_user_text = texts
            .iter()
            .rev()
            .find(|t| !t.trim_start().starts_with("<system-reminder>"))
            .or(texts.last())
            .map(|t| preview(t.trim(), 300));
    }
    let system_chars: usize = match p.get("system") {
        Some(Value::String(s)) => s.len(),
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(str::len)
            .sum(),
        _ => 0,
    };
    // A "continue" request sends only the new messages and names the assistant message it builds
    // on: in `thread` (with its type), or, seen in Claude Code 2.1.340, as a top-level
    // previous_message_id without a `thread`. The copy under `diagnostics` is not read: full
    // requests carry one too.
    let thread_prev = p
        .pointer("/thread/previous_message_id")
        .and_then(Value::as_str);
    let top_prev = p
        .get("previous_message_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let thread = match p.pointer("/thread/type").and_then(Value::as_str) {
        Some(t) => Some(t),
        None if p.get("thread").is_none() && top_prev.is_some() => Some("continue"),
        None => None,
    };
    json!({
        "model": p.get("model"),
        "max_tokens": p.get("max_tokens"),
        "stream": p.get("stream"),
        "n_messages": msgs.len(),
        "n_tools": p.get("tools").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
        "system_chars": system_chars,
        "thinking": p.get("thinking").and_then(|t| t.get("type")),
        // Whether the request let the API retry a refusal on another model.
        "fallbacks": p.get("fallbacks"),
        "last_user_text": last_user_text,
        "last_user_tool_results": tool_results,
        // Calls running in parallel build on the same message; the next call does not.
        "previous_message_id": thread_prev.or(top_prev),
        // "create" starts a new thread with the whole conversation; "continue" adds to one.
        "thread": thread,
        // The content keys of every message sent (each once) and of the last user message: the
        // page tells from them whether a later request kept a response (see discardedCalls in
        // assets/graph.js). A "continue" request sends only its new messages, so its keys are few.
        "keys": unique(msgs.iter().flat_map(message_keys)),
        "anchor": anchor_keys(last_user),
        "fingerprint": request_fingerprint(p),
        // Background tasks the request reports on: the page ends a task at a notification it
        // finds here as well as at one logged as a user_prompt (see buildGraph in assets/graph.js).
        "task_notices": task_notices(&msgs),
        // Background tasks the request's tool results started, by task id: a TaskStop call names
        // one, and the page ends the task it started (see buildGraph in assets/graph.js).
        "task_launches": task_launches(&msgs),
        // Tool calls whose results the request reports as failed, with a terminal command's exit
        // code: the list shows them as failed (see rowView in assets/index.html).
        "tool_errors": tool_errors(&msgs),
    })
}

fn unique(keys: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    keys.filter(|k| seen.insert(k.clone())).collect()
}

/// Identifies what a request asks for: model, system prompt, tools and the whole conversation.
/// A retry of a call sends the same values again; two different calls (another model, another
/// system prompt, other messages) never share it, even when their last user message is the same.
/// Settings that a retry may adjust (`max_tokens`, `thinking`, `metadata`) are left out. Keys are
/// sorted by serde_json, so equal values give equal text. FNV-1a keeps the value stable across
/// builds, because summaries are saved to disk.
fn request_fingerprint(p: &Value) -> String {
    let key = json!([
        p.get("model"),
        p.get("system"),
        p.get("tools"),
        p.get("messages")
    ]);
    fnv64(key.to_string().as_bytes())
}

fn response_summary(p: &Value) -> Value {
    let msg = match p {
        Value::String(s) => match reconstruct_sse(s) {
            Some(m) => m,
            None => return json!({"unparsed": true, "model": sniff_model(p)}),
        },
        other => other.clone(),
    };
    let blocks = content_blocks(msg.get("content").unwrap_or(&Value::Null));
    let mut texts = vec![];
    let mut tool_uses = vec![];
    let mut block_types = vec![];
    let mut fallbacks = vec![];
    for b in &blocks {
        let t = b.get("type").and_then(Value::as_str).unwrap_or("?");
        block_types.push(t.to_string());
        match t {
            "text" => texts.push(
                b.get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            ),
            // The API's server-side fallback marks each switch to another model with this block.
            "fallback" => fallbacks.push(json!({
                "from": b.pointer("/from/model"),
                "to": b.pointer("/to/model"),
            })),
            "tool_use" | "server_tool_use" => {
                let input = b.get("input").map(|i| i.to_string()).unwrap_or_default();
                tool_uses.push(json!({
                    "name": b.get("name"),
                    "id": b.get("id"),
                    "input": preview(&input, 300),
                }));
            }
            _ => {}
        }
    }
    // A `fallback_message` attempt in usage.iterations means a fallback model wrote the reply,
    // also on sticky-routed turns, which carry no `fallback` block.
    let fallback_served = msg
        .pointer("/usage/iterations")
        .and_then(Value::as_array)
        .is_some_and(|its| {
            its.iter()
                .any(|i| i.get("type").and_then(Value::as_str) == Some("fallback_message"))
        });
    // Only a refusal fills stop_details: category, explanation, recommended_model.
    let stop_details = msg.get("stop_details").filter(|d| !d.is_null());
    json!({
        "id": msg.get("id"),
        "model": msg.get("model"),
        "stop_reason": msg.get("stop_reason"),
        "stop_details": stop_details,
        "fallbacks": fallbacks,
        "fallback_served": fallback_served,
        "usage": msg.get("usage"),
        "text": preview(texts.join("\n").trim(), 400),
        "tool_uses": tool_uses,
        "block_types": block_types,
        // The content keys of the response (see block_key): a later request that kept it holds them.
        "keys": unique(blocks.iter().filter_map(|b| block_key("assistant", b))),
    })
}

/// Best-effort model extraction from truncated / unparseable bodies.
fn sniff_model(p: &Value) -> Value {
    let s = match p {
        Value::String(s) => s.as_str(),
        _ => return Value::Null,
    };
    let Some(i) = s.find("\"model\"") else {
        return Value::Null;
    };
    let rest = &s[i + 7..];
    let Some(q1) = rest.find('"') else {
        return Value::Null;
    };
    let rest = &rest[q1 + 1..];
    rest.find('"')
        .map(|q2| Value::String(rest[..q2].to_string()))
        .unwrap_or(Value::Null)
}

/// Rebuild a Messages API response from a raw SSE stream.
pub(crate) fn reconstruct_sse(s: &str) -> Option<Value> {
    let mut msg: Option<Value> = None;
    let mut blocks: Vec<Value> = vec![];
    let mut partial: Vec<String> = vec![];
    for line in s.lines() {
        let Some(d) = line.strip_prefix("data:") else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(d.trim()) else {
            continue;
        };
        let idx = v.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
        match v.get("type").and_then(Value::as_str) {
            Some("message_start") => msg = v.get("message").cloned(),
            Some("content_block_start") => {
                while blocks.len() <= idx {
                    blocks.push(Value::Null);
                    partial.push(String::new());
                }
                blocks[idx] = v.get("content_block").cloned().unwrap_or(Value::Null);
            }
            Some("content_block_delta") => {
                let (Some(b), Some(delta)) = (blocks.get_mut(idx), v.get("delta")) else {
                    continue;
                };
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => append(b, "text", delta.get("text")),
                    Some("thinking_delta") => append(b, "thinking", delta.get("thinking")),
                    Some("input_json_delta") => {
                        if let Some(pj) = delta.get("partial_json").and_then(Value::as_str) {
                            partial[idx].push_str(pj);
                        }
                    }
                    _ => {}
                }
            }
            Some("message_delta") => {
                if let (Some(Value::Object(m)), Some(Value::Object(delta))) =
                    (msg.as_mut(), v.get("delta"))
                {
                    for (k, val) in delta {
                        m.insert(k.clone(), val.clone());
                    }
                    if let Some(u) = v.get("usage") {
                        m.insert("usage".into(), u.clone());
                    }
                }
            }
            _ => {}
        }
    }
    let mut msg = msg?;
    for (b, pj) in blocks.iter_mut().zip(partial) {
        if let (false, Value::Object(o)) = (pj.is_empty(), b) {
            // An input cut off mid-stream is unknown: drop the empty one its block started with.
            match serde_json::from_str::<Value>(&pj) {
                Ok(input) => o.insert("input".into(), input),
                Err(_) => o.remove("input"),
            };
        }
    }
    msg.as_object_mut()?
        .insert("content".into(), Value::Array(blocks));
    Some(msg)
}

fn append(block: &mut Value, key: &str, add: Option<&Value>) {
    let add = add.and_then(Value::as_str).unwrap_or("");
    if let Value::Object(o) = block {
        let cur = o.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        o.insert(key.into(), Value::String(cur + add));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw_log(attrs: Value) -> RawLog {
        RawLog {
            resource: Map::new(),
            scope: String::new(),
            time_ns: 0,
            observed_ns: 0,
            severity: String::new(),
            body: None,
            attrs: attrs.as_object().cloned().unwrap_or_default(),
            event_name: String::new(),
        }
    }

    fn raw_span(name: &str, attrs: Value) -> RawSpan {
        RawSpan {
            resource: Map::new(),
            scope: "scope".into(),
            trace_id: "t1".into(),
            span_id: "s1".into(),
            parent_span_id: String::new(),
            name: name.into(),
            kind: 1,
            start_ns: 5_000_000,
            end_ns: 9_000_000,
            attrs: attrs.as_object().cloned().unwrap_or_default(),
            events: vec![],
            status: None,
        }
    }

    // ---------- from_log ----------

    #[test]
    fn log_name_comes_from_event_name_attr_without_prefix() {
        let e = from_log(raw_log(json!({"event.name": "claude_code.api_request"})), 7);
        assert_eq!(e.name, "api_request");
        assert_eq!(e.kind, "log");
    }

    #[test]
    fn log_name_falls_back_to_record_event_name_then_body_then_log() {
        let mut r = raw_log(json!({}));
        r.event_name = "claude_code.tool_result".into();
        assert_eq!(from_log(r, 0).name, "tool_result");

        let mut r = raw_log(json!({"event.name": ""}));
        r.body = Some(json!("claude_code.user_prompt"));
        let e = from_log(r, 0);
        assert_eq!(e.name, "user_prompt");
        // A body that only repeats the event name is dropped.
        assert!(e.body.is_none());

        assert_eq!(from_log(raw_log(json!({})), 0).name, "log");
    }

    #[test]
    fn log_body_is_kept_when_it_says_more_than_the_name() {
        let mut r = raw_log(json!({"event.name": "api_error"}));
        r.body = Some(json!("something else"));
        assert_eq!(from_log(r, 0).body, Some(json!("something else")));

        let mut r = raw_log(json!({"event.name": "api_error"}));
        r.body = Some(json!({"k": 1}));
        assert_eq!(from_log(r, 0).body, Some(json!({"k": 1})));
    }

    #[test]
    fn log_timestamp_prefers_event_timestamp_then_time_then_observed_then_now() {
        let mut r = raw_log(json!({"event.timestamp": "2026-01-02T03:04:05.678Z"}));
        r.time_ns = 1_000_000_000;
        assert_eq!(from_log(r, 1).ts_ms, 1_767_323_045_678);

        let mut r = raw_log(json!({"event.timestamp": "not a date"}));
        r.time_ns = 2_000_000;
        r.observed_ns = 3_000_000;
        assert_eq!(from_log(r, 1).ts_ms, 2);

        let mut r = raw_log(json!({}));
        r.observed_ns = 3_000_000;
        assert_eq!(from_log(r, 1).ts_ms, 3);

        assert_eq!(from_log(raw_log(json!({})), 42).ts_ms, 42);
    }

    #[test]
    fn log_sequence_parses_numbers_and_strings() {
        assert_eq!(
            from_log(raw_log(json!({"event.sequence": 5})), 0).seq,
            Some(5)
        );
        assert_eq!(
            from_log(raw_log(json!({"event.sequence": "6"})), 0).seq,
            Some(6)
        );
        assert_eq!(
            from_log(raw_log(json!({"event.sequence": 7.0})), 0).seq,
            Some(7)
        );
        assert_eq!(
            from_log(raw_log(json!({"event.sequence": "x"})), 0).seq,
            None
        );
        assert_eq!(
            from_log(raw_log(json!({"event.sequence": true})), 0).seq,
            None
        );
    }

    #[test]
    fn session_id_comes_from_attrs_then_resource_then_unknown() {
        assert_eq!(
            from_log(raw_log(json!({"session.id": "a"})), 0).session_id,
            "a"
        );
        let mut r = raw_log(json!({"session.id": ""}));
        r.resource.insert("session.id".into(), json!("res"));
        assert_eq!(from_log(r, 0).session_id, "res");
        assert_eq!(from_log(raw_log(json!({})), 0).session_id, UNKNOWN_SESSION);
    }

    #[test]
    fn without_a_session_id_another_agent_s_conversation_id_is_the_session() {
        let e = from_log(raw_log(json!({"conversation.id": "conv"})), 0);
        assert_eq!(e.session_id, "conv");
        // session.id wins over it.
        let e = from_log(
            raw_log(json!({"session.id": "s", "conversation.id": "conv"})),
            0,
        );
        assert_eq!(e.session_id, "s");
        let mut r = raw_log(json!({}));
        r.resource
            .insert("conversation.id".into(), json!("res-conv"));
        assert_eq!(from_log(r, 0).session_id, "res-conv");
    }

    fn codex_resource(r: &mut RawLog) {
        r.resource
            .insert("service.name".into(), json!("codex_cli_rs"));
    }

    #[test]
    fn a_codex_event_s_session_is_its_conversation_never_its_code_mode_session() {
        // A codex.* event names its thread in conversation.id.
        let e = from_log(
            raw_log(
                json!({"event.name": "codex.user_prompt", "conversation.id": "t1", "session.id": "sandbox"}),
            ),
            0,
        );
        assert_eq!(e.session_id, "t1");
        assert_eq!(e.name, "codex.user_prompt", "Codex names keep their prefix");
        // A message names only the sending thread; a guardian check thread_id.
        let e = from_log(
            raw_log(
                json!({"event.name": "codex.agent_communication", "sender_thread_id": "t2", "receiver_thread_id": "t3"}),
            ),
            0,
        );
        assert_eq!(e.session_id, "t2");
        let e = from_log(
            raw_log(json!({"event.name": "codex.guardian_probe_comparison", "thread_id": "t4"})),
            0,
        );
        assert_eq!(e.session_id, "t4");
        // A log from Codex's exporter with no thread at all (a /models request) has no session.
        let mut r = raw_log(json!({"event.name": "event otel/src/metrics/client.rs:332"}));
        codex_resource(&mut r);
        assert_eq!(from_log(r, 0).session_id, UNKNOWN_SESSION);
        // A Codex log that names only a session.id is filed under it, last of all.
        let mut r = raw_log(json!({"event.name": "codex.user_prompt", "session.id": "s"}));
        codex_resource(&mut r);
        assert_eq!(from_log(r, 0).session_id, "s");
        // Its spans are known by service.name, and their session.id names a code-mode sandbox.
        let mut s = raw_span("code_mode.grpc.callback", json!({"session.id": "sandbox"}));
        s.resource
            .insert("service.name".into(), json!("codex_exec"));
        assert_eq!(from_span(s, 0).session_id, UNKNOWN_SESSION);
        let mut s = raw_span("exec_command", json!({"conversation.id": "t5"}));
        s.resource.insert("service.name".into(), json!("Codex"));
        assert_eq!(from_span(s, 0).session_id, "t5");
    }

    #[test]
    fn is_codex_by_event_name_or_service_name() {
        let mut res = Map::new();
        assert!(is_codex("codex.sse_event", &res));
        assert!(!is_codex("user_prompt", &res));
        assert!(!is_codex("codexish", &res));
        res.insert("service.name".into(), json!("claude-code"));
        assert!(!is_codex("user_prompt", &res));
        res.insert("service.name".into(), json!("codex_vscode"));
        assert!(is_codex("fs.read_file", &res));
        res.insert("service.name".into(), json!(7));
        assert!(!is_codex("x", &res));
    }

    #[test]
    fn a_log_keeps_its_exporter_time_in_nanoseconds() {
        let mut r = raw_log(json!({}));
        r.time_ns = 11;
        r.observed_ns = 12;
        assert_eq!(from_log(r, 0).time_ns, Some(11));
        let mut r = raw_log(json!({}));
        r.observed_ns = 12;
        assert_eq!(from_log(r, 0).time_ns, Some(12));
        assert_eq!(from_log(raw_log(json!({})), 0).time_ns, None);
        // Spans are told apart by their ids instead.
        assert_eq!(from_span(raw_span("x", json!({})), 0).time_ns, None);
    }

    #[test]
    fn severity_and_scope_are_kept_as_attributes_without_overwriting() {
        let mut r = raw_log(json!({"otel.scope": "mine"}));
        r.severity = "INFO".into();
        r.scope = "com.anthropic.claude_code".into();
        let e = from_log(r, 0);
        assert_eq!(e.attrs["otel.severity"], json!("INFO"));
        assert_eq!(e.attrs["otel.scope"], json!("mine"));
        assert_eq!(e.received_ms, 0);
    }

    // ---------- from_span ----------

    #[test]
    fn span_keeps_ids_times_and_status() {
        let mut s = raw_span("claude_code.llm_request", json!({"session.id": "sess"}));
        s.status = Some(json!({"code": 2}));
        let e = from_span(s, 99);
        assert_eq!(e.kind, "span");
        assert_eq!(e.name, "claude_code.llm_request");
        assert_eq!(e.session_id, "sess");
        assert_eq!(e.ts_ms, 5);
        assert_eq!(e.end_ts_ms, Some(9));
        let span = e.span.unwrap();
        assert_eq!(span["trace_id"], "t1");
        assert_eq!(span["span_id"], "s1");
        assert_eq!(span["status"]["code"], 2);
    }

    #[test]
    fn span_without_times_uses_now_and_no_end() {
        let mut s = raw_span("x", json!({}));
        s.start_ns = 0;
        s.end_ns = 0;
        let e = from_span(s, 77);
        assert_eq!(e.ts_ms, 77);
        assert_eq!(e.end_ts_ms, None);
        assert_eq!(e.session_id, UNKNOWN_SESSION);
    }

    // ---------- is_body_event / lite_json ----------

    #[test]
    fn only_body_logs_are_body_events() {
        let mut e = from_log(raw_log(json!({"event.name": "api_request_body"})), 0);
        assert!(e.is_body_event());
        e.name = "api_response_body".into();
        assert!(e.is_body_event());
        e.name = "api_request".into();
        assert!(!e.is_body_event());
        let s = from_span(raw_span("api_request_body", json!({})), 0);
        assert!(!s.is_body_event());
    }

    #[test]
    fn lite_json_drops_payload_truncates_and_keeps_summary() {
        let mut e = from_log(
            raw_log(
                json!({"event.name": "api_request_body", "long": "x".repeat(700), "short": "ok"}),
            ),
            0,
        );
        e.payload = Some(json!({"huge": "body"}));
        e.summary = Some(json!({"model": "m", "text": "y".repeat(700)}));
        let v = e.lite_json();
        assert!(v.get("payload").is_none());
        assert_eq!(v["has_payload"], true);
        assert_eq!(v["truncated"], true);
        let long = v["attrs"]["long"].as_str().unwrap();
        assert_eq!(long.chars().count(), 601);
        assert!(long.ends_with('…'));
        assert_eq!(v["attrs"]["short"], "ok");
        // The summary is already compact and is sent as is.
        assert_eq!(v["summary"]["text"].as_str().unwrap().len(), 700);
    }

    #[test]
    fn lite_json_reports_payload_ref_and_no_truncation() {
        let mut e = from_log(
            raw_log(json!({"event.name": "api_response_body", "nested": [{"a": "b"}]})),
            0,
        );
        e.payload_ref = Some("x.json".into());
        let v = e.lite_json();
        assert_eq!(v["has_payload"], true);
        assert_eq!(v["truncated"], false);
        assert_eq!(v["payload_ref"], "x.json");
        assert!(v.get("summary").is_none());
    }

    #[test]
    fn preview_counts_characters_not_bytes() {
        assert_eq!(preview("héllo", 5), "héllo");
        assert_eq!(preview("héllo", 2), "hé…");
        assert_eq!(preview("", 3), "");
    }

    #[test]
    fn stored_event_round_trips_through_json() {
        let mut e = from_log(raw_log(json!({"event.name": "x", "session.id": "s"})), 3);
        e.id = 9;
        e.seq = Some(1);
        let back: Event = serde_json::from_str(&serde_json::to_string(&e).unwrap()).unwrap();
        assert_eq!(back.id, 9);
        assert_eq!(back.seq, Some(1));
        assert_eq!(back.session_id, "s");
        assert!(back.payload.is_none() && back.span.is_none());
    }

    // ---------- request summaries ----------

    fn summarize(name: &str, body: Value) -> Value {
        let mut e = from_log(raw_log(json!({"event.name": name})), 0);
        e.summarize(&body);
        e.summary.unwrap()
    }

    fn request(messages: Value) -> Value {
        json!({
            "model": "claude-opus-5-5",
            "max_tokens": 1000,
            "stream": true,
            "system": [{"type": "text", "text": "abc"}, {"type": "text", "text": "de"}],
            "tools": [{"name": "Bash"}, {"name": "Read"}],
            "thinking": {"type": "enabled"},
            "messages": messages,
        })
    }

    #[test]
    fn request_summary_reads_model_counts_and_last_user_text() {
        let s = summarize(
            "api_request_body",
            request(json!([
                {"role": "user", "content": "first"},
                {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "t1"},
                    {"type": "tool_result", "tool_use_id": "t2"},
                    {"type": "text", "text": "  the real question  "},
                    {"type": "text", "text": "<system-reminder>noise</system-reminder>"},
                ]},
            ])),
        );
        assert_eq!(s["model"], "claude-opus-5-5");
        assert_eq!(s["max_tokens"], 1000);
        assert_eq!(s["stream"], true);
        assert_eq!(s["n_messages"], 3);
        assert_eq!(s["n_tools"], 2);
        assert_eq!(s["system_chars"], 5);
        assert_eq!(s["thinking"], "enabled");
        assert_eq!(s["last_user_text"], "the real question");
        assert_eq!(s["last_user_tool_results"], 2);
        assert_eq!(s["fingerprint"].as_str().unwrap().len(), 16);
        assert_eq!(s["previous_message_id"], Value::Null);
    }

    #[test]
    fn request_summary_names_the_message_a_continue_request_builds_on() {
        let mut body = request(json!([{"role": "user", "content": "next"}]));
        body["thread"] = json!({"type": "continue", "previous_message_id": "msg_1"});
        assert_eq!(
            summarize("api_request_body", body.clone())["previous_message_id"],
            "msg_1"
        );
        // A thread without a previous message (or a malformed one) names none.
        body["thread"] = json!({"type": "new"});
        assert_eq!(
            summarize("api_request_body", body.clone())["previous_message_id"],
            Value::Null
        );
        body["thread"] = json!({"previous_message_id": 7});
        assert_eq!(
            summarize("api_request_body", body)["previous_message_id"],
            Value::Null
        );
    }

    #[test]
    fn request_summary_falls_back_to_a_reminder_when_it_is_the_only_text() {
        let s = summarize(
            "api_request_body",
            json!({"system": "sys", "messages": [{"role": "user", "content": "<system-reminder>only</system-reminder>"}]}),
        );
        assert_eq!(
            s["last_user_text"],
            "<system-reminder>only</system-reminder>"
        );
        assert_eq!(s["system_chars"], 3);
        assert_eq!(s["n_tools"], 0);
    }

    // A task notification, and the note Claude Code 2.1.339 puts before each one it hands the
    // model inside a request.
    fn notification(tu: &str, status: &str, summary: &str) -> String {
        format!(
            "<task-notification>\n<task-id>b-{tu}</task-id>\n<tool-use-id>{tu}</tool-use-id>\n\
             <output-file>/tmp/b.output</output-file>\n<status>{status}</status>\n\
             <summary>{summary}</summary>\n</task-notification>"
        )
    }
    const NOTE: &str = "[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.";

    #[test]
    fn request_summary_lists_task_notifications_that_arrived_while_the_agent_worked() {
        // Reported: two background tasks that ended while the agent was mid-turn showed as still
        // running. Claude Code logged no user_prompt for them; their notifications reached the agent
        // only in its next request, together in one system message.
        let both = format!(
            "{NOTE}\n\n{}\n\n{NOTE}\n\n{}",
            notification(
                "tu1",
                "completed",
                "Background command \"build\" completed (exit code 0)"
            ),
            notification("tu2", "completed", "Monitor \"watch build\" stream ended"),
        );
        let mut body = request(json!([
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t0", "content": "ok"}]},
            {"role": "system", "content": [{"type": "text", "text": both}]},
        ]));
        body["thread"] = json!({"type": "continue", "previous_message_id": "msg_1"});
        let s = summarize("api_request_body", body);
        assert_eq!(
            s["task_notices"],
            json!([
                {"tool_use_id": "tu1", "task_id": "b-tu1", "status": "completed",
                 "summary": "Background command \"build\" completed (exit code 0)"},
                {"tool_use_id": "tu2", "task_id": "b-tu2", "status": "completed",
                 "summary": "Monitor \"watch build\" stream ended"},
            ])
        );
    }

    #[test]
    fn request_summary_reads_a_task_notification_in_a_user_message_or_a_reminder() {
        // As a user_prompt-delivered notification is sent on: in a system reminder of a user
        // message, or as the whole string content of one.
        let reminder = format!(
            "<system-reminder>\n{NOTE}\n\n{}\n</system-reminder>",
            notification("tu1", "running", "event")
        );
        let s = summarize(
            "api_request_body",
            request(json!([
                {"role": "user", "content": [{"type": "text", "text": reminder}]},
                {"role": "user", "content": format!("  {}", notification("tu2", "failed", "x"))},
            ])),
        );
        let got: Vec<(&str, &str)> = s["task_notices"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| {
                (
                    n["tool_use_id"].as_str().unwrap(),
                    n["status"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(got, [("tu1", "running"), ("tu2", "failed")]);
    }

    #[test]
    fn request_summary_ignores_task_notifications_quoted_or_cut_off() {
        let n = notification("tu1", "completed", "done");
        let s = summarize(
            "api_request_body",
            request(json!([
                // Quoted by the model, in a tool's output, or mid-line in text.
                {"role": "assistant", "content": [{"type": "text", "text": n}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "t1", "content": n},
                    {"type": "tool_result", "tool_use_id": "t2", "content": [{"type": "text", "text": n}]},
                    {"type": "text", "text": format!("the log said {n}")},
                    // No end tag, or no tool call named.
                    {"type": "text", "text": n.replace("</task-notification>", "")},
                    {"type": "text", "text": n.replace("<tool-use-id>tu1</tool-use-id>", "<tool-use-id> </tool-use-id>")},
                ]},
            ])),
        );
        assert_eq!(s["task_notices"], json!([]));
        // Missing fields are left out, and a long summary is cut.
        let bare = "<task-notification>\n<tool-use-id>tu9</tool-use-id>\n</task-notification>";
        let long = notification("tu8", "completed", &"y".repeat(400));
        let s = summarize(
            "api_request_body",
            request(json!([{"role": "user", "content": format!("{bare}\n{long}")}])),
        );
        assert_eq!(s["task_notices"][0], json!({"tool_use_id": "tu9"}));
        let cut = s["task_notices"][1]["summary"].as_str().unwrap();
        assert_eq!(cut.chars().count(), NOTICE_SUMMARY_CHARS + 1);
        assert!(cut.ends_with('…'));
    }

    #[test]
    fn request_summary_lists_the_background_tasks_tool_results_started() {
        // Reported: background commands the agent stopped itself (TaskStop) showed as running for
        // good: Claude Code 2.1.340 sends no notification for them. TaskStop names the task by its
        // id, which only the launch's result tells, as these lines (Claude Code 2.1.340).
        let bg = "Command running in background with ID: bryogxufp. Output is being written to: \
                  /tmp/tasks/bryogxufp.output. You will be notified when it completes.";
        let moved = "      97\nCommand did not complete within its 400s timeout and was moved to the \
                     background (ID: bk4o8ooiz). Output is being written to: /tmp/tasks/bk4o8ooiz.output.";
        let monitor =
            "Monitor started (task b921a16kw, expires in 5m unless the source ends first).";
        let s = summarize(
            "api_request_body",
            request(json!([
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "tu1", "content": bg},
                    {"type": "tool_result", "tool_use_id": "tu2", "content": [{"type": "text", "text": moved}]},
                    {"type": "tool_result", "tool_use_id": "tu3", "content": monitor, "is_error": false},
                    {"type": "tool_result", "tool_use_id": "tu4", "content": "ok"},
                ]},
            ])),
        );
        assert_eq!(
            s["task_launches"],
            json!([
                {"tool_use_id": "tu1", "task_id": "bryogxufp"},
                {"tool_use_id": "tu2", "task_id": "bk4o8ooiz"},
                {"tool_use_id": "tu3", "task_id": "b921a16kw"},
            ])
        );
    }

    #[test]
    fn request_summary_ignores_task_launches_quoted_failed_or_without_an_id() {
        let bg = "Command running in background with ID: b1. Output is being written to: /tmp/b1.output.";
        let s = summarize(
            "api_request_body",
            request(json!([
                // Said by the model, in text, mid-line in a tool's output, or in a failed call.
                {"role": "assistant", "content": [{"type": "text", "text": bg}]},
                {"role": "user", "content": [
                    {"type": "text", "text": bg},
                    {"type": "tool_result", "tool_use_id": "t1", "content": format!("grep found: {bg}")},
                    {"type": "tool_result", "tool_use_id": "t2", "content": bg, "is_error": true},
                    // No id, no call named, or another wording.
                    {"type": "tool_result", "tool_use_id": "t3", "content": "Command running in background with ID: ."},
                    {"type": "tool_result", "content": bg},
                    {"type": "tool_result", "tool_use_id": "", "content": bg},
                    {"type": "tool_result", "tool_use_id": "t4", "content": "Command moved along (ID: b2)"},
                    {"type": "tool_result", "tool_use_id": "t5", "content": 42},
                ]},
            ])),
        );
        assert_eq!(s["task_launches"], json!([]));
        // Only the first launch line of a result counts.
        let two = format!("{bg}\nMonitor started (task b3, expires in 5m).");
        let s = summarize(
            "api_request_body",
            request(
                json!([{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t6", "content": two}]}]),
            ),
        );
        assert_eq!(
            s["task_launches"],
            json!([{"tool_use_id": "t6", "task_id": "b1"}])
        );
    }

    #[test]
    fn request_summary_lists_failed_tool_results_with_their_exit_codes() {
        // Claude Code 2.1.339 logs a failed terminal command as "Shell command failed"; only the
        // result sent to the model gives its exit code.
        let s = summarize(
            "api_request_body",
            request(json!([
                // Said by the model, not a result.
                {"role": "assistant", "content": [{"type": "tool_result", "tool_use_id": "t0", "is_error": true, "content": "Exit code 9"}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": "Exit code 1\nls: x: No such file"},
                    {"type": "tool_result", "tool_use_id": "t2", "is_error": true, "content": [{"type": "text", "text": "Exit code -2"}]},
                    {"type": "tool_result", "tool_use_id": "t3", "is_error": true, "content": "<tool_use_error>File has not been read yet.</tool_use_error>"},
                    // Succeeded, or said so mid-text, or with no number.
                    {"type": "tool_result", "tool_use_id": "t4", "content": "Exit code 1"},
                    {"type": "tool_result", "tool_use_id": "t5", "is_error": false, "content": "Exit code 1"},
                    {"type": "tool_result", "tool_use_id": "t6", "is_error": true, "content": "out\nExit code 3"},
                    {"type": "tool_result", "tool_use_id": "t7", "is_error": true, "content": "Exit code many"},
                    {"type": "tool_result", "tool_use_id": "t8", "is_error": true, "content": 42},
                    // No call named.
                    {"type": "tool_result", "is_error": true, "content": "Exit code 1"},
                    {"type": "tool_result", "tool_use_id": "", "is_error": true, "content": "Exit code 1"},
                ]},
                // The same call again: the first wins.
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": "Exit code 5"}]},
            ])),
        );
        assert_eq!(
            s["tool_errors"],
            json!([
                {"tool_use_id": "t1", "exit_code": 1},
                {"tool_use_id": "t2", "exit_code": -2},
                {"tool_use_id": "t3"},
                {"tool_use_id": "t6"},
                {"tool_use_id": "t7"},
                {"tool_use_id": "t8"},
            ])
        );
        assert_eq!(
            summarize("api_request_body", request(json!([])))["tool_errors"],
            json!([])
        );
    }

    #[test]
    fn request_summary_cuts_long_user_text() {
        let s = summarize(
            "api_request_body",
            request(json!([{"role": "user", "content": "z".repeat(400)}])),
        );
        assert_eq!(s["last_user_text"].as_str().unwrap().chars().count(), 301);
    }

    #[test]
    fn request_summary_of_unparsed_body_sniffs_the_model() {
        let s = summarize(
            "api_request_body",
            json!("{\"model\": \"claude-haiku-5-5\", \"messages\": [ …cut"),
        );
        assert_eq!(s["unparsed"], true);
        assert_eq!(s["model"], "claude-haiku-5-5");

        let s = summarize("api_request_body", json!("no model here"));
        assert_eq!(s["model"], Value::Null);
        let s = summarize("api_request_body", json!("\"model\" without quotes after"));
        assert_eq!(s["model"], Value::Null);
        let s = summarize("api_request_body", json!(42));
        assert_eq!(s["model"], Value::Null);
    }

    fn fp(body: &Value) -> String {
        summarize("api_request_body", body.clone())["fingerprint"]
            .as_str()
            .unwrap()
            .to_string()
    }

    #[test]
    fn fingerprint_is_stable_and_ignores_settings_a_retry_may_change() {
        let a = request(json!([{"role": "user", "content": "hi"}]));
        // Pinned value: summaries are saved to disk, so the hash must not change between builds.
        assert_eq!(fp(&a), fp(&a.clone()));
        let mut b = a.clone();
        b["max_tokens"] = json!(5);
        b["thinking"] = json!({"type": "disabled"});
        b["metadata"] = json!({"user_id": "u"});
        assert_eq!(fp(&a), fp(&b));
        // Key order does not matter.
        let reordered: Value = serde_json::from_str(
            r#"{"messages":[{"content":"hi","role":"user"}],"tools":[{"name":"Bash"},{"name":"Read"}],"system":[{"text":"abc","type":"text"},{"text":"de","type":"text"}],"model":"claude-opus-5-5"}"#,
        )
        .unwrap();
        assert_eq!(fp(&a), fp(&reordered));
    }

    #[test]
    fn fingerprint_known_value() {
        let body = json!({"model": "m", "messages": []});
        // FNV-1a of `["m",null,null,[]]`.
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for b in br#"["m",null,null,[]]"# {
            h = (h ^ u64::from(*b)).wrapping_mul(0x0000_0100_0000_01b3);
        }
        assert_eq!(fp(&body), format!("{h:016x}"));
    }

    #[test]
    fn fingerprint_differs_when_model_system_tools_or_any_message_differs() {
        // Two parallel calls that share only the last user message must not match.
        let base = request(json!([
            {"role": "user", "content": "context A"},
            {"role": "assistant", "content": "x"},
            {"role": "user", "content": "same last message"},
        ]));
        let mut other_history = base.clone();
        other_history["messages"][0]["content"] = json!("context B");
        let mut other_model = base.clone();
        other_model["model"] = json!("claude-sonnet-5-5");
        let mut other_system = base.clone();
        other_system["system"] = json!("other");
        let mut other_tools = base.clone();
        other_tools["tools"] = json!([]);
        let f = fp(&base);
        for other in [other_history, other_model, other_system, other_tools] {
            assert_ne!(f, fp(&other));
        }
    }

    // ---------- response summaries ----------

    #[test]
    fn response_summary_of_a_json_message() {
        let s = summarize(
            "api_response_body",
            json!({
                "id": "msg_1",
                "model": "claude-opus-5-5",
                "stop_reason": "tool_use",
                "stop_details": null,
                "usage": {"input_tokens": 3, "output_tokens": 4},
                "content": [
                    {"type": "thinking", "thinking": ""},
                    {"type": "text", "text": "Let me look."},
                    {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "ls"}},
                    {"type": "server_tool_use", "id": "tu2", "name": "web_search", "input": {"query": "q"}},
                ],
            }),
        );
        assert_eq!(s["id"], "msg_1");
        assert_eq!(s["model"], "claude-opus-5-5");
        assert_eq!(s["stop_reason"], "tool_use");
        assert_eq!(s["stop_details"], Value::Null);
        assert_eq!(s["usage"]["output_tokens"], 4);
        assert_eq!(s["text"], "Let me look.");
        assert_eq!(
            s["block_types"],
            json!(["thinking", "text", "tool_use", "server_tool_use"])
        );
        assert_eq!(
            s["tool_uses"][0],
            json!({"name": "Bash", "id": "tu1", "input": "{\"command\":\"ls\"}"})
        );
        assert_eq!(s["tool_uses"][1]["name"], "web_search");
        assert_eq!(s["fallbacks"], json!([]));
        assert_eq!(s["fallback_served"], false);
    }

    #[test]
    fn response_summary_reports_refusal_and_fallbacks() {
        let s = summarize(
            "api_response_body",
            json!({
                "model": "claude-sonnet-5-5",
                "stop_reason": "refusal",
                "stop_details": {"category": "cyber", "explanation": "no", "recommended_model": "claude-haiku-5-5"},
                "usage": {"iterations": [{"type": "message"}, {"type": "fallback_message"}]},
                "content": [
                    {"type": "fallback", "from": {"model": "claude-opus-5-5"}, "to": {"model": "claude-sonnet-5-5"}},
                    {"type": "text", "text": "answer"},
                ],
            }),
        );
        assert_eq!(s["stop_details"]["recommended_model"], "claude-haiku-5-5");
        assert_eq!(
            s["fallbacks"],
            json!([{"from": "claude-opus-5-5", "to": "claude-sonnet-5-5"}])
        );
        assert_eq!(s["fallback_served"], true);
    }

    #[test]
    fn response_summary_with_string_content() {
        let s = summarize("api_response_body", json!({"content": "  plain  "}));
        assert_eq!(s["text"], "plain");
        assert_eq!(s["block_types"], json!(["text"]));
        let s = summarize("api_response_body", json!({"content": 5}));
        assert_eq!(s["block_types"], json!([]));
    }

    #[test]
    fn response_summary_rebuilds_an_sse_stream() {
        let sse = [
            r#"event: message_start"#,
            r#"data: {"type":"message_start","message":{"id":"msg_s","model":"claude-opus-5-5","content":[],"usage":{"input_tokens":10}}}"#,
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}"#,
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hel"}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"lo"}}"#,
            r#"data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu","name":"Read","input":{}}}"#,
            r#"data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"file_path\":"}}"#,
            r#"data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"/a\"}"}}"#,
            r#"data: {"type":"content_block_delta","index":9,"delta":{"type":"text_delta","text":"no such block"}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"signature_delta"}}"#,
            r#"data: not json"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}"#,
            r#"data: {"type":"message_stop"}"#,
        ]
        .join("\n");
        let s = summarize("api_response_body", Value::String(sse));
        assert_eq!(s["id"], "msg_s");
        assert_eq!(s["stop_reason"], "tool_use");
        assert_eq!(s["usage"], json!({"output_tokens": 7}));
        assert_eq!(s["text"], "Hello");
        assert_eq!(s["block_types"], json!(["thinking", "text", "tool_use"]));
        assert_eq!(s["tool_uses"][0]["input"], "{\"file_path\":\"/a\"}");
        // A thinking block whose signature never arrived has no key.
        assert_eq!(s["keys"], json!([key("x", "Hello"), key("t", "tu")]));
    }

    // ---------- content keys ----------

    /// The key of a block: FNV-1a of `<kind>:<value>`.
    fn key(kind: &str, value: &str) -> String {
        fnv64(format!("{kind}:{value}").as_bytes())
    }

    #[test]
    fn fnv64_known_values() {
        // FNV-1a test vectors.
        assert_eq!(fnv64(b""), "cbf29ce484222325");
        assert_eq!(fnv64(b"a"), "af63dc4c8601ec8c");
        // The page computes the same keys to tell which request body holds a tool's result
        // (`fnv64` in assets/flow.js, tested with these values in tests/js/explain.test.mjs).
        assert_eq!(tool_result_key("toolu_1"), "97f6b6efe94fdc36");
        assert_eq!(tool_result_key("toolu_é€😀"), "04169ecccd35f828");
    }

    #[test]
    fn a_tool_results_key_is_the_one_its_request_summary_lists() {
        let s = summarize(
            "api_request_body",
            request(
                json!([{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "ok"}]}]),
            ),
        );
        assert_eq!(s["keys"], json!([tool_result_key("toolu_1")]));
        assert_ne!(tool_result_key("toolu_1"), tool_result_key("toolu_2"));
    }

    #[test]
    fn request_summary_lists_each_content_key_once_and_the_thread_type() {
        let mut body = request(json!([
            {"role": "user", "content": "do it"},
            {"role": "assistant", "content": [
                {"type": "thinking", "thinking": "<REDACTED>", "signature": "sig1"},
                {"type": "redacted_thinking", "data": "blob"},
                {"type": "text", "text": "on it"},
                {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {}},
                {"type": "server_tool_use", "id": "srv1", "name": "web_search", "input": {}},
                {"type": "web_search_tool_result", "tool_use_id": "srv1", "content": []},
            ]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "tu1", "content": "ok"},
                {"type": "image", "source": {}},
                {"type": "text", "text": "do it"},
                {"type": "thinking", "thinking": "no signature"},
                {"type": "text"},
                {"type": "tool_use", "name": "no id"},
                {"no": "type"},
            ]},
            {"role": "system", "content": [{"type": "text", "text": "env"}]},
        ]));
        body["thread"] = json!({"type": "create"});
        let s = summarize("api_request_body", body);
        assert_eq!(s["thread"], "create");
        assert_eq!(
            s["keys"],
            json!([
                key("u", "do it"),
                key("s", "sig1"),
                key("d", "blob"),
                key("x", "on it"),
                key("t", "tu1"),
                key("t", "srv1"),
                key("r", "srv1"),
                key("r", "tu1"),
                key("u", "env"),
            ])
        );
        // The last user message sent a tool result: that is what a resend must hold.
        assert_eq!(s["anchor"], json!([key("r", "tu1")]));
        assert_eq!(s["keys"][0].as_str().unwrap().len(), 16);
    }

    #[test]
    fn request_summary_thread_type_of_a_continue_or_missing_thread() {
        let mut body = request(json!([{"role": "user", "content": "x"}]));
        assert_eq!(
            summarize("api_request_body", body.clone())["thread"],
            Value::Null
        );
        body["thread"] = json!({"type": "continue", "previous_message_id": "msg_1"});
        assert_eq!(
            summarize("api_request_body", body.clone())["thread"],
            "continue"
        );
        body["thread"] = json!({"type": 3});
        assert_eq!(summarize("api_request_body", body)["thread"], Value::Null);
    }

    #[test]
    fn request_summary_reads_a_continue_request_without_a_thread() {
        // Claude Code 2.1.340 sends a continue request without `thread`: the message it builds on
        // is a top-level previous_message_id (repeated under `diagnostics`).
        let mut body = request(
            json!([{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1"}]}]),
        );
        body["previous_message_id"] = json!("msg_2");
        body["diagnostics"] = json!({"previous_message_id": "msg_2"});
        let s = summarize("api_request_body", body.clone());
        assert_eq!(s["previous_message_id"], "msg_2");
        assert_eq!(s["thread"], "continue");
        // The older form wins where both are given.
        body["thread"] = json!({"type": "continue", "previous_message_id": "msg_1"});
        let s = summarize("api_request_body", body.clone());
        assert_eq!(s["previous_message_id"], "msg_1");
        assert_eq!(s["thread"], "continue");
        body["thread"] = json!({"type": "create"});
        assert_eq!(summarize("api_request_body", body)["thread"], "create");
        // A full request names its previous message under `diagnostics` only: it continues nothing.
        let mut full = request(
            json!([{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"}, {"role": "user", "content": "c"}]),
        );
        full["diagnostics"] = json!({"previous_message_id": "msg_3"});
        let s = summarize("api_request_body", full.clone());
        assert_eq!(s["previous_message_id"], Value::Null);
        assert_eq!(s["thread"], Value::Null);
        // A previous_message_id that is not a string, or empty, names none.
        for bad in [json!(7), json!(null), json!("")] {
            full["previous_message_id"] = bad.clone();
            let s = summarize("api_request_body", full.clone());
            assert_eq!(s["previous_message_id"], Value::Null, "{bad}");
            assert_eq!(s["thread"], Value::Null, "{bad}");
        }
    }

    #[test]
    fn anchor_is_the_tool_results_or_else_the_text_last_user_text_shows() {
        let anchor =
            |messages: Value| summarize("api_request_body", request(messages))["anchor"].clone();
        // Every tool result of the last user message.
        assert_eq!(
            anchor(json!([{"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "a"},
                {"type": "mcp_tool_result", "tool_use_id": "b"},
                {"type": "text", "text": "and"},
            ]}])),
            json!([key("r", "a"), key("r", "b")])
        );
        // A prompt: its last text that is not a reminder.
        assert_eq!(
            anchor(json!([
                {"role": "user", "content": "old"},
                {"role": "assistant", "content": "reply"},
                {"role": "user", "content": [
                    {"type": "text", "text": "<system-reminder>a</system-reminder>"},
                    {"type": "text", "text": "the prompt"},
                    {"type": "text", "text": "  <system-reminder>b</system-reminder>"},
                ]},
            ])),
            json!([key("u", "the prompt")])
        );
        // Only reminders: the last of them.
        assert_eq!(
            anchor(json!([{"role": "user", "content": [
                {"type": "text", "text": "<system-reminder>a</system-reminder>"},
                {"type": "text", "text": "<system-reminder>b</system-reminder>"},
            ]}])),
            json!([key("u", "<system-reminder>b</system-reminder>")])
        );
        // No user message, or nothing it sent has a key.
        assert_eq!(
            anchor(json!([{"role": "assistant", "content": "x"}])),
            json!([])
        );
        assert_eq!(
            anchor(json!([{"role": "user", "content": [{"type": "image"}]}])),
            json!([])
        );
        assert_eq!(anchor(json!([])), json!([]));
    }

    #[test]
    fn a_response_resent_in_a_later_request_shares_its_keys() {
        let content = json!([
            {"type": "thinking", "thinking": "<REDACTED>", "signature": "sigM"},
            {"type": "text", "text": "Looking."},
            {"type": "tool_use", "id": "tuM", "name": "Read", "input": {}},
            {"type": "text", "text": "Looking."},
        ]);
        let resp = summarize(
            "api_response_body",
            json!({"id": "msg_M", "content": content}),
        );
        assert_eq!(
            resp["keys"],
            json!([key("s", "sigM"), key("x", "Looking."), key("t", "tuM")])
        );
        // The next request sends the response back as an assistant message.
        let next = summarize(
            "api_request_body",
            request(json!([
                {"role": "user", "content": "go"},
                {"role": "assistant", "content": content},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tuM"}]},
            ])),
        );
        let held: Vec<&Value> = next["keys"].as_array().unwrap().iter().collect();
        for k in resp["keys"].as_array().unwrap() {
            assert!(held.contains(&k), "{k} missing");
        }
        // The same text from the user is another key.
        assert_ne!(key("x", "Looking."), key("u", "Looking."));
        // A response with no content has no keys.
        let empty = summarize("api_response_body", json!({"id": "msg_E"}));
        assert_eq!(empty["keys"], json!([]));
    }

    #[test]
    fn response_summary_of_text_that_is_not_a_stream() {
        let s = summarize(
            "api_response_body",
            json!("{\"model\":\"claude-x\" truncated"),
        );
        assert_eq!(s["unparsed"], true);
        assert_eq!(s["model"], "claude-x");
    }

    #[test]
    fn sse_with_bad_tool_json_keeps_the_block_without_input() {
        let sse = [
            r#"data: {"type":"message_start","message":{"id":"m","content":[]}}"#,
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"X"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{cut"}}"#,
        ]
        .join("\n");
        let s = summarize("api_response_body", Value::String(sse));
        assert_eq!(s["tool_uses"][0]["input"], "");
        // The empty input a block starts with is dropped too: the input is unknown, not empty.
        let sse = [
            r#"data: {"type":"message_start","message":{"id":"m","content":[]}}"#,
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"X","input":{}}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{cut"}}"#,
        ]
        .join("\n");
        let m = reconstruct_sse(&sse).unwrap();
        assert_eq!(
            m["content"][0],
            json!({"type": "tool_use", "id": "t", "name": "X"})
        );
        let s = summarize("api_response_body", Value::String(sse));
        assert_eq!(s["tool_uses"][0]["input"], "");
    }
}
