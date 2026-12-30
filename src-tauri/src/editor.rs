pub mod draft;
pub mod find;
pub mod preview;
mod recovery;

use crate::{
    fault::{Code, Fault},
    workspace::Worktree,
};
use recovery::{copy_version, fingerprint, Stage, Store, Watch, WATCH_LIMIT};
pub use recovery::{History, Recovery};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::CString,
    fs::{File, Metadata},
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::MetadataExt,
    path::{Component, Path},
    sync::{Arc, Mutex},
    time::Duration,
};

#[cfg(target_os = "macos")]
use std::os::fd::AsRawFd;

const MAX_BYTES: usize = 1024 * 1024;
const MAX_ENTRIES: usize = 2_000;
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

impl From<std::io::Error> for Fault {
    fn from(error: std::io::Error) -> Self {
        match error.raw_os_error() {
            Some(libc::ENOENT) => Code::FileMissing.into(),
            Some(libc::ELOOP | libc::ENOTDIR) => Code::FileBlocked.into(),
            Some(libc::ENOSPC | libc::EDQUOT) => Code::DiskFull.into(),
            _ => Self::said(Code::Disk, error),
        }
    }
}

impl From<rustix::io::Errno> for Fault {
    fn from(error: rustix::io::Errno) -> Self {
        std::io::Error::from(error).into()
    }
}

#[derive(Serialize)]
pub struct Entry {
    name: String,
    directory: bool,
}

#[derive(Serialize)]
pub struct Listing {
    entries: Vec<Entry>,
    limited: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    text: String,
    pub version: String,
    line_separator: Option<&'static str>,
}

#[derive(Debug)]
pub struct RecoveryVersion {
    document: Document,
    record: Option<recovery::Record>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPreview {
    text: String,
    line_separator: Option<&'static str>,
    disk: Option<Document>,
    matches_checkout: bool,
}

impl RecoveryVersion {
    pub fn compare(self, root: Option<Root<'_>>) -> RecoveryPreview {
        let current = root
            .zip(self.record.as_ref())
            .and_then(|(root, record)| record.target(root).ok());
        let (disk, matches_checkout) =
            current.map_or((None, false), |(_, disk, matches)| (Some(disk), matches));
        RecoveryPreview {
            text: self.document.text,
            line_separator: self.document.line_separator,
            disk,
            matches_checkout,
        }
    }
}

#[derive(Debug)]
pub struct SaveCommit {
    pub version: String,
    pub durable: bool,
    pub recovery_warning: bool,
}

impl SaveCommit {
    fn confirm(version: String, file: &File, parent: &File, stage: Option<&File>) -> Self {
        let durable = confirm_exchange(file, parent, stage);
        #[cfg(test)]
        AFTER_COMMIT_SYNC.with(|callback| {
            if let Some(callback) = callback.take() {
                callback();
            }
        });
        Self {
            version,
            durable,
            recovery_warning: false,
        }
    }
}

fn sensitive_name(name: &str) -> bool {
    name.starts_with(".env")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("id_ecdsa")
        || name.starts_with("credentials.")
        || name.starts_with("secrets.")
        || name.starts_with("token.")
        || matches!(
            name,
            "secrets" | "credentials" | "keychains" | "shadow" | "service-account.json"
        )
        || [
            ".pem",
            ".key",
            ".p12",
            ".pfx",
            ".kdbx",
            ".jks",
            ".keystore",
            ".secret",
        ]
        .iter()
        .any(|suffix| name.ends_with(suffix))
}

fn policy_name(name: &str) -> String {
    // Case-insensitive volumes can resolve Unicode case aliases of ASCII names
    // such as ſecrets.svg even though lowercase conversion leaves ſ unchanged.
    let lower = name.to_lowercase();
    if lower.contains(['ſ', 'ß', 'ﬅ', 'ﬆ']) {
        lower
            .replace('ſ', "s")
            .replace('ß', "ss")
            .replace(['ﬅ', 'ﬆ'], "st")
    } else {
        lower
    }
}

fn allowed_name(name: &str) -> bool {
    let lower = policy_name(name);
    !name.is_empty()
        && name.len() <= 255
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(|ch| {
            ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        && (!name.starts_with('.')
            || matches!(
                lower.as_str(),
                ".gitignore" | ".gitattributes" | ".editorconfig" | ".github"
            ))
        && !matches!(lower.as_str(), "node_modules" | "target")
        && !sensitive_name(&lower)
}

#[derive(Clone, Copy)]
pub struct Root<'a> {
    path: &'a Path,
    worktree: Option<&'a Worktree>,
}

impl<'a> Root<'a> {
    pub fn worktree(tree: &'a Worktree) -> Self {
        Self {
            path: &tree.path,
            worktree: Some(tree),
        }
    }

    #[cfg(test)]
    fn fixture(path: &'a Path) -> Self {
        Self {
            path,
            worktree: None,
        }
    }
}

pub(crate) fn allowed_root(root: &Path) -> bool {
    root.parent().is_some()
        && !std::env::var_os("HOME")
            .and_then(|home| std::fs::canonicalize(home).ok())
            .is_some_and(|home| root == home)
        && !root.iter().any(|part| {
            part.to_str().is_some_and(|part| {
                let name = policy_name(part);
                sensitive_name(&name)
                    || matches!(name.as_str(), ".ssh" | ".gnupg" | ".aws" | ".git")
            })
        })
}

fn directory(root: Root<'_>, relative: &str) -> Result<File, Fault> {
    let worktree = root.worktree;
    let root = root.path;
    if !allowed_root(root) || relative.len() > 4096 {
        return Err(Code::FileBlocked.into());
    }
    let current = open_directory(root)?;
    let metadata = current.metadata()?;
    if let Some(tree) = worktree {
        if !tree.matches_root(&metadata) {
            return Err(Code::WorktreeChanged.into());
        }
        tree.verify()?;
    }
    descend(current, metadata.dev(), relative)
}

fn descend(mut current: File, device: u64, relative: &str) -> Result<File, Fault> {
    if !relative.is_empty() {
        for part in relative.split('/') {
            if !allowed_name(part) {
                return Err(Code::FileBlocked.into());
            }
            current = File::from(fs::openat(&current, part, DIRECTORY, Mode::empty())?);
            if current.metadata()?.dev() != device {
                return Err(Code::FileBlocked.into());
            }
        }
    }
    Ok(current)
}

fn open_directory(path: &Path) -> Result<File, Fault> {
    if !path.is_absolute() {
        return Err(Code::FileBlocked.into());
    }
    let mut current = File::from(fs::open("/", DIRECTORY, Mode::empty())?);
    for part in path.components() {
        match part {
            Component::RootDir => (),
            Component::Normal(name) => {
                current = File::from(fs::openat(&current, name, DIRECTORY, Mode::empty())?);
            }
            _ => return Err(Code::FileBlocked.into()),
        }
    }
    Ok(current)
}

fn file_target<'a>(root: Root<'_>, path: &'a str) -> Result<(File, &'a str), Fault> {
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    if path.len() > 4096 || path.starts_with('/') || !allowed_name(name) {
        return Err(Code::FileBlocked.into());
    }
    Ok((directory(root, parent)?, name))
}

pub fn list(root: Root<'_>, path: &str) -> Result<Listing, Fault> {
    let parent = directory(root, path)?;
    let mut entries = Vec::new();
    let mut limited = false;
    for (index, item) in Dir::read_from(&parent)?.enumerate() {
        if index >= 25_000 || entries.len() == MAX_ENTRIES {
            limited = true;
            break;
        }
        let item = item?;
        let Ok(name) = item.file_name().to_str() else {
            continue;
        };
        if !allowed_name(name) {
            continue;
        }
        let Ok(stat) = fs::statat(&parent, item.file_name(), AtFlags::SYMLINK_NOFOLLOW) else {
            continue;
        };
        let directory = FileType::from_raw_mode(stat.st_mode) == FileType::Directory;
        if directory
            || (FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile
                && stat.st_nlink == 1
                && stat.st_size <= preview::listing_limit(name) as i64)
        {
            entries.push(Entry {
                name: name.into(),
                directory,
            });
        }
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(Listing { entries, limited })
}

fn validate_text(text: &str) -> Result<(), Fault> {
    if text.len() > MAX_BYTES {
        return Err(Code::FileTooLarge.into());
    }
    if text
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t' | '\u{c}'))
    {
        return Err(Code::NotText.into());
    }
    Ok(())
}

fn line_separator(text: &str) -> Option<&'static str> {
    if text.contains("\r\n") {
        (!text.split("\r\n").any(|line| line.contains(['\r', '\n']))).then_some("\r\n")
    } else if text.contains('\r') {
        (!text.contains('\n')).then_some("\r")
    } else {
        Some("\n")
    }
}

fn identity(metadata: &Metadata) -> (u64, u64) {
    (metadata.dev(), metadata.ino())
}

fn entry_matches(parent: &File, name: &str, metadata: &Metadata) -> bool {
    fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).is_ok_and(|live| {
        identity(metadata) == (live.st_dev as u64, live.st_ino)
            && live.st_nlink == 1
            && live.st_size as u64 == metadata.len()
            && (
                live.st_ctime,
                live.st_ctime_nsec as i64,
                live.st_mtime,
                live.st_mtime_nsec as i64,
            ) == (
                metadata.ctime(),
                metadata.ctime_nsec(),
                metadata.mtime(),
                metadata.mtime_nsec(),
            )
    })
}

