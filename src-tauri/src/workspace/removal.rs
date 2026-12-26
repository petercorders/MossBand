//! Removing a worktree that is finished. Git does it, and its own check is never skipped. But that
//! check lets a lot go without a word: ignored files, a rebase under way, changes hidden from Git,
//! a worktree inside an ignored folder, and new files where the settings leave them out. So all of
//! that is looked for here first, and what cannot be checked counts as something to lose.

use super::*;
use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

const CHECKING: Duration = Duration::from_secs(30);
/// Git is not stopped halfway unless it hangs, because it would leave half a folder.
const REMOVING: Duration = Duration::from_secs(600);

/// Git passes these on to the check it makes itself, right before it deletes.
const CAREFUL: [&str; 9] = [
    "--no-optional-locks",
    "-c",
    "status.showUntrackedFiles=all",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.hooksPath=/dev/null",
];

/// Files of a worktree's Git folder that are there while something is under way.
const UNDER_WAY: [(&str, &str); 9] = [
    ("rebase-merge", "rebase"),
    ("rebase-apply", "rebase"),
    ("MERGE_HEAD", "merge"),
    ("CHERRY_PICK_HEAD", "cherry-pick"),
    ("REVERT_HEAD", "revert"),
    ("sequencer", "cherry-pick"),
    ("BISECT_LOG", "bisect"),
    ("index.lock", "index.lock"),
    ("HEAD.lock", "HEAD.lock"),
];

/// What a removal would do, as the user is shown it.
#[derive(Serialize)]
pub struct Removal {
    /// Absent when no branch is checked out.
    branch: Option<String>,
    commit: String,
    /// Everything that keeps it from being removed.
    pub blocks: Vec<Fault>,
    /// What Git ignores and would delete unasked. A folder ends in a slash.
    ignored: Vec<String>,
    /// Names the branch, the commit and every file above. The removal is refused when it is another
    /// by then.
    pub stamp: String,
    #[serde(skip)]
    files: Files,
}

#[derive(Default)]
struct Files {
    edited: Vec<String>,
    /// One of the edited is not there.
    missing: bool,
    untracked: Vec<String>,
    ignored: Vec<PathBuf>,
    stamp: Vec<u8>,
}

impl Workspace {
    pub fn removal(&self, tree: &Worktree) -> Result<Removal, Fault> {
        tree.verify()?;
        let listed = tree.project.worktrees()?;
        let entry = listed
            .iter()
            .find(|entry| tree.is_listed_as(entry))
            .ok_or(CHANGED)?;
        let mut removal = Removal {
            branch: entry.branch.clone(),
            commit: entry.head.clone().unwrap_or_default(),
            blocks: Vec::new(),
            ignored: Vec::new(),
            stamp: String::new(),
            files: Files::default(),
        };
        if tree.is_main() {
            removal.blocks.push(Code::WorktreeMain.into());
            return Ok(removal);
        }
        let mut note = |found: Result<Option<Fault>, Fault>| match found {
            Ok(reason) => removal.blocks.extend(reason),
            Err(error) => removal
                .blocks
                .push(Fault::because(Code::WorktreeUnchecked, error)),
        };
        note(Ok(entry.locked.as_ref().map(|reason| {
            match reason.as_str() {
                "" => Code::WorktreeLocked.into(),
                reason => Fault::said(Code::WorktreeLocked, readable(reason.as_bytes())),
            }
        })));
        note(tree.under_way());
        note(self.nested(tree, &listed));
        note(tree.submodules());
        note(tree.only_here(entry.branch.is_none()));
        note(tree.hidden());
        // Last, as Git would not notice an ignored file that comes after this.
        let files = tree.files().unwrap_or_else(|error| {
            note(Err(error));
            Files::default()
        });
        note(Ok(counted(Code::WorktreeEdited, &files.edited)));
        note(Ok(counted(Code::WorktreeUntracked, &files.untracked)));
        removal.ignored = files
            .ignored
            .iter()
            .map(|name| readable(name.as_os_str().as_bytes()))
            .collect();
        removal.ignored.sort_by_key(|name| name.ends_with('/'));
        removal.stamp = key(&(&tree.id, &entry.branch, &entry.head, &files.stamp))?;
        removal.files = files;
        Ok(removal)
    }

