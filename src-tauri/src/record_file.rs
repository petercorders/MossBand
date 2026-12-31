//! The small JSON records in the app data: the registered projects, the conversations to go on with
//! and the notification settings.
//!
//! Each says in which format it is written. A list says it in every entry and an object in itself,
//! because the versions from before formats had numbers skip a field they do not know, and would
//! take anything around the record for damage. What they write has no number.

use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fmt, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};
use tempfile::NamedTempFile;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
pub mod windows;
#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

/// Goes up when a version that does not know the change would lose something by writing the record.
const FORMAT: u64 = 1;
const FIELD: &str = "format";
/// How many backups are kept of each record and of each of the two series below.
const BACKUPS: usize = 3;
/// What a record was before its format changed, to go back to an earlier version with.
const BEFORE: &str = "backup";
/// The list of projects as it was last saved. Never counted together with the others.
const SAVED: &str = "saved";
const EMPTY_STAGE: &str = ".record-empty-";
const LIMIT: u64 = 16 * 1024 * 1024;

pub struct Record<T> {
    pub content: T,
    pub missing: bool,
    format: Option<u64>,
}

impl<T> Record<T> {
    /// Written by a later version of Mossband. It may be used and not be replaced.
    pub fn newer(&self) -> bool {
        self.format > Some(FORMAT)
    }
}

#[derive(Debug)]
struct Newer;

impl fmt::Display for Newer {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("a newer version wrote this record")
    }
}

impl std::error::Error for Newer {}

/// Whether a record could not be read or replaced because a later version wrote it.
pub fn is_newer(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|error| error.is::<Newer>())
}

fn invalid(error: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error)
}

/// A record that is not there is empty. One that is damaged is `InvalidData`.
pub fn read<T: Default + DeserializeOwned>(path: &Path) -> io::Result<Record<T>> {
    match load(path)? {
        Some(bytes) => parse(&bytes),
        None => Ok(Record {
            content: T::default(),
            missing: true,
            format: Some(FORMAT),
        }),
    }
}

/// What is in the file, or nothing when it is not there. Of one that is too large for a record it
/// is one byte more than the limit. A failure says nothing about the content.
fn load(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = match system::open_record(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("record is not a regular file"));
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

fn parse<T: DeserializeOwned>(bytes: &[u8]) -> io::Result<Record<T>> {
    if bytes.len() as u64 > LIMIT {
        return Err(invalid("record file reached its size limit"));
    }
    let format = match serde_json::from_slice(bytes).map_err(invalid)? {
        // An empty list has nothing to lose in any format.
        Value::Array(entries) => entries.iter().map(format_of).max().unwrap_or(Some(FORMAT)),
        record => format_of(&record),
    };
    match serde_json::from_slice(bytes) {
        Ok(content) => Ok(Record {
            content,
            format,
            missing: false,
        }),
        Err(_) if format > Some(FORMAT) => Err(io::Error::other(Newer)),
        Err(error) => Err(invalid(error)),
    }
}

fn format_of(value: &Value) -> Option<u64> {
    value.get(FIELD)?.as_u64()
}

/// Like `read`, to change the record. Whatever is damaged is left out, and `store` keeps it.
pub fn read_for_update<T: Default + DeserializeOwned>(path: &Path) -> io::Result<T> {
    match read(path) {
        Err(error) if error.kind() == io::ErrorKind::InvalidData => Ok(T::default()),
        record => record.map(|record| record.content),
    }
}

/// Replaces a record as a whole or not at all. One of a later version stays, and one that is damaged
/// or of an earlier format is kept under another name.
pub fn store<T: Default + DeserializeOwned + Serialize>(path: &Path, record: &T) -> io::Result<()> {
    let data = folder(path)?;
    let file = written(data, record)?;
    preserve_current::<T>(data, path)?;
    reached("kept");
    system::replace_with(file, path)?;
    reached("published");
    system::sync_folder(data)
}

/// Publish the empty list and its recovery boundary with the same rename. A staged source
/// still on disk means that a prepared boundary did not take effect.
pub fn clear_list<T: DeserializeOwned + Serialize>(path: &Path) -> io::Result<()> {
    clear_with::<T>(path, (|| {}, || {}))
}

fn clear_with<T: DeserializeOwned + Serialize>(
    path: &Path,
    (before_publish, after_publish): (impl FnOnce(), impl FnOnce()),
) -> io::Result<()> {
    let data = folder(path)?;
    let mut stage = tempfile::Builder::new()
        .prefix(EMPTY_STAGE)
        .tempfile_in(data)?;
    stage.write_all(b"[]")?;
    stage.as_file().sync_all()?;
    let saved = backups(data, path, SAVED)?;
    let previous = read_boundary(data, path, &saved)?;
    let saved_number = next(&[saved
        .last()
        .copied()
        .unwrap_or(0)
        .max(previous.map_or(0, |previous| previous.saved))])?;
    let empty_backup = written(data, &Vec::<T>::new())?;
    preserve_current::<Vec<T>>(data, path)?;
    // prepare may have put the primary into the old-format series just now.
    let before = backups(data, path, BEFORE)?
        .last()
        .copied()
        .unwrap_or(0)
        .max(previous.and_then(|previous| previous.before).unwrap_or(0));
    let next = Boundary {
        before: Some(before),
        saved: saved_number,
    };
    let staged = stage
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| invalid("empty project list has no file name"))?
        .to_owned();
    let mark = Clearing {
        previous,
        next,
        staged,
    };
    let mut journal = NamedTempFile::new_in(data)?;
    serde_json::to_writer(&mut journal, &mark)?;
    journal.as_file().sync_all()?;
    let (_, stage) = stage.keep()?;
    system::replace_with(journal, &boundary_path(data, path)?)?;
    system::sync_folder(data)?;
    before_publish();
    system::rename(stage, path)?;
    system::sync_folder(data)?;
    after_publish();

    // Older versions use the same JSON list backups. The journal is already committed even
    // if the app stops before this redundant empty copy reaches its compatibility name.
    if system::place_new(empty_backup, &backup_path(data, path, SAVED, saved_number)?).is_ok() {
        system::sync_folder(data)?;
        trim_saved(data, path, saved, saved_number, true)?;
    }
    Ok(())
}

