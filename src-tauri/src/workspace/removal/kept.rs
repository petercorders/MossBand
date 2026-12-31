use super::*;
use crate::workspace::push::pull::move_exclusive;
use std::io;

mod trash;
#[cfg(all(test, unix))]
pub(super) use trash::TEST_TRASH;

const JOURNAL: &str = "worktree-removals";
const LOCKS: [&str; 2] = ["locked", "HEAD.lock"];

/// Until the record is parked, the move can be undone. After parking, the checkout's files
/// can go to the Trash, including inodes that another process can still write to.
#[derive(Serialize, Deserialize)]
struct Move {
    original: PathBuf,
    kept: PathBuf,
    root: Identity,
    admin: PathBuf,
    parked: PathBuf,
    record: Identity,
    marker: Identity,
    owner: PathBuf,
    lock: Identity,
    #[serde(default)]
    parent: Option<Identity>,
    #[serde(default)]
    vault: Option<Identity>,
    #[serde(default)]
    stage: Option<TrashStage>,
}

#[derive(Serialize, Deserialize)]
struct TrashStage {
    path: PathBuf,
    identity: Identity,
}

impl Move {
    fn prepare(workspace: &Workspace, tree: &Worktree) -> Result<(Self, PathBuf), Fault> {
        let parent = tree.path.parent().ok_or(Code::WorktreeMoveFailed)?;
        let records = tree.project.git_dir.join("worktrees");
        // Only retire a directory at the location Git uses to enumerate linked checkouts.
        if tree.admin.parent() != Some(records.as_path()) {
            return Err(Code::WorktreeMoveFailed.into());
        }
        let journal = workspace.data.join(JOURNAL);
        let vault = tree.project.git_dir.join("mossband-removed");
        for folder in [&journal, &vault] {
            fs::create_dir_all(folder).map_err(storage_error)?;
        }
        if canonical(&vault).map_err(storage_error)? != vault {
            return Err(Code::WorktreeMoveFailed.into());
        }
        let owner = tempfile::Builder::new()
            .prefix("removal-")
            .tempfile_in(&vault)
            .map_err(storage_error)?;
        let id = owner.path().file_name().ok_or(Code::WorktreeMoveFailed)?;
        let record_path = journal.join(id).with_extension("json");
        let mut stage = tempfile::Builder::new();
        stage.prefix(".mossband-trash-");
        // On Windows it takes the access of the folder around it, as the worktree did.
        #[cfg(unix)]
        stage.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
        let stage = stage.tempdir_in(parent).ok();
        let movement = Self {
            original: tree.path.clone(),
            // A sibling uses the checkout's volume and keeps relative Git pointers valid.
            kept: parent.join(format!(".mossband-kept-{}", id.to_string_lossy())),
            root: tree.identity.clone(),
            admin: tree.admin.clone(),
            parked: vault.join(id).with_extension("checkout"),
            record: tree.admin_identity.clone(),
            marker: entry_identity(&tree.path.join(".git"), false)
                .map_err(storage_error)?
                .ok_or(Code::WorktreeChanged)?,
            owner: owner.path().to_owned(),
            lock: open_identity(owner.as_file()).map_err(storage_error)?,
            parent: Some(directory(parent)?.1),
            vault: Some(directory(&vault)?.1),
            stage: stage.as_ref().and_then(|folder| {
                let (path, identity) = directory(folder.path()).ok()?;
                Some(TrashStage { path, identity })
            }),
        };
        // Publish the paths and identities together, before acquiring any lock or moving anything.
        let mut pending = tempfile::NamedTempFile::new_in(&journal).map_err(storage_error)?;
        serde_json::to_writer(pending.as_file_mut(), &movement).map_err(storage_error)?;
        pending.as_file().sync_all().map_err(storage_error)?;
        publish(pending, &record_path).map_err(storage_error)?;
        owner.keep().map_err(storage_error)?;
        if let Some(stage) = stage.filter(|_| movement.stage.is_some()) {
            let _ = stage.keep();
        }
        Ok((movement, record_path))
    }

