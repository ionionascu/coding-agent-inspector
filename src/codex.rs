//! Codex-specific ingestion.
//!
//! Codex logs a message between two of its agents (a spawn, a result) as two
//! `codex.agent_communication` events: the send names the sending thread (`sender_thread_id`),
//! which gives it a session (see `model::session_of`), but the receive names only the message
//! (`communication_id`). The receive is filed with the session of its send, which Codex logs
//! first; within a batch the order does not matter. The index is seeded from the stored events at
//! startup, so a receive that arrives after a restart still finds its send. A receive that comes
//! before its send, in an earlier batch, stays without a session: its deduplication key does not
//! depend on the session (see `store::dedupe_key`), so a resent copy is still known as the same.

use crate::model::{Event, PREVIEW_CHARS, UNKNOWN_SESSION, truncate_strings};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Mutex;

pub const AGENT_COMMUNICATION: &str = "codex.agent_communication";
pub const TOOL_RESULT: &str = "codex.tool_result";
/// Messages remembered at most; past this the index starts over (a receive follows its send at
/// once, so only the latest messages matter).
const MAX_MESSAGES: usize = 100_000;

/// What the page needs from a Codex tool result whose arguments or output reach the browser cut
/// off (longer than `PREVIEW_CHARS`): the output's size in bytes, the arguments parsed (their
/// long strings cut, so the command preview still ends in `…` and the page reads the rest from
/// the stored event), and the files a patch names. `None` when nothing is cut.
pub fn tool_summary(e: &Event) -> Option<Value> {
    if e.name != TOOL_RESULT {
        return None;
    }
    let long = |k: &str| {
        e.attrs
            .get(k)
            .and_then(Value::as_str)
            .filter(|s| s.chars().count() > PREVIEW_CHARS)
    };
    let (output, args) = (long("output"), long("arguments"));
    if output.is_none() && args.is_none() {
        return None;
    }
    let mut sum = Map::new();
    if let Some(o) = output {
        sum.insert("output_bytes".into(), json!(o.len()));
    }
    if let Some(a) = args {
        let parsed = serde_json::from_str::<Value>(a)
            .ok()
            .filter(Value::is_object);
        if e.attrs.get("tool_name").and_then(Value::as_str) == Some("apply_patch") {
            let patch = match &parsed {
                Some(v) => ["input", "patch"]
                    .iter()
                    .find_map(|k| v.get(*k).and_then(Value::as_str)),
                None => Some(a),
            };
            let files = patch.map(patch_files).unwrap_or_default();
            if !files.is_empty() {
                sum.insert("files".into(), json!(files));
            }
        }
        if let Some(mut v) = parsed {
            truncate_strings(&mut v, PREVIEW_CHARS, &mut false);
            sum.insert("args".into(), v);
        }
    }
    Some(Value::Object(sum))
}

/// The files a patch adds, updates or deletes (`*** Update File: <path>`).
fn patch_files(patch: &str) -> Vec<&str> {
    patch
        .lines()
        .filter_map(|l| {
            ["*** Add File: ", "*** Update File: ", "*** Delete File: "]
                .iter()
                .find_map(|p| l.strip_prefix(p))
        })
        .map(str::trim)
        .collect()
}

/// The thread an event belongs to, as `threadOf` in assets/codex.js reads it.
fn thread_of(e: &Event) -> &str {
    e.attrs
        .get("conversation.id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&e.session_id)
}

/// The subagent whose thread an event of the session `root` belongs to; none for the main agent's
/// or another agent's event.
pub fn subagent_thread<'a>(e: &'a Event, root: &str) -> Option<&'a str> {
    let t = thread_of(e);
    (e.name.starts_with("codex.") && t != root).then_some(t)
}

/// The name of each thread's agent: the last part of its path (`/root/<name>`), from the first
/// event that tells it.
pub fn agent_names<'a>(events: impl IntoIterator<Item = &'a Event>) -> HashMap<String, String> {
    let mut names = HashMap::new();
    for e in events {
        let path = e.attrs.get("agent_name").and_then(Value::as_str);
        if e.name.starts_with("codex.")
            && let Some(p) = path.filter(|p| !p.is_empty())
        {
            let last = p.split('/').rfind(|s| !s.is_empty()).unwrap_or(p);
            names
                .entry(thread_of(e).to_string())
                .or_insert_with(|| last.to_string());
        }
    }
    names
}

