//! One format for three APIs. The inspector reads bodies in the shape of Anthropic's Messages API
//! (messages of content blocks), so OpenAI's Responses and Chat Completions bodies are put in that
//! shape when they are read. What was relayed stays on disk as it was: a stored body is converted
//! again with the running inspector's rules, and Raw JSON shows the original.
//!
//! A body comes as the relay saw it: one JSON object, the text of an event stream, or (Responses
//! over a WebSocket) a list of its events.

use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Api {
    Messages,
    Responses,
    Chat,
}

impl Api {
    pub fn name(self) -> &'static str {
        match self {
            Api::Messages => "messages",
            Api::Responses => "responses",
            Api::Chat => "chat",
        }
    }
    pub fn of(name: &str) -> Option<Api> {
        [Api::Messages, Api::Responses, Api::Chat]
            .into_iter()
            .find(|a| a.name() == name)
    }
    /// The API a POST to `path` calls; None for every other request, which is relayed unrecorded
    /// (model lists, token counts, batches).
    pub fn of_path(path: &str) -> Option<Api> {
        let p = path.trim_end_matches('/');
        if p.ends_with("/messages") {
            Some(Api::Messages)
        } else if p.ends_with("/responses") || p.ends_with("/responses/compact") {
            Some(Api::Responses)
        } else if p.ends_with("/chat/completions") {
            Some(Api::Chat)
        } else {
            None
        }
    }
}

fn text<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}
fn list<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}
fn kind(v: &Value) -> &str {
    text(v, "type").unwrap_or("")
}

/// A request body in the inspector's format. One that is no JSON object stays as it is.
pub fn request(api: Api, body: &Value) -> Value {
    match (api, body) {
        (Api::Responses, Value::Object(o)) => responses_request(o),
        (Api::Chat, Value::Object(o)) => chat_request(o),
        _ => body.clone(),
    }
}

/// A response body in the inspector's format. The Messages API's stays as it is, also as its
/// event stream, which `model::rebuild_sse` reads.
pub fn response(api: Api, body: &Value) -> Value {
    match api {
        Api::Messages => body.clone(),
        Api::Responses => responses_response(body).unwrap_or_else(|| body.clone()),
        Api::Chat => chat_response(body).unwrap_or_else(|| body.clone()),
    }
}

/// Messages of content blocks, joining what follows with the same role.
#[derive(Default)]
struct Messages(Vec<(String, Vec<Value>)>);

impl Messages {
    fn add(&mut self, role: &str, blocks: Vec<Value>) {
        if blocks.is_empty() {
            return;
        }
        // The parts of a model's turn are one message, and so are the results of the tools it called
        // together. Two messages of yours in a row stay two.
        let result = |b: &Value| kind(b) == "tool_result";
        match self.0.last_mut() {
            Some((r, b))
                if r == role && (role == "assistant" || b.iter().chain(&blocks).all(result)) =>
            {
                b.extend(blocks)
            }
            _ => self.0.push((role.to_string(), blocks)),
        }
    }
    fn json(self) -> Value {
        self.0
            .into_iter()
            .map(|(role, content)| json!({"role": role, "content": content}))
            .collect()
    }
}

/// Arguments as a tool call's input: the JSON object they hold, else their text under `key`.
fn input_of(raw: Option<&Value>, key: &str) -> Value {
    match raw {
        Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
            Ok(v @ Value::Object(_)) => v,
            _ if s.trim().is_empty() => json!({}),
            _ => json!({ key: s }),
        },
        Some(v @ Value::Object(_)) => v.clone(),
        Some(Value::Null) | None => json!({}),
        Some(v) => json!({ key: v }),
    }
}

/// A tool's name as the agents' telemetry gives it: one of an MCP server under its server's name.
fn tool_name(item: &Value) -> String {
    let name = text(item, "name").unwrap_or("tool");
    match text(item, "namespace") {
        Some(ns) if ns.starts_with("mcp__") && !name.starts_with("mcp__") => {
            format!("{}__{name}", ns.trim_end_matches('_'))
        }
        _ => name.to_string(),
    }
}

/// The parts of a message's content as blocks. A refusal is text: `stop_reason` says what it is.
fn parts(content: Option<&Value>) -> Vec<Value> {
    match content {
        Some(Value::String(s)) if !s.is_empty() => vec![json!({"type": "text", "text": s})],
        Some(Value::Array(a)) => a.iter().map(part).collect(),
        _ => vec![],
    }
}

fn part(p: &Value) -> Value {
    match kind(p) {
        "input_text" | "output_text" | "text" | "summary_text" | "reasoning_text" => {
            json!({"type": "text", "text": text(p, "text").unwrap_or("")})
        }
        "refusal" => json!({"type": "text", "text": text(p, "refusal").unwrap_or("")}),
        "input_image" | "image_url" => {
            // {image_url: "…"} (Responses) or {image_url: {url: "…"}} (Chat Completions).
            let url = text(p, "image_url").or_else(|| p.pointer("/image_url/url")?.as_str());
            json!({"type": "image", "source": image(url, p)})
        }
        "input_file" | "file" => json!({"type": "document", "title": text(p, "filename")
            .or_else(|| p.pointer("/file/filename")?.as_str()), "source": p}),
        _ => p.clone(),
    }
}

fn image(url: Option<&str>, p: &Value) -> Value {
    match url {
        Some(u) => match u
            .strip_prefix("data:")
            .and_then(|d| d.split_once(";base64,"))
        {
            Some((media, data)) => json!({"type": "base64", "media_type": media, "data": data}),
            None => json!({"type": "url", "url": u}),
        },
        None => json!({"type": "file", "file_id": p.get("file_id")}),
    }
}