    fn take_lock(&self, name: &str) -> Result<(), Fault> {
        fs::hard_link(&self.owner, self.admin.join(name)).map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                if name == "locked" {
                    Code::WorktreeLocked.into()
                } else {
                    Fault::with(Code::WorktreeBusy, name)
                }
            } else {
                Code::WorktreeMoveFailed.into()
            }
        })
    }

    fn park_record(&self) -> Result<(), Fault> {
        if !matches_dir(&self.admin, &self.record)
            || !matches_file(&self.admin.join("locked"), &self.lock)
            || !matches_file(&self.admin.join("HEAD.lock"), &self.lock)
        {
            return Err(Code::WorktreeChanged.into());
        }
        // The directory is Git's registration for this checkout. Move it outside worktrees/
        // in one operation. Never ask Git to remove a path another process might now occupy.
        move_exclusive(&self.admin, &self.parked).map_err(|_| Code::WorktreeMoveFailed.into())
    }

    fn saved_marker(&self) -> PathBuf {
        self.kept
            .join(self.kept.file_name().unwrap_or_default())
            .with_extension("git-link")
    }

    fn detach_marker(&self) -> Result<(), Fault> {
        let marker = self.kept.join(".git");
        if !matches_file(&marker, &self.marker) {
            return Err(Code::WorktreeRemovalChanged.into());
        }
        // Git can reuse the old registration path for a new checkout. Keep the original
        // file and its inode under another name so the kept folder cannot use that checkout.
        move_exclusive(&marker, &self.saved_marker()).map_err(|_| Code::WorktreeMoveFailed.into())
    }

    fn clear_locks(&self, admin: &Path) -> io::Result<()> {
        for lock in LOCKS {
            unlink_owned(&admin.join(lock), &self.lock)?;
        }
        unlink_owned(&self.owner, &self.lock)
    }

    fn kept_notice(path: &Path) -> Fault {
        Fault::with(Code::WorktreeFilesKept, path.display())
    }

    fn recovery_notice(&self) -> Fault {
        Fault::with(Code::WorktreeRemovalRecovery, self.kept.display())
    }

    fn trash_source(&self, stage: &TrashStage) -> PathBuf {
        stage
            .path
            .join(self.original.file_name().unwrap_or_default())
    }

    fn kept_path(&self) -> Result<Option<PathBuf>, Fault> {
        let unclear = || self.recovery_notice();
        let parent = self.kept.parent().ok_or_else(unclear)?;
        let (path, identity) = directory(parent).map_err(|_| unclear())?;
        // Older entries only stored the device of the checkout itself.
        if path != parent
            || self
                .parent
                .as_ref()
                .map_or(identity.device != self.root.device, |id| *id != identity)
        {
            return Err(unclear());
        }
        if same_directory(&self.kept, &self.root).map_err(|_| unclear())? {
            return Ok(Some(self.kept.clone()));
        }
        if let Some(stage) = &self.stage {
            match fs::symlink_metadata(&stage.path) {
                Ok(_) if matches_dir(&stage.path, &stage.identity) => {
                    let source = self.trash_source(stage);
                    if same_directory(&source, &self.root).map_err(|_| unclear())? {
                        return Ok(Some(source));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                _ => return Err(unclear()),
            }
        }
        Ok(None)
    }

    fn clear_stage(&self) {
        if let Some(stage) = &self.stage {
            if matches_dir(&stage.path, &stage.identity) {
                let _ = fs::remove_dir(&stage.path);
            }
        }
    }

    fn clear_parked(&self, journal: &Path) -> io::Result<()> {
        if self
            .kept_path()
            .map_err(|_| io::ErrorKind::WouldBlock)?
            .is_some()
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let vault = self.parked.parent().ok_or(io::ErrorKind::NotFound)?;
        let available = directory(vault).is_ok_and(|(path, id)| {
            path == vault
                && self
                    .vault
                    .as_ref()
                    .map_or(id.device == self.record.device, |expected| *expected == id)
        });
        if !available {
            return Ok(()); // A disconnected disk can still hold the parked record.
        }
        // This is only Git's parked metadata. No checkout files are removed here.
        if same_directory(&self.parked, &self.record)? {
            self.clear_locks(&self.parked)?;
            fs::remove_dir_all(&self.parked)?;
        }
        unlink_owned(&self.owner, &self.lock)?;
        self.clear_stage();
        checkpoint("trash metadata cleared");
        self.clear_journal(journal)
    }

    fn clear_journal(&self, journal: &Path) -> io::Result<()> {
        if self
            .kept_path()
            .map_err(|_| io::ErrorKind::WouldBlock)?
            .is_some()
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        fs::remove_file(journal)
    }

    fn settle_parked(&self, journal: &Path) -> Result<Option<Fault>, Fault> {
        let Some(path) = self.kept_path()? else {
            // Keep the journal until cleanup can succeed. The files have already left our care.
            let _ = self.clear_parked(journal);
            return Ok(None);
        };
        self.clear_locks(&self.parked)
            .map_err(|_| self.recovery_notice())?;
        // On refusal or restart, bring a staged folder back out of its staging directory.
        if path != self.kept && move_exclusive(&path, &self.kept).is_ok() {
            self.clear_stage();
            return Ok(Some(Self::kept_notice(&self.kept)));
        }
        if path == self.kept {
            self.clear_stage();
        }
        Ok(Some(Self::kept_notice(&path)))
    }

    fn send_to_trash(&self, journal: &Path) -> Result<bool, Fault> {
        if let Some(stage) = &self.stage {
            if matches_dir(&stage.path, &stage.identity)
                && self.kept_path()?.as_deref() == Some(self.kept.as_path())
            {
                let source = self.trash_source(stage);
                checkpoint("before trash name");
                if move_exclusive(&self.kept, &source).is_ok() {
                    checkpoint("trash name ready");
                    let attempted = matches_dir(&source, &self.root);
                    if attempted {
                        trash::send(&source);
                    }
                    checkpoint("trash returned");
                    let left = self.settle_parked(journal)?;
                    return Ok(attempted && left.is_none());
                }
            }
        }
        self.settle_parked(journal)?;
        Ok(false)
    }

    /// The same recovery runs after an ordinary refusal and after a restart.
    /// Moving back must be exclusive even if the path was vacant a moment ago.
    fn settle(&self, journal: &Path) -> Result<Option<Fault>, Fault> {
        let unclear = || self.recovery_notice();
        if matches_dir(&self.parked, &self.record) {
            return self.settle_parked(journal);
        }
        // The previous process can exit after removing the parked record and before
        // unlinking the journal. Check the checkout's location again before finishing.
        if !matches_dir(&self.admin, &self.record)
            && !matches_dir(&self.original, &self.root)
            && self.kept_path()?.is_none()
        {
            let _ = self.clear_parked(journal);
            return Ok(None);
        }
        if matches_dir(&self.kept, &self.root) {
            if !matches_dir(&self.admin, &self.record) {
                return Err(unclear());
            }
            let saved = self.saved_marker();
            // A collision in the kept folder can itself have caused the refusal. Reverse only
            // our own marker move, and leave both files alone if someone took the regular name.
            let marker = self.kept.join(".git");
            if matches_file(&saved, &self.marker) {
                move_exclusive(&saved, &marker).map_err(|_| unclear())?;
            }
            if move_exclusive(&self.kept, &self.original).is_err() {
                // If the old address was taken, retire the registration so Git never treats
                // someone else's folder as this worktree. Keep all of the moved files.
                if there(&self.original).unwrap_or(false) {
                    self.detach_marker().map_err(|_| unclear())?;
                    self.park_record().map_err(|_| unclear())?;
                    return self.settle_parked(journal);
                }
                return Err(unclear());
            }
            checkpoint("restored");
        }
        if !matches_dir(&self.original, &self.root) || !matches_dir(&self.admin, &self.record) {
            return Err(unclear());
        }
        self.clear_locks(&self.admin).map_err(|_| unclear())?;
        self.clear_stage();
        self.clear_journal(journal).map_err(|_| unclear())?;
        Ok(None)
    }
}

pub(super) fn remove(
    workspace: &Workspace,
    tree: &Worktree,
    shown: &Removal,
) -> Result<bool, Fault> {
    let (movement, journal) = Move::prepare(workspace, tree)?;
    checkpoint("journal");
    let result = (|| {
        movement.take_lock(LOCKS[0])?;
        checkpoint("locked");
        movement.take_lock(LOCKS[1])?;
        checkpoint("head locked");
        tree.verify()?;
        checkpoint("after locks");
        #[cfg(test)]
        if let Some(change) = crate::workspace::tests::BEFORE_REMOVAL.take() {
            change();
        }
        move_exclusive(&movement.original, &movement.kept).map_err(|_| Code::WorktreeMoveFailed)?;
        checkpoint("moved");
        recheck(tree, &movement, shown)?;
        checkpoint("checked");
        movement.detach_marker()?;
        checkpoint("marker saved");
        movement.park_record()?;
        checkpoint("parked");
        Ok(())
    })();
    match result {
        Ok(()) => movement.send_to_trash(&journal),
        Err(fault) => Err(movement.settle(&journal)?.unwrap_or(fault)),
    }
}

fn recheck(tree: &Worktree, movement: &Move, shown: &Removal) -> Result<(), Fault> {
    let mut moved = tree.clone();
    moved.path.clone_from(&movement.kept);
    tree.project.verify()?;
    if !matches_dir(&moved.path, &tree.identity)
        || !matches_dir(&tree.admin, &tree.admin_identity)
        || git_paths(&moved.path).map_err(unchecked)?
            != (
                moved.path.clone(),
                tree.project.git_dir.clone(),
                tree.admin.clone(),
            )
    {
        return Err(Code::WorktreeRemovalChanged.into());
    }
    for reason in [moved.under_way(true), moved.hidden(), moved.submodules()] {
        if let Some(reason) = reason.map_err(unchecked)? {
            return Err(reason);
        }
    }
    let files = moved.files().map_err(unchecked)?;
    let head = careful(
        &moved.path,
        &["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"],
        CHECKING,
    )
    .map_err(unchecked)?;
    let branch = shown
        .branch
        .as_ref()
        .map_or_else(|| "HEAD".to_owned(), |name| format!("refs/heads/{name}"));
    if files.nested.is_some()
        || files.stamp != shown.files.stamp
        || head != format!("{}\n{branch}\n", shown.commit).as_bytes()
        || moved.lost_commits().map_err(unchecked)? != shown.commits
    {
        return Err(Code::WorktreeRemovalChanged.into());
    }
    Ok(())
}

pub(in crate::workspace) fn recover(workspace: &Workspace) -> Vec<Fault> {
    let cache = || {
        workspace
            .known
            .kept_removals
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    };
    // Keep the last settled notices while a removal or creation owns the lock.
    // Reading a journal here could mistake a move still in progress for a kept folder.
    let Ok(_lock) = workspace.try_lock("worktrees.lock") else {
        return cache().get(workspace.data()).cloned().unwrap_or_default();
    };
    let notices = recover_locked(&workspace.data.join(JOURNAL));
    let mut cache = cache();
    if notices.is_empty() {
        cache.remove(workspace.data());
    } else {
        cache.insert(workspace.data.clone(), notices.clone());
    }
    notices
}

fn recover_locked(folder: &Path) -> Vec<Fault> {
    let unreadable = || Fault::from(Code::WorktreeRemovalRecovery);
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Vec::new(),
        Err(_) => return vec![unreadable()],
    };
    let mut notices = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            notices.push(unreadable());
            continue;
        };
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        match small_file(&path, MAX_CONFIG)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Move>(&bytes).ok())
        {
            Some(movement) => match movement.settle(&path) {
                Ok(notice) => notices.extend(notice),
                Err(fault) => notices.push(fault),
            },
            None => notices.push(unreadable()),
        }
    }
    notices.sort_by(|a, b| a.value.cmp(&b.value));
    notices
}

