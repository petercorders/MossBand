//! A pull spends a single review. Network work is cancellable; an independent helper owns the
//! local fast-forward once launched, so closing or force-quitting the window cannot interrupt it.
mod finish;
mod install;
pub(in crate::workspace) use install::move_exclusive;
mod recover;
#[cfg(all(unix, test))]
pub(super) use recover::tests::crash_at;

use super::{branch, commits, head, is_ancestor, local, local_optional, tips, unchanged};
use super::{Commit, Config, Job, Snapshot, State, Target, Tips, View, Worktree};
use crate::fault::{Code, Fault};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

#[cfg(unix)]
type Lease = File;
#[cfg(windows)]
type Lease = crate::file_lock::Lock;

pub(super) use finish::{acknowledge, previous, Recovery};
pub use finish::{run_helper, HELPER_FLAG};

pub(crate) fn share(tree: &Worktree, data: &Path) -> Result<Lease, Fault> {
    finish::share(tree, data)
}

#[derive(Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Local {
    pub buffers: Vec<String>,
    pub drafts: Vec<String>,
    pub resident: bool,
}

#[derive(Serialize)]
pub(super) struct Preview {
    pub review: Option<u32>,
    pub(super) tip: String,
    pub(super) commits: Vec<Commit>,
    pub(super) files: Vec<String>,
    pub(super) blocks: Vec<Fault>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Plan {
    paths: Vec<String>,
    old_paths: Vec<String>,
    new_paths: Vec<String>,
    guards: Guard,
    local: Local,
    tracking: Option<String>,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Guard {
    index: String,
    files: Vec<Option<[i64; 8]>>,
    folded: bool,
}

pub(super) fn inspect(
    tree: &Worktree,
    job: &Job,
    snapshot: Option<&Snapshot>,
    view: &View,
    local_state: impl FnOnce() -> Result<Local, Fault>,
) -> Result<Option<(Preview, Option<Plan>)>, Fault> {
    let Some(snapshot) = snapshot else {
        return Ok(None);
    };
    let Tips::Branch(tip) = &snapshot.tips else {
        return Ok(None);
    };
    if !matches!(view.state, State::Behind | State::Diverged) {
        return Ok(None);
    }
    let cwd = &tree.path;
    let mut preview = Preview {
        review: None,
        tip: tip.clone(),
        commits: commits(
            job,
            cwd,
            tip,
            std::slice::from_ref(&snapshot.head),
            &snapshot.target,
        )?,
        files: Vec::new(),
        blocks: Vec::new(),
    };
    if view.state != State::Behind {
        return Ok(Some((preview, None)));
    }

    let Incoming {
        paths,
        old_paths,
        new_paths,
        special,
    } = incoming(job, cwd, &snapshot.head, tip)?;
    preview.files = paths
        .iter()
        .map(|path| snapshot.target.redact.label(path))
        .collect();
    let mut blocked = special;
    let local_state = match local_state() {
        Ok(value) => value,
        Err(_) => {
            blocked.push(Code::PullEditorUnknown.into());
            Local::default()
        }
    };
    if let Some(problem) = setup(job, cwd, &tree.admin, &snapshot.local_branch, &paths, tip)? {
        blocked.push(problem);
    }
    let guard = guard(job, cwd, &tree.admin, &paths);
    let plan = match guard {
        Ok(guards) => {
            if blocked.is_empty()
                || blocked
                    .iter()
                    .all(|problem| problem.code == Code::PullEditorUnknown)
            {
                blocked.extend(conflicts(
                    job,
                    cwd,
                    &tree.admin,
                    &paths,
                    guards.folded,
                    &local_state,
                )?);
            }
            blocked.is_empty().then_some(Plan {
                paths,
                old_paths,
                new_paths,
                guards,
                local: local_state,
                tracking: local_optional(
                    job,
                    cwd,
                    &["show-ref", "--verify", "--hash", &snapshot.target.track],
                )?,
            })
        }
        Err(problem) => {
            blocked.push(problem);
            None
        }
    };
    preview.blocks.extend(
        blocked
            .into_iter()
            .map(|problem| redacted(problem, &snapshot.target)),
    );
    unchanged(tree, job, snapshot)?;
    Ok(Some((preview, plan)))
}

fn redacted(problem: Fault, target: &Target) -> Fault {
    match problem.value {
        Some(value) => Fault::with(problem.code, target.redact.label(&value)),
        None => problem,
    }
}

pub(super) fn apply<G>(
    tree: &Worktree,
    data: &Path,
    job: &Job,
    snapshot: &Snapshot,
    plan: &Plan,
    protect: impl FnOnce() -> Result<(Local, G), Fault>,
) -> Result<View, Fault> {
    unchanged(tree, job, snapshot).map_err(|_| Code::PullChanged)?;
    let Tips::Branch(tip) = &snapshot.tips else {
        return Err(Code::PullChanged.into());
    };
    if tips(job, &tree.path, &snapshot.target)?.0 != snapshot.tips {
        return Err(Code::PullChanged.into());
    }
    let (local_state, _reservation) = protect()?;
    if let Some(problem) = local_conflicts(&plan.paths, plan.guards.folded, &local_state)
        .into_iter()
        .next()
    {
        return Err(redacted(problem, &snapshot.target));
    }
    if local_state != plan.local {
        return Err(Code::PullChanged.into());
    }
    unchanged(tree, job, snapshot).map_err(|_| Code::PullChanged)?;
    finish::apply(tree, data, job, snapshot, plan, tip)
        .map_err(|problem| redacted(problem, &snapshot.target))?;
    Ok(View::new(
        State::Current,
        Some(snapshot.target.redact.label(&snapshot.local_branch)),
        Some(tip.clone()),
    )
    .destination(&snapshot.target))
}

fn path_text(bytes: &[u8]) -> Result<&str, Fault> {
    std::str::from_utf8(bytes).map_err(|_| Code::PullUnsupported.into())
}

struct Incoming {
    paths: Vec<String>,
    old_paths: Vec<String>,
    new_paths: Vec<String>,
    special: Vec<Fault>,
}

fn incoming(job: &Job, cwd: &Path, head: &str, tip: &str) -> Result<Incoming, Fault> {
    let data = local(
        job,
        cwd,
        &[
            "diff-tree",
            "-r",
            "--raw",
            "-z",
            "--no-renames",
            "--no-abbrev",
            head,
            tip,
            "--",
        ],
    )?;
    let mut records = data
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty());
    let mut incoming = Incoming {
        paths: Vec::new(),
        old_paths: Vec::new(),
        new_paths: Vec::new(),
        special: Vec::new(),
    };
    while let Some(info) = records.next() {
        let info = path_text(info)?;
        let path = path_text(records.next().ok_or(Code::GitUnreadable)?)?;
        if !valid_path(path) {
            return Err(Code::PullUnsupported.into());
        }
        let mut fields = info.split_ascii_whitespace();
        let old = fields
            .next()
            .and_then(|mode| mode.strip_prefix(':'))
            .ok_or(Code::GitUnreadable)?;
        let new = fields.next().ok_or(Code::GitUnreadable)?;
        if old == "160000" || new == "160000" {
            incoming
                .special
                .push(Fault::with(Code::PullSubmodule, path));
        }
        if old != "000000" {
            incoming.old_paths.push(path.to_owned());
        }
        if new != "000000" {
            incoming.new_paths.push(path.to_owned());
        }
        incoming.paths.push(path.to_owned());
    }
    Ok(incoming)
}

fn valid_path(path: &str) -> bool {
    path.split('/').all(|part| {
        !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
    })
}

fn setting(job: &Job, cwd: &Path, name: &str) -> Result<Option<String>, Fault> {
    local_optional(job, cwd, &["config", "--get", name])
}

fn exists(path: &Path) -> Result<bool, Fault> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

#[cfg(unix)]
fn hook_active(path: &Path) -> bool {
    match fs::metadata(path) {
        Ok(metadata) => metadata.is_file() && metadata.permissions().mode() & 0o111 != 0,
        Err(error) => error.kind() != io::ErrorKind::NotFound,
    }
}

#[cfg(any(windows, test))]
fn windows_hook_active(path: &Path) -> bool {
    let mut exe = path.as_os_str().to_owned();
    exe.push(".exe");
    exists(path).unwrap_or(true) || exists(Path::new(&exe)).unwrap_or(true)
}

fn setup(
    job: &Job,
    cwd: &Path,
    admin: &Path,
    name: &str,
    paths: &[String],
    tip: &str,
) -> Result<Option<Fault>, Fault> {
    if !checked_here(job, cwd, name)? {
        return Ok(Some(Code::PullCheckout.into()));
    }
    for state in [
        "MERGE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "sequencer",
        "BISECT_START",
    ] {
        if exists(&admin.join(state))? {
            return Ok(Some(Fault::with(Code::CommitOperation, state)));
        }
    }
    for name in ["core.sparseCheckout", "core.splitIndex", "core.fsmonitor"] {
        if setting(job, cwd, name)?.is_some_and(|value| {
            !matches!(
                value.to_ascii_lowercase().as_str(),
                "false" | "no" | "off" | "0"
            )
        }) {
            return Ok(Some(Fault::with(Code::PullSetting, name)));
        }
    }
    if !local(job, cwd, &["rev-parse", "--shared-index-path"])?.is_empty()
        || !crate::workspace::files_refs(|args| local(job, cwd, args))?
        || !local(job, cwd, &["ls-files", "--unmerged", "-z"])?.is_empty()
    {
        return Ok(Some(Code::PullUnsupported.into()));
    }
    for hook in ["post-merge", "post-checkout", "reference-transaction"] {
        let found = local(
            job,
            cwd,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                &format!("hooks/{hook}"),
            ],
        )?;
        let found = path_text(found.strip_suffix(b"\n").ok_or(Code::GitUnreadable)?)?;
        #[cfg(unix)]
        let active = hook_active(Path::new(found));
        #[cfg(windows)]
        let active = windows_hook_active(Path::new(found));
        if active {
            return Ok(Some(Fault::with(Code::PullHook, hook)));
        }
        #[cfg(windows)]
        {
            let result = job.run(
                cwd,
                &["hook", "list", "-z", "--show-scope", hook],
                super::LOCAL,
                None,
                false,
            )?;
            if result.status.success() {
                let active = result.stdout.split(|byte| *byte == 0).any(|entry| {
                    // Git prefixes configured hooks with their config scope. Traditional
                    // hooks have already been checked at their resolved filesystem paths.
                    entry.contains(&b'\t') && !entry.starts_with(b"event-disabled\t")
                });
                if active {
                    return Ok(Some(Fault::with(Code::PullHook, hook)));
                }
            } else if !(result.legacy_hook_list()
                || result.status.code() == Some(1) && result.stdout.is_empty())
            {
                return Err(Code::PullUnsupported.into());
            }
        }
    }
    if !paths.is_empty() {
        // Filter safety must include the attributes that arrive with the new commit.
        let input = paths.join("\0") + "\0";
        let source = format!("--source={tip}");
        for from in [None, Some("--cached"), Some(source.as_str())] {
            let mut args = vec!["check-attr", "-z", "--stdin"];
            args.extend(from);
            args.push("filter");
            let out = job.run(
                cwd,
                &args,
                super::LOCAL,
                Some(input.as_bytes().to_owned()),
                false,
            )?;
            if !out.status.success() {
                return Ok(Some(Code::PullUnsupported.into()));
            }
            let values = out.readable()?;
            let values: Vec<_> = values
                .split(|byte| *byte == 0)
                .filter(|entry| !entry.is_empty())
                .collect();
            for entry in values.chunks_exact(3) {
                if !matches!(entry[2], b"unspecified" | b"unset") {
                    return Ok(Some(Fault::with(Code::PullFilter, path_text(entry[0])?)));
                }
            }
        }
    }
    Ok(None)
}

