//! What one model request adds to its conversation and what its response says, read from their
//! bodies in the inspector's format (`proxy::canonical`): for session-compare's cells and
//! questions, and for the notes of the flow's model calls (`GET /api/digest/{id}`).

use crate::explain::clip;
use crate::model::{fnv64, rebuild_sse};
use serde_json::{Value, json};

#[derive(Debug, Default, PartialEq)]
pub struct Digest {
    /// The texts a request adds to the conversation, without Claude Code's reminders.
    pub input: Vec<String>,
    /// `prompt_key` of all those texts, whole.
    pub input_key: Option<String>,
    /// The tool results a request adds: call id, text, whether it says the call failed.
    pub results: Vec<(String, String, bool)>,
    /// How many of its messages come before those it adds.
    pub before: usize,
    /// How many of the agent's own notes among what it adds are not in `input`: texts that hold a
    /// reminder or tell of a local command, and messages of the role "system".
    pub left_out: usize,
    /// A response's text, its thinking (when it was not redacted) and the calls it asks for:
    /// id, name, input.
    pub text: String,
    pub thinking: String,
    /// It holds thinking whose text it does not tell.
    pub thinking_hidden: bool,
    pub tools: Vec<(String, String, Value)>,
    pub stop_reason: Option<String>,
    pub stop_details: Option<Value>,
    /// The types of the other blocks a request adds or a response holds (an image, say).
    pub others: Vec<String>,
}

/// The most characters of one text, and the most texts, results, calls or other blocks of a body,
/// that the page gets for a note.
const PAGE_CHARS: usize = 4_000;
const PAGE_PARTS: usize = 20;

/// What the page shows of a body in a note, each text cut to its start, with its whole length
/// (`chars`), and how many parts of a list were left out (`more_…`). None when the body can't be
/// read as a request or a response (one logged cut short, say): that it says nothing is not known.
pub fn for_page(request: bool, body: &Value) -> Option<Value> {
    fn list<T>(v: &mut Value, key: &str, all: &[T], show: impl Fn(&T) -> Value) {
        v[key] = all.iter().take(PAGE_PARTS).map(show).collect();
        if all.len() > PAGE_PARTS {
            v[format!("more_{key}")] = (all.len() - PAGE_PARTS).into();
        }
    }
    let text = |s: &str| json!({"text": s.chars().take(PAGE_CHARS).collect::<String>(), "chars": s.chars().count()});
    let mut v = json!({});
    if request {
        body.get("messages")?.as_array()?;
        let d = Digest::of_request(body, usize::MAX);
        v["before"] = d.before.into();
        v["left_out"] = d.left_out.into();
        list(&mut v, "texts", &d.input, |t| text(t));
        list(&mut v, "results", &d.results, |(id, t, bad)| {
            let mut r = text(t);
            r["id"] = id.clone().into();
            r["error"] = (*bad).into();
            r
        });
        list(&mut v, "others", &d.others, |t| t.clone().into());
    } else {
        let rebuilt = body.as_str().and_then(rebuild_sse).map(|r| r.msg);
        let msg = rebuilt.as_ref().unwrap_or(body);
        msg.get("content")?;
        let d = Digest::of_response(msg, usize::MAX);
        v["text"] = text(&d.text);
        v["thinking"] = text(&d.thinking);
        v["thinking_hidden"] = d.thinking_hidden.into();
        v["stop_reason"] = d.stop_reason.into();
        list(&mut v, "tools", &d.tools, |(id, name, input)| {
            let mut t = text(&input_text(input));
            t["id"] = id.clone().into();
            t["name"] = name.clone().into();
            t
        });
        list(&mut v, "others", &d.others, |t| t.clone().into());
    }
    Some(v)
}

/// A tool call's input to read: a field a line, its texts as they are, not escaped as in JSON.
pub(crate) fn input_text(input: &Value) -> String {
    let plain = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
    match input {
        Value::Object(o) => o
            .iter()
            .map(|(k, v)| format!("{k}: {}", plain(v)))
            .collect::<Vec<_>>()
            .join("\n"),
        v => plain(v),
    }
}

