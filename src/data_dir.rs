//! Where the captured sessions are kept: a folder of their own in the user's home folder, which
//! installing another version leaves alone. Up to 0.1.0-alpha.9 they were in `data`, in the folder
//! the inspector was started from; `find_local` and `move_into` bring those over.
//!
//! The launchers and scripts/export-session.mjs name the same folder (`NAME`).

use crate::model::Event;
use crate::store::add_records;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};

/// The data folder's name, in the user's home folder.
pub const NAME: &str = ".coding-agent-inspector";
/// What a data folder holds. Bodies go first when it is moved: a move that was cut short then
/// leaves no moved session without its bodies.
const PARTS: [&str; 3] = ["raw-bodies", "proxy-bodies", "events"];
/// Files a file manager leaves in any folder it showed.
const LITTER: [&str; 3] = [".DS_Store", "Thumbs.db", "desktop.ini"];
/// How much of an `events` file is read to tell whether the inspector wrote it.
const PROBE_LINES: usize = 100;
const PROBE_BYTES: u64 = 16 << 20;

/// The data folder used when none is named.
pub fn default_dir() -> Result<PathBuf, String> {
    in_home(std::env::home_dir())
}

fn in_home(home: Option<PathBuf>) -> Result<PathBuf, String> {
    home.filter(|h| h.is_absolute())
        .map(|h| h.join(NAME))
        .ok_or_else(|| "cannot find your home folder: name a data folder with --data-dir".into())
}

/// A path as its system writes it: `canonicalize` gives `\\?\C:\…` on Windows, which few other
/// programs take.
pub fn shown(p: &Path) -> String {
    let s = p.display().to_string();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        Some(rest) => match rest.strip_prefix(r"UNC\") {
            Some(share) => format!(r"\\{share}"),
            None => s,
        },
        None => s,
    }
}

/// Where earlier versions may have left a data folder: in the folder the inspector is started
/// from, and next to the program, where a release was started from as documented.
pub fn local_places() -> Vec<PathBuf> {
    let program = std::env::current_exe().and_then(|p| p.canonicalize()).ok();
    [
        std::env::current_dir().ok(),
        program
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf),
    ]
    .into_iter()
    .flatten()
    .map(|d| d.join("data"))
    .collect()
}

#[derive(Debug, PartialEq)]
pub enum Local {
    /// A data folder of the inspector.
    Folder(PathBuf),
    /// A link to one: whoever made it chose where the sessions are.
    Link(PathBuf),
}

/// The inspector's data folders among `places`, each once, but for the one that holds `into`.
/// Other programs have a `data` folder too: only one that holds what the inspector writes counts.
pub fn find_local(places: &[PathBuf], into: &Path) -> Vec<Local> {
    let mut seen = Vec::new();
    let mut found = Vec::new();
    for place in places {
        let (Ok(meta), Ok(real)) = (fs::symlink_metadata(place), place.canonicalize()) else {
            continue;
        };
        if into.starts_with(&real) || seen.contains(&real) || !is_ours(&real) {
            continue;
        }
        found.push(if meta.is_symlink() {
            Local::Link(place.clone())
        } else {
            Local::Folder(real.clone())
        });
        seen.push(real);
    }
    found
}

fn is_ours(dir: &Path) -> bool {
    dir.join("raw-bodies").is_dir()
        || dir.join("proxy-bodies").is_dir()
        || fs::read_dir(dir.join("events")).is_ok_and(|entries| {
            entries
                .flatten()
                .any(|e| is_jsonl(&e.path()) && holds_events(&e.path()))
        })
}

fn is_jsonl(p: &Path) -> bool {
    p.extension().is_some_and(|x| x == "jsonl")
}

fn holds_events(file: &Path) -> bool {
    File::open(file).is_ok_and(|f| {
        BufReader::new(f.take(PROBE_BYTES))
            .split(b'\n')
            .take(PROBE_LINES)
            .map_while(Result::ok)
            .any(|line| serde_json::from_slice::<Event>(&line).is_ok())
    })
}

/// What moving a data folder did.
#[derive(Debug, Default)]
pub struct Moved {
    pub files: usize,
    /// What stayed behind and why, in words. Without any, the old folder is gone.
    pub problems: Vec<String>,
}

