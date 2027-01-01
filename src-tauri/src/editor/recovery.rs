//! Keep a private history of the file displaced by an editor save.

use super::{open_directory, snapshot, Root, Snapshot};
use crate::fault::{Code, Fault};
use crate::held_folder::{
    self, attributes, flush_volume, holds_displaced, Kind, Locked, Stat, BYTE_LIMIT, DISPLACED,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    ffi::{OsStr, OsString},
    fs::File,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, MutexGuard, PoisonError,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const FOLDER: &str = "editor-recovery";
const PREVIOUS: &str = "previous";
const RECORD: &str = "record.json";
const UNVERIFIED_RECORD: &str = "record-unverified.json";
const COUNT_LIMIT: usize = 16;
// A staged editor document is at most MAX_BYTES. Completed versions have a separate budget.
const INTERRUPTED_LIMIT: usize = 16;
const SAVE: &str = "save-";
const TRANSIENT: &str = "transient-";
const UNKEPT: &str = "unkept-";
const AGE_LIMIT: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const STAGE_GRACE: Duration = Duration::from_secs(120);
const RECORD_LIMIT: u64 = 64 * 1024;
pub(super) const WATCH_LIMIT: usize = COUNT_LIMIT;
const WATCH_AGE: Duration = Duration::from_secs(30);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    original: Option<PathBuf>,
    path: Option<PathBuf>,
    removed_path: Option<PathBuf>,
    removed: bool,
    remove: Option<String>,
    preview: Option<String>,
    created: Option<u64>,
    changed: bool,
    interrupted: bool,
    unreadable: bool,
}

#[derive(Default, Serialize)]
pub struct History {
    pub entries: Vec<Recovery>,
    pub fault: Option<Fault>,
    #[serde(skip)]
    protected: usize,
    #[serde(skip)]
    missed: bool,
}