impl Digest {
    /// What a request adds: its messages after the last one of the model. A request that resends
    /// the whole conversation repeats everything before that. `keep`: the most characters kept of
    /// one text (its start and its end).
    pub fn of_request(body: &Value, keep: usize) -> Digest {
        let mut d = Digest::default();
        let kept = |s: &str| clip(s.trim(), keep, &mut false);
        let mut whole = vec![];
        let none = vec![];
        let msgs = body
            .get("messages")
            .and_then(Value::as_array)
            .unwrap_or(&none);
        let from = msgs
            .iter()
            .rposition(|m| text_of(m, "role") == Some("assistant"))
            .map_or(0, |i| i + 1);
        // A message of the role "system" (seen in Claude Code 2.1.335) is the agent's own notice to
        // its model, such as which tools there are: nothing that you or a tool gave it.
        d.before = from;
        for m in &msgs[from..] {
            if text_of(m, "role") == Some("system") {
                d.left_out += 1;
                continue;
            }
            let given = blocks(m.get("content"));
            for (i, b) in given.iter().enumerate() {
                match text_of(b, "type") {
                    Some("text") if ran_locally(&given[i..]) => d.left_out += 1,
                    Some("text") => {
                        let sent = text_of(b, "text").unwrap_or("");
                        let t = without_reminders(sent);
                        d.left_out += usize::from(t.len() < sent.len());
                        if !t.trim().is_empty() {
                            d.input.push(kept(&t));
                            whole.push(t);
                        }
                    }
                    Some("tool_result") => d.results.push((
                        text_of(b, "tool_use_id").unwrap_or("").to_string(),
                        kept(&result_text(b.get("content"))),
                        b.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                    )),
                    t => d.others.push(t.unwrap_or("content").to_string()),
                }
            }
        }
        d.input_key = prompt_key(&whole.join("\n"));
        d
    }

    /// What a response says. `keep` as in `of_request`.
    pub fn of_response(body: &Value, keep: usize) -> Digest {
        let kept = |s: &str| clip(s.trim(), keep, &mut false);
        // Saved as its event stream, or as the message.
        let rebuilt = body.as_str().and_then(rebuild_sse).map(|r| r.msg);
        let msg = rebuilt.as_ref().unwrap_or(body);
        let mut d = Digest {
            stop_reason: text_of(msg, "stop_reason").map(str::to_string),
            stop_details: msg.get("stop_details").filter(|v| !v.is_null()).cloned(),
            ..Digest::default()
        };
        let (mut texts, mut thinking) = (vec![], vec![]);
        for b in blocks(msg.get("content")) {
            match text_of(&b, "type") {
                Some("text") => texts.extend(text_of(&b, "text").map(str::to_string)),
                Some("thinking" | "redacted_thinking") => match text_of(&b, "thinking")
                    .filter(|t| !t.trim().is_empty() && *t != "<REDACTED>")
                {
                    Some(t) => thinking.push(t.to_string()),
                    None => d.thinking_hidden = true,
                },
                Some("tool_use" | "server_tool_use") => d.tools.push((
                    text_of(&b, "id").unwrap_or("").to_string(),
                    text_of(&b, "name").unwrap_or("").to_string(),
                    b.get("input").cloned().unwrap_or(Value::Null),
                )),
                // A switch to another model: the page tells it from the event's summary.
                Some("fallback") => {}
                t => d.others.push(t.unwrap_or("content").to_string()),
            }
        }
        d.text = kept(&texts.join("\n\n"));
        d.thinking = kept(&thinking.join("\n\n"));
        d
    }
}

fn blocks(content: Option<&Value>) -> Vec<Value> {
    match content {
        Some(Value::String(s)) => vec![json!({"type": "text", "text": s})],
        Some(Value::Array(a)) => a.clone(),
        _ => vec![],
    }
}

/// A text without the `<system-reminder>` blocks Claude Code adds to what you wrote.
pub fn without_reminders(s: &str) -> String {
    let (mut out, mut rest) = (String::new(), s);
    while let Some(i) = rest.find("<system-reminder>") {
        out.push_str(&rest[..i]);
        const END: &str = "</system-reminder>";
        match rest[i..].find(END) {
            Some(j) => rest = &rest[i + j + END.len()..],
            None => rest = "",
        }
    }
    out.push_str(rest);
    out
}

