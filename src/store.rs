//! In-memory event store, persisted as one JSONL file per session.
//!
//! Durability rules:
//! - `add` returns only after the whole batch has been appended to disk. Events are added to
//!   memory and pushed to browsers only after that, so the UI never shows something that would
//!   be gone after a restart.
//! - If any write fails, `add` returns an error (the OTLP handler answers 503 so the exporter
//!   retries) and nothing from the batch is shown.
//! - Exporters resend a batch when its acknowledgement is lost or refused, so the same event can
//!   arrive more than once. The writer skips events already on disk (it handles batches one at a
//!   time, so a retry is checked after the first attempt has finished or failed), and `add`
//!   skips events already shown. A log's identity is its `event.sequence` (Claude Code) or, without
//!   one, its exporter timestamp and content (Codex). Events without an identity (see
//!   `dedupe_key`) are never skipped.
//!   `open` also drops duplicates, for files written by older versions.
//! - `shutdown` stops accepting batches, finishes every queued write and joins the writer thread.
//!
//! Speed: each event's light JSON for the browser (`Event::lite_json`, which reads terminal
//! commands with the rules) is made once, when the event is loaded or added, and kept beside it
//! in memory (never on disk, so a restart reads stored events with the current rules). A browser
//! connecting then gets its snapshot by joining those strings. Loading reads the session files,
//! and makes the light JSON, on all cores.

use crate::model::{Event, fnv64, is_codex};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, mpsc};
use std::thread::JoinHandle;
use tokio::sync::{broadcast, oneshot};

struct WriteJob {
    /// (session id, dedupe key, serialized event) in arrival order.
    lines: Vec<(String, Option<String>, String)>,
    done: oneshot::Sender<Result<(), String>>,
}

/// The events shown, in order, each with its light JSON for the browser (same index), and where
/// each session's events are, in order (`by_session`), so a question about a few sessions does
/// not read every event.
#[derive(Default)]
struct Shown {
    events: Vec<Arc<Event>>,
    lite: Vec<Box<str>>,
    by_session: HashMap<String, Vec<usize>>,
}

impl Shown {
    fn new(events: Vec<Arc<Event>>, lite: Vec<Box<str>>) -> Shown {
        let mut by_session: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, e) in events.iter().enumerate() {
            by_session.entry(e.session_id.clone()).or_default().push(i);
        }
        Shown {
            events,
            lite,
            by_session,
        }
    }
    fn push(&mut self, e: Arc<Event>, lite: Box<str>) {
        let at = self.events.len();
        match self.by_session.get_mut(&e.session_id) {
            Some(v) => v.push(at),
            None => {
                self.by_session.insert(e.session_id.clone(), vec![at]);
            }
        }
        self.events.push(e);
        self.lite.push(lite);
    }
}

/// The events stored, read while the store is locked: by id, and each session's in order.
pub struct EventsView<'a> {
    shown: &'a Shown,
}

impl<'a> EventsView<'a> {
    /// The event of id `id`.
    pub fn get(&self, id: u64) -> Option<&'a Arc<Event>> {
        let evs = &self.shown.events;
        // ids are assigned in increasing order, so binary search works.
        evs.binary_search_by_key(&id, |e| e.id)
            .ok()
            .map(|i| &evs[i])
    }
    /// How many events session `sid` has, and those past its first `from`, in order: its events
    /// are only ever added to, so a reader that keeps what it read asks for the rest alone.
    pub fn session_since(
        &self,
        sid: &str,
        from: usize,
    ) -> (usize, impl Iterator<Item = &'a Arc<Event>> + use<'a>) {
        let evs = &self.shown.events;
        let ix = self
            .shown
            .by_session
            .get(sid)
            .map_or(&[][..], Vec::as_slice);
        let rest = ix.get(from..).unwrap_or(&[]);
        (ix.len(), rest.iter().map(move |&i| &evs[i]))
    }
}

/// An event's light JSON for the browser, serialized.
fn lite_text(e: &Event) -> Box<str> {
    #[cfg(test)]
    tests::LITE_MADE.with(|n| n.set(n.get() + 1));
    e.lite_json().to_string().into_boxed_str()
}

/// A websocket message `{"type": <kind>, "events": [...]}` from serialized events.
fn events_message(kind: &str, lite: &[Box<str>]) -> String {
    let len = lite.iter().map(|l| l.len() + 1).sum::<usize>();
    let mut msg = String::with_capacity(len + kind.len() + 32);
    msg.push_str("{\"type\":\"");
    msg.push_str(kind);
    msg.push_str("\",\"events\":[");
    for (i, l) in lite.iter().enumerate() {
        if i > 0 {
            msg.push(',');
        }
        msg.push_str(l);
    }
    msg.push_str("]}");
    msg
}

