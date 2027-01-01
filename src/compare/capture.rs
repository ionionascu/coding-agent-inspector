//! The inspector's data folder, read and never written: which sessions it holds, one session's
//! events, and what the cells need of its raw API bodies.
//!
//! The inspector may be running and adding to the same files. Each question therefore looks at
//! the folder again; a file that did not change since is not read again for the list of sessions,
//! and a body file (which is never rewritten) is read once.

use crate::prices::Billed;
use coding_agent_inspector::bodies::{Dirs, load_sent};
use coding_agent_inspector::codex;
use coding_agent_inspector::digest::{self, prompt_key, text_of, without_reminders};
use coding_agent_inspector::explain::clip;
use coding_agent_inspector::model::{Event, UNKNOWN_SESSION, is_codex};
use coding_agent_inspector::proxy;
use coding_agent_inspector::store::{dedupe_key, par_map};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::SystemTime;

/// The largest body file read, and the longest text kept of one block of it.
const MAX_BODY_BYTES: u64 = 64 << 20;
const KEEP_CHARS: usize = 40_000;
/// How many bodies are kept in memory before they are all dropped and read again when needed.
const MAX_BODIES: usize = if cfg!(test) { 3 } else { 20_000 };
/// How much of a text the page's cells get. The details panel asks for the rest.
const CELL_CHARS: usize = 1_200;
const TITLE_CHARS: usize = 200;

/// A stored event, with where it is stored: `<file name>@<byte offset of its line>`. Session files
/// only grow, so this names the same event after a restart too, which an event's id does not.
#[derive(Clone)]
pub struct Stored {
    pub at: String,
    pub event: Arc<Event>,
}

/// What the list of sessions says of one.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Card {
    pub id: String,
    pub service: Option<String>,
    pub version: Option<String>,
    pub title: Option<String>,
    pub first: i64,
    pub last: i64,
    pub models: BTreeSet<String>,
    pub calls: usize,
    /// Which record it came from, as `Relay.sourceOf` in assets/proxy.js names it.
    pub source: &'static str,
    /// The Codex thread this one is shown with: the one that started it as its subagent, or whose
    /// title it asked for.
    pub parent: Option<String>,
    /// The title its agent's own title request was answered with, and when.
    #[serde(skip)]
    named: Option<(i64, String)>,
}

struct Known {
    len: u64,
    modified: Option<SystemTime>,
    /// The sessions in it: mostly one, but the store gives ids that differ only in characters it
    /// keeps out of file names (`team:a`, `team_a`) the same file.
    cards: Vec<Card>,
    /// Codex thread links its events tell: (child, parent).
    links: Vec<(String, String)>,
    /// The prompts of its Codex threads, each with when it arrived.
    prompts: Vec<((i64, u64), codex::Prompt)>,
}

/// The Codex threads that asked for a title, each with the thread it is for.
fn title_links(index: &HashMap<String, Arc<Known>>) -> Vec<(String, String)> {
    let mut prompts: Vec<_> = index.values().flat_map(|k| &k.prompts).collect();
    prompts.sort_by_key(|(arrived, p)| (*arrived, p.ts_ms, &p.thread));
    codex::title_links(prompts.into_iter().map(|(_, p)| p))
}

/// The longest name of an access program a cell gets, in characters.
const PROGRAM_CHARS: usize = 60;

/// What an OpenAI body says of the call's cyber access (Daybreak), which Codex's telemetry leaves out.
/// Seen in Codex 0.180.0; Codex 0.179.0 already sent `access_programs`.
#[derive(Debug, Default, PartialEq)]
pub struct Cyber {
    /// `access_programs.cyber`: in a request the program asked for, in a response the one it names.
    program: Option<String>,
    /// The response's moderation record says that Daybreak Blue was applied to the answer.
    blue_applied: bool,
}

impl Cyber {
    /// `body`: a request or a response as it was sent, in its own API's format.
    fn of(body: &Value) -> Cyber {
        let stream = proxy::convert::events(body);
        let parts = stream.as_deref().unwrap_or(std::slice::from_ref(body));
        let mut c = Cyber::default();
        for part in parts {
            let named = part.get("response").unwrap_or(part);
            if let Some(p) = named
                .pointer("/access_programs/cyber")
                .and_then(Value::as_str)
            {
                c.program = Some(p.chars().take(PROGRAM_CHARS).collect());
            }
            c.blue_applied |= part.pointer(
                "/metadata/openai_chatgpt_moderation_metadata/final_answer/daybreakBlueApplied",
            ) == Some(&Value::Bool(true));
        }
        c
    }
}

/// What a request or response body adds to its event, for a cell and for the evidence.
#[derive(Debug, Default)]
pub struct Digest {
    pub said: digest::Digest,
    /// What it says of how its call is billed.
    pub billed: Billed,
    pub cyber: Cyber,
}

/// What a body says is most of its digest.
impl std::ops::Deref for Digest {
    type Target = digest::Digest;
    fn deref(&self) -> &digest::Digest {
        &self.said
    }
}

pub struct Capture {
    events: PathBuf,
    dirs: Dirs,
    known: Mutex<HashMap<String, Arc<Known>>>,
    bodies: Mutex<HashMap<String, Arc<Digest>>>,
}

#[derive(Debug, PartialEq)]
pub enum Missing {
    /// No session has this id.
    Unknown,
    /// Several sessions' ids start with it.
    Several(Vec<String>),
}

fn text<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The events of one session file, each with its line's offset. A line that is no event (cut
/// short by a failed write, or still being written) is skipped.
fn read_file(path: &Path) -> std::io::Result<Vec<(usize, Event)>> {
    let bytes = std::fs::read(path)?;
    let mut out = vec![];
    let mut at = 0;
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        if let Ok(e) = serde_json::from_slice::<Event>(line) {
            out.push((at, e));
        }
        at += line.len();
    }
    Ok(out)
}

/// The threads a Codex event links, as `Codex.threadLink` in assets/codex.js reads them.
fn thread_link(e: &Event) -> Option<(String, String)> {
    if !e.name.starts_with("codex.") && !proxy::session::is_codex_call(e) {
        return None;
    }
    let a = &e.attrs;
    let spawn = (e.name == "codex.agent_communication" && text(a, "kind") == Some("spawn"))
        .then(|| Some((text(a, "receiver_thread_id")?, text(a, "sender_thread_id")?)))
        .flatten();
    let (child, parent) = spawn.or_else(|| {
        Some((
            text(a, "conversation.id")?,
            text(a, "parent.conversation.id")?,
        ))
    })?;
    (child != parent).then(|| (child.to_string(), parent.to_string()))
}