/// Whether the first of these blocks is Claude Code's note of a command it ran itself (/clear): its
/// caveat, its name or what it printed, each a text of its own before your prompt (seen in Claude
/// Code 2.1.356). A command that asks the model something has a name too, but printed nothing.
fn ran_locally(blocks: &[Value]) -> bool {
    let starts = |i: usize, tag: &str| {
        let t = blocks.get(i).and_then(|b| text_of(b, "text"));
        t.is_some_and(|t| t.trim_start().starts_with(tag))
    };
    let printed = |i| starts(i, "<local-command-std");
    starts(0, "<local-command-caveat>") || printed(0) || (starts(0, "<command-name>") && printed(1))
}

/// What tells whether two sessions were given the same prompt: a hash of the whole text, without
/// Claude Code's reminders. Its spacing counts, as code indented otherwise is another program: only
/// blank lines before it, blanks after it and the kind of line ends don't. None of an empty one.
pub fn prompt_key(s: &str) -> Option<String> {
    let s = without_reminders(s).replace("\r\n", "\n");
    let s = s.trim_end();
    // The first line keeps its indentation.
    let blank = s.len() - s.trim_start().len();
    let from = s[..blank].rfind('\n').map_or(0, |i| i + 1);
    (!s.is_empty()).then(|| fnv64(&s.as_bytes()[from..]))
}

