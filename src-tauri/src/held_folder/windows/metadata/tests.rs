use super::*;
use crate::held_folder::{create_file, create_folder, open, open_file, open_folder};
use std::{
    fs::{self, FileTimes, OpenOptions},
    os::windows::fs::{FileTimesExt, MetadataExt},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// A folder whose files inherit an entry for everybody, held open, and a private folder in it,
/// which takes nothing from around it. The copies are made in the second.
struct Lab {
    _dir: tempfile::TempDir,
    path: PathBuf,
    held: File,
    private: File,
}

fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("held");
    fs::create_dir(&path).unwrap();
    icacls(&path, &["/grant", "*S-1-1-0:(OI)(CI)(RX)"]);
    let held = open(&path).unwrap();
    create_folder(&held, "private").unwrap();
    let private = open_folder(&held, "private").unwrap();
    Lab {
        _dir: dir,
        path,
        held,
        private,
    }
}

/// `icacls` and `attrib` do not take the `\\?\` form.
fn plain(path: &Path) -> String {
    path.to_str().unwrap().trim_start_matches(r"\\?\").into()
}

fn icacls(path: &Path, arguments: &[&str]) {
    let mut command = Command::new("icacls");
    command.arg(plain(path)).args(arguments);
    assert!(command.output().unwrap().status.success(), "{command:?}");
}

fn attrib(path: &Path, change: &str) {
    let mut command = Command::new("attrib");
    command.arg(change).arg(plain(path));
    assert!(command.output().unwrap().status.success(), "{command:?}");
}

/// The access list in the words Windows has for it, such as `D:AI(A;ID;FA;;;SY)`.
fn list(path: &Path) -> String {
    let saved = tempfile::tempdir().unwrap();
    let saved = saved.path().join("list");
    icacls(path, &["/save", saved.to_str().unwrap()]);
    let units: Vec<u16> = fs::read(saved)
        .unwrap()
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    String::from_utf16(&units)
        .unwrap()
        .lines()
        .nth(1)
        .unwrap()
        .into()
}

fn beside(path: &Path, stream: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(":");
    name.push(stream);
    name.into()
}

fn set_created(path: &Path, seconds: u64) {
    let time: SystemTime = UNIX_EPOCH + Duration::from_secs(seconds);
    OpenOptions::new()
        .write(true)
        .open(path)
        .unwrap()
        .set_times(FileTimes::new().set_created(time))
        .unwrap();
}

/// Made as the app makes files, so that this user owns it also when the test is run as
/// administrator.
fn file(folder: &File, name: &str, text: &str) {
    create_file(folder, name)
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
}

/// A file with a creation time of its own and two streams.
fn original(lab: &Lab) -> PathBuf {
    file(&lab.held, "original", "text");
    let path = lab.path.join("original");
    fs::write(beside(&path, "one"), "first").unwrap();
    fs::write(
        beside(&path, "Zone.Identifier"),
        "[ZoneTransfer]\r\nZoneId=3\r\n",
    )
    .unwrap();
    set_created(&path, 1_000_000_000);
    path
}

fn copied(lab: &Lab, name: &str) -> (PathBuf, Result<(), Fault>) {
    let from = open_file(&lab.held, "original").unwrap();
    // The handle the app writes through, which may not change the list.
    let mut to = create_file(&lab.private, name).unwrap();
    to.write_all(b"other text").unwrap();
    let result = copy_file_metadata(&from, &to);
    (lab.path.join("private").join(name), result)
}

fn digest(folder: &File, name: &str) -> Vec<u8> {
    attributes(&open_file(folder, name).unwrap()).unwrap()
}

fn assert_copy_keeps(lab: &Lab, path: &Path) {
    let (copy, result) = copied(lab, "copy");
    result.unwrap();
    assert_eq!(list(&copy), list(path));
    let (kept, found) = (fs::metadata(path).unwrap(), fs::metadata(&copy).unwrap());
    assert_eq!(
        found.file_attributes() & KEPT,
        kept.file_attributes() & KEPT
    );
    assert_eq!(found.creation_time(), kept.creation_time());
    assert_eq!(fs::read(beside(&copy, "one")).unwrap(), b"first");
    assert_eq!(
        fs::read(beside(&copy, "Zone.Identifier")).unwrap(),
        b"[ZoneTransfer]\r\nZoneId=3\r\n"
    );
    assert_eq!(fs::read_to_string(&copy).unwrap(), "other text");
    assert_eq!(digest(&lab.private, "copy"), digest(&lab.held, "original"));
}

#[test]
fn a_copy_keeps_inherited_and_own_entries_attributes_time_and_streams() {
    let lab = lab();
    let path = original(&lab);
    icacls(&path, &["/grant", "*S-1-5-11:(R)"]);
    // In this order: `attrib` leaves a hidden file as it is.
    attrib(&path, "+r");
    attrib(&path, "+h");
    let before = list(&path);
    assert!(
        before.contains(";;;AU)") && before.contains(";ID;"),
        "{before}"
    );
    assert_copy_keeps(&lab, &path);
}

#[test]
fn a_copy_keeps_a_protected_list() {
    let lab = lab();
    let path = original(&lab);
    icacls(&path, &["/inheritance:d"]);
    assert!(list(&path).starts_with("D:P"), "{}", list(&path));
    assert_copy_keeps(&lab, &path);
}

#[test]
fn each_thing_that_is_kept_changes_the_digest() {
    let changes: [(&str, fn(&Path)); 10] = [
        ("an entry", |path| {
            icacls(path, &["/grant", "*S-1-5-11:(R)"])
        }),
        ("protection", |path| icacls(path, &["/inheritance:d"])),
        ("hidden", |path| attrib(path, "+h")),
        ("read-only", |path| attrib(path, "+r")),
        ("system", |path| attrib(path, "+s")),
        ("not indexed", |path| attrib(path, "+i")),
        ("creation time", |path| set_created(path, 1_100_000_000)),
        ("a stream's text", |path| {
            fs::write(beside(path, "one"), "other").unwrap();
        }),
        ("a new stream", |path| {
            fs::write(beside(path, "two"), "").unwrap();
        }),
        ("a removed stream", |path| {
            fs::remove_file(beside(path, "one")).unwrap();
        }),
    ];
    for (what, change) in changes {
        let lab = lab();
        let path = original(&lab);
        let before = digest(&lab.held, "original");
        change(&path);
        assert_ne!(digest(&lab.held, "original"), before, "{what}");
    }
}

#[test]
fn the_archive_bit_and_the_time_of_the_last_change_do_not_change_the_digest() {
    let lab = lab();
    let path = original(&lab);
    let before = digest(&lab.held, "original");
    attrib(&path, "-a");
    attrib(&path, "+a");
    // Making the file anew would take its streams along.
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b" and more")
        .unwrap();
    assert_eq!(digest(&lab.held, "original"), before);
}