/// `f` of every item, in order, computed on all cores.
pub fn par_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get());
    let chunk = items.len().div_ceil(threads).max(1);
    if items.len() <= chunk {
        return items.iter().map(&f).collect();
    }
    let f = &f;
    std::thread::scope(|scope| {
        let parts: Vec<_> = items
            .chunks(chunk)
            .map(|part| scope.spawn(move || part.iter().map(f).collect::<Vec<R>>()))
            .collect();
        parts
            .into_iter()
            .flat_map(|h| h.join().expect("par_map worker panicked"))
            .collect()
    })
}

/// The records of one session file, and how many of its lines could not be read.
fn read_session_file(path: &Path) -> std::io::Result<(Vec<Event>, usize)> {
    let mut events = Vec::new();
    let mut bad = 0usize;
    // Split on raw bytes, not `lines()`: a write cut off inside a multi-byte character leaves
    // invalid UTF-8, which `lines()` reports as an I/O error that would stop the whole load.
    // Here it is just one more record that fails to parse.
    for line in BufReader::new(File::open(path)?).split(b'\n') {
        let line = line?;
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        match serde_json::from_slice::<Event>(&line) {
            Ok(e) => events.push(e),
            // e.g. a line cut short by a failed write
            Err(_) => bad += 1,
        }
    }
    Ok((events, bad))
}

pub struct Store {
    events: RwLock<Shown>,
    /// Dedupe keys of the events in `events`. Locked only while `events` is write-locked.
    shown: Mutex<HashSet<String>>,
    /// The writer, and the next `ingest_seq`: numbers are handed out while it is locked, so they
    /// follow the order batches are written in.
    writer: Mutex<Option<mpsc::Sender<WriteJob>>>,
    next_ingest: AtomicU64,
    /// Held by `add` from numbering a batch to publishing it, so batches are written, added to
    /// `events` and pushed to the browser in the order of their `ingest_seq`. The writer works
    /// through one batch at a time anyway; this keeps a request whose write finished first from
    /// publishing ahead of an earlier one.
    in_order: tokio::sync::Mutex<()>,
    writer_thread: Mutex<Option<JoinHandle<()>>>,
    /// Pre-serialized websocket messages for newly added events.
    pub tx: broadcast::Sender<Arc<String>>,
}

fn session_file(dir: &Path, session_id: &str) -> PathBuf {
    let safe: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join(format!("{safe}.jsonl"))
}

/// Identity of an event, used to drop copies written twice by a retried batch.
/// `None` when the event has no reliable identity; those are never de-duplicated.
pub fn dedupe_key(e: &Event) -> Option<String> {
    if e.kind == "span" {
        let span = e.span.as_ref()?;
        let sid = span.get("span_id")?.as_str().filter(|s| !s.is_empty())?;
        let tid = span.get("trace_id").and_then(|t| t.as_str()).unwrap_or("");
        return Some(format!("s|{tid}|{sid}"));
    }
    if let Some(seq) = e.seq {
        return Some(format!("l|{}|{}|{}|{seq}", e.session_id, e.name, e.ts_ms));
    }
    // Codex logs no event.sequence. A retry resends the same record: same nanosecond timestamp,
    // same attributes and body. Two different Codex records never share all of them (each names
    // its conversation in its attributes). The session is left out: a message receive is filed by
    // its send (codex::Messages), so a copy resent after its send arrived gets another session
    // than the first, but it is the same record. Other exporters' logs without a sequence are not
    // deduplicated: theirs may differ only in their resource.
    if !is_codex(&e.name, &e.resource) {
        return None;
    }
    let ns = e.time_ns?;
    let content = serde_json::to_string(&(&e.attrs, &e.body)).ok()?;
    Some(format!("n|{}|{ns}|{}", e.name, fnv64(content.as_bytes())))
}

impl Store {
    /// Load all events from `events_dir` and start the background writer.
    pub fn open(events_dir: PathBuf) -> std::io::Result<Arc<Store>> {
        fs::create_dir_all(&events_dir)?;
        let mut events = Vec::new();
        let mut bad = 0usize;
        let mut dupes = 0usize;
        let mut seen = HashSet::new();
        let mut last_ingest = 0u64;
        let mut paths = Vec::new();
        for entry in fs::read_dir(&events_dir)? {
            let path = entry?.path();
            if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                paths.push(path);
            }
        }
        // Files are read in parallel, then de-duplicated in the order they were listed.
        for file in par_map(&paths, |p| read_session_file(p)) {
            let (file_events, file_bad) = file?;
            bad += file_bad;
            for e in file_events {
                last_ingest = last_ingest.max(e.ingest_seq);
                if let Some(k) = dedupe_key(&e)
                    && !seen.insert(k)
                {
                    dupes += 1;
                    continue;
                }
                events.push(e)
            }
        }
        if bad > 0 {
            eprintln!(
                "warning: skipped {bad} unreadable line(s) in {}",
                events_dir.display()
            );
        }
        if dupes > 0 {
            eprintln!("note: skipped {dupes} duplicate event(s) left by retried batches");
        }
        events.sort_by_key(|e| (e.ts_ms, e.seq.unwrap_or(0), e.received_ms));
        let events: Vec<Arc<Event>> = events
            .into_iter()
            .enumerate()
            .map(|(i, mut e)| {
                e.id = i as u64 + 1;
                Arc::new(e)
            })
            .collect();
        let lite = par_map(&events, |e| lite_text(e));