fn checked_here(job: &Job, cwd: &Path, branch: &str) -> Result<bool, Fault> {
    let list = local(job, cwd, &["worktree", "list", "--porcelain", "-z"])?;
    let reference = format!("branch refs/heads/{branch}");
    let mut seen = 0;
    let mut here = false;
    let mut folder = None;
    for field in list.split(|byte| *byte == 0) {
        if field.is_empty() {
            folder = None;
        } else if let Some(path) = field.strip_prefix(b"worktree ") {
            folder = Some(path);
        } else if field == reference.as_bytes() {
            seen += 1;
            here |= folder.is_some_and(|path| checkout_path_matches(path, cwd));
        }
    }
    Ok(here && seen == 1)
}

#[cfg(unix)]
fn checkout_path_matches(path: &[u8], cwd: &Path) -> bool {
    path == cwd.as_os_str().as_encoded_bytes()
}

#[cfg(windows)]
fn checkout_path_matches(path: &[u8], cwd: &Path) -> bool {
    path_text(path).is_ok_and(|path| {
        crate::workspace::canonical(Path::new(path)).is_ok_and(|listed| listed == cwd)
    })
}

fn guard(job: &Job, cwd: &Path, admin: &Path, paths: &[String]) -> Result<Guard, Fault> {
    let index = index_version(&admin.join("index"))?;
    let folded = setting(job, cwd, "core.ignorecase")?.is_some_and(|value| value == "true")
        || case_alias(cwd)?;
    let files = paths
        .iter()
        .map(|path| match file_version(&cwd.join(path)) {
            Ok(item) => Ok(Some(item)),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                Ok(None)
            }
            Err(error) => Err(Fault::from(error)),
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Guard {
        index,
        files,
        folded,
    })
}