/// What the list says of each session in a file.
fn cards(events: &[(usize, Event)]) -> Vec<Card> {
    let mut by_id: BTreeMap<&str, Vec<&Event>> = BTreeMap::new();
    for (_, e) in events {
        by_id.entry(&e.session_id).or_default().push(e);
    }
    by_id.remove(UNKNOWN_SESSION);
    by_id.iter().map(|(id, events)| card(id, events)).collect()
}

fn title(s: &str) -> Option<String> {
    let one = s.split_whitespace().collect::<Vec<_>>().join(" ");
    (!one.is_empty()).then(|| one.chars().take(TITLE_CHARS).collect())
}

/// Which record events came from: the agent's telemetry, the proxy or both.
pub fn source<'a>(events: impl Iterator<Item = &'a Event>) -> &'static str {
    let (mut telemetry, mut relayed) = (false, false);
    for e in events {
        *(if proxy::is_proxy(e) {
            &mut relayed
        } else {
            &mut telemetry
        }) = true;
    }
    match (telemetry, relayed) {
        (true, true) => "both",
        (false, true) => "proxy",
        _ => "telemetry",
    }
}

/// The title in an answer to a title request, `{"title": "…"}`, as `titleOf` in assets/index.html
/// reads it.
fn title_in(answer: &str) -> Option<String> {
    let v: Value = serde_json::from_str(answer).ok()?;
    v.get("title")?.as_str().and_then(title)
}

/// The text a request of the main agent adds, when it answers no tool result: a prompt of yours
/// that was logged hidden or not at all. From the summary stored with the event, cut short.
/// Not what Claude Code asks beside its work, which the proxy records without its name.
fn asked(e: &Event) -> Option<String> {
    let of = |k: &str| e.summary.as_ref()?.get(k);
    let side = ["generate_session_title", "prompt_suggestion", "compact"];
    let own = text(&e.attrs, "agent_id").is_none()
        && text(&e.attrs, "query_source").is_none_or(|q| !side.contains(&q))
        && of("last_user_tool_results").and_then(Value::as_i64) == Some(0);
    let t = own.then(|| of("last_user_text")?.as_str()).flatten()?;
    (!t.trim_start().starts_with("[SUGGESTION MODE:"))
        .then(|| title(&without_reminders(t)))
        .flatten()
}

fn card(id: &str, events: &[&Event]) -> Card {
    let mut c = Card {
        id: id.to_string(),
        first: i64::MAX,
        last: i64::MIN,
        ..Card::default()
    };
    // Each by the record it comes from, [telemetry, proxy]: a call both hold counts once. The two
    // are joined for good when the session is read (assets/proxy.js); here the larger count stands.
    let (mut ends, mut requests) = ([0; 2], [0; 2]);
    // Where the agent has tools, a request the proxy saw without them (a title, say) is none of
    // yours (readPrompts in assets/proxy.js).
    let (mut armed, mut first_asked, mut toolless) = (false, None, None);
    // Whose answer is a title: a Codex thread that asks for one, a call its telemetry names so, and
    // a request without tools that Claude Code sent through the proxy (purposeOf in assets/proxy.js).
    let titles = events
        .iter()
        .any(|e| codex::prompt(e).is_some_and(|p| p.is_title_request()));
    let mut bare_ids = HashSet::new();
    for e in events {
        let from = usize::from(proxy::is_proxy(e));
        c.first = c.first.min(e.ts_ms);
        c.last = c.last.max(e.end_ts_ms.unwrap_or(e.ts_ms)).max(e.ts_ms);
        c.service = c
            .service
            .or_else(|| text(&e.resource, "service.name").map(str::to_string));
        c.version = c
            .version
            .or_else(|| text(&e.resource, "service.version").map(str::to_string));
        match e.name.as_str() {
            "user_prompt" | "codex.user_prompt" if c.title.is_none() && !built_in_command(e) => {
                c.title = your_prompt(e).and_then(title);
            }
            "api_request" | "codex.sse_event" => {
                if e.name == "api_request"
                    || text(&e.attrs, "event.kind") == Some("response.completed")
                {
                    ends[from] += 1;
                }
                c.models.extend(text(&e.attrs, "model").map(str::to_string));
            }
            "api_request_body" => {
                requests[from] += 1;
                let tools = e.summary.as_ref().and_then(|s| s.get("n_tools"));
                let bare = tools.and_then(Value::as_i64) == Some(0);
                armed |= tools.is_some() && !bare;
                let claude = text(&e.resource, "service.name").is_some_and(|s| {
                    s.to_lowercase()
                        .replace(['-', '_', ' '], "")
                        .starts_with("claudecode")
                });
                if from == 1 && bare && claude && text(&e.attrs, "agent_id").is_none() {
                    bare_ids.extend(text(&e.attrs, "request_body_id"));
                }
                let first = if from == 1 && bare {
                    &mut toolless
                } else {
                    &mut first_asked
                };
                if first.is_none() {
                    *first = asked(e);
                }
            }
            "api_response_body" | "assistant_response" | "codex.agent_response" => {
                let asked = titles
                    || text(&e.attrs, "query_source") == Some("generate_session_title")
                    || text(&e.attrs, "request_body_id").is_some_and(|id| bare_ids.contains(id));
                let answer = match &e.summary {
                    Some(s) => s.get("text").and_then(Value::as_str),
                    None => text(&e.attrs, "response"),
                };
                let named = answer.filter(|_| asked).and_then(title_in);
                // The latest one stands.
                if let Some(t) = named
                    && c.named.as_ref().is_none_or(|(at, _)| *at <= e.ts_ms)
                {
                    c.named = Some((e.ts_ms, t));
                }
            }
            _ => {}
        }
    }
    c.calls = ends.into_iter().chain(requests).max().unwrap_or(0);
    c.source = source(events.iter().copied());
    c.title = c
        .title
        .or(first_asked)
        .or_else(|| toolless.filter(|_| !armed));
    c
}

/// Whether a prompt is a command the agent runs itself (/model, /clear): it asks no model.
pub fn built_in_command(e: &Event) -> bool {
    text(&e.attrs, "command_name").is_some()
        && text(&e.attrs, "command_source").is_none_or(|s| s == "builtin")
}

/// The text of a prompt of yours: not hidden, and not a message of another agent or a background
/// task, which reach the agent as prompts too.
pub fn your_prompt(e: &Event) -> Option<&str> {
    let p = prompt_text(e)?;
    let t = p.trim_start();
    let other = ["<agent-message", "<task-notification>"];
    (!hidden(p) && !other.iter().any(|o| t.starts_with(o))).then_some(p)
}

