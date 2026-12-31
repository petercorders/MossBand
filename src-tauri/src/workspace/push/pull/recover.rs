//! A durable record describes each possible location of an inode. Recovery settles an interrupted
//! index exchange, checks the entire worktree, then performs reversible moves which can be retried.
#[cfg(unix)]
use super::install::swap;
#[cfg(windows)]
use super::install::swap_index;
#[cfg(any(windows, test))]
use super::install::{settle_index, SWAP_INDEX};
use super::{
    finish::Outcome,
    install::{add_suffix, entries, move_exclusive, open_regular, parent, Stamp},
    *,
};
use crate::{record_file, workspace::Identity};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    ffi::OsStr,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub(super) const PREFIX: &str = "mossband-pull-recovery-";
const JOURNAL: &str = "attempt.json";
const KEEP_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);
type Inode = (u64, u64);

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Capture(Vec<Entry>);

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Entry {
    path: PathBuf,
    inode: Inode,
    mode: u32,
    size: u64,
    modified: (i64, i64),
    content: Option<String>,
}

impl Capture {
    pub(super) fn read(root: &Path) -> Result<Self, Fault> {
        // Refuse symlink ancestors before treating a path as part of the checkout.
        parent(root)?;
        let mut contents = Vec::new();
        for (path, meta) in entries(root)? {
            let location = add_suffix(root, &path);
            let Stamp(inode, mode, size, modified) = Stamp::at(&location, &meta)?;
            let content = if meta.is_file() {
                let mut file = open_regular(&location, false)?;
                let opened = file.metadata()?;
                if !opened.is_file() || Stamp::opened(&file, &opened)?.0 != inode {
                    return Err(Code::PullChanged.into());
                }
                let mut hash = Sha256::default();
                let mut block = [0; 65536];
                loop {
                    let count = file.read(&mut block)?;
                    if count == 0 {
                        break;
                    }
                    hash.update(&block[..count]);
                }
                let end = file.metadata()?;
                let Stamp(_, _, end_size, end_modified) = Stamp::opened(&file, &end)?;
                if end_size != size || end_modified != modified {
                    return Err(Code::PullChanged.into());
                }
                Some(
                    hash.finalize()
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect(),
                )
            } else if meta.is_symlink() {
                Some(format!(
                    "{:?}",
                    fs::read_link(location)?.as_os_str().as_encoded_bytes()
                ))
            } else if meta.is_dir() {
                None
            } else {
                return Err(Code::PullUnsupported.into());
            };
            contents.push(Entry {
                path,
                inode,
                mode,
                size,
                modified,
                content,
            });
        }
        Ok(Self(contents))
    }

    fn matches(&self, path: &Path) -> bool {
        Self::read(path).is_ok_and(|actual| actual == *self)
    }

    fn inode(&self) -> Inode {
        self.0.first().map_or((0, 0), |entry| entry.inode)
    }

