use super::Thread;
use serde::Deserialize;
#[cfg(unix)]
use std::{fs::OpenOptions, os::unix::fs::OpenOptionsExt};
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::Path,
    time::SystemTime,
};

const MAX_HEADER: u64 = 4 * 1024 * 1024;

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

impl Place {
    pub fn from_subagent(&self) -> bool {
        self.source.get("subagent").is_some()
    }
}

#[cfg(unix)]
pub(crate) fn open_rollout(record: &Path) -> Option<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(record)
        .ok()
}

#[cfg(windows)]
pub(crate) fn open_rollout(record: &Path) -> Option<File> {
    use crate::held_folder;

    let parent = record.parent()?;
    let dir = held_folder::open(if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    })
    .ok()?;
    held_folder::open_file(&dir, record.file_name()?).ok()
}

/// Codex puts the session metadata on the first line. No conversation items are parsed.
pub(crate) fn beginning(record: &Path) -> Option<Place> {
    let file = open_rollout(record)?;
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
    pub(super) fn can_offer(self, saved: Thread, cutoff: SystemTime) -> bool {
        cutoff <= SystemTime::now() && self.inspect(saved, cutoff)
    }

    fn inspect(self, saved: Thread, cutoff: SystemTime) -> bool {
        let mut dirs = vec![
            (self.home.join("archived_sessions"), 0),
            (self.home.join("sessions"), 3),
        ];
        let mut found = false;
        while let Some((dir, depth)) = dirs.pop() {
            if !fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir()) {
                continue;
            }
            let Ok(entries) = fs::read_dir(dir) else {
                continue;
            };
            for entry in entries {
                let Ok(entry) = entry else { continue };
                let name = entry.file_name();
                let (Some(name), Ok(kind)) = (name.to_str(), entry.file_type()) else {
                    continue;
                };
                if depth > 0
                    && kind.is_dir()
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
                    continue;
                }
                if compressed {
                    // A compressed filename can establish that the saved record exists.
                    found |= id == saved;
                    continue;
                }
                if id != saved
                    && !entry
                        .metadata()
                        .and_then(|meta| meta.modified())
                        .is_ok_and(|modified| modified >= cutoff)
                {
                    continue;
                }
                let Some(header) =
                    beginning(&entry.path()).filter(|header| Thread::parse(&header.id) == Some(id))
                else {
                    continue;
                };
                if id == saved {
                    found = true;
                } else if (Path::new(&header.cwd).starts_with(self.folder)
                    || header.forked_from_id.as_deref().and_then(Thread::parse) == Some(saved))
                    && header.thread_source.as_deref() != Some("tui_side_chat")
                    && !header.from_subagent()
                {
                    return false;
                }
            }
        }
        found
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