fn preserve_current<T: Default + DeserializeOwned>(data: &Path, path: &Path) -> io::Result<()> {
    // Only now, so that a full disk does not fill the backups with one and the same record.
    match read::<T>(path) {
        Ok(record) if record.newer() => return Err(io::Error::other(Newer)),
        Ok(record) if record.format == Some(FORMAT) => {}
        Ok(_) => back_up(data, path)?,
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
            preserve(data, path)?;
        }
        Err(error) => return Err(error),
    }
    Ok(())
}

fn folder(path: &Path) -> io::Result<&Path> {
    Ok(path.parent().ok_or(io::ErrorKind::NotFound)?)
}

/// The record in this format, on the disk and ready to take the place of another.
fn written(data: &Path, record: &impl Serialize) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(data)?;
    file.write_all(&encoded(record)?)?;
    reached("written");
    file.as_file().sync_all()?;
    reached("synced");
    Ok(file)
}

fn encoded(record: &impl Serialize) -> io::Result<Vec<u8>> {
    let mut value = serde_json::to_value(record)?;
    let entries = match &mut value {
        Value::Array(entries) => entries.as_mut_slice(),
        one => std::slice::from_mut(one),
    };
    for entry in entries.iter_mut().filter_map(Value::as_object_mut) {
        entry.insert(FIELD.into(), FORMAT.into());
    }
    let bytes = serde_json::to_vec_pretty(&value)?;
    if bytes.len() as u64 > LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "record file reached its size limit",
        ));
    }
    Ok(bytes)
}

/// Keeps a copy of the list as it is on the disk, to restore when that is damaged. It is no link,
/// which would be damaged together with the list.
pub fn keep<T: DeserializeOwned + Serialize>(path: &Path) -> io::Result<()> {
    let record = read::<Vec<T>>(path)?;
    if record.newer() || record.missing {
        return Ok(());
    }
    keep_list(path, &record.content, fs::metadata(path)?.modified()?).map(|_| ())
}

fn keep_list(path: &Path, entries: &[impl Serialize], saved: SystemTime) -> io::Result<u64> {
    let data = folder(path)?;
    let numbers = backups(data, path, SAVED)?;
    let boundary = read_boundary(data, path, &numbers)?.map_or(0, |boundary| boundary.saved);
    let encoded = encoded(&entries)?;
    if let Some(&last) = numbers.last() {
        let backup = backup_path(data, path, SAVED, last)?;
        if (last > boundary || last == boundary && entries.is_empty())
            && load(&backup).ok().flatten().as_deref() == Some(encoded.as_slice())
        {
            if fs::metadata(&backup)?.modified()? != saved {
                system::set_modified(&backup, saved)?;
            }
            return Ok(last);
        }
    }
    let last = numbers.last().copied().unwrap_or(0);
    let new = if entries.is_empty() && last < boundary {
        boundary
    } else {
        next(&[last.max(boundary)])?
    };
    let file = written(data, &entries)?;
    file.as_file().set_modified(saved)?;
    system::place_new(file, &backup_path(data, path, SAVED, new)?)?;
    system::sync_folder(data)?;
    trim_saved(data, path, numbers, new, entries.is_empty())?;
    Ok(new)
}

fn trim_saved(
    data: &Path,
    path: &Path,
    mut numbers: Vec<u64>,
    new: u64,
    empty: bool,
) -> io::Result<()> {
    // The last empty list has its own place, even after another project is registered.
    let mut kept_empty = empty;
    numbers.reverse();
    numbers.retain(|&number| {
        let old = backup_path(data, path, SAVED, number).ok();
        if let Some(old) = old.filter(|old| load(old).ok().flatten().as_deref() == Some(b"[]")) {
            if kept_empty {
                let _ = fs::remove_file(old);
            }
            kept_empty = true;
            false
        } else {
            true
        }
    });
    numbers.reverse();
    if !empty {
        numbers.push(new);
    }
    forget(data, path, SAVED, &numbers)
}

#[derive(Clone, Copy, serde::Deserialize, Serialize)]
struct Boundary {
    before: Option<u64>,
    saved: u64,
}

#[derive(serde::Deserialize, Serialize)]
struct Clearing {
    previous: Option<Boundary>,
    next: Boundary,
    staged: String,
}

fn boundary_path(data: &Path, path: &Path) -> io::Result<PathBuf> {
    Ok(data.join(format!("{}-cleared.json", stem(path)?)))
}

fn read_boundary(data: &Path, path: &Path, saved: &[u64]) -> io::Result<Option<Boundary>> {
    let journal = || -> io::Result<Option<Boundary>> {
        let Some(bytes) = load(&boundary_path(data, path)?)? else {
            return Ok(None);
        };
        let clearing: Clearing = serde_json::from_slice(&bytes).map_err(invalid)?;
        let staged = Path::new(&clearing.staged);
        if !clearing.staged.starts_with(EMPTY_STAGE)
            || staged.file_name() != Some(staged.as_os_str())
        {
            return Err(invalid("invalid staged empty project list"));
        }
        match fs::symlink_metadata(data.join(staged)) {
            Ok(_) => Ok(clearing.previous),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Some(clearing.next)),
            Err(error) => Err(error),
        }
    };
    let last_empty = saved.iter().rev().copied().find(|&number| {
        backup_path(data, path, SAVED, number)
            .ok()
            .and_then(|backup| load(&backup).ok().flatten())
            .as_deref()
            == Some(b"[]")
    });
    match (journal(), last_empty) {
        (Ok(Some(boundary)), empty) if empty.is_none_or(|number| number <= boundary.saved) => {
            Ok(Some(boundary))
        }
        (_, Some(saved)) => Ok(Some(Boundary {
            before: None,
            saved,
        })),
        (journal, None) => journal,
    }
}

/// A list that is damaged, and the backup that can take its place.
pub struct Damage<T> {
    /// Names this very damage together with this very backup.
    pub stamp: String,
    pub backup: Option<Backup<T>>,
    /// How many later backups cannot be used.
    pub skipped: usize,
    pub bytes: Option<Vec<u8>>,
}

pub struct Backup<T> {
    pub entries: Vec<T>,
    /// When the list was last saved before it became the backup.
    pub saved: SystemTime,
}

