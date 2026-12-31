//! Search the verified checkout on disk. Git supplies names and ignore rules.
//! The editor's descriptor-relative checks decide which files can be read.
mod inventory;

use super::{
    allows_path, content_version, descend, directory, entry_matches, preview_entry, snapshot_text,
    version, Root, MAX_BYTES,
};
use crate::{
    fault::{Code, Fault},
    held_folder,
    workspace::Worktree,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs::File,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

const SEARCH_TIME: Duration = Duration::from_secs(2);
const INVENTORY_TIME: Duration = Duration::from_millis(750);
const MAX_RESULTS: usize = 200;
const SCAN_BYTES: usize = 48 * 1024 * 1024;
const INVENTORY_BYTES: usize = 4 * 1024 * 1024;
const MAX_QUERY: usize = 1024;

#[derive(Default)]
pub struct Searches {
    ticket: AtomicU64,
    running: Mutex<()>,
    checkouts: Mutex<VecDeque<Worktree>>,
}

impl Searches {
    // Reuse the checkout already resolved for the editor's folder listing.
    // Searching must not wait for Git worktree discovery or the project's listing lock.
    pub fn remember(&self, root: Root<'_>) {
        if let (Some(tree), Ok(mut checkouts)) = (root.worktree, self.checkouts.lock()) {
            checkouts.retain(|known| known.id != tree.id);
            checkouts.push_front(tree.clone());
            checkouts.truncate(4);
        }
    }

    pub fn refresh(&self, tree: &Worktree) {
        if let Ok(mut checkouts) = self.checkouts.lock() {
            if let Some(known) = checkouts.iter_mut().find(|known| known.id == tree.id) {
                *known = tree.clone();
            }
        }
    }

    pub fn checkout(&self, id: &str) -> Result<Worktree, Fault> {
        self.checkouts
            .lock()
            .map_err(|_| Code::NoAnswer)?
            .iter()
            .find(|tree| tree.id == id)
            .cloned()
            .ok_or_else(|| Code::WorktreeChanged.into())
    }

    pub fn stop(&self) -> u64 {
        self.ticket.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn run(
        &self,
        ticket: u64,
        search: impl FnOnce(&dyn Fn() -> bool) -> Result<Results, Fault>,
    ) -> Result<Option<Results>, Fault> {
        let current = || self.ticket.load(Ordering::SeqCst) == ticket;
        if !current() {
            return Ok(None);
        }
        // A cancellation can arrive while Git or a file read is finishing.
        let _running = self.running.lock().map_err(|_| Code::NoAnswer)?;
        if !current() {
            return Ok(None);
        }
        let result = search(&current);
        if current() {
            result.map(Some)
        } else {
            Ok(None)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Query {
    Files {
        text: String,
    },
    Contents {
        text: String,
        #[serde(rename = "matchCase")]
        match_case: bool,
    },
}

#[derive(Default, Serialize)]
pub struct Results {
    files: Vec<FoundFile>,
    limited: bool,
    unreadable: bool,
}

#[derive(Serialize)]
struct FoundFile {
    path: String,
    version: String,
    lines: Vec<FoundLine>,
}

#[derive(Serialize)]
struct FoundLine {
    number: usize,
    // Editor offsets count UTF-16 code units within the line.
    start: usize,
    end: usize,
    before: String,
    matched: String,
    after: String,
}

struct Limits {
    deadline: Instant,
    inventory_time: Duration,
    inventory_bytes: usize,
    results: usize,
    read_bytes: usize,
}

pub fn scan(
    root: Root<'_>,
    query: Query,
    started: Instant,
    current: &dyn Fn() -> bool,
) -> Result<Results, Fault> {
    search(
        root,
        query,
        Limits {
            deadline: started + SEARCH_TIME,
            inventory_time: INVENTORY_TIME,
            inventory_bytes: INVENTORY_BYTES,
            results: MAX_RESULTS,
            read_bytes: SCAN_BYTES,
        },
        current,
    )
}

fn search(
    root: Root<'_>,
    query: Query,
    limits: Limits,
    current: &dyn Fn() -> bool,
) -> Result<Results, Fault> {
    let (text, by_name, match_case) = match &query {
        Query::Files { text } => (text.trim(), true, false),
        Query::Contents { text, match_case } => (text.as_str(), false, *match_case),
    };
    if text.is_empty() {
        return Ok(Results::default());
    }
    if text.len() > MAX_QUERY {
        return Err(Code::InputTooLarge.into());
    }
    let within_time = || current() && Instant::now() < limits.deadline;
    if !within_time() {
        return Ok(Results {
            limited: true,
            ..Results::default()
        });
    }
    let base = directory(root, "")?;
    let before = held_folder::identity(&base)?;
    let git_deadline = (Instant::now() + limits.inventory_time).min(limits.deadline);
    let (names, limited) = if root.worktree.is_some_and(|tree| tree.verify_git().is_err())
        || (root.worktree.is_none() && !root.path.join(".git").exists())
    {
        inventory::folder_paths(&base, limits.inventory_bytes, git_deadline, current)?
    } else {
        inventory::paths(root.path, limits.inventory_bytes, git_deadline, current)?
    };
    let mut results = Results {
        limited,
        ..Results::default()
    };
    let needle = if by_name {
        name_key(text)
    } else if match_case {
        text.to_owned()
    } else {
        fold(text)
    };
    let mut candidates = Vec::new();
    for path in names
        .split(|byte| *byte == 0)
        .filter_map(|bytes| std::str::from_utf8(bytes).ok())
    {
        if !within_time() {
            results.limited = true;
            break;
        }
        if allows_path(path) {
            if by_name {
                if let Some(score) = name_rank(path, &needle) {
                    candidates.push((score, path));
                }
            } else {
                candidates.push(((0, 0, 0), path));
            }
        }
    }
    candidates.sort_unstable();
    candidates.dedup();

    let mut bytes_left = limits.read_bytes;
    let mut remaining = limits.results;
    for (_, path) in candidates {
        if !within_time() {
            results.limited = true;
            break;
        }
        let (parent, name, size) = match target(&base, before.0, path) {
            Ok(target) => target,
            Err(fault) => {
                // Deleted tracked files and blocked entries are not search candidates.
                results.unreadable |= !matches!(fault.code, Code::FileMissing | Code::FileBlocked);
                continue;
            }
        };
        if size + 1 > bytes_left {
            results.limited = true;
            continue;
        }
        // Reserve even for a file that later fails decoding or changes during the read.
        bytes_left -= size + 1;
        let mut file = match held_folder::open_file(&parent, name).map_err(Fault::from) {
            Ok(file) => file,
            Err(fault) => {
                results.unreadable |= !matches!(fault.code, Code::FileMissing | Code::FileBlocked);
                continue;
            }
        };
        let (stat, text) = match snapshot_text(&mut file, 1, size) {
            Ok(snapshot) => snapshot,
            Err(fault) => {
                results.unreadable |= !matches!(fault.code, Code::NotText | Code::FileBlocked);
                continue;
            }
        };
        let lines = if by_name {
            vec![]
        } else {
            find_lines(&text, &needle, match_case, remaining, &within_time)
        };
        if !within_time() {
            results.limited = true;
        }
        if !by_name && lines.is_empty() {
            continue;
        }
        // Prove that opening this exact path still reaches the file we read.
        // A directory descriptor can outlive its name if a folder is moved.
        let Ok((live, name, _)) = target(&base, before.0, path) else {
            results.unreadable = true;
            continue;
        };
        if !entry_matches(&live, name, &stat) {
            results.unreadable = true;
            continue;
        }
        let count = if by_name { 1 } else { lines.len() };
        if count > remaining {
            results.limited = true;
        }
        if remaining > 0 {
            results.files.push(FoundFile {
                path: path.to_owned(),
                version: version(&stat, &content_version(&stat, &text)),
                lines: lines.into_iter().take(remaining).collect(),
            });
        }
        remaining = remaining.saturating_sub(count);
        if results.limited && remaining == 0 {
            break;
        }
    }
    if current() && held_folder::identity(&directory(root, "")?)? != before {
        return Err(Code::WorktreeChanged.into());
    }
    Ok(results)
}

fn target<'a>(base: &File, device: u64, path: &'a str) -> Result<(File, &'a str, usize), Fault> {
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    let parent = descend(base.try_clone()?, device, parent)?;
    let entry = preview_entry(&parent, name)?;
    let size = entry.size as usize;
    if entry.identity.0 != device || size > MAX_BYTES {
        return Err(Code::FileBlocked.into());
    }
    Ok((parent, name, size))
}

fn fold(value: &str) -> String {
    value.chars().flat_map(lower).collect()
}

fn lower(ch: char) -> std::char::ToLowercase {
    // Greek final sigma and ordinary sigma have the same uppercase form.
    (if ch == 'ς' { 'σ' } else { ch }).to_lowercase()
}

// Filesystems and tools can store Hangul syllables as syllables or conjoining jamo.
// Compose modern Hangul per Unicode so that substrings still respect syllable boundaries.
fn name_key(value: &str) -> String {
    const SYLLABLE: u32 = 0xac00;
    const LEADING: u32 = 0x1100;
    const VOWEL: u32 = 0x1161;
    const TRAILING: u32 = 0x11a7;
    const VOWELS: u32 = 21;
    const FINALS: u32 = 28; // Includes the syllables with no trailing jamo.
    const SYLLABLES: std::ops::Range<u32> = SYLLABLE..SYLLABLE + 19 * VOWELS * FINALS;

    let mut key = String::new();
    let mut chars = value.chars().map(|ch| ch as u32).peekable();
    while let Some(mut code) = chars.next() {
        if (LEADING..LEADING + 19).contains(&code) {
            if let Some(&vowel) = chars
                .peek()
                .filter(|vowel| (VOWEL..VOWEL + VOWELS).contains(vowel))
            {
                chars.next();
                code = SYLLABLE + ((code - LEADING) * VOWELS + vowel - VOWEL) * FINALS;
            }
        }
        if SYLLABLES.contains(&code) && (code - SYLLABLE).is_multiple_of(FINALS) {
            if let Some(&trailing) = chars
                .peek()
                .filter(|trailing| (TRAILING + 1..TRAILING + FINALS).contains(trailing))
            {
                chars.next();
                code += trailing - TRAILING;
            }
        }
        key.extend(lower(char::from_u32(code).unwrap()));
    }
    key
}

fn name_rank(path: &str, needle: &str) -> Option<(u8, usize, usize)> {
    let key = name_key(path);
    let name = key.rsplit('/').next()?;
    let (tier, position) = if name == needle {
        (0, 0)
    } else if name.starts_with(needle) {
        (1, 0)
    } else if let Some(at) = name.find(needle) {
        (2, at)
    } else {
        (3, key.find(needle)?)
    };
    Some((tier, position, key.len()))
}

fn location(line: &str, needle: &str, match_case: bool) -> Option<(usize, usize)> {
    if match_case {
        return line.find(needle).map(|start| (start, start + needle.len()));
    }
    if line.is_ascii() {
        return line
            .to_ascii_lowercase()
            .find(needle)
            .map(|start| (start, start + needle.len()));
    }
    let folded = fold(line);
    let start = folded.find(needle)?;
    let end = start + needle.len();
    let mut offset = 0;
    let mut first = 0;
    for (index, ch) in line.char_indices() {
        if offset <= start {
            first = index;
        }
        offset += lower(ch).map(char::len_utf8).sum::<usize>();
        if offset >= end {
            return Some((first, index + ch.len_utf8()));
        }
    }
    None
}

fn find_lines(
    text: &str,
    needle: &str,
    match_case: bool,
    remaining: usize,
    current: &dyn Fn() -> bool,
) -> Vec<FoundLine> {
    let mut matches = Vec::new();
    // Preserve the editor's line numbers for LF, CRLF, lone CR and mixed endings.
    let mut lines = text.split_inclusive(['\r', '\n']).peekable();
    let mut number = 0;
    while let Some(raw) = lines.next() {
        if !current() {
            break;
        }
        number += 1;
        if raw.ends_with('\r') && lines.peek() == Some(&"\n") {
            lines.next();
        }
        let line = raw.strip_suffix(['\n', '\r']).unwrap_or(raw);
        let Some((start, end)) = location(line, needle, match_case) else {
            continue;
        };
        let excerpt_start = line[..start]
            .char_indices()
            .rev()
            .nth(64)
            .map_or(0, |(at, ch)| at + ch.len_utf8());
        let excerpt_match_end = line[start..end]
            .char_indices()
            .nth(96)
            .map_or(end, |(at, _)| start + at);
        let excerpt_end = line[end..]
            .char_indices()
            .nth(96)
            .map_or(line.len(), |(at, _)| end + at);
        let column = line[..start].encode_utf16().count();
        matches.push(FoundLine {
            number,
            start: column,
            end: column + line[start..end].encode_utf16().count(),
            before: format!(
                "{}{}",
                if excerpt_start > 0 { "…" } else { "" },
                &line[excerpt_start..start]
            ),
            matched: format!(
                "{}{}",
                &line[start..excerpt_match_end],
                if excerpt_match_end < end { "…" } else { "" }
            ),
            after: format!(
                "{}{}",
                &line[end..excerpt_end],
                if excerpt_end < line.len() { "…" } else { "" }
            ),
        });
        if matches.len() > remaining {
            break;
        }
    }
    matches
}

#[cfg(test)]
mod tests;