    fn sync_files(&self, root: &Path) -> Result<(), Fault> {
        for entry in self.0.iter().rev() {
            let item = add_suffix(root, &entry.path);
            #[cfg(unix)]
            let (folder, file) = (
                entry.mode & libc::S_IFMT as u32 == libc::S_IFDIR as u32,
                entry.mode & libc::S_IFMT as u32 == libc::S_IFREG as u32,
            );
            #[cfg(windows)]
            let (folder, file) = {
                use windows_sys::Win32::Storage::FileSystem::{
                    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
                };
                if entry.mode & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Err(Code::PullUnknown.into());
                }
                let folder = entry.mode & FILE_ATTRIBUTE_DIRECTORY != 0;
                (folder, !folder)
            };
            if folder {
                sync_dir(&item)?;
            } else if file {
                sync_file(&item)?;
            }
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct PathPair {
    pub before: Option<PathBuf>,
    pub after: Option<PathBuf>,
    pub old: Option<Capture>,
    pub new: Option<Capture>,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Journal {
    checkout: String,
    archive: Option<Identity>,
    folded: bool,
    paths: Vec<PathPair>,
    original_index: Option<Capture>,
    candidate_index: Option<Capture>,
    ref_locks: Vec<(PathBuf, Identity)>,
    outcome: Outcome,
    settled_at: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Owner {
    checkout: String,
    archive: Option<Identity>,
}

fn ticket(receipts: &Path, attempt: &str) -> PathBuf {
    receipts.join("archives").join(format!("{attempt}.json"))
}

pub(super) struct Archive {
    directory: tempfile::TempDir,
    ticket: PathBuf,
    armed: bool,
}

impl Archive {
    pub(super) fn create(common: &Path, receipts: &Path, checkout: &str) -> Result<Self, Fault> {
        let directory = tempfile::Builder::new().prefix(PREFIX).tempdir_in(common)?;
        let attempt = directory
            .path()
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or(Code::PullUnknown)?;
        let ticket = ticket(receipts, attempt);
        fs::create_dir_all(ticket.parent().ok_or(Code::PullUnknown)?)?;
        let archive = Self {
            directory,
            ticket,
            armed: false,
        };
        let journal = Journal {
            checkout: checkout.to_owned(),
            archive: Some(archive_identity(archive.path())?),
            ..Journal::default()
        };
        journal.store(archive.path())?;
        record_file::store(
            &archive.ticket,
            &Owner {
                checkout: journal.checkout,
                archive: journal.archive,
            },
        )
        .map_err(|_| Code::PullUnknown)?;
        sync_dir(common)?;
        sync_dir(receipts)?;
        sync_dir(receipts.parent().ok_or(Code::PullUnknown)?)?;
        Ok(archive)
    }

    pub(super) fn path(&self) -> &Path {
        self.directory.path()
    }

    pub(super) fn arm(&mut self) {
        self.directory.disable_cleanup(true);
        self.armed = true;
    }
}

impl Drop for Archive {
    fn drop(&mut self) {
        if !self.armed {
            let _ = fs::remove_file(&self.ticket);
        }
    }
}

impl Journal {
    pub(super) fn new(
        stage: &Path,
        checkout: &str,
        folded: bool,
        paths: Vec<PathPair>,
        index: &Path,
    ) -> Result<Self, Fault> {
        Ok(Self {
            checkout: checkout.to_owned(),
            archive: Some(archive_identity(stage)?),
            folded,
            paths,
            original_index: Some({
                let original = Capture::read(&stage.join("original-index"))?;
                if !original.matches(index) {
                    return Err(Code::PullChanged.into());
                }
                original
            }),
            candidate_index: Some(Capture::read(&stage.join("index"))?),
            ..Self::default()
        })
    }

    pub(super) fn prepare(&self, stage: &Path) -> Result<(), Fault> {
        for pair in &self.paths {
            if let Some((path, capture)) = pair.after.as_ref().zip(pair.new.as_ref()) {
                capture.sync_files(&stage.join("new").join(path))?;
                sync_parents(&stage.join("new").join(path), &stage.join("new"))?;
            }
        }
        for name in [
            "original-paths.json",
            "published-paths.json",
            "checkout.txt",
        ] {
            sync_file(&stage.join(name))?;
        }
        sync_dir(&stage.join("new"))?;
        sync_dir(&stage.join("old"))?;
        self.store(stage)?;
        // record_file bounds reads. Never arm a journal that cannot be read back.
        Self::load(stage)?;
        sync_dir(stage.parent().ok_or(Code::PullUnknown)?)?;
        Ok(())
    }

    pub(super) fn record_refs(&mut self, stage: &Path, paths: Vec<PathBuf>) -> Result<(), Fault> {
        let mut locks = Vec::new();
        for path in paths {
            if let Some(id) = ref_identity(&path)? {
                locks.push((path, id));
            }
        }
        self.ref_locks = locks;
        self.store(stage)
    }

    pub(super) fn settled(&mut self, stage: &Path, outcome: Outcome) -> Result<(), Fault> {
        self.outcome = outcome;
        self.settled_at = seconds();
        self.store(stage)
    }

    fn store(&self, stage: &Path) -> Result<(), Fault> {
        record_file::store(&stage.join(JOURNAL), self).map_err(|_| Code::PullUnknown.into())
    }

    pub(super) fn load(stage: &Path) -> Result<Self, Fault> {
        let meta = fs::symlink_metadata(stage)?;
        if !meta.is_dir()
            || !stage
                .file_name()
                .and_then(OsStr::to_str)
                .is_some_and(|name| name.starts_with(PREFIX))
        {
            return Err(Code::PullUnknown.into());
        }
        let record =
            record_file::read::<Self>(&stage.join(JOURNAL)).map_err(|_| Code::PullUnknown)?;
        let archived = &record.content;
        if record.missing
            || record.newer()
            || archived.archive.as_ref() != Some(&archive_identity(stage)?)
            || archived.paths.iter().any(|pair| {
                [&pair.before, &pair.after]
                    .into_iter()
                    .flatten()
                    .any(|path| path.to_str().is_none_or(|path| !valid_path(path)))
                    || pair.before.is_some() != pair.old.is_some()
                    || pair.after.is_some() != pair.new.is_some()
            })
        {
            return Err(Code::PullUnknown.into());
        }
        Ok(record.content)
    }

    pub(super) fn sync_originals(&self, cwd: &Path, admin: &Path) -> Result<(), Fault> {
        for pair in &self.paths {
            if let Some((path, capture)) = pair.before.as_ref().zip(pair.old.as_ref()) {
                let path = cwd.join(path);
                capture.sync_files(&path)?;
                sync_parents(&path, cwd)?;
            }
        }
        sync_file(&admin.join("index"))?;
        sync_dir(admin)
    }

    pub(super) fn sync_moves(&self, stage: &Path, cwd: &Path, admin: &Path) -> Result<(), Fault> {
        for pair in &self.paths {
            for path in [&pair.before, &pair.after].into_iter().flatten() {
                sync_parents(&cwd.join(path), cwd)?;
            }
            if let Some(after) = &pair.after {
                sync_parents(&stage.join("new").join(after), &stage.join("new"))?;
            }
        }
        sync_dir(&stage.join("old"))?;
        sync_dir(admin)
    }

    pub(super) fn owned(&self, receipts: &Path, attempt: &str) -> bool {
        record_file::read::<Owner>(&ticket(receipts, attempt)).is_ok_and(|owner| {
            !owner.missing
                && !owner.newer()
                && owner.content.checkout == self.checkout
                && owner.content.archive.is_some()
                && owner.content.archive == self.archive
        })
    }

    pub(super) fn belongs(&self, tree: &Worktree) -> Result<bool, Fault> {
        Ok(self.checkout == tree.checkout()?)
    }

    pub(super) fn outcome(&self) -> Outcome {
        self.outcome
    }

    pub(super) fn conflict(&self, local: &Local) -> Option<Fault> {
        let paths: Vec<_> = self
            .paths
            .iter()
            .flat_map(|pair| [&pair.before, &pair.after])
            .flatten()
            .filter_map(|path| path.to_str().map(str::to_owned))
            .collect();
        local_conflicts(&paths, self.folded, local)
            .into_iter()
            .next()
    }

    pub(super) fn repair(
        &self,
        stage: &Path,
        tree: &Worktree,
        expected_refs: &[PathBuf],
        applied: bool,
        stable: impl Fn() -> Result<bool, Fault>,
    ) -> Result<(), Fault> {
        if self.checkout != tree.checkout()?
            || self
                .ref_locks
                .iter()
                .any(|(path, _)| !expected_refs.contains(path))
        {
            return Err(Code::PullUnknown.into());
        }
        let index = tree.admin.join("index");
        let lock = tree.admin.join("index.lock");
        let old = self.original_index.as_ref().ok_or(Code::PullUnknown)?;
        let new = self.candidate_index.as_ref().ok_or(Code::PullUnknown)?;
        // A conflict in the worktree must not strand the index between exchange steps.
        #[cfg(any(windows, test))]
        if present(&stage.join(crate::held_folder::DISPLACED))? {
            if !stable()? {
                return Err(Code::PullUnknown.into());
            }
            for path in [
                stage.join(crate::held_folder::DISPLACED),
                stage.join(SWAP_INDEX),
                index.clone(),
            ] {
                if present(&path)? && !old.matches(&path) && !new.matches(&path) {
                    return Err(Code::PullUnknown.into());
                }
            }
            settle_index(stage, &index, &lock, old.inode(), new.inode())?;
        }
        // The final entry is the shared tracking lock. Other linked checkouts
        // can fetch it independently and their lock or new tracking value is left alone.
        for path in expected_refs
            .iter()
            .take(expected_refs.len().saturating_sub(1))
        {
            if !present(path)? {
                continue;
            }
            let actual = ref_identity(path)?;
            if !self
                .ref_locks
                .iter()
                .any(|(recorded, id)| recorded == path && actual.as_ref() == Some(id))
            {
                return Err(Code::PullUnknown.into());
            }
        }

        // Plan all moves before changing the checkout. A replacement written by a user,
        // even at a later path, leaves every original where it was found.
        let mut moves = Vec::new();
        for (slot, pair) in self.paths.iter().enumerate().rev() {
            pair.repair(stage, &tree.path, slot, applied, self.folded, &mut moves)?;
        }
        if !stable()? {
            return Err(Code::PullUnknown.into());
        }
        let index_is_old = old.matches(&index);
        if !index_is_old && !new.matches(&index) {
            return Err(Code::PullUnknown.into());
        }
        let expect_lock = if cfg!(windows) || index_is_old {
            new.inode()
        } else {
            old.inode()
        };
        let lock_exists = present(&lock)?;
        if lock_exists && lock_inode(&lock) != Some(expect_lock) {
            return Err(Code::PullUnknown.into());
        }
        let actually_swap = applied == index_is_old;
        if !lock_exists && (actually_swap || !applied) {
            let (copy, captured) = if cfg!(windows) || index_is_old {
                ("index", new)
            } else {
                ("original-index", old)
            };
            let copy = stage.join(copy);
            if !captured.matches(&copy) {
                return Err(Code::PullUnknown.into());
            }
            fs::hard_link(copy, &lock)?;
        }
        for (from, to, capture) in moves {
            if !stable()? || !capture.matches(&from) {
                return Err(Code::PullUnknown.into());
            }
            move_exclusive(&from, &to)?;
            if !capture.matches(&to) {
                let _ = move_exclusive(&to, &from);
                return Err(Code::PullUnknown.into());
            }
        }
        if actually_swap {
            let (live, pending) = if index_is_old { (old, new) } else { (new, old) };
            #[cfg(windows)]
            let pending_path = stage.join(SWAP_INDEX);
            #[cfg(unix)]
            let pending_path = &lock;
            if !stable()?
                || lock_inode(&lock) != Some(expect_lock)
                || !live.matches(&index)
                || !pending.matches(pending_path.as_path())
            {
                return Err(Code::PullUnknown.into());
            }
            #[cfg(windows)]
            swap_index(stage, &index, live.inode(), pending.inode())?;
            #[cfg(unix)]
            swap(&index, &lock)?;
        }
        self.sync_moves(stage, &tree.path, &tree.admin)?;
        if !stable()? {
            return Err(Code::PullUnknown.into());
        }
        release_lock(
            stage,
            &lock,
            if applied && cfg!(unix) {
                old.inode()
            } else {
                new.inode()
            },
        )?;
        for (path, id) in &self.ref_locks {
            if ref_identity(path)?.as_ref() == Some(id) {
                release_lock(stage, path, (id.device, id.inode))?;
            }
        }
        Ok(())
    }
}

type Move<'a> = (PathBuf, PathBuf, &'a Capture);

impl PathPair {
    fn repair<'a>(
        &'a self,
        stage: &Path,
        cwd: &Path,
        slot: usize,
        applied: bool,
        folded: bool,
        moves: &mut Vec<Move<'a>>,
    ) -> Result<(), Fault> {
        let backup = stage.join("old").join(slot.to_string());
        let saved = present(&backup)?;
        let before = self.before.as_ref().map(|path| cwd.join(path));
        let aliases = self
            .before
            .as_ref()
            .zip(self.after.as_ref())
            .is_some_and(|(a, b)| {
                a == b
                    || folded
                        && a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
            });
        let mut live_new = false;
        if let Some((path, expected)) = self.after.as_ref().zip(self.new.as_ref()) {
            let staged = stage.join("new").join(path);
            let live = cwd.join(path);
            if present(&staged)? {
                if !expected.matches(&staged)
                    || applied
                    || present(&live)?
                        && !(aliases
                            && !saved
                            && self.old.as_ref().is_some_and(|old| old.matches(&live)))
                {
                    return Err(Code::PullUnknown.into());
                }
            } else {
                if !expected.matches(&live) {
                    return Err(Code::PullUnknown.into());
                }
                live_new = true;
                if !applied {
                    moves.push((live, staged, expected));
                }
            }
        }
        if let Some((live, old)) = before.as_ref().zip(self.old.as_ref()) {
            if saved {
                if !old.matches(&backup)
                    || present(live)?
                        && !(aliases
                            && live_new
                            && self.new.as_ref().is_some_and(|new| new.matches(live)))
                {
                    return Err(Code::PullUnknown.into());
                }
                if !applied {
                    moves.push((backup, live.clone(), old));
                }
            } else if applied || !old.matches(live) || live_new {
                return Err(Code::PullUnknown.into());
            }
        } else if saved {
            return Err(Code::PullUnknown.into());
        }
        Ok(())
    }
}

pub(super) fn common(cwd: &Path) -> Result<PathBuf, Fault> {
    let raw = local(
        &Job::default(),
        cwd,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    Ok(PathBuf::from(path_text(
        raw.strip_suffix(b"\n").ok_or(Code::GitUnreadable)?,
    )?))
}

pub(super) fn folder(common: &Path, attempt: &str) -> Option<PathBuf> {
    let leaf = attempt.strip_prefix("mossband-pull-")?;
    (!leaf.is_empty()
        && leaf
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
    .then(|| common.join(attempt))
}

pub(super) fn present(path: &Path) -> Result<bool, Fault> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(false)
        }
        Err(error) => Err(error.into()),
    }
}

fn archive_identity(path: &Path) -> Result<Identity, Fault> {
    #[cfg(unix)]
    {
        Ok(Identity::of(&fs::symlink_metadata(path)?))
    }
    #[cfg(windows)]
    {
        let (folder, name) = parent(path)?;
        Identity::of_open(&crate::held_folder::open_folder(&folder, name)?)
    }
}

fn ref_identity(path: &Path) -> Result<Option<Identity>, Fault> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    #[cfg(unix)]
    {
        Ok(Some(Identity::of(&meta)))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Ok(None);
        }
        match open_regular(path, false) {
            Ok(file) => Ok(Some(Identity::of_open(&file)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }
}

pub(super) fn lock_inode(path: &Path) -> Option<Inode> {
    let meta = fs::symlink_metadata(path)
        .ok()
        .filter(|meta| meta.is_file())?;
    Stamp::at(path, &meta).ok().map(|stamp| stamp.0)
}

pub(super) fn release_lock(stage: &Path, path: &Path, expected: Inode) -> Result<(), Fault> {
    if !present(path)? {
        return Ok(());
    }
    if lock_inode(path) != Some(expected) {
        return Err(Code::PullUnknown.into());
    }
    let check = tempfile::Builder::new()
        .prefix("release-")
        .tempdir_in(stage)?;
    let held = check.path().join("lock");
    move_exclusive(path, &held)?;
    if lock_inode(&held) != Some(expected) {
        if move_exclusive(&held, path).is_err() {
            let _ = check.keep();
        }
        return Err(Code::PullUnknown.into());
    }
    sync_dir(path.parent().ok_or(Code::PullUnknown)?)?;
    Ok(())
}

pub(super) fn sync_dir(path: &Path) -> Result<(), Fault> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(windows)]
    record_file::windows::sync_folder(path)?;
    Ok(())
}