        let (wtx, wrx) = mpsc::channel::<WriteJob>();
        let handle = std::thread::Builder::new()
            .name("event-writer".into())
            .spawn({
                let on_disk = seen.clone();
                move || writer_loop(events_dir, on_disk, wrx)
            })?;
        let (tx, _) = broadcast::channel(4096);
        Ok(Arc::new(Store {
            events: RwLock::new(Shown::new(events, lite)),
            shown: Mutex::new(seen),
            writer: Mutex::new(Some(wtx)),
            next_ingest: AtomicU64::new(last_ingest + 1),
            in_order: tokio::sync::Mutex::new(()),
            writer_thread: Mutex::new(Some(handle)),
            tx,
        }))
    }

    pub fn len(&self) -> usize {
        self.events.read().unwrap().events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn session_count(&self) -> usize {
        self.events.read().unwrap().by_session.len()
    }

    /// Persist a batch, then make it visible. Returns an error if any part of the batch could
    /// not be written; in that case nothing from the batch is shown. Events already received
    /// are skipped (see the module docs).
    pub async fn add(&self, mut new: Vec<Event>) -> Result<(), String> {
        if new.is_empty() {
            return Ok(());
        }
        let _in_order = self.in_order.lock().await;
        let (done_tx, done_rx) = oneshot::channel();
        {
            let writer = self.writer.lock().unwrap();
            let w = writer.as_ref().ok_or("shutting down")?;
            // Numbered in the order batches reach the writer. A copy the writer then skips (an
            // exporter retry) uses up a number; the order of the others is what matters.
            let first = self
                .next_ingest
                .fetch_add(new.len() as u64, Ordering::Relaxed);
            let mut lines = Vec::with_capacity(new.len());
            for (i, e) in new.iter_mut().enumerate() {
                e.ingest_seq = first + i as u64;
                let line =
                    serde_json::to_string(e).map_err(|err| format!("serialize event: {err}"))?;
                lines.push((e.session_id.clone(), dedupe_key(e), line));
            }
            w.send(WriteJob {
                lines,
                done: done_tx,
            })
            .map_err(|_| "event writer stopped".to_string())?;
        }
        done_rx
            .await
            .map_err(|_| "event writer stopped".to_string())??;

        let total = new.len();
        let msg = {
            let mut evs = self.events.write().unwrap();
            let mut shown = self.shown.lock().unwrap();
            let mut next = evs.events.last().map(|e| e.id).unwrap_or(0) + 1;
            let from = evs.events.len();
            for mut e in new {
                if let Some(k) = dedupe_key(&e)
                    && !shown.insert(k)
                {
                    continue;
                }
                e.id = next;
                next += 1;
                let lite = lite_text(&e);
                evs.push(Arc::new(e), lite);
            }
            let added = evs.events.len() - from;
            if added < total {
                eprintln!(
                    "note: ignored {} event(s) received before (exporter retry)",
                    total - added
                );
            }
            if added == 0 {
                return Ok(());
            }
            // Made while the lock is held, so no snapshot can come between and contain these
            // events after a later batch's message (the page de-duplicates by id anyway).
            events_message("events", &evs.lite[from..])
        };
        let _ = self.tx.send(Arc::new(msg));
        Ok(())
    }

    /// Stop accepting batches, finish all queued writes and wait for the writer thread.
    /// Blocking: call from `spawn_blocking`.
    pub fn shutdown(&self) {
        drop(self.writer.lock().unwrap().take());
        if let Some(h) = self.writer_thread.lock().unwrap().take() {
            let _ = h.join();
        }
    }

    /// Read every event, in order.
    pub fn with_events<R>(&self, f: impl FnOnce(&[Arc<Event>]) -> R) -> R {
        f(&self.events.read().unwrap().events)
    }

    /// Read events by id and by session, without reading every event.
    pub fn with_view<R>(&self, f: impl FnOnce(&EventsView) -> R) -> R {
        f(&EventsView {
            shown: &self.events.read().unwrap(),
        })
    }

    pub fn get(&self, id: u64) -> Option<Arc<Event>> {
        self.with_view(|v| v.get(id).cloned())
    }

    /// Every event, for a browser that connects (or fell behind).
    pub fn snapshot_message(&self) -> String {
        events_message("snapshot", &self.events.read().unwrap().lite)
    }
}

