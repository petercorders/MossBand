use super::*;
use crate::workspace::push::pull::move_exclusive;
use std::io;

const JOURNAL: &str = "worktree-removals";
const LOCKS: [&str; 2] = ["locked", "HEAD.lock"];

/// Until the record is parked, the move can be undone. After parking, the checkout's files
/// stay where the move put them, including inodes that another process can still write to.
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
        if fs::canonicalize(&vault).map_err(storage_error)? != vault {
            return Err(Code::WorktreeMoveFailed.into());
        }
        let owner = tempfile::Builder::new()
            .prefix("removal-")
            .tempfile_in(&vault)
            .map_err(storage_error)?;
        let id = owner.path().file_name().ok_or(Code::WorktreeMoveFailed)?;
        let record_path = journal.join(id).with_extension("json");
        let movement = Self {
            original: tree.path.clone(),
            // A sibling uses the checkout's volume and keeps relative Git pointers valid.
            kept: parent.join(format!(".mossband-kept-{}", id.to_string_lossy())),
            root: tree.identity.clone(),
            admin: tree.admin.clone(),
            parked: vault.join(id).with_extension("checkout"),
            record: tree.admin_identity.clone(),
            marker: Identity::of(
                &fs::symlink_metadata(tree.path.join(".git")).map_err(storage_error)?,
            ),
            owner: owner.path().to_owned(),
            lock: Identity::of(&owner.as_file().metadata().map_err(storage_error)?),
        };
        // Publish the paths and identities together, before acquiring any lock or moving anything.
        let mut pending = tempfile::NamedTempFile::new_in(&journal).map_err(storage_error)?;
        serde_json::to_writer(pending.as_file_mut(), &movement).map_err(storage_error)?;
        pending.as_file().sync_all().map_err(storage_error)?;
        pending
            .persist_noclobber(&record_path)
            .map_err(storage_error)?;
        File::open(&journal)
            .and_then(|file| file.sync_all())
            .map_err(storage_error)?;
        owner.keep().map_err(storage_error)?;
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

    fn kept_notice(&self) -> Fault {
        Fault::with(Code::WorktreeFilesKept, self.kept.display())
    }

    fn recovery_notice(&self) -> Fault {
        Fault::with(Code::WorktreeRemovalRecovery, self.kept.display())
    }

    /// The same recovery runs after an ordinary refusal and after a restart.
    /// Moving back must be exclusive even if the path was vacant a moment ago.
    fn settle(&self, journal: &Path) -> Result<Option<Fault>, Fault> {
        let unclear = || self.recovery_notice();
        if matches_dir(&self.parked, &self.record) {
            self.clear_locks(&self.parked).map_err(|_| unclear())?;
            return match fs::symlink_metadata(&self.kept) {
                Ok(_) if matches_dir(&self.kept, &self.root) => Ok(Some(self.kept_notice())),
                // The user can move or delete the retained folder after finishing with it.
                Err(error)
                    if error.kind() == io::ErrorKind::NotFound
                        && self.kept.parent().is_some_and(Path::is_dir) =>
                {
                    Ok(None)
                }
                _ => Err(unclear()),
            };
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
                    self.clear_locks(&self.parked).map_err(|_| unclear())?;
                    return Ok(Some(self.kept_notice()));
                }
                return Err(unclear());
            }
            checkpoint("restored");
        }
        if !matches_dir(&self.original, &self.root) || !matches_dir(&self.admin, &self.record) {
            return Err(unclear());
        }
        self.clear_locks(&self.admin).map_err(|_| unclear())?;
        fs::remove_file(journal).map_err(|_| unclear())?;
        Ok(None)
    }
}

pub(super) fn remove(workspace: &Workspace, tree: &Worktree, shown: &Removal) -> Result<(), Fault> {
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
    match (result, movement.settle(&journal)) {
        (_, Err(fault)) | (Err(_), Ok(Some(fault))) => Err(fault),
        (result, _) => result,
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
    let folder = workspace.data.join(JOURNAL);
    if !folder.exists() {
        return Vec::new();
    }
    // A snapshot can run during a removal or worktree creation. Leave recovery to the next one.
    let Ok(_lock) = workspace.try_lock("worktrees.lock") else {
        return Vec::new();
    };
    let unreadable = || Fault::from(Code::WorktreeRemovalRecovery);
    let Ok(entries) = fs::read_dir(&folder) else {
        return vec![unreadable()];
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

fn matches_dir(path: &Path, id: &Identity) -> bool {
    directory(path).is_ok_and(|(canonical, actual)| canonical == path && actual == *id)
}

fn matches_file(path: &Path, id: &Identity) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|metadata| metadata.is_file() && Identity::of(&metadata) == *id)
}

fn unlink_owned(path: &Path, id: &Identity) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && Identity::of(&metadata) == *id => {
            fs::remove_file(path)
        }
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