/// Which folder, or else which file, is at the path itself. `None` for anything else, so a link or
/// a junction never passes for what it leads to.
#[cfg(unix)]
fn entry_identity(path: &Path, folder: bool) -> io::Result<Option<Identity>> {
    let entry = fs::symlink_metadata(path)?;
    let wanted = if folder {
        entry.is_dir()
    } else {
        entry.is_file()
    };
    Ok(wanted.then(|| Identity::of(&entry)))
}

#[cfg(windows)]
fn entry_identity(path: &Path, folder: bool) -> io::Result<Option<Identity>> {
    let entry = fs::symlink_metadata(path)?;
    let found = match folder {
        true if entry.is_dir() => held_folder::open(path)?,
        false if entry.is_file() => record_file::windows::open_record(path)?,
        _ => return Ok(None),
    };
    open_identity(&found).map(Some)
}

#[cfg(unix)]
fn open_identity(file: &File) -> io::Result<Identity> {
    file.metadata().map(|of| Identity::of(&of))
}

#[cfg(windows)]
fn open_identity(file: &File) -> io::Result<Identity> {
    Identity::of_open(file).map_err(|_| io::Error::other("no identity"))
}

/// Puts a record at a free name, and returns once that is on the disk.
#[cfg(unix)]
fn publish(record: tempfile::NamedTempFile, path: &Path) -> io::Result<()> {
    record.persist_noclobber(path)?;
    File::open(path.parent().ok_or(io::ErrorKind::NotFound)?)?.sync_all()
}

#[cfg(windows)]
fn publish(record: tempfile::NamedTempFile, path: &Path) -> io::Result<()> {
    record_file::windows::place_new(record, path)
}

fn matches_dir(path: &Path, id: &Identity) -> bool {
    directory(path).is_ok_and(|(canonical, actual)| canonical == path && actual == *id)
}

fn same_directory(path: &Path, id: &Identity) -> io::Result<bool> {
    match entry_identity(path, true) {
        Ok(found) => Ok(found.as_ref() == Some(id)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn matches_file(path: &Path, id: &Identity) -> bool {
    entry_identity(path, false).is_ok_and(|found| found.as_ref() == Some(id))
}

fn unlink_owned(path: &Path, id: &Identity) -> io::Result<()> {
    match entry_identity(path, false) {
        Ok(Some(found)) if found == *id => fs::remove_file(path),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static CHECKPOINT: std::cell::RefCell<Option<Box<dyn FnMut(&str)>>> =
        const { std::cell::RefCell::new(None) };
}

fn checkpoint(_phase: &str) {
    #[cfg(test)]
    CHECKPOINT.with_borrow_mut(|hook| {
        if let Some(hook) = hook {
            hook(_phase);
        }
    });
}
