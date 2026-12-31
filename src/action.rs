//! What one tool call was asked to do and what came back, for the note of the flow's action blocks
//! (`GET /api/action`). Read from the stored events and bodies when the page asks, never stored: the
//! start of each text first, and a whole one only when you open it.

use crate::digest::{Digest, input_text};
use crate::explain::{self, Inputs, Output, Outputs};
use crate::model::Event;
use crate::provenance::{Reason, executed_input};
use crate::store::Store;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

/// The characters of each text the page gets first.
const PREVIEW_CHARS: usize = 1_000;
/// The most characters of a text opened whole: far more than an agent gives its model of one
/// result, and what a browser still lays out at once.
const WHOLE_CHARS: usize = 1_000_000;
/// The most response bodies read for the one that asked for a call. Its telemetry and the proxy can
/// hold one each.
const MAX_ASKING: usize = 4;

/// Reads a body event's body, or tells why it can't.
pub type Load<'a> =
    &'a (dyn Fn(Arc<Event>) -> BoxFuture<'static, Result<Value, Reason>> + Send + Sync);

/// The texts of an action, as the page names them.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Part {
    Asked,
    Ran,
    Result,
}

/// A tool call's input and result, whole.
#[derive(Debug, Default)]
pub struct Action {
    /// What its model asked for.
    asked: Option<String>,
    /// `asked` is from the response that asked, not from the agent's logs, which can cut it.
    from_response: bool,
    /// What ran, when that differs, and the names of its values that were not logged whole.
    ran: Option<String>,
    ran_cut: Vec<String>,
    /// The result, whether it says the call failed, and how the agent's telemetry cut it.
    result: Option<(String, bool, Option<String>)>,
    /// Without a result: why, as a code.
    missing: Option<&'static str>,
}

fn cut(text: &str, max: usize) -> Value {
    json!({"text": text.chars().take(max).collect::<String>(), "chars": text.chars().count()})
}

impl Action {
    /// What the page shows first: the start of each text, with its whole length.
    pub fn preview(&self) -> Value {
        let text = |t: &Option<String>| t.as_deref().map(|t| cut(t, PREVIEW_CHARS));
        let result = self.result.as_ref().map(|(t, error, note)| {
            let mut v = cut(t, PREVIEW_CHARS);
            v["error"] = (*error).into();
            v["note"] = note.clone().into();
            v
        });
        json!({
            "asked": text(&self.asked),
            "from_response": self.from_response,
            "ran": text(&self.ran),
            "ran_cut": self.ran_cut,
            "result": result,
            "missing": self.missing,
        })
    }

    /// One text whole, up to `WHOLE_CHARS`; none when there is no such text.
    pub fn whole(&self, part: Part) -> Option<Value> {
        let text = match part {
            Part::Asked => self.asked.as_deref(),
            Part::Ran => self.ran.as_deref(),
            Part::Result => self.result.as_ref().map(|(t, ..)| t.as_str()),
        };
        text.map(|t| cut(t, WHOLE_CHARS))
    }