pub(super) fn sync_file(path: &Path) -> io::Result<()> {
    let file = open_regular(path, cfg!(windows))?;
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    file.sync_all()
}

fn sync_parents(path: &Path, root: &Path) -> Result<(), Fault> {
    for parent in path
        .ancestors()
        .skip(1)
        .take_while(|path| path.starts_with(root))
    {
        sync_dir(parent)?;
    }
    Ok(())
}

fn seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Manual {
    attempt: String,
    folder: Option<String>,
    files: Vec<SavedFile>,
    problem: Option<Fault>,
}

#[derive(Serialize)]
struct SavedFile {
    original: String,
    saved: String,
}

impl Manual {
    pub(super) fn new(attempt: &str, stage: Option<&Path>, problem: Option<Fault>) -> Self {
        let stage = stage.filter(|path| fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()));
        Self {
            attempt: attempt.to_owned(),
            folder: stage.map(|path| path.to_string_lossy().into_owned()),
            files: stage.map_or_else(Vec::new, saved_files),
            problem,
        }
    }
}

fn saved_files(stage: &Path) -> Vec<SavedFile> {
    // Earlier versions recorded the same two maps without enough data to repair automatically.
    fn mapped(stage: &Path, file: &str) -> Vec<Option<PathBuf>> {
        record_file::read::<Vec<Option<PathBuf>>>(&stage.join(file))
            .map(|record| record.content)
            .unwrap_or_default()
    }
    let old = mapped(stage, "original-paths.json")
        .into_iter()
        .enumerate()
        .filter_map(|(slot, original)| {
            original.map(|path| (path, PathBuf::from("old").join(slot.to_string())))
        });
    let new = mapped(stage, "published-paths.json")
        .into_iter()
        .flatten()
        .map(|path| (path.clone(), PathBuf::from("new").join(path)));
    let indexes = ["original-index", "index"]
        .into_iter()
        .map(|name| (PathBuf::from("index"), PathBuf::from(name)));
    old.chain(new)
        .chain(indexes)
        .filter(|(original, saved)| {
            original.to_str().is_some_and(valid_path)
                && parent(&stage.join(saved)).is_ok()
                && present(&stage.join(saved)).unwrap_or(false)
        })
        .map(|(original, saved)| SavedFile {
            original: original.to_string_lossy().into_owned(),
            saved: saved.to_string_lossy().into_owned(),
        })
        .collect()
}

