mod recovery;

use crate::{
    fault::{Code, Fault},
    workspace::Worktree,
};
pub use recovery::Recovery;
use recovery::{fingerprint, Store};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::CString,
    fs::{File, Metadata},
    io::{Read, Write},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::{Component, Path},
    sync::Mutex,
};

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    text: String,
    pub version: String,
    line_separator: Option<&'static str>,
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

fn allowed_name(name: &str) -> bool {
    let lower = name.to_lowercase();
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

fn directory(root: Root<'_>, relative: &str) -> Result<File, Fault> {
    let worktree = root.worktree;
    let root = root.path;
    if root.parent().is_none()
        || std::env::var_os("HOME").is_some_and(|home| root == Path::new(&home))
        || root.iter().any(|part| {
            part.to_str().is_some_and(|part| {
                let name = part.to_lowercase();
                sensitive_name(&name)
                    || matches!(name.as_str(), ".ssh" | ".gnupg" | ".aws" | ".git")
            })
        })
        || relative.len() > 4096
    {
        return Err(Code::FileBlocked.into());
    }
    let mut current = File::from(fs::open("/", DIRECTORY, Mode::empty())?);
    for part in root.components() {
        match part {
            Component::RootDir => (),
            Component::Normal(name) => {
                current = File::from(fs::openat(&current, name, DIRECTORY, Mode::empty())?);
            }
            _ => return Err(Code::FileBlocked.into()),
        }
    }
    let metadata = current.metadata()?;
    if let Some(tree) = worktree {
        if !tree.matches_root(&metadata) {
            return Err(Code::WorktreeChanged.into());
        }
        tree.verify()?;
    }
    let device = metadata.dev();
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
                && stat.st_size <= MAX_BYTES as _)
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
    let entry = fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if FileType::from_raw_mode(entry.st_mode) != FileType::RegularFile || entry.st_nlink != 1 {
        return Err(Code::FileBlocked.into());
    }
    let file = File::from(fs::openat(
        parent,
        name,
        access | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let before = file.metadata()?;
    if !before.is_file() || before.nlink() != 1 {
        return Err(Code::FileBlocked.into());
    }
    if before.len() > MAX_BYTES as u64 {
        return Err(Code::FileTooLarge.into());
    }
    let mut text = String::new();
    (&file)
        .take(MAX_BYTES as u64 + 1)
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
    if metadata.nlink() != 1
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

pub fn read(root: Root<'_>, path: &str) -> Result<Document, Fault> {
    let (parent, name) = file_target(root, path)?;
    Ok(snapshot(&parent, name, OFlags::RDONLY)?.document)
}

#[derive(Default)]
pub struct Editor {
    saving: Mutex<()>,
}

impl Editor {
    pub fn save(
        &self,
        data: &Path,
        root: Root<'_>,
        path: &str,
        expected: &str,
        text: &str,
    ) -> Result<String, Fault> {
        let _save = self
            .saving
            .lock()
            .map_err(|_| Fault::from(Code::SaveUnknown))?;
        save_inner(data, root, path, expected, text, || {}, || {})
    }

    pub fn recoveries(&self, data: &Path) -> Result<Vec<Recovery>, Fault> {
        let _save = self
            .saving
            .lock()
            .map_err(|_| Fault::from(Code::SaveUnknown))?;
        Store::read(data)
    }
}

fn save_inner(
    data: &Path,
    root: Root<'_>,
    path: &str,
    expected: &str,
    text: &str,
    before_swap: impl FnOnce(),
    after_swap: impl FnOnce(),
) -> Result<String, Fault> {
    validate_text(text)?;
    let (parent, name) = file_target(root, path)?;
    let original = snapshot(&parent, name, OFlags::RDWR)?;
    if original.document.version != expected {
        return Err(Code::FileChanged.into());
    }
    if original.document.text == text {
        return Ok(original.document.version);
    }
    if original.document.line_separator.is_none() || line_separator(text).is_none() {
        return Err(Code::MixedLineEndings.into());
    }

    let original_fingerprint = fingerprint(&original)?;
    let store = Store::for_save(data, &directory(root, "")?, parent.metadata()?.dev())?;
    let mut stage = store.stage()?;
    let mut replacement = File::from(fs::openat(
        &stage.dir,
        "previous",
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )?);
    replacement.write_all(text.as_bytes())?;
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
    replacement.sync_all()?;
    let replacement_identity = identity(&replacement.metadata()?);
    let prepared = snapshot(&stage.dir, "previous", OFlags::RDONLY)?;
    if prepared.document.text != text {
        return Err(Code::FileChanged.into());
    }
    let replacement_fingerprint = fingerprint(&prepared)?;
    stage.record(
        &root.path.join(path),
        original_fingerprint.clone(),
        replacement_identity,
        replacement_fingerprint.clone(),
    )?;
    let parent_identity = identity(&parent.metadata()?);
    let (current_parent, _) = file_target(root, path)?;
    if identity(&current_parent.metadata()?) != parent_identity
        || snapshot(&current_parent, name, OFlags::RDONLY)?
            .document
            .version
            != expected
    {
        return Err(Code::FileChanged.into());
    }

    let name_c = CString::new(name).map_err(|_| Code::FileBlocked)?;
    before_swap();
    stage.swap(&parent, &name_c)?;
    after_swap();
    let is_replacement = |file: &Snapshot| {
        identity(&file.metadata) == replacement_identity
            && fingerprint(file).is_ok_and(|value| value == replacement_fingerprint)
    };
    let parent_is_current = file_target(root, path)
        .and_then(|(directory, _)| Ok(directory.metadata()?))
        .is_ok_and(|metadata| identity(&metadata) == parent_identity);

    if let Ok(installed) = snapshot(&parent, name, OFlags::RDONLY) {
        if !parent_is_current || !is_replacement(&installed) {
            return Err(stage.recovery());
        }
        // A rename may change ctime. Compare inode, mtime, metadata and bytes here.
        if snapshot(&stage.dir, "previous", OFlags::RDONLY)
            .and_then(|displaced| fingerprint(&displaced))
            .is_ok_and(|displaced| displaced == original_fingerprint)
        {
            return Ok(installed.document.version);
        }
        // Put a racing external write back at its original path. During rollback
        // another writer may take our place. Keep that inode if we get it back.
        if stage.swap(&parent, &name_c).is_ok()
            && snapshot(&stage.dir, "previous", OFlags::RDONLY)
                .is_ok_and(|file| is_replacement(&file))
        {
            return Err(Code::FileChanged.into());
        }
    }
    Err(stage.recovery())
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

    fn save(root: &Path, path: &str, expected: &str, text: &str) -> Result<String, Fault> {
        let data = tempfile::tempdir().unwrap();
        Editor::default().save(data.path(), Root::fixture(root), path, expected, text)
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
        let history = || serde_json::to_value(editor.recoveries(&data).unwrap()).unwrap();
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
        let attribute = c"local.mossband.test";
        let set = |value: &[u8]| {
            assert_eq!(
                unsafe {
                    libc::fsetxattr(
                        file.as_raw_fd(),
                        attribute.as_ptr(),
                        value.as_ptr().cast(),
                        value.len(),
                        0,
                        0,
                    )
                },
                0
            );
        };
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
            serde_json::to_value(Editor::default().recoveries(data.path()).unwrap()).unwrap();
        assert_eq!(history[0]["changed"], true);
        let recovery = history[0]["path"].as_str().unwrap();
        assert_eq!(
            fs::read_to_string(recovery).unwrap(),
            "late replacement write"
        );
    }
}
