//! Review the worktree before and after moving it away from its old path. Keep the moved
//! directory, since another process can still write through an open file or directory.

use super::*;
mod kept;
pub(super) use kept::recover;
use std::collections::BTreeSet;

const CHECKING: Duration = Duration::from_secs(30);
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
    /// What Git ignores. A folder ends in a slash.
    ignored: Vec<String>,
    commits: Vec<Commit>,
    /// Names the branch, the commit and every file above. The removal is refused when it is another
    /// by then.
    pub stamp: String,
    #[serde(skip)]
    files: Files,
}

#[derive(PartialEq, Eq, Serialize)]
struct Commit {
    hash: String,
    title: String,
}

#[derive(Default)]
struct Files {
    edited: Vec<String>,
    untracked: Vec<String>,
    ignored: Vec<PathBuf>,
    nested: Option<PathBuf>,
    stamp: Vec<u8>,
}

impl Workspace {
    pub fn removal(&self, tree: &Worktree) -> Result<Removal, Fault> {
        tree.verify_git()?;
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
            commits: Vec::new(),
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
        note(tree.under_way(false));
        let nested = self.nested(tree, &listed);
        let found_nested = matches!(&nested, Ok(Some(_)));
        note(nested);
        note(tree.submodules());
        note(tree.only_here(entry.branch.is_none()));
        note(tree.hidden());
        let files = tree.files().unwrap_or_else(|error| {
            note(Err(error));
            Files::default()
        });
        note(Ok(counted(Code::WorktreeEdited, &files.edited)));
        note(Ok(counted(Code::WorktreeUntracked, &files.untracked)));
        if !found_nested {
            note(Ok(files.nested.as_ref().map(|path| {
                Fault::with(
                    Code::WorktreeNested,
                    readable(path.as_os_str().as_encoded_bytes()),
                )
            })));
        }
        let commits = tree.lost_commits().unwrap_or_else(|error| {
            note(Err(error));
            Vec::new()
        });
        removal.ignored = files
            .ignored
            .iter()
            .map(|name| readable(name.as_os_str().as_encoded_bytes()))
            .collect();
        removal.ignored.sort_by_key(|name| name.ends_with('/'));
        removal.stamp = key(&(&tree.id, &entry.branch, &entry.head, &files.stamp, &commits))?;
        removal.commits = commits;
        removal.files = files;
        Ok(removal)
    }

    /// `expected` is the stamp the user was shown and agreed to.
    pub fn remove(&self, tree: &Worktree, expected: &str) -> Result<bool, Fault> {
        let _lock = self.lock("worktrees.lock")?;
        let now = self.removal(tree)?;
        if now.stamp != expected {
            return Err(Code::WorktreeRemovalChanged.into());
        }
        if let Some(reason) = now.blocks.first() {
            return Err(reason.clone());
        }
        tree.verify_git()?;
        kept::remove(self, tree, &now)
    }

    /// Moving a folder can break another repository or worktree inside it.
    fn nested(&self, tree: &Worktree, listed: &[Listed]) -> Result<Option<Fault>, Fault> {
        let projects = self.projects()?;
        let known = projects
            .iter()
            .flat_map(|project| [project.path(), &project.git_dir]);
        let inside = listed
            .iter()
            .map(|entry| entry.path.as_path())
            .chain(known)
            // The same form as the worktree's own path, or nothing is found inside it on Windows.
            .filter_map(|path| canonical(path).ok())
            .find(|path| path.starts_with(&tree.path) && *path != tree.path)
            .map(|path| Fault::with(Code::WorktreeNested, path.display()));
        Ok(inside)
    }
}

fn unchecked(error: Fault) -> Fault {
    Fault::because(Code::WorktreeUnchecked, error)
}