/// Also checks a missing list, for which a valid backup is required.
pub fn damage<T: DeserializeOwned>(path: &Path) -> io::Result<Option<Damage<T>>> {
    let bytes = load(path)?;
    if let Some(bytes) = &bytes {
        match parse::<Vec<T>>(bytes) {
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
            _ => return Ok(None),
        }
    }
    let data = folder(path)?;
    let mut hash = Sha256::new();
    hash.update([u8::from(bytes.is_some())]);
    if let Some(bytes) = &bytes {
        hash.update(Sha256::digest(bytes));
    }
    let mut damage = Damage {
        stamp: String::new(),
        backup: None,
        skipped: 0,
        bytes,
    };
    let paths = match latest_first(data, path) {
        Ok(paths) => paths,
        Err(error) if damage.bytes.is_none() && error.kind() == io::ErrorKind::NotFound => {
            return Ok(None)
        }
        Err(error) => return Err(error),
    };
    for path in paths {
        if let Some((bytes, backup)) = usable(&path) {
            if backup.entries.is_empty() {
                if damage.bytes.is_none() {
                    return Ok(None);
                }
                damage.skipped += 1;
                continue;
            }
            hash.update(path.as_os_str().as_encoded_bytes());
            hash.update(Sha256::digest(bytes));
            damage.backup = Some(backup);
            break;
        }
        damage.skipped += 1;
    }
    if damage.bytes.is_none() && damage.backup.is_none() {
        return Ok(None);
    }
    damage.stamp = hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(Some(damage))
}

/// The backups of both series. Within one the number counts, whatever the clock said, and between
/// them the time at which the list was saved.
fn latest_first(data: &Path, path: &Path) -> io::Result<Vec<PathBuf>> {
    let saved_numbers = backups(data, path, SAVED)?;
    // Old versions published an empty list without marking the other series. There is
    // no reliable ordering between that list and the old-format backups.
    let (before_boundary, saved_boundary) = read_boundary(data, path, &saved_numbers)?
        .map_or((0, 0), |boundary| {
            (boundary.before.unwrap_or(u64::MAX), boundary.saved)
        });
    let series = |kind, numbers: Vec<u64>, cutoff| -> io::Result<Vec<_>> {
        numbers
            .into_iter()
            .filter(|&number| number > cutoff)
            .map(|number| {
                let path = backup_path(data, path, kind, number)?;
                let saved = fs::symlink_metadata(&path).and_then(|of| of.modified());
                Ok((saved.unwrap_or(SystemTime::UNIX_EPOCH), path))
            })
            .collect()
    };
    let mut saved = series(SAVED, saved_numbers, saved_boundary)?;
    let mut before = series(BEFORE, backups(data, path, BEFORE)?, before_boundary)?;
    let mut all = Vec::new();
    loop {
        // Nothing is before any time.
        let time = |series: &[(SystemTime, PathBuf)]| series.last().map(|(saved, _)| *saved);
        let from = if time(&before) > time(&saved) {
            &mut before
        } else {
            &mut saved
        };
        match from.pop() {
            Some((_, path)) => all.push(path),
            None => return Ok(all),
        }
    }
}

/// A list of a later version would lose something in this format.
fn usable<T: DeserializeOwned>(path: &Path) -> Option<(Vec<u8>, Backup<T>)> {
    let bytes = load(path).ok()??;
    let record = parse::<Vec<T>>(&bytes).ok()?;
    if record.newer() {
        return None;
    }
    let backup = Backup {
        entries: record.content,
        saved: fs::metadata(path).ok()?.modified().ok()?,
    };
    Some((bytes, backup))
}

pub enum Restored {
    Missing,
    Damaged(PathBuf),
}

/// Restores the list the user saw. No result means that list can no longer be restored.
pub fn restore<T: DeserializeOwned + Serialize>(
    path: &Path,
    stamp: &str,
) -> io::Result<Option<Restored>> {
    let Some(damage) = damage::<T>(path)?.filter(|damage| damage.stamp == stamp) else {
        return Ok(None);
    };
    let Some(backup) = damage.backup else {
        return Ok(None);
    };
    let data = folder(path)?;
    let file = written(data, &backup.entries)?;
    if let Some(bytes) = damage.bytes {
        let kept = preserve(data, path)?;
        return Ok(replace(file, path, &kept, &bytes)?.then_some(Restored::Damaged(kept)));
    }
    match system::place_new(file, path) {
        Ok(()) => {
            let _ = system::sync_folder(data);
            Ok(Some(Restored::Missing))
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        Err(error) => Err(error),
    }
}

/// Replaces the list only while it is the file that was kept, with the content that was judged.
/// Another program does not wait for our lock.
fn replace(file: NamedTempFile, path: &Path, kept: &Path, judged: &[u8]) -> io::Result<bool> {
    if load(kept)?.as_deref() != Some(judged) || system::identity(path) != system::identity(kept) {
        return Ok(false);
    }
    system::replace_with(file, path)?;
    // The list is back. If this is lost with the power, the damaged one is there to restore again.
    let _ = system::sync_folder(folder(path)?);
    Ok(true)
}

/// The new backup has the highest number, whatever the clock says.
fn back_up(data: &Path, path: &Path) -> io::Result<()> {
    let mut numbers = backups(data, path, BEFORE)?;
    let boundary = read_boundary(data, path, &backups(data, path, SAVED)?)?
        .and_then(|boundary| boundary.before)
        .unwrap_or(0);
    let new = next(&[numbers.last().copied().unwrap_or(0).max(boundary)])?;
    numbers.push(new);
    system::link(path, backup_path(data, path, BEFORE, new)?)?;
    system::sync_folder(data)?;
    forget(data, path, BEFORE, &numbers)
}

fn next(numbers: &[u64]) -> io::Result<u64> {
    let last = numbers.last().copied().unwrap_or(0);
    last.checked_add(1)
        .ok_or_else(|| io::Error::other("no number is left for a backup"))
}

fn forget(data: &Path, path: &Path, kind: &str, numbers: &[u64]) -> io::Result<()> {
    for &old in numbers.iter().rev().skip(BACKUPS) {
        let _ = fs::remove_file(backup_path(data, path, kind, old)?);
    }
    Ok(())
}

/// The numbers of the backups that are there, the oldest first.
fn backups(data: &Path, path: &Path, kind: &str) -> io::Result<Vec<u64>> {
    let prefix = format!("{}-{kind}-", stem(path)?);
    let mut numbers = Vec::new();
    for entry in fs::read_dir(data)? {
        let name = entry?.file_name();
        if let Some(number) = name
            .to_str()
            .and_then(|name| name.strip_prefix(&prefix))
            .and_then(|number| number.strip_suffix(".json"))
            .and_then(|number| number.parse::<u64>().ok())
        {
            numbers.push(number);
        }
    }
    numbers.sort_unstable();
    Ok(numbers)
}

fn backup_path(data: &Path, path: &Path, kind: &str, number: u64) -> io::Result<PathBuf> {
    Ok(data.join(format!("{}-{kind}-{number}.json", stem(path)?)))
}

/// Keep the exact record under a private name before allowing a new file to replace it.
fn preserve(data: &Path, path: &Path) -> io::Result<PathBuf> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(invalid("record is not a regular file"));
    }
    let saved = tempfile::Builder::new()
        .prefix(&format!("{}-damaged-", stem(path)?))
        .tempdir_in(data)?;
    let name = path.file_name().ok_or(io::ErrorKind::NotFound)?;
    system::link(path, saved.path().join(name))?;
    system::sync_folder(saved.path())?;
    system::sync_folder(data)?;
    Ok(saved.keep().join(name))
}