impl Recovery {
    fn removed(record: Record, path: PathBuf, created: Option<u64>) -> Self {
        Self {
            original: Some(record.original),
            path: None,
            removed_path: Some(path),
            removed: true,
            remove: None,
            preview: None,
            created,
            changed: true,
            interrupted: false,
            unreadable: false,
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    original: PathBuf,
    fingerprint: String,
    replacement: (u64, u64),
    prepared: String,
    /// Exchange stages start with the replacement and normally end with this inode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    original_identity: Option<(u64, u64)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checkout: Option<String>,
}

impl Record {
    pub(super) fn target(&self, root: Root<'_>) -> Result<(&str, super::Document, bool), Fault> {
        let path = self
            .original
            .strip_prefix(root.path)
            .ok()
            .and_then(Path::to_str)
            .filter(|path| !path.is_empty())
            .ok_or(Code::WorktreeChanged)?;
        let (parent, name) = super::file_target(root, path)?;
        let current = snapshot(&parent, name)?;
        // Older records can prove that the original or the installed replacement
        // is still present at this path.
        let matches = match &self.checkout {
            Some(checkout) => root
                .worktree
                .is_some_and(|tree| tree.checkout().is_ok_and(|known| known == *checkout)),
            None => {
                let current = current.stat.identity;
                self.original_identity == Some(current) || self.replacement == current
            }
        };
        Ok((path, current.document, matches))
    }
}

#[derive(Deserialize, Serialize)]
struct Location {
    path: PathBuf,
    identity: (u64, u64),
}

/// Whoever locks finished entries for a moment takes turns: a read passes over an entry that is
/// locked, which only the stage of a running save should be.
fn turn() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    TURN.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(super) struct Store {
    path: PathBuf,
    dir: File,
}

impl Store {
    fn open_at(path: PathBuf, base: &File, name: &OsStr) -> Result<Self, Fault> {
        let dir = check_private(held_folder::open_folder(base, name)?)?;
        Ok(Self { path, dir })
    }

    pub fn location(data: &Path, fallback: bool) -> PathBuf {
        if fallback {
            let key = Sha256::digest(data.as_os_str().as_encoded_bytes());
            let key: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
            std::env::temp_dir().join(format!("mossband-editor-recovery-{key}"))
        } else {
            data.join(FOLDER)
        }
    }

    pub fn for_save(path: &Path, root: &File) -> Result<Self, Fault> {
        let name = path.file_name().ok_or(Code::RecoveryUnavailable)?;
        let base_path = path
            .parent()
            .ok_or(Code::RecoveryUnavailable)?
            .canonicalize()?;
        let base = held_folder::open(&base_path)?;
        if inside(&base, held_folder::identity(root)?)? || !outside_git(&base)? {
            return Err(Code::RecoveryUnavailable.into());
        }
        let store = Self::create_at(base_path.join(name), &base, name)?;
        if inside(&store.dir, held_folder::identity(root)?)? {
            return Err(Code::RecoveryUnavailable.into());
        }
        store.scan(SystemTime::now(), false)?;
        Ok(store)
    }

    fn create_at(path: PathBuf, base: &File, name: &OsStr) -> Result<Self, Fault> {
        match held_folder::create_folder(base, name) {
            Ok(()) => held_folder::sync(base)?,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.into()),
        }
        Self::open_at(path, base, name)
    }

    pub fn device(&self) -> Result<u64, Fault> {
        Ok(held_folder::identity(&self.dir)?.0)
    }

    pub fn local(data: &Path, root: Root<'_>, device: u64, archive: &Self) -> Result<Self, Fault> {
        let location = Self::location(data, true);
        let name = location.file_name().ok_or(Code::RecoveryUnavailable)?;
        let create = |path: &Path, base: &File| {
            let store = Self::create_at(path.join(name), base, name)?;
            if store.device()? != device {
                return Err(Code::RecoveryUnavailable.into());
            }
            archive.remember(&store)?;
            store.scan(SystemTime::now(), false)?;
            Ok(store)
        };
        let mut failure = Fault::from(Code::RecoveryUnavailable);
        if let Some(tree) = root.worktree.filter(|tree| tree.has_git()) {
            // Git can prune the admin directory of an individual linked worktree.
            let path = tree.recovery_admin_path();
            let result = (|| {
                let base = open_directory(path)?;
                #[cfg(unix)]
                let found = base.metadata()?;
                #[cfg(windows)]
                let found = &base;
                if !tree.matches_recovery_admin(&found)
                    || held_folder::identity(&base)?.0 != device
                    || (!path.components().any(|part| part.as_os_str() == ".git")
                        && !outside_git(&base)?)
                {
                    return Err(Code::RecoveryUnavailable.into());
                }
                create(path, &base)
            })();
            match result {
                Ok(store) => return Ok(store),
                Err(error) => failure = error,
            }
        }
        // A linked worktree's admin directory can live on the other volume.
        // Look above the checkout for a same-device location that no Git worktree contains.
        for path in root.path.ancestors().skip(1) {
            let base = open_directory(path)?;
            if held_folder::identity(&base)?.0 != device {
                break;
            }
            if outside_git(&base)? {
                match create(path, &base) {
                    Ok(store) => return Ok(store),
                    Err(error) => failure = error,
                }
            }
        }
        Err(failure)
    }

    fn remember(&self, local: &Self) -> Result<(), Fault> {
        let location = Location {
            path: local.path.clone(),
            identity: held_folder::identity(&local.dir)?,
        };
        let bytes = serde_json::to_vec(&location)
            .map_err(|error| Fault::said(Code::RecoveryUnavailable, error))?;
        if bytes.len() as u64 > RECORD_LIMIT {
            return Err(Code::RecoveryUnavailable.into());
        }
        let hash: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let name = format!("local-{hash}");
        if read_json::<Location>(&self.dir, name.as_str())?.is_some() {
            return Ok(());
        }
        let pending = Stage::create(self, "location-pending-", false)?;
        let mut file = held_folder::create_file(&pending.dir, "pending")?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        held_folder::rename(&pending.dir, "pending", &self.dir, &name)?;
        held_folder::sync(&self.dir)?;
        Ok(())
    }

    fn local_history(
        &self,
        seen: &mut HashSet<(u64, u64)>,
        history: &mut History,
        report: bool,
    ) -> Result<(), Fault> {
        for entry in held_folder::names(&self.dir)? {
            let entry = entry?;
            let Some(name) = entry.to_str() else {
                continue;
            };
            if !name.starts_with("local-") {
                continue;
            }
            let mut read = || {
                let Some(location) = read_json::<Location>(&self.dir, name)? else {
                    return Ok(History::default());
                };
                let dir = match open_directory(&location.path).and_then(check_private) {
                    Ok(dir) => dir,
                    Err(error) if error.code == Code::FileMissing => return Ok(History::default()),
                    Err(error) => return Err(error),
                };
                if held_folder::identity(&dir)? != location.identity {
                    return Err(Code::RecoveryUnavailable.into());
                }
                if !seen.insert(location.identity) {
                    return Ok(History::default());
                }
                Self {
                    path: location.path,
                    dir,
                }
                .scan(SystemTime::now(), report)
            };
            match read() {
                Ok(found) => history.merge(found),
                Err(error) => history.fault = Some(error),
            }
        }
        Ok(())
    }

    pub fn read(data: &Path) -> Result<History, Fault> {
        Self::collect(data, true)
    }

    pub fn can_protect(data: &Path, slots: usize) -> bool {
        Self::collect(data, false)
            .is_ok_and(|history| history.protected <= INTERRUPTED_LIMIT - slots)
    }

    fn collect(data: &Path, report: bool) -> Result<History, Fault> {
        let mut history = History::default();
        let mut seen = HashSet::new();
        let mut readable = false;
        for fallback in [false, true] {
            let path = Self::location(data, fallback);
            let result = (|| {
                let name = path.file_name().ok_or(Code::RecoveryUnavailable)?;
                let base_path = path
                    .parent()
                    .ok_or(Code::RecoveryUnavailable)?
                    .canonicalize()?;
                let base = held_folder::open(&base_path)?;
                Self::open_at(base_path.join(name), &base, name)
            })();
            match result {
                Ok(store) => {
                    match store.scan(SystemTime::now(), report) {
                        Ok(found) => {
                            readable = true;
                            history.merge(found);
                        }
                        Err(error) => history.fault = Some(error),
                    }
                    if let Err(error) = store.local_history(&mut seen, &mut history, report) {
                        history.fault = Some(error);
                    }
                }
                Err(error) if error.code == Code::FileMissing => (),
                Err(error) => history.fault = Some(error),
            }
        }
        if !readable && history.entries.is_empty() {
            if let Some(error) = history.fault {
                return Err(error);
            }
        }
        if report {
            if history.protected >= INTERRUPTED_LIMIT {
                history.fault = Some(Code::RecoveryProtectionFull.into());
            } else if history.missed {
                history.fault = Some(Code::RecoveryInterruptedUnkept.into());
            }
        }
        Ok(history)
    }

    fn with_entry<T>(
        data: &Path,
        id: &str,
        deleting: bool,
        action: impl FnOnce(&File, &OsStr, Option<Record>) -> Result<T, Fault>,
    ) -> Result<T, Fault> {
        let path = Self::read(data)?
            .entries
            .into_iter()
            .find(|entry| {
                let key = if deleting {
                    &entry.remove
                } else {
                    &entry.preview
                };
                key.as_deref() == Some(id)
            })
            .and_then(|entry| entry.path)
            .ok_or(Code::FileChanged)?;
        let folder = path.parent().ok_or(Code::RecoveryUnavailable)?;
        let dir = Locked::now(check_private(open_directory(folder)?)?)?;
        let kept = path.file_name().ok_or(Code::RecoveryUnavailable)?;
        let stat = held_folder::stat(&dir, kept)?;
        let record = read_record(&dir).ok().flatten();
        if stat.kind != Kind::File
            || protected_id(&dir, &stat)? != id
            || deleting
                && record
                    .as_ref()
                    .is_some_and(|record| !prepared(record, &stat))
        {
            return Err(Code::FileChanged.into());
        }
        action(&dir, kept, record)
    }

    pub fn remove_protected(data: &Path, id: &str) -> Result<(), Fault> {
        Self::with_entry(data, id, true, |dir, _, record| {
            if record.is_some() {
                held_folder::remove_file(dir, RECORD)?;
            }
            held_folder::remove_file(dir, PREVIOUS)?;
            held_folder::sync(dir)?;
            Ok(())
        })
    }

    pub(super) fn preview(
        data: &Path,
        id: &str,
    ) -> Result<(super::Document, Option<Record>), Fault> {
        Self::with_entry(data, id, false, |dir, kept, record| {
            let name = kept.to_str().ok_or(Code::RecoveryUnavailable)?;
            let file = snapshot(dir, name)?;
            if protected_id(dir, &held_folder::stat(dir, kept)?)? != id {
                return Err(Code::FileChanged.into());
            }
            Ok((file.document, record))
        })
    }

    pub fn stage(&self, protect: bool) -> Result<Stage, Fault> {
        Stage::create(self, if protect { SAVE } else { TRANSIENT }, true)
    }

    #[cfg(test)]
    pub fn sweep(&self, now: SystemTime, report: bool) -> Result<Vec<Recovery>, Fault> {
        Ok(self.scan(now, report)?.entries)
    }

    fn scan(&self, now: SystemTime, report: bool) -> Result<History, Fault> {
        let _turn = turn();
        let mut entries = Vec::new();
        let mut notices = Vec::new();
        for name in held_folder::names(&self.dir)? {
            let name = name?;
            let begins = |start: &str| name.as_encoded_bytes().starts_with(start.as_bytes());
            let removed = begins("pruned-") || begins(UNKEPT);
            if !removed && !begins(SAVE) && !begins(TRANSIENT) {
                continue;
            }
            let Ok(dir) = held_folder::open_folder(&self.dir, &name) else {
                continue;
            };
            let Ok(dir) = check_private(dir) else {
                continue;
            };
            let Ok(dir) = Locked::now(dir) else {
                continue;
            };
            let metadata = dir.metadata()?;
            if removed {
                notices.push((metadata.modified()?, name, dir));
            } else {
                entries.push((metadata.created()?, name, dir));
            }
        }
        let newest = |a: &(SystemTime, OsString, Locked), b: &(SystemTime, OsString, Locked)| {
            (&b.0, &b.1).cmp(&(&a.0, &a.1))
        };
        entries.sort_by(newest);
        let too_old = |created| {
            now.duration_since(created)
                .is_ok_and(|age| age >= AGE_LIMIT)
        };
        let mut used = 0;
        let mut count = 0;
        let mut history = History::default();
        for (created, name, mut dir) in entries {
            let created_at = created
                .duration_since(UNIX_EPOCH)
                .ok()
                .map(|time| time.as_secs());
            let record = read_record(&dir);
            let Some(label) = name.to_str() else { continue };
            if settle(&dir) {
                // Another file has the name, or the folder cannot be reached. Both versions
                // stay, whatever the age and the limits, and are only shown.
                history.protected += 1;
                if report {
                    let original = read_any_record(&dir).map(|record| record.original);
                    for kept in [DISPLACED, PREVIOUS] {
                        let Ok(stat) = held_folder::stat(&dir, kept) else {
                            continue;
                        };
                        history.entries.push(Recovery {
                            original: original.clone(),
                            path: Some(self.path.join(label).join(kept)),
                            removed_path: None,
                            removed: false,
                            preview: Some(protected_id(&dir, &stat)?),
                            remove: None,
                            created: created_at,
                            changed: false,
                            interrupted: true,
                            unreadable: snapshot(&dir, kept).is_err(),
                        });
                    }
                }
                continue;
            }
            let transient = label.starts_with(TRANSIENT);
            let path = self.path.join(label).join(PREVIOUS);
            let stat = match held_folder::stat(&dir, PREVIOUS) {
                Ok(stat) if stat.kind == Kind::File => Some(stat),
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                _ => continue,
            };
            let record_missing = matches!(record, Ok(None));
            let record = record.ok().flatten();
            let interrupted = stat
                .as_ref()
                .zip(record.as_ref())
                .is_some_and(|(stat, record)| prepared(record, stat));
            if let Some(stat) = stat.as_ref().filter(|_| interrupted || record.is_none()) {
                if transient && (interrupted || record_missing) {
                    // The protection budget was already full when this save began. Its
                    // temporary replacement can be cleared without evicting protected text.
                    // Keep the notice across scans and restarts, like ordinary pruning notices.
                    let retired = OsString::from(format!("{UNKEPT}{label}"));
                    if dir.rename(&self.dir, &name, &retired).is_ok() {
                        notices.push((now, retired, dir));
                        continue;
                    }
                }
                history.protected += 1;
                if report {
                    let checked = record.as_ref().map(|record| {
                        snapshot(&dir, PREVIOUS)
                            .and_then(|file| fingerprint(&file))
                            .map(|value| value != record.prepared)
                    });
                    let id = protected_id(&dir, stat)?;
                    history.entries.push(Recovery {
                        original: record.map(|record| record.original),
                        path: Some(path),
                        removed_path: None,
                        removed: false,
                        preview: Some(id.clone()),
                        remove: Some(id),
                        created: created_at,
                        changed: matches!(checked, Some(Ok(true))),
                        interrupted,
                        unreadable: matches!(checked, Some(Err(_))),
                    });
                }
                continue;
            }
            let Some(record) = record else {
                if record_missing && now.duration_since(created).unwrap_or_default() >= STAGE_GRACE
                {
                    let _ = remove(&self.dir, &name, &dir);
                }
                continue;
            };
            let Some(stat) = stat else {
                if too_old(created) || count == COUNT_LIMIT {
                    let _ = remove(&self.dir, &name, &dir);
                } else {
                    count += 1;
                    if report {
                        history
                            .entries
                            .push(Recovery::removed(record, path, created_at));
                    }
                }
                continue;
            };
            let bytes = payload_bytes(&stat);
            let due = too_old(created) || count == COUNT_LIMIT || bytes > BYTE_LIMIT - used;
            if due {
                let retired = OsString::from(format!("pruned-{label}"));
                if dir.rename(&self.dir, &name, &retired).is_ok() {
                    let _ = held_folder::remove_file(&dir, PREVIOUS);
                    notices.push((now, retired, dir));
                    continue;
                }
            }
            // Windows cannot retire a folder while another program holds a file in it open.
            // Such a file stays until a later look, and takes no room from the other entries.
            if !due {
                used += bytes;
                count += 1;
            }
            if report {
                let checked = snapshot(&dir, PREVIOUS).and_then(|file| fingerprint(&file));
                let unreadable = checked.is_err();
                let changed = checked.is_ok_and(|value| value != record.fingerprint);
                history.entries.push(Recovery {
                    original: Some(record.original),
                    path: Some(path),
                    removed_path: None,
                    removed: false,
                    remove: None,
                    preview: Some(protected_id(&dir, &stat)?),
                    created: created_at,
                    changed,
                    interrupted: false,
                    unreadable,
                });
            }
        }
        notices.sort_by(newest);
        for (index, (modified, name, dir)) in notices.into_iter().enumerate() {
            if index >= COUNT_LIMIT || too_old(modified) {
                let _ = remove(&self.dir, &name, &dir);
            } else if name.as_encoded_bytes().starts_with(UNKEPT.as_bytes()) {
                match remove_if_there(&dir, PREVIOUS) {
                    Ok(()) => history.missed = true,
                    Err(error) => return Err(error.into()),
                }
            } else if let Ok(Some(record)) = read_record(&dir) {
                match remove_if_there(&dir, PREVIOUS) {
                    Ok(()) => {
                        if report {
                            let label = name.to_string_lossy();
                            let former = &label["pruned-".len()..];
                            let former =
                                if former.starts_with(SAVE) || former.starts_with(TRANSIENT) {
                                    self.path.join(former)
                                } else {
                                    self.path.join(format!("{SAVE}{former}"))
                                };
                            history.entries.push(Recovery::removed(
                                record,
                                former.join(PREVIOUS),
                                None,
                            ));
                        }
                    }
                    Err(error) => return Err(error.into()),
                }
            }
        }
        Ok(history)
    }
}

impl History {
    fn merge(&mut self, found: Self) {
        self.entries.extend(found.entries);
        self.protected += found.protected;
        self.missed |= found.missed;
    }
}

/// The record, also of a save that was marked as unverified.
fn read_any_record(dir: &File) -> Option<Record> {
    [RECORD, UNVERIFIED_RECORD]
        .into_iter()
        .find_map(|name| read_json(dir, name).ok().flatten())
}

/// Settles a swap that stopped. Returns whether the stage still holds the file it took from the
/// name, which then must not be removed.
fn settle(dir: &File) -> bool {
    if !holds_displaced(dir) {
        return false;
    }
    let record = read_any_record(dir);
    let target = record.as_ref().and_then(|record| {
        let parent = held_folder::open(record.original.parent()?).ok()?;
        Some((parent, record.original.file_name()?))
    });
    if let Some((parent, name)) = target {
        // What could not be done is seen below, and tried again at the next look.
        let _ = held_folder::settle_swap(dir, PREVIOUS, &parent, name);
    }
    holds_displaced(dir)
}

fn prepared(record: &Record, stat: &Stat) -> bool {
    record.replacement == stat.identity
}

fn protected_id(dir: &File, stat: &Stat) -> Result<String, Fault> {
    let (device, inode) = held_folder::identity(dir)?;
    let (seconds, nanoseconds) = stat.changed;
    Ok(format!(
        "{device:x}-{inode:x}-{:x}-{seconds:x}-{nanoseconds:x}",
        stat.identity.1
    ))
}

fn remove_if_there(dir: &File, name: &str) -> io::Result<()> {
    match held_folder::remove_file(dir, name) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        removed => removed,
    }
}