/// Runs until every sender is dropped and the queue is empty, so queued jobs are always finished.
/// `on_disk` holds the dedupe keys of every event already written; lines with a key in it are
/// skipped, and keys are added only once their session's write has succeeded.
fn writer_loop(dir: PathBuf, mut on_disk: HashSet<String>, rx: mpsc::Receiver<WriteJob>) {
    let mut files: HashMap<String, File> = HashMap::new();
    while let Ok(job) = rx.recv() {
        // One buffer per session, so each session file gets one write.
        let mut order: Vec<String> = Vec::new();
        let mut buffers: HashMap<String, (String, Vec<String>)> = HashMap::new();
        let mut in_batch: HashSet<String> = HashSet::new();
        for (sid, key, line) in job.lines {
            if let Some(k) = &key
                && (on_disk.contains(k) || !in_batch.insert(k.clone()))
            {
                continue;
            }
            let (buf, keys) = buffers.entry(sid.clone()).or_insert_with(|| {
                order.push(sid);
                (String::new(), Vec::new())
            });
            buf.push_str(&line);
            buf.push('\n');
            keys.extend(key);
        }
        let mut first_err: Option<String> = None;
        for sid in order {
            let (buf, keys) = buffers.remove(&sid).expect("buffered above");
            match append(&dir, &mut files, &sid, &buf) {
                Ok(()) => on_disk.extend(keys),
                Err(err) => {
                    eprintln!("error: {err}");
                    first_err.get_or_insert(err);
                }
            }
        }
        let _ = job.done.send(first_err.map_or(Ok(()), Err));
    }
}

fn append(
    dir: &Path,
    files: &mut HashMap<String, File>,
    sid: &str,
    data: &str,
) -> Result<(), String> {
    let path = session_file(dir, sid);
    // Re-open if the user deleted the folder or file while we were running.
    if !path.exists() {
        files.remove(sid);
        fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    }
    if !files.contains_key(sid) {
        let mut f = OpenOptions::new()
            .read(true)
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("open {}: {e}", path.display()))?;
        // A file left with a cut-off last line (crash, full disk, failed write) would otherwise
        // glue our first new line onto it, and both would be lost on the next load.
        end_with_newline(&mut f).map_err(|e| format!("repair {}: {e}", path.display()))?;
        files.insert(sid.to_string(), f);
    }
    let res = files
        .get_mut(sid)
        .expect("inserted above")
        .write_all(data.as_bytes());
    if let Err(e) = res {
        // Part of the batch may be on disk now. Dropping the handle makes the next append
        // reopen the file, which ends the cut-off line first.
        files.remove(sid);
        return Err(format!("write {}: {e}", path.display()));
    }
    Ok(())
}

/// Adds to the session file `to` the records of `from` that it lacks, a line each: a session two
/// data folders hold parts of. Doing it again adds nothing.
pub(crate) fn add_records(from: &Path, to: &Path) -> std::io::Result<()> {
    let known = BufReader::new(File::open(to)?)
        .split(b'\n')
        .collect::<std::io::Result<HashSet<_>>>()?;
    let mut out = OpenOptions::new().read(true).append(true).open(to)?;
    end_with_newline(&mut out)?;
    let mut out = std::io::BufWriter::new(out);
    for line in BufReader::new(File::open(from)?).split(b'\n') {
        let line = line?;
        if !known.contains(&line) {
            out.write_all(&line)?;
            out.write_all(b"\n")?;
        }
    }
    out.flush()?;
    out.get_ref().sync_all()
}