/// Whether a prompt was logged without its text. It can still be in the body of its request.
pub fn hidden_prompt(e: &Event) -> bool {
    e.name.ends_with("user_prompt") && prompt_text(e).is_none_or(hidden)
}

fn prompt_text(e: &Event) -> Option<&str> {
    text(&e.attrs, "prompt").or_else(|| text(&e.attrs, "prompt_text"))
}

fn hidden(p: &str) -> bool {
    ["<REDACTED>", "[REDACTED]"]
        .iter()
        .any(|o| p.trim_start().starts_with(o))
}

fn kept(s: &str) -> String {
    clip(s.trim(), KEEP_CHARS, &mut false)
}

impl Digest {
    /// The part of it a cell shows, its texts cut.
    fn for_cell(&self, response: bool) -> Value {
        let cut = |s: &str| -> String {
            match s.char_indices().nth(CELL_CHARS) {
                Some((i, _)) => format!("{}…", &s[..i]),
                None => s.to_string(),
            }
        };
        let mut cell = if response {
            json!({"text": cut(&self.text), "thinking": cut(&self.thinking)})
        } else {
            json!({
                "input_key": self.input_key,
                "input": self.input.iter().map(|t| cut(t)).collect::<Vec<_>>(),
                "results": self.results.iter().map(|(id, t, bad)| json!({"id": id, "text": cut(t), "error": bad})).collect::<Vec<_>>(),
            })
        };
        if let Some(p) = &self.cyber.program {
            cell["cyber_program"] = p.clone().into();
        }
        if self.cyber.blue_applied {
            cell["daybreak_blue_applied"] = true.into();
        }
        cell
    }
}

impl Capture {
    /// `raw` must be canonical, or its files count as outside it.
    pub fn new(events: PathBuf, raw: PathBuf) -> Capture {
        // The proxy's bodies lie beside the events; canonical too.
        let data = events.parent().unwrap_or(&events);
        let dirs = Dirs::new(raw, data);
        Capture {
            events,
            dirs,
            known: Mutex::default(),
            bodies: Mutex::default(),
        }
    }

    /// Every session file, by name, read again only when it changed.
    fn index(&self) -> std::io::Result<HashMap<String, Arc<Known>>> {
        let mut now = vec![];
        let dir = match std::fs::read_dir(&self.events) {
            Ok(d) => d,
            // Deleted while running, or nothing captured yet.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(e) => return Err(e),
        };
        for entry in dir {
            let path = entry?.path();
            let stem = path.file_stem().and_then(|s| s.to_str());
            if let (Some(stem), Some("jsonl")) = (stem, path.extension().and_then(|e| e.to_str()))
                && let Ok(m) = std::fs::metadata(&path)
            {
                now.push((stem.to_string(), path.clone(), m.len(), m.modified().ok()));
            }
        }
        let before = self.lock(&self.known).clone();
        let read = par_map(&now, |(stem, path, len, modified)| {
            if let Some(k) = before.get(stem)
                && k.len == *len
                && k.modified == *modified
            {
                return Some((stem.clone(), k.clone()));
            }
            // A file gone since it was listed, or unreadable, is no session.
            let events = read_file(path).ok()?;
            let known = Known {
                len: *len,
                modified: *modified,
                cards: cards(&events),
                links: events.iter().filter_map(|(_, e)| thread_link(e)).collect(),
                prompts: events
                    .iter()
                    .filter_map(|(_, e)| Some(((e.received_ms, e.ingest_seq), codex::prompt(e)?)))
                    .collect(),
            };
            Some((stem.clone(), Arc::new(known)))
        });
        let index: HashMap<_, _> = read.into_iter().flatten().collect();
        *self.lock(&self.known) = index.clone();
        Ok(index)
    }