fn remove(parent: &File, name: &OsStr, dir: &File) -> Result<(), Fault> {
    if holds_displaced(dir) {
        return Err(Code::RecoveryUnavailable.into());
    }
    // Only remove entries this app creates, even in a malformed history folder.
    for entry in [
        PREVIOUS,
        RECORD,
        UNVERIFIED_RECORD,
        "pending",
        "record-pending",
    ] {
        remove_if_there(dir, entry)?;
    }
    held_folder::remove_lock(dir)?;
    held_folder::remove_folder(parent, name)?;
    Ok(())
}

fn payload_bytes(stat: &Stat) -> u64 {
    stat.size.max(stat.allocated)
}

fn outside_git(base: &File) -> Result<bool, Fault> {
    match held_folder::in_git(base)? {
        Some(found) => Ok(!found),
        None => Err(Code::RecoveryUnavailable.into()),
    }
}

fn inside(dir: &File, root: (u64, u64)) -> Result<bool, Fault> {
    held_folder::inside(dir, root)?.ok_or_else(|| Code::RecoveryUnavailable.into())
}

fn read_record(dir: &File) -> Result<Option<Record>, Fault> {
    let record: Option<Record> = read_json(dir, RECORD)?;
    if let Some(record) = &record {
        if let Some(original) = record.original_identity {
            match entry_identity(dir, PREVIOUS) {
                Ok(previous) if previous != original && previous != record.replacement => {
                    // Preserve an outside writer's inode even if marking the exchange
                    // unverified on disk failed before the app could report its paths.
                    return Err(Code::RecoveryUnavailable.into());
                }
                Ok(_) => (),
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(error.into()),
            }
        }
    }
    if record.is_none()
        && !matches!(
            held_folder::kind(dir, UNVERIFIED_RECORD),
            Err(error) if error.kind() == io::ErrorKind::NotFound
        )
    {
        return Err(Code::RecoveryUnavailable.into());
    }
    Ok(record)
}