impl Worktree {
    /// Scan the log being deleted ourselves: Git can silently skip malformed or unreadable logs.
    fn head_log(&self) -> Result<BTreeSet<String>, Fault> {
        if !files_refs(|args| careful(&self.path, args, CHECKING))? {
            return Err(Code::GitUnreadable.into());
        }
        let log = self.admin.join("logs/HEAD");
        let file = match open_log(&log) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(BTreeSet::new())
            }
            Err(error) => return Err(storage_error(error)),
        };
        if !file.metadata().map_err(storage_error)?.is_file() {
            return Err(Code::GitUnreadable.into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_OUTPUT + 1)
            .read_to_end(&mut bytes)
            .map_err(storage_error)?;
        if bytes.len() as u64 > MAX_OUTPUT {
            return Err(Code::GitListTooLarge.into());
        }
        let mut hashes = BTreeSet::new();
        if bytes.is_empty() {
            return Ok(hashes);
        }
        let lines = bytes.strip_suffix(b"\n").ok_or(Code::GitUnreadable)?;
        for line in lines.split(|&byte| byte == b'\n') {
            let mut fields = line.splitn(3, |&byte| byte == b' ');
            for hash in fields.by_ref().take(2) {
                let hash =
                    commit_hash(std::str::from_utf8(hash).map_err(|_| Code::GitUnreadable)?)?;
                if hash.bytes().any(|byte| byte != b'0') {
                    hashes.insert(hash.to_owned());
                }
            }
            fields.next().ok_or(Code::GitUnreadable)?;
        }
        Ok(hashes)
    }

    /// Git resolves the surviving refs and both endpoints of surviving reflog entries.
    /// Put --single-worktree first, as it controls how --all and --reflog expand.
    fn lost_commits(&self) -> Result<Vec<Commit>, Fault> {
        let mut lost = self.head_log()?;
        let git_dir = &self.project.git_dir;
        let roots = |admin: &Path| -> Result<BTreeSet<String>, Fault> {
            let dir = format!("--git-dir={}", admin.to_str().ok_or(Code::PathUnsupported)?);
            let args = [
                dir.as_str(),
                "--no-replace-objects",
                "rev-list",
                "--single-worktree",
                "--no-walk",
                "--all",
                "--reflog",
            ];
            let text = git_output(git_dir, &args, CHECKING, None, true)?;
            std::str::from_utf8(&text)
                .map_err(|_| Code::GitUnreadable)?
                .lines()
                .map(|hash| commit_hash(hash).map(str::to_owned))
                .collect()
        };
        lost.extend(roots(&self.admin)?);
        let mut kept = roots(git_dir)?;
        for admin in fs::read_dir(git_dir.join("worktrees")).map_err(storage_error)? {
            let admin = admin.map_err(storage_error)?;
            if admin.file_type().map_err(storage_error)?.is_dir() {
                let path = canonical(&admin.path()).map_err(storage_error)?;
                if path != self.admin {
                    kept.extend(roots(&path)?);
                }
            }
        }
        let candidates: Vec<_> = lost.difference(&kept).collect();
        if candidates.is_empty() {
            return Ok(Vec::new());
        }
        let input: String = candidates
            .into_iter()
            .map(|hash| format!("{hash}\n"))
            .chain(kept.iter().map(|hash| format!("^{hash}\n")))
            .collect();
        let output = git_output(
            &self.path,
            &[
                "--no-replace-objects",
                "log",
                "--format=%H%x00%s",
                "-z",
                "--stdin",
            ],
            CHECKING,
            Some(input.into_bytes()),
            true,
        )?;
        let output = output.strip_suffix(&[0]).unwrap_or(&output);
        if output.is_empty() {
            return Ok(Vec::new());
        }
        let mut fields = output.split(|&byte| byte == 0);
        let mut commits = Vec::new();
        while let Some(hash) = fields.next() {
            let hash = commit_hash(std::str::from_utf8(hash).map_err(|_| Code::GitUnreadable)?)?;
            let title = fields.next().ok_or(Code::GitUnreadable)?;
            commits.push(Commit {
                hash: hash.to_owned(),
                title: readable(title),
            });
        }
        commits.sort_unstable_by(|a, b| a.hash.cmp(&b.hash));
        Ok(commits)
    }

    fn under_way(&self, own_head_lock: bool) -> Result<Option<Fault>, Fault> {
        for (file, name) in UNDER_WAY {
            if !(own_head_lock && file == "HEAD.lock") && there(&self.admin.join(file))? {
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
                    let name = git_name(name)?.to_owned();
                    if files.nested.is_none() {
                        files.nested = self.ignored_repository(&name)?;
                    }
                    self.ignored_stamp(&name, &mut stamp)?;
                    files.ignored.push(name);
                }
                _ => files.edited.push(readable(name)),
            }
        }
        if files
            .ignored
            .iter()
            .any(|name| name.as_os_str().as_encoded_bytes().ends_with(b"/"))
        {
            // Status groups ignored files for display. An in-place edit to a file
            // in a grouped directory does not change the directory's timestamps.
            let descendants = careful(
                &self.path,
                &[
                    "ls-files",
                    "--others",
                    "--ignored",
                    "--exclude-standard",
                    "-z",
                ],
                CHECKING,
            )?;
            stamp.update(&descendants);
            for name in descendants
                .split(|byte| *byte == 0)
                .filter(|name| !name.is_empty())
            {
                let name = git_name(name)?;
                if files.nested.is_none() {
                    files.nested = self.ignored_repository(name)?;
                }
                self.ignored_stamp(name, &mut stamp)?;
            }
        }
        files.stamp = stamp.finalize().to_vec();
        Ok(files)
    }

    fn ignored_repository(&self, name: &Path) -> Result<Option<PathBuf>, Fault> {
        if name.as_os_str().as_encoded_bytes().ends_with(b"/") {
            // Git lists a nested checkout as a directory entry and skips its contents.
            let directory = self.path.join(name.components().collect::<PathBuf>());
            return Ok(there(&directory.join(".git"))?.then_some(directory));
        }
        // A bare repository has no .git entry. Git lists its contents as ordinary files.
        let parent = name.parent().filter(|path| !path.as_os_str().is_empty());
        if let Some(parent) = parent.filter(|_| {
            name.file_name()
                .is_some_and(|file| file.eq_ignore_ascii_case("HEAD"))
        }) {
            // Git writes `/`; the path is shown, so it is put the system's way.
            let directory = self.path.join(parent.components().collect::<PathBuf>());
            if there(&directory.join("HEAD"))?
                && directory_entry(&directory.join("objects"))?
                && (directory_entry(&directory.join("refs"))?
                    || directory_entry(&directory.join("reftable"))?)
            {
                return Ok(Some(directory));
            }
        }
        Ok(None)
    }

    fn ignored_stamp(&self, name: &Path, stamp: &mut Sha256) -> Result<(), Fault> {
        let name: PathBuf = name.components().collect();
        // Another file of the same name is another one to lose.
        match entry_stamp(&self.path.join(name)) {
            Ok(entry) => stamp.update(entry),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                stamp.update(b"missing");
            }
            Err(error) => return Err(storage_error(error)),
        }
        Ok(())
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
                && there(&self.path.join(git_name(name)?))?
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
}

