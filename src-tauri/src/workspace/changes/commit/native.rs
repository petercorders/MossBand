//! Git owns the partial commit. The attempt is stored before Git starts;
//! its branch and worktree reflogs identify the result even if the app loses the reply.

use super::*;
#[cfg(unix)]
use std::os::fd::RawFd;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};

mod process;
mod signer;
mod staging;

#[cfg(windows)]
pub(super) use signer::{check_unsigned, require_unsigned};

pub const HELPER_FLAG: &str = "--mossband-commit-helper";

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Effects {
    changed_paths: Vec<String>,
    omitted_paths: Vec<String>,
    working_paths: Vec<String>,
    actual_patch: Option<String>,
    actual_message: Option<String>,
    different_parent: bool,
    branch_unverified: bool,
    comparison_unavailable: bool,
    post_commit_problem: bool,
    output: String,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Attempt {
    native: bool,
    id: String,
    old_head: String,
    reference: String,
    selected: BTreeMap<String, Option<Entry>>,
    working_before: BTreeMap<String, Option<String>>,
    message: String,
    result: Option<ResultRecord>,
    #[serde(default)]
    stage: staging::Stage,
    #[serde(default)]
    before_git: bool,
}

#[derive(Deserialize, Serialize)]
struct ResultRecord {
    published: Option<String>,
    index_warning: bool,
    effects: Effects,
}

#[derive(Default)]
struct Activity {
    running: Option<Active>,
    early_cancel: Option<String>,
}

struct Active {
    id: String,
    stop: Arc<AtomicBool>,
    progress: process::Progress,
}

type Running = HashMap<PathBuf, Activity>;
static RUNNING: OnceLock<Mutex<Running>> = OnceLock::new();

#[cfg(test)]
pub(super) use process::with_deadline;
#[cfg(test)]
pub(super) use staging::AFTER_SWAP;

#[cfg(test)]
thread_local! {
    pub(super) static AFTER_GIT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

fn running() -> &'static Mutex<Running> {
    RUNNING.get_or_init(Mutex::default)
}

pub fn stop() {
    if let Ok(running) = running().lock() {
        for active in running
            .values()
            .filter_map(|activity| activity.running.as_ref())
        {
            active.stop.store(true, Ordering::Relaxed);
        }
    }
}

pub(super) fn cancel(folder: &Path, key: &str, id: &str) {
    if let Ok(mut running) = running().lock() {
        let state = running
            .entry(folder.join(format!("{key}.json")))
            .or_default();
        if let Some(active) = &state.running {
            if active.id == id {
                active.stop.store(true, Ordering::Relaxed);
            }
        } else {
            state.early_cancel = Some(id.into());
        }
    }
}

pub(super) fn progress(folder: &Path, key: &str, id: &str) -> Result<Answer, Fault> {
    let running = running().lock().map_err(|_| Code::System)?;
    let active = running
        .get(&folder.join(format!("{key}.json")))
        .and_then(|activity| activity.running.as_ref())
        .filter(|active| active.id == id);
    let hook = active.and_then(|active| active.progress.snapshot());
    Ok(Answer::Progress {
        active: active.is_some(),
        seconds: hook
            .as_ref()
            .map_or(0, |hook| hook.started.elapsed().as_secs()),
        hook: hook.map(|hook| hook.name),
    })
}

pub(super) fn perform(
    tree: &Worktree,
    record: &Path,
    #[cfg(unix)] lock: RawFd,
    #[cfg(windows)] lock: &crate::file_lock::Lock,
    review: &Review,
    message: &str,
    id: String,
) -> Result<Answer, Fault> {
    let progress = process::Progress::default();
    let stop = {
        let mut running = running().lock().map_err(|_| Code::System)?;
        let state = running.entry(record.to_owned()).or_default();
        let stop = Arc::new(AtomicBool::new(
            state.early_cancel.take().as_deref() == Some(id.as_str()),
        ));
        state.running = Some(Active {
            id: id.clone(),
            stop: stop.clone(),
            progress: progress.clone(),
        });
        stop
    };
    let result = perform_once(tree, record, lock, review, message, id, (stop, progress));
    if let Ok(mut running) = running().lock() {
        running.remove(record);
    }
    result
}

fn perform_once(
    tree: &Worktree,
    record: &Path,
    #[cfg(unix)] lock: RawFd,
    #[cfg(windows)] lock: &crate::file_lock::Lock,
    review: &Review,
    message: &str,
    id: String,
    activity: (Arc<AtomicBool>, process::Progress),
) -> Result<Answer, Fault> {
    let (stop, progress) = activity;
    let git = ReadGit::open(tree)?;
    let sign = signer::configured(&git, review.execution.signing.as_deref())?;
    let candidates = recheck(&git, review, false)?;
    let mut selected = BTreeMap::new();
    let mut working_before = BTreeMap::new();
    let mut new_paths = Vec::new();
    for candidate in candidates {
        if candidate.untracked {
            new_paths.push(candidate.selection.path.clone());
        }
        if let Some(old) = candidate.selection.previous {
            working_before.insert(old.clone(), None);
            selected.insert(old, None);
        }
        working_before.insert(
            candidate.selection.path.clone(),
            candidate.new.as_ref().map(|_| {
                let disk = candidate.disk.as_ref().unwrap_or(&candidate.text);
                transaction::index_version(disk.as_bytes())
            }),
        );
        selected.insert(candidate.selection.path, candidate.new);
    }
    let request = process::Request {
        cwd: tree.path.clone(),
        worktree_id: tree.id.clone(),
        owner: std::process::id(),
        id: id.clone(),
        reference: review.branch.clone(),
        head: review.head.clone(),
        message: message.to_owned(),
        paths: selected.keys().cloned().collect(),
        sign,
    };
    let mut attempt = Attempt {
        native: true,
        id,
        old_head: review.head.clone(),
        reference: review.branch.clone(),
        selected,
        working_before,
        message: message.to_owned(),
        result: None,
        stage: staging::Stage::default(),
        before_git: true,
    };
    tree.verify_git()?;
    transaction::store(record, &attempt)?;
    let report_path = record.with_extension("report.json");
    let stage = if !new_paths.is_empty() && !stop.load(Ordering::Relaxed) {
        staging::add(&git, record, review, &mut attempt, &new_paths)
    } else {
        Ok(())
    };
    let launch = match stage {
        Ok(()) => {
            attempt.before_git = false;
            match transaction::store(record, &attempt) {
                Ok(()) => process::launch(lock, &report_path, &request, stop, progress),
                Err(problem) => {
                    attempt.before_git = true;
                    Err(problem)
                }
            }
        }
        Err(problem) => {
            let _ = process::not_run(&report_path, &request.id);
            Err(problem)
        }
    };
    #[cfg(test)]
    AFTER_GIT.with(|callback| {
        if let Some(callback) = callback.take() {
            callback();
        }
    });
    let answer = recover(tree, record, attempt).map_err(transaction::uncertain)?;
    match answer {
        Answer::Committed { .. } | Answer::Blocked { .. } => Ok(answer),
        Answer::NotCommitted {
            ref retained_staging,
            ..
        } if !retained_staging.is_empty() => Ok(answer),
        _ => Err(launch?.fault()),
    }
}

fn marker(git: &ReadGit<'_>, reference: &str, id: &str) -> Result<Option<String>, Fault> {
    let output = unavailable(git.original(&[
        "reflog",
        "show",
        "-n128",
        "--format=%H%x00%gs",
        "-z",
        reference,
    ]))?;
    let prefix = format!("{}: ", transaction::reflog_message(id));
    let mut fields = output
        .as_deref()
        .unwrap_or_default()
        .split(|byte| *byte == 0);
    let mut published = None;
    while let (Some(object), Some(action)) = (fields.next(), fields.next()) {
        if action.starts_with(prefix.as_bytes()) {
            published = Some(oid(object).ok_or(Code::CommitUnknown)?.to_owned());
        }
    }
    Ok(published)
}

pub(super) fn recover(tree: &Worktree, path: &Path, mut attempt: Attempt) -> Result<Answer, Fault> {
    let report_path = path.with_extension("report.json");
    if attempt.result.is_none() {
        let report = process::report(&report_path, &attempt.id)?;
        if attempt.before_git || report.as_ref().is_some_and(process::Report::never_started) {
            attempt.result = Some(ResultRecord {
                published: None,
                index_warning: false,
                effects: Effects::default(),
            });
            transaction::store(path, &attempt)?;
        } else {
            attempt.result = Some(git_result(tree, &attempt, report).map_err(|problem| {
                if attempt.stage.pending() {
                    Fault::because(Code::CommitStageRollback, problem)
                } else {
                    problem
                }
            })?);
            transaction::store(path, &attempt)?;
        }
    }
    let published = attempt
        .result
        .as_ref()
        .is_some_and(|result| result.published.is_some());
    let cleanup = staging::finish(tree, path, &mut attempt, published);
    let result = attempt.result.ok_or(Code::CommitUnknown)?;
    let receipt = match result.published {
        Some(commit) => Answer::Committed {
            commit,
            attempt: attempt.id,
            index_warning: result.index_warning,
            effects: Some(result.effects),
        },
        None => Answer::NotCommitted {
            problem: process::report(&report_path, &attempt.id)?.map(process::Report::fault),
            attempt: attempt.id,
            retained_staging: attempt.stage.retained,
        },
    };
    Ok(if cleanup.is_err() {
        Answer::Blocked {
            receipt: Box::new(receipt),
            problem: Code::CommitStageRollback.into(),
        }
    } else {
        receipt
    })
}

fn git_result(
    tree: &Worktree,
    attempt: &Attempt,
    report: Option<process::Report>,
) -> Result<ResultRecord, Fault> {
    let git = ReadGit::open(tree)?;
    let branch = marker(&git, &attempt.reference, &attempt.id);
    let hook_stopped_commit = report
        .as_ref()
        .is_some_and(process::Report::failed_before_publish);
    let (published, branch_unverified) = match branch {
        Ok(Some(commit)) => (Some(commit), false),
        candidate => match marker(&git, "HEAD", &attempt.id)? {
            Some(commit) => (Some(commit), true),
            None if hook_stopped_commit => (None, false),
            None => (candidate?, false),
        },
    };
    let index_warning = published.is_some()
        && (report.as_ref().is_none_or(|report| !report.successful())
            || present(&tree.admin.join("index.lock"))?);
    let effects = if let Some(commit) = &published {
        let mut effects = comparison(&git, commit, attempt).unwrap_or(Effects {
            comparison_unavailable: true,
            ..Effects::default()
        });
        effects.post_commit_problem = report.as_ref().is_none_or(process::Report::warning);
        effects.output = report.map_or_else(String::new, |report| report.output);
        effects.branch_unverified = branch_unverified;
        effects
    } else {
        if !hook_stopped_commit
            && (report.as_ref().is_some_and(process::Report::successful)
                || git.head()?.as_deref() != Some(&attempt.old_head)
                || checked_ref(&git)? != attempt.reference)
        {
            return Err(Code::CommitUnknown.into());
        }
        Effects::default()
    };
    Ok(ResultRecord {
        index_warning,
        published,
        effects,
    })
}

fn comparison(git: &ReadGit<'_>, commit: &str, attempt: &Attempt) -> Result<Effects, Fault> {
    let object = git.original(&["cat-file", "commit", commit])?;
    let (headers, message) = object.split_at(
        object
            .windows(2)
            .position(|pair| pair == b"\n\n")
            .ok_or(Code::GitUnreadable)?,
    );
    let parents: Vec<_> = headers
        .split(|byte| *byte == b'\n')
        .filter_map(|line| line.strip_prefix(b"parent "))
        .collect();
    let expected_message = format!("{}\n", attempt.message);
    let diff = parse_diff(&git.original(&[
        "diff-tree",
        "--no-commit-id",
        "--raw",
        "--no-renames",
        "--no-abbrev",
        "-r",
        "-z",
        &attempt.old_head,
        commit,
    ])?)?;
    let mut paths = diff
        .keys()
        .map(Vec::as_slice)
        .collect::<std::collections::BTreeSet<_>>();
    paths.extend(attempt.selected.keys().map(|path| path.as_bytes()));
    let changed: Vec<_> = paths
        .into_iter()
        .filter(|path| {
            let expected = std::str::from_utf8(path)
                .ok()
                .and_then(|name| attempt.selected.get(name));
            let matches = match (expected, diff.get(*path)) {
                (Some(Some(entry)), Some(row)) => {
                    row.new_mode == entry.mode && row.new_object == entry.object
                }
                (Some(None), Some(row)) => row.status() == Status::Deleted,
                _ => false,
            };
            !matches
        })
        .collect();
    let changed_paths = changed
        .iter()
        .copied()
        .filter(|path| diff.contains_key(*path))
        .take(81)
        .map(display)
        .collect();
    let omitted_paths = changed
        .iter()
        .copied()
        .filter(|path| !diff.contains_key(*path))
        .take(81)
        .map(display)
        .collect();
    let patchable = |path: &[u8]| {
        allowed(path).is_some()
            && diff.get(path).is_some_and(|row| {
                [&row.old_mode, &row.new_mode]
                    .iter()
                    .all(|mode| matches!(mode.as_str(), "100644" | "100755" | "000000"))
            })
    };
    let names: Vec<_> = changed
        .iter()
        .copied()
        .take(81)
        .filter_map(|path| {
            let name = allowed(path)?;
            if !patchable(path) {
                return None;
            }
            // A literal pathspec can also match descendants of a path that used
            // to be a file. Keep normal preview protections for the whole patch.
            let protected_descendant = diff.keys().any(|child| {
                child
                    .strip_prefix(path)
                    .is_some_and(|suffix| suffix.starts_with(b"/") && !patchable(child))
            });
            (!protected_descendant).then_some(name)
        })
        .collect();
    let actual_patch = if names.is_empty() {
        None
    } else {
        let mut args = vec![
            "diff-tree",
            "--no-commit-id",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-color",
            "-p",
            "-r",
            &attempt.old_head,
            commit,
            "--",
        ];
        args.extend(names);
        git.original(&args)
            .ok()
            .map(|patch| process::safe_output(&patch))
    };
    let message = &message[2..];
    let working_paths = attempt
        .working_before
        .iter()
        .filter_map(|(name, before)| {
            let unchanged = match before {
                Some(version) => editor::read_preview(editor::Root::worktree(git.tree), name, BLOB)
                    .is_ok_and(|text| transaction::index_version(text.as_bytes()) == *version),
                None => present(&git.tree.path.join(name)).is_ok_and(|exists| !exists),
            };
            (!unchanged).then(|| display(name.as_bytes()))
        })
        .collect();
    Ok(Effects {
        changed_paths,
        omitted_paths,
        working_paths,
        actual_patch,
        actual_message: (message != expected_message.as_bytes())
            .then(|| process::safe_output(message)),
        different_parent: parents.as_slice() != [attempt.old_head.as_bytes()],
        ..Effects::default()
    })
}

pub fn run_helper() {
    if process::helper().is_err() {
        std::process::exit(1);
    }
}

fn recover_orphaned_stage(report: &Path, request: &process::Request) -> Result<(), Fault> {
    let record = report.with_extension("").with_extension("json");
    let attempt: Attempt = serde_json::from_reader(transaction::regular(&record)?.take(MAX_OUTPUT))
        .map_err(|_| Code::CommitUnknown)?;
    if attempt.id != request.id || !attempt.stage.pending() {
        return Ok(());
    }
    let data = record
        .parent()
        .and_then(Path::parent)
        .ok_or(Code::CommitUnknown)?;
    let tree =
        Workspace::new(data.to_path_buf(), Known::default()).resolve(&request.worktree_id)?;
    if tree.path != request.cwd
        || record.file_name() != Some(std::ffi::OsStr::new(&format!("{}.json", tree.checkout()?)))
    {
        return Err(Code::WorktreeChanged.into());
    }
    recover(&tree, &record, attempt).map(|_| ())
}
