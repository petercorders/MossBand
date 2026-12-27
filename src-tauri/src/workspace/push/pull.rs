//! A pull spends a single review. Network work is cancellable; an independent helper owns the
//! local fast-forward once launched, so closing or force-quitting the window cannot interrupt it.
mod finish;
mod install;

use super::{branch, commits, head, is_ancestor, local, local_optional, tips, unchanged};
use super::{Commit, Config, Job, Snapshot, State, Target, Tips, View, Worktree};
use crate::fault::{Code, Fault};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, Read},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};

pub use finish::{run_helper, HELPER_FLAG};

pub fn share(tree: &Worktree, data: &Path) -> Result<File, Fault> {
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
    previous: Option<finish::Outcome>,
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
    data: &Path,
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
    let previous = finish::previous(tree, data, job)?;
    if !matches!(view.state, State::Behind | State::Diverged) && previous.is_none() {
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
        previous,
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
    if matches!(previous, Some(finish::Outcome::Unknown)) {
        blocked.push(Code::PullUnknown.into());
    }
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
    if tips(job, &tree.path, &snapshot.target)? != snapshot.tips {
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
        || local(job, cwd, &["rev-parse", "--show-ref-format"])? != b"files\n"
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
        match fs::metadata(found) {
            Ok(metadata) if metadata.is_file() && metadata.permissions().mode() & 0o111 != 0 => {
                return Ok(Some(Fault::with(Code::PullHook, hook)));
            }
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(_) => return Ok(Some(Fault::with(Code::PullHook, hook))),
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
            here |= folder == Some(cwd.as_os_str().as_encoded_bytes());
        }
    }
    Ok(here && seen == 1)
}

fn guard(job: &Job, cwd: &Path, admin: &Path, paths: &[String]) -> Result<Guard, Fault> {
    let index = index_version(&admin.join("index"))?;
    let folded = setting(job, cwd, "core.ignorecase")?.is_some_and(|value| value == "true")
        || matches!((fs::symlink_metadata(cwd.join(".git")), fs::symlink_metadata(cwd.join(".GIT"))),
            (Ok(a), Ok(b)) if a.dev() == b.dev() && a.ino() == b.ino());
    let files = paths
        .iter()
        .map(|path| match fs::symlink_metadata(cwd.join(path)) {
            Ok(item) => Ok(Some([
                item.dev() as i64,
                item.ino() as i64,
                item.mode() as i64,
                item.size() as i64,
                item.mtime(),
                item.mtime_nsec(),
                item.ctime(),
                item.ctime_nsec(),
            ])),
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

fn index_version(path: &Path) -> Result<String, Fault> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| Code::PullUnsupported)?;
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
