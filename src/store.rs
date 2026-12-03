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
//!   skips events already shown. Events without an identity (see `dedupe_key`) are never skipped.
//!   `open` also drops duplicates, for files written by older versions.
//! - `shutdown` stops accepting batches, finishes every queued write and joins the writer thread.

use crate::model::Event;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock, mpsc};
use std::thread::JoinHandle;
use tokio::sync::{broadcast, oneshot};

struct WriteJob {
    /// (session id, dedupe key, serialized event) in arrival order.
    lines: Vec<(String, Option<String>, String)>,
    done: oneshot::Sender<Result<(), String>>,
}

pub struct Store {
    events: RwLock<Vec<Arc<Event>>>,
    /// Dedupe keys of the events in `events`. Locked only while `events` is write-locked.
    shown: Mutex<HashSet<String>>,
    writer: Mutex<Option<mpsc::Sender<WriteJob>>>,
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
fn dedupe_key(e: &Event) -> Option<String> {
    if e.kind == "span" {
        let span = e.span.as_ref()?;
        let sid = span.get("span_id")?.as_str().filter(|s| !s.is_empty())?;
        let tid = span.get("trace_id").and_then(|t| t.as_str()).unwrap_or("");
        return Some(format!("s|{tid}|{sid}"));
    }
    let seq = e.seq?;
    Some(format!("l|{}|{}|{}|{seq}", e.session_id, e.name, e.ts_ms))
}

impl Store {
    /// Load all events from `events_dir` and start the background writer.
    pub fn open(events_dir: PathBuf) -> std::io::Result<Arc<Store>> {
        fs::create_dir_all(&events_dir)?;
        let mut events = Vec::new();
        let mut bad = 0usize;
        let mut dupes = 0usize;
        let mut seen = HashSet::new();
        for entry in fs::read_dir(&events_dir)? {
            let path = entry?.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            // Split on raw bytes, not `lines()`: a write cut off inside a multi-byte character
            // leaves invalid UTF-8, which `lines()` reports as an I/O error that would stop the
            // whole load. Here it is just one more record that fails to parse.
            for line in BufReader::new(File::open(&path)?).split(b'\n') {
                let line = line?;
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                match serde_json::from_slice::<Event>(&line) {
                    Ok(e) => {
                        if let Some(k) = dedupe_key(&e)
                            && !seen.insert(k)
                        {
                            dupes += 1;
                            continue;
                        }
                        events.push(e)
                    }
                    // e.g. a line cut short by a failed write
                    Err(_) => bad += 1,
                }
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

        let (wtx, wrx) = mpsc::channel::<WriteJob>();
        let handle = std::thread::Builder::new()
            .name("event-writer".into())
            .spawn({
                let on_disk = seen.clone();
                move || writer_loop(events_dir, on_disk, wrx)
            })?;
        let (tx, _) = broadcast::channel(4096);
        Ok(Arc::new(Store {
            events: RwLock::new(events),
            shown: Mutex::new(seen),
            writer: Mutex::new(Some(wtx)),
            writer_thread: Mutex::new(Some(handle)),
            tx,
        }))
    }

    pub fn len(&self) -> usize {
        self.events.read().unwrap().len()
    }

    pub fn session_count(&self) -> usize {
        let evs = self.events.read().unwrap();
        evs.iter()
            .map(|e| e.session_id.as_str())
            .collect::<HashSet<_>>()
            .len()
    }

    /// Persist a batch, then make it visible. Returns an error if any part of the batch could
    /// not be written; in that case nothing from the batch is shown. Events already received
    /// are skipped (see the module docs).
    pub async fn add(&self, new: Vec<Event>) -> Result<(), String> {
        if new.is_empty() {
            return Ok(());
        }
        let mut lines = Vec::with_capacity(new.len());
        for e in &new {
            let line = serde_json::to_string(e).map_err(|err| format!("serialize event: {err}"))?;
            lines.push((e.session_id.clone(), dedupe_key(e), line));
        }
        let (done_tx, done_rx) = oneshot::channel();
        {
            let writer = self.writer.lock().unwrap();
            let w = writer.as_ref().ok_or("shutting down")?;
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
        let added: Vec<Arc<Event>> = {
            let mut evs = self.events.write().unwrap();
            let mut shown = self.shown.lock().unwrap();
            let mut next = evs.last().map(|e| e.id).unwrap_or(0) + 1;
            let mut added = Vec::with_capacity(total);
            for mut e in new {
                if let Some(k) = dedupe_key(&e)
                    && !shown.insert(k)
                {
                    continue;
                }
                e.id = next;
                next += 1;
                let e = Arc::new(e);
                evs.push(e.clone());
                added.push(e);
            }
            added
        };
        if added.len() < total {
            eprintln!(
                "note: ignored {} event(s) received before (exporter retry)",
                total - added.len()
            );
        }
        if added.is_empty() {
            return Ok(());
        }
        let lite: Vec<_> = added.iter().map(|e| e.lite_json()).collect();
        let msg = json!({"type": "events", "events": lite}).to_string();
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

    pub fn get(&self, id: u64) -> Option<Arc<Event>> {
        let evs = self.events.read().unwrap();
        // ids are assigned in increasing order, so binary search works.
        evs.binary_search_by_key(&id, |e| e.id)
            .ok()
            .map(|i| evs[i].clone())
    }

    pub fn snapshot_message(&self) -> String {
        let evs = self.events.read().unwrap();
        let lite: Vec<_> = evs.iter().map(|e| e.lite_json()).collect();
        json!({"type": "snapshot", "events": lite}).to_string()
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
    use serde_json::{Map, Value};

    fn log(session: &str, name: &str, ts: i64, seq: Option<i64>) -> Event {
        Event {
            id: 0,
            kind: "log".into(),
            name: name.into(),
            ts_ms: ts,
            end_ts_ms: None,
            seq,
            session_id: session.into(),
            received_ms: ts,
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