    fn lock<'a, T>(&self, m: &'a Mutex<T>) -> std::sync::MutexGuard<'a, T> {
        m.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The sessions stored, the newest first.
    pub fn sessions(&self) -> std::io::Result<Vec<Card>> {
        let index = self.index()?;
        // A thread's parent can be told by the parent's events alone (its spawn message).
        let titles = title_links(&index);
        let parents: HashMap<&str, &str> = titles
            .iter()
            .chain(index.values().flat_map(|k| &k.links))
            .map(|(child, parent)| (child.as_str(), parent.as_str()))
            .collect();
        let mut cards: Vec<Card> = index.values().flat_map(|k| k.cards.clone()).collect();
        // A title asked for in a Codex thread of its own is that of the session it quotes.
        let titled: HashMap<&str, &str> = titles
            .iter()
            .map(|(child, parent)| (child.as_str(), parent.as_str()))
            .collect();
        let asked: HashMap<&str, String> = cards
            .iter()
            .filter_map(|c| Some((*titled.get(c.id.as_str())?, c.named.clone()?.1)))
            .collect();
        let asking: HashSet<&str> = index
            .values()
            .flat_map(|k| &k.prompts)
            .filter(|(_, p)| p.is_title_request())
            .map(|(_, p)| p.thread.as_str())
            .collect();
        for c in &mut cards {
            c.parent = parents.get(c.id.as_str()).map(|p| p.to_string());
            let own = c.named.take().filter(|_| !asking.contains(c.id.as_str()));
            let named = own
                .map(|(_, t)| t)
                .or_else(|| asked.get(c.id.as_str()).cloned());
            if named.is_some() {
                c.title = named;
            }
        }
        cards.sort_by(|a, b| b.last.cmp(&a.last).then_with(|| a.id.cmp(&b.id)));
        Ok(cards)
    }

    /// The whole id of the session `id` names: its id, or the start of only one.
    pub fn find(&self, id: &str) -> std::io::Result<Result<String, Missing>> {
        let index = self.index()?;
        let ids: BTreeSet<&str> = index
            .values()
            .flat_map(|k| k.cards.iter().map(|c| c.id.as_str()))
            .collect();
        if ids.contains(id) {
            return Ok(Ok(id.to_string()));
        }
        let hits: Vec<String> = ids
            .iter()
            .filter(|x| !id.is_empty() && x.starts_with(id))
            .map(|x| x.to_string())
            .collect();
        Ok(match hits.len() {
            0 => Err(Missing::Unknown),
            1 => Ok(hits[0].clone()),
            _ => Err(Missing::Several(hits)),
        })
    }

    /// The events of session `id`, in the order the inspector gives them (Store::open), with those
    /// of every Codex thread linked to it: the page tells which of them are its subagents'.
    pub fn events(&self, id: &str) -> std::io::Result<Vec<Stored>> {
        let index = self.index()?;
        let mut near: HashMap<&str, Vec<&str>> = HashMap::new();
        let titles = title_links(&index);
        for (a, b) in titles.iter().chain(index.values().flat_map(|k| &k.links)) {
            near.entry(a).or_default().push(b);
            near.entry(b).or_default().push(a);
        }
        let mut wanted = HashSet::from([id]);
        let mut todo = vec![id];
        while let Some(x) = todo.pop() {
            for n in near.get(x).into_iter().flatten() {
                if wanted.insert(n) {
                    todo.push(n);
                }
            }
        }
        let mut stems: Vec<&String> = index
            .iter()
            .filter(|(_, k)| k.cards.iter().any(|c| wanted.contains(c.id.as_str())))
            .map(|(stem, _)| stem)
            .collect();
        stems.sort();
        let mut out = vec![];
        let mut seen = HashSet::new();
        for stem in stems {
            for (at, e) in read_file(&self.events.join(format!("{stem}.jsonl")))? {
                // Another session's events in the same file are none of this one's.
                if wanted.contains(e.session_id.as_str())
                    && dedupe_key(&e).is_none_or(|k| seen.insert(k))
                {
                    out.push(Stored {
                        at: format!("{stem}@{at}"),
                        event: Arc::new(e),
                    });
                }
            }
        }
        out.sort_by_key(|s| (s.event.ts_ms, s.event.seq.unwrap_or(0), s.event.received_ms));
        Ok(out)
    }

    /// What the body of a body event says; none for another event, or a body that can't be read.
    pub fn digest(&self, s: &Stored) -> Option<Arc<Digest>> {
        if !s.event.is_body_event() {
            return None;
        }
        // An inline body by its event, a file by its name.
        let key = s.event.payload_ref.as_ref().unwrap_or(&s.at);
        if let Some(d) = self.lock(&self.bodies).get(key) {
            return Some(d.clone());
        }
        let sent = load_sent(&s.event, self.dirs.of(&s.event), MAX_BODY_BYTES).ok()?;
        let cyber = Cyber::of(&sent);
        let d = Arc::new(if s.event.name == "api_request_body" {
            let body = proxy::canonical(&s.event, sent);
            Digest {
                cyber,
                said: digest::Digest::of_request(&body, KEEP_CHARS),
                ..Digest::default()
            }
        } else {
            let billed = Billed::of(&sent);
            Digest {
                billed,
                cyber,
                said: digest::Digest::of_response(&proxy::canonical(&s.event, sent), KEEP_CHARS),
            }
        });
        let mut kept = self.lock(&self.bodies);
        if kept.len() >= MAX_BODIES {
            kept.clear();
        }
        kept.insert(key.clone(), d.clone());
        Some(d)
    }

    /// The events of a session as the page reads them: the inspector's light form, with where each
    /// is stored (`at`) and what the cells need of its body (`cell`).
    pub fn page_events(&self, events: &[Stored]) -> Vec<Value> {
        par_map(events, |s| {
            let mut v = s.event.lite_json();
            v["at"] = s.at.clone().into();
            if let Some(d) = self.digest(s) {
                v["cell"] = d.for_cell(s.event.name == "api_response_body");
            } else if s.event.name.ends_with("user_prompt")
                && let Some(key) = your_prompt(&s.event).and_then(prompt_key)
            {
                v["cell"] = json!({"prompt_key": key});
            } else if let Some(out) = span_output(&s.event) {
                v["cell"] = json!({"output": out.chars().take(CELL_CHARS).collect::<String>()});
            }
            v
        })
    }

    /// Each tool call's result in a session: what a later request told the model, else what its
    /// tool span or Codex's own event logged. `apart`: where the events are stored that are not to be
    /// read, as they may tell of another call.
    pub fn results(&self, events: &[Stored], apart: &HashSet<&str>) -> HashMap<String, String> {
        let digests = par_map(events, |s| {
            (s.event.name == "api_request_body" && !apart.contains(s.at.as_str()))
                .then(|| self.digest(s))
                .flatten()
        });
        let mut out = HashMap::new();
        for (id, t, _) in digests.iter().flatten().flat_map(|d| &d.results) {
            out.entry(id.clone()).or_insert_with(|| t.clone());
        }
        for Stored { event: e, .. } in events {
            let logged = if is_codex(&e.name, &e.resource) {
                text(&e.attrs, "output")
            } else {
                span_output(e)
            };
            let id = ["tool_use_id", "gen_ai.tool.call.id", "call_id"]
                .iter()
                .find_map(|k| text(&e.attrs, k));
            if let (Some(id), Some(t)) = (id, logged) {
                out.entry(id.to_string()).or_insert_with(|| kept(t));
            }
        }
        out
    }
}