    /// `expected` is the stamp the user was shown and agreed to.
    pub fn remove(&self, tree: &Worktree, expected: &str) -> Result<(), Fault> {
        let path = tree.path.to_str().ok_or(Code::PathUnsupported)?;
        // No worktree is made from this one meanwhile.
        let _lock = self.lock("worktrees.lock")?;
        let now = self.removal(tree)?;
        if now.stamp != expected {
            return Err(Code::WorktreeRemovalChanged.into());
        }
        if let Some(reason) = now.blocks.into_iter().next() {
            return Err(reason);
        }
        tree.verify()?;
        // Not from within, because that folder goes away.
        let done = careful(
            &tree.project.git_dir,
            &["worktree", "remove", "--", path],
            REMOVING,
        );
        tree.outcome(&now.files, done.err())
    }

    /// Git deletes a repository or worktree inside an ignored folder with everything in it.
    fn nested(&self, tree: &Worktree, listed: &[Listed]) -> Result<Option<Fault>, Fault> {
        let projects = self.projects()?;
        let known = projects
            .iter()
            .flat_map(|project| [project.path(), &project.git_dir]);
        let inside = listed
            .iter()
            .map(|entry| entry.path.as_path())
            .chain(known)
            .filter_map(|path| fs::canonicalize(path).ok())
            .find(|path| path.starts_with(&tree.path) && *path != tree.path)
            .map(|path| Fault::with(Code::WorktreeNested, path.display()));
        Ok(inside)
    }
}

impl Worktree {
    fn under_way(&self) -> Result<Option<Fault>, Fault> {
        for (file, name) in UNDER_WAY {
            if there(&self.admin.join(file))? {
                return Ok(Some(Fault::with(Code::WorktreeBusy, name)));
            }
        }
        Ok(None)
    }

