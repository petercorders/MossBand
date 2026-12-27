use super::Thread;
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    time::SystemTime,
};

const MAX_HEADER: u64 = 4 * 1024 * 1024;
const MAX_ENTRIES: usize = 20_000;

#[derive(Deserialize)]
struct Beginning {
    r#type: String,
    payload: Place,
}

#[derive(Deserialize)]
pub(crate) struct Place {
    pub id: String,
    pub cwd: String,
    pub forked_from_id: Option<String>,
    pub thread_source: Option<String>,
    #[serde(default)]
    source: serde_json::Value,
}

/// Codex puts the session metadata on the first line. No conversation items are parsed.
pub(crate) fn beginning(record: &Path) -> Option<Place> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(record)
        .ok()?;
    let mut line = Vec::new();
    BufReader::new(file.take(MAX_HEADER))
        .read_until(b'\n', &mut line)
        .ok()?;
    let first: Beginning = serde_json::from_slice(&line).ok()?;
    (first.r#type == "session_meta").then_some(first.payload)
}

#[derive(Clone, Copy)]
pub(crate) struct Recovery<'a> {
    pub home: &'a Path,
    pub folder: &'a Path,
}

impl Recovery<'_> {
    /// A matching marker and list can both predate a failed write. Look for evidence in
    /// Codex's independent records, including an older conversation that was opened again.
    pub(super) fn can_offer(
        self,
        saved: Thread,
        cutoff: SystemTime,
        other_threads: &HashSet<Thread>,
    ) -> bool {
        if cutoff > SystemTime::now() {
            return false;
        }
        self.inspect(saved, cutoff, other_threads).unwrap_or(false)
    }

    fn inspect(
        self,
        saved: Thread,
        cutoff: SystemTime,
        other_threads: &HashSet<Thread>,
    ) -> Option<bool> {
        let mut dirs = vec![
            (self.home.join("archived_sessions"), 0),
            (self.home.join("sessions"), 3),
        ];
        let mut found = false;
        let mut visited = 0;
        while let Some((dir, depth)) = dirs.pop() {
            match fs::symlink_metadata(&dir) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Ok(meta) if meta.is_dir() => {}
                _ => return None,
            }
            for entry in fs::read_dir(dir).ok()? {
                visited += 1;
                if visited > MAX_ENTRIES {
                    return None;
                }
                let entry = entry.ok()?;
                let name = entry.file_name();
                let name = name.to_str()?;
                let kind = entry.file_type().ok()?;
                if depth > 0
                    && matches!(name.len(), 2 | 4)
                    && name.bytes().all(|b| b.is_ascii_digit())
                {
                    dirs.push((entry.path(), depth - 1));
                    continue;
                }
                let Some((id, compressed)) = rollout_thread(name) else {
                    continue;
                };
                if !kind.is_file() {
                    return None;
                }
                if id != saved && entry.metadata().ok()?.modified().ok()? < cutoff {
                    continue;
                }
                if compressed {
                    // The filename can establish that the saved record exists. For a different
                    // recent record the metadata needed to rule it out cannot be read here.
                    if id == saved {
                        found = true;
                        continue;
                    }
                    return None;
                }
                let header = beginning(&entry.path())?;
                if Thread::parse(&header.id) != Some(id) {
                    return None;
                }
                if id == saved {
                    found = true;
                } else if (Path::new(&header.cwd) == self.folder || !other_threads.contains(&id))
                    && header.thread_source.as_deref() != Some("tui_side_chat")
                    && header.source.get("subagent").is_none()
                {
                    return Some(false);
                }
            }
        }
        Some(found)
    }
}

/// Codex can give a resumed conversation a separate rollout id after an underscore.
fn rollout_thread(name: &str) -> Option<(Thread, bool)> {
    let plain = name.strip_suffix(".zst").unwrap_or(name);
    let core = plain.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    if core.get(19..20)? != "-" {
        return None;
    }
    let ids = core.get(20..)?;
    let thread = ids.split_once('_').map_or(ids, |(thread, _)| thread);
    Some((Thread::parse(thread)?, plain != name))
}