pub(super) fn prune(common: &Path, data: &Path, active: &str) -> Vec<Manual> {
    let path = common.join(".mossband-pull-retention.lock");
    #[cfg(windows)]
    let Ok(_lock) = crate::file_lock::exclusive(&path, false) else {
        return Vec::new();
    };
    #[cfg(unix)]
    let Ok(_lock) = retention_lock(&path) else {
        return Vec::new();
    };
    collect(common, data, active, seconds(), closed_archive)
}

#[cfg(unix)]
fn retention_lock(path: &Path) -> io::Result<File> {
    // One collector per shared Git directory, including linked worktrees. Creation
    // and repair keep unsettled journals until both records are settled.
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !lock.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive)?;
    Ok(lock)
}

fn collect(
    common: &Path,
    data: &Path,
    active: &str,
    now: u64,
    unused: impl Fn(&Path) -> bool,
) -> Vec<Manual> {
    let Ok(entries) = fs::read_dir(common) else {
        return Vec::new();
    };
    let mut notices = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(leaf) = name.to_str() else { continue };
        if !leaf.starts_with(PREFIX) {
            continue;
        }
        let name = leaf.strip_suffix(".expiring").unwrap_or(leaf);
        let original = common.join(name);
        let path = entry.path();
        let Ok(journal) = Journal::load(&path) else {
            continue;
        };
        let receipts = data.join("pull-attempts");
        if !journal.owned(&receipts, name) {
            continue;
        }
        if journal.outcome == Outcome::Unknown {
            if name != active {
                notices.push(Manual::new(name, Some(&path), None));
            }
            continue;
        }
        if journal.settled_at == 0 || now.saturating_sub(journal.settled_at) < KEEP_FOR.as_secs() {
            continue;
        }
        if super::finish::current_unsettled(data, &journal.checkout, name)
            || !journal.intact(&path)
            || !unused(&path)
        {
            notices.push(Manual::new(name, Some(&path), None));
            continue;
        }
        // First withdraw the published name. A process which already opened
        // something inside survives this rename and is checked again below.
        let quarantine = common.join(format!("{name}.expiring"));
        if path != quarantine && move_exclusive(&path, &quarantine).is_err() {
            notices.push(Manual::new(name, Some(&path), None));
            continue;
        }
        let same = Journal::load(&quarantine).is_ok_and(|current| {
            current.archive == journal.archive
                && current.settled_at == journal.settled_at
                && current.outcome == journal.outcome
        });
        if !same
            || !unused(&quarantine)
            || !journal.intact(&quarantine)
            || fs::remove_dir_all(&quarantine).is_err()
        {
            let at = if move_exclusive(&quarantine, &original).is_ok() {
                original
            } else {
                quarantine
            };
            notices.push(Manual::new(name, Some(&at), None));
        } else {
            let _ = sync_dir(common);
            let _ = fs::remove_file(ticket(&receipts, name));
        }
    }
    notices.sort_by(|a, b| a.folder.cmp(&b.folder));
    notices
}