fn content_version(metadata: &Metadata, text: &str) -> String {
    format!(
        "{}:{}:{}:{}:{}:{}:{}:{:02x?}",
        metadata.dev(),
        metadata.ino(),
        metadata.mode(),
        metadata.uid(),
        metadata.gid(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        Sha256::digest(text.as_bytes()).as_slice()
    )
}

fn version(metadata: &Metadata, content: &str) -> String {
    format!("{}:{}:{content}", metadata.ctime(), metadata.ctime_nsec())
}

struct Snapshot {
    file: File,
    metadata: Metadata,
    content_version: String,
    document: Document,
}

fn snapshot(parent: &File, name: &str, access: OFlags) -> Result<Snapshot, Fault> {
    preview_entry(parent, name)?;
    snapshot_open(open_regular(parent, name, access)?, 1)
}

fn open_regular(parent: &File, name: &str, access: OFlags) -> Result<File, Fault> {
    open_regular_descriptor(parent, name, access).map_err(Fault::from)
}

fn open_regular_descriptor(parent: &File, name: &str, access: OFlags) -> rustix::io::Result<File> {
    fs::openat(
        parent,
        name,
        access | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map(File::from)
}

fn snapshot_open(mut file: File, links: u64) -> Result<Snapshot, Fault> {
    let (metadata, text) = snapshot_text(&mut file, links, MAX_BYTES)?;
    let content_version = content_version(&metadata, &text);
    let document = Document {
        line_separator: line_separator(&text),
        text,
        version: version(&metadata, &content_version),
    };
    Ok(Snapshot {
        file,
        metadata,
        content_version,
        document,
    })
}

fn snapshot_text(file: &mut File, links: u64, limit: usize) -> Result<(Metadata, String), Fault> {
    let before = file.metadata()?;
    if !before.is_file() || before.nlink() != links {
        return Err(Code::FileBlocked.into());
    }
    if before.len() > limit as u64 {
        return Err(Code::FileTooLarge.into());
    }
    let mut text = String::new();
    file.seek(SeekFrom::Start(0))?;
    file.take(limit as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidData {
                Fault::from(Code::NotText)
            } else {
                error.into()
            }
        })?;
    validate_text(&text)?;
    let metadata = file.metadata()?;
    if metadata.nlink() != links
        || metadata.len() != text.len() as u64
        || (
            before.mtime(),
            before.mtime_nsec(),
            before.ctime(),
            before.ctime_nsec(),
        ) != (
            metadata.mtime(),
            metadata.mtime_nsec(),
            metadata.ctime(),
            metadata.ctime_nsec(),
        )
    {
        return Err(Code::FileChanged.into());
    }
    Ok((metadata, text))
}

pub fn read(root: Root<'_>, path: &str) -> Result<Document, Fault> {
    let (parent, name) = file_target(root, path)?;
    let opened = snapshot(&parent, name, OFlags::RDONLY)?;
    verify_read_path(root, path, &opened.metadata)?;
    Ok(opened.document)
}

fn verify_read_path(root: Root<'_>, path: &str, metadata: &Metadata) -> Result<(), Fault> {
    let (parent, name) = file_target(root, path)?;
    if !entry_matches(&parent, name, metadata) || metadata.dev() != parent.metadata()?.dev() {
        return Err(Code::FileChanged.into());
    }
    Ok(())
}

pub(crate) fn replacement_version(root: Root<'_>, path: &str) -> Result<String, Fault> {
    use rustix::io::Errno;
    let (parent, name) = file_target(root, path)?;
    preview_entry(&parent, name)?;
    // Use the same file access as Save. Opening the descriptor does not write.
    let file =
        open_regular_descriptor(&parent, name, OFlags::RDWR).map_err(|error| match error {
            Errno::ACCESS | Errno::PERM | Errno::ROFS => Fault::from(Code::FileReadOnly),
            _ => error.into(),
        })?;
    let opened = snapshot_open(file, 1)?;
    if opened.metadata.permissions().readonly() {
        return Err(Code::FileReadOnly.into());
    }
    Ok(opened.document.version)
}

pub(crate) fn allows_path(path: &str) -> bool {
    path.len() <= 4096 && path.split('/').all(allowed_name)
}

pub(crate) fn can_preview(root: Root<'_>) -> bool {
    directory(root, "").is_ok()
}

pub(crate) fn preview_text(bytes: Vec<u8>) -> Result<String, Fault> {
    let text = String::from_utf8(bytes).map_err(|_| Code::NotText)?;
    validate_text(&text)?;
    Ok(text)
}

pub(crate) fn read_preview(root: Root<'_>, path: &str, limit: usize) -> Result<String, Fault> {
    let (parent, name) = file_target(root, path)?;
    let entry = preview_entry(&parent, name)?;
    if entry.st_size > limit as i64 {
        return Err(Code::FileTooLarge.into());
    }
    let text = snapshot(&parent, name, OFlags::RDONLY)?.document.text;
    if text.len() > limit {
        return Err(Code::FileTooLarge.into());
    }
    Ok(text)
}

pub(crate) fn preview_size(root: Root<'_>, path: &str) -> Result<u64, Fault> {
    Ok(preview_stat(root, path)?.st_size as u64)
}

pub(crate) fn preview_stat(root: Root<'_>, path: &str) -> Result<rustix::fs::Stat, Fault> {
    let (parent, name) = file_target(root, path)?;
    preview_entry(&parent, name)
}

fn preview_entry(parent: &File, name: &str) -> Result<rustix::fs::Stat, Fault> {
    let entry = fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if FileType::from_raw_mode(entry.st_mode) != FileType::RegularFile || entry.st_nlink != 1 {
        return Err(Code::FileBlocked.into());
    }
    Ok(entry)
}

#[derive(Default)]
pub struct Editor {
    saving: Mutex<()>,
    watches: Arc<Mutex<Watches>>,
}

#[derive(Default)]
struct Watches {
    files: Vec<Watch>,
    monitoring: bool,
}

impl Watches {
    fn refresh(&mut self) {
        self.files.retain_mut(Watch::refresh);
    }
}

impl Editor {
    pub fn save(
        &self,
        data: &Path,
        root: Root<'_>,
        path: &str,
        expected: &str,
        text: &str,
    ) -> Result<SaveCommit, Fault> {
        let _saving = self
            .saving
            .lock()
            .map_err(|_| Fault::from(Code::SaveUnknown))?;
        let mut watch = None;
        let result = save_inner(
            data,
            root,
            path,
            expected,
            text,
            (|| {}, || {}, |_| {}),
            &mut watch,
        );
        if let Some(mut watch) = watch {
            let mut watches = self
                .watches
                .lock()
                .map_err(|_| Fault::from(Code::SaveUnknown))?;
            watch.start();
            if watches.files.len() == WATCH_LIMIT {
                watches.files.remove(0).refresh();
            }
            watches.files.push(watch);
            if !watches.monitoring {
                let state = self.watches.clone();
                watches.monitoring = std::thread::Builder::new()
                    .name("editor-recovery".into())
                    .spawn(move || loop {
                        std::thread::sleep(Duration::from_secs(1));
                        let Ok(mut watches) = state.lock() else { break };
                        watches.refresh();
                        if watches.files.is_empty() {
                            watches.monitoring = false;
                            break;
                        }
                    })
                    .is_ok();
            }
        }
        result
    }

    pub fn recoveries(&self, data: &Path) -> Result<History, Fault> {
        self.watches
            .lock()
            .map_err(|_| Fault::from(Code::SaveUnknown))?
            .refresh();
        Store::read(data)
    }

    pub fn remove_recovery(&self, data: &Path, id: &str) -> Result<(), Fault> {
        let _saving = self
            .saving
            .lock()
            .map_err(|_| Fault::from(Code::RecoveryUnavailable))?;
        Store::remove_protected(data, id)
    }

    pub fn preview_recovery(&self, data: &Path, id: &str) -> Result<RecoveryVersion, Fault> {
        let _saving = self
            .saving
            .lock()
            .map_err(|_| Fault::from(Code::RecoveryUnavailable))?;
        let (document, record) = Store::preview(data, id)?;
        Ok(RecoveryVersion { document, record })
    }
}

fn write_version(dir: &File, name: &str, original: &Snapshot, text: &str) -> Result<(), Fault> {
    write_version_into(new_version(dir, name)?, original, text)
}

fn new_version(dir: &File, name: &str) -> Result<File, Fault> {
    Ok(File::from(fs::openat(
        dir,
        name,
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )?))
}

fn write_version_into(mut replacement: File, original: &Snapshot, text: &str) -> Result<(), Fault> {
    replacement.write_all(text.as_bytes())?;
    #[cfg(target_os = "macos")]
    {
        // Preserve mode, ownership, ACL and extended attributes while the file is private.
        if unsafe {
            libc::fcopyfile(
                original.file.as_raw_fd(),
                replacement.as_raw_fd(),
                std::ptr::null_mut(),
                libc::COPYFILE_METADATA,
            )
        } != 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    #[cfg(target_os = "linux")]
    recovery::copy_metadata(&original.file, &replacement)?;
    replacement.sync_all()?;
    Ok(())
}

fn confirm_exchange(file: &File, parent: &File, stage: Option<&File>) -> bool {
    #[cfg(test)]
    if FAIL_COMMIT_SYNC.get().is_some() {
        FAIL_COMMIT_SYNC.set(Some(true));
        return false;
    }
    // Both names changed in the exchange. Flush their directories before asking the
    // target volume to flush its write cache through the installed file descriptor.
    if parent.sync_all().is_err() || stage.is_some_and(|stage| stage.sync_all().is_err()) {
        return false;
    }
    flush_volume(file)
}

#[cfg(target_os = "macos")]
fn flush_volume(file: &File) -> bool {
    loop {
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC) } == 0 {
            return true;
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return false;
        }
    }
}

#[cfg(target_os = "linux")]
fn flush_volume(file: &File) -> bool {
    // Linux fsync flushes file data and metadata, including the device write cache.
    file.sync_all().is_ok()
}

struct Prepared {
    backup: Stage,
    local: Option<Stage>,
    id: (u64, u64),
    fingerprint: String,
}