fn read_json<T: serde::de::DeserializeOwned>(dir: &File, name: &str) -> Result<Option<T>, Fault> {
    let file = match held_folder::open_file(dir, name) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || held_folder::links(&file)? != 1 || meta.len() > RECORD_LIMIT {
        return Err(Code::RecoveryUnavailable.into());
    }
    let mut bytes = Vec::new();
    file.take(RECORD_LIMIT + 1).read_to_end(&mut bytes)?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| Fault::said(Code::RecoveryUnavailable, error))
}

pub(super) struct Stage {
    parent: File,
    parent_path: PathBuf,
    history: bool,
    name: OsString,
    pub dir: File,
    /// Keeps the scans away from a save that is running.
    lock: Option<Locked>,
    keep: bool,
}

impl Stage {
    fn create(store: &Store, prefix: &str, history: bool) -> Result<Self, Fault> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let parent = store.dir.try_clone()?;
        for _ in 0..64 {
            let name = OsString::from(format!(
                "{prefix}{}-{:020}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            match held_folder::create_folder(&parent, &name) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.into()),
            }
            let dir = held_folder::open_folder(&parent, &name)
                .map_err(Fault::from)
                .and_then(check_private)
                .and_then(|dir| {
                    let lock = if history {
                        Some(Locked::wait(dir.try_clone()?)?)
                    } else {
                        None
                    };
                    Ok((dir, lock))
                });
            return match dir {
                Ok((dir, lock)) => Ok(Self {
                    parent,
                    parent_path: store.path.clone(),
                    history,
                    name,
                    dir,
                    lock,
                    keep: false,
                }),
                Err(error) => {
                    if let Ok(dir) = held_folder::open_folder(&parent, &name) {
                        let _ = held_folder::remove_lock(&dir);
                    }
                    let _ = held_folder::remove_folder(&parent, &name);
                    Err(error)
                }
            };
        }
        Err(Code::RecoveryUnavailable.into())
    }

    pub fn record(
        &self,
        original: &Path,
        fingerprint: String,
        replacement: (u64, u64),
        prepared: String,
        original_identity: Option<(u64, u64)>,
        checkout: Option<&str>,
    ) -> Result<(), Fault> {
        let record = Record {
            original: original.into(),
            fingerprint,
            replacement,
            prepared,
            original_identity,
            checkout: checkout.map(str::to_owned),
        };
        let bytes = serde_json::to_vec(&record)
            .map_err(|error| Fault::said(Code::RecoveryUnavailable, error))?;
        let mut file = held_folder::create_file(&self.dir, "record-pending")?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        held_folder::rename(&self.dir, "record-pending", &self.dir, RECORD)?;
        held_folder::sync(&self.dir)?;
        held_folder::sync(&self.parent)?;
        Ok(())
    }

    pub fn keep(&mut self) {
        self.keep = true;
    }

    pub fn discard(&mut self) -> Result<(), Fault> {
        remove(&self.parent, &self.name, &self.dir)
    }

    pub fn flush_copy(&self) -> bool {
        snapshot(&self.dir, PREVIOUS).is_ok_and(|copy| flush_volume(&copy.file))
    }