    /// The call `call` of the stored session `session` (a Codex subagent's thread is one of its own);
    /// none when nothing stored there names it.
    pub async fn read(store: &Store, load: Load<'_>, session: &str, call: &str) -> Option<Action> {
        // The call's own events, and the responses that list it.
        let (events, mut asking) = store.with_view(|v| {
            let (mut events, mut asking) = (vec![], vec![]);
            for e in v.session_since(session, 0).1 {
                if explain::CALL_EVENTS.contains(&e.name.as_str()) {
                    if explain::call_id(e) == Some(call) {
                        events.push(e.clone());
                    }
                } else if e.name == "api_response_body" && lists(e, call) {
                    asking.push(e.clone());
                }
            }
            (events, asking)
        });
        let from_ms = events.iter().chain(&asking).map(|e| e.ts_ms).min()?;
        let mut a = Action::default();

        // The first response to list a call asked for it.
        asking.sort_by_key(|e| (e.ts_ms, e.id));
        let mut asked = None;
        for e in asking.into_iter().take(MAX_ASKING) {
            if let Ok(body) = load(e).await {
                let tools = Digest::of_response(&body, usize::MAX).tools;
                asked = tools.into_iter().find(|(id, ..)| id == call);
            }
            if asked.is_some() {
                break;
            }
        }
        if let Some((_, name, input)) = asked {
            a.asked = Some(input_text(&input));
            a.from_response = true;
            if let Some((ran, cut)) = input
                .as_object()
                .and_then(|o| executed_input(&name, o, &events))
            {
                a.ran = Some(input_text(&ran));
                a.ran_cut = cut;
            }
        } else {
            let logged = Inputs::of(&events);
            let text = |t: String| match serde_json::from_str::<Value>(&t) {
                Ok(v @ Value::Object(_)) => input_text(&v),
                _ => t,
            };
            let input = logged.input.map(text);
            (a.asked, a.ran) = match logged.proposed.map(text) {
                Some(p) => (Some(p), input),
                None => (input, None),
            };
        }

        // Why the last body that could hold the result was not read.
        let unreadable = Arc::new(Mutex::new(None));
        let read = |e: Arc<Event>| -> BoxFuture<'static, Option<Value>> {
            let (body, why) = (load(e), unreadable.clone());
            Box::pin(async move {
                body.await
                    .map_err(|r| *why.lock().unwrap_or_else(PoisonError::into_inner) = Some(r))
                    .ok()
            })
        };
        let calls = HashMap::from([(call.to_string(), from_ms)]);
        let outputs = Outputs::find(store, &read, &calls, session).await;
        match outputs.of(Some(call), &events) {
            Output::Found(text, error, note) => a.result = Some((text, error, note)),
            // Codex logs the output of a call that printed nothing as an empty text.
            Output::NotLogged if events.iter().any(|e| logs_empty_output(e)) => {
                a.result = Some((String::new(), false, None));
            }
            Output::NotLogged => {
                let why = *unreadable.lock().unwrap_or_else(PoisonError::into_inner);
                a.missing = Some(why.map_or("not_logged", Reason::code));
            }
            Output::NotRead => a.missing = Some("not_read"),
        }
        Some(a)
    }
}

/// Whether a response body's summary lists the call `id`.
fn lists(e: &Event, id: &str) -> bool {
    e.summary
        .as_ref()
        .and_then(|s| s.get("tool_uses"))
        .and_then(Value::as_array)
        .is_some_and(|l| {
            l.iter()
                .any(|t| t.get("id").and_then(Value::as_str) == Some(id))
        })
}