    fn files(&self) -> Result<Files, Fault> {
        let output = careful(
            &self.path,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignored=matching",
                "--ignore-submodules=none",
                "--no-renames",
            ],
            CHECKING,
        )?;
        let mut files = Files::default();
        let mut stamp = Sha256::new();
        stamp.update(&output);
        for entry in output
            .split(|byte| *byte == 0)
            .filter(|one| !one.is_empty())
        {
            let (kind, name) = entry.split_at_checked(3).ok_or(Code::GitUnreadable)?;
            match kind {
                b"?? " => files.untracked.push(readable(name)),
                b"!! " => {
                    let name = PathBuf::from(OsStr::from_bytes(name));
                    // Another file of the same name is another one to lose.
                    let seen = fs::symlink_metadata(self.path.join(&name)).ok().map(|of| {
                        let changed = (of.ctime(), of.ctime_nsec());
                        (of.ino(), of.len(), of.mtime(), of.mtime_nsec(), changed)
                    });
                    stamp.update(format!("{seen:?}"));
                    files.ignored.push(name);
                }
                _ => {
                    files.missing |= kind[1] == b'D';
                    files.edited.push(readable(name));
                }
            }
        }
        files.stamp = stamp.finalize().to_vec();
        Ok(files)
    }

    /// Git was told not to look at these files, so it takes them for unchanged.
    fn hidden(&self) -> Result<Option<Fault>, Fault> {
        let output = careful(&self.path, &["ls-files", "-v", "-z"], CHECKING)?;
        let mut names = Vec::new();
        for entry in output
            .split(|byte| *byte == 0)
            .filter(|one| !one.is_empty())
        {
            let (tag, name) = entry.split_at_checked(2).ok_or(Code::GitUnreadable)?;
            // A sparse checkout leaves files out the same way.
            if (tag[0].is_ascii_lowercase() || tag[0] == b'S')
                && there(&self.path.join(OsStr::from_bytes(name)))?
            {
                names.push(readable(name));
            }
        }
        Ok(counted(Code::WorktreeHidden, &names))
    }

    fn submodules(&self) -> Result<Option<Fault>, Fault> {
        let modes = careful(
            &self.path,
            &["ls-files", "--format=%(objectmode)"],
            CHECKING,
        )?;
        // The repositories of submodules are in the worktree's own Git folder.
        let found = modes
            .split(|byte| *byte == b'\n')
            .any(|mode| mode == b"160000")
            || there(&self.admin.join("modules"))?;
        Ok(found.then(|| Code::WorktreeSubmodules.into()))
    }

    /// Commits that no remote has. Without a branch, some may be on none and would be lost.
    fn only_here(&self, detached: bool) -> Result<Option<Fault>, Fault> {
        let count = |but: &[&str]| -> Result<u64, Fault> {
            let args = [&["rev-list", "--count", "HEAD", "--not"], but].concat();
            let output = careful(&self.path, &args, CHECKING)?;
            std::str::from_utf8(&output)
                .ok()
                .and_then(|count| count.trim().parse().ok())
                .ok_or(Code::GitUnreadable.into())
        };
        if detached {
            let loose = count(&["--branches", "--remotes"])?;
            if loose > 0 {
                return Ok(Some(Fault::with(Code::WorktreeLoose, loose)));
            }
        }
        let unpushed = count(&["--remotes"])?;
        Ok((unpushed > 0).then(|| Fault::with(Code::WorktreeUnpushed, unpushed)))
    }

    /// What is left after Git was asked to remove it, seen on the disk and not taken from Git's word.
    fn outcome(&self, before: &Files, error: Option<Fault>) -> Result<(), Fault> {
        let remains = |path: &Path, identity: &Identity| match fs::symlink_metadata(path) {
            Ok(metadata) => Some(Identity::of(&metadata) == *identity),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(false),
            Err(_) => None,
        };
        // Without the repository nothing can be said about the rest, as on a disk that is unplugged.
        let left = self.project.verify().ok().and_then(|()| {
            Some((
                remains(&self.path, &self.identity)?,
                remains(&self.admin, &self.admin_identity)?,
            ))
        });
        let code = match left {
            Some((false, false)) => return Ok(()),
            Some((true, false)) => Code::WorktreeFolderLeft,
            Some((false, true)) => Code::WorktreeRecordLeft,
            _ if self.is_whole(before, error.as_ref()) => {
                let mut fault = Fault::from(Code::WorktreeNotRemoved);
                if let Some(error) = error {
                    fault = Fault::because(fault.code, error);
                }
                return Err(fault);
            }
            _ => Code::WorktreePartlyRemoved,
        };
        let mut fault = match error {
            Some(error) => Fault::because(code, error),
            None => code.into(),
        };
        fault.value = Some(self.path.display().to_string());
        Err(fault)
    }

    /// Git deletes nothing before its own check, and goes through with it afterwards. So when it
    /// ended by itself and the worktree is still one, nothing is gone.
    fn is_whole(&self, before: &Files, error: Option<&Fault>) -> bool {
        error.is_some_and(|error| error.code == Code::GitFailed)
            && self.verify().is_ok()
            && self.files().is_ok_and(|now| !now.missing)
            && before
                .ignored
                .iter()
                .all(|name| there(&self.path.join(name)).unwrap_or(false))
    }
}

fn careful(cwd: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, Fault> {
    git(cwd, &[&CAREFUL, args].concat(), timeout)
}

fn there(path: &Path) -> Result<bool, Fault> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(false)
        }
        Err(error) => Err(Fault::said(Code::Disk, error)),
    }
}

/// How many there are, with the first few by name. Nothing when there is none.
pub fn counted(code: Code, names: &[String]) -> Option<Fault> {
    const SHOWN: usize = 5;
    let mut shown = names[..names.len().min(SHOWN)].join(", ");
    if names.len() > SHOWN {
        shown.push_str(", …");
    }
    (!names.is_empty()).then(|| {
        let mut fault = Fault::said(code, shown);
        fault.value = Some(names.len().to_string());
        fault
    })
}

/// A name cannot pass for two lines or for another one.
fn readable(name: &[u8]) -> String {
    let mut text = String::new();
    for ch in String::from_utf8_lossy(name).chars() {
        if ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
            text.extend(ch.escape_unicode());
        } else {
            text.push(ch);
        }
    }
    text
}

#[cfg(test)]
mod tests;