    pub fn swap(&mut self, parent: &File, name: &OsStr) -> Result<(), Fault> {
        if let Err(error) = held_folder::swap(&self.dir, PREVIOUS, parent, name) {
            if !holds_displaced(&self.dir) {
                return Err(error);
            }
            self.keep = true;
            let kept = held_folder::path(&self.dir)
                .unwrap_or_else(|| self.parent_path.join(&self.name))
                .join(DISPLACED);
            return Err(Fault::with(Code::SaveOverlapped, kept.display()));
        }
        self.keep = true;
        Ok(())
    }

    pub fn previous_identity(&self) -> io::Result<(u64, u64)> {
        entry_identity(&self.dir, PREVIOUS)
    }

    pub fn rollback(
        &mut self,
        (parent, name, original): (&File, &OsStr, &Path),
        mut expected: (u64, u64),
        current_parent: impl Fn() -> bool,
        is_replacement: impl Fn(&Snapshot) -> bool,
        mut before_swap: impl FnMut(usize),
    ) -> Result<(), Fault> {
        let mut expected_stamp = None;
        // Allow two corrections after the rollback. Every exchange can race a
        // rename, so verify the displaced inode even on the last attempt.
        for attempt in 0..3 {
            let Ok(incoming) = entry_stamp(&self.dir, PREVIOUS) else {
                break;
            };
            let Ok(live) = entry_stamp(parent, name) else {
                break;
            };
            if !current_parent()
                || live.0 != expected
                || expected_stamp.is_some_and(|stamp| stamp != live)
            {
                break;
            }
            before_swap(attempt);
            if self.swap(parent, name).is_err() {
                break;
            }
            #[cfg(test)]
            if let Some(step) = super::SAVE_TEST_STEP.get() {
                step("after-rollback");
            }
            let Ok(displaced) = entry_stamp(&self.dir, PREVIOUS) else {
                break;
            };
            if !current_parent() || entry_stamp(parent, name).ok() != Some(incoming) {
                break;
            }
            if displaced == live {
                if attempt > 0 {
                    if held_folder::sync(parent).is_ok()
                        && held_folder::sync(&self.dir).is_ok()
                        && current_parent()
                        && entry_stamp(parent, name).ok() == Some(incoming)
                    {
                        return Err(self.recovery());
                    }
                    break;
                }
                if snapshot(&self.dir, PREVIOUS).is_ok_and(|file| is_replacement(&file)) {
                    return Ok(());
                }
            }
            expected = incoming.0;
            expected_stamp = Some(incoming);
        }
        Err(self.unverified(parent, name, original))
    }

    pub fn unverified(&self, parent: &File, name: &OsStr, original: &Path) -> Fault {
        // Keep ambiguous contents out of the normal history pruning limits.
        let _ = held_folder::rename(&self.dir, RECORD, &self.dir, UNVERIFIED_RECORD);
        let _ = held_folder::sync(&self.dir);
        let _ = held_folder::sync(parent);
        let working = held_folder::path(parent)
            .map(|path| path.join(name))
            .unwrap_or_else(|| original.to_owned());
        let previous = held_folder::path(&self.dir)
            .unwrap_or_else(|| self.parent_path.join(&self.name))
            .join(PREVIOUS);
        let mut fault = Fault::said(Code::SaveRecoveryUnverified, working.display());
        fault.value = Some(previous.display().to_string());
        fault
    }

    pub fn recovery(&self) -> Fault {
        match held_folder::stat(&self.dir, PREVIOUS) {
            Ok(stat) if self.history && payload_bytes(&stat) > BYTE_LIMIT => {
                return Code::RecoveryTooLarge.into();
            }
            Ok(_) => (),
            Err(_) => return Code::SaveUnknown.into(),
        }
        held_folder::path(&self.dir).map_or_else(
            || Code::SaveUnknown.into(),
            |path| Fault::with(Code::SaveOverlapped, path.join(PREVIOUS).display()),
        )
    }
}

fn entry_identity(dir: &File, name: impl AsRef<OsStr>) -> io::Result<(u64, u64)> {
    Ok(held_folder::stat(dir, name)?.identity)
}

type EntryStamp = ((u64, u64), (i64, i64), u64);

fn entry_stamp(dir: &File, name: impl AsRef<OsStr>) -> io::Result<EntryStamp> {
    let stat = held_folder::stat(dir, name)?;
    // RENAME_SWAP can change ctime. A write to the inode also changes mtime or size.
    Ok((stat.identity, stat.modified, stat.size))
}

impl Drop for Stage {
    fn drop(&mut self) {
        if !self.keep {
            let _ = self.discard();
        }
        if self.history {
            self.lock = None;
            if let Ok(dir) = self.parent.try_clone() {
                let _ = Store {
                    path: self.parent_path.clone(),
                    dir,
                }
                .scan(SystemTime::now(), false);
            }
        }
    }
}

pub(super) fn copy_version(dir: &File, source: &Snapshot, baseline: &str) -> Result<String, Fault> {
    let pending = super::new_version(dir, "pending")?;
    let result = (|| {
        super::write_version_into(pending, source, &source.document.text)?;
        let copy = snapshot(dir, "pending")?;
        let permissions = |stat: &Stat| (stat.mode, stat.owner, stat.group);
        if copy.document.text != source.document.text
            || permissions(&copy.stat) != permissions(&source.stat)
            || attributes(&copy.file)? != attributes(&source.file)?
        {
            return Err(Code::RecoveryUnavailable.into());
        }
        let after = super::snapshot_open(source.file.try_clone()?, source.stat.links)?;
        if fingerprint(&after)? != baseline {
            return Err(Code::FileChanged.into());
        }
        held_folder::rename(dir, "pending", dir, PREVIOUS)?;
        held_folder::sync(dir)?;
        fingerprint(&snapshot(dir, PREVIOUS)?)
    })();
    if result.is_err() {
        let _ = held_folder::remove_file(dir, "pending");
    }
    result
}

#[derive(Debug)]
pub(super) struct Watch {
    source: File,
    backup: File,
    deadline: Instant,
    last_copy: String,
    last_backup: Option<String>,
    observed: Option<(i64, i64)>,
}

impl Watch {
    pub fn new(source: File, backup: File, last_copy: String) -> Self {
        Self {
            source,
            backup,
            deadline: Instant::now() + WATCH_AGE,
            last_copy,
            last_backup: None,
            observed: None,
        }
    }

    pub fn start(&mut self) {
        self.deadline = Instant::now() + WATCH_AGE;
    }

    pub fn refresh(&mut self) -> bool {
        let _turn = turn();
        let Ok(Ok(_locked)) = self.backup.try_clone().map(Locked::now) else {
            return Instant::now() < self.deadline;
        };
        self.refresh_locked()
    }

    fn refresh_locked(&mut self) -> bool {
        if !held_folder::kind(&self.backup, PREVIOUS).is_ok_and(|kind| kind == Kind::File) {
            return false;
        }
        let _ = self.capture();
        Instant::now() < self.deadline
    }