/// The output a Claude Code tool span carries (OTEL_LOG_TOOL_CONTENT=1).
fn span_output(e: &Event) -> Option<&str> {
    if e.kind != "span" || e.name != "claude_code.tool" {
        return None;
    }
    e.span
        .as_ref()?
        .get("events")?
        .as_array()?
        .iter()
        .find(|ev| text_of(ev, "name") == Some("tool.output"))?
        .pointer("/attrs/output")?
        .as_str()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// A capture in a scratch folder, removed on drop.
    struct Scratch {
        dir: PathBuf,
        capture: Capture,
    }
    impl Scratch {
        fn new() -> Scratch {
            use std::sync::atomic::{AtomicU32, Ordering};
            static N: AtomicU32 = AtomicU32::new(0);
            let n = N.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("cai-compare-test-{}-{n}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(dir.join("events")).unwrap();
            fs::create_dir_all(dir.join("raw")).unwrap();
            let dir = dir.canonicalize().unwrap();
            let capture = Capture::new(dir.join("events"), dir.join("raw"));
            Scratch { dir, capture }
        }
        fn write(&self, name: &str, events: &[Value]) {
            let text: String = events.iter().map(|e| format!("{e}\n")).collect();
            fs::write(self.dir.join("events").join(format!("{name}.jsonl")), text).unwrap();
        }
        fn body(&self, name: &str, body: &Value) {
            fs::write(self.dir.join("raw").join(name), body.to_string()).unwrap();
        }
        fn names(&self, id: &str) -> Vec<String> {
            let events = self.capture.events(id).unwrap();
            events.iter().map(|s| s.event.name.clone()).collect()
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn event(session: &str, name: &str, seq: i64, attrs: Value) -> Value {
        json!({"kind": "log", "name": name, "ts_ms": 1_000 + seq, "seq": seq, "session_id": session,
            "received_ms": 1_000 + seq, "attrs": attrs, "resource": {"service.name": "claude-code", "service.version": "9.9.9"}})
    }

    #[test]
    fn lists_the_sessions_newest_first_with_what_their_events_say() {
        let s = Scratch::new();
        s.write(
            "old",
            &[
                event("old", "user_prompt", 1, json!({"prompt": "/model", "command_name": "model", "command_source": "builtin"})),
                event("old", "user_prompt", 2, json!({"prompt": "<task-notification>x</task-notification>"})),
                event("old", "user_prompt", 3, json!({"prompt": "Fix\n  the bug"})),
                event("old", "user_prompt", 4, json!({"prompt": "And test"})),
                event("old", "api_request_body", 5, json!({})),
                event("old", "api_request", 6, json!({"model": "m1"})),
                event("old", "api_request_body", 7, json!({})),
            ],
        );
        s.write(
            "new",
            &[event("new", "api_request", 90, json!({"model": "m2"}))],
        );
        s.write(
            "unknown",
            &[event(UNKNOWN_SESSION, "api_request", 99, json!({}))],
        );
        fs::write(s.dir.join("events/notes.txt"), "no session").unwrap();
        fs::write(s.dir.join("events/damaged.jsonl"), b"\xff{not json\n").unwrap();
        let list = s.capture.sessions().unwrap();
        assert_eq!(
            list.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["new", "old"]
        );
        let old = &list[1];
        assert_eq!(old.title.as_deref(), Some("Fix the bug"));
        assert_eq!(
            (old.calls, old.first, old.last),
            (2, 1_001, 1_007),
            "a call without an end counts"
        );
        assert_eq!(old.models, BTreeSet::from(["m1".to_string()]));
        assert_eq!(old.version.as_deref(), Some("9.9.9"));
        assert_eq!(list[0].title, None);
        // A file that grew is read again; one that is gone is no session any more.
        s.write(
            "new",
            &[
                event("new", "api_request", 90, json!({"model": "m2"})),
                event("new", "api_request", 91, json!({"model": "m3"})),
            ],
        );
        fs::remove_file(s.dir.join("events/old.jsonl")).unwrap();
        let list = s.capture.sessions().unwrap();
        assert_eq!((list.len(), list[0].calls), (1, 2));
        fs::remove_dir_all(s.dir.join("events")).unwrap();
        assert!(s.capture.sessions().unwrap().is_empty());
    }

    fn relayed(session: &str, name: &str, seq: i64, attrs: Value) -> Value {
        let mut e = event(session, name, seq, attrs);
        e["attrs"]["inspector.source"] = "proxy".into();
        e["attrs"]["inspector.api"] = "responses".into();
        e
    }

    #[test]
    fn a_call_that_telemetry_and_the_proxy_both_hold_is_listed_as_one() {
        let s = Scratch::new();
        let one = |id: &str| {
            vec![
                event(id, "api_request_body", 1, json!({})),
                event(id, "api_request", 2, json!({"model": "m"})),
            ]
        };
        let two = |id: &str| {
            (0..2)
                .flat_map(|i| {
                    [
                        relayed(id, "api_request_body", 3 + i * 2, json!({})),
                        relayed(id, "api_error", 4 + i * 2, json!({"model": "m"})),
                    ]
                })
                .collect::<Vec<_>>()
        };
        s.write("both", &[one("both"), two("both")].concat());
        s.write("proxy", &two("proxy"));
        let list = s.capture.sessions().unwrap();
        let calls: Vec<_> = list.iter().map(|c| (c.id.as_str(), c.calls)).collect();
        assert!(
            calls.contains(&("both", 2)) && calls.contains(&("proxy", 2)),
            "{calls:?}"
        );
    }

    #[test]
    fn the_list_says_which_record_each_session_came_from() {
        let s = Scratch::new();
        s.write("otel", &[event("otel", "api_request", 1, json!({}))]);
        s.write("proxy", &[relayed("proxy", "api_request", 2, json!({}))]);
        s.write(
            "both",
            &[
                event("both", "user_prompt", 3, json!({"prompt": "go"})),
                relayed("both", "api_request", 4, json!({})),
            ],
        );
        let list = s.capture.sessions().unwrap();
        let got: Vec<_> = list.iter().map(|c| (c.id.as_str(), c.source)).collect();
        assert_eq!(
            got,
            [("both", "both"), ("proxy", "proxy"), ("otel", "telemetry")]
        );
    }

    #[test]
    fn a_relayed_session_is_named_by_your_prompt_not_by_a_title_or_a_suggestion() {
        let s = Scratch::new();
        let ask = |id: &str, seq: i64, tools: i64, text: &str| {
            let mut e = relayed(id, "api_request_body", seq, json!({}));
            e["summary"] =
                json!({"n_tools": tools, "last_user_text": text, "last_user_tool_results": 0});
            e
        };
        let suggest = "[SUGGESTION MODE: Suggest what comes next]";
        s.write(
            "a",
            &[
                ask("a", 1, 0, "<session>\nFix it\n</session>"),
                ask("a", 2, 3, suggest),
                ask("a", 3, 3, "Fix it"),
            ],
        );
        // An agent that has no tools at all asks without them.
        s.write("b", &[ask("b", 4, 0, "Hello")]);
        s.write("c", &[ask("c", 5, 3, suggest)]);
        let list = s.capture.sessions().unwrap();
        let got: Vec<_> = list.iter().map(|c| c.title.as_deref()).collect();
        assert_eq!(got, [None, Some("Hello"), Some("Fix it")]);
    }

    #[test]
    fn a_relayed_body_is_read_from_the_proxys_folder_in_the_inspectors_format() {
        let s = Scratch::new();
        fs::create_dir_all(s.dir.join("proxy-bodies")).unwrap();
        let mut q = relayed("s", "api_request_body", 1, json!({}));
        q["payload_ref"] = "q.json".into();
        let mut a = relayed("s", "api_response_body", 2, json!({}));
        a["payload_ref"] = "a.json".into();
        let write = |dir: &str, name: &str, v: Value| {
            fs::write(s.dir.join(dir).join(name), v.to_string()).unwrap()
        };
        write(
            "proxy-bodies",
            "q.json",
            json!({"input": [
            {"type": "function_call_output", "call_id": "c1", "output": "the result"}, {"role": "user", "content": "and now?"}]}),
        );
        write(
            "proxy-bodies",
            "a.json",
            json!({"output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Done"}]}]}),
        );
        // One of the same name among the raw bodies is another agent's.
        write("raw", "q.json", json!({"input": "wrong"}));
        s.write("s", &[q, a]);
        let events = s.capture.events("s").unwrap();
        let page = s.capture.page_events(&events);
        assert_eq!(page[0]["cell"]["input"], json!(["and now?"]));
        assert_eq!(page[1]["cell"]["text"], "Done");
        assert_eq!(
            s.capture.results(&events, &HashSet::new())["c1"],
            "the result"
        );
    }

    #[test]
    fn a_session_is_found_by_its_id_or_the_start_of_only_one() {
        let s = Scratch::new();
        for id in ["abc", "abcd", "xyz"] {
            s.write(id, &[event(id, "api_request", 1, json!({}))]);
        }
        let find = |id| s.capture.find(id).unwrap();
        assert_eq!(find("x"), Ok("xyz".into()));
        assert_eq!(
            find("abc"),
            Ok("abc".into()),
            "a whole id wins over a longer one"
        );
        assert_eq!(
            find("ab"),
            Err(Missing::Several(vec!["abc".into(), "abcd".into()]))
        );
        assert_eq!(find("q"), Err(Missing::Unknown));
        assert_eq!(find(""), Err(Missing::Unknown));
    }

    #[test]
    fn sessions_whose_ids_give_one_file_name_stay_apart() {
        // The inspector's store writes an id's odd characters as "_" (session_file in src/store.rs).
        let s = Scratch::new();
        let result = |id: &str, seq, output: &str| {
            let mut e = event(id, "claude_code.tool", seq, json!({"tool_use_id": "t1"}));
            e["kind"] = "span".into();
            e["span"] = json!({"events": [{"name": "tool.output", "attrs": {"output": output}}]});
            e
        };
        s.write(
            "team_a",
            &[
                event("team:a", "user_prompt", 1, json!({"prompt": "one"})),
                event("team_a", "user_prompt", 1, json!({"prompt": "two"})),
                result("team_a", 2, "secret of two"),
                result("team:a", 3, "of one"),
                event(UNKNOWN_SESSION, "api_request", 4, json!({})),
            ],
        );
        let titles: Vec<_> = s.capture.sessions().unwrap();
        let titles: Vec<_> = titles
            .iter()
            .map(|c| (c.id.as_str(), c.title.as_deref().unwrap()))
            .collect();
        assert_eq!(titles, [("team:a", "one"), ("team_a", "two")]);
        for (id, output) in [("team:a", "of one"), ("team_a", "secret of two")] {
            assert_eq!(s.capture.find(id).unwrap(), Ok(id.into()));
            let events = s.capture.events(id).unwrap();
            assert_eq!(events.len(), 2);
            assert!(events.iter().all(|e| e.event.session_id == id));
            assert_eq!(s.capture.results(&events, &HashSet::new())["t1"], output);
        }
        assert_eq!(
            s.capture.find("team").unwrap(),
            Err(Missing::Several(vec!["team:a".into(), "team_a".into()]))
        );
    }

    #[test]
    fn a_session_without_a_logged_prompt_is_listed_by_its_first_request() {
        let s = Scratch::new();
        let body = |id: &str, seq, attrs: Value, text: &str, results: i64| {
            let mut e = event(id, "api_request_body", seq, attrs);
            e["summary"] = json!({"last_user_text": text, "last_user_tool_results": results});
            e
        };
        let hidden = event("s", "user_prompt", 1, json!({"prompt": "<REDACTED>"}));
        s.write(
            "s",
            &[
                hidden,
                body(
                    "s",
                    2,
                    json!({"query_source": "generate_session_title"}),
                    "title it",
                    0,
                ),
                body("s", 3, json!({"agent_id": "a1"}), "a task", 0),
                body("s", 4, json!({}), "tool output", 1),
                body(
                    "s",
                    5,
                    json!({}),
                    "<system-reminder>x</system-reminder>Fix\n it",
                    0,
                ),
                body("s", 6, json!({}), "Later", 0),
            ],
        );
        s.write(
            "t",
            &[
                body("t", 1, json!({}), "of the body", 0),
                event("t", "user_prompt", 2, json!({"prompt": "Logged"})),
            ],
        );
        let title = |id: &str| {
            let all = s.capture.sessions().unwrap();
            all.into_iter().find(|c| c.id == id).unwrap().title
        };
        assert_eq!(title("s").as_deref(), Some("Fix it"));
        assert_eq!(title("t").as_deref(), Some("Logged"));
    }

    #[test]
    fn a_session_is_listed_by_the_title_its_agent_was_given() {
        let s = Scratch::new();
        let title = json!({"query_source": "generate_session_title"});
        let answer = |id: &str, seq, mut attrs: Value, text: &str| {
            attrs["response"] = text.into();
            event(id, "assistant_response", seq, attrs)
        };
        s.write(
            "s",
            &[
                event("s", "user_prompt", 1, json!({"prompt": "Fix it"})),
                answer("s", 5, title.clone(), r#"{"title": "The  latest"}"#),
                answer("s", 3, title.clone(), r#"{"title": "The first"}"#),
                answer("s", 6, title.clone(), "<REDACTED>"),
                answer("s", 7, json!({}), r#"{"title": "No title of its own"}"#),
            ],
        );
        // The proxy sees no name: what Claude Code asks without tools, answered so, is one.
        let relayed_title = |id: &str, service: &str, tools: i64| {
            let ids = json!({"request_body_id": "b"});
            let mut ask = relayed(id, "api_request_body", 1, ids.clone());
            ask["summary"] =
                json!({"n_tools": tools, "last_user_text": "Hello", "last_user_tool_results": 0});
            let mut said = relayed(id, "api_response_body", 2, ids);
            said["summary"] = json!({"text": r#"{"title": "Relayed"}"#});
            for e in [&mut ask, &mut said] {
                e["resource"]["service.name"] = service.into();
            }
            s.write(id, &[ask, said]);
        };
        relayed_title("claude", "claude-code", 0);
        relayed_title("tools", "claude-code", 3);
        relayed_title("other", "my-agent", 0);
        let list = s.capture.sessions().unwrap();
        let of = |id: &str| list.iter().find(|c| c.id == id).unwrap().title.as_deref();
        assert_eq!(of("s"), Some("The latest"));
        assert_eq!(of("claude"), Some("Relayed"));
        assert_eq!((of("tools"), of("other")), (Some("Hello"), Some("Hello")));
    }

    #[test]
    fn a_codex_thread_that_asked_for_a_title_names_its_session_and_comes_with_it() {
        let s = Scratch::new();
        let codex = |id: &str, name: &str, ts: i64, mut attrs: Value| {
            attrs["conversation.id"] = id.into();
            json!({"kind": "log", "name": name, "ts_ms": ts, "time_ns": ts, "session_id": id, "received_ms": ts, "attrs": attrs, "resource": {"service.name": "codex_cli_rs"}})
        };
        let ask = |quoted: &str| json!({"prompt": format!("Generate a concise, single-line task title of at most 36 characters.\n\nUser prompt:\n{quoted}")});
        let answer = json!({"response": r#"{"title":"Fix the bug"}"#});
        s.write(
            "main",
            &[codex(
                "main",
                "codex.user_prompt",
                1,
                json!({"prompt": "go"}),
            )],
        );
        s.write(
            "names",
            &[
                codex("names", "codex.user_prompt", 2, ask("go")),
                codex("names", "codex.agent_response", 3, answer.clone()),
            ],
        );
        s.write(
            "lost",
            &[
                codex("lost", "codex.user_prompt", 4, ask("something else")),
                codex("lost", "codex.agent_response", 5, answer),
            ],
        );
        let list = s.capture.sessions().unwrap();
        let of = |id: &str| {
            let c = list.iter().find(|c| c.id == id).unwrap();
            (c.title.as_deref().unwrap_or(""), c.parent.as_deref())
        };
        assert_eq!(of("main"), ("Fix the bug", None));
        assert_eq!(of("names").1, Some("main"));
        // One that quotes no prompt captured is a session of its own, by what it was asked.
        assert!(of("lost").0.starts_with("Generate a concise") && of("lost").1.is_none());
        assert_eq!(s.names("main").len(), 3);
        assert_eq!(s.names("lost").len(), 2);
    }

    #[test]
    fn events_come_in_order_once_each_with_where_they_are_stored() {
        let s = Scratch::new();
        let (a, b) = (
            event("s", "tool_result", 5, json!({})),
            event("s", "user_prompt", 2, json!({"prompt": "p"})),
        );
        s.write("s", &[a.clone(), b, a.clone()]);
        fs::write(
            s.dir.join("events/s.jsonl"),
            [
                fs::read(s.dir.join("events/s.jsonl")).unwrap(),
                b"{\"cut".to_vec(),
            ]
            .concat(),
        )
        .unwrap();
        let events = s.capture.events("s").unwrap();
        assert_eq!(s.names("s"), ["user_prompt", "tool_result"]);
        assert_eq!(events[1].at, "s@0");
        assert_eq!(events[0].at, format!("s@{}", a.to_string().len() + 1));
        assert!(s.capture.events("none").unwrap().is_empty());
    }

    #[test]
    fn a_codex_session_comes_with_its_subagent_threads() {
        let s = Scratch::new();
        let codex = |id: &str, name: &str, ts: i64, attrs: Value| json!({"kind": "log", "name": name, "ts_ms": ts, "time_ns": ts, "session_id": id, "received_ms": ts, "attrs": attrs, "resource": {"service.name": "codex_cli_rs"}});
        s.write("main", &[
            codex("main", "codex.user_prompt", 1, json!({"conversation.id": "main", "prompt": "go"})),
            codex("main", "codex.agent_communication", 2, json!({"kind": "spawn", "sender_thread_id": "main", "receiver_thread_id": "child"})),
        ]);
        s.write("child", &[codex("child", "codex.sse_event", 3, json!({"conversation.id": "child", "event.kind": "response.completed", "model": "gpt"}))]);
        s.write(
            "grandchild",
            &[codex(
                "grandchild",
                "codex.user_prompt",
                4,
                json!({"conversation.id": "grandchild", "parent.conversation.id": "child"}),
            )],
        );
        s.write(
            "else",
            &[codex(
                "else",
                "codex.user_prompt",
                5,
                json!({"conversation.id": "else"}),
            )],
        );
        assert_eq!(s.names("main").len(), 4);
        assert_eq!(s.names("else").len(), 1);
        let parents: Vec<_> = s
            .capture
            .sessions()
            .unwrap()
            .into_iter()
            .map(|c| (c.id, c.parent))
            .collect();
        let parent = |x: &str, p: Option<&str>| (x.to_string(), p.map(str::to_string));
        assert_eq!(
            parents,
            [
                parent("else", None),
                parent("grandchild", Some("child")),
                parent("child", Some("main")),
                parent("main", None)
            ]
        );
    }

    #[test]
    fn a_prompt_is_known_again_by_its_whole_text() {
        let body = |t: &str| {
            digest::Digest::of_request(
                &json!({"messages": [{"role": "user", "content": t}]}),
                KEEP_CHARS,
            )
            .input_key
        };
        let long = |mid: &str| format!("{}{mid}{}", "a".repeat(40_000), "z".repeat(40_000));
        assert!(body("Fix it").is_some());
        assert_eq!(
            body("<system-reminder>x</system-reminder>\r\n \r\nFix\r\n  it \n"),
            body("Fix\n  it"),
            "reminders, blank ends and the kind of line ends are no part of it"
        );
        // Spacing can be what a prompt says: code indented otherwise is another program.
        let python = |last: &str| body(&format!("if True:\n    a()\n{last}"));
        assert_ne!(python("    b()"), python("b()"));
        assert_ne!(body("    a()\nb()"), body("a()\nb()"));
        assert_ne!(body("a\n\nb"), body("a\nb"));
        assert_ne!(body("alpha"), body("gamma"));
        assert_ne!(
            body(&long("one")),
            body(&long("two")),
            "also where what is kept of it is cut"
        );
        assert_eq!(body(" "), None);

        let s = Scratch::new();
        let same = "p".repeat(700);
        s.write(
            "s",
            &[
                event(
                    "s",
                    "user_prompt",
                    1,
                    json!({"prompt": format!("{same} one")}),
                ),
                event(
                    "s",
                    "user_prompt",
                    2,
                    json!({"prompt": format!("{same} two")}),
                ),
                event(
                    "s",
                    "user_prompt",
                    3,
                    json!({"prompt": "<REDACTED>", "prompt_length": 5}),
                ),
                event("s", "codex.user_prompt", 4, json!({"prompt": "Fix it"})),
            ],
        );
        let page = s.capture.page_events(&s.capture.events("s").unwrap());
        assert_eq!(
            page[0]["attrs"]["prompt"], page[1]["attrs"]["prompt"],
            "cut"
        );
        assert_ne!(page[0]["cell"], page[1]["cell"]);
        assert!(page[2].get("cell").is_none(), "not logged: not known");
        assert_eq!(page[3]["cell"]["prompt_key"], json!(body("Fix it")));
    }

    #[test]
    fn bodies_tell_the_cyber_program_asked_for_named_and_applied() {
        let s = Scratch::new();
        let blue = json!({"cyber": "daybreak_blue"});
        let meta = |v: Value| json!({"type": "response.metadata", "metadata": {"openai_chatgpt_moderation_metadata": {"final_answer": {"daybreakBlueApplied": v}}}});
        let created =
            |a: &Value| json!({"type": "response.created", "response": {"access_programs": a}});
        let bodies = [
            json!({"model": "gpt-t", "input": [], "access_programs": blue}),
            json!([created(&blue), meta(json!(true)), {"type": "response.completed", "response": {"access_programs": blue}}]),
            json!(format!(
                "data: {}\n\n",
                created(&json!({"cyber": "standard"}))
            )),
            json!({"object": "response", "output": [], "access_programs": blue}),
            // Nothing named, or not as a name: nothing is told.
            json!([
                created(&Value::Null),
                meta(json!(false)),
                meta(json!("true"))
            ]),
            json!({"model": "gpt-t", "input": [], "access_programs": {"cyber": 1}}),
            json!({"model": "gpt-t", "input": [], "access_programs": {"cyber": "x".repeat(500)}}),
        ];
        let events: Vec<Value> = (1..)
            .zip(&bodies)
            .map(|(i, b)| {
                let name = if b.get("input").is_some() {
                    "api_request_body"
                } else {
                    "api_response_body"
                };
                let mut e = event(
                    "s",
                    name,
                    i,
                    json!({"inspector.source": "proxy", "inspector.api": "responses"}),
                );
                e["payload"] = b.clone();
                e
            })
            .collect();
        s.write("s", &events);
        let page = s.capture.page_events(&s.capture.events("s").unwrap());
        let told: Vec<_> = page
            .iter()
            .map(|e| {
                let c = &e["cell"];
                assert!(c.is_object(), "read: {e}");
                (
                    c["cyber_program"].as_str(),
                    c["daybreak_blue_applied"].as_bool(),
                )
            })
            .collect();
        let long = "x".repeat(PROGRAM_CHARS);
        assert_eq!(
            told,
            [
                (Some("daybreak_blue"), None),
                (Some("daybreak_blue"), Some(true)),
                (Some("standard"), None),
                (Some("daybreak_blue"), None),
                (None, None),
                (None, None),
                (Some(long.as_str()), None),
            ]
        );
    }

    #[test]
    fn page_events_carry_what_their_cells_show_cut_short() {
        let s = Scratch::new();
        s.body(
            "q.json",
            &json!({"messages": [{"role": "user", "content": "é".repeat(5_000)}]}),
        );
        s.body(
            "p.json",
            &json!({"content": [{"type": "text", "text": "short"}]}),
        );
        fs::write(s.dir.join("secret.json"), "{}").unwrap();
        let file = |name: &str, seq, path: &str| {
            let mut e = event("s", name, seq, json!({}));
            e["payload_ref"] = path.into();
            e
        };
        let mut span = event(
            "s",
            "claude_code.tool",
            6,
            json!({"gen_ai.tool.call.id": "t9"}),
        );
        span["kind"] = "span".into();
        span["span"] = json!({"events": [{"name": "tool.output", "attrs": {"output": "printed"}}]});
        s.write(
            "s",
            &[
                file("api_request_body", 1, "q.json"),
                file("api_response_body", 2, "p.json"),
                file("api_response_body", 3, "../secret.json"),
                file("api_response_body", 4, "gone.json"),
                event("s", "api_request", 5, json!({})),
                span,
            ],
        );
        let events = s.capture.events("s").unwrap();
        let page = s.capture.page_events(&events);
        let input = page[0]["cell"]["input"][0].as_str().unwrap();
        assert_eq!(input.chars().count(), CELL_CHARS + 1);
        assert!(input.ends_with('…'));
        assert_eq!(page[1]["cell"], json!({"text": "short", "thinking": ""}));
        for i in [2, 3, 4] {
            assert!(page[i].get("cell").is_none(), "{}", page[i]);
        }
        assert_eq!(page[5]["cell"], json!({"output": "printed"}));
        assert_eq!(page[0]["at"], "s@0");
        assert_eq!(s.capture.results(&events, &HashSet::new())["t9"], "printed");
    }

    #[test]
    fn a_result_told_to_the_model_wins_over_the_logged_one() {
        let s = Scratch::new();
        s.body("q.json", &json!({"messages": [{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "told"}]}]}));
        let mut q = event("s", "api_request_body", 9, json!({}));
        q["payload_ref"] = "q.json".into();
        let mut span = event("s", "claude_code.tool", 1, json!({"tool_use_id": "t1"}));
        span["kind"] = "span".into();
        span["span"] = json!({"events": [{"name": "tool.output", "attrs": {"output": "logged"}}]});
        let mut codex = event(
            "s",
            "codex.tool_result",
            2,
            json!({"call_id": "c1", "output": "done"}),
        );
        codex["resource"] = json!({"service.name": "codex_cli_rs"});
        s.write("s", &[span, codex, q]);
        let r = s
            .capture
            .results(&s.capture.events("s").unwrap(), &HashSet::new());
        assert_eq!((r["t1"].as_str(), r["c1"].as_str()), ("told", "done"));
    }

    #[test]
    fn bodies_are_read_right_also_when_too_many_to_keep() {
        let s = Scratch::new();
        let events: Vec<Value> = (0..8)
            .map(|i| {
                s.body(
                    &format!("{i}.json"),
                    &json!({"content": [{"type": "text", "text": format!("answer {i}")}]}),
                );
                let mut e = event("s", "api_response_body", i, json!({}));
                e["payload_ref"] = format!("{i}.json").into();
                e
            })
            .collect();
        s.write("s", &events);
        let events = s.capture.events("s").unwrap();
        for _ in 0..2 {
            for (i, e) in events.iter().enumerate() {
                assert_eq!(s.capture.digest(e).unwrap().text, format!("answer {i}"));
                assert!(s.capture.bodies.lock().unwrap().len() <= MAX_BODIES);
            }
        }
    }

    #[test]
    fn a_codex_stream_event_that_ends_nothing_is_no_call() {
        let s = Scratch::new();
        let kind = |k: &str, seq| {
            event(
                "x",
                "codex.sse_event",
                seq,
                json!({"event.kind": k, "model": "gpt"}),
            )
        };
        s.write(
            "x",
            &[
                kind("response.created", 1),
                kind("response.completed", 2),
                kind("response.output_item.done", 3),
            ],
        );
        assert_eq!(s.capture.sessions().unwrap()[0].calls, 1);
    }

    #[test]
    fn a_tool_span_without_output_has_none() {
        let mut span = event("s", "claude_code.tool", 1, json!({}));
        span["kind"] = "span".into();
        let read = |v: &Value| {
            let e: Event = serde_json::from_value(v.clone()).unwrap();
            span_output(&e).map(str::to_string)
        };
        assert_eq!(read(&span), None);
        for inner in [
            json!({}),
            json!({"events": 1}),
            json!({"events": []}),
            json!({"events": [{"name": "tool.output"}]}),
        ] {
            span["span"] = inner;
            assert_eq!(read(&span), None);
        }
    }
}