/// A tool's output as a result's content: text, or its parts.
fn output(v: Option<&Value>) -> Value {
    match v {
        Some(Value::String(s)) => s.clone().into(),
        Some(a @ Value::Array(_)) => parts(Some(a)).into(),
        Some(Value::Null) | None => "".into(),
        Some(v) => v.to_string().into(),
    }
}

/// An item of a Responses conversation: whose it is, and its blocks.
fn item(i: &Value) -> (&'static str, Vec<Value>) {
    let id = || text(i, "call_id").or_else(|| text(i, "id")).unwrap_or("");
    let call = |name: String, input: Value| {
        vec![json!({"type": "tool_use", "id": id(), "name": name, "input": input})]
    };
    let result = || {
        vec![
            json!({"type": "tool_result", "tool_use_id": id(), "content": output(i.get("output"))}),
        ]
    };
    match kind(i) {
        // A message may leave its type out.
        "message" | "" => (
            match text(i, "role") {
                Some("assistant") => "assistant",
                Some("system" | "developer") => "system",
                _ => "user",
            },
            parts(i.get("content")),
        ),
        "function_call" => (
            "assistant",
            call(tool_name(i), input_of(i.get("arguments"), "arguments")),
        ),
        "custom_tool_call" => (
            "assistant",
            call(tool_name(i), input_of(i.get("input"), "input")),
        ),
        "local_shell_call" => (
            "assistant",
            call("local_shell".into(), input_of(i.get("action"), "action")),
        ),
        "function_call_output" | "custom_tool_call_output" | "local_shell_call_output" => {
            ("user", result())
        }
        "reasoning" => ("assistant", vec![reasoning(i)]),
        // Tools the provider runs itself, such as web_search_call.
        k if k.ends_with("_call") => {
            let input = i.get("action").or_else(|| i.get("arguments"));
            let name = text(i, "name").unwrap_or(k.trim_end_matches("_call"));
            (
                "assistant",
                vec![
                    json!({"type": "server_tool_use", "id": text(i, "id").unwrap_or(""), "name": name,
                    "input": input_of(input, "arguments")}),
                ],
            )
        }
        // An item this inspector does not know, such as a compacted history: kept whole, as itself.
        _ => ("assistant", vec![i.clone()]),
    }
}

fn reasoning(i: &Value) -> Value {
    let said = |k: &str| {
        list(i, k)
            .iter()
            .filter_map(|p| text(p, "text"))
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    let content = said("content");
    let thinking = if content.is_empty() {
        said("summary")
    } else {
        content
    };
    // What identifies it when a later request sends it back.
    let signature = text(i, "encrypted_content").or_else(|| text(i, "id"));
    json!({"type": "thinking", "thinking": thinking, "signature": signature})
}

/// Tool definitions: each with a name, those of a namespace on their own.
fn tools(defs: &[Value], out: &mut Vec<Value>) {
    for t in defs {
        // Chat Completions wraps a function's definition.
        let f = t.get("function").filter(|f| f.is_object()).unwrap_or(t);
        if kind(t) == "namespace" {
            for inner in list(t, "tools") {
                let mut named = inner.clone();
                if let Value::Object(o) = &mut named {
                    o.insert(
                        "namespace".into(),
                        t.get("name").cloned().unwrap_or(Value::Null),
                    );
                    o.insert("name".into(), tool_name(&Value::Object(o.clone())).into());
                }
                tools(&[named], out);
            }
            continue;
        }
        let mut d = f.as_object().cloned().unwrap_or_default();
        let name = text(f, "name").unwrap_or(kind(t)).to_string();
        d.insert("name".into(), name.into());
        if let Some(p) = d.remove("parameters") {
            d.insert("input_schema".into(), p);
        }
        out.push(Value::Object(d));
    }
}

fn responses_request(o: &Map<String, Value>) -> Value {
    let mut out = o.clone();
    let mut msgs = Messages::default();
    let mut defs = vec![];
    tools(list(&Value::Object(o.clone()), "tools"), &mut defs);
    match out.remove("input") {
        Some(Value::String(s)) => msgs.add("user", vec![json!({"type": "text", "text": s})]),
        Some(Value::Array(items)) => {
            for i in &items {
                // Codex sends its tools as the conversation's first item (seen in 0.179.0).
                if kind(i) == "additional_tools" {
                    tools(list(i, "tools"), &mut defs);
                    continue;
                }
                let (role, blocks) = item(i);
                msgs.add(role, blocks);
            }
        }
        _ => {}
    }
    if let Some(i) = out.remove("instructions").filter(|i| !i.is_null()) {
        out.insert("system".into(), i);
    }
    if let Some(m) = out.remove("max_output_tokens") {
        out.insert("max_tokens".into(), m);
    }
    // It sends only what is new and names the response it builds on, as a Claude Code request that
    // continues a thread does.
    if let Some(prev) = out
        .remove("previous_response_id")
        .filter(|p| p.as_str().is_some_and(|s| !s.is_empty()))
    {
        out.insert(
            "thread".into(),
            json!({"type": "continue", "previous_message_id": prev}),
        );
    }
    out.insert("messages".into(), msgs.json());
    out.insert("tools".into(), defs.into());
    Value::Object(out)
}

fn chat_request(o: &Map<String, Value>) -> Value {
    let mut out = o.clone();
    let mut msgs = Messages::default();
    let mut system = vec![];
    let sent = out.remove("messages");
    for m in sent
        .as_ref()
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match text(m, "role") {
            Some("system" | "developer") if msgs.0.is_empty() => {
                system.extend(parts(m.get("content")));
            }
            Some("system" | "developer") => msgs.add("system", parts(m.get("content"))),
            Some("assistant") => msgs.add("assistant", chat_message(m)),
            Some("tool" | "function") => {
                let id = text(m, "tool_call_id").or_else(|| text(m, "name"));
                msgs.add(
                    "user",
                    vec![json!({"type": "tool_result", "tool_use_id": id.unwrap_or(""), "content": output(m.get("content"))})],
                );
            }
            _ => msgs.add("user", parts(m.get("content"))),
        }
    }
    if !system.is_empty() {
        out.insert("system".into(), system.into());
    }
    if let Some(m) = out.remove("max_completion_tokens") {
        out.insert("max_tokens".into(), m);
    }
    let mut defs = vec![];
    tools(list(&Value::Object(o.clone()), "tools"), &mut defs);
    tools(list(&Value::Object(o.clone()), "functions"), &mut defs);
    out.remove("functions");
    out.insert("tools".into(), defs.into());
    out.insert("messages".into(), msgs.json());
    Value::Object(out)
}