    fn capture(&mut self) -> Result<(), Fault> {
        let meta = held_folder::stat_open(&self.source)?;
        let stamp = meta.changed;
        if self.observed == Some(stamp) {
            return Ok(());
        }
        let source = super::snapshot_open(self.source.try_clone()?, meta.links)?;
        let current = fingerprint(&source)?;
        if current != self.last_copy {
            let record = read_record(&self.backup)?.ok_or(Code::RecoveryUnavailable)?;
            let saved = snapshot(&self.backup, PREVIOUS)?;
            let expected = self.last_backup.as_ref().unwrap_or(&record.fingerprint);
            let copied = if fingerprint(&saved)? == *expected {
                copy_version(&self.backup, &source, &current)?
            } else {
                // Someone edited the recovery file. Keep that inode and archive the
                // late write in another entry. The caller already holds the scan turn.
                let parent = held_folder::parent(&self.backup)?;
                let store = Store {
                    path: held_folder::path(&parent).ok_or(Code::RecoveryUnavailable)?,
                    dir: check_private(parent)?,
                };
                let mut stage = Stage::create(&store, SAVE, false)?;
                stage.lock = Some(Locked::wait(stage.dir.try_clone()?)?);
                let copied = copy_version(&stage.dir, &source, &current)?;
                stage.record(
                    &record.original,
                    copied.clone(),
                    record.replacement,
                    record.prepared,
                    None,
                    record.checkout.as_deref(),
                )?;
                let backup = stage.dir.try_clone()?;
                stage.keep();
                stage.lock = None;
                self.backup = backup;
                copied
            };
            self.last_backup = Some(copied);
            self.last_copy = current;
        }
        self.observed = Some(source.stat.changed);
        Ok(())
    }
}

fn check_private(dir: File) -> Result<File, Fault> {
    if !held_folder::is_private(&dir)? {
        return Err(Code::RecoveryUnavailable.into());
    }
    Ok(dir)
}

