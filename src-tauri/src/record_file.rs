//! The small JSON records in the app data: the registered projects, the conversations to go on with
//! and the notification settings.
//!
//! Each says in which format it is written. A list says it in every entry and an object in itself,
//! because the versions from before formats had numbers skip a field they do not know, and would
//! take anything around the record for damage. What they write has no number.

use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use std::{
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

/// Goes up when a version that does not know the change would lose something by writing the record.
const FORMAT: u64 = 1;
const FIELD: &str = "format";
/// How many records of an earlier format are kept, of each kind.
const BACKUPS: usize = 3;

pub struct Record<T> {
    pub content: T,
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
    const LIMIT: u64 = 16 * 1024 * 1024;
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(Record {
                content: T::default(),
                format: Some(FORMAT),
            })
        }
        Err(error) => return Err(error),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return Err(invalid("invalid record file"));
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(invalid("record file reached its size limit"));
    }
    let format = match serde_json::from_slice(&bytes).map_err(invalid)? {
        // An empty list has nothing to lose in any format.
        Value::Array(entries) => entries.iter().map(format_of).max().unwrap_or(Some(FORMAT)),
        record => format_of(&record),
    };
    match serde_json::from_slice(&bytes) {
        Ok(content) => Ok(Record { content, format }),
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
    let data = path.parent().ok_or(io::ErrorKind::NotFound)?;
    let mut value = serde_json::to_value(record)?;
    let entries = match &mut value {
        Value::Array(entries) => entries.as_mut_slice(),
        one => std::slice::from_mut(one),
    };
    for entry in entries.iter_mut().filter_map(Value::as_object_mut) {
        entry.insert(FIELD.into(), FORMAT.into());
    }
    let mut file = tempfile::NamedTempFile::new_in(data)?;
    file.write_all(&serde_json::to_vec_pretty(&value)?)?;
    file.as_file().sync_all()?;
    // Only now, so that a full disk does not fill the backups with one and the same record.
    match read::<T>(path) {
        Ok(record) if record.newer() => return Err(io::Error::other(Newer)),
        Ok(record) if record.format == Some(FORMAT) => {}
        Ok(_) => back_up(data, path)?,
        Err(error) if error.kind() == io::ErrorKind::InvalidData => preserve(data, path)?,
        Err(error) => return Err(error),
    }
    file.persist(path)?;
    File::open(data)?.sync_all()
}

/// The new backup has the highest number, whatever the clock says.
fn back_up(data: &Path, path: &Path) -> io::Result<()> {
    let prefix = format!("{}-backup-", stem(path)?);
    let backup = |number: u64| data.join(format!("{prefix}{number}.json"));
    let mut numbers: Vec<u64> = fs::read_dir(data)?
        .filter_map(|entry| {
            let name = entry.ok()?.file_name();
            let number = name.to_str()?.strip_prefix(&prefix)?;
            number.strip_suffix(".json")?.parse().ok()
        })
        .collect();
    numbers.sort_unstable();
    numbers.push(numbers.last().map_or(1, |last| last + 1));
    fs::hard_link(path, backup(numbers[numbers.len() - 1]))?;
    File::open(data)?.sync_all()?;
    for &old in numbers.iter().rev().skip(BACKUPS) {
        let _ = fs::remove_file(backup(old));
    }
    Ok(())
}

/// Keep the exact record under a private name before allowing a new file to replace it.
fn preserve(data: &Path, path: &Path) -> io::Result<()> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(invalid("record is not a regular file"));
    }
    let saved = tempfile::Builder::new()
        .prefix(&format!("{}-damaged-", stem(path)?))
        .tempdir_in(data)?;
    fs::hard_link(
        path,
        saved
            .path()
            .join(path.file_name().ok_or(io::ErrorKind::NotFound)?),
    )?;
    File::open(saved.path())?.sync_all()?;
    File::open(data)?.sync_all()?;
    let _ = saved.keep();
    Ok(())
}

fn stem(path: &Path) -> io::Result<&str> {
    Ok(path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or(io::ErrorKind::NotFound)?)
}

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

    const TASK: &str = "MOSSBAND_RECORD_TASK";
    const DATA: &str = "MOSSBAND_RECORD_DATA";

    /// A list long enough to be cut short.
    fn list(name: &str) -> Vec<Value> {
        let entry = serde_json::json!({ "name": name, "filler": "x".repeat(200) });
        vec![entry; 1000]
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
            // Runs out of room halfway through the file.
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
                store(&path, &list("new")).unwrap_err();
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
    }

    #[test]
    fn only_a_change_of_format_is_backed_up_and_only_the_last_three_stay() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("projects.json");
        let one = |name: &str| vec![serde_json::json!({ "name": name })];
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
        std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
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