impl Journal {
    fn intact(&self, stage: &Path) -> bool {
        fn expected(root: &Path, captures: &[(PathBuf, &Capture)]) -> bool {
            if captures
                .iter()
                .any(|(path, capture)| !capture.matches(&root.join(path)))
            {
                return false;
            }
            entries(root).is_ok_and(|entries| {
                entries.into_iter().all(|(path, meta)| {
                    path.as_os_str().is_empty()
                        || captures.iter().any(|(known, _)| path.starts_with(known))
                        || meta.is_dir()
                            && captures.iter().any(|(known, _)| known.starts_with(&path))
                })
            })
        }
        if !matches!(self.outcome, Outcome::Applied | Outcome::Stopped)
            || !self
                .original_index
                .as_ref()
                .is_some_and(|index| index.matches(&stage.join("original-index")))
            || !self
                .candidate_index
                .as_ref()
                .is_some_and(|index| index.matches(&stage.join("index")))
            || !fs::read_dir(stage).is_ok_and(|files| {
                files.into_iter().all(|entry| {
                    entry.ok().is_some_and(|entry| {
                        entry
                            .file_type()
                            .is_ok_and(|kind| match entry.file_name().to_str() {
                                Some("old" | "new") => kind.is_dir(),
                                #[cfg(windows)]
                                Some(SWAP_INDEX) => kind.is_file(),
                                Some(
                                    JOURNAL
                                    | "checkout.txt"
                                    | "original-paths.json"
                                    | "published-paths.json"
                                    | "index"
                                    | "original-index",
                                ) => kind.is_file(),
                                _ => false,
                            })
                    })
                })
            })
        {
            return false;
        }
        let old: Vec<_> = self
            .paths
            .iter()
            .enumerate()
            .filter(|_| self.outcome == Outcome::Applied)
            .filter_map(|(slot, pair)| {
                pair.old
                    .as_ref()
                    .map(|capture| (PathBuf::from(slot.to_string()), capture))
            })
            .collect();
        let new: Vec<_> = self
            .paths
            .iter()
            .filter(|_| self.outcome == Outcome::Stopped)
            .filter_map(|pair| pair.after.as_ref().zip(pair.new.as_ref()))
            .map(|(path, capture)| (path.clone(), capture))
            .collect();
        // A successful install leaves empty staging ancestors in new/.
        let new_exact = if self.outcome == Outcome::Applied {
            entries(&stage.join("new")).is_ok_and(|entries| {
                entries.into_iter().all(|(path, meta)| {
                    meta.is_dir()
                        && (path.as_os_str().is_empty()
                            || self.paths.iter().any(|pair| {
                                pair.after
                                    .as_ref()
                                    .is_some_and(|after| after.starts_with(&path) && after != &path)
                            }))
                })
            })
        } else {
            expected(&stage.join("new"), &new)
        };
        expected(&stage.join("old"), &old) && new_exact
    }
}