/// The blocks of an assistant message of Chat Completions. Several servers add the model's
/// reasoning under one of two names.
fn chat_message(m: &Value) -> Vec<Value> {
    let mut b = vec![];
    if let Some(t) = text(m, "reasoning_content")
        .or_else(|| text(m, "reasoning"))
        .filter(|t| !t.is_empty())
    {
        b.push(json!({"type": "thinking", "thinking": t}));
    }
    b.extend(parts(m.get("content")));
    if let Some(r) = text(m, "refusal").filter(|r| !r.is_empty()) {
        b.push(json!({"type": "text", "text": r}));
    }
    for c in list(m, "tool_calls") {
        let f = c.get("function").or_else(|| c.get("custom")).unwrap_or(c);
        let raw = f.get("arguments").or_else(|| f.get("input"));
        let mut call =
            json!({"type": "tool_use", "id": text(c, "id").unwrap_or(""), "name": tool_name(f)});
        // A call cut off before its arguments ended has none that can be told.
        if c.get("cut").is_none() {
            call["input"] = input_of(raw, "arguments");
        }
        b.push(call);
    }
    if let Some(f) = m.get("function_call").filter(|f| f.is_object()) {
        let name = tool_name(f);
        let mut call = json!({"type": "tool_use", "id": name, "name": name});
        if f.get("cut").is_none() {
            call["input"] = input_of(f.get("arguments"), "arguments");
        }
        b.push(call);
    }
    b
}

/// The events of a stream: of its text, or the list a WebSocket's were saved as. None for a body
/// that is one object.
pub fn events(body: &Value) -> Option<Vec<Value>> {
    match body {
        Value::String(s) => Some(
            s.lines()
                .filter_map(|l| serde_json::from_str(l.strip_prefix("data:")?.trim()).ok())
                .collect(),
        ),
        Value::Array(a) => Some(a.clone()),
        _ => None,
    }
}

/// Input tokens apart from those read from the cache, as the Messages API counts them (OpenAI
/// counts cached tokens inside the input).
fn usage(u: Option<&Value>, names: [&str; 3]) -> Value {
    let Some(u) = u.filter(|u| u.is_object()) else {
        return Value::Null;
    };
    let [input, details, out] = names;
    let n = |v: Option<&Value>| v.and_then(Value::as_u64);
    let of = |k: &str| n(u.get(details).and_then(|d| d.get(k))).unwrap_or(0);
    let cached = of("cached_tokens");
    json!({
        "input_tokens": n(u.get(input)).map(|i| i.saturating_sub(cached)),
        "cache_read_input_tokens": cached,
        "cache_creation_input_tokens": of("cache_write_tokens"),
        "output_tokens": n(u.get(out)),
    })
}

fn message(
    id: Value,
    model: Value,
    content: Vec<Value>,
    stop: Option<&str>,
    usage: Value,
) -> Value {
    json!({"id": id, "type": "message", "role": "assistant", "model": model, "content": content,
        "stop_reason": stop, "usage": usage})
}