/// If the file is not empty and its last byte is not '\n', append one.
fn end_with_newline(f: &mut File) -> std::io::Result<()> {
    let len = f.metadata()?.len();
    if len == 0 {
        return Ok(());
    }
    let mut last = [0u8; 1];
    f.seek(SeekFrom::Start(len - 1))?;
    f.read_exact(&mut last)?;
    if last[0] != b'\n' {
        f.write_all(b"\n")?; // append mode: always goes to the end
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;
    use serde_json::{Map, Value, json};

    thread_local! {
        /// How many events' light JSON this thread made (`lite_text`).
        pub(super) static LITE_MADE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    fn log(session: &str, name: &str, ts: i64, seq: Option<i64>) -> Event {
        Event {
            id: 0,
            kind: "log".into(),
            name: name.into(),
            ts_ms: ts,
            end_ts_ms: None,
            seq,
            time_ns: None,
            session_id: session.into(),
            received_ms: ts,
            ingest_seq: 0,
            attrs: Map::new(),
            resource: Map::new(),
            body: None,
            span: None,
            payload: None,
            payload_ref: None,
            summary: None,
        }
    }

    fn span(session: &str, span_id: &str, ts: i64) -> Event {
        let mut e = log(session, "claude_code.tool", ts, None);
        e.kind = "span".into();
        e.span = Some(json!({"trace_id": "t", "span_id": span_id}));
        e
    }

    fn lines(path: &Path) -> Vec<String> {
        fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn names(store: &Store) -> Vec<String> {
        store
            .events
            .read()
            .unwrap()
            .events
            .iter()
            .map(|e| e.name.clone())
            .collect()
    }

    fn events_in(msg: &str) -> Vec<Value> {
        let v: Value = serde_json::from_str(msg).unwrap();
        v["events"].as_array().unwrap().clone()
    }

    #[test]
    fn session_file_names_are_sanitized() {
        let d = Path::new("/d");
        assert_eq!(
            session_file(d, "abc-DEF_1"),
            Path::new("/d/abc-DEF_1.jsonl")
        );
        assert_eq!(
            session_file(d, "../../etc/x"),
            Path::new("/d/______etc_x.jsonl")
        );
        assert_eq!(session_file(d, "é"), Path::new("/d/_.jsonl"));
    }

    #[test]
    fn dedupe_keys() {
        assert_eq!(
            dedupe_key(&log("s", "n", 5, Some(2))).as_deref(),
            Some("l|s|n|5|2")
        );
        assert_eq!(dedupe_key(&log("s", "n", 5, None)), None);
        // Another exporter's log without event.sequence is not deduplicated by its content: two
        // such records may differ only in a session.id of their resource.
        let mut other_agent = log("s", "user_prompt", 5, None);
        other_agent.time_ns = Some(5_000_000_123);
        assert_eq!(dedupe_key(&other_agent), None);
        // Codex's are, also those known as Codex by their service.name.
        let mut by_service = other_agent.clone();
        by_service
            .resource
            .insert("service.name".into(), json!("codex_exec"));
        assert!(dedupe_key(&by_service).is_some());
        // A Codex log with no timestamp at all has nothing to be known by.
        by_service.time_ns = None;
        assert_eq!(dedupe_key(&by_service), None);
        // A log without event.sequence (Codex) is known by its exporter time and its content.
        let mut a = log("s", "codex.tool_result", 5, None);
        a.time_ns = Some(5_000_000_123);
        a.attrs.insert("call_id".into(), json!("c1"));
        let key = dedupe_key(&a).unwrap();
        assert!(key.starts_with("n|codex.tool_result|5000000123|"), "{key}");
        assert_eq!(
            dedupe_key(&a.clone()),
            Some(key.clone()),
            "a resent copy has the same key"
        );
        let mut other = a.clone();
        other.attrs.insert("call_id".into(), json!("c2"));
        assert_ne!(
            dedupe_key(&other),
            Some(key.clone()),
            "another call at the same instant"
        );
        // A copy filed under another session (a message receive resent once its send is known)
        // is the same record.
        let mut refiled = a.clone();
        refiled.session_id = "t".into();
        assert_eq!(dedupe_key(&refiled), Some(key.clone()));
        let mut later = a.clone();
        later.time_ns = Some(5_000_000_124);
        assert_ne!(dedupe_key(&later), Some(key.clone()));
        let mut body = a.clone();
        body.body = Some(json!("text"));
        assert_ne!(dedupe_key(&body), Some(key.clone()));
        // event.sequence still wins.
        let mut seq = a.clone();
        seq.seq = Some(3);
        assert_eq!(
            dedupe_key(&seq).as_deref(),
            Some("l|s|codex.tool_result|5|3")
        );
        assert_eq!(dedupe_key(&span("s", "sp", 1)).as_deref(), Some("s|t|sp"));
        let mut no_id = span("s", "", 1);
        assert_eq!(dedupe_key(&no_id), None);
        no_id.span = None;
        assert_eq!(dedupe_key(&no_id), None);
        let mut no_trace = span("s", "x", 1);
        no_trace.span = Some(json!({"span_id": "x"}));
        assert_eq!(dedupe_key(&no_trace).as_deref(), Some("s||x"));
    }

    #[tokio::test]
    async fn add_persists_then_shows_and_broadcasts() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        let store = Store::open(dir.clone()).unwrap();
        assert_eq!(store.len(), 0);
        let mut rx = store.tx.subscribe();

        store
            .add(vec![
                log("s1", "a", 10, Some(1)),
                log("s2", "b", 20, Some(1)),
            ])
            .await
            .unwrap();

        // On disk before add returned.
        assert_eq!(lines(&dir.join("s1.jsonl")).len(), 1);
        assert_eq!(lines(&dir.join("s2.jsonl")).len(), 1);
        assert_eq!(store.len(), 2);
        assert_eq!(store.session_count(), 2);
        let msg = rx.try_recv().unwrap();
        let evs = events_in(&msg);
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0]["id"], 1);
        assert_eq!(evs[1]["id"], 2);
        assert_eq!(store.get(2).unwrap().name, "b");
        assert!(store.get(3).is_none());

        let snap: Value = serde_json::from_str(&store.snapshot_message()).unwrap();
        assert_eq!(snap["type"], "snapshot");
        assert_eq!(snap["events"].as_array().unwrap().len(), 2);

        // An empty batch is a no-op.
        store.add(vec![]).await.unwrap();
        assert!(rx.try_recv().is_err());
        store.shutdown();
    }

    #[tokio::test]
    async fn each_sessions_events_are_found_in_order_after_load_and_adds() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        let store = Store::open(dir.clone()).unwrap();
        let names = |st: &Store, sid: &str| -> Vec<(u64, String)> {
            st.with_view(|v| {
                let (n, evs) = v.session_since(sid, 0);
                let all: Vec<(u64, String)> = evs.map(|e| (e.id, e.name.clone())).collect();
                assert_eq!(n, all.len());
                all
            })
        };
        store
            .add(vec![
                log("s1", "a", 10, Some(1)),
                log("s2", "b", 20, Some(1)),
            ])
            .await
            .unwrap();
        // A retried event is indexed once.
        store
            .add(vec![
                log("s1", "a", 10, Some(1)),
                log("s1", "c", 30, Some(2)),
            ])
            .await
            .unwrap();
        assert_eq!(
            names(&store, "s1"),
            vec![(1, "a".to_string()), (3, "c".to_string())]
        );
        assert_eq!(names(&store, "s2"), vec![(2, "b".to_string())]);
        assert!(names(&store, "nope").is_empty());
        // Past a count already read: only the rest, and nothing past the end.
        store.with_view(|v| {
            let (n, rest) = v.session_since("s1", 1);
            assert_eq!((n, rest.map(|e| e.id).collect::<Vec<_>>()), (2, vec![3]));
            assert_eq!(v.session_since("s1", 5).1.count(), 0);
            assert_eq!(v.session_since("nope", 3).0, 0);
        });
        store.with_view(|v| {
            assert_eq!(v.get(3).unwrap().name, "c");
            assert!(v.get(4).is_none());
        });
        store.shutdown();
        // Loaded again: events are numbered by time, and each session's still found in order.
        let store = Store::open(dir).unwrap();
        assert_eq!(store.session_count(), 2);
        assert_eq!(
            names(&store, "s1"),
            vec![(1, "a".to_string()), (3, "c".to_string())]
        );
        assert_eq!(names(&store, "s2"), vec![(2, "b".to_string())]);
        store.shutdown();
    }

    #[tokio::test]
    async fn retried_batch_is_neither_written_nor_shown_twice() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        let store = Store::open(dir.clone()).unwrap();
        let mut rx = store.tx.subscribe();
        let batch = || vec![log("s", "a", 1, Some(1)), span("s", "sp1", 2)];
        store.add(batch()).await.unwrap();
        let _ = rx.try_recv().unwrap();
        store.add(batch()).await.unwrap();
        assert_eq!(lines(&dir.join("s.jsonl")).len(), 2);
        assert_eq!(store.len(), 2);
        assert!(
            rx.try_recv().is_err(),
            "a retry must not reach the browser again"
        );

        // A copy inside one batch is dropped too; a new event in the retry still arrives.
        store
            .add(vec![
                log("s", "c", 3, Some(3)),
                log("s", "c", 3, Some(3)),
                log("s", "a", 1, Some(1)),
            ])
            .await
            .unwrap();
        assert_eq!(lines(&dir.join("s.jsonl")).len(), 3);
        assert_eq!(names(&store), vec!["a", "claude_code.tool", "c"]);
        assert_eq!(events_in(&rx.try_recv().unwrap()).len(), 1);
        store.shutdown();
    }

    #[tokio::test]
    async fn events_without_identity_are_never_dropped() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        let store = Store::open(dir.clone()).unwrap();
        store.add(vec![log("s", "a", 1, None)]).await.unwrap();
        store.add(vec![log("s", "a", 1, None)]).await.unwrap();
        assert_eq!(store.len(), 2);
        assert_eq!(lines(&dir.join("s.jsonl")).len(), 2);
        store.shutdown();
    }

    #[tokio::test]
    async fn storage_error_shows_nothing_and_a_retry_later_succeeds_once() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        let store = Store::open(dir.clone()).unwrap();
        let mut rx = store.tx.subscribe();
        // Replace the events folder with a file: no session file can be created.
        fs::remove_dir_all(&dir).unwrap();
        fs::write(&dir, b"not a folder").unwrap();

        let batch = || vec![log("s", "a", 1, Some(1))];
        let err = store.add(batch()).await.unwrap_err();
        assert!(err.contains("create"), "{err}");
        assert_eq!(store.len(), 0);
        assert!(rx.try_recv().is_err());

        fs::remove_file(&dir).unwrap();
        store.add(batch()).await.unwrap();
        store.add(batch()).await.unwrap();
        assert_eq!(store.len(), 1);
        assert_eq!(lines(&dir.join("s.jsonl")).len(), 1);
        store.shutdown();
    }

    #[tokio::test]
    async fn data_folder_deleted_while_running_is_recreated() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        let store = Store::open(dir.clone()).unwrap();
        store.add(vec![log("s", "a", 1, Some(1))]).await.unwrap();
        fs::remove_dir_all(tmp.path().join("events")).unwrap();
        store.add(vec![log("s", "b", 2, Some(2))]).await.unwrap();
        let l = lines(&dir.join("s.jsonl"));
        assert_eq!(l.len(), 1);
        assert!(l[0].contains("\"b\""));
        assert_eq!(store.len(), 2);
        store.shutdown();

        // Only what is left on disk loads on the next start.
        let again = Store::open(dir).unwrap();
        assert_eq!(names(&again), vec!["b"]);
        again.shutdown();
    }

    #[tokio::test]
    async fn open_survives_damaged_files_and_keeps_good_records() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        fs::create_dir_all(&dir).unwrap();
        let good = |name: &str, ts: i64, seq: i64| {
            serde_json::to_string(&log("s", name, ts, Some(seq))).unwrap()
        };
        let mut bytes = Vec::new();
        bytes.extend(good("first", 10, 1).as_bytes());
        bytes.extend(b"\n\n   \n");
        // A line with invalid UTF-8 in the middle of the file.
        bytes.extend(b"{\"kind\":\"log\",\"name\":\"\xff\xfe\"}\n");
        bytes.extend(good("second", 20, 2).as_bytes());
        bytes.push(b'\n');
        // A write cut off inside a multi-byte character, with no final newline.
        let cut = good("cut", 30, 3).replace("cut", "cu\u{e9}");
        bytes.extend(&cut.as_bytes()[..cut.find('\u{e9}').unwrap() + 1]);
        fs::write(dir.join("s.jsonl"), &bytes).unwrap();
        fs::write(dir.join("ignored.txt"), b"garbage").unwrap();
        // Same event in two files (e.g. left by an older version's retry): loaded once.
        fs::write(
            dir.join("other.jsonl"),
            format!("{}\n{}\n", good("first", 10, 1), good("third", 5, 1)),
        )
        .unwrap();

        let store = Store::open(dir.clone()).unwrap();
        // Sorted by time, ids assigned in order.
        assert_eq!(names(&store), vec!["third", "first", "second"]);
        assert_eq!(store.get(1).unwrap().name, "third");
        assert_eq!(store.get(3).unwrap().name, "second");

        // The next write ends the cut-off line first, so the new record is not glued onto it.
        store
            .add(vec![log("s", "fourth", 40, Some(4))])
            .await
            .unwrap();
        store.shutdown();
        let again = Store::open(dir).unwrap();
        assert_eq!(names(&again), vec!["third", "first", "second", "fourth"]);
        again.shutdown();
    }

    #[test]
    fn end_with_newline_repairs_only_when_needed() {
        let tmp = TempDir::new();
        let p = tmp.path().join("f");
        let open = |p: &Path| {
            OpenOptions::new()
                .read(true)
                .create(true)
                .append(true)
                .open(p)
                .unwrap()
        };
        end_with_newline(&mut open(&p)).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"");
        fs::write(&p, b"abc").unwrap();
        end_with_newline(&mut open(&p)).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"abc\n");
        end_with_newline(&mut open(&p)).unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"abc\n");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn batches_in_flight_together_reach_the_browser_in_the_order_they_were_stored() {
        let tmp = TempDir::new();
        let store = Store::open(tmp.path().join("events")).unwrap();
        let mut rx = store.tx.subscribe();
        let tasks: Vec<_> = (0..300)
            .map(|i| {
                let st = store.clone();
                tokio::spawn(async move { st.add(vec![log("s", "e", i, Some(i))]).await })
            })
            .collect();
        for t in tasks {
            t.await.unwrap().unwrap();
        }
        // What the browser gets, message by message, follows ingest_seq; so does the list in memory
        // (event ids), which a new page's snapshot is taken from.
        let mut sent = Vec::new();
        while let Ok(msg) = rx.try_recv() {
            let v: Value = serde_json::from_str(&msg).unwrap();
            for e in v["events"].as_array().unwrap() {
                sent.push(e["ingest_seq"].as_u64().unwrap());
            }
        }
        assert_eq!(sent.len(), 300);
        assert!(
            sent.windows(2).all(|w| w[0] < w[1]),
            "out of order: {sent:?}"
        );
        let evs = &store.events.read().unwrap().events;
        assert!(evs.windows(2).all(|w| w[0].ingest_seq < w[1].ingest_seq));
    }

    #[test]
    fn events_message_is_the_json_of_the_events() {
        let one = json!({"id": 1, "name": "a\"b", "attrs": {"k": [1, 2]}});
        let two = json!({"id": 2, "summary": null});
        let lite: Vec<Box<str>> = [&one, &two]
            .iter()
            .map(|v| v.to_string().into_boxed_str())
            .collect();
        for n in 0..=2 {
            let msg: Value = serde_json::from_str(&events_message("snapshot", &lite[..n])).unwrap();
            let want: Vec<&Value> = [&one, &two][..n].to_vec();
            assert_eq!(msg, json!({"type": "snapshot", "events": want}));
        }
    }

    #[test]
    fn par_map_keeps_the_order() {
        let none: Vec<u32> = vec![];
        assert!(par_map(&none, |x| x * 2).is_empty());
        assert_eq!(par_map(&[3], |x| x * 2), vec![6]);
        let many: Vec<u64> = (0..1001).collect();
        assert_eq!(
            par_map(&many, |x| x * x),
            many.iter().map(|x| x * x).collect::<Vec<_>>()
        );
    }

    fn snapshot_events(store: &Store) -> Vec<Value> {
        let snap: Value = serde_json::from_str(&store.snapshot_message()).unwrap();
        assert_eq!(snap["type"], "snapshot");
        snap["events"].as_array().unwrap().clone()
    }

    /// What the snapshot must hold: each event's light JSON, as made now.
    fn lite_of_all(store: &Store) -> Vec<Value> {
        store.with_events(|evs| evs.iter().map(|e| e.lite_json()).collect())
    }

    #[tokio::test]
    async fn snapshot_holds_each_events_light_json_after_load_and_adds() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        fs::create_dir_all(&dir).unwrap();
        // A terminal command: its targets are read with the rules when the store loads.
        let mut cmd = log("s1", "tool_decision", 10, Some(1));
        cmd.attrs.insert("tool_name".into(), json!("Bash"));
        cmd.attrs.insert(
            "tool_parameters".into(),
            json!({"full_command": "cat notes.txt"}).to_string().into(),
        );
        let long = log("s2", &"x".repeat(2000), 5, Some(1));
        let mut files: Vec<(String, String)> = vec![];
        for (sid, e) in [("s1", &cmd), ("s2", &long)] {
            files.push((sid.into(), serde_json::to_string(e).unwrap()));
        }
        // Enough files that they are read on several threads.
        for i in 0..40 {
            files.push((
                format!("f{i}"),
                serde_json::to_string(&log(&format!("f{i}"), "e", 20 + i, Some(1))).unwrap(),
            ));
        }
        for (sid, line) in &files {
            fs::write(dir.join(format!("{sid}.jsonl")), format!("{line}\n")).unwrap();
        }

        let store = Store::open(dir).unwrap();
        assert_eq!(store.len(), 42);
        let snap = snapshot_events(&store);
        assert_eq!(snap, lite_of_all(&store));
        assert_eq!(snap[0]["id"], 1);
        assert_eq!(snap[0]["truncated"], true);
        assert!(
            snap[1]["command_effects"].is_object(),
            "the command's targets are in the snapshot: {}",
            snap[1]
        );

        // A batch with a copy of an event already shown: the snapshot stays one entry per event.
        let mut rx = store.tx.subscribe();
        store
            .add(vec![
                log("s1", "tool_decision", 10, Some(1)),
                log("s3", "new", 99, Some(1)),
            ])
            .await
            .unwrap();
        let sent = events_in(&rx.try_recv().unwrap());
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["name"], "new");
        assert_eq!(sent[0]["id"], 43);
        let snap = snapshot_events(&store);
        assert_eq!(snap.len(), 43);
        assert_eq!(snap, lite_of_all(&store));
        assert_eq!(snap[42], sent[0]);
        store.shutdown();
    }

    #[tokio::test]
    async fn a_browser_connecting_does_not_make_any_events_json_again() {
        let tmp = TempDir::new();
        let store = Store::open(tmp.path().join("events")).unwrap();
        let batch = (0..50).map(|i| log("s", "e", i, Some(i))).collect();
        store.add(batch).await.unwrap();
        LITE_MADE.with(|n| n.set(0));
        for _ in 0..3 {
            assert_eq!(snapshot_events(&store).len(), 50);
        }
        assert_eq!(LITE_MADE.with(|n| n.get()), 0);
        store.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn shutdown_finishes_queued_writes_and_refuses_new_ones() {
        let tmp = TempDir::new();
        let dir = tmp.path().join("events");
        let store = Store::open(dir.clone()).unwrap();
        let mut tasks = Vec::new();
        for i in 0..200 {
            let st = store.clone();
            tasks.push(tokio::spawn(async move {
                st.add(vec![log("s", "e", i, Some(i))]).await.is_ok()
            }));
        }
        let st = store.clone();
        tokio::task::spawn_blocking(move || st.shutdown())
            .await
            .unwrap();
        let mut ok = 0;
        for t in tasks {
            ok += usize::from(t.await.unwrap());
        }
        // Every acknowledged batch is on disk; none is lost to the shutdown.
        assert_eq!(lines(&dir.join("s.jsonl")).len(), ok);
        assert_eq!(store.len(), ok);
        assert_eq!(
            store
                .add(vec![log("s", "late", 1, None)])
                .await
                .unwrap_err(),
            "shutting down"
        );
    }
}