/// Moves what the inspector stored in `from` into `into`, then deletes `from`. A session both hold
/// gets the records of both. Whatever can't be moved, and any file that isn't the inspector's,
/// stays where it is. Doing it again finishes a move that was cut short.
pub fn move_into(from: &Path, into: &Path) -> Moved {
    let mut moved = Moved::default();
    let mut failed = 0;
    for part in PARTS {
        let files = match files_in(&from.join(part), part != "events") {
            Ok(files) => files,
            Err(e) => {
                moved
                    .problems
                    .push(format!("cannot read {}: {e}", shown(&from.join(part))));
                continue;
            }
        };
        for file in files {
            if part == "events" && !is_jsonl(&file) {
                continue;
            }
            let to = into.join(file.strip_prefix(from).expect("listed inside it"));
            match move_file(&file, &to) {
                Ok(()) => moved.files += 1,
                Err(e) => {
                    failed += 1;
                    // One cause, such as a full disk, can stop thousands of files.
                    if failed <= 3 {
                        moved
                            .problems
                            .push(format!("cannot move {}: {e}", shown(&file)));
                    }
                }
            }
        }
    }
    if failed > 3 {
        moved
            .problems
            .push(format!("{} more files could not be moved", failed - 3));
    }
    for part in PARTS {
        // What keeps a part from being deleted keeps the whole folder: it is told below.
        let _ = remove_if_empty(&from.join(part));
    }
    if let Err(e) = remove_if_empty(from) {
        moved
            .problems
            .push(format!("{} was not deleted: {e}", shown(from)));
    }
    moved
}

/// The files in `dir`, by name, and with `deep` those in its folders. No link is followed. None
/// when there is no such folder.
fn files_in(dir: &Path, deep: bool) -> io::Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    let mut dirs = vec![dir.to_path_buf()];
    while let Some(d) = dirs.pop() {
        if !fs::symlink_metadata(&d).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        for entry in fs::read_dir(&d)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() && deep {
                dirs.push(entry.path());
            } else if kind.is_file() && !is_litter(&entry.path()) {
                files.push(entry.path());
            }
        }
    }
    files.sort();
    Ok(files)
}

fn is_litter(p: &Path) -> bool {
    p.file_name()
        .is_some_and(|n| LITTER.iter().any(|l| n == *l))
}

fn move_file(from: &Path, to: &Path) -> io::Result<()> {
    if to.try_exists()? {
        if is_jsonl(from) {
            add_records(from, to)?;
        } else if fs::read(from)? != fs::read(to)? {
            return Err(io::Error::new(
                ErrorKind::AlreadyExists,
                format!("{} is another file", shown(to)),
            ));
        }
        return fs::remove_file(from);
    }
    if let Some(dir) = to.parent() {
        fs::create_dir_all(dir)?;
    }
    copied_if_needed(fs::rename(from, to), from, to)
}

/// A rename's outcome, with a copy in its place when the two folders are on different disks.
fn copied_if_needed(renamed: io::Result<()>, from: &Path, to: &Path) -> io::Result<()> {
    match renamed {
        Err(e) if e.kind() == ErrorKind::CrossesDevices => {
            copy_file(from, to)?;
            fs::remove_file(from)
        }
        done => done,
    }
}

/// A copy that is whole and on disk before it gets its name, so the original can be deleted.
fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    let partial = to.with_added_extension("partial");
    let mut source = File::open(from)?;
    let mut copy = File::create(&partial)?;
    // Before anything is in it: the original may be readable by its owner alone.
    fs::set_permissions(&partial, source.metadata()?.permissions())?;
    let copied = io::copy(&mut source, &mut copy).and_then(|_| copy.sync_all());
    drop(copy);
    copied
        .and_then(|()| fs::rename(&partial, to))
        .inspect_err(|_| {
            // The failure itself is what gets told.
            let _ = fs::remove_file(&partial);
        })
}