fn result_text(content: Option<&Value>) -> String {
    blocks(content)
        .iter()
        .map(|b| match text_of(b, "text") {
            Some(t) => t.to_string(),
            None => format!("[{}]", text_of(b, "type").unwrap_or("content")),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn text_of<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of_request(body: &Value) -> Digest {
        Digest::of_request(body, 40_000)
    }
    fn of_response(body: &Value) -> Digest {
        Digest::of_response(body, 40_000)
    }

    #[test]
    fn what_a_local_command_printed_is_no_part_of_your_prompt() {
        let of = |texts: &[&str]| {
            let c: Vec<_> = texts
                .iter()
                .map(|t| json!({"type": "text", "text": t}))
                .collect();
            of_request(&json!({"messages": [{"role": "user", "content": c}]}))
        };
        let plain = of(&["Fix it"]);
        let cleared = of(&[
            "<local-command-caveat>Not sent to you</local-command-caveat>",
            "<command-name>/clear</command-name>\n<command-args></command-args>",
            "<local-command-stdout></local-command-stdout>",
            "Fix it",
        ]);
        assert_eq!(cleared.input, ["Fix it"]);
        assert_eq!(cleared.input_key, plain.input_key);
        // A command that asks the model is what you typed.
        let review = of(&["<command-name>/review</command-name>", "Review this"]);
        assert_eq!(review.input.len(), 2);
    }

    #[test]
    fn a_request_digest_holds_only_what_it_adds() {
        let d = of_request(&json!({"messages": [
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {}}]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": [{"type": "text", "text": "no"}, {"type": "image"}]},
                {"type": "text", "text": "<system-reminder>be kind</system-reminder>\n go on <system-reminder>cut"},
                {"type": "text", "text": "<system-reminder>only this</system-reminder>"},
            ]},
            {"role": "system", "content": "These tools are now available"},
        ]}));
        assert_eq!(d.input, ["go on"]);
        assert_eq!(d.results, [("t1".into(), "no\n[image]".into(), true)]);
        assert_eq!(of_request(&json!("damaged")), Digest::default());
    }

    #[test]
    fn a_response_digest_reads_a_message_and_an_event_stream() {
        let d = of_response(
            &json!({"stop_reason": "refusal", "stop_details": {"category": "cyber"}, "content": [
            {"type": "thinking", "thinking": "hm"}, {"type": "thinking", "thinking": "<REDACTED>"},
            {"type": "text", "text": "a"}, {"type": "text", "text": "b"},
            {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}]}),
        );
        assert_eq!((d.text.as_str(), d.thinking.as_str()), ("a\n\nb", "hm"));
        assert_eq!(
            d.tools,
            [("t1".into(), "Bash".into(), json!({"command": "ls"}))]
        );
        assert_eq!(d.stop_reason.as_deref(), Some("refusal"));
        assert_eq!(d.stop_details, Some(json!({"category": "cyber"})));
        let sse = [
            json!({"type": "message_start", "message": {"model": "m", "content": [], "usage": {}}}),
            json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
            json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "streamed"}}),
            json!({"type": "content_block_stop", "index": 0}),
            json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {}}),
        ]
        .iter()
        .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap()))
        .collect::<String>();
        let d = of_response(&json!(sse));
        assert_eq!(
            (d.text.as_str(), d.stop_reason.as_deref()),
            ("streamed", Some("end_turn"))
        );
    }

    #[test]
    fn what_a_body_holds_beside_texts_and_tools_is_passed_over() {
        let d = of_request(
            &json!({"messages": [{"role": "user", "content": null}, {"role": "user", "content": [{"type": "image"}, {"type": "text", "text": "see"}]}]}),
        );
        assert_eq!(d.input, ["see"]);
        let d = of_response(
            &json!({"content": [{"type": "redacted_thinking", "data": "x"}, {"type": "text", "text": "ok"}]}),
        );
        assert_eq!((d.text.as_str(), d.thinking.as_str()), ("ok", ""));
    }

    #[test]
    fn a_digest_counts_what_it_leaves_out_and_names_what_is_no_text() {
        let d = of_request(&json!({"messages": [
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": "ok"},
            {"role": "system", "content": "These tools are now available"},
            {"role": "user", "content": [
                {"type": "text", "text": "<system-reminder>only this</system-reminder>"},
                {"type": "text", "text": "go on"},
                {"type": "image"}, {}]},
        ]}));
        assert_eq!((d.before, d.left_out), (2, 2));
        assert_eq!(d.others, ["image", "content"]);
        let d = of_response(&json!({"content": [
            {"type": "thinking", "thinking": ""}, {"type": "fallback"},
            {"type": "web_search_tool_result"}]}));
        assert!(d.thinking_hidden);
        assert_eq!(d.others, ["web_search_tool_result"]);
        assert!(
            !of_response(&json!({"content": [{"type": "thinking", "thinking": "hm"}]}))
                .thinking_hidden
        );
    }

    #[test]
    fn the_page_gets_the_start_of_each_text_its_length_and_how_much_is_left_out() {
        let long = "é".repeat(PAGE_CHARS + 5);
        let results: Vec<_> = (0..PAGE_PARTS + 3)
            .map(|i| json!({"type": "tool_result", "tool_use_id": format!("t{i}"), "content": "out", "is_error": i == 0}))
            .collect();
        let v = for_page(
            true,
            &json!({"messages": [{"role": "user", "content": long}, {"role": "user", "content": results}]}),
        )
        .unwrap();
        assert_eq!(v["texts"][0]["chars"], PAGE_CHARS + 5);
        assert_eq!(v["texts"][0]["text"], "é".repeat(PAGE_CHARS));
        assert!(v.get("more_texts").is_none());
        assert_eq!(v["results"].as_array().unwrap().len(), PAGE_PARTS);
        assert_eq!(v["more_results"], 3);
        assert_eq!(
            v["results"][0],
            json!({"id": "t0", "text": "out", "chars": 3, "error": true})
        );
        assert_eq!((&v["before"], &v["left_out"]), (&json!(0), &json!(0)));

        let v = for_page(
            false,
            &json!({"stop_reason": "tool_use", "content": [{"type": "text", "text": "On it"},
            {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "a\nb", "timeout": 5}}]}),
        )
        .unwrap();
        assert_eq!(v["text"], json!({"text": "On it", "chars": 5}));
        assert_eq!(v["stop_reason"], "tool_use");
        assert_eq!(
            v["tools"],
            json!([{"id": "t1", "name": "Bash", "text": "command: a\nb\ntimeout: 5", "chars": 23}])
        );
    }

    #[test]
    fn a_body_that_cannot_be_read_is_not_an_empty_one() {
        for body in [
            json!("{\"messages\": [{\"ro"),
            json!({"error": "x"}),
            json!(null),
        ] {
            assert_eq!(for_page(true, &body), None, "{body}");
            assert_eq!(for_page(false, &body), None, "{body}");
        }
        assert_eq!(
            for_page(true, &json!({"messages": []})).unwrap()["texts"],
            json!([])
        );
        assert_eq!(
            for_page(false, &json!({"content": []})).unwrap()["text"]["chars"],
            0
        );
        let sse = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"content\":[]}}\n\n";
        assert!(for_page(false, &json!(sse)).is_some());
        assert_eq!(input_text(&json!("raw")), "raw");
    }
}