fn responses_response(body: &Value) -> Option<Value> {
    /// An output item, with what its deltas added until it was done.
    #[derive(Default)]
    struct Item {
        value: Value,
        text: String,
        done: bool,
    }
    let mut items: BTreeMap<u64, Item> = BTreeMap::new();
    let mut resp: Option<Value> = None;
    let mut ended = true;
    match events(body) {
        None => resp = Some(body.clone()).filter(|b| b.get("output").is_some()),
        Some(evs) => {
            ended = false;
            for e in evs {
                let at = e.get("output_index").and_then(Value::as_u64).unwrap_or(0);
                match kind(&e) {
                    "response.output_item.added" | "response.output_item.done" => {
                        let done = kind(&e).ends_with("done");
                        let i = items.entry(at).or_default();
                        i.value = e.get("item").cloned().unwrap_or(Value::Null);
                        i.done = done;
                    }
                    "response.output_text.delta"
                    | "response.refusal.delta"
                    | "response.reasoning_text.delta"
                    | "response.reasoning_summary_text.delta" => {
                        let i = items.entry(at).or_default();
                        i.text.push_str(text(&e, "delta").unwrap_or(""));
                    }
                    k @ ("response.created"
                    | "response.in_progress"
                    | "response.completed"
                    | "response.incomplete"
                    | "response.failed") => {
                        ended = !matches!(k, "response.created" | "response.in_progress");
                        resp = e.get("response").cloned().or(resp);
                    }
                    _ => {}
                }
            }
        }
    }
    let resp = resp?;
    let mut content = vec![];
    if items.is_empty() {
        content.extend(list(&resp, "output").iter().flat_map(|i| item(i).1));
    }
    for i in items.into_values() {
        let mut blocks = item(&i.value).1;
        if !i.done {
            let cut = |b: &mut Value| {
                if let Value::Object(o) = b {
                    o.remove("input");
                }
            };
            match kind(&i.value) {
                "reasoning" => {
                    blocks = vec![json!({"type": "thinking", "thinking": i.text})];
                }
                "message" | "" => blocks = parts(Some(&i.text.into())),
                // A call cut off before it was done: what it asked for is unknown.
                _ => blocks.iter_mut().for_each(cut),
            }
        }
        content.extend(blocks);
    }
    let refused = |i: &Value| list(i, "content").iter().any(|p| kind(p) == "refusal");
    let stop = if !ended {
        None
    } else {
        match resp
            .pointer("/incomplete_details/reason")
            .and_then(Value::as_str)
        {
            Some("max_output_tokens") => Some("max_tokens"),
            Some("content_filter") => Some("refusal"),
            Some(_) => Some("incomplete"),
            None if list(&resp, "output").iter().any(refused) => Some("refusal"),
            None if content.iter().any(|b| kind(b) == "tool_use") => Some("tool_use"),
            None => Some("end_turn"),
        }
    };
    let u = usage(
        resp.get("usage"),
        ["input_tokens", "input_tokens_details", "output_tokens"],
    );
    let of = |k: &str| resp.get(k).cloned().unwrap_or(Value::Null);
    Some(message(of("id"), of("model"), content, stop, u))
}

fn chat_response(body: &Value) -> Option<Value> {
    let whole = match events(body) {
        None => body.clone(),
        Some(evs) => chat_stream(&evs)?,
    };
    let choice = list(&whole, "choices").first()?;
    let msg = choice.get("message")?;
    let refused = text(msg, "refusal").is_some_and(|r| !r.is_empty());
    let stop = match text(choice, "finish_reason") {
        _ if refused => Some("refusal"),
        Some("stop") => Some("end_turn"),
        Some("tool_calls" | "function_call") => Some("tool_use"),
        Some("length") => Some("max_tokens"),
        Some("content_filter") => Some("refusal"),
        other => other,
    };
    let u = usage(
        whole.get("usage"),
        [
            "prompt_tokens",
            "prompt_tokens_details",
            "completion_tokens",
        ],
    );
    let of = |k: &str| whole.get(k).cloned().unwrap_or(Value::Null);
    Some(message(of("id"), of("model"), chat_message(msg), stop, u))
}

/// The completion a stream of chunks adds up to: the first choice only, as agents ask for one.
fn chat_stream(evs: &[Value]) -> Option<Value> {
    let first = evs.iter().find(|e| e.get("choices").is_some())?;
    let mut said: BTreeMap<&str, String> = BTreeMap::new();
    let mut calls: BTreeMap<u64, (Value, String, String)> = BTreeMap::new();
    // The one call of the older form, function_call: its name and arguments.
    let mut old: Option<(String, String)> = None;
    let (mut finish, mut usage) = (Value::Null, Value::Null);
    for e in evs {
        if let Some(u) = e.get("usage").filter(|u| u.is_object()) {
            usage = u.clone();
        }
        let own = |c: &&Value| c.get("index").and_then(Value::as_u64).unwrap_or(0) == 0;
        let Some(c) = list(e, "choices").iter().find(own) else {
            continue;
        };
        if let Some(f) = c.get("finish_reason").filter(|f| !f.is_null()) {
            finish = f.clone();
        }
        let Some(d) = c.get("delta") else { continue };
        for k in ["content", "refusal", "reasoning_content", "reasoning"] {
            if let Some(t) = text(d, k) {
                said.entry(k).or_default().push_str(t);
            }
        }
        for t in list(d, "tool_calls") {
            let at = t.get("index").and_then(Value::as_u64).unwrap_or(0);
            let call = calls.entry(at).or_default();
            if let Some(id) = t
                .get("id")
                .filter(|i| i.as_str().is_some_and(|s| !s.is_empty()))
            {
                call.0 = id.clone();
            }
            let f = t.get("function").unwrap_or(t);
            call.1.push_str(text(f, "name").unwrap_or(""));
            call.2.push_str(text(f, "arguments").unwrap_or(""));
        }
        if let Some(f) = d.get("function_call").filter(|f| f.is_object()) {
            let call = old.get_or_insert_default();
            call.0.push_str(text(f, "name").unwrap_or(""));
            call.1.push_str(text(f, "arguments").unwrap_or(""));
        }
    }
    let mut msg: Map<String, Value> = said
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.into()))
        .collect();
    let cut = finish.is_null();
    let calls: Vec<Value> = calls
        .into_values()
        .map(|(id, name, args)| {
            let mut c = json!({"id": id, "function": {"name": name, "arguments": args}});
            if cut {
                c["cut"] = true.into();
            }
            c
        })
        .collect();
    msg.insert("tool_calls".into(), calls.into());
    if let Some((name, args)) = old {
        let mut f = json!({"name": name, "arguments": args});
        if cut {
            f["cut"] = true.into();
        }
        msg.insert("function_call".into(), f);
    }
    Some(
        json!({"id": first.get("id"), "model": first.get("model"), "usage": usage,
        "choices": [{"message": msg, "finish_reason": finish}]}),
    )
}