/// A file name as Git prints it.
#[cfg(unix)]
fn git_name(name: &[u8]) -> Result<&Path, Fault> {
    use std::os::unix::ffi::OsStrExt;
    Ok(Path::new(std::ffi::OsStr::from_bytes(name)))
}

#[cfg(windows)]
fn git_name(name: &[u8]) -> Result<&Path, Fault> {
    std::str::from_utf8(name)
        .map(Path::new)
        .map_err(|_| Code::PathUnsupported.into())
}

/// Neither follows a link nor waits for a pipe.
#[cfg(unix)]
fn open_log(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

#[cfg(windows)]
fn open_log(path: &Path) -> std::io::Result<File> {
    record_file::windows::open_record(path)
}

/// Which file is at the path, and when it was last changed. A link is not followed.
#[cfg(unix)]
fn entry_stamp(path: &Path) -> std::io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    let entry = fs::symlink_metadata(path)?;
    Ok(format!(
        "{:?}",
        (
            entry.dev(),
            entry.ino(),
            entry.len(),
            entry.mtime(),
            entry.mtime_nsec(),
            entry.ctime(),
            entry.ctime_nsec(),
        )
    ))
}

#[cfg(windows)]
fn entry_stamp(path: &Path) -> std::io::Result<String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    let entry = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    let found = held_folder::stat_open(&entry)?;
    Ok(format!(
        "{:?}",
        (found.identity, found.size, found.modified, found.changed)
    ))
}

fn commit_hash(text: &str) -> Result<&str, Fault> {
    if matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Ok(text);
    }
    Err(Code::GitUnreadable.into())
}

fn careful(cwd: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, Fault> {
    git(cwd, &[&CAREFUL, args].concat(), timeout)
}

fn there(path: &Path) -> Result<bool, Fault> {
    inspect_entry(path, |_| true)
}

fn directory_entry(path: &Path) -> Result<bool, Fault> {
    inspect_entry(path, |entry| entry.is_dir() || entry.is_symlink())
}

fn inspect_entry(path: &Path, matches: impl FnOnce(Metadata) -> bool) -> Result<bool, Fault> {
    match fs::symlink_metadata(path) {
        Ok(entry) => Ok(matches(entry)),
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

// These set up links and permissions as Unix has them.
#[cfg(test)]
mod tests;