fn case_alias(cwd: &Path) -> io::Result<bool> {
    let actual = file_version(&cwd.join(".git"));
    let upper = file_version(&cwd.join(".GIT"));
    #[cfg(windows)]
    for result in [&actual, &upper] {
        if let Err(error) = result {
            if error.kind() != io::ErrorKind::NotFound {
                return Err(io::Error::other(error.to_string()));
            }
        }
    }
    Ok(matches!((actual, upper), (Ok(a), Ok(b)) if a[..2] == b[..2]))
}

#[cfg(unix)]
fn file_version(path: &Path) -> io::Result<[i64; 8]> {
    let item = fs::symlink_metadata(path)?;
    Ok([
        item.dev() as i64,
        item.ino() as i64,
        item.mode() as i64,
        item.size() as i64,
        item.mtime(),
        item.mtime_nsec(),
        item.ctime(),
        item.ctime_nsec(),
    ])
}

#[cfg(windows)]
fn file_version(path: &Path) -> io::Result<[i64; 8]> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    let file = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    let item = crate::held_folder::stat_open(&file)?;
    if matches!(item.identity.1, 0 | u64::MAX) {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok([
        item.identity.0 as i64,
        item.identity.1 as i64,
        item.mode.into(),
        item.size as i64,
        item.modified.0,
        item.modified.1,
        item.changed.0,
        item.changed.1,
    ])
}

