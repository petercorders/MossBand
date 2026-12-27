//! Git owns the partial index and its locks. The attempt is stored before Git starts;
//! its branch and worktree reflogs identify the result even if the app loses the reply.

use super::*;
use std::{
    os::fd::RawFd,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};

mod process;
mod signer;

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
}

#[derive(Deserialize, Serialize)]
struct ResultRecord {
    published: Option<String>,
    index_warning: bool,
    effects: Effects,
}

#[derive(Default)]
struct Activity {
    running: Option<(String, Arc<AtomicBool>)>,
    early_cancel: Option<String>,
}

type Running = HashMap<PathBuf, Activity>;
static RUNNING: OnceLock<Mutex<Running>> = OnceLock::new();

fn running() -> &'static Mutex<Running> {
    RUNNING.get_or_init(Mutex::default)
}

pub(super) fn cancel(folder: &Path, key: &str, id: &str) {
    if let Ok(mut running) = running().lock() {
        let state = running
            .entry(folder.join(format!("{key}.json")))
            .or_default();
        if let Some((active, stop)) = &state.running {
            if active == id {
                stop.store(true, Ordering::Relaxed);
            }
        } else {
            state.early_cancel = Some(id.into());
        }
    }
}

pub(super) fn perform(
    tree: &Worktree,
    record: &Path,
    lock: RawFd,
    review: &Review,
    message: &str,
    id: String,
) -> Result<Answer, Fault> {
    let stop = {
        let mut running = running().lock().map_err(|_| Code::System)?;
        let state = running.entry(record.to_owned()).or_default();
        let stop = Arc::new(AtomicBool::new(
            state.early_cancel.take().as_deref() == Some(id.as_str()),
        ));
        state.running = Some((id.clone(), stop.clone()));
        stop
    };
    let result = perform_once(tree, record, lock, review, message, id, stop);
    if let Ok(mut running) = running().lock() {
        running.remove(record);
    }
    result
}

fn perform_once(
    tree: &Worktree,
    record: &Path,
    lock: RawFd,
    review: &Review,
    message: &str,
    id: String,
    stop: Arc<AtomicBool>,
) -> Result<Answer, Fault> {
    let git = ReadGit::open(tree)?;
    let sign = signer::configured(&git, review.execution.signing.as_deref())?;
    let candidates = recheck(&git, review, false)?;
    let mut selected = BTreeMap::new();
    let mut working_before = BTreeMap::new();
    for candidate in candidates {
        if candidate.untracked {
            return Err(Fault::with(Code::CommitStageNew, &candidate.selection.path));
        }
        if let Some(old) = candidate.selection.previous {
            working_before.insert(old.clone(), None);
            selected.insert(old, None);
        }
        working_before.insert(
            candidate.selection.path.clone(),
            candidate
                .new
                .as_ref()
                .map(|_| transaction::index_version(candidate.text.as_bytes())),
        );
        selected.insert(candidate.selection.path, candidate.new);
    }
    let request = process::Request {
        cwd: tree.path.clone(),
        id: id.clone(),
        reference: review.branch.clone(),
        head: review.head.clone(),
        message: message.to_owned(),
        paths: selected.keys().cloned().collect(),
        sign,
    };
    let attempt = Attempt {
        native: true,
        id,
        old_head: review.head.clone(),
        reference: review.branch.clone(),
        selected,
        working_before,
        message: message.to_owned(),
        result: None,
    };
    tree.verify()?;
    transaction::store(record, &attempt)?;
    let report_path = record.with_extension("report.json");
    let launch = process::launch(lock, &report_path, &request, stop);
    let answer = recover(tree, record, attempt).map_err(transaction::uncertain)?;
    if matches!(answer, Answer::Committed { .. }) {
        return Ok(answer);
    }
    let report = launch?;
    Err(report.fault())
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
        if report.as_ref().is_some_and(process::Report::never_started) {
            attempt.result = Some(ResultRecord {
                published: None,
                index_warning: false,
                effects: Effects::default(),
            });
            transaction::store(path, &attempt)?;
            return Ok(Answer::NotCommitted {
                problem: report.map(process::Report::fault),
                attempt: attempt.id,
            });
        }
        let git = ReadGit::open(tree)?;
        let branch = marker(&git, &attempt.reference, &attempt.id);
        let (published, branch_unverified) = match branch {
            Ok(Some(commit)) => (Some(commit), false),
            candidate => match marker(&git, "HEAD", &attempt.id)? {
                Some(commit) => (Some(commit), true),
                None => (candidate?, false),
            },
        };
        let index_warning = published.is_some()
            && (report.as_ref().is_none_or(|report| !report.successful())
                || present(&tree.admin.join("index.lock"))?);
        let effects = if let Some(commit) = &published {
            let mut effects = comparison(&git, commit, &attempt).unwrap_or(Effects {
                comparison_unavailable: true,
                ..Effects::default()
            });
            effects.post_commit_problem = report.as_ref().is_none_or(process::Report::warning);
            effects.output = report.map_or_else(String::new, |report| report.output);
            effects.branch_unverified = branch_unverified;
            effects
        } else {
            if report.as_ref().is_some_and(process::Report::successful)
                || git.head()?.as_deref() != Some(&attempt.old_head)
                || checked_ref(&git)? != attempt.reference
            {
                return Err(Code::CommitUnknown.into());
            }
            Effects::default()
        };
        attempt.result = Some(ResultRecord {
            index_warning,
            published,
            effects,
        });
        transaction::store(path, &attempt)?;
    }
    let result = attempt.result.ok_or(Code::CommitUnknown)?;
    Ok(match result.published {
        Some(commit) => Answer::Committed {
            commit,
            attempt: attempt.id,
            index_warning: result.index_warning,
            effects: Some(result.effects),
        },
        None => Answer::NotCommitted {
            problem: process::report(&report_path, &attempt.id)?.map(process::Report::fault),
            attempt: attempt.id,
        },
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
