//! Raw API body files: where a stored or incoming reference may lead, and how one is read. Both
//! servers (the inspector and session-compare) read them only from inside the raw-bodies folder.

use crate::model::Event;
use crate::{provenance, proxy};
use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The folders bodies are read from.
#[derive(Clone, Debug)]
pub struct Dirs {
    /// Claude Code's raw API bodies.
    pub raw: PathBuf,
    /// The bodies the proxy recorded.
    pub proxy: PathBuf,
}

impl Dirs {
    /// `data_dir` must be canonical, as containment checks compare real paths.
    pub fn new(raw: PathBuf, data_dir: &Path) -> Dirs {
        let proxy = data_dir.join("proxy-bodies");
        Dirs {
            raw,
            proxy: proxy.canonicalize().unwrap_or(proxy),
        }
    }
    /// The folder an event's body is in.
    pub fn of(&self, e: &Event) -> &Path {
        if proxy::is_proxy(e) {
            &self.proxy
        } else {
            &self.raw
        }
    }
}

/// A stored body event's body for provenance, when it is no larger than `max` bytes: inline, or
/// read from its file inside the raw-bodies folder (symlinks resolved).
pub fn load_body(e: &Event, raw_dir: &Path, max: u64) -> Result<Value, provenance::Reason> {
    load_sent(e, raw_dir, max).map(|v| proxy::canonical(e, v))
}