// There is no reliable check for every handle open under an archive on these systems.
#[cfg(any(target_os = "linux", windows))]
fn closed_archive(_: &Path) -> bool {
    false
}

#[cfg(target_os = "macos")]
fn closed_archive(stage: &Path) -> bool {
    use std::process::{Command, Stdio};
    use wait_timeout::ChildExt;

    // A process with an old file open could write later without opening this folder.
    // Keep the archive if we cannot check, or if lsof reports any open descriptor.
    let child = Command::new("/usr/sbin/lsof")
        .args(["-nP", "-Fp", "+D"])
        .arg(stage)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let Ok(mut child) = child else { return false };
    if !matches!(child.wait_timeout(Duration::from_secs(2)), Ok(Some(status)) if status.code() == Some(1))
    {
        let _ = child.kill();
        let _ = child.wait();
        return false;
    }
    // On macOS +D can exit 1 even with results. Inspect both streams.
    let mut byte = [0];
    child
        .stdout
        .take()
        .is_some_and(|mut out| out.read(&mut byte).is_ok_and(|count| count == 0))
        && child
            .stderr
            .take()
            .is_some_and(|mut err| err.read(&mut byte).is_ok_and(|count| count == 0))
}

pub(super) fn checkpoint(point: &str) {
    #[cfg(all(test, unix))]
    tests::checkpoint(point);
    #[cfg(any(not(test), windows))]
    let _ = point;
}

#[cfg(test)]
pub(in crate::workspace::push) mod tests;