fn stem(path: &Path) -> io::Result<&str> {
    Ok(path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or(io::ErrorKind::NotFound)?)
}

/// The tests kill a process here, at each step of a save.
#[cfg(not(test))]
fn reached(_: &str) {}

#[cfg(test)]
use tests::reached;

#[cfg(test)]
pub mod published;

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };

    const STEP: &str = "MOSSBAND_RECORD_STEP";

    /// Ends this process when it is the one that was started to end at this step.
    pub(super) fn reached(step: &str) {
        if std::env::var(STEP).as_deref() == Ok(step) {
            end_now();
        }
    }

    /// Ends the process as a kill does: nothing of it runs afterwards.
    pub(super) fn end_now() {
        #[cfg(unix)]
        // SAFETY: the signal goes to this process.
        unsafe {
            libc::kill(libc::getpid(), libc::SIGKILL);
        }
        #[cfg(windows)]
        // SAFETY: the handle of this process is always open.
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(
                windows_sys::Win32::System::Threading::GetCurrentProcess(),
                9,
            );
        }
        panic!("the process should have ended");
    }

    pub(super) fn ended_by_end_now(status: std::process::ExitStatus) -> bool {
        #[cfg(unix)]
        return std::os::unix::process::ExitStatusExt::signal(&status) == Some(libc::SIGKILL);
        #[cfg(windows)]
        return status.code() == Some(9);
    }

    const TASK: &str = "MOSSBAND_RECORD_TASK";
    const DATA: &str = "MOSSBAND_RECORD_DATA";

    /// A list long enough to be cut short.
    fn list(name: &str) -> Vec<Value> {
        let entry = serde_json::json!({ "name": name, "filler": "x".repeat(200) });
        vec![entry; 1000]
    }

    /// A list that broke off, long enough to be cut short itself.
    fn damaged(turn: usize) -> Vec<u8> {
        format!("[{{\"turn\": {turn}, \"filler\": \"{}", "x".repeat(100_000)).into_bytes()
    }

    /// What is in the damaged lists that were kept.
    fn kept(data: &Path) -> Vec<Vec<u8>> {
        published::names(data, "projects-damaged-")
            .iter()
            // One that was being kept when the app was killed may be empty.
            .filter_map(|name| fs::read(data.join(name).join("projects.json")).ok())
            .collect()
    }

    /// Everything in the folder: names and content.
    fn everything(data: &Path) -> Vec<(String, Option<Vec<u8>>)> {
        let mut names = published::names(data, "");
        names.sort();
        let read = |name: String| (name.clone(), fs::read(data.join(name)).ok());
        names.into_iter().map(read).collect()
    }

    fn child(task: &str, data: &Path) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "record_file::tests::what_a_child_does"])
            .env(TASK, task)
            .env(DATA, data)
            .stdout(Stdio::null());
        command
    }

    /// Does nothing by itself. The tests below run it in a process of its own.
    #[test]
    fn what_a_child_does() {
        let Ok(task) = std::env::var(TASK) else {
            return;
        };
        let path = Path::new(&std::env::var_os(DATA).unwrap()).join("projects.json");
        match task.as_str() {
            // Goes back and forth between the public version and this one until it is killed.
            "alternate" => loop {
                published::store(&path, &list("old")).unwrap();
                store(&path, &list("new")).unwrap();
            },
            // Saves once, and ends at the step it was given.
            "once" => store(&path, &list("new")).unwrap(),
            // Runs out of room halfway through the file.
            #[cfg(unix)]
            "full" => {
                let half = libc::rlimit {
                    rlim_cur: 100_000,
                    rlim_max: 100_000,
                };
                // SAFETY: only this process gets the limit, and without the signal the write fails.
                unsafe {
                    libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
                    assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &half), 0);
                }
                if let Some(damage) = damage::<Value>(&path).unwrap() {
                    // Without a backup it does not even try.
                    let failed = restore::<Value>(&path, &damage.stamp).is_err();
                    assert_eq!(failed, damage.backup.is_some());
                }
                store(&path, &list("new")).unwrap_err();
                keep::<Value>(&path).unwrap_err();
            }
            // Saves one list after the other until it is killed.
            "save" => {
                let mut turn = 0;
                loop {
                    turn += 1;
                    store(&path, &list(&turn.to_string())).unwrap();
                    keep::<Value>(&path).unwrap();
                }
            }
            // Damages the list and restores it until it is killed. `turn` names the last damage that
            // was on the disk before its restore began.
            "restore" => {
                let mut turn = 0;
                loop {
                    let mut file = NamedTempFile::new_in(path.parent().unwrap()).unwrap();
                    file.write_all(&damaged(turn)).unwrap();
                    file.persist(&path).unwrap();
                    fs::write(path.with_file_name("turn"), turn.to_string()).unwrap();
                    let stamp = damage::<Value>(&path).unwrap().unwrap().stamp;
                    restore::<Value>(&path, &stamp).unwrap().unwrap();
                    turn += 1;
                }
            }
            other => panic!("{other}"),
        }
    }

    #[test]
    fn a_killed_save_leaves_the_old_or_the_new_record_whole() {
        for round in 0..20 {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path();
            let path = data.join("projects.json");
            let mut running = child("alternate", data).spawn().unwrap();
            let begun = Instant::now();
            while published::names(data, "projects-backup-").is_empty() {
                if begun.elapsed() > Duration::from_secs(10) {
                    running.kill().unwrap();
                    panic!("nothing was backed up");
                }
                thread::sleep(Duration::from_millis(1));
            }
            thread::sleep(Duration::from_millis(round * 3));
            running.kill().unwrap();
            running.wait().unwrap();

            let old = serde_json::to_vec_pretty(&list("old")).unwrap();
            let found = read::<Vec<Value>>(&path).unwrap();
            let name = found.content[0]["name"].clone();
            assert_eq!(found.content.len(), 1000);
            let new = found.format == Some(FORMAT);
            assert_eq!(name, if new { "new" } else { "old" });
            // Whatever moment it was, the backups are whole, and few.
            let backups = published::backups(data, "projects");
            assert!((1..=BACKUPS + 1).contains(&backups.len()));
            assert!(backups.iter().all(|(_, bytes)| *bytes == old));
            // The next save goes on from there.
            store(&path, &list("next")).unwrap();
            let next = read::<Vec<Value>>(&path).unwrap().content;
            assert_eq!(next[0]["name"], "next");
            assert!(published::backups(data, "projects").len() <= BACKUPS + 1);
        }
    }

    #[test]
    fn a_save_killed_at_each_step_leaves_a_whole_record() {
        for step in ["written", "synced", "kept", "published"] {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path();
            let path = path_of(data);
            published::store(&path, &list("old")).unwrap();
            let status = child("once", data).env(STEP, step).status().unwrap();
            assert!(ended_by_end_now(status), "{step}");

            let found = read::<Vec<Value>>(&path).unwrap();
            let expected = if step == "published" { "new" } else { "old" };
            assert_eq!(found.content.len(), 1000, "{step}");
            assert_eq!(found.content[0]["name"], expected, "{step}");
            // What was there is kept before it is replaced.
            let kept = usize::from(matches!(step, "kept" | "published"));
            let old = serde_json::to_vec_pretty(&list("old")).unwrap();
            let backups = published::backups(data, "projects");
            assert_eq!(backups.len(), kept, "{step}");
            assert!(backups.iter().all(|(_, bytes)| *bytes == old), "{step}");
            store(&path, &list("next")).unwrap();
            let next = read::<Vec<Value>>(&path).unwrap().content;
            assert_eq!(next[0]["name"], "next", "{step}");
        }
    }

    #[test]
    fn a_killed_save_leaves_the_last_list_or_the_one_before_it_to_restore() {
        for round in 0..20 {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path();
            let path = path_of(data);
            published::store(&path, &list("0")).unwrap();
            let mut running = child("save", data).spawn().unwrap();
            let begun = Instant::now();
            while published::names(data, "projects-saved-").is_empty() {
                if begun.elapsed() > Duration::from_secs(10) {
                    running.kill().unwrap();
                    panic!("nothing was kept");
                }
                thread::sleep(Duration::from_millis(1));
            }
            thread::sleep(Duration::from_millis(round * 5));
            running.kill().unwrap();
            running.wait().unwrap();

            let turn = |entry: &Value| entry["name"].as_str().unwrap().parse::<u64>().unwrap();
            let now = turn(&read::<Vec<Value>>(&path).unwrap().content[0]);
            assert!(published::names(data, "projects-saved-").len() <= BACKUPS + 1);
            assert_eq!(published::backups(data, "projects").len(), 1);
            fs::write(&path, "[{").unwrap();
            let found = damage::<Value>(&path).unwrap().unwrap();
            let backup = found.backup.unwrap().entries;
            assert_eq!((found.skipped, backup.len()), (0, 1000));
            assert!((now - 1..=now).contains(&turn(&backup[0])));
        }
    }

    #[test]
    fn saved_lists_are_few_and_push_out_no_backup_of_an_earlier_format() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        let save = |name: &str| {
            store(&path, &one(name)).unwrap();
            keep::<Value>(&path).unwrap();
        };
        for turn in 0..3 {
            published::store(&path, &one(&format!("before {turn}"))).unwrap();
            save(&format!("after {turn}"));
        }
        let before = published::backups(data, "projects");
        assert_eq!(before.len(), 3);
        for turn in 0..12 {
            save(&format!("turn {turn}"));
            // The same list again is no other backup.
            save(&format!("turn {turn}"));
        }
        assert_eq!(published::backups(data, "projects"), before);
        let mut names = published::names(data, "projects-saved-");
        names.sort();
        assert_eq!(
            names,
            [13, 14, 15].map(|number| format!("projects-saved-{number}.json"))
        );

        // Nothing takes the place of a list that can be used.
        let healthy = fs::read(&path).unwrap();
        let kept = everything(data);
        for useless in ["", "[{", r#"[{"name":"later","format":2}]"#] {
            fs::write(&path, useless).unwrap();
            let _ = keep::<Value>(&path);
            fs::write(&path, &healthy).unwrap();
            assert_eq!(everything(data), kept, "{useless}");
        }
        // One that is damaged itself is made again.
        fs::write(data.join("projects-saved-15.json"), "[{").unwrap();
        keep::<Value>(&path).unwrap();
        fs::write(&path, "[{").unwrap();
        let found = damage::<Value>(&path).unwrap().unwrap();
        assert_eq!(found.backup.unwrap().entries[0]["name"], "turn 11");
    }

    #[test]
    fn the_list_that_was_saved_last_is_restored_whichever_backup_has_it() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        fs::write(&path, "[{").unwrap();
        let backup = |name: &str, second: u64, content: &str| {
            let path = data.join(name);
            fs::write(&path, content).unwrap();
            let time = SystemTime::UNIX_EPOCH + Duration::from_secs(second);
            system::set_modified(&path, time).unwrap();
        };
        let found = || {
            let found = damage::<Value>(&path).unwrap().unwrap();
            let name = found.backup.unwrap().entries[0]["name"].clone();
            (name.as_str().unwrap().to_owned(), found.skipped)
        };
        backup("projects-saved-8.json", 10, r#"[{"name":"saved 8"}]"#);
        backup("projects-backup-1.json", 20, r#"[{"name":"backup 1"}]"#);
        assert_eq!(found(), ("backup 1".into(), 0));
        // Within one series the number counts, also after the clock was set back.
        backup("projects-saved-9.json", 30, r#"[{"name":"saved 9"}]"#);
        backup("projects-saved-10.json", 25, r#"[{"name":"saved 10"}]"#);
        assert_eq!(found(), ("saved 10".into(), 0));
        // Only what is later than the list that is shown counts as skipped.
        backup("projects-saved-10.json", 25, "[{");
        backup("projects-saved-9.json", 24, "");
        backup("projects-saved-8.json", 10, "");
        assert_eq!(found(), ("backup 1".into(), 2));
        backup("projects-backup-1.json", 5, r#"[{"name":"backup 1"}]"#);
        assert_eq!(found(), ("backup 1".into(), 3));
    }

    #[test]
    fn a_list_saved_again_later_is_later_than_the_backups_in_between() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        let at = |second| {
            let time = SystemTime::UNIX_EPOCH + Duration::from_secs(second);
            system::set_modified(&path, time).unwrap();
        };
        store(&path, &one("this")).unwrap();
        at(10);
        keep::<Value>(&path).unwrap();
        // The public version saves another, and nothing copies it before this one goes back.
        published::store(&path, &one("public")).unwrap();
        at(20);
        store(&path, &one("this")).unwrap();
        at(30);
        keep::<Value>(&path).unwrap();
        assert_eq!(published::names(data, "projects-saved-").len(), 1);
        fs::write(&path, "[{").unwrap();
        let found = damage::<Value>(&path).unwrap().unwrap();
        assert_eq!(found.backup.unwrap().entries[0]["name"], "this");
    }

    fn one(name: &str) -> Vec<Value> {
        vec![serde_json::json!({ "name": name })]
    }

    #[test]
    fn a_killed_restore_loses_neither_the_damaged_list_nor_the_backup() {
        for round in 0..20 {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path();
            let path = data.join("projects.json");
            published::store(&data.join("projects-backup-1.json"), &list("old")).unwrap();
            let backup = published::backups(data, "projects");
            let mut running = child("restore", data).spawn().unwrap();
            let begun = Instant::now();
            while !data.join("turn").exists() {
                if begun.elapsed() > Duration::from_secs(10) {
                    running.kill().unwrap();
                    panic!("nothing was damaged");
                }
                thread::sleep(Duration::from_millis(1));
            }
            thread::sleep(Duration::from_millis(round * 3));
            running.kill().unwrap();
            running.wait().unwrap();

            assert_eq!(published::backups(data, "projects"), backup);
            // It is killed between emptying and writing this small file now and then.
            if let Ok(turn) = fs::read_to_string(data.join("turn")).unwrap().parse() {
                let now = fs::read(&path).unwrap();
                assert!(now == damaged(turn) || kept(data).contains(&damaged(turn)));
            }
            // The list is whole or still damaged, and then it can be restored again.
            if let Some(found) = damage::<Value>(&path).unwrap() {
                let Restored::Damaged(kept) =
                    restore::<Value>(&path, &found.stamp).unwrap().unwrap()
                else {
                    panic!("the original was damaged");
                };
                assert_eq!(fs::read(kept).unwrap(), found.bytes.unwrap());
            }
            let list = read::<Vec<Value>>(&path).unwrap();
            assert_eq!(list.content.len(), 1000);
            assert_eq!(list.format, Some(FORMAT));
        }
    }

    #[test]
    fn another_program_never_sees_half_a_list_during_a_restore() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("projects.json");
        published::store(&data.join("projects-backup-1.json"), &list("old")).unwrap();
        fs::write(&path, damaged(0)).unwrap();
        thread::scope(|scope| {
            let restoring = scope.spawn(|| {
                for _ in 0..30 {
                    let mut file = NamedTempFile::new_in(data).unwrap();
                    file.write_all(&damaged(0)).unwrap();
                    system::replace_with(file, &path).unwrap();
                    let stamp = damage::<Value>(&path).unwrap().unwrap().stamp;
                    restore::<Value>(&path, &stamp).unwrap().unwrap();
                }
            });
            while !restoring.is_finished() {
                // Windows replaces no file that is open, so it is left alone now and then.
                if cfg!(windows) {
                    thread::sleep(Duration::from_millis(1));
                }
                let now = load(&path).unwrap().unwrap();
                assert!(
                    now == damaged(0) || parse::<Vec<Value>>(&now).unwrap().content.len() == 1000
                );
            }
        });
    }

    #[test]
    fn only_the_damage_and_the_backup_that_were_shown_are_restored() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("projects.json");
        let backup = data.join("projects-backup-1.json");
        published::store(&backup, &one("old")).unwrap();
        fs::write(&path, "[{").unwrap();
        let shown = damage::<Value>(&path).unwrap().unwrap().stamp;

        let change = |path: &Path, content: &str| {
            fs::write(path, content).unwrap();
            let before = everything(data);
            assert!(restore::<Value>(&path_of(data), &shown).unwrap().is_none());
            assert_eq!(everything(data), before, "{content}");
        };
        // Damaged in another way, whole again, and of a later version.
        change(&path, "[{\"");
        change(&path, r#"[{"name":"by hand"}]"#);
        change(&path, r#"{"format":2}"#);
        fs::write(&path, "[{").unwrap();
        change(&backup, r#"[{"name":"another"}]"#);
        // A later backup would have been shown instead.
        published::store(&backup, &one("old")).unwrap();
        change(
            &data.join("projects-backup-2.json"),
            r#"[{"name":"later"}]"#,
        );
        fs::remove_file(data.join("projects-backup-2.json")).unwrap();
        fs::remove_file(&path).unwrap();
        assert!(restore::<Value>(&path, &shown).unwrap().is_none());
        assert!(!path.exists());

        fs::write(&path, "[{").unwrap();
        let Restored::Damaged(kept) = restore::<Value>(&path, &shown).unwrap().unwrap() else {
            panic!("the original was damaged");
        };
        assert_eq!(fs::read_to_string(kept).unwrap(), "[{");
        let now = read::<Vec<Value>>(&path).unwrap();
        assert_eq!(now.content[0]["name"], "old");
        // In this format, so that the next save does not push a backup out with a copy of another.
        assert_eq!(now.format, Some(FORMAT));
        assert!(damage::<Value>(&path).unwrap().is_none());
    }

    fn path_of(data: &Path) -> PathBuf {
        data.join("projects.json")
    }

    #[test]
    fn a_list_that_changes_while_the_damaged_one_is_kept_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        let new = || written(data, &list("old")).unwrap();
        fs::write(&path, "[{").unwrap();
        let kept = preserve(data, &path).unwrap();
        // Another program puts its own file there, with whatever content, or writes into this one.
        for content in ["[]", "[{"] {
            let mut file = NamedTempFile::new_in(data).unwrap();
            file.write_all(content.as_bytes()).unwrap();
            file.persist(&path).unwrap();
            assert!(!replace(new(), &path, &kept, b"[{").unwrap());
            assert_eq!(fs::read_to_string(&path).unwrap(), content);
        }
        let kept = preserve(data, &path).unwrap();
        fs::write(&path, "[]").unwrap();
        assert!(!replace(new(), &path, &kept, b"[{").unwrap());
        fs::write(&path, "[{").unwrap();
        assert!(replace(new(), &path, &kept, b"[{").unwrap());
        assert_eq!(fs::read_to_string(&kept).unwrap(), "[{");
        assert_eq!(read::<Vec<Value>>(&path).unwrap().content.len(), 1000);
    }

    #[test]
    fn the_latest_backup_that_can_be_used_is_the_one_to_restore() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        fs::write(&path, "").unwrap();
        let found = |latest: Option<&str>, skipped| {
            let damage = damage::<Value>(&path).unwrap().unwrap();
            let name = damage
                .backup
                .map(|backup| backup.entries[0]["name"].clone());
            assert_eq!(name, latest.map(Value::from));
            assert_eq!(damage.skipped, skipped);
            damage.stamp
        };
        let nothing = found(None, 0);
        assert!(restore::<Value>(&path, &nothing).unwrap().is_none());
        assert_eq!(fs::read(&path).unwrap(), b"");

        // The number counts, not how it sorts as text or when it was written.
        let backup = |number: usize, content: &str| {
            fs::write(data.join(format!("projects-backup-{number}.json")), content).unwrap();
        };
        backup(10, r#"[{"name":"ten"}]"#);
        backup(9, r#"[{"name":"nine"}]"#);
        found(Some("ten"), 0);
        // Damaged, of a later version, and empty.
        backup(11, "[{");
        backup(12, r#"[{"name":"later","format":2}]"#);
        backup(13, "[]");
        fs::create_dir(data.join("projects-backup-14.json")).unwrap();
        let stamp = found(Some("ten"), 4);
        restore::<Value>(&path, &stamp).unwrap().unwrap();
        let now = read::<Vec<Value>>(&path).unwrap().content;
        assert_eq!(now[0]["name"], "ten");

        fs::write(&path, "[{").unwrap();
        backup(9, "{}");
        backup(10, "no");
        let stamp = found(None, 6);
        assert!(restore::<Value>(&path, &stamp).unwrap().is_none());
        assert_eq!(fs::read(&path).unwrap(), b"[{");
    }

    /// Windows has no limit on the size of one file to set, so there the save is stopped at the
    /// last step instead, by a program that holds the list and lets nobody replace it.
    #[cfg(windows)]
    #[test]
    fn a_save_that_cannot_be_published_changes_nothing() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        store(&path, &one("old")).unwrap();
        // Others may read it, as they do when they share only that.
        let hold = || {
            fs::OpenOptions::new()
                .read(true)
                .share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ)
                .open(&path)
                .unwrap()
        };
        let holder = hold();
        let before = everything(data);
        store(&path, &one("new")).unwrap_err();
        assert_eq!(everything(data), before);
        drop(holder);

        // One that lets go in a moment, as a virus scanner does, only delays the save.
        let holder = hold();
        thread::scope(|scope| {
            let saving = scope.spawn(|| store(&path, &one("new")));
            while published::names(data, "").len() < 2 && !saving.is_finished() {
                thread::sleep(Duration::from_millis(1));
            }
            thread::sleep(Duration::from_millis(200));
            drop(holder);
            saving.join().unwrap().unwrap();
        });
        assert_eq!(read::<Vec<Value>>(&path).unwrap().content[0]["name"], "new");
    }

    #[cfg(unix)]
    #[test]
    fn a_save_without_room_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("projects.json");
        for damaged in [false, true] {
            published::store(&path, &list("old")).unwrap();
            if damaged {
                fs::write(&path, "[{").unwrap();
            }
            let before = fs::read(&path).unwrap();
            assert!(child("full", data).status().unwrap().success());
            assert_eq!(fs::read(&path).unwrap(), before);
            assert_eq!(published::names(data, ""), ["projects.json"]);
        }
        // Nor does a copy, and the ones that are there stay.
        published::store(&path, &list("old")).unwrap();
        for number in 1..=BACKUPS {
            let name = format!("projects-saved-{number}.json");
            published::store(&data.join(name), &one("saved")).unwrap();
        }
        let before = everything(data);
        assert!(child("full", data).status().unwrap().success());
        assert_eq!(everything(data), before);
        for number in 1..=BACKUPS {
            fs::remove_file(data.join(format!("projects-saved-{number}.json"))).unwrap();
        }
        fs::write(&path, "[{").unwrap();
        // Nor does a restore.
        published::store(&data.join("projects-backup-1.json"), &list("old")).unwrap();
        let before = everything(data);
        assert!(damage::<Value>(&path).unwrap().unwrap().backup.is_some());
        assert!(child("full", data).status().unwrap().success());
        assert_eq!(everything(data), before);
    }

    #[test]
    fn oversized_save_preserves_the_last_readable_list() {
        let dir = tempfile::tempdir().unwrap();
        let path = path_of(dir.path());
        store(&path, &one("saved")).unwrap();
        let original = fs::read(&path).unwrap();
        let result = store(&path, &one(&"x".repeat(LIMIT as usize)));
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[test]
    fn what_is_too_large_for_a_record_is_damaged_and_kept_whole() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        published::store(&data.join("projects-backup-1.json"), &list("old")).unwrap();
        fs::write(&path, vec![b' '; LIMIT as usize + 2]).unwrap();
        assert_eq!(
            read::<Vec<Value>>(&path).err().unwrap().kind(),
            io::ErrorKind::InvalidData
        );
        let stamp = damage::<Value>(&path).unwrap().unwrap().stamp;
        let Restored::Damaged(kept) = restore::<Value>(&path, &stamp).unwrap().unwrap() else {
            panic!("the original was damaged");
        };
        assert_eq!(fs::metadata(kept).unwrap().len(), LIMIT + 2);
    }

    #[test]
    fn a_failure_to_read_the_list_is_no_damage() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = path_of(data);
        assert!(damage::<Value>(&path).unwrap().is_none());
        published::store(&data.join("projects-backup-1.json"), &list("old")).unwrap();
        assert!(damage::<Value>(&path).unwrap().unwrap().bytes.is_none());
        fs::create_dir(&path).unwrap();
        assert!(damage::<Value>(&path).is_err());
        assert_ne!(
            read::<Vec<Value>>(&path).err().unwrap().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn only_a_change_of_format_is_backed_up_and_only_the_last_three_stay() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("projects.json");
        // The list also becomes empty, which holds nothing to keep.
        for _ in 0..3 {
            store(&path, &Vec::<Value>::new()).unwrap();
            store(&path, &one("new")).unwrap();
        }
        assert!(published::backups(data, "projects").is_empty());

        let mut written = Vec::new();
        for turn in 0..12 {
            published::store(&path, &one(&format!("turn {turn}"))).unwrap();
            written.push(fs::read(&path).unwrap());
            store(&path, &one("new")).unwrap();
            store(&path, &one("newer")).unwrap();
        }
        assert_eq!(
            published::backups(data, "projects"),
            [10, 11, 12].map(|number| (
                format!("projects-backup-{number}.json"),
                written[number - 1].clone()
            ))
        );
    }

    #[test]
    fn what_is_no_plain_file_is_neither_read_nor_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("notifications.json");
        let elsewhere = data.join("elsewhere");
        fs::write(&elsewhere, "[]").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
        // This needs an administrator or developer mode, as the Windows runner has.
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(&elsewhere, &path).unwrap();
        for _ in 0..2 {
            assert!(read::<Vec<Value>>(&path).is_err());
            store(&path, &list("new")).unwrap_err();
            assert!(!fs::symlink_metadata(&path).unwrap().is_file());
            // Then a folder.
            let _ = fs::remove_file(&path);
            let _ = fs::create_dir(&path);
        }
        assert_eq!(fs::read_to_string(&elsewhere).unwrap(), "[]");
    }
}