/// The same body as it was sent, in its own API's format.
pub fn load_sent(e: &Event, raw_dir: &Path, max: u64) -> Result<Value, provenance::Reason> {
    use provenance::Reason;
    if let Some(b) = provenance::inline_sent(e, max) {
        return b;
    }
    let r = e.payload_ref.as_deref().ok_or(Reason::BodyMissing)?;
    let candidate = stored_candidate(r, raw_dir).map_err(|_| Reason::BodyMissing)?;
    let real = confine(raw_dir, &candidate).map_err(|_| Reason::BodyMissing)?;
    // A file gone since it was found fails to be read just below.
    let len = std::fs::metadata(&real).map_or(0, |m| m.len());
    if len > max {
        return Err(Reason::TooLarge);
    }
    let text = std::fs::read_to_string(&real).map_err(|_| Reason::BodyMissing)?;
    Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

/// The raw API body of an event: inline, or read from its file in the raw-bodies folder.
pub async fn full_payload(ev: Arc<Event>, raw_dir: PathBuf) -> Option<Value> {
    if let Some(p) = &ev.payload {
        return Some(p.clone());
    }
    let candidate = stored_candidate(ev.payload_ref.as_deref()?, &raw_dir).ok()?;
    read_body_file(&candidate, &raw_dir, 1)
        .await
        .ok()
        .map(|(_, v)| proxy::canonical(&ev, v))
}

pub enum BodyErr {
    /// The file does not exist (yet); worth retrying.
    NotYet(String),
    /// Not allowed or not readable; never retried.
    Refused(String),
}

impl BodyErr {
    pub fn message(self) -> String {
        match self {
            BodyErr::NotYet(m) | BodyErr::Refused(m) => m,
        }
    }
}

pub fn only_normal_components(p: &Path) -> bool {
    p.components().all(|c| matches!(c, Component::Normal(_)))
}

/// A `body_ref` from an incoming (untrusted) event: an absolute path, or a path relative to the
/// raw-bodies folder that cannot climb out of it. `confine` still checks where it really leads.
pub fn incoming_candidate(r: &str, raw_dir: &Path) -> Result<PathBuf, String> {
    let r = r.strip_prefix("file://").unwrap_or(r);
    let p = Path::new(r);
    if p.is_absolute() {
        Ok(p.to_path_buf())
    } else if only_normal_components(p) {
        Ok(raw_dir.join(p))
    } else {
        Err(format!("invalid body_ref {r:?}"))
    }
}

/// A reference stored in our own event files. Relative ones are resolved in the raw-bodies
/// folder. Absolute ones (written by older versions) keep only their file name, so they cannot
/// point elsewhere and still resolve after the data folder is moved.
pub fn stored_candidate(r: &str, raw_dir: &Path) -> Result<PathBuf, String> {
    let p = Path::new(r);
    if p.is_absolute() {
        p.file_name()
            .map(|n| raw_dir.join(n))
            .ok_or_else(|| format!("invalid body reference {r:?}"))
    } else if only_normal_components(p) {
        Ok(raw_dir.join(p))
    } else {
        Err(format!("invalid body reference {r:?}"))
    }
}

/// Returns the real path of `candidate` if it is a `.json` file inside `raw_dir` (which must be
/// canonical). Symlinks and `..` are resolved before the check, so neither can escape the folder.
pub fn confine(raw_dir: &Path, candidate: &Path) -> Result<PathBuf, BodyErr> {
    if candidate.extension().and_then(|e| e.to_str()) != Some("json") {
        return Err(BodyErr::Refused(format!(
            "not a .json file: {}",
            candidate.display()
        )));
    }
    let outside = || {
        BodyErr::Refused(format!(
            "outside the raw-bodies folder {}: {}",
            raw_dir.display(),
            candidate.display()
        ))
    };
    match candidate.canonicalize() {
        Ok(real) if real.starts_with(raw_dir) && real.is_file() => Ok(real),
        Ok(_) => Err(outside()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Not written yet. If its folder already lies outside raw_dir, refuse right away.
            match candidate.parent().map(Path::canonicalize) {
                Some(Ok(parent)) if !parent.starts_with(raw_dir) => Err(outside()),
                _ => Err(BodyErr::NotYet(format!(
                    "{}: not found",
                    candidate.display()
                ))),
            }
        }
        Err(e) => Err(BodyErr::Refused(format!("{}: {e}", candidate.display()))),
    }
}

/// Read a raw API body file, confined to `raw_dir`. Returns its real path and content.
pub async fn read_body_file(
    candidate: &Path,
    raw_dir: &Path,
    attempts: u32,
) -> Result<(PathBuf, Value), BodyErr> {
    let mut last_err = BodyErr::NotYet(format!("{}: not found", candidate.display()));
    let mut last_text = None;
    for i in 0..attempts.max(1) {
        if i > 0 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let real = match confine(raw_dir, candidate) {
            Ok(real) => real,
            Err(BodyErr::Refused(m)) => return Err(BodyErr::Refused(m)),
            Err(not_yet) => {
                last_err = not_yet;
                continue;
            }
        };
        match tokio::fs::read_to_string(&real).await {
            Ok(s) => match serde_json::from_str::<Value>(&s) {
                Ok(v) => return Ok((real, v)),
                // Possibly still being written, or not JSON (e.g. a raw SSE stream).
                Err(_) => last_text = Some((real, s)),
            },
            Err(err) => last_err = BodyErr::Refused(format!("{}: {err}", real.display())),
        }
    }
    match last_text {
        Some((real, s)) => Ok((real, Value::String(s))),
        None => Err(last_err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;

    #[tokio::test]
    async fn a_body_that_cannot_be_read_says_which_file_and_why() {
        let t = TempDir::new();
        let read = async |p: &Path| read_body_file(p, t.path(), 1).await.unwrap_err().message();
        assert!(
            read(&t.path().join("gone.json"))
                .await
                .ends_with("gone.json: not found")
        );
        assert!(
            read(&t.path().join("a.txt"))
                .await
                .starts_with("not a .json file")
        );
        // A name no system can open, a file where a folder should be (which Windows reports as a
        // path that does not exist), and a file that is no text.
        let m = read(&t.path().join("a\0b.json")).await;
        assert!(m.contains("b.json: ") && !m.ends_with("not found"), "{m}");
        std::fs::write(t.path().join("file"), "x").unwrap();
        let m = read(&t.path().join("file/b.json")).await;
        assert!(m.contains("b.json: "), "{m}");
        assert_eq!(m.ends_with("not found"), cfg!(windows), "{m}");
        std::fs::write(t.path().join("bin.json"), b"\xff\xfe").unwrap();
        assert!(
            read(&t.path().join("bin.json"))
                .await
                .contains("bin.json: ")
        );
    }
}