#[cfg(unix)]
fn open_git_file(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

#[cfg(windows)]
use crate::record_file::windows::open_record as open_git_file;

fn index_version(path: &Path) -> Result<String, Fault> {
    let file = open_git_file(path).map_err(|_| Code::PullUnsupported)?;
    if !file.metadata()?.is_file() {
        return Err(Code::PullUnsupported.into());
    }
    let mut bytes = Vec::new();
    file.take(48 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > 48 * 1024 * 1024 {
        return Err(Code::PullUnsupported.into());
    }
    Ok(Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn overlap(incoming: &[String], path: &str, folded: bool) -> bool {
    let hit = |a: &str, b: &str| {
        a == b
            || a.strip_prefix(b)
                .is_some_and(|suffix| suffix.starts_with('/'))
    };
    if folded {
        let path = path.to_lowercase();
        incoming.iter().any(|incoming| {
            let incoming = incoming.to_lowercase();
            hit(&incoming, &path) || hit(&path, &incoming)
        })
    } else {
        incoming
            .iter()
            .any(|incoming| hit(incoming, path) || hit(path, incoming))
    }
}

fn local_conflicts(paths: &[String], folded: bool, local: &Local) -> Vec<Fault> {
    let mut blocked = Vec::new();
    if local.resident {
        blocked.push(Code::PullResident.into());
    }
    for (reason, names) in [
        (Code::PullBuffer, &local.buffers),
        (Code::PullDraft, &local.drafts),
    ] {
        blocked.extend(
            names
                .iter()
                .filter(|name| overlap(paths, name, folded))
                .map(|name| Fault::with(reason, name)),
        );
    }
    blocked
}

fn conflicts(
    job: &Job,
    cwd: &Path,
    admin: &Path,
    paths: &[String],
    folded: bool,
    state: &Local,
) -> Result<Vec<Fault>, Fault> {
    let mut result = local_conflicts(paths, folded, state);
    if paths.is_empty() {
        return Ok(result);
    }
    let tracked = local(job, cwd, &["ls-files", "-v", "-z"])?;
    let mut scope = BTreeSet::new();
    for entry in tracked
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty())
    {
        let Some((status, path)) = entry.split_at_checked(2) else {
            return Err(Code::GitUnreadable.into());
        };
        let path = path_text(path)?;
        if overlap(paths, path, folded) {
            scope.insert(format!(":(literal){path}"));
            if status[0] == b'S' || status[0].is_ascii_lowercase() {
                result.push(Fault::with(Code::PullHidden, path));
            }
        }
    }
    let untracked = local(job, cwd, &["ls-files", "--others", "-z"])?;
    for path in untracked
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty())
    {
        let path = path_text(path)?.trim_end_matches('/');
        if overlap(paths, path, folded) {
            result.push(Fault::with(Code::PullUntracked, path));
        }
    }
    // Include incoming paths even when absent from the index (e.g. a staged deletion).
    scope.extend(paths.iter().map(|path| format!(":(literal){path}")));
    for (reason, mut args) in [
        (Code::PullStaged, vec!["diff-index", "--cached", "HEAD"]),
        (Code::PullEdited, vec!["diff"]),
    ] {
        args.extend([
            "--name-only",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--",
        ]);
        args.extend(scope.iter().map(String::as_str));
        let out = if reason == Code::PullEdited {
            install::working_diff(job, cwd, admin, &args)?
        } else {
            local(job, cwd, &args)?
        };
        for path in out
            .split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
        {
            let path = path_text(path)?;
            if overlap(paths, path, folded) {
                result.push(Fault::with(reason, path));
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_checks_the_plain_hook_and_the_exe_suffix() {
        let hooks = tempfile::tempdir().unwrap();
        let path = hooks.path().join("post-merge");
        fs::write(path.with_extension("sample"), "example").unwrap();
        assert!(!windows_hook_active(&path));
        fs::write(&path, "#!/bin/sh\nexit 0\n").unwrap();
        assert!(windows_hook_active(&path));
        #[cfg(unix)]
        assert!(!hook_active(&path));
        fs::remove_file(&path).unwrap();
        fs::write(path.with_extension("exe"), "hook").unwrap();
        assert!(windows_hook_active(&path));
    }

    #[cfg(windows)]
    #[test]
    fn a_hook_without_an_execute_bit_blocks_pull_on_windows() {
        use crate::workspace::tests::{fixture_git, Fixture};
        let fixture = Fixture::new(true);
        let cwd = &fixture.repo;
        let admin = cwd.join(".git");
        let hooks = cwd.join("custom hooks");
        fs::create_dir(&hooks).unwrap();
        fixture_git(cwd, &["config", "core.hooksPath", "custom hooks"]);
        let job = Job::default();
        let tip = head(&job, cwd).unwrap().unwrap();
        assert!(setup(&job, cwd, &admin, "main", &[], &tip)
            .unwrap()
            .is_none());
        fs::write(
            hooks.join("post-merge"),
            "#!/bin/sh\nprintf hooked > hook-ran\n",
        )
        .unwrap();
        local(&job, cwd, &["hook", "run", "post-merge", "--", "0"]).unwrap();
        assert_eq!(fs::read_to_string(cwd.join("hook-ran")).unwrap(), "hooked");
        assert_eq!(
            setup(&job, cwd, &admin, "main", &[], &tip).unwrap(),
            Some(Fault::with(Code::PullHook, "post-merge"))
        );
    }
}