/// Deletes `dir` and the folders in it when they hold no files but a file manager's. Otherwise
/// nothing of `dir` itself is deleted, and the error names some of what it holds.
fn remove_if_empty(dir: &Path) -> io::Result<()> {
    if !fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) {
        return Ok(());
    }
    let mut litter = Vec::new();
    let mut held = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            if remove_if_empty(&entry.path()).is_err() {
                held.push(entry.file_name().to_string_lossy().into_owned());
            }
        } else if is_litter(&entry.path()) {
            litter.push(entry.path());
        } else {
            held.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    if !held.is_empty() {
        held.sort();
        let more = if held.len() > 5 { ", …" } else { "" };
        held.truncate(5);
        return Err(io::Error::new(
            ErrorKind::DirectoryNotEmpty,
            format!("it still holds {}{more}", held.join(", ")),
        ));
    }
    for file in litter {
        fs::remove_file(file)?;
    }
    fs::remove_dir(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;
    use serde_json::json;

    fn record(session: &str, n: i64) -> String {
        json!({"kind": "log", "name": "x", "ts_ms": n, "received_ms": n, "session_id": session})
            .to_string()
    }

    fn put(file: PathBuf, text: &str) {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn text(file: PathBuf) -> String {
        fs::read_to_string(file).unwrap()
    }

    #[test]
    fn the_default_folder_is_in_the_home_folder() {
        let home = std::env::temp_dir();
        assert_eq!(in_home(Some(home.clone())), Ok(home.join(NAME)));
        for none in [None, Some(PathBuf::new()), Some("relative".into())] {
            assert!(in_home(none).unwrap_err().contains("--data-dir"));
        }
    }

    #[test]
    fn a_path_is_shown_as_its_system_writes_it() {
        for (p, s) in [
            (r"\\?\C:\Users\you\x", r"C:\Users\you\x"),
            (r"\\?\UNC\server\share", r"\\server\share"),
            (r"\\?\Volume{1}\x", r"\\?\Volume{1}\x"),
            ("/home/you/x", "/home/you/x"),
        ] {
            assert_eq!(shown(Path::new(p)), s);
        }
    }

    #[test]
    fn only_the_inspectors_own_data_folders_are_found() {
        let t = TempDir::new();
        let at = |n: &str| t.path().join(n);
        put(
            at("a/events/s.jsonl"),
            &format!("cut off\n{}\n", record("s", 1)),
        );
        fs::create_dir_all(at("b/raw-bodies")).unwrap();
        fs::create_dir_all(at("c/proxy-bodies")).unwrap();
        // Another program's: no folders of ours, or events that are not.
        put(at("d/train.csv"), "1,2");
        put(at("e/events/clicks.jsonl"), "{\"kind\":\"click\"}\n");
        put(at("e/events/notes.txt"), &record("s", 1));
        let places = ["a", "b", "a", "c", "d", "e", "missing"].map(at);
        let folders =
            |names: &[&str]| -> Vec<Local> { names.iter().map(|n| Local::Folder(at(n))).collect() };
        assert_eq!(find_local(&places, &at("home")), folders(&["a", "b", "c"]));
        // Never the folder the sessions would go to, nor one it is in.
        assert_eq!(find_local(&places, &at("a")), folders(&["b", "c"]));
        assert_eq!(find_local(&places, &at("b/x")), folders(&["a", "c"]));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_told_apart_and_links_inside_are_not_followed() {
        use std::os::unix::fs::symlink;
        let t = TempDir::new();
        let at = |n: &str| t.path().join(n);
        put(at("disk/raw-bodies/a.json"), "1");
        symlink(at("disk"), at("data")).unwrap();
        assert_eq!(
            find_local(&[at("data")], &at("home")),
            [Local::Link(at("data"))]
        );
        // A part that is a link stays, with what it leads to.
        put(at("old/events/s.jsonl"), &record("s", 1));
        symlink(at("disk/raw-bodies"), at("old/raw-bodies")).unwrap();
        let m = move_into(&at("old"), &at("home"));
        assert_eq!(m.files, 1);
        assert!(m.problems[0].contains("still holds raw-bodies"), "{m:?}");
        assert!(at("disk/raw-bodies/a.json").exists());
        assert!(at("old/raw-bodies").is_symlink());
    }

    #[test]
    fn everything_stored_is_moved_and_the_folder_deleted() {
        let t = TempDir::new();
        let (old, new) = (t.path().join("data"), t.path().join("home/x"));
        put(old.join("events/s.jsonl"), "one\n");
        put(old.join("raw-bodies/a.request.json"), "{}");
        put(old.join("raw-bodies/sub/b.json"), "2");
        put(old.join("proxy-bodies/c.json"), "3");
        put(old.join("events/.DS_Store"), "x");
        put(old.join("Thumbs.db"), "x");
        let m = move_into(&old, &new);
        assert_eq!((m.files, m.problems), (4, vec![]));
        assert_eq!(text(new.join("events/s.jsonl")), "one\n");
        assert_eq!(text(new.join("raw-bodies/a.request.json")), "{}");
        assert_eq!(text(new.join("raw-bodies/sub/b.json")), "2");
        assert_eq!(text(new.join("proxy-bodies/c.json")), "3");
        assert!(!new.join("events/.DS_Store").exists());
        assert!(!old.exists());
    }

    #[test]
    fn a_session_both_folders_hold_gets_the_records_of_both_once() {
        let t = TempDir::new();
        let (old, new) = (t.path().join("data"), t.path().join("home"));
        let [a, b, c] = [1, 2, 3].map(|n| record("s", n));
        // The last line of each was cut off, by a crash say.
        put(new.join("events/s.jsonl"), &format!("{a}\n{b}\n{{\"ki"));
        put(old.join("events/s.jsonl"), &format!("{b}\n{c}"));
        let m = move_into(&old, &new);
        assert_eq!((m.files, m.problems), (1, vec![]));
        assert_eq!(
            text(new.join("events/s.jsonl")),
            format!("{a}\n{b}\n{{\"ki\n{c}\n")
        );
        assert!(!old.exists());
    }

    #[test]
    fn a_session_that_cannot_be_merged_stays() {
        let t = TempDir::new();
        let (old, new) = (t.path().join("data"), t.path().join("home"));
        put(old.join("events/s.jsonl"), "one\n");
        fs::create_dir_all(new.join("events/s.jsonl")).unwrap();
        let m = move_into(&old, &new);
        assert_eq!(m.files, 0);
        assert!(m.problems[0].contains("cannot move"), "{m:?}");
        assert_eq!(text(old.join("events/s.jsonl")), "one\n");
    }

    #[test]
    fn what_is_not_the_inspectors_or_cannot_be_moved_stays() {
        let t = TempDir::new();
        let (old, new) = (t.path().join("data"), t.path().join("home"));
        for (name, theirs) in [
            ("same", "1"),
            ("a", "2"),
            ("b", "2"),
            ("c", "2"),
            ("d", "2"),
        ] {
            put(old.join(format!("raw-bodies/{name}.json")), "1");
            put(new.join(format!("raw-bodies/{name}.json")), theirs);
        }
        put(old.join("events/s.jsonl"), "one\n");
        put(old.join("events/readme.txt"), "mine");
        for n in 0..5 {
            put(old.join(format!("mine-{n}.csv")), "1,2");
        }
        let m = move_into(&old, &new);
        assert_eq!(m.files, 2, "the session, and the body that was the same");
        assert_eq!(m.problems.len(), 5, "{m:?}");
        assert!(m.problems[0].contains("a.json is another file"), "{m:?}");
        assert_eq!(m.problems[3], "1 more files could not be moved");
        assert!(
            m.problems[4].ends_with(
                "was not deleted: it still holds events, mine-0.csv, mine-1.csv, mine-2.csv, mine-3.csv, …"
            ),
            "{m:?}"
        );
        assert_eq!(text(old.join("raw-bodies/a.json")), "1");
        assert_eq!(text(new.join("raw-bodies/a.json")), "2");
        assert_eq!(text(old.join("events/readme.txt")), "mine");
        assert_eq!(text(old.join("mine-0.csv")), "1,2");
        assert!(!old.join("raw-bodies/same.json").exists());
        assert_eq!(text(new.join("events/s.jsonl")), "one\n");
    }

    #[test]
    fn a_file_is_copied_to_another_disk_and_then_deleted() {
        let t = TempDir::new();
        let at = |n: &str| t.path().join(n);
        put(at("a.json"), "body");
        let failed = |kind: ErrorKind| Err(io::Error::from(kind));
        // Any other failure is no reason to copy.
        let e = copied_if_needed(
            failed(ErrorKind::PermissionDenied),
            &at("a.json"),
            &at("b.json"),
        );
        assert_eq!(e.unwrap_err().kind(), ErrorKind::PermissionDenied);
        assert!(at("a.json").exists() && !at("b.json").exists());
        copied_if_needed(
            failed(ErrorKind::CrossesDevices),
            &at("a.json"),
            &at("b.json"),
        )
        .unwrap();
        assert_eq!(text(at("b.json")), "body");
        assert!(!at("a.json").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_read_is_told_and_the_rest_moves() {
        use std::os::unix::fs::PermissionsExt;
        let t = TempDir::new();
        let (old, new) = (t.path().join("data"), t.path().join("home"));
        put(old.join("raw-bodies/a.json"), "1");
        put(old.join("events/s.jsonl"), "one\n");
        let mode = |m| fs::set_permissions(old.join("raw-bodies"), fs::Permissions::from_mode(m));
        mode(0o000).unwrap();
        let m = move_into(&old, &new);
        mode(0o700).unwrap();
        assert_eq!(m.files, 1);
        assert!(m.problems[0].contains("cannot read"), "{m:?}");
        assert!(old.join("raw-bodies/a.json").exists());
        // The next start finishes it.
        let m = move_into(&old, &new);
        assert_eq!((m.files, m.problems), (1, vec![]));
        assert!(!old.exists());
    }

    #[test]
    fn a_copy_to_another_disk_is_whole_or_not_there() {
        let t = TempDir::new();
        let at = |n: &str| t.path().join(n);
        put(at("a.json"), "body");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(at("a.json"), fs::Permissions::from_mode(0o600)).unwrap();
        }
        // What an earlier, cut-off copy left is written over.
        put(at("b.json.partial"), "a longer text than the body");
        copy_file(&at("a.json"), &at("b.json")).unwrap();
        assert_eq!(text(at("b.json")), "body");
        assert!(!at("b.json.partial").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(at("b.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // It can't take the place of a folder: the original stays, and nothing half done.
        put(at("dir/x"), "x");
        assert!(copy_file(&at("a.json"), &at("dir")).is_err());
        assert!(at("a.json").exists() && !at("dir.partial").exists());
    }
}
