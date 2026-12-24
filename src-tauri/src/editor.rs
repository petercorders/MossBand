use crate::workspace::Worktree;
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::{CStr, CString, OsStr},
    fs::{File, Metadata},
    io::{Read, Write},
    os::{
        fd::AsRawFd,
        unix::{ffi::OsStrExt, fs::MetadataExt},
    },
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_ENTRIES: usize = 2_000;
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

#[derive(Debug, Serialize)]
pub struct Error {
    code: &'static str,
    message: String,
}

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn blocked() -> Self {
        Self::new(
            "blocked",
            "이 경로 또는 파일은 편집기에서 접근할 수 없습니다.",
        )
    }

    fn conflict() -> Self {
        Self::new("conflict", "디스크의 파일이 변경되었습니다.")
    }
}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        match error.raw_os_error() {
            Some(libc::ENOENT) => {
                Self::new("missing", "파일 또는 폴더가 이동되었거나 삭제되었습니다.")
            }
            Some(libc::ELOOP | libc::ENOTDIR) => Self::blocked(),
            _ => Self::new("io", format!("디스크 작업 실패 · {error}")),
        }
    }
}

impl From<rustix::io::Errno> for Error {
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
pub struct Document {
    text: String,
    pub version: String,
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

fn directory(root: Root<'_>, relative: &str) -> Result<File, Error> {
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
        return Err(Error::blocked());
    }
    let mut current = File::from(fs::open("/", DIRECTORY, Mode::empty())?);
    for part in root.components() {
        match part {
            Component::RootDir => (),
            Component::Normal(name) => {
                current = File::from(fs::openat(&current, name, DIRECTORY, Mode::empty())?);
            }
            _ => return Err(Error::blocked()),
        }
    }
    let metadata = current.metadata()?;
    if let Some(tree) = worktree {
        if !tree.matches_root(&metadata) {
            return Err(Error::new(
                "worktree",
                "파일을 열기 전에 워크트리가 변경되었습니다.",
            ));
        }
        tree.verify()
            .map_err(|error| Error::new("worktree", error))?;
    }
    let device = metadata.dev();
    if !relative.is_empty() {
        for part in relative.split('/') {
            if !allowed_name(part) {
                return Err(Error::blocked());
            }
            current = File::from(fs::openat(&current, part, DIRECTORY, Mode::empty())?);
            if current.metadata()?.dev() != device {
                return Err(Error::blocked());
            }
        }
    }
    Ok(current)
}

fn file_target<'a>(root: Root<'_>, path: &'a str) -> Result<(File, &'a str), Error> {
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    if path.len() > 4096 || path.starts_with('/') || !allowed_name(name) {
        return Err(Error::blocked());
    }
    Ok((directory(root, parent)?, name))
}