impl Prepared {
    fn new(
        backup: Stage,
        local: Option<Stage>,
        path: &Path,
        original: &Snapshot,
        baseline: &str,
        text: &str,
        checkout: Option<&str>,
    ) -> Result<Self, Fault> {
        let staged = local.as_ref().unwrap_or(&backup);
        #[cfg(test)]
        if let Some(step) = SAVE_TEST_STEP.get() {
            step("before-write");
        }
        write_version(&staged.dir, "previous", original, text)?;
        #[cfg(test)]
        if let Some(step) = SAVE_TEST_STEP.get() {
            step("after-write");
        }
        let file = snapshot(&staged.dir, "previous", OFlags::RDONLY)?;
        if file.document.text != text {
            return Err(Code::FileChanged.into());
        }
        let id = identity(&file.metadata);
        let fingerprint = fingerprint(&file)?;
        staged.record(
            path,
            baseline.into(),
            id,
            fingerprint.clone(),
            Some(identity(&original.metadata)),
            checkout,
        )?;
        Ok(Self {
            backup,
            local,
            id,
            fingerprint,
        })
    }
}

fn save_inner(
    data: &Path,
    root: Root<'_>,
    path: &str,
    expected: &str,
    text: &str,
    (before_swap, after_swap, before_rollback): (impl FnOnce(), impl FnOnce(), impl FnMut(usize)),
    watch: &mut Option<Watch>,
) -> Result<SaveCommit, Fault> {
    validate_text(text)?;
    let (parent, name) = file_target(root, path)?;
    let parent_identity = identity(&parent.metadata()?);
    let current_parent = || {
        file_target(root, path)
            .and_then(|(directory, _)| Ok(directory.metadata()?))
            .is_ok_and(|metadata| identity(&metadata) == parent_identity)
    };
    let original = snapshot(&parent, name, OFlags::RDWR)?;
    if original.document.version != expected {
        return Err(Code::FileChanged.into());
    }
    if original.document.text == text {
        let saved = SaveCommit::confirm(original.document.version, &original.file, &parent, None);
        return if current_parent() && entry_matches(&parent, name, &original.metadata) {
            Ok(saved)
        } else {
            Err(Code::FileChanged.into())
        };
    }
    if original.document.line_separator.is_none() || line_separator(text).is_none() {
        return Err(Code::MixedLineEndings.into());
    }

    let original_fingerprint = fingerprint(&original)?;
    let folder = directory(root, "")?;
    let original_path = root.path.join(path);
    let checkout = root.worktree.map(Worktree::checkout).transpose()?;
    let recovery_store = |fallback| Store::for_save(&Store::location(data, fallback), &folder);
    let prepare = |fallback| {
        let store = recovery_store(fallback)?;
        let device = parent.metadata()?.dev();
        let same_volume = store.device()? == device;
        // A rollback can briefly leave both its same-volume stage and an archived copy.
        let protect = Store::can_protect(data, if same_volume { 1 } else { 2 });
        let local = if same_volume {
            None
        } else {
            Some(Store::local(data, root, device, &store)?.stage(protect)?)
        };
        let prepared = Prepared::new(
            store.stage(protect)?,
            local,
            &original_path,
            &original,
            &original_fingerprint,
            text,
            checkout.as_deref(),
        )?;
        Ok((prepared, protect))
    };
    let (
        Prepared {
            mut backup,
            mut local,
            id,
            fingerprint: replacement_fingerprint,
        },
        protect,
    ) = prepare(false).or_else(|error: Fault| match error.code {
        Code::FileChanged | Code::FileTooLarge | Code::NotText => Err(error),
        _ => prepare(true).map_err(|fallback| {
            if error.code == Code::DiskFull {
                error
            } else {
                fallback
            }
        }),
    })?;
    let confirm = |version, file: &File, stage| {
        let mut saved = SaveCommit::confirm(version, file, &parent, Some(stage));
        saved.recovery_warning = !protect;
        saved
    };
    let (validated_parent, _) = file_target(root, path)?;
    if identity(&validated_parent.metadata()?) != parent_identity
        || snapshot(&validated_parent, name, OFlags::RDONLY)?
            .document
            .version
            != expected
    {
        return Err(Code::FileChanged.into());
    }

    let name_c = CString::new(name).map_err(|_| Code::FileBlocked)?;
    before_swap();
    let exchanged = local.as_mut().unwrap_or(&mut backup);
    exchanged.swap(&parent, &name_c)?;
    after_swap();
    let displaced_original = exchanged
        .previous_identity()
        .map_err(|_| exchanged.unverified(&parent, &name_c, &original_path))?
        == identity(&original.metadata);
    let is_replacement = |file: &Snapshot| {
        identity(&file.metadata) == id
            && fingerprint(file).is_ok_and(|value| value == replacement_fingerprint)
    };
    let parent_is_current = current_parent();
    let still_installed = || {
        current_parent()
            && snapshot(&parent, name, OFlags::RDONLY).is_ok_and(|file| is_replacement(&file))
    };
    let rollback = |stage: &mut Stage, before_rollback| {
        if !still_installed() {
            return Err(stage.unverified(&parent, &name_c, &original_path));
        }
        stage.rollback(
            (&parent, &name_c, &original_path),
            id,
            current_parent,
            is_replacement,
            before_rollback,
        )
    };
    // The installed snapshot was already checked byte for byte before the flush.
    // Recheck its directory entry and change times without reading the file a second time.
    let still_verified =
        |metadata: &Metadata| current_parent() && entry_matches(&parent, name, metadata);

    if let Some(mut stage) = local {
        let installed = snapshot(&parent, name, OFlags::RDONLY);
        let mut archive = |stage: &Stage, expected: Option<&str>, interrupted: bool| {
            let displaced = snapshot(&stage.dir, "previous", OFlags::RDONLY)?;
            let baseline = fingerprint(&displaced)?;
            if expected.is_some_and(|expected| baseline != expected) {
                return Err(Code::FileChanged.into());
            }
            let copy = |backup: &mut Stage| -> Result<(), Fault> {
                let saved = copy_version(&backup.dir, &displaced, &baseline)?;
                let copied = snapshot(&backup.dir, "previous", OFlags::RDONLY)?;
                let (installed_id, prepared) = if interrupted {
                    (identity(&copied.metadata), saved.clone())
                } else {
                    (id, replacement_fingerprint.clone())
                };
                backup.record(
                    &original_path,
                    saved,
                    installed_id,
                    prepared,
                    None,
                    checkout.as_deref(),
                )?;
                backup.keep();
                Ok(())
            };
            if let Err(error) = copy(&mut backup) {
                // An app-data volume can have enough space for a directory but
                // fail while copying its first file. Try a private store elsewhere.
                if !matches!(
                    error.code,
                    Code::DiskFull | Code::RecoveryUnavailable | Code::Disk | Code::FileMissing
                ) {
                    return Err(error);
                }
                let mut fallback = recovery_store(true)
                    .and_then(|store| store.stage(protect))
                    .map_err(|_| error)?;
                copy(&mut fallback)?;
                backup = fallback;
            }
            let current = snapshot_open(displaced.file.try_clone()?, 1)?;
            if fingerprint(&current)? != baseline {
                return Err(Code::FileChanged.into());
            }
            // Keep reading the original inode after unlink, even if the next
            // check discovers an overlap and reports a failed save.
            *watch = Some(Watch::new(
                displaced.file,
                backup.dir.try_clone()?,
                baseline,
            ));
            Ok(())
        };
        if let Ok(installed) = installed {
            if parent_is_current && is_replacement(&installed) {
                let archived = if displaced_original {
                    archive(&stage, Some(&original_fingerprint), false)
                } else {
                    Err(Code::FileChanged.into())
                };
                let error = match archived {
                    Ok(()) => {
                        let saved =
                            confirm(installed.document.version, &installed.file, &stage.dir);
                        if saved.durable && backup.flush_copy() {
                            stage.discard().map_err(|_| backup.recovery())?;
                        }
                        if !still_verified(&installed.metadata) {
                            return Err(backup.recovery());
                        }
                        return Ok(saved);
                    }
                    Err(error) => error,
                };
                rollback(&mut stage, before_rollback)?;
                if parent.sync_all().is_err()
                    || archive(&stage, Some(&replacement_fingerprint), true).is_err()
                    || !backup.flush_copy()
                {
                    return Err(stage.recovery());
                }
                stage.discard().map_err(|_| backup.recovery())?;
                return Err(error);
            }
        }
        // The checkout moved or the installed file was replaced. Preserve what was displaced.
        if !displaced_original {
            return Err(stage.unverified(&parent, &name_c, &original_path));
        }
        if archive(&stage, None, false).is_ok() {
            parent.sync_all().map_err(|_| stage.recovery())?;
            if !backup.flush_copy() {
                return Err(stage.recovery());
            }
            stage.discard().map_err(|_| backup.recovery())?;
            return Err(backup.recovery());
        }
        return Err(stage.recovery());
    }

    if let Ok(installed) = snapshot(&parent, name, OFlags::RDONLY) {
        if parent_is_current && is_replacement(&installed) {
            // A rename may change ctime. Compare inode, mtime, metadata and bytes here.
            if displaced_original
                && snapshot(&backup.dir, "previous", OFlags::RDONLY)
                    .and_then(|displaced| fingerprint(&displaced))
                    .is_ok_and(|displaced| displaced == original_fingerprint)
            {
                let saved = confirm(installed.document.version, &installed.file, &backup.dir);
                return if still_verified(&installed.metadata) {
                    Ok(saved)
                } else {
                    Err(backup.recovery())
                };
            }
            rollback(&mut backup, before_rollback)?;
            return Err(Code::FileChanged.into());
        }
    }
    if !displaced_original {
        return Err(backup.unverified(&parent, &name_c, &original_path));
    }
    Err(backup.recovery())
}