fn logs_empty_output(e: &Event) -> bool {
    e.attrs.get("output").and_then(Value::as_str) == Some("")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;

    /// Event `id` of session `s`, logged at that time; `more` sets other fields.
    fn ev(id: u64, name: &str, attrs: Value, more: Value) -> Event {
        let mut e = json!({"id": id, "kind": "log", "name": name, "ts_ms": id, "seq": id, "session_id": "s",
            "received_ms": id, "attrs": attrs, "resource": {}});
        for (k, v) in more.as_object().unwrap() {
            e[k] = v.clone();
        }
        serde_json::from_value(e).unwrap()
    }
    /// A response that asks for call `t` with `input`.
    fn response(id: u64, input: Value) -> Event {
        let content = json!([{"type": "tool_use", "id": "t", "name": "Bash", "input": input}]);
        let mut e = ev(
            id,
            "api_response_body",
            json!({}),
            json!({"payload": {"content": content}}),
        );
        e.summarize(&e.payload.clone().unwrap());
        e
    }
    /// A request that brings back the result of call `t`.
    fn request(id: u64, content: &str, error: bool) -> Event {
        let result = json!({"type": "tool_result", "tool_use_id": "t", "content": content, "is_error": error});
        let mut e = ev(
            id,
            "api_request_body",
            json!({}),
            json!({"payload": {"messages": [{"role": "user", "content": [result]}]}}),
        );
        e.summarize(&e.payload.clone().unwrap());
        e
    }
    fn tool(id: u64, name: &str, attrs: Value) -> Event {
        let mut a = json!({"tool_use_id": "t", "tool_name": "Bash"});
        for (k, v) in attrs.as_object().unwrap() {
            a[k] = v.clone();
        }
        ev(id, name, a, json!({}))
    }
    /// A tool span whose output is `output`, cut at the content limit or not.
    fn output_span(id: u64, output: &str, cut: bool) -> Event {
        let mut e = tool(id, "claude_code.tool", json!({}));
        e.kind = "span".into();
        e.span = Some(json!({"span_id": "sp", "events": [
            {"name": "tool.output", "attrs": {"output": output, "output_truncated": cut}}]}));
        e
    }

    /// The action `t` of a session of these events; a body without a payload can't be read.
    async fn read(events: Vec<Event>) -> Option<Action> {
        let tmp = TempDir::new();
        let store = Store::open(tmp.path().join("events")).unwrap();
        store.add(events).await.unwrap();
        let load = |e: Arc<Event>| -> BoxFuture<'static, Result<Value, Reason>> {
            Box::pin(async move { e.payload.clone().ok_or(Reason::BodyMissing) })
        };
        let a = Action::read(&store, &load, "s", "t").await;
        store.shutdown();
        a
    }

    #[tokio::test]
    async fn the_input_is_the_responses_and_the_result_the_one_its_model_was_given() {
        let input = json!({"command": "ls -la\necho", "timeout": 5});
        let a = read(vec![
            response(1, input),
            tool(
                2,
                "tool_result",
                json!({"tool_input": "{\"command\":\"ls…[11 chars]\"}"}),
            ),
            request(3, "a\nb", true),
            request(4, "later", false),
        ])
        .await
        .unwrap()
        .preview();
        let asked = "command: ls -la\necho\ntimeout: 5";
        assert_eq!(a["asked"], json!({"text": asked, "chars": asked.len()}));
        assert_eq!(a["from_response"], true);
        assert_eq!((&a["ran"], &a["missing"]), (&Value::Null, &Value::Null));
        let result = json!({"text": "a\nb", "chars": 3, "error": true, "note": null});
        assert_eq!(a["result"], result);
    }

    #[tokio::test]
    async fn a_long_text_comes_as_its_start_and_whole_when_asked_for() {
        let long = "é".repeat(PREVIEW_CHARS + 500);
        let huge = "x".repeat(WHOLE_CHARS + 7);
        let a = read(vec![response(1, json!(long)), request(2, &huge, false)])
            .await
            .unwrap();
        let p = a.preview();
        let start = "é".repeat(PREVIEW_CHARS);
        assert_eq!(
            p["asked"],
            json!({"text": start, "chars": PREVIEW_CHARS + 500})
        );
        assert_eq!(a.whole(Part::Asked).unwrap()["text"], long);
        // Past the limit it is cut, with its whole length told.
        let r = a.whole(Part::Result).unwrap();
        assert_eq!(r["text"].as_str().unwrap().len(), WHOLE_CHARS);
        assert_eq!(r["chars"], WHOLE_CHARS + 7);
        assert!(a.whole(Part::Ran).is_none(), "nothing else ran");
    }

    #[tokio::test]
    async fn an_input_rewritten_before_it_ran_is_told_beside_the_one_asked_for() {
        let ran = json!({"tool_parameters": "{\"full_command\":\"echo no\"}"});
        let decided =
            json!({"decision": "accept", "tool_parameters": "{\"full_command\":\"rm x\"}"});
        let events = vec![
            response(1, json!({"command": "rm x"})),
            tool(2, "tool_decision", decided),
            tool(3, "tool_result", ran),
        ];
        // Without the response, the permission decision names what was asked for.
        for (events, from_response) in [(events.clone(), true), (events[1..].to_vec(), false)] {
            let a = read(events).await.unwrap();
            assert!(a.asked.as_deref().unwrap().contains("rm x"), "{a:?}");
            assert!(a.ran.as_deref().unwrap().contains("echo no"), "{a:?}");
            assert_eq!(a.from_response, from_response);
        }
    }

    #[tokio::test]
    async fn a_result_not_found_says_why() {
        let run = || {
            tool(
                2,
                "tool_result",
                json!({"tool_input": "{\"command\":\"ls\"}"}),
            )
        };
        let a = read(vec![run()]).await.unwrap();
        assert_eq!(a.asked.as_deref(), Some("command: ls"));
        assert_eq!((a.result, a.missing), (None, Some("not_logged")));
        // A request that holds it, whose body is gone.
        let mut gone = request(3, "x", false);
        (gone.payload, gone.payload_ref) = (None, Some("gone.json".into()));
        let a = read(vec![run(), gone.clone()]).await.unwrap();
        assert_eq!(a.missing, Some("body_missing"));
        // Another request that sends it back holds it too.
        let a = read(vec![run(), gone, request(4, "x", false)])
            .await
            .unwrap();
        assert_eq!((a.result.unwrap().0.as_str(), a.missing), ("x", None));
        // More requests that don't tell what they hold than are read for one answer.
        let untold = |id| {
            let mut e = request(id, "x", false);
            e.summary = None;
            e.payload = Some(json!({"messages": []}));
            e
        };
        let a = read((3..60).map(untold).chain([run()]).collect())
            .await
            .unwrap();
        assert_eq!(a.missing, Some("not_read"));
    }

    #[tokio::test]
    async fn an_output_the_agent_logged_is_the_result_and_says_when_it_was_cut() {
        let a = read(vec![output_span(1, "whole", false)]).await.unwrap();
        assert_eq!(a.result, Some(("whole".into(), false, None)));
        let cut = output_span(1, "sta", true);
        let a = read(vec![cut.clone()]).await.unwrap();
        let (text, _, note) = a.result.unwrap();
        assert!(text == "sta" && note.unwrap().contains("cut this output"));
        // Whole in a later request, it is taken from there.
        let a = read(vec![cut, request(2, "start and end", false)])
            .await
            .unwrap();
        assert_eq!(a.result, Some(("start and end".into(), false, None)));
        // One Codex logged as empty is a result; none logged is not.
        let codex = |attrs| {
            let mut e = tool(1, "codex.tool_result", attrs);
            e.attrs.insert("call_id".into(), "t".into());
            e.attrs.remove("tool_use_id");
            e
        };
        let a = read(vec![codex(
            json!({"output": "", "arguments": "{\"cmd\":\"true\"}"}),
        )])
        .await;
        let a = a.unwrap();
        assert_eq!(a.result, Some((String::new(), false, None)));
        assert_eq!(a.asked.as_deref(), Some("cmd: true"));
        let a = read(vec![codex(json!({}))]).await.unwrap();
        assert_eq!(
            (a.result, a.asked, a.missing),
            (None, None, Some("not_logged"))
        );
    }

    #[tokio::test]
    async fn only_the_call_of_the_session_asked_about_is_read() {
        let mut other = tool(1, "tool_result", json!({}));
        other.attrs.insert("tool_use_id".into(), "u".into());
        assert!(read(vec![other]).await.is_none());
        let mut elsewhere = request(3, "another session's", false);
        elsewhere.session_id = "s2".into();
        let mut foreign = response(1, json!({"command": "foreign"}));
        foreign.session_id = "s2".into();
        let a = read(vec![foreign, tool(2, "tool_result", json!({})), elsewhere]).await;
        let a = a.unwrap();
        assert_eq!((a.asked, a.result), (None, None));
        // A response alone tells what was asked for, also when an earlier copy can't be read.
        let mut gone = response(1, json!({}));
        (gone.payload, gone.payload_ref) = (None, Some("gone.json".into()));
        let a = read(vec![gone, response(2, json!({"command": "ls"}))])
            .await
            .unwrap();
        assert_eq!(a.asked.as_deref(), Some("command: ls"));
    }
}