pub fn list(root: Root<'_>, path: &str) -> Result<Listing, Error> {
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

fn validate_text(text: &str) -> Result<(), Error> {
    if text.len() > MAX_BYTES {
        return Err(Error::new(
            "unsupported",
            "1 MiB 이하의 UTF-8 텍스트만 편집할 수 있습니다.",
        ));
    }
    if text
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t' | '\u{c}'))
    {
        return Err(Error::new(
            "unsupported",
            "UTF-8 텍스트 파일만 편집할 수 있습니다.",
        ));
    }
    Ok(())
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

fn snapshot(parent: &File, name: &str, access: OFlags) -> Result<Snapshot, Error> {
    let entry = fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if FileType::from_raw_mode(entry.st_mode) != FileType::RegularFile || entry.st_nlink != 1 {
        return Err(Error::blocked());
    }
    let file = File::from(fs::openat(
        parent,
        name,
        access | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let before = file.metadata()?;
    if !before.is_file() || before.nlink() != 1 {
        return Err(Error::blocked());
    }
    if before.len() > MAX_BYTES as u64 {
        return Err(Error::new(
            "unsupported",
            "1 MiB 이하의 UTF-8 텍스트만 편집할 수 있습니다.",
        ));
    }
    let mut text = String::new();
    (&file)
        .take(MAX_BYTES as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidData {
                Error::new("unsupported", "UTF-8 텍스트 파일만 편집할 수 있습니다.")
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
        return Err(Error::conflict());
    }
    let content_version = content_version(&metadata, &text);
    let document = Document {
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

pub fn read(root: Root<'_>, path: &str) -> Result<Document, Error> {
    let (parent, name) = file_target(root, path)?;
    Ok(snapshot(&parent, name, OFlags::RDONLY)?.document)
}

// The same-filesystem staging directory keeps the replacement and any displaced
// version private. A completed swap leaves the old inode here for inspection.
struct Stage<'a> {
    parent: &'a File,
    name: String,
    dir: File,
    keep: bool,
}

impl<'a> Stage<'a> {
    fn create(parent: &'a File) -> Result<Self, Error> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        for _ in 0..64 {
            let name = format!(
                ".agent-office-recovery-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            match fs::mkdirat(parent, name.as_str(), Mode::RWXU) {
                Ok(()) => {
                    let dir =
                        File::from(fs::openat(parent, name.as_str(), DIRECTORY, Mode::empty())?);
                    return Ok(Self {
                        parent,
                        name,
                        dir,
                        keep: false,
                    });
                }
                Err(rustix::io::Errno::EXIST) => continue,
                Err(error) => return Err(error.into()),
            }
        }
        Err(Error::new("io", "임시 저장 경로를 만들 수 없습니다."))
    }

    // Both names must exist, and the displaced inode stays in the staging directory.
    fn swap(&mut self, name: &CStr) -> Result<(), Error> {
        if unsafe {
            libc::renameatx_np(
                self.dir.as_raw_fd(),
                c"previous".as_ptr(),
                self.parent.as_raw_fd(),
                name.as_ptr(),
                libc::RENAME_SWAP,
            )
        } != 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        self.keep = true;
        Ok(())
    }

    fn recovery(&self, root: &Path, path: &str) -> Error {
        let parent = Path::new(path).parent().unwrap_or(Path::new(""));
        let mut resolved = [0; libc::PATH_MAX as usize];
        let staging =
            if unsafe { libc::fcntl(self.dir.as_raw_fd(), libc::F_GETPATH, resolved.as_mut_ptr()) }
                == 0
            {
                let bytes = unsafe { CStr::from_ptr(resolved.as_ptr()) }.to_bytes();
                PathBuf::from(OsStr::from_bytes(bytes))
            } else {
                root.join(parent).join(&self.name)
            };
        let recovery = staging.join("previous");
        Error::new(
            "recovery",
            format!(
                "저장과 디스크 변경이 겹쳤습니다. 교환 과정에서 분리된 파일을 보관했습니다 · {}",
                recovery.display()
            ),
        )
    }
}

impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::unlinkat(&self.dir, "previous", AtFlags::empty());
            let _ = fs::unlinkat(self.parent, self.name.as_str(), AtFlags::REMOVEDIR);
        }
    }
}

#[derive(Default)]
pub struct Editor {
    saving: Mutex<()>,
}

impl Editor {
    pub fn save(
        &self,
        root: Root<'_>,
        path: &str,
        expected: &str,
        text: &str,
    ) -> Result<String, Error> {
        let _save = self
            .saving
            .lock()
            .map_err(|_| Error::new("unknown", "편집기 저장 상태를 확인할 수 없습니다."))?;
        save_inner(root, path, expected, text, || {})
    }
}

fn save_inner(
    root: Root<'_>,
    path: &str,
    expected: &str,
    text: &str,
    before_swap: impl FnOnce(),
) -> Result<String, Error> {
    validate_text(text)?;
    let (parent, name) = file_target(root, path)?;
    let original = snapshot(&parent, name, OFlags::RDWR)?;
    if original.document.version != expected {
        return Err(Error::conflict());
    }
    if original.document.text == text {
        return Ok(original.document.version);
    }

    let mut stage = Stage::create(&parent)?;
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
    let parent_identity = identity(&parent.metadata()?);
    let (current_parent, _) = file_target(root, path)?;
    if identity(&current_parent.metadata()?) != parent_identity
        || snapshot(&current_parent, name, OFlags::RDONLY)?
            .document
            .version
            != expected
    {
        return Err(Error::conflict());
    }

    let name_c = CString::new(name).map_err(|_| Error::blocked())?;
    before_swap();
    stage.swap(&name_c)?;
    let is_replacement = |file: &Snapshot| {
        identity(&file.metadata) == replacement_identity && file.document.text == text
    };
    let parent_is_current = file_target(root, path)
        .and_then(|(directory, _)| Ok(directory.metadata()?))
        .is_ok_and(|metadata| identity(&metadata) == parent_identity);

    if let Ok(installed) = snapshot(&parent, name, OFlags::RDONLY) {
        if !parent_is_current || !is_replacement(&installed) {
            return Err(stage.recovery(root.path, path));
        }
        // A rename may change ctime. Compare inode, mtime, metadata and bytes here.
        if snapshot(&stage.dir, "previous", OFlags::RDONLY)
            .is_ok_and(|displaced| displaced.content_version == original.content_version)
        {
            stage.keep = false;
            return Ok(installed.document.version);
        }
        // Put a racing external write back at its original path. During rollback
        // another writer may take our place. Keep that inode if we get it back.
        if stage.swap(&name_c).is_ok()
            && snapshot(&stage.dir, "previous", OFlags::RDONLY)
                .is_ok_and(|file| is_replacement(&file))
        {
            stage.keep = false;
            return Err(Error::conflict());
        }
    }
    Err(stage.recovery(root.path, path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
        path::PathBuf,
        sync::Barrier,
    };

    fn save(root: &Path, path: &str, expected: &str, text: &str) -> Result<String, Error> {
        Editor::default().save(Root::fixture(root), path, expected, text)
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
    fn opens_and_saves_text_preserving_mode_and_disk_bytes() {
        let fixture = Fixture::new();
        fs::create_dir(fixture.0.join("src")).unwrap();
        let path = "src/index.ts";
        fixture.put(path, "export const value = 1;\r\n");
        fs::set_permissions(fixture.0.join(path), fs::Permissions::from_mode(0o755)).unwrap();
        let first = read(Root::fixture(&fixture.0), path).unwrap();
        assert_eq!(first.text, "export const value = 1;\r\n");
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
            "conflict"
        );
        assert_eq!(fs::read_to_string(fixture.0.join(path)).unwrap(), "peer");
        let current = read(Root::fixture(&fixture.0), path).unwrap().version;
        fixture.put("replacement.txt", "peer");
        fs::rename(fixture.0.join("replacement.txt"), fixture.0.join(path)).unwrap();
        assert_eq!(
            save(&fixture.0, path, &current, "draft").unwrap_err().code,
            "conflict"
        );
        fs::remove_file(fixture.0.join(path)).unwrap();
        assert_eq!(
            save(&fixture.0, path, &current, "draft").unwrap_err().code,
            "missing"
        );
        assert!(!fixture.0.join(path).exists());
    }

    #[test]
    fn restores_an_external_edit_that_overlaps_the_atomic_exchange() {
        let fixture = Fixture::new();
        let path = "file.txt";
        fixture.put(path, "base");
        let version = read(Root::fixture(&fixture.0), path).unwrap().version;
        let error = save_inner(Root::fixture(&fixture.0), path, &version, "draft", || {
            fixture.put(path, "peer")
        })
        .unwrap_err();
        assert_eq!(error.code, "conflict");
        assert_eq!(fs::read_to_string(fixture.0.join(path)).unwrap(), "peer");
        assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
        let version = read(Root::fixture(&fixture.0), path).unwrap().version;
        let error = save_inner(
            Root::fixture(&fixture.0),
            path,
            &version,
            "never installed",
            || fs::remove_file(fixture.0.join(path)).unwrap(),
        )
        .unwrap_err();
        assert_eq!(error.code, "missing");
        assert!(!fixture.0.join(path).exists());
    }

    #[test]
    fn concurrent_requests_from_same_version_can_commit_only_once() {
        let fixture = Fixture::new();
        fixture.put("file.txt", "base");
        let version = read(Root::fixture(&fixture.0), "file.txt").unwrap().version;
        let barrier = Barrier::new(2);
        let editor = Editor::default();
        let attempt = |text| {
            barrier.wait();
            editor.save(Root::fixture(&fixture.0), "file.txt", &version, text)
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
        assert_eq!(conflict.unwrap_err().code, "conflict");
        assert_eq!(
            fs::read_to_string(fixture.0.join("file.txt")).unwrap(),
            expected
        );
    }

    #[test]
    fn exposes_a_recovery_path_when_a_directory_moves_during_exchange() {
        let fixture = Fixture::new();
        fs::create_dir(fixture.0.join("src")).unwrap();
        fixture.put("src/file.txt", "base");
        let version = read(Root::fixture(&fixture.0), "src/file.txt")
            .unwrap()
            .version;
        let error = save_inner(
            Root::fixture(&fixture.0),
            "src/file.txt",
            &version,
            "draft",
            || {
                fs::rename(fixture.0.join("src"), fixture.0.join("moved")).unwrap();
                fixture.put("moved/file.txt", "external draft");
            },
        )
        .unwrap_err();
        assert_eq!(error.code, "recovery");
        let recovery = error.message.split_once(" · ").unwrap().1;
        assert!(Path::new(recovery).starts_with(fixture.0.join("moved")));
        assert_eq!(fs::read_to_string(recovery).unwrap(), "external draft");
    }
}