/// What a response body says of how its call went.
#[derive(Debug, Default, PartialEq)]
pub struct Outcome {
    /// It ended as the API ends one: a whole object, or a stream with its last event.
    pub ended: bool,
    /// The error it reports: its type and its message.
    pub error: Option<(String, String)>,
    /// Token counts under the Messages API's names; Null when it holds none.
    pub usage: Value,
}

pub fn outcome(api: Api, body: &Value) -> Outcome {
    let mut o = Outcome::default();
    let evs = events(body);
    let error = |v: &Value| -> Option<(String, String)> {
        let e = v.get("error").filter(|e| !e.is_null())?;
        let msg = text(e, "message").or_else(|| e.as_str()).unwrap_or("");
        let what = ["type", "code"].iter().find_map(|k| text(e, k));
        Some((what.unwrap_or("error").to_string(), msg.to_string()))
    };
    match &evs {
        None => {
            o.ended = body.is_object();
            o.error = error(body);
        }
        Some(evs) => {
            // Chat Completions ends its stream with a line that is no JSON.
            o.ended = body.as_str().is_some_and(|s| {
                s.lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .is_some_and(|l| {
                        l.trim_end() == "data: [DONE]" || l.trim_end() == "data:[DONE]"
                    })
            });
            for e in evs {
                match kind(e) {
                    "message_stop" | "response.completed" | "response.incomplete" => o.ended = true,
                    "response.failed" | "error" => {
                        o.ended = true;
                        let r = e.get("response").unwrap_or(e);
                        // The Responses API's error event names its code and message itself.
                        let own = || {
                            Some((
                                text(e, "code").unwrap_or("error").to_string(),
                                text(e, "message")?.to_string(),
                            ))
                        };
                        o.error = error(r)
                            .or_else(own)
                            .or(Some(("error".into(), String::new())));
                    }
                    // A server that reports an error in the middle of a stream of chunks.
                    "" if e.get("error").is_some() => {
                        o.ended = true;
                        o.error = error(e);
                    }
                    _ => {}
                }
            }
            if api == Api::Chat && !o.ended {
                o.ended = chat_stream(evs)
                    .is_some_and(|c| c.pointer("/choices/0/finish_reason") != Some(&Value::Null));
            }
        }
    }
    o.usage = match (api, &evs) {
        (Api::Messages, Some(evs)) => messages_usage(evs),
        _ => response(api, body)
            .get("usage")
            .cloned()
            .unwrap_or_default(),
    };
    o
}