/// How long a model call took, from its events in order, as assets/codex.js tells it: from its
/// request to its end. The `duration_ms` Codex logs with a request is only how long sending it
/// took, so it counts for a request that failed, which is its own end, and never for one that waits.
pub fn call_duration<'a>(events: impl IntoIterator<Item = &'a Event>) -> Option<i64> {
    let calls: Vec<&Event> = events
        .into_iter()
        .filter(|e| {
            matches!(
                e.name.as_str(),
                "codex.websocket_request"
                    | "codex.api_request"
                    | "codex.sse_event"
                    | "codex.websocket_event"
            )
        })
        .collect();
    let failed = |e: &Event| {
        let ok = e.attrs.get("success");
        ok.is_some_and(|v| v != &json!(true) && v != "true")
            || e.attrs.get("error.message").is_some_and(|v| v != "")
    };
    match calls[..] {
        [] => None,
        [e] if e.name.ends_with("_request") && !failed(e) => None,
        [e] => match e.attrs.get("duration_ms")? {
            Value::String(s) => s.parse().ok(),
            v => v.as_i64(),
        },
        [first, .., last] => Some(last.ts_ms - first.ts_ms),
    }
}

#[derive(Default)]
pub struct Messages {
    session_of: Mutex<HashMap<String, String>>,
}