#[cfg(test)]
mod review4_records {
    use super::tests::{end_now, ended_by_end_now};
    use super::*;
    use std::{process::Command, time::Duration};

    const CLEAR_CHILD: &str = "MOSSBAND_TEST_CLEAR_PATH";
    const CLEAR_STEP: &str = "MOSSBAND_TEST_CLEAR_STEP";

    fn list(name: &str) -> Vec<Value> {
        vec![serde_json::json!({ "name": name })]
    }

    #[test]
    fn review4_damaged_new_backup_cannot_revive_cleared_projects() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("projects.json");
        store(&path, &list("previously removed A")).unwrap();
        keep::<Value>(&path).unwrap();
        clear_list::<Value>(&path).unwrap();
        assert_eq!(
            fs::read(dir.path().join("projects-saved-2.json")).unwrap(),
            b"[]"
        );
        store(&path, &list("new B")).unwrap();
        keep::<Value>(&path).unwrap();
        fs::remove_file(&path).unwrap();
        fs::write(dir.path().join("projects-saved-3.json"), "[{").unwrap();
        assert!(damage::<Value>(&path).unwrap().is_none());
        fs::remove_file(dir.path().join("projects-saved-2.json")).unwrap();
        assert!(damage::<Value>(&path).unwrap().is_none());
        fs::write(&path, "broken").unwrap();
        assert!(damage::<Value>(&path).unwrap().unwrap().backup.is_none());
    }

    #[test]
    fn review4_clock_rollback_cannot_revive_cleared_projects() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("projects.json");
        published::store(&path, &list("legacy A")).unwrap();
        system::set_modified(&path, SystemTime::now() + Duration::from_secs(3600)).unwrap();
        clear_list::<Value>(&path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"[]");
        assert_eq!(
            fs::read(dir.path().join("projects-saved-1.json")).unwrap(),
            b"[]"
        );
        fs::remove_file(&path).unwrap();
        assert!(damage::<Value>(&path).unwrap().is_none());
    }

    #[test]
    fn clear_child() {
        let Some(path) = std::env::var_os(CLEAR_CHILD) else {
            return;
        };
        let stop = |step| {
            if std::env::var(CLEAR_STEP).as_deref() == Ok(step) {
                end_now();
            }
        };
        clear_with::<Value>(Path::new(&path), (|| stop("before"), || stop("after"))).unwrap();
        panic!("clear did not reach the interruption point");
    }

    #[test]
    fn a_killed_clear_changes_the_boundary_when_the_primary_is_published() {
        for step in ["before", "after"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("projects.json");
            store(&path, &list("original A")).unwrap();
            keep::<Value>(&path).unwrap();
            let exit = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "record_file::review4_records::clear_child"])
                .env(CLEAR_CHILD, &path)
                .env(CLEAR_STEP, step)
                .status()
                .unwrap();
            assert!(ended_by_end_now(exit), "{step}");
            assert!(!dir.path().join("projects-saved-2.json").exists());
            fs::remove_file(&path).unwrap();
            let damage = damage::<Value>(&path).unwrap();
            if step == "before" {
                assert_eq!(
                    damage.unwrap().backup.unwrap().entries[0]["name"],
                    "original A"
                );
            } else {
                assert!(damage.is_none());
            }
        }
    }

    #[test]
    fn saved_lists_after_a_clear_work_with_an_old_reader_and_a_damaged_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("projects.json");
        published::store(&path, &list("old A")).unwrap();
        system::set_modified(&path, SystemTime::now() + Duration::from_secs(3600)).unwrap();
        clear_list::<Value>(&path).unwrap();
        let legacy_empty = data.join("projects-saved-1.json");
        assert_eq!(
            published::read::<Vec<Value>>(&legacy_empty).unwrap(),
            Vec::<Value>::new()
        );
        assert_eq!(
            published::read::<Vec<Value>>(&data.join("projects-backup-1.json")).unwrap(),
            list("old A")
        );

        fs::write(boundary_path(data, &path).unwrap(), "{").unwrap();
        store(&path, &list("new B")).unwrap();
        keep::<Value>(&path).unwrap();
        assert_eq!(
            published::read::<Vec<Value>>(&path).unwrap()[0]["name"],
            "new B"
        );
        fs::remove_file(&path).unwrap();
        let found = damage::<Value>(&path).unwrap().unwrap();
        assert_eq!(found.backup.unwrap().entries[0]["name"], "new B");
        assert!(matches!(
            restore::<Value>(&path, &found.stamp).unwrap(),
            Some(Restored::Missing)
        ));
        fs::write(&path, "broken").unwrap();
        fs::write(data.join("projects-saved-2.json"), "also broken").unwrap();
        assert!(damage::<Value>(&path).unwrap().unwrap().backup.is_none());
    }
}