pub(super) fn fingerprint(file: &Snapshot) -> Result<String, Fault> {
    let hash = attributes(&file.file)?;
    let current = held_folder::stat_open(&file.file)?;
    if (current.identity, current.changed) != (file.stat.identity, file.stat.changed) {
        return Err(Code::FileChanged.into());
    }
    Ok(format!("{}:{:02x?}", file.content_version, hash))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::editor::{Editor, Root};
    use crate::held_folder::WHILE_LOCKED;
    #[cfg(unix)]
    use std::os::unix::process::CommandExt;
    use std::{cell::RefCell, rc::Rc, thread};

    /// A process the app is starting, stopped between fork and exec.
    #[cfg(unix)]
    pub struct Starting {
        go: io::PipeWriter,
        process: Option<thread::JoinHandle<()>>,
    }

    #[cfg(unix)]
    impl Starting {
        pub fn new() -> Self {
            let (mut forked, tell) = io::pipe().unwrap();
            let (wait, go) = io::pipe().unwrap();
            // Starting a process only returns after the exec.
            let process = thread::spawn(move || {
                let mut command = std::process::Command::new("/usr/bin/true");
                unsafe {
                    command.pre_exec(move || {
                        rustix::io::write(&tell, b".")?;
                        rustix::io::read(&wait, &mut [0])?;
                        Ok(())
                    });
                }
                assert!(command.status().unwrap().success());
            });
            forked.read_exact(&mut [0]).unwrap();
            Self {
                go,
                process: Some(process),
            }
        }

        /// Starts one while this thread holds the next folder it locks.
        pub fn at_next_lock() -> Rc<RefCell<Option<Self>>> {
            let started = Rc::new(RefCell::new(None));
            let slot = Rc::clone(&started);
            WHILE_LOCKED.set(Some(Box::new(move || {
                slot.replace(Some(Self::new()));
            })));
            started
        }
    }

    #[cfg(unix)]
    impl Drop for Starting {
        fn drop(&mut self) {
            let _ = self.go.write_all(b".");
            let _ = self.process.take().unwrap().join();
        }
    }

    // Windows has no fork: a process being started never holds what the app has locked.
    #[cfg(unix)]
    #[test]
    fn the_history_stays_complete_while_the_app_starts_a_process() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        std::fs::write(root.join("file.txt"), "first").unwrap();
        let editor = Editor::default();
        let place = Root::fixture(&root);
        let version = crate::editor::read(place, "file.txt").unwrap().version;
        editor
            .save(data.path(), place, "file.txt", &version, "second")
            .unwrap();
        let listed = || editor.recoveries(data.path()).unwrap().entries;

        let started = Starting::at_next_lock();
        let kept = listed().remove(0).path.unwrap();
        assert!(started.borrow().is_some());
        assert_eq!(listed().len(), 1, "the file is missing from the history");
        drop(started);

        // A damaged one can be removed right after it was listed.
        std::fs::write(kept.with_file_name(RECORD), "{").unwrap();
        let started = Starting::at_next_lock();
        let id = listed().remove(0).remove.unwrap();
        assert!(started.borrow().is_some());
        editor.remove_recovery(data.path(), &id).unwrap();
        assert!(!kept.exists());
    }

    /// Reads the history on another thread while this one holds the next folder it locks.
    fn read_at_next_lock(data: &Path) -> Rc<RefCell<Option<thread::JoinHandle<usize>>>> {
        let reading = Rc::new(RefCell::new(None));
        let slot = Rc::clone(&reading);
        let data = data.to_owned();
        WHILE_LOCKED.set(Some(Box::new(move || {
            let (done, finished) = std::sync::mpsc::channel();
            slot.replace(Some(thread::spawn(move || {
                let found = Store::read(&data).unwrap().entries.len();
                let _ = done.send(());
                found
            })));
            // Either it does not wait and has finished, or it waits for this folder.
            let _ = finished.recv_timeout(Duration::from_millis(500));
        })));
        reading
    }

    #[test]
    fn unfamiliar_recovery_records_survive_automatic_pruning() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let path = root.path().canonicalize().unwrap();
        std::fs::write(path.join("file.txt"), "original").unwrap();
        let root = Root::fixture(&path);
        let version = crate::editor::read(root, "file.txt").unwrap().version;
        let editor = Editor::default();
        editor
            .save(data.path(), root, "file.txt", &version, "saved")
            .unwrap();
        let kept = editor.recoveries(data.path()).unwrap().entries.remove(0);
        let previous = kept.path.unwrap();
        let record = previous.with_file_name(RECORD);
        let mut json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&record).unwrap()).unwrap();
        json["format"] = 2.into();
        std::fs::write(&record, serde_json::to_vec(&json).unwrap()).unwrap();
        let checkout = crate::held_folder::open(&path).unwrap();
        let store = Store::for_save(&Store::location(data.path(), false), &checkout).unwrap();
        store.sweep(SystemTime::now() + AGE_LIMIT, true).unwrap();
        assert_eq!(std::fs::read_to_string(previous).unwrap(), "original");
    }

    #[test]
    fn a_read_misses_nothing_while_another_goes_through_the_history() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        std::fs::write(root.join("file.txt"), "first").unwrap();
        let editor = Editor::default();
        let place = Root::fixture(&root);
        let save = |text| {
            let version = crate::editor::read(place, "file.txt").unwrap().version;
            editor
                .save(data.path(), place, "file.txt", &version, text)
                .unwrap()
        };
        let found = |reading: Rc<RefCell<Option<thread::JoinHandle<usize>>>>| {
            reading.take().expect("nothing was locked").join().unwrap()
        };
        save("second");
        let kept = editor.recoveries(data.path()).unwrap().entries.remove(0);
        let kept = kept.path.unwrap();

        // The next save looks through the history first.
        let reading = read_at_next_lock(data.path());
        save("third");
        assert!(found(reading) >= 1, "the save hides a file");

        let reading = read_at_next_lock(data.path());
        editor.recoveries(data.path()).unwrap();
        assert_eq!(found(reading), 2, "another read hides a file");

        // A late write to a file that was replaced on another volume is copied every second.
        let folder = crate::held_folder::open(kept.parent().unwrap()).unwrap();
        let mut watch = Watch::new(File::open(&kept).unwrap(), folder, String::new());
        let reading = read_at_next_lock(data.path());
        watch.refresh();
        assert_eq!(found(reading), 2, "the watch hides a file");
    }

    #[test]
    fn enforces_recovery_limits_and_reports_a_late_write_that_outgrows_them() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let path = root.join("file.txt");
        std::fs::write(&path, "first").unwrap();
        let editor = Editor::default();
        let save = |text: &str| {
            let root = Root::fixture(&root);
            let version = crate::editor::read(root, "file.txt").unwrap().version;
            editor
                .save(data.path(), root, "file.txt", &version, text)
                .unwrap();
        };
        for n in 0..COUNT_LIMIT + 2 {
            save(&format!("draft {n}"));
        }
        let history = Store::read(data.path()).unwrap().entries;
        assert_eq!(
            history.iter().filter(|entry| entry.path.is_some()).count(),
            COUNT_LIMIT
        );
        assert!(
            history
                .iter()
                .any(|entry| entry.path.is_none()
                    && entry.original.as_deref() == Some(path.as_path()))
        );
        let previous = history.first().unwrap().path.as_ref().unwrap();
        let outside = std::fs::OpenOptions::new()
            .write(true)
            .open(previous)
            .unwrap();
        outside.set_len(BYTE_LIMIT + 1).unwrap();
        // Windows cannot prune a file that is held open. It stays, nothing else goes in its
        // place, and the first look after it was let go removes it.
        #[cfg(windows)]
        {
            let held = Store::read(data.path()).unwrap().entries;
            assert!(previous.exists());
            assert_eq!(
                held.iter().filter(|entry| entry.path.is_some()).count(),
                COUNT_LIMIT
            );
            drop(outside);
        }
        let history = Store::read(data.path()).unwrap().entries;
        assert!(history
            .iter()
            .any(|entry| entry.removed && entry.path.is_none()));
        assert!(!previous.exists());
        assert_eq!(
            history.iter().filter(|entry| entry.path.is_some()).count(),
            COUNT_LIMIT - 1
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "draft 17");
        assert!(Store::read(data.path())
            .unwrap()
            .entries
            .iter()
            .any(|entry| entry.removed));

        let base = crate::held_folder::open(data.path()).unwrap();
        let store = Store::open_at(data.path().join(FOLDER), &base, OsStr::new(FOLDER)).unwrap();
        assert!(store
            .sweep(SystemTime::now() + AGE_LIMIT, true)
            .unwrap()
            .iter()
            .all(|entry| entry.path.is_none()));
    }

    /// A save of "new" over "old" that stopped after its first rename: the file is in the stage.
    fn stopped_save(data: &Path, root: &Path, protect: bool) -> (Store, PathBuf) {
        let checkout = crate::held_folder::open(root).unwrap();
        let store = Store::for_save(&Store::location(data, false), &checkout).unwrap();
        let path = root.join("file.txt");
        std::fs::write(&path, "old").unwrap();
        let mut stage = store.stage(protect).unwrap();
        std::fs::write(store.path.join(&stage.name).join(PREVIOUS), "new").unwrap();
        let old = entry_identity(&checkout, "file.txt").unwrap();
        let new = stage.previous_identity().unwrap();
        stage
            .record(&path, String::new(), new, String::new(), Some(old), None)
            .unwrap();
        stage.keep();
        let folder = store.path.join(&stage.name);
        held_folder::rename(&checkout, "file.txt", &stage.dir, DISPLACED).unwrap();
        drop(stage.lock.take());
        std::mem::forget(stage);
        (store, folder)
    }

    #[test]
    fn a_save_that_stopped_gives_the_file_back_and_keeps_the_new_text() {
        for unverified in [false, true] {
            let data = tempfile::tempdir().unwrap();
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (_store, folder) = stopped_save(data.path(), &root, true);
            let old =
                entry_identity(&crate::held_folder::open(&folder).unwrap(), DISPLACED).unwrap();
            if unverified {
                std::fs::rename(folder.join(RECORD), folder.join(UNVERIFIED_RECORD)).unwrap();
            }

            let history = Store::read(data.path()).unwrap();

            let checkout = crate::held_folder::open(&root).unwrap();
            assert_eq!(entry_identity(&checkout, "file.txt").unwrap(), old);
            assert_eq!(
                std::fs::read_to_string(root.join("file.txt")).unwrap(),
                "old"
            );
            assert!(!folder.join(DISPLACED).exists());
            assert_eq!(
                std::fs::read_to_string(folder.join(PREVIOUS)).unwrap(),
                "new"
            );
            assert_eq!(history.entries.len(), 1);
        }
    }

    #[test]
    fn a_stage_whose_name_another_file_took_is_shown_and_never_pruned() {
        for protect in [true, false] {
            let data = tempfile::tempdir().unwrap();
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (store, folder) = stopped_save(data.path(), &root, protect);
            std::fs::write(root.join("file.txt"), "theirs").unwrap();

            let entries = store
                .sweep(SystemTime::now() + AGE_LIMIT * 2, true)
                .unwrap();

            let at = |path: PathBuf| std::fs::read_to_string(path).unwrap();
            assert_eq!(at(root.join("file.txt")), "theirs");
            assert_eq!(at(folder.join(DISPLACED)), "old");
            assert_eq!(at(folder.join(PREVIOUS)), "new");
            assert!(folder.join(RECORD).exists());
            assert_eq!(entries.len(), 2);
            assert!(entries.iter().all(|entry| entry.remove.is_none()));
            let shown: Vec<_> = entries
                .iter()
                .map(|entry| {
                    let id = entry.preview.as_deref().unwrap();
                    Store::preview(data.path(), id).unwrap().0.text
                })
                .collect();
            assert_eq!(shown, ["old", "new"]);

            // Neither is a save that is given up allowed to clear the stage.
            let dir = crate::held_folder::open(&folder).unwrap();
            assert!(remove(&store.dir, folder.file_name().unwrap(), &dir).is_err());
            assert_eq!(at(folder.join(PREVIOUS)), "new");
        }
    }

    #[test]
    fn late_writes_preserve_an_independently_edited_recovery_copy() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let checkout = crate::held_folder::open(root.path()).unwrap();
        let store = Store::for_save(&Store::location(data.path(), false), &checkout).unwrap();
        let path = root.path().join("old.txt");
        std::fs::write(&path, "initial").unwrap();
        let source = snapshot(&checkout, "old.txt").unwrap();
        let baseline = fingerprint(&source).unwrap();
        let mut stage = store.stage(true).unwrap();
        let copy = copy_version(&stage.dir, &source, &baseline).unwrap();
        stage
            .record(&path, copy, (0, 0), String::new(), None, None)
            .unwrap();
        stage.keep();
        let previous = store.path.join(stage.name.to_str().unwrap()).join(PREVIOUS);
        let mut watch = Watch::new(source.file, stage.dir.try_clone().unwrap(), baseline);
        drop(stage);

        std::fs::write(&previous, "recovery edit").unwrap();
        std::fs::write(&path, "late write").unwrap();
        watch.refresh();
        assert_eq!(std::fs::read_to_string(previous).unwrap(), "recovery edit");
        let history = store.sweep(SystemTime::now(), true).unwrap();
        assert!(history.iter().any(|entry| entry
            .path
            .as_ref()
            .is_some_and(|path| { std::fs::read_to_string(path).unwrap() == "late write" })));
    }

    #[test]
    fn keeps_the_verified_copy_if_the_source_changes_before_the_next_copy_finishes() {
        let source = tempfile::tempdir().unwrap();
        let backup = tempfile::tempdir().unwrap();
        let path = source.path().join("old.txt");
        std::fs::write(&path, "initial text").unwrap();
        std::fs::write(backup.path().join(PREVIOUS), "verified copy").unwrap();
        let source =
            snapshot(&crate::held_folder::open(source.path()).unwrap(), "old.txt").unwrap();
        let baseline = fingerprint(&source).unwrap();
        std::fs::write(path, "changed outside Mossband").unwrap();
        let backup_dir = crate::held_folder::open(backup.path()).unwrap();
        let error = copy_version(&backup_dir, &source, &baseline).unwrap_err();
        assert_eq!(error.code, Code::FileChanged);
        assert_eq!(
            std::fs::read_to_string(backup.path().join(PREVIOUS)).unwrap(),
            "verified copy",
        );
        assert!(!backup.path().join("pending").exists());
    }

    #[test]
    fn a_failed_copy_cannot_delete_a_foreign_pending_file() {
        let root = tempfile::tempdir().unwrap();
        let dir = crate::held_folder::open(root.path()).unwrap();
        std::fs::write(root.path().join("old.txt"), "initial").unwrap();
        let source = snapshot(&dir, "old.txt").unwrap();
        let pending = root.path().join("pending");
        std::fs::write(&pending, "other work").unwrap();
        assert!(copy_version(&dir, &source, &fingerprint(&source).unwrap()).is_err());
        assert_eq!(std::fs::read_to_string(pending).unwrap(), "other work");
    }

    #[test]
    fn skips_active_stages_and_isolates_a_corrupt_record() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let checkout = crate::held_folder::open(root.path()).unwrap();
        let store = Store::for_save(&Store::location(data.path(), false), &checkout).unwrap();
        let mut stage = store.stage(true).unwrap();
        let folder = store.path.join(stage.name.to_str().unwrap());
        std::fs::write(folder.join("pending"), "copy in progress").unwrap();
        assert!(store
            .sweep(SystemTime::now() + AGE_LIMIT, true)
            .unwrap()
            .is_empty());
        assert!(folder.join("pending").is_file());
        stage.keep();
        drop(stage);

        std::fs::write(folder.join(PREVIOUS), "unlisted recovery").unwrap();
        std::fs::write(folder.join(RECORD), "damaged record").unwrap();
        let source = root.path().join("file.txt");
        std::fs::write(&source, "original").unwrap();
        let path = root.path().canonicalize().unwrap();
        let root = Root::fixture(&path);
        let version = crate::editor::read(root, "file.txt").unwrap().version;
        let editor = Editor::default();
        editor
            .save(data.path(), root, "file.txt", &version, "draft")
            .unwrap();
        let history = store.sweep(SystemTime::now() + AGE_LIMIT, true).unwrap();
        let rescued = history
            .iter()
            .find_map(|entry| entry.path.as_ref())
            .unwrap();
        assert_eq!(rescued, &folder.join(PREVIOUS));
        assert_eq!(
            std::fs::read_to_string(folder.join(PREVIOUS)).unwrap(),
            "unlisted recovery"
        );
        assert_eq!(std::fs::read_to_string(source).unwrap(), "draft");
        let id = history
            .iter()
            .find_map(|entry| entry.remove.as_deref())
            .unwrap();
        assert!(Store::remove_protected(data.path(), "unlisted").is_err());
        std::fs::remove_file(folder.join(RECORD)).unwrap();
        std::fs::create_dir(folder.join(RECORD)).unwrap();
        Store::remove_protected(data.path(), id).unwrap();
        assert!(!folder.join(PREVIOUS).exists());
    }

    #[test]
    fn refuses_an_archive_inside_an_enclosing_checkout() {
        let outer = tempfile::tempdir().unwrap();
        assert!(std::process::Command::new("git")
            .args(["init", "-q", "--template="])
            .arg(outer.path())
            .status()
            .unwrap()
            .success());
        let data = outer.path().join("app");
        let checkout = outer.path().join("inner");
        std::fs::create_dir(&data).unwrap();
        std::fs::create_dir(&checkout).unwrap();
        let root = crate::held_folder::open(&checkout).unwrap();
        assert!(Store::for_save(&Store::location(&data, false), &root).is_err());
        assert!(std::fs::read_dir(data).unwrap().next().is_none());
    }

    #[test]
    fn refuses_to_stage_inside_the_checkout() {
        let root = tempfile::tempdir().unwrap();
        let checkout = crate::held_folder::open(root.path()).unwrap();
        assert!(
            matches!(Store::for_save(&root.path().join(FOLDER), &checkout), Err(error) if error.code == Code::RecoveryUnavailable)
        );
        assert!(!root.path().join(FOLDER).exists());
        assert_eq!(
            Fault::from(crate::test_support::disk_full()).code,
            Code::DiskFull
        );
    }
}