fn message_id(e: &Event) -> Option<&str> {
    if e.name != AGENT_COMMUNICATION {
        return None;
    }
    e.attrs
        .get("communication_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

impl Messages {
    pub fn new<'a>(stored: impl IntoIterator<Item = &'a Event>) -> Messages {
        let m = Messages::default();
        for e in stored {
            m.learn(e);
        }
        m
    }

    /// Remember the session of a message whose event names one.
    fn learn(&self, e: &Event) {
        if e.session_id == UNKNOWN_SESSION {
            return;
        }
        if let Some(id) = message_id(e) {
            let mut map = self.session_of.lock().unwrap();
            if map.len() >= MAX_MESSAGES && !map.contains_key(id) {
                map.clear();
            }
            map.insert(id.to_string(), e.session_id.clone());
        }
    }

    /// File the message events of one batch: first remember the session of every message whose
    /// event names one, then file the others with it, whatever their order in the batch.
    pub fn resolve_batch(&self, events: &mut [Event]) {
        for e in events.iter() {
            self.learn(e);
        }
        for e in events.iter_mut() {
            self.resolve(e);
        }
    }

    /// File a message event without a session with its message's other event, and remember the
    /// session of one that has it.
    pub fn resolve(&self, e: &mut Event) {
        if e.session_id != UNKNOWN_SESSION {
            self.learn(e);
            return;
        }
        let Some(id) = message_id(e) else { return };
        if let Some(s) = self.session_of.lock().unwrap().get(id) {
            e.session_id = s.clone();
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.session_of.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::from_log;
    use crate::otlp::RawLog;
    use serde_json::{Map, json};

    fn codex_log(attrs: Value) -> Event {
        let mut resource = Map::new();
        resource.insert("service.name".into(), json!("codex_exec"));
        from_log(
            RawLog {
                resource,
                scope: String::new(),
                time_ns: 1,
                observed_ns: 0,
                severity: String::new(),
                body: None,
                attrs: attrs.as_object().cloned().unwrap(),
                event_name: String::new(),
            },
            0,
        )
    }
    fn send(id: &str, thread: &str) -> Event {
        codex_log(
            json!({"event.name": AGENT_COMMUNICATION, "communication_id": id, "state": "send", "sender_thread_id": thread}),
        )
    }
    fn receive(id: &str) -> Event {
        codex_log(
            json!({"event.name": AGENT_COMMUNICATION, "communication_id": id, "state": "receive"}),
        )
    }

    fn tool_result(attrs: Value) -> Event {
        let mut a = json!({"event.name": TOOL_RESULT, "conversation.id": "t", "call_id": "c"});
        a.as_object_mut()
            .unwrap()
            .extend(attrs.as_object().cloned().unwrap());
        codex_log(a)
    }

    #[test]
    fn a_cut_off_tool_result_is_summarized_from_the_whole_event() {
        // Short: nothing is cut, no summary.
        let short = tool_result(
            json!({"tool_name": "exec_command", "arguments": "{\"cmd\":\"ls\"}", "output": "ok"}),
        );
        assert_eq!(tool_summary(&short), None);
        // A long command and output (multi-byte, so bytes and characters differ).
        let cmd = format!("cat > out.txt <<'EOF'\n{}\nEOF", "é".repeat(700));
        let output = "ü".repeat(1000);
        let e = tool_result(json!({"tool_name": "exec_command",
            "arguments": serde_json::to_string(&json!({"cmd": cmd, "yield_time_ms": 1000})).unwrap(), "output": output}));
        let s = tool_summary(&e).unwrap();
        assert_eq!(s["output_bytes"], 2000);
        let previewed = s["args"]["cmd"].as_str().unwrap();
        assert!(previewed.starts_with("cat > out.txt <<'EOF'"));
        assert!(previewed.ends_with('…'), "cut like every preview");
        assert_eq!(previewed.chars().count(), PREVIEW_CHARS + 1);
        assert_eq!(s["args"]["yield_time_ms"], 1000);
        assert!(s.get("files").is_none());
        // Only the output is long.
        let e = tool_result(json!({"tool_name": "x", "arguments": "{}", "output": output}));
        assert_eq!(tool_summary(&e).unwrap(), json!({"output_bytes": 2000}));
        // A long free-form patch, and one inside JSON: every file it names.
        let patch = format!(
            "*** Begin Patch\n*** Update File: a.rs\n{}*** Add File: late.rs\n+1\n*** Delete File: old.rs\n*** End Patch",
            "+z\n".repeat(400)
        );
        let e = tool_result(
            json!({"tool_name": "apply_patch", "arguments": patch, "output": "Success."}),
        );
        assert_eq!(
            tool_summary(&e).unwrap(),
            json!({"files": ["a.rs", "late.rs", "old.rs"]})
        );
        let wrapped = serde_json::to_string(&json!({"patch": patch})).unwrap();
        let e = tool_result(json!({"tool_name": "apply_patch", "arguments": wrapped}));
        let s = tool_summary(&e).unwrap();
        assert_eq!(s["files"], json!(["a.rs", "late.rs", "old.rs"]));
        assert!(s["args"]["patch"].as_str().unwrap().ends_with('…'));
        // A patch that names no file, a script that is not JSON, and other events: no fields.
        let e = tool_result(
            json!({"tool_name": "apply_patch", "arguments": format!("{{\"other\":\"{}\"}}", "q".repeat(700))}),
        );
        assert!(tool_summary(&e).unwrap().get("files").is_none());
        let e = tool_result(json!({"tool_name": "exec", "arguments": "text(1);".repeat(100)}));
        assert_eq!(tool_summary(&e).unwrap(), json!({}));
        let mut other = e.clone();
        other.name = "codex.tool_decision".into();
        assert_eq!(tool_summary(&other), None);
    }

    #[test]
    fn the_browser_gets_the_summary_with_the_cut_event() {
        let e = tool_result(
            json!({"tool_name": "exec_command", "arguments": "{}", "output": "o".repeat(900)}),
        );
        let v = e.lite_json();
        assert_eq!(v["truncated"], true);
        assert_eq!(v["summary"]["output_bytes"], 900);
        assert_eq!(
            v["attrs"]["output"].as_str().unwrap().chars().count(),
            PREVIEW_CHARS + 1
        );
    }

    #[test]
    fn a_receive_gets_the_session_of_its_send() {
        let m = Messages::default();
        let mut s = send("c1", "thread-a");
        assert_eq!(s.session_id, "thread-a");
        m.resolve(&mut s);
        let mut r = receive("c1");
        assert_eq!(r.session_id, UNKNOWN_SESSION);
        m.resolve(&mut r);
        assert_eq!(r.session_id, "thread-a");
        // Another message is not mixed up with it.
        let mut other = receive("c2");
        m.resolve(&mut other);
        assert_eq!(other.session_id, UNKNOWN_SESSION);
    }

    #[test]
    fn only_codex_messages_are_resolved() {
        let m = Messages::default();
        m.resolve(&mut send("c1", "thread-a"));
        // An event of another name, even with the same id, keeps its own session.
        let mut e = codex_log(json!({"event.name": "codex.user_prompt", "communication_id": "c1"}));
        m.resolve(&mut e);
        assert_eq!(e.session_id, UNKNOWN_SESSION);
        // A message without an id, or with an empty one, is left alone and not remembered.
        let mut blank = codex_log(
            json!({"event.name": AGENT_COMMUNICATION, "communication_id": "", "sender_thread_id": "t"}),
        );
        m.resolve(&mut blank);
        let mut none = codex_log(json!({"event.name": AGENT_COMMUNICATION, "state": "receive"}));
        m.resolve(&mut none);
        assert_eq!(none.session_id, UNKNOWN_SESSION);
        assert_eq!(m.len(), 1);
    }

    #[test]
    fn in_a_batch_a_receive_finds_a_send_that_follows_it() {
        let m = Messages::default();
        let mut batch = [receive("c1"), send("c1", "thread-a"), receive("c2")];
        m.resolve_batch(&mut batch);
        assert_eq!(batch[0].session_id, "thread-a");
        assert_eq!(batch[1].session_id, "thread-a");
        assert_eq!(batch[2].session_id, UNKNOWN_SESSION);
    }

    #[test]
    fn the_index_is_seeded_from_stored_events() {
        let stored = [send("c1", "thread-a"), receive("c9")];
        let m = Messages::new(stored.iter());
        assert_eq!(m.len(), 1, "an event without a session teaches nothing");
        let mut r = receive("c1");
        m.resolve(&mut r);
        assert_eq!(r.session_id, "thread-a");
    }

    #[test]
    fn the_index_starts_over_when_full() {
        let m = Messages::default();
        for i in 0..MAX_MESSAGES {
            m.resolve(&mut send(&format!("c{i}"), "t"));
        }
        assert_eq!(m.len(), MAX_MESSAGES);
        // Seeing a known message again does not clear it.
        m.resolve(&mut send("c0", "t"));
        assert_eq!(m.len(), MAX_MESSAGES);
        m.resolve(&mut send("new", "t2"));
        assert_eq!(m.len(), 1);
        let mut r = receive("new");
        m.resolve(&mut r);
        assert_eq!(r.session_id, "t2");
    }

    fn call(name: &str, ts_ms: i64, attrs: Value) -> Event {
        serde_json::from_value(json!({"kind": "log", "name": name, "ts_ms": ts_ms, "session_id": "root", "received_ms": 1, "attrs": attrs}))
            .unwrap()
    }

    #[test]
    fn a_call_lasts_from_its_request_to_its_end() {
        let sent = |a| call("codex.websocket_request", 1_000, a);
        let done = call(
            "codex.sse_event",
            3_000,
            json!({"event.kind": "response.completed"}),
        );
        let ok = json!({"success": "true", "duration_ms": "0"});
        let prompt = call("codex.user_prompt", 1, json!({"duration_ms": 9}));
        assert_eq!(
            call_duration([&prompt, &sent(ok.clone()), &done]),
            Some(2_000)
        );
        assert_eq!(call_duration([&sent(ok)]), None, "it still waits");
        assert_eq!(call_duration([&prompt]), None, "no call");
        // A request that failed is its own end.
        for failed in [
            json!({"success": "false", "duration_ms": "40"}),
            json!({"success": false, "duration_ms": 40}),
            json!({"error.message": "no route", "duration_ms": 40}),
        ] {
            assert_eq!(call_duration([&sent(failed)]), Some(40));
        }
        assert_eq!(call_duration([&done]), None, "its request was not captured");
    }

    #[test]
    fn a_subagent_is_a_thread_apart_named_by_its_path() {
        let on = |thread: &str, a: Value| {
            let mut e = call("codex.tool_result", 1, a);
            e.attrs.insert("conversation.id".into(), thread.into());
            e
        };
        let own = call("codex.tool_result", 1, json!({}));
        let other = call("api_request", 1, json!({"conversation.id": "kid"}));
        assert_eq!(subagent_thread(&on("kid", json!({})), "root"), Some("kid"));
        assert_eq!(subagent_thread(&on("root", json!({})), "root"), None);
        assert_eq!(subagent_thread(&own, "root"), None);
        assert_eq!(subagent_thread(&other, "root"), None, "not Codex's");
        let names = agent_names(&[
            on("kid", json!({"agent_name": ""})),
            on("kid", json!({"agent_name": "/root/helper"})),
            on("kid", json!({"agent_name": "/root/late"})),
            on("odd", json!({"agent_name": "/"})),
            other,
        ]);
        assert_eq!(
            names,
            HashMap::from([
                ("kid".to_string(), "helper".to_string()),
                ("odd".to_string(), "/".to_string())
            ])
        );
    }
}