#[cfg(test)]
thread_local! {
    static SAVE_TEST_STEP: std::cell::Cell<Option<fn(&str)>> = const { std::cell::Cell::new(None) };
    static FAIL_COMMIT_SYNC: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    static AFTER_COMMIT_SYNC: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
        path::PathBuf,
        sync::{
            atomic::{AtomicU64, Ordering},
            Barrier,
        },
    };

    fn save_inner(
        data: &Path,
        root: Root<'_>,
        path: &str,
        expected: &str,
        text: &str,
        before_swap: impl FnOnce(),
        after_swap: impl FnOnce(),
    ) -> Result<String, Fault> {
        super::save_inner(
            data,
            root,
            path,
            expected,
            text,
            (before_swap, after_swap, |_| {}),
            &mut None,
        )
        .map(|saved| saved.version)
    }

    fn save(root: &Path, path: &str, expected: &str, text: &str) -> Result<String, Fault> {
        let data = tempfile::tempdir().unwrap();
        Editor::default()
            .save(data.path(), Root::fixture(root), path, expected, text)
            .map(|saved| saved.version)
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let parent = std::env::temp_dir().canonicalize().unwrap();
            loop {
                let path = parent.join(format!(
                    "agent-office-editor-test-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                match fs::create_dir(&path) {
                    Ok(()) => return Self(path),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => panic!("fixture: {error}"),
                }
            }
        }

        fn put(&self, path: &str, contents: impl AsRef<[u8]>) {
            fs::write(self.0.join(path), contents).unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn checks_replacement_access_without_writing() {
        let fixture = Fixture::new();
        let file = fixture.0.join("notes.txt");
        fixture.put("notes.txt", "Original\n");
        let root = Root::fixture(&fixture.0);
        assert_eq!(
            replacement_version(root, "notes.txt").unwrap(),
            read(root, "notes.txt").unwrap().version
        );
        fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(read(root, "notes.txt").is_ok());
        assert_eq!(
            replacement_version(root, "notes.txt").unwrap_err().code,
            Code::FileReadOnly
        );
        assert_eq!(fs::read_to_string(file).unwrap(), "Original\n");
    }

    #[test]
    fn reports_an_external_replacement_before_returning_the_saved_version() {
        for (exchange, requested, code) in [
            (false, "draft", Code::SaveOverlapped),
            (true, "draft", Code::SaveOverlapped),
            (true, "original", Code::FileChanged),
        ] {
            let checkout = Fixture::new();
            let data = Fixture::new();
            checkout.put("file.txt", "original");
            checkout.put("new.txt", "other");
            let root = Root::fixture(&checkout.0);
            let version = read(root, "file.txt").unwrap().version;
            let (from, to) = (checkout.0.join("new.txt"), checkout.0.join("file.txt"));
            AFTER_COMMIT_SYNC.set(Some(Box::new(move || {
                if exchange {
                    fs::rename(from, to).unwrap();
                } else {
                    fs::write(to, "other").unwrap();
                }
            })));
            let fault = Editor::default()
                .save(&data.0, root, "file.txt", &version, requested)
                .unwrap_err();
            assert_eq!(fault.code, code);
            assert_eq!(
                fs::read_to_string(checkout.0.join("file.txt")).unwrap(),
                "other"
            );
        }
    }

    #[test]
    fn a_successful_exchange_confirms_its_durability_before_draft_cleanup() {
        let checkout = Fixture::new();
        let data = Fixture::new();
        checkout.put("file.txt", "original");
        let root = Root::fixture(&checkout.0);
        let version = read(root, "file.txt").unwrap().version;
        FAIL_COMMIT_SYNC.set(Some(false));
        let saved = Editor::default()
            .save(&data.0, root, "file.txt", &version, "draft")
            .unwrap();
        assert_eq!(FAIL_COMMIT_SYNC.replace(None), Some(true));
        assert_eq!(
            fs::read_to_string(checkout.0.join("file.txt")).unwrap(),
            "draft"
        );
        assert!(!saved.durable);
    }

    #[test]
    fn measure_save_durability_when_requested() {
        if std::env::var_os("MOSSBAND_MEASURE_SAVE").is_none() {
            return;
        }
        let checkout = Fixture::new();
        let data = Fixture::new();
        checkout.put("file.txt", "original");
        let root = Root::fixture(&checkout.0);
        let editor = Editor::default();
        for bytes in [8 * 1024, 1024 * 1024] {
            let mut samples = Vec::new();
            for run in 0..24 {
                let text = (if run % 2 == 0 { "a" } else { "b" }).repeat(bytes);
                let version = read(root, "file.txt").unwrap().version;
                let start = std::time::Instant::now();
                editor
                    .save(&data.0, root, "file.txt", &version, &text)
                    .unwrap();
                samples.push(start.elapsed().as_secs_f64() * 1000.0);
            }
            samples.sort_by(f64::total_cmp);
            println!(
                "{bytes} bytes n={} median={:.2}ms p95={:.2}ms",
                samples.len(),
                samples[12],
                samples[22]
            );
        }
    }

    #[test]
    fn saves_a_file_on_a_separate_volume() {
        let Some(volume) = std::env::var_os("MOSSBAND_TEST_VOLUME") else {
            return;
        };
        let data = tempfile::tempdir().unwrap();
        let checkout = tempfile::tempdir_in(volume).unwrap();
        let path = checkout.path().canonicalize().unwrap();
        assert_ne!(
            path.metadata().unwrap().dev(),
            data.path().metadata().unwrap().dev()
        );
        let source = path.join("file.txt");
        fs::write(&source, "original").unwrap();
        let no_swap = std::env::var_os("MOSSBAND_TEST_NO_SWAP").is_some();
        if !no_swap {
            fs::set_permissions(&source, fs::Permissions::from_mode(0o640)).unwrap();
        }
        let entries = || -> std::collections::BTreeSet<_> {
            fs::read_dir(&path)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect()
        };
        let original_entries = entries();
        let mut outside = fs::OpenOptions::new().write(true).open(&source).unwrap();
        let root = Root::fixture(&path);
        let disk = read(root, "file.txt").unwrap();
        let editor = Editor::default();
        let result = editor.save(data.path(), root, "file.txt", &disk.version, "draft");
        if no_swap {
            assert_eq!(result.unwrap_err().code, Code::FileExchangeUnsupported);
            assert_eq!(fs::read_to_string(source).unwrap(), "original");
            assert_eq!(entries(), original_entries);
            assert!(editor.recoveries(data.path()).unwrap().entries.is_empty());
            return;
        }
        result.unwrap();
        assert_eq!(fs::read_to_string(&source).unwrap(), "draft");
        assert_eq!(fs::read_dir(&path).unwrap().count(), 1);
        let history =
            || serde_json::to_value(editor.recoveries(data.path()).unwrap().entries).unwrap();
        let entry = &history()[0];
        assert_eq!(entry["changed"], false);
        let backup = Path::new(entry["path"].as_str().unwrap());
        assert!(backup.starts_with(data.path().canonicalize().unwrap()));
        assert_eq!(fs::read_to_string(backup).unwrap(), "original");
        assert_eq!(fs::metadata(backup).unwrap().mode() & 0o777, 0o640);
        assert_eq!(
            fs::metadata(backup.parent().unwrap()).unwrap().mode() & 0o777,
            0o700,
        );
        assert_eq!(outside.metadata().unwrap().nlink(), 0);
        outside.set_len(0).unwrap();
        outside.write_all(b"late write").unwrap();
        outside.sync_all().unwrap();
        for _ in 0..50 {
            if fs::read_to_string(backup).unwrap() == "late write" {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(fs::read_to_string(backup).unwrap(), "late write");
        assert_eq!(fs::metadata(backup).unwrap().mode() & 0o777, 0o640);
        assert_eq!(history()[0]["changed"], true);
        assert_eq!(fs::read_to_string(&source).unwrap(), "draft");
    }

    #[test]
    fn an_interrupted_cross_volume_save_stays_out_of_git() {
        use std::process::Command;

        let (Some(volume), Some(app_volume)) = (
            std::env::var_os("MOSSBAND_TEST_VOLUME"),
            std::env::var_os("MOSSBAND_TEST_APP_VOLUME"),
        ) else {
            return;
        };
        let git = |path: &Path, args: &[&str]| {
            let output = Command::new("git")
                .arg("-C")
                .arg(path)
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{:?}", output);
            output.stdout
        };
        if let Some(checkout) = std::env::var_os("MOSSBAND_TEST_INTERRUPTED_CHECKOUT") {
            let path = PathBuf::from(checkout);
            let data = PathBuf::from(std::env::var_os("MOSSBAND_TEST_INTERRUPTED_DATA").unwrap());
            let workspace = crate::workspace::Workspace::new(data.clone(), Default::default());
            workspace.register(&path).unwrap();
            let room = workspace
                .snapshot(true)
                .unwrap()
                .rooms
                .into_iter()
                .find(|room| room.path == path)
                .unwrap();
            let tree = workspace.resolve(&room.id).unwrap();
            let root = Root::worktree(&tree);
            let version = read(root, "file.txt").unwrap().version;
            let _ = save_inner(
                &data,
                root,
                "file.txt",
                &version,
                "unpublished draft",
                || {
                    git(&path, &["add", "-A"]);
                    fs::write(data.join("during-save"), git(&path, &["ls-files"])).unwrap();
                    std::process::Command::new("/bin/kill")
                        .args(["-KILL", &std::process::id().to_string()])
                        .status()
                        .unwrap();
                },
                || {},
            );
            panic!("the save did not stop at the exchange");
        }

        use std::os::unix::process::ExitStatusExt;
        let checkout = tempfile::tempdir_in(volume).unwrap();
        let data = tempfile::tempdir_in(app_volume).unwrap();
        let path = checkout.path().canonicalize().unwrap();
        let app = data.path().canonicalize().unwrap();
        assert_ne!(
            path.metadata().unwrap().dev(),
            app.metadata().unwrap().dev()
        );
        git(&path, &["init", "-q"]);
        fs::write(path.join("file.txt"), "original").unwrap();
        git(&path, &["add", "file.txt"]);
        git(
            &path,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--no-gpg-sign",
                "-qm",
                "base",
            ],
        );
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "editor::tests::an_interrupted_cross_volume_save_stays_out_of_git",
            ])
            .env("MOSSBAND_TEST_INTERRUPTED_CHECKOUT", &path)
            .env("MOSSBAND_TEST_INTERRUPTED_DATA", &app)
            .output()
            .unwrap();
        assert_eq!(output.status.signal(), Some(libc::SIGKILL), "{output:?}");
        assert_eq!(fs::read(app.join("during-save")).unwrap(), b"file.txt\n");
        assert!(git(&path, &["status", "--porcelain"]).is_empty());
        assert_eq!(
            fs::read_to_string(path.join("file.txt")).unwrap(),
            "original"
        );
        let history = Editor::default().recoveries(&app).unwrap().entries;
        let history = serde_json::to_value(history).unwrap();
        assert!(history.as_array().unwrap().iter().any(|entry| {
            entry["interrupted"] == true
                && entry["path"].as_str().is_some_and(|path| {
                    fs::read_to_string(path).is_ok_and(|text| text == "unpublished draft")
                })
        }));
    }

    #[test]
    fn restores_the_external_file_that_arrived_during_rollback() {
        let checkout = Fixture::new();
        let data = Fixture::new();
        checkout.put("file.txt", "first");
        checkout.put("external.txt", "latest");
        let target = checkout.0.join("file.txt");
        let root = Root::fixture(&checkout.0);
        let initial = read(root, "file.txt").unwrap();
        let late = fs::OpenOptions::new().write(true).open(&target).unwrap();
        let fault = super::save_inner(
            &data.0,
            root,
            "file.txt",
            &initial.version,
            "draft",
            (
                || {},
                || (&late).write_all(b"later").unwrap(),
                |attempt| {
                    if attempt == 0 {
                        fs::rename(checkout.0.join("external.txt"), &target).unwrap();
                    }
                },
            ),
            &mut None,
        )
        .unwrap_err();
        assert_eq!(fs::read_to_string(&target).unwrap(), "latest");
        assert_eq!(fault.code, Code::SaveOverlapped);
        assert_eq!(fs::read_to_string(fault.value.unwrap()).unwrap(), "later");
    }

    fn race_rollback(checkout: &Fixture, data: &Fixture, writes: &[&str]) -> Fault {
        checkout.put("file.txt", "first");
        let target = checkout.0.join("file.txt");
        let root = Root::fixture(&checkout.0);
        let initial = read(root, "file.txt").unwrap();
        let late = fs::OpenOptions::new().write(true).open(&target).unwrap();
        super::save_inner(
            &data.0,
            root,
            "file.txt",
            &initial.version,
            "draft",
            (
                || {},
                || (&late).write_all(b"later").unwrap(),
                |attempt| {
                    if let Some(text) = writes.get(attempt) {
                        checkout.put("external.txt", text);
                        fs::rename(checkout.0.join("external.txt"), &target).unwrap();
                    }
                },
            ),
            &mut None,
        )
        .unwrap_err()
    }

    #[test]
    fn restores_the_third_external_save_that_raced_compensation() {
        let checkout = Fixture::new();
        let data = Fixture::new();
        let error = race_rollback(&checkout, &data, &["second", "third"]);
        assert_eq!(
            fs::read_to_string(checkout.0.join("file.txt")).unwrap(),
            "third"
        );
        assert_eq!(error.code, Code::SaveOverlapped);
        assert_eq!(fs::read_to_string(error.value.unwrap()).unwrap(), "second");
    }

    #[test]
    fn restores_an_in_place_write_that_raced_compensation() {
        let checkout = Fixture::new();
        let data = Fixture::new();
        checkout.put("file.txt", "first");
        let target = checkout.0.join("file.txt");
        let root = Root::fixture(&checkout.0);
        let initial = read(root, "file.txt").unwrap();
        let late = fs::OpenOptions::new().write(true).open(&target).unwrap();
        let fault = super::save_inner(
            &data.0,
            root,
            "file.txt",
            &initial.version,
            "draft",
            (
                || {},
                || (&late).write_all(b"later").unwrap(),
                |attempt| match attempt {
                    0 => {
                        checkout.put("external.txt", "second");
                        fs::rename(checkout.0.join("external.txt"), &target).unwrap();
                    }
                    1 => fs::write(&target, "latest in place").unwrap(),
                    _ => (),
                },
            ),
            &mut None,
        )
        .unwrap_err();
        assert_eq!(fs::read_to_string(&target).unwrap(), "latest in place");
        assert_eq!(fault.code, Code::SaveOverlapped);
        assert_eq!(fs::read_to_string(fault.value.unwrap()).unwrap(), "second");
    }

    #[test]
    fn reports_both_paths_when_the_last_rollback_exchange_races() {
        let checkout = Fixture::new();
        let data = Fixture::new();
        let target = checkout.0.join("file.txt");
        let error = race_rollback(&checkout, &data, &["second", "third", "fourth"]);
        assert_eq!(fs::read_to_string(&target).unwrap(), "third");
        let fault = serde_json::to_value(error).unwrap();
        assert_eq!(fault["code"], "saveRecoveryUnverified");
        assert_eq!(fault["detail"], target.to_str().unwrap());
        let previous = fault["value"].as_str().unwrap();
        let root = directory(Root::fixture(&checkout.0), "").unwrap();
        let store = Store::for_save(&Store::location(&data.0, false), &root).unwrap();
        let after_normal_retention = std::time::SystemTime::now() + Duration::from_secs(8 * 86400);
        store.sweep(after_normal_retention, false).unwrap();
        assert_eq!(fs::read_to_string(previous).unwrap(), "fourth");
        // The record still identifies an unrelated inode if publishing the
        // unverified marker failed.
        let stage = Path::new(previous).parent().unwrap();
        fs::rename(
            stage.join("record-unverified.json"),
            stage.join("record.json"),
        )
        .unwrap();
        store.sweep(after_normal_retention, false).unwrap();
        assert_eq!(fs::read_to_string(previous).unwrap(), "fourth");
    }

    #[test]
    fn cross_volume_staging_supports_linked_and_separate_git_administration() {
        use crate::workspace::tests::{fixture_git, Fixture as Repository};
        let (Some(checkout_volume), Some(app_volume)) = (
            std::env::var_os("MOSSBAND_TEST_VOLUME"),
            std::env::var_os("MOSSBAND_TEST_APP_VOLUME"),
        ) else {
            return;
        };
        for (linked, remote_admin) in [(false, false), (true, false), (true, true)] {
            let checkout = tempfile::tempdir_in(&checkout_volume).unwrap();
            let app = tempfile::tempdir_in(&app_volume).unwrap();
            let checkout = checkout.path().canonicalize().unwrap();
            let data = app.path().canonicalize().unwrap();
            let primary = checkout.join("primary");
            fs::create_dir(&primary).unwrap();
            let admin = (if remote_admin { &data } else { &checkout }).join("metadata");
            fixture_git(
                &primary,
                &[
                    "init",
                    "-q",
                    "--template=",
                    "--separate-git-dir",
                    admin.to_str().unwrap(),
                ],
            );
            Repository::commit(&primary);
            let path = if linked {
                let path = checkout.join("linked");
                fixture_git(
                    &primary,
                    &["worktree", "add", "-q", "--detach", path.to_str().unwrap()],
                );
                path
            } else {
                primary.clone()
            };
            let workspace = crate::workspace::Workspace::new(data.clone(), Default::default());
            workspace.register(&primary).unwrap();
            let id = workspace
                .snapshot(true)
                .unwrap()
                .rooms
                .into_iter()
                .find(|room| room.path == path)
                .unwrap()
                .id;
            let tree = workspace.resolve(&id).unwrap();
            let root = Root::worktree(&tree);
            let version = read(root, "readme.txt").unwrap().version;
            let status = || {
                let output = std::process::Command::new("/usr/bin/git")
                    .current_dir(&path)
                    .args(["status", "--porcelain"])
                    .output()
                    .unwrap();
                assert!(output.status.success(), "{output:?}");
                output.stdout
            };
            save_inner(
                &data,
                root,
                "readme.txt",
                &version,
                "replacement",
                || {
                    fixture_git(&path, &["add", "-A"]);
                    assert!(status().is_empty());
                },
                || {},
            )
            .unwrap();
            assert_eq!(
                fs::read_to_string(path.join("readme.txt")).unwrap(),
                "replacement"
            );
            assert_eq!(status(), b" M readme.txt\n");
        }
    }

    #[test]
    fn watches_the_replacement_after_rolling_back_a_cross_volume_conflict() {
        let Some(volume) = std::env::var_os("MOSSBAND_TEST_VOLUME") else {
            return;
        };
        let data = tempfile::tempdir().unwrap();
        let checkout = tempfile::tempdir_in(volume).unwrap();
        let path = checkout.path().canonicalize().unwrap();
        let source = path.join("file.txt");
        fs::write(&source, "original").unwrap();
        let root = Root::fixture(&path);
        let version = read(root, "file.txt").unwrap().version;
        let mut replacement = None;
        let mut watch = None;
        let error = super::save_inner(
            data.path(),
            root,
            "file.txt",
            &version,
            "draft",
            (
                || fs::write(&source, "external edit before exchange").unwrap(),
                || replacement = Some(fs::OpenOptions::new().write(true).open(&source).unwrap()),
                |_| {},
            ),
            &mut watch,
        )
        .unwrap_err();
        assert_eq!(error.code, Code::FileChanged);
        assert_eq!(
            fs::read_to_string(&source).unwrap(),
            "external edit before exchange"
        );
        assert_eq!(fs::read_dir(&path).unwrap().count(), 1);
        let mut replacement = replacement.unwrap();
        assert_eq!(replacement.metadata().unwrap().nlink(), 0);
        replacement.set_len(0).unwrap();
        replacement
            .write_all(b"external edit to rolled-back replacement")
            .unwrap();
        replacement.sync_all().unwrap();
        assert!(watch.as_mut().unwrap().refresh());
        let history = serde_json::to_value(Store::read(data.path()).unwrap().entries).unwrap();
        let entry = &history[0];
        assert_eq!(entry["changed"], true);
        assert_eq!(
            fs::read_to_string(entry["path"].as_str().unwrap()).unwrap(),
            "external edit to rolled-back replacement"
        );
    }

    #[test]
    fn saves_when_primary_recovery_is_unusable_or_inside_the_checkout() {
        let checkout = Fixture::new();
        checkout.put("file.txt", "original");
        let outside = Fixture::new();
        outside.put("editor-recovery", "corrupt history location");
        let inside = checkout.0.join("app");
        fs::create_dir(&inside).unwrap();
        let root = Root::fixture(&checkout.0);
        let editor = Editor::default();
        for data in [&outside.0, &inside] {
            let prior = read(root, "file.txt").unwrap();
            let draft = format!("draft for {}", data.file_name().unwrap().to_str().unwrap());
            editor
                .save(data, root, "file.txt", &prior.version, &draft)
                .unwrap();
            let history = serde_json::to_value(editor.recoveries(data).unwrap().entries).unwrap();
            let saved = Path::new(history[0]["path"].as_str().unwrap());
            assert!(!saved.starts_with(&checkout.0));
            assert_eq!(fs::read_to_string(saved).unwrap(), prior.text);
            assert_eq!(read(root, "file.txt").unwrap().text, draft);
            fs::remove_dir_all(Store::location(data, true)).unwrap();
        }
        assert!(fs::read_dir(inside).unwrap().next().is_none());
        assert_eq!(
            fs::read_to_string(outside.0.join("editor-recovery")).unwrap(),
            "corrupt history location"
        );
    }

    #[test]
    fn a_full_volume_keeps_the_original_or_uses_another_recovery_location() {
        let Some(volume) = std::env::var_os("MOSSBAND_TEST_FULL_VOLUME") else {
            return;
        };
        let data = Fixture::new();
        let image = tempfile::tempdir_in(volume).unwrap();
        let image_path = image.path().canonicalize().unwrap();
        let source = image_path.join("file.txt");
        fs::write(&source, "original").unwrap();
        let mut filler = File::create(image_path.join("filler")).unwrap();
        assert_ne!(
            source.metadata().unwrap().dev(),
            data.0.metadata().unwrap().dev()
        );
        let block = vec![b'x'; 1024 * 1024];
        let ran_out =
            (0..128).any(
                |_| match filler.write_all(&block).and_then(|_| filler.sync_all()) {
                    Ok(()) => false,
                    Err(error) => {
                        assert_eq!(error.raw_os_error(), Some(libc::ENOSPC));
                        true
                    }
                },
            );
        assert!(ran_out, "the test requires a small, disposable disk image");
        let editor = Editor::default();
        let root = Root::fixture(&image_path);
        let version = read(root, "file.txt").unwrap().version;
        let draft = "x".repeat(MAX_BYTES);
        let fault = editor
            .save(&data.0, root, "file.txt", &version, &draft)
            .unwrap_err();
        assert_eq!(fault.code, Code::DiskFull);
        assert_eq!(fs::read_to_string(&source).unwrap(), "original");
        assert_eq!(fs::read_dir(&image_path).unwrap().count(), 2);
        assert_eq!(draft.len(), MAX_BYTES);

        // Put the app-data directory on that same full image. A save on
        // the host volume can still keep its history in the private fallback.
        data.put("file.txt", &draft);
        let root = Root::fixture(&data.0);
        let version = read(root, "file.txt").unwrap().version;
        editor
            .save(&image_path, root, "file.txt", &version, "host draft")
            .unwrap();
        assert_eq!(read(root, "file.txt").unwrap().text, "host draft");
        let history =
            serde_json::to_value(editor.recoveries(&image_path).unwrap().entries).unwrap();
        let saved = Path::new(history[0]["path"].as_str().unwrap());
        assert!(!saved.starts_with(&image_path));
        assert_eq!(fs::read_to_string(saved).unwrap(), draft);
        fs::remove_dir_all(Store::location(&image_path, true)).unwrap();
    }

    #[test]
    fn keeps_writes_to_the_displaced_inode_after_save_returns() {
        let fixture = Fixture::new();
        let tree = fixture.0.join("tree");
        fs::create_dir(&tree).unwrap();
        fixture.put("tree/file.txt", "base");
        let path = tree.join("file.txt");
        let data = fixture.0.join("app");
        fs::create_dir(&data).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let mut outside = fs::OpenOptions::new().write(true).open(&path).unwrap();
        let version = read(Root::fixture(&tree), "file.txt").unwrap().version;
        let editor = Editor::default();
        editor
            .save(&data, Root::fixture(&tree), "file.txt", &version, "draft")
            .unwrap();
        let history = || serde_json::to_value(editor.recoveries(&data).unwrap().entries).unwrap();
        assert_eq!(history()[0]["changed"], false);
        outside.set_len(0).unwrap();
        outside.write_all(b"late write").unwrap();
        outside.sync_all().unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "draft");
        assert_eq!(fs::read_dir(&tree).unwrap().count(), 1);
        assert_eq!(
            outside.metadata().unwrap().nlink(),
            1,
            "the old inode must still have a recovery path"
        );
        let entry = &history()[0];
        assert_eq!(entry["changed"], true);
        assert_eq!(entry["original"], path.to_str().unwrap());
        let saved = Path::new(entry["path"].as_str().unwrap());
        assert!(saved.starts_with(&data));
        assert_eq!(fs::read_to_string(saved).unwrap(), "late write");
        assert_eq!(fs::metadata(saved).unwrap().mode() & 0o777, 0o640);
        assert_eq!(
            fs::metadata(saved.parent().unwrap()).unwrap().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn restores_an_extended_attribute_changed_at_the_exchange() {
        let fixture = Fixture::new();
        fixture.put("file.txt", "base");
        let path = fixture.0.join("file.txt");
        let file = File::open(&path).unwrap();
        #[cfg(target_os = "macos")]
        let attribute = c"local.mossband.test";
        #[cfg(target_os = "linux")]
        let attribute = c"user.mossband.test";
        let set = |value: &[u8]| {
            rustix::fs::fsetxattr(&file, attribute, value, rustix::fs::XattrFlags::empty())
                .unwrap();
        };
        #[cfg(target_os = "macos")]
        set(b"first");
        let data = tempfile::tempdir().unwrap();
        let version = read(Root::fixture(&fixture.0), "file.txt").unwrap().version;
        let result = save_inner(
            data.path(),
            Root::fixture(&fixture.0),
            "file.txt",
            &version,
            "draft",
            || set(b"second"),
            || {},
        );
        assert_eq!(result.unwrap_err().code, Code::FileChanged);
        assert_eq!(
            fs::metadata(path).unwrap().ino(),
            file.metadata().unwrap().ino()
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn refuses_replacement_that_would_drop_a_linux_inode_policy() {
        let fixture = Fixture::new();
        fixture.put("file.txt", "original");
        let path = fixture.0.join("file.txt");
        let file = File::open(&path).unwrap();
        let flags = rustix::fs::ioctl_getflags(&file).unwrap();
        rustix::fs::ioctl_setflags(&file, flags | rustix::fs::IFlags::NODUMP).unwrap();
        let version = read(Root::fixture(&fixture.0), "file.txt").unwrap().version;

        let error = save(&fixture.0, "file.txt", &version, "draft").unwrap_err();

        assert_eq!(error.code, Code::FileMetadataUnsupported);
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(
            fs::metadata(&path).unwrap().ino(),
            file.metadata().unwrap().ino()
        );
        assert!(rustix::fs::ioctl_getflags(&file)
            .unwrap()
            .contains(rustix::fs::IFlags::NODUMP));
    }

    #[test]
    fn refuses_to_save_text_with_mixed_line_endings() {
        let fixture = Fixture::new();
        for original in ["first\r\nsecond\nthird\r\n", "first\rsecond\nthird\r"] {
            fixture.put("file.txt", original);
            let document = read(Root::fixture(&fixture.0), "file.txt").unwrap();
            assert_eq!(document.text, original);
            assert_eq!(document.line_separator, None);
            assert_eq!(
                save(&fixture.0, "file.txt", &document.version, "draft\n")
                    .unwrap_err()
                    .code,
                Code::MixedLineEndings
            );
            assert_eq!(
                fs::read_to_string(fixture.0.join("file.txt")).unwrap(),
                original
            );
        }
    }

    #[test]
    fn opens_and_saves_text_preserving_mode_and_disk_bytes() {
        let fixture = Fixture::new();
        fs::create_dir(fixture.0.join("src")).unwrap();
        let path = "src/index.ts";
        fixture.put(path, "export const value = 1;\r\n");
        fs::set_permissions(fixture.0.join(path), fs::Permissions::from_mode(0o755)).unwrap();
        let first = read(Root::fixture(&fixture.0), path).unwrap();
        assert_eq!(first.text, "export const value = 1;\r\n");
        assert_eq!(first.line_separator, Some("\r\n"));
        let saved = "export const value = '한글';\r\n";
        let version = save(&fixture.0, path, &first.version, saved).unwrap();
        assert_eq!(fs::read(fixture.0.join(path)).unwrap(), saved.as_bytes());
        assert_eq!(
            fs::metadata(fixture.0.join(path)).unwrap().mode() & 0o777,
            0o755
        );
        assert_eq!(
            read(Root::fixture(&fixture.0), path).unwrap().version,
            version
        );
        assert_eq!(fs::read_dir(fixture.0.join("src")).unwrap().count(), 1);
        assert_eq!(
            save(&fixture.0, path, &version, "")
                .map(|_| fs::read(fixture.0.join(path)).unwrap())
                .unwrap(),
            b""
        );
    }

    #[test]
    fn rejects_traversal_links_sensitive_and_non_text_files() {
        let fixture = Fixture::new();
        let outside = Fixture::new();
        outside.put("outside.ts", "outside");
        fixture.put("ordinary.ts", "hello");
        fixture.put(".ENV.production", "blocked");
        fixture.put("credentials.json", "blocked");
        fixture.put("private.PEM", "blocked");
        fixture.put("binary", [0x00, 0x01]);
        fixture.put("invalid-utf8", [0xff]);
        fixture.put("large.txt", vec![b'a'; MAX_BYTES + 1]);
        symlink(outside.0.join("outside.ts"), fixture.0.join("link.ts")).unwrap();
        symlink(&outside.0, fixture.0.join("linked-dir")).unwrap();
        fs::hard_link(outside.0.join("outside.ts"), fixture.0.join("hard.ts")).unwrap();
        for path in [
            "../outside.ts",
            "/ordinary.ts",
            "./ordinary.ts",
            "dir//ordinary.ts",
            "linked-dir/outside.ts",
            "link.ts",
            "hard.ts",
            ".ENV.production",
            "credentials.json",
            "private.PEM",
            "binary",
            "invalid-utf8",
            "large.txt",
        ] {
            assert!(
                read(Root::fixture(&fixture.0), path).is_err(),
                "read {path}"
            );
            assert!(
                save(&fixture.0, path, "", "replacement").is_err(),
                "save {path}"
            );
        }
        assert!(list(Root::fixture(&fixture.0), "linked-dir").is_err());
        let listing = list(Root::fixture(&fixture.0), "").unwrap();
        assert_eq!(
            listing
                .entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            ["binary", "invalid-utf8", "ordinary.ts"]
        );
        assert_eq!(
            fs::read_to_string(outside.0.join("outside.ts")).unwrap(),
            "outside"
        );
    }

    #[test]
    fn rejects_modified_or_replaced_files_and_never_recreates_deleted_files() {
        let fixture = Fixture::new();
        let path = "file.txt";
        fixture.put(path, "base");
        let version = read(Root::fixture(&fixture.0), path).unwrap().version;
        fixture.put(path, "peer");
        assert_eq!(
            save(&fixture.0, path, &version, "draft").unwrap_err().code,
            Code::FileChanged
        );
        assert_eq!(fs::read_to_string(fixture.0.join(path)).unwrap(), "peer");
        let current = read(Root::fixture(&fixture.0), path).unwrap().version;
        fixture.put("replacement.txt", "peer");
        fs::rename(fixture.0.join("replacement.txt"), fixture.0.join(path)).unwrap();
        assert_eq!(
            save(&fixture.0, path, &current, "draft").unwrap_err().code,
            Code::FileChanged
        );
        fs::remove_file(fixture.0.join(path)).unwrap();
        assert_eq!(
            save(&fixture.0, path, &current, "draft").unwrap_err().code,
            Code::FileMissing
        );
        assert!(!fixture.0.join(path).exists());
    }

    #[test]
    fn restores_an_external_edit_that_overlaps_the_atomic_exchange() {
        let fixture = Fixture::new();
        let data = tempfile::tempdir().unwrap();
        let path = "file.txt";
        fixture.put(path, "base");
        let version = read(Root::fixture(&fixture.0), path).unwrap().version;
        let error = save_inner(
            data.path(),
            Root::fixture(&fixture.0),
            path,
            &version,
            "draft",
            || fixture.put(path, "peer"),
            || {},
        )
        .unwrap_err();
        assert_eq!(error.code, Code::FileChanged);
        assert_eq!(fs::read_to_string(fixture.0.join(path)).unwrap(), "peer");
        assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
        let version = read(Root::fixture(&fixture.0), path).unwrap().version;
        let error = save_inner(
            data.path(),
            Root::fixture(&fixture.0),
            path,
            &version,
            "never installed",
            || fs::remove_file(fixture.0.join(path)).unwrap(),
            || {},
        )
        .unwrap_err();
        assert_eq!(error.code, Code::FileMissing);
        assert!(!fixture.0.join(path).exists());
    }

    #[test]
    fn concurrent_requests_from_same_version_can_commit_only_once() {
        let fixture = Fixture::new();
        fixture.put("file.txt", "base");
        let version = read(Root::fixture(&fixture.0), "file.txt").unwrap().version;
        let barrier = Barrier::new(2);
        let editor = Editor::default();
        let data = tempfile::tempdir().unwrap();
        let attempt = |text| {
            barrier.wait();
            editor.save(
                data.path(),
                Root::fixture(&fixture.0),
                "file.txt",
                &version,
                text,
            )
        };
        let (left, right) = std::thread::scope(|scope| {
            let left = scope.spawn(|| attempt("left"));
            let right = scope.spawn(|| attempt("right"));
            (left.join().unwrap(), right.join().unwrap())
        });
        let (expected, conflict) = if left.is_ok() {
            ("left", right)
        } else {
            ("right", left)
        };
        assert_eq!(conflict.unwrap_err().code, Code::FileChanged);
        assert_eq!(
            fs::read_to_string(fixture.0.join("file.txt")).unwrap(),
            expected
        );
    }

    #[test]
    fn exposes_a_recovery_path_when_a_directory_moves_during_exchange() {
        let fixture = Fixture::new();
        let data = tempfile::tempdir().unwrap();
        fs::create_dir(fixture.0.join("src")).unwrap();
        fixture.put("src/file.txt", "base");
        let version = read(Root::fixture(&fixture.0), "src/file.txt")
            .unwrap()
            .version;
        let error = save_inner(
            data.path(),
            Root::fixture(&fixture.0),
            "src/file.txt",
            &version,
            "draft",
            || {
                fs::rename(fixture.0.join("src"), fixture.0.join("moved")).unwrap();
                fixture.put("moved/file.txt", "external draft");
            },
            || {},
        )
        .unwrap_err();
        assert_eq!(error.code, Code::SaveOverlapped);
        let recovery = error.value.as_deref().unwrap();
        assert!(Path::new(recovery).starts_with(data.path().canonicalize().unwrap()));
        assert_eq!(fs::read_to_string(recovery).unwrap(), "external draft");
    }

    #[test]
    fn keeps_writes_to_the_replacement_after_it_is_rolled_back() {
        let fixture = Fixture::new();
        let data = tempfile::tempdir().unwrap();
        fixture.put("file.txt", "base");
        let path = fixture.0.join("file.txt");
        let mut opened = None;
        let version = read(Root::fixture(&fixture.0), "file.txt").unwrap().version;
        let error = save_inner(
            data.path(),
            Root::fixture(&fixture.0),
            "file.txt",
            &version,
            "draft",
            || fixture.put("file.txt", "peer"),
            || opened = Some(fs::OpenOptions::new().write(true).open(&path).unwrap()),
        )
        .unwrap_err();
        assert_eq!(error.code, Code::FileChanged);
        assert_eq!(fs::read_to_string(&path).unwrap(), "peer");
        let mut opened = opened.unwrap();
        opened.set_len(0).unwrap();
        opened.write_all(b"late replacement write").unwrap();
        let history =
            serde_json::to_value(Editor::default().recoveries(data.path()).unwrap().entries)
                .unwrap();
        assert_eq!(history[0]["changed"], true);
        let recovery = history[0]["path"].as_str().unwrap();
        assert_eq!(
            fs::read_to_string(recovery).unwrap(),
            "late replacement write"
        );
    }
}

#[cfg(test)]
fn kill_test_process() -> ! {
    // SIGKILL can arrive after kill returns. Unwinding would clean up the very files
    // a sudden process exit is supposed to leave behind.
    let sent = unsafe { libc::kill(libc::getpid(), libc::SIGKILL) };
    assert_eq!(
        sent,
        0,
        "sending SIGKILL: {}",
        std::io::Error::last_os_error()
    );
    loop {
        std::thread::park();
    }
}

#[cfg(test)]
mod review4_interrupted {
    use super::*;
    use std::{fs, os::unix::process::ExitStatusExt, process::Command, time::SystemTime};

    const PHASE: &str = "MOSSBAND_SAVE_TEST_PHASE";
    const ENTERED: &str = "only copy of text entered before the crash";

    fn kill_at(phase: &str) {
        if std::env::var(PHASE).as_deref() == Ok(phase) {
            kill_test_process();
        }
    }

    #[test]
    fn review4_interrupted_save_child() {
        let Some(run) = std::env::var_os("MOSSBAND_REVIEW4_INTERRUPTED") else {
            return;
        };
        let run = Path::new(&run);
        let checkout = run.join("checkout");
        let root = Root::fixture(&checkout);
        let disk = read(root, "first.txt").unwrap();
        SAVE_TEST_STEP.set(Some(kill_at));
        AFTER_COMMIT_SYNC
            .with(|step| *step.borrow_mut() = Some(Box::new(|| kill_at("after-flush"))));
        let _ = save_inner(
            &run.join("app"),
            root,
            "first.txt",
            &disk.version,
            ENTERED,
            (
                || {
                    kill_at("before-swap");
                    if matches!(
                        std::env::var(PHASE).as_deref(),
                        Ok("before-rollback" | "after-rollback")
                    ) {
                        fs::write(checkout.join("first.txt"), "external edit").unwrap();
                    }
                },
                || kill_at("after-swap"),
                |_| kill_at("before-rollback"),
            ),
            &mut None,
        );
        panic!("save did not reach the interruption point");
    }

    fn fixture() -> tempfile::TempDir {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        fs::create_dir(base.join("checkout")).unwrap();
        fs::create_dir(base.join("app")).unwrap();
        fs::write(base.join("checkout/first.txt"), "original on disk").unwrap();
        fs::write(base.join("checkout/second.txt"), "other original").unwrap();
        temp
    }

    fn crash(base: &Path, phase: &str) {
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "editor::review4_interrupted::review4_interrupted_save_child",
            ])
            .env("MOSSBAND_REVIEW4_INTERRUPTED", base)
            .env(PHASE, phase)
            .status()
            .unwrap();
        assert_eq!(child.signal(), Some(libc::SIGKILL), "{phase}");
    }

    fn entries(editor: &Editor, data: &Path) -> Vec<serde_json::Value> {
        serde_json::to_value(editor.recoveries(data).unwrap().entries)
            .unwrap()
            .as_array()
            .unwrap()
            .to_vec()
    }

    #[test]
    fn review4_ordinary_saves_preserve_interrupted_text() {
        let run = fixture();
        let base = run.path().canonicalize().unwrap();
        let checkout = base.join("checkout");
        let app = base.join("app");
        crash(&base, "before-swap");

        let editor = Editor::default();
        let history = entries(&editor, &app);
        assert_eq!(history[0]["interrupted"], true);
        let path = Path::new(history[0]["path"].as_str().unwrap());
        let id = history[0]["remove"].as_str().unwrap();
        assert_eq!(
            editor.preview_recovery(&app, id).unwrap().document.text,
            ENTERED
        );
        assert!(!app.join("editor-drafts").exists());

        let root = Root::fixture(&checkout);
        for n in 0..16 {
            let version = read(root, "second.txt").unwrap().version;
            editor
                .save(
                    &app,
                    root,
                    "second.txt",
                    &version,
                    &format!("other save {n}"),
                )
                .unwrap();
        }
        let store = Store::for_save(
            &Store::location(&app, false),
            &File::open(&checkout).unwrap(),
        )
        .unwrap();
        store
            .sweep(
                SystemTime::now() + Duration::from_secs(8 * 24 * 60 * 60),
                false,
            )
            .unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), ENTERED);
        assert_eq!(
            fs::read_to_string(checkout.join("first.txt")).unwrap(),
            "original on disk"
        );
        assert_eq!(
            editor.preview_recovery(&app, id).unwrap().document.text,
            ENTERED
        );
        editor.remove_recovery(&app, id).unwrap();
        assert!(!path.exists());
        assert_eq!(
            editor.preview_recovery(&app, id).unwrap_err().code,
            Code::FileChanged
        );
        assert!(!entries(&editor, &app)
            .iter()
            .any(|entry| entry["interrupted"] == true));
    }

    #[test]
    fn opening_a_recovery_checks_the_compared_file_before_switching_buffers() {
        let run = fixture();
        let base = run.path().canonicalize().unwrap();
        let checkout = base.join("checkout");
        let original = checkout.join("first.txt");
        let data = base.join("app");
        let root = Root::fixture(&checkout);
        crash(&base, "before-swap");

        let editor = Editor::default();
        let history = entries(&editor, &data);
        let id = history[0]["preview"].as_str().unwrap();
        assert!(history[0]["created"].as_u64().is_some());
        let source = || editor.preview_recovery(&data, id).unwrap();
        let preview = source().compare(Some(root));
        assert!(preview.matches_checkout);
        let compared_version = preview.disk.unwrap().version;
        let drafts = draft::Drafts::default();
        fs::write(&original, "external edit").unwrap();
        assert_eq!(
            drafts
                .open_recovery(&data, root, source(), &compared_version, None)
                .err()
                .unwrap()
                .code,
            Code::FileChanged
        );
        let version = read(root, "first.txt").unwrap().version;
        let (path, opened) = drafts
            .open_recovery(&data, root, source(), &version, None)
            .unwrap();
        assert_eq!(path, "first.txt");
        let opened = serde_json::to_value(opened).unwrap();
        assert_eq!(opened["draftText"], ENTERED);
        assert_eq!(fs::read_to_string(&original).unwrap(), "external edit");
        let stamp = serde_json::from_value(serde_json::json!({
            "ticket": opened["ticket"],
            "sequence": 1
        }))
        .unwrap();
        drafts
            .write(&data, stamp, &version, "another draft")
            .unwrap();
        assert_eq!(
            drafts
                .open_recovery(&data, root, source(), &version, None)
                .err()
                .unwrap()
                .code,
            Code::RecoveryDraftExists
        );
        assert_eq!(fs::read_to_string(&original).unwrap(), "external edit");

        fs::rename(&original, checkout.join("before.txt")).unwrap();
        fs::write(&original, "new file at the same path").unwrap();
        assert!(!source().compare(Some(root)).matches_checkout);
        assert_eq!(
            drafts
                .open_recovery(&data, root, source(), &version, None)
                .err()
                .unwrap()
                .code,
            Code::WorktreeChanged
        );
    }

    #[test]
    fn completed_recovery_can_be_compared_but_does_not_get_a_delete_action() {
        let run = fixture();
        let base = run.path().canonicalize().unwrap();
        let checkout = base.join("checkout");
        let data = base.join("app");
        let root = Root::fixture(&checkout);
        let editor = Editor::default();
        let version = read(root, "first.txt").unwrap().version;
        editor
            .save(&data, root, "first.txt", &version, ENTERED)
            .unwrap();
        let history = entries(&editor, &data);
        let id = history[0]["preview"].as_str().unwrap();
        assert!(history[0]["remove"].is_null());
        let compared = editor
            .preview_recovery(&data, id)
            .unwrap()
            .compare(Some(root));
        assert!(compared.matches_checkout);
        assert_eq!(compared.text, "original on disk");
        assert_eq!(compared.disk.unwrap().text, ENTERED);
        assert_eq!(
            editor.remove_recovery(&data, id).unwrap_err().code,
            Code::FileChanged
        );
    }

    #[test]
    fn a_process_killed_at_each_save_step_keeps_the_last_available_copy() {
        for phase in [
            "before-write",
            "after-write",
            "before-swap",
            "after-swap",
            "after-flush",
            "before-rollback",
            "after-rollback",
        ] {
            let run = fixture();
            let base = run.path().canonicalize().unwrap();
            crash(&base, phase);
            let data = base.join("app");
            let disk = fs::read_to_string(base.join("checkout/first.txt")).unwrap();
            let editor = Editor::default();
            let history = entries(&editor, &data);
            let interrupted_id = || {
                history
                    .first()
                    .and_then(|entry| entry["remove"].as_str())
                    .unwrap_or_else(|| {
                        panic!("{phase}: no interrupted save to remove in {history:?}")
                    })
            };
            match phase {
                "before-write" => {
                    assert_eq!(disk, "original on disk");
                    assert!(history.is_empty());
                }
                "after-write" | "before-swap" => {
                    assert_eq!(disk, "original on disk");
                    let id = interrupted_id();
                    assert_eq!(
                        editor.preview_recovery(&data, id).unwrap().document.text,
                        ENTERED
                    );
                }
                "after-rollback" => {
                    assert_eq!(disk, "external edit");
                    let id = interrupted_id();
                    assert_eq!(
                        editor.preview_recovery(&data, id).unwrap().document.text,
                        ENTERED
                    );
                }
                "before-rollback" => {
                    assert_eq!(disk, ENTERED);
                    let previous = history[0]["path"].as_str().unwrap();
                    assert_eq!(fs::read_to_string(previous).unwrap(), "external edit");
                }
                _ => {
                    assert_eq!(disk, ENTERED);
                    assert_eq!(history[0]["remove"], serde_json::Value::Null);
                    let previous = history[0]["path"].as_str().unwrap();
                    assert_eq!(fs::read_to_string(previous).unwrap(), "original on disk");
                }
            }
        }
    }

    #[test]
    fn full_interrupted_history_warns_and_saves_without_evicting_kept_text() {
        let run = fixture();
        let base = run.path().canonicalize().unwrap();
        let app = base.join("app");
        let checkout = base.join("checkout");
        let editor = Editor::default();
        let root = Root::fixture(&checkout);
        let protected = || {
            entries(&editor, &app)
                .into_iter()
                .filter_map(|entry| entry["remove"].as_str().map(str::to_owned))
                .collect::<std::collections::BTreeSet<_>>()
        };
        for _ in 0..16 {
            crash(&base, "before-swap");
        }
        let kept = protected();
        assert_eq!(kept.len(), 16);
        assert_eq!(
            editor.recoveries(&app).unwrap().fault.unwrap().code,
            Code::RecoveryProtectionFull
        );

        for phase in ["after-write", "before-swap"] {
            crash(&base, phase);
            assert_eq!(protected(), kept);
        }
        let version = read(root, "second.txt").unwrap().version;
        let saved = editor
            .save(
                &app,
                root,
                "second.txt",
                &version,
                "saved despite the limit",
            )
            .unwrap();
        assert!(saved.recovery_warning);
        assert_eq!(
            fs::read_to_string(checkout.join("second.txt")).unwrap(),
            "saved despite the limit"
        );
        assert_eq!(protected(), kept);

        editor.remove_recovery(&app, kept.first().unwrap()).unwrap();
        assert_eq!(
            editor.recoveries(&app).unwrap().fault.unwrap().code,
            Code::RecoveryInterruptedUnkept,
        );
        assert!(
            Store::can_protect(&app, 1),
            "deleting a recovery frees one slot"
        );
        crash(&base, "before-swap");
        let after = protected();
        assert_eq!(after.len(), 16, "{:?}", entries(&editor, &app));
    }
}

#[cfg(test)]
mod review4_language {
    use super::*;

    #[test]
    fn hidden_shell_configuration_stays_private() {
        let checkout = tempfile::tempdir().unwrap();
        let root = checkout.path().canonicalize().unwrap();
        std::fs::write(root.join(".zshrc"), "export FOREST=green").unwrap();
        std::fs::write(root.join("setup.sh"), "export FOREST=green").unwrap();
        let root = Root::fixture(&root);
        let listing = list(root, "").unwrap();
        assert!(listing.entries.iter().any(|entry| entry.name == "setup.sh"));
        assert!(!listing.entries.iter().any(|entry| entry.name == ".zshrc"));
        assert_eq!(read(root, ".zshrc").err().unwrap().code, Code::FileBlocked);
    }
}