/// The Messages API reports usage when a stream starts and again when it ends, where a count left
/// out is still the first one's.
fn messages_usage(evs: &[Value]) -> Value {
    let mut all = Map::new();
    for e in evs {
        let u = e.pointer("/message/usage").or_else(|| e.get("usage"));
        for (k, v) in u.and_then(Value::as_object).into_iter().flatten() {
            if !v.is_null() {
                all.insert(k.clone(), v.clone());
            }
        }
    }
    if all.is_empty() {
        Value::Null
    } else {
        Value::Object(all)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(evs: &[Value]) -> Value {
        evs.iter()
            .map(|e| format!("event: x\ndata: {e}\n\n"))
            .collect::<String>()
            .into()
    }

    #[test]
    fn a_path_names_its_api_whatever_stands_before_it() {
        for (path, api) in [
            ("/v1/messages", Some(Api::Messages)),
            ("/v1/responses/", Some(Api::Responses)),
            ("/backend-api/codex/responses/compact", Some(Api::Responses)),
            ("/openai/deployments/x/chat/completions", Some(Api::Chat)),
            ("/v1/messages/count_tokens", None),
            ("/v1/messages/batches", None),
            ("/v1/responses/r1/cancel", None),
            ("/v1/completions", None),
        ] {
            assert_eq!(Api::of_path(path), api, "{path}");
        }
        for a in [Api::Messages, Api::Responses, Api::Chat] {
            assert_eq!(Api::of(a.name()), Some(a));
        }
        assert_eq!(Api::of("soap"), None);
    }

    #[test]
    fn a_responses_request_becomes_messages_of_blocks() {
        let r = request(
            Api::Responses,
            &json!({"model": "gpt-t", "instructions": "Be brief", "max_output_tokens": 5, "previous_response_id": "resp_0",
            "tools": [{"type": "function", "name": "run", "parameters": {"type": "object"}},
                {"type": "namespace", "name": "mcp__docs__", "tools": [{"type": "function", "name": "find"}]}, {"type": "web_search"}],
            "input": [
                {"type": "additional_tools", "tools": [{"type": "custom", "name": "apply_patch"}]},
                {"role": "developer", "content": "Rules"},
                {"role": "user", "content": [{"type": "input_text", "text": "hi"}, {"type": "input_image", "image_url": "data:image/png;base64,AAA"},
                    {"type": "input_image", "image_url": "https://a.example/x.png"}, {"type": "input_file", "filename": "a.pdf"}]},
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "think"}], "encrypted_content": "sig"},
                {"type": "function_call", "call_id": "c1", "name": "find", "namespace": "mcp__docs__", "arguments": "{\"q\":1}"},
                {"type": "custom_tool_call", "call_id": "c2", "name": "apply_patch", "input": "*** Begin"},
                {"type": "local_shell_call", "call_id": "c3", "action": {"command": ["ls"]}},
                {"type": "web_search_call", "id": "w1", "action": {"query": "x"}},
                {"type": "function_call_output", "call_id": "c1", "output": "found"},
                {"type": "custom_tool_call_output", "call_id": "c2", "output": [{"type": "input_text", "text": "done"}]},
                {"type": "compaction", "encrypted_content": "zzz"},
            ]}),
        );
        assert_eq!(
            (&r["system"], &r["max_tokens"], &r["thread"]),
            (
                &json!("Be brief"),
                &json!(5),
                &json!({"type": "continue", "previous_message_id": "resp_0"})
            )
        );
        let names: Vec<_> = r["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].clone())
            .collect();
        assert_eq!(
            names,
            ["run", "mcp__docs__find", "web_search", "apply_patch"]
        );
        assert_eq!(r["tools"][0]["input_schema"], json!({"type": "object"}));
        let m = r["messages"].as_array().unwrap();
        let roles: Vec<_> = m.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["system", "user", "assistant", "user", "assistant"]);
        let u = &m[1]["content"];
        assert_eq!(
            u[1]["source"],
            json!({"type": "base64", "media_type": "image/png", "data": "AAA"})
        );
        assert_eq!(u[2]["source"]["url"], "https://a.example/x.png");
        assert_eq!(
            (&u[3]["type"], &u[3]["title"]),
            (&json!("document"), &json!("a.pdf"))
        );
        let a = &m[2]["content"];
        assert_eq!(
            a[0],
            json!({"type": "thinking", "thinking": "think", "signature": "sig"})
        );
        assert_eq!(
            a[1],
            json!({"type": "tool_use", "id": "c1", "name": "mcp__docs__find", "input": {"q": 1}})
        );
        assert_eq!(a[2]["input"], json!({"input": "*** Begin"}));
        assert_eq!(
            (&a[3]["name"], &a[3]["input"]),
            (&json!("local_shell"), &json!({"command": ["ls"]}))
        );
        assert_eq!(
            (&a[4]["type"], &a[4]["name"]),
            (&json!("server_tool_use"), &json!("web_search"))
        );
        // The results of tools called together are one message.
        assert_eq!(m[3]["content"][0]["content"], "found");
        assert_eq!(
            m[3]["content"][1]["content"],
            json!([{"type": "text", "text": "done"}])
        );
        assert_eq!(m[4]["content"][0]["type"], "compaction");
        assert_eq!(
            request(Api::Responses, &json!({"input": "hello"}))["messages"],
            json!([{"role": "user", "content": [{"type": "text", "text": "hello"}]}])
        );
    }

    #[test]
    fn a_chat_request_becomes_messages_of_blocks() {
        let r = request(
            Api::Chat,
            &json!({"model": "m", "max_completion_tokens": 7, "functions": [{"name": "old"}], "messages": [
                {"role": "system", "content": "Be brief"}, {"role": "user", "content": "one"}, {"role": "user", "content": [{"type": "image_url", "image_url": {"url": "https://a.example/i"}}]},
                {"role": "assistant", "content": null, "reasoning_content": "hm", "tool_calls": [{"id": "c1", "function": {"name": "f", "arguments": "not json"}}, {"id": "c2", "function": {"name": "g", "arguments": ""}}]},
                {"role": "tool", "tool_call_id": "c1", "content": "r1"}, {"role": "tool", "tool_call_id": "c2", "content": "r2"},
                {"role": "assistant", "function_call": {"name": "old", "arguments": "{}"}}, {"role": "function", "name": "old", "content": "r3"},
                {"role": "system", "content": "late"}]}),
        );
        assert_eq!(r["system"], json!([{"type": "text", "text": "Be brief"}]));
        assert_eq!(
            (&r["max_tokens"], &r["tools"][0]["name"]),
            (&json!(7), &json!("old"))
        );
        assert!(r.get("functions").is_none());
        let m = r["messages"].as_array().unwrap();
        let roles: Vec<_> = m.iter().map(|m| m["role"].as_str().unwrap()).collect();
        // Two messages of yours stay two; two tool results are one.
        assert_eq!(
            roles,
            [
                "user",
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "system"
            ]
        );
        assert_eq!(
            m[2]["content"],
            json!([{"type": "thinking", "thinking": "hm"}, {"type": "tool_use", "id": "c1", "name": "f", "input": {"arguments": "not json"}},
                {"type": "tool_use", "id": "c2", "name": "g", "input": {}}])
        );
        assert_eq!(m[3]["content"].as_array().unwrap().len(), 2);
        assert_eq!(m[4]["content"][0]["id"], m[5]["content"][0]["tool_use_id"]);
    }

    #[test]
    fn what_is_no_openai_body_stays_as_it_is() {
        for v in [json!("text"), json!([1]), Value::Null] {
            assert_eq!(request(Api::Responses, &v), v);
        }
        let m = json!({"messages": [{"role": "user", "content": "x"}]});
        assert_eq!(request(Api::Messages, &m), m);
        assert_eq!(response(Api::Messages, &json!("event: x")), "event: x");
        for api in [Api::Responses, Api::Chat] {
            for v in [json!({"error": {"message": "no"}}), json!("garbage")] {
                assert_eq!(response(api, &v), v);
            }
        }
    }

    #[test]
    fn a_whole_response_and_its_stream_read_the_same() {
        let items = json!([{"type": "reasoning", "id": "rs_1", "summary": []}, {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Hi"}]},
            {"type": "function_call", "call_id": "c1", "name": "f", "arguments": "{}"}]);
        let usage = json!({"input_tokens": 10, "input_tokens_details": {"cached_tokens": 4, "cache_write_tokens": 1}, "output_tokens": 3});
        let whole = json!({"id": "r1", "model": "gpt-t", "output": items, "usage": usage});
        let mut evs = vec![json!({"type": "response.created", "response": {"id": "r1"}})];
        for (n, i) in items.as_array().unwrap().iter().enumerate() {
            evs.push(json!({"type": "response.output_item.added", "output_index": n, "item": {"type": i["type"]}}));
            evs.push(json!({"type": "response.output_item.done", "output_index": n, "item": i}));
        }
        // Codex's stream ends without the output (seen in 0.179.0).
        evs.push(json!({"type": "response.completed", "response": {"id": "r1", "model": "gpt-t", "output": [], "usage": usage}}));
        let a = response(Api::Responses, &whole);
        assert_eq!(a, response(Api::Responses, &stream(&evs)));
        assert_eq!(a, response(Api::Responses, &evs.clone().into()));
        assert_eq!(a["stop_reason"], "tool_use");
        assert_eq!(
            a["usage"],
            json!({"input_tokens": 6, "cache_read_input_tokens": 4, "cache_creation_input_tokens": 1, "output_tokens": 3})
        );
        for body in [whole, stream(&evs)] {
            let o = outcome(Api::Responses, &body);
            assert!(o.ended && o.error.is_none());
            assert_eq!(o.usage["input_tokens"], 6);
        }
    }

    #[test]
    fn a_cut_stream_keeps_what_came_and_has_no_input_for_a_call_cut_short() {
        let mut evs = vec![
            json!({"type": "response.created", "response": {"id": "r1", "model": "gpt-t"}}),
            json!({"type": "response.output_item.added", "output_index": 0, "item": {"type": "reasoning"}}),
            json!({"type": "response.reasoning_summary_text.delta", "output_index": 0, "delta": "hm"}),
            json!({"type": "response.output_item.added", "output_index": 1, "item": {"type": "message", "role": "assistant", "content": []}}),
            json!({"type": "response.output_text.delta", "output_index": 1, "delta": "Hal"}),
            json!({"type": "response.output_text.delta", "output_index": 1, "delta": "f"}),
            json!({"type": "response.output_item.added", "output_index": 2, "item": {"type": "function_call", "call_id": "c1", "name": "f", "arguments": ""}}),
        ];
        let r = response(Api::Responses, &stream(&evs));
        assert_eq!(
            r["content"],
            json!([{"type": "thinking", "thinking": "hm"}, {"type": "text", "text": "Half"}, {"type": "tool_use", "id": "c1", "name": "f"}])
        );
        assert_eq!(
            (&r["stop_reason"], &r["usage"]),
            (&Value::Null, &Value::Null)
        );
        assert!(!outcome(Api::Responses, &stream(&evs)).ended);
        evs.push(json!({"type": "response.failed", "response": {"id": "r1", "error": {"code": "server_error", "message": "Broke"}}}));
        assert_eq!(
            outcome(Api::Responses, &stream(&evs)).error,
            Some(("server_error".into(), "Broke".into()))
        );

        let chunk = |d: Value, f: Value| json!({"id": "c", "model": "m", "choices": [{"index": 0, "delta": d, "finish_reason": f}]});
        let mut evs = vec![
            chunk(json!({"content": "Ha", "reasoning": "hm"}), Value::Null),
            chunk(
                json!({"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "f", "arguments": "{\"a\""}}]}),
                Value::Null,
            ),
        ];
        let r = response(Api::Chat, &stream(&evs));
        assert_eq!(
            r["content"][2],
            json!({"type": "tool_use", "id": "c1", "name": "f"})
        );
        assert!(!outcome(Api::Chat, &stream(&evs)).ended);
        // Not every server ends with [DONE].
        evs.push(chunk(json!({}), json!("length")));
        assert_eq!(
            response(Api::Chat, &stream(&evs))["stop_reason"],
            "max_tokens"
        );
        assert!(outcome(Api::Chat, &stream(&evs)).ended);
    }

    #[test]
    fn a_streamed_function_call_of_the_older_form_reads_as_one_that_came_whole() {
        let chunk = |d: Value, f: Value| json!({"id": "c", "model": "m", "choices": [{"index": 0, "delta": d, "finish_reason": f}]});
        let mut evs = vec![
            chunk(
                json!({"role": "assistant", "content": null, "function_call": {"name": "find", "arguments": ""}}),
                Value::Null,
            ),
            chunk(
                json!({"function_call": {"arguments": "{\"q\":"}}),
                Value::Null,
            ),
            chunk(json!({"function_call": {"arguments": "1}"}}), Value::Null),
            chunk(json!({"function_call": null}), Value::Null),
        ];
        // Cut off, what it asked for is unknown.
        assert_eq!(
            response(Api::Chat, &stream(&evs))["content"],
            json!([{"type": "tool_use", "id": "find", "name": "find"}])
        );
        evs.push(chunk(json!({}), json!("function_call")));
        let whole = json!({"id": "c", "model": "m", "choices": [{"finish_reason": "function_call",
            "message": {"role": "assistant", "content": null, "function_call": {"name": "find", "arguments": "{\"q\":1}"}}}]});
        let got = response(Api::Chat, &stream(&evs));
        assert_eq!(got, response(Api::Chat, &whole));
        assert_eq!(
            (&got["content"][0]["input"], &got["stop_reason"]),
            (&json!({"q": 1}), &json!("tool_use"))
        );
    }

    #[test]
    fn how_a_response_stopped() {
        let r = |v: Value| response(Api::Responses, &v)["stop_reason"].clone();
        let msg = |p: Value| json!([{"type": "message", "role": "assistant", "content": [p]}]);
        let said = msg(json!({"type": "output_text", "text": "x"}));
        assert_eq!(r(json!({"output": said})), "end_turn");
        for (why, stop) in [
            ("max_output_tokens", "max_tokens"),
            ("content_filter", "refusal"),
            ("other", "incomplete"),
        ] {
            assert_eq!(
                r(json!({"output": said, "incomplete_details": {"reason": why}})),
                stop
            );
        }
        let no = json!({"output": msg(json!({"type": "refusal", "refusal": "No"}))});
        assert_eq!(r(no.clone()), "refusal");
        assert_eq!(response(Api::Responses, &no)["content"][0]["text"], "No");
        let c = |m: Value, f: &str| {
            response(
                Api::Chat,
                &json!({"choices": [{"message": m, "finish_reason": f}]}),
            )
        };
        for (f, stop) in [
            ("stop", "end_turn"),
            ("tool_calls", "tool_use"),
            ("length", "max_tokens"),
            ("content_filter", "refusal"),
            ("odd", "odd"),
        ] {
            assert_eq!(c(json!({"content": "x"}), f)["stop_reason"], stop);
        }
        let no = c(json!({"content": null, "refusal": "No"}), "stop");
        assert_eq!(
            (&no["stop_reason"], &no["content"][0]["text"]),
            (&json!("refusal"), &json!("No"))
        );
    }

    #[test]
    fn errors_are_read_wherever_an_api_puts_them() {
        let e = |api, v: Value| outcome(api, &v).error;
        let pair = |a: &str, b: &str| Some((a.to_string(), b.to_string()));
        assert_eq!(
            e(
                Api::Messages,
                json!({"type": "error", "error": {"type": "overloaded_error", "message": "Busy"}})
            ),
            pair("overloaded_error", "Busy")
        );
        assert_eq!(
            e(Api::Chat, json!({"error": "model not found"})),
            pair("error", "model not found")
        );
        assert_eq!(
            e(
                Api::Responses,
                json!([{"type": "error", "code": "rate_limit", "message": "Slow"}])
            ),
            pair("rate_limit", "Slow")
        );
        assert_eq!(
            e(
                Api::Chat,
                stream(&[json!({"error": {"code": "x", "message": "mid"}})])
            ),
            pair("x", "mid")
        );
        assert_eq!(e(Api::Messages, json!({"error": null, "id": "m"})), None);
    }

    #[test]
    fn a_malformed_tool_or_count_hides_none_of_the_others() {
        let r = request(
            Api::Responses,
            &json!({"tools": [{"type": "namespace", "name": "mcp__docs__", "tools": ["odd", {"name": "find"}]}]}),
        );
        let names: Vec<&Value> = r["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| &t["name"])
            .collect();
        assert!(names.contains(&&json!("mcp__docs__find")), "{names:?}");
        // A count that is null later in the stream leaves the one given before.
        let evs = [
            json!({"type": "message_start", "message": {"usage": {"input_tokens": 7, "output_tokens": 1}}}),
            json!({"type": "message_delta", "usage": {"input_tokens": null, "output_tokens": 9}}),
            json!({"type": "message_stop"}),
        ];
        assert_eq!(
            outcome(Api::Messages, &stream(&evs)).usage,
            json!({"input_tokens": 7, "output_tokens": 9})
        );
    }

    #[test]
    fn what_an_openai_body_leaves_out_or_adds_is_no_loss() {
        // Arguments that are JSON but no object, an output that is an object, a file by its id, a tool of
        // the provider's that names no action, and an item with nothing to show.
        let r = request(
            Api::Responses,
            &json!({"input": [
                {"type": "function_call", "id": "c0", "name": "f", "arguments": 5},
                {"type": "function_call_output", "call_id": "c0", "output": {"a": 1}},
                {"type": "function_call", "call_id": "c1", "name": "g", "arguments": {"b": 2}},
                {"type": "function_call_output", "call_id": "c1"},
                {"type": "image_generation_call", "id": "i1"},
                {"role": "user", "content": [{"type": "input_image", "file_id": "f1"}, {"type": "refusal", "refusal": "no"}, {"type": "odd", "x": 1}]},
                {"role": "user", "content": ""},
            ]}),
        );
        let m = &r["messages"];
        assert_eq!(m[0]["content"][0]["input"], json!({"arguments": 5}));
        assert_eq!(m[1]["content"][0]["content"], "{\"a\":1}");
        assert_eq!(m[2]["content"][0]["input"], json!({"b": 2}));
        assert_eq!(m[3]["content"][0]["content"], "");
        assert_eq!(m[4]["content"][0]["name"], "image_generation");
        assert_eq!(
            m[5]["content"],
            json!([{"type": "image", "source": {"type": "file", "file_id": "f1"}}, {"type": "text", "text": "no"}, {"type": "odd", "x": 1}])
        );
        assert_eq!(m.as_array().unwrap().len(), 6);
        assert_eq!(
            request(Api::Responses, &json!({"model": "m"}))["messages"],
            json!([])
        );
    }

    #[test]
    fn instructions_go_to_the_system_prompt_only_before_the_conversation() {
        let r = request(
            Api::Chat,
            &json!({"messages": [
                {"role": "system", "content": "Be brief"}, {"role": "user", "content": "hi"}, {"role": "system", "content": "Later"}]}),
        );
        assert_eq!(r["system"], json!([{"type": "text", "text": "Be brief"}]));
        assert_eq!(r["messages"].as_array().unwrap().len(), 2);
        // Reasoning told in full goes before its summary.
        let full = json!({"type": "reasoning", "id": "rs", "content": [{"type": "reasoning_text", "text": "all of it"}], "summary": [{"type": "summary_text", "text": "short"}]});
        let r = request(Api::Responses, &json!({"input": [full]}));
        assert_eq!(r["messages"][0]["content"][0]["thinking"], "all of it");
    }
}