#[test]
fn a_stream_above_the_limit_is_refused() {
    let lab = lab();
    let path = original(&lab);
    let mut bytes = vec![b'x'; BYTE_LIMIT as usize];
    fs::write(beside(&path, "large"), &bytes).unwrap();
    copied(&lab, "at the limit").1.unwrap();

    bytes.push(b'x');
    fs::write(beside(&path, "large"), &bytes).unwrap();
    let (copy, result) = copied(&lab, "above");
    assert!(matches!(
        result.unwrap_err().code,
        Code::FileMetadataUnsupported
    ));
    // Refused before anything was given.
    assert!(!beside(&copy, "one").exists());
    assert!(attributes(&open_file(&lab.held, "original").unwrap()).is_err());
}

#[test]
fn a_file_of_another_owner_is_refused() {
    let lab = lab();
    let path = original(&lab);
    // The Windows runner runs as administrator, who may give a file to the Administrators.
    icacls(&path, &["/setowner", "*S-1-5-32-544"]);
    assert!(matches!(
        copied(&lab, "copy").1.unwrap_err().code,
        Code::FileMetadataUnsupported
    ));
}

#[test]
fn a_handle_that_only_reads_is_flushed() {
    let lab = lab();
    original(&lab);
    assert!(flush_volume(&open_file(&lab.held, "original").unwrap()));
}
