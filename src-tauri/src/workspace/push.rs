//! Remote reads happen after a click. The reviewed object ID and destination stay in Rust;
//! the webview can only spend the confirmation it was shown, once.
mod process;
pub mod pull;
pub(super) mod remote;
#[cfg(test)]
mod tests;

use self::{
    process::{Job, Output},
    remote::{compare, printable, Config, Destination, Target},
};
use super::{Workspace, Worktree};
use crate::{
    fault::{Code, Fault},
    record_file,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Url;

const LOCAL: Duration = Duration::from_secs(5);
const NETWORK: Duration = Duration::from_secs(35);
const PUSH: Duration = Duration::from_secs(15 * 60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Action {
    Check { pending: Option<Pending> },
    Push { review: u32 },
    Pull { review: u32 },
    AcknowledgePull { attempt: String },
    Compare,
    Cancel,
}

#[derive(Deserialize, Serialize)]
pub struct Pending {
    target: String,
    head: String,
}

#[derive(Serialize)]
#[serde(
    rename_all = "camelCase",
    tag = "kind",
    rename_all_fields = "camelCase"
)]
pub enum Answer {
    Checked { view: View },
    Pushed { view: View, tracking_warning: bool },
    Pulled { view: View },
    Done,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum State {
    NoRemote,
    ChooseRemote,
    NoBranch,
    NoCommit,
    Addresses,
    Unsupported,
    Tracking,
    Signing,
    Recursive,
    Upstream,
    Current,
    NewBranch,
    Ahead,
    Behind,
    Diverged,
    PullRecovery,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    state: State,
    checked_at: u64,
    local_branch: Option<String>,
    head: Option<String>,
    remote: Option<ShownTarget>,
    commits: Vec<Commit>,
    behind: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    incoming: Option<pull::Preview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recovery: Option<pull::Recovery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    check_problem: Option<Fault>,
    review: Option<u32>,
    observed: Option<bool>,
    unresolved: bool,
    compare: bool,
}

#[derive(Serialize)]
struct ShownTarget {
    name: String,
    address: String,
    branch: String,
    key: String,
}

#[derive(Serialize)]
struct Commit {
    oid: String,
    title: String,
}

struct Snapshot {
    local_branch: String,
    head: String,
    target: Box<Target>,
    config: String,
    tips: Tips,
}

#[derive(Default, Deserialize, Serialize)]
struct Attempt {
    pending: Vec<Pending>,
}

struct Journal(PathBuf);

impl Journal {
    fn new(workspace: &Workspace, tree: &Worktree) -> Result<Self, Fault> {
        let key = tree.checkout()?;
        Ok(Self(
            workspace
                .data()
                .join("push-attempts")
                .join(format!("{key}.json")),
        ))
    }

    fn pending(&self) -> Result<Vec<Pending>, Fault> {
        record_file::read::<Attempt>(&self.0)
            .ok()
            .filter(|record| !record.newer())
            .map(|record| record.content.pending)
            .ok_or_else(|| Code::PushStorage.into())
    }

    fn store(&self, target: &str, head: Option<&str>) -> Result<(), Fault> {
        let mut pending = self.pending()?;
        pending.retain(|entry| entry.target != target);
        if let Some(head) = head {
            pending.push(Pending {
                target: target.to_owned(),
                head: head.to_owned(),
            });
        }
        let folder = self.0.parent().ok_or(Code::PushStorage)?;
        std::fs::create_dir_all(folder).map_err(|_| Code::PushStorage)?;
        record_file::store(&self.0, &Attempt { pending }).map_err(|_| Code::PushStorage.into())
    }
}

#[derive(PartialEq, Eq)]
enum Tips {
    Branch(String),
    New(BTreeMap<String, String>),
}

#[derive(Default)]
pub struct Pushes {
    state: Mutex<Operations>,
}

#[derive(Default)]
struct Operations {
    active: HashMap<String, Arc<Job>>,
    reviews: HashMap<String, (u32, Snapshot)>,
    pulls: HashMap<String, (u32, Snapshot, pull::Plan)>,
    compare: HashMap<String, (String, Url)>,
    sequence: u32,
}

impl Pushes {
    #[cfg(test)]
    pub fn dispatch(
        &self,
        workspace: &Workspace,
        id: &str,
        action: Action,
    ) -> Result<Answer, Fault> {
        self.dispatch_with(workspace, id, action, |_, _| {
            Ok((pull::Local::default(), ()))
        })
    }

    pub fn dispatch_with<G>(
        &self,
        workspace: &Workspace,
        id: &str,
        action: Action,
        protect: impl Fn(&Worktree, bool) -> Result<(pull::Local, G), Fault>,
    ) -> Result<Answer, Fault> {
        // A second click gets no second operation, including checks and browser launches.
        let (job, review, pull_review) = {
            let mut state = self.state.lock().map_err(|_| Code::System)?;
            if state.active.contains_key(id) {
                return Err(Code::PushBusy.into());
            }
            let review = match action {
                Action::Check { .. } | Action::AcknowledgePull { .. } => {
                    state.reviews.remove(id);
                    state.pulls.remove(id);
                    None
                }
                Action::Push { review } => {
                    let (found, snapshot) = state.reviews.remove(id).ok_or(Code::PushChanged)?;
                    if found != review {
                        return Err(Code::PushChanged.into());
                    }
                    Some(snapshot)
                }
                _ => None,
            };
            let pull_review = if let Action::Pull { review } = action {
                let (found, snapshot, plan) = state.pulls.remove(id).ok_or(Code::PullChanged)?;
                if found != review {
                    return Err(Code::PullChanged.into());
                }
                Some((snapshot, plan))
            } else {
                None
            };
            let job = Arc::new(Job::default());
            state.active.insert(id.to_owned(), job.clone());
            (job, review, pull_review)
        };
        let lease = Operation { pushes: self, id };
        let tree = workspace.resolve(id).map_err(|_| Code::WorktreeChanged)?;
        let journal = Journal::new(workspace, &tree)?;
        let answer = match action {
            Action::Check { pending } => {
                let recovery =
                    pull::previous(&tree, workspace.data(), &job, || protect(&tree, true))?;
                if recovery.manual.is_some() {
                    let mut view = View::new(
                        State::PullRecovery,
                        None,
                        head(&job, &tree.path).ok().flatten(),
                    );
                    view.recovery = Some(recovery);
                    return Ok(Answer::Checked { view });
                }
                let mut stored = journal.pending()?;
                if let Some(pending) =
                    pending.filter(|entry| !stored.iter().any(|old| old.target == entry.target))
                {
                    stored.push(pending);
                }
                let (mut view, snapshot) = match inspect(&tree, &job, &stored) {
                    Ok(result) => result,
                    Err(error) if recovery.visible() && !job.canceled() => {
                        let mut view = View::new(
                            State::PullRecovery,
                            None,
                            head(&job, &tree.path).ok().flatten(),
                        );
                        view.recovery = Some(recovery);
                        view.check_problem = Some(error);
                        return Ok(Answer::Checked { view });
                    }
                    Err(error) => return Err(error),
                };
                if recovery.visible() {
                    view.recovery = Some(recovery);
                }
                let incoming = pull::inspect(&tree, &job, snapshot.as_ref(), &view, || {
                    protect(&tree, false).map(|(local, _)| local)
                })?;
                if view.observed.is_some() {
                    if let Some(target) = &view.remote {
                        journal.store(&target.key, None)?;
                    }
                }
                let mut state = self.state.lock().map_err(|_| Code::System)?;
                if view.observed == Some(true) {
                    if let Some(snapshot) = &snapshot {
                        if let Some(url) = compare(&snapshot.target.url, &snapshot.target.branch) {
                            state
                                .compare
                                .insert(id.to_owned(), (snapshot.target.key.clone(), url));
                        }
                    }
                }
                view.compare = state.compare.get(id).is_some_and(|(key, _)| {
                    view.remote
                        .as_ref()
                        .is_some_and(|remote| &remote.key == key)
                });
                if job.canceled() {
                    return Err(Code::PushCanceled.into());
                }
                if let Some(snapshot) = snapshot {
                    if matches!(view.state, State::Ahead | State::NewBranch) {
                        state.sequence = state.sequence.wrapping_add(1);
                        let key = state.sequence;
                        view.review = Some(key);
                        state.reviews.insert(id.to_owned(), (key, snapshot));
                    } else if let Some((mut preview, plan)) = incoming {
                        if let Some(plan) = plan {
                            state.sequence = state.sequence.wrapping_add(1);
                            let key = state.sequence;
                            preview.review = Some(key);
                            state.pulls.insert(id.to_owned(), (key, snapshot, plan));
                        }
                        view.incoming = Some(preview);
                    }
                }
                Answer::Checked { view }
            }
            Action::Push { .. } => {
                let snapshot = review.ok_or(Code::PushChanged)?;
                let pending = journal.pending()?;
                if pending
                    .iter()
                    .any(|entry| entry.target == snapshot.target.key)
                {
                    return Err(Code::PushUnknown.into());
                }
                let (mut view, tracking_warning) = send(&tree, &job, &snapshot, &journal)?;
                view.unresolved = !pending.is_empty();
                let mut state = self.state.lock().map_err(|_| Code::System)?;
                if let Some(url) = compare(&snapshot.target.url, &snapshot.target.branch) {
                    state
                        .compare
                        .insert(id.to_owned(), (snapshot.target.key.clone(), url));
                } else {
                    state.compare.remove(id);
                }
                view.compare = state.compare.contains_key(id);
                Answer::Pushed {
                    view,
                    tracking_warning,
                }
            }
            Action::Pull { .. } => {
                let (snapshot, plan) = pull_review.ok_or(Code::PullChanged)?;
                let unresolved = !journal.pending()?.is_empty();
                let mut view =
                    pull::apply(&tree, workspace.data(), &job, &snapshot, &plan, || {
                        protect(&tree, true)
                    })?;
                view.unresolved = unresolved;
                Answer::Pulled { view }
            }
            Action::AcknowledgePull { attempt } => {
                pull::acknowledge(&tree, workspace.data(), &job, &attempt)?;
                Answer::Done
            }
            Action::Compare => {
                let (_, url) = self
                    .state
                    .lock()
                    .map_err(|_| Code::System)?
                    .compare
                    .get(id)
                    .cloned()
                    .ok_or(Code::PushUnavailable)?;
                std::process::Command::new("/usr/bin/open")
                    .arg(url.as_str())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .ok()
                    .filter(|status| status.success())
                    .ok_or(Code::PushUnavailable)?;
                Answer::Done
            }
            Action::Cancel => Answer::Done,
        };
        drop(lease);
        Ok(answer)
    }

    pub fn cancel(&self, id: &str) {
        if let Ok(mut state) = self.state.lock() {
            if let Some(job) = state.active.get(id) {
                job.cancel();
            }
            // Invalidate even if the check has just returned. Never spend a dismissed review.
            state.reviews.remove(id);
            state.pulls.remove(id);
        }
    }

    pub fn stop(&self) {
        if let Ok(mut state) = self.state.lock() {
            for job in state.active.values() {
                job.cancel();
            }
            state.reviews.clear();
            state.pulls.clear();
        }
    }
}

struct Operation<'a> {
    pushes: &'a Pushes,
    id: &'a str,
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.pushes.state.lock() {
            state.active.remove(self.id);
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl View {
    fn new(state: State, branch: Option<String>, head: Option<String>) -> Self {
        Self {
            state,
            checked_at: now(),
            local_branch: branch,
            head,
            remote: None,
            commits: Vec::new(),
            behind: 0,
            incoming: None,
            recovery: None,
            check_problem: None,
            review: None,
            observed: None,
            unresolved: false,
            compare: false,
        }
    }

    fn destination(mut self, target: &Target) -> Self {
        self.remote = Some(ShownTarget {
            name: target.redact.label(&target.name),
            address: target.display.clone(),
            branch: target.redact.label(&target.branch),
            key: target.key.clone(),
        });
        self
    }
}

fn oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn local(job: &Job, cwd: &Path, args: &[&str]) -> Result<Vec<u8>, Fault> {
    let output = job.run(cwd, args, LOCAL, None, false)?;
    if !output.status.success() {
        return Err(Code::PushUnavailable.into());
    }
    Ok(output.readable()?)
}

fn local_optional(job: &Job, cwd: &Path, args: &[&str]) -> Result<Option<String>, Fault> {
    let output = job.run(cwd, args, LOCAL, None, false)?;
    if !output.status.success() {
        return Ok(None);
    }
    Ok(Some(
        string(output.readable()?)?
            .trim_end_matches('\n')
            .to_owned(),
    ))
}

fn string(bytes: Vec<u8>) -> Result<String, Fault> {
    String::from_utf8(bytes).map_err(|_| Code::PushUnavailable.into())
}

fn branch(job: &Job, cwd: &Path) -> Result<Option<String>, Fault> {
    Ok(
        local_optional(job, cwd, &["symbolic-ref", "--quiet", "HEAD"])?
            .and_then(|reference| reference.strip_prefix("refs/heads/").map(str::to_owned)),
    )
}

fn head(job: &Job, cwd: &Path) -> Result<Option<String>, Fault> {
    Ok(
        local_optional(job, cwd, &["rev-parse", "--verify", "HEAD^{commit}"])?
            .filter(|value| oid(value)),
    )
}

fn network_fault(output: Output, target: &Target, checking: bool) -> Fault {
    let mut message = super::hook_output::strip(&output.stderr);
    let lower = message.to_ascii_lowercase();
    let auth = [
        "authentication failed",
        "could not read username",
        "could not read password",
        "terminal prompts disabled",
        "credential prompting has been disabled",
        "permission denied (",
        "host key verification failed",
        "remote host identification has changed",
        "returned error: 401",
        "returned error: 403",
    ]
    .iter()
    .any(|needle| lower.contains(needle));
    let stdout = String::from_utf8_lossy(&output.stdout);
    let rejected = stdout.lines().any(|line| {
        line.strip_prefix("!\t")
            .and_then(|fields| fields.split_once('\t'))
            .is_some_and(|(_, detail)| {
                detail.starts_with("[rejected]") || detail.starts_with("[remote rejected]")
            })
    });
    let code = if checking {
        if auth {
            Code::PushAuthentication
        } else {
            Code::PushCheckFailed
        }
    } else if output.hook_failed || rejected {
        Code::PushRejected
    } else {
        Code::PushUnknown
    };
    if !checking {
        if !message.ends_with('\n') && !message.is_empty() && !stdout.is_empty() {
            message.push('\n');
        }
        message.push_str(&super::hook_output::strip(&output.stdout));
    }
    let details = target
        .redact
        .text(&message)
        .chars()
        .take(12_000)
        .collect::<String>();
    if !checking && auth && code == Code::PushUnknown {
        Fault::because(code, Fault::said(Code::PushAuthentication, details.trim()))
    } else if details.trim().is_empty() {
        code.into()
    } else {
        Fault::said(code, details.trim())
    }
}

fn tips(job: &Job, cwd: &Path, target: &Target) -> Result<Tips, Fault> {
    let output = target.run(
        job,
        cwd,
        &["ls-remote", "--refs", "--heads", "--", &target.name],
        NETWORK,
        None,
        false,
    )?;
    if !output.status.success() {
        return Err(network_fault(output, target, true));
    }
    let mut branches = BTreeMap::new();
    for line in string(output.readable()?)?.lines() {
        let (commit, reference) = line.split_once('\t').ok_or(Code::PushCheckFailed)?;
        if !oid(commit) || !reference.starts_with("refs/heads/") {
            return Err(Code::PushCheckFailed.into());
        }
        branches.insert(reference.to_owned(), commit.to_owned());
    }
    Ok(match branches.remove(&target.reference) {
        Some(commit) => Tips::Branch(commit),
        None => Tips::New(branches),
    })
}

fn hydrate(job: &Job, cwd: &Path, target: &Target, tips: &Tips) -> Result<Vec<String>, Fault> {
    let expected = match tips {
        Tips::Branch(oid) => BTreeSet::from([oid.as_str()]),
        Tips::New(branches) => branches.values().map(String::as_str).collect(),
    };
    if expected.is_empty() {
        return Ok(Vec::new());
    }
    let input = expected
        .iter()
        .map(|oid| format!("{oid}\n"))
        .collect::<String>()
        .into_bytes();
    let objects = job.run(
        cwd,
        &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        LOCAL,
        Some(input),
        false,
    )?;
    if !objects.status.success() {
        return Err(Code::PushCheckFailed.into());
    }
    let missing = string(objects.readable()?)?
        .lines()
        .filter_map(|line| line.strip_suffix(" missing"))
        .filter(|oid| expected.contains(oid))
        .map(|oid| format!("{oid}\n"))
        .collect::<String>();
    if !missing.is_empty() {
        let fetched = target.run(
            job,
            cwd,
            &[
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--no-auto-maintenance",
                "--no-recurse-submodules",
                "--refmap=",
                "--stdin",
                "--",
                &target.name,
            ],
            NETWORK,
            Some(missing.into_bytes()),
            false,
        )?;
        if !fetched.status.success() {
            return Err(network_fault(fetched, target, true));
        }
    }
    Ok(expected.into_iter().map(str::to_owned).collect())
}

fn commits(
    job: &Job,
    cwd: &Path,
    head: &str,
    excludes: &[String],
    target: &Target,
) -> Result<Vec<Commit>, Fault> {
    let mut args = vec![
        "log",
        "--no-color",
        "--no-show-signature",
        "-z",
        "--format=%H%x00%s",
        head,
    ];
    if !excludes.is_empty() {
        args.push("--not");
        args.extend(excludes.iter().map(String::as_str));
    }
    args.push("--");
    let output = local(job, cwd, &args)?;
    let output = output.strip_suffix(&[0]).unwrap_or(&output);
    if output.is_empty() {
        return Ok(Vec::new());
    }
    let mut values = output.split(|byte| *byte == 0);
    let mut found = Vec::new();
    while let Some(hash) = values.next() {
        let hash = std::str::from_utf8(hash).map_err(|_| Code::PushCheckFailed)?;
        if !oid(hash) {
            return Err(Code::PushCheckFailed.into());
        }
        let title = values.next().ok_or(Code::PushCheckFailed)?;
        found.push(Commit {
            oid: hash.to_owned(),
            title: target.redact.label(&String::from_utf8_lossy(title)),
        });
    }
    Ok(found)
}

fn is_ancestor(job: &Job, cwd: &Path, earlier: &str, later: &str) -> Result<bool, Fault> {
    let output = job.run(
        cwd,
        &["merge-base", "--is-ancestor", earlier, later],
        LOCAL,
        None,
        false,
    )?;
    match output.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(Code::PushCheckFailed.into()),
    }
}

fn left_right(job: &Job, cwd: &Path, head: &str, tip: &str) -> Result<(u64, u64), Fault> {
    let range = format!("{head}...{tip}");
    let count = string(local(
        job,
        cwd,
        &["rev-list", "--left-right", "--count", &range, "--"],
    )?)?;
    let (ahead, behind) = count.trim().split_once('\t').ok_or(Code::PushCheckFailed)?;
    Ok((
        ahead.parse().map_err(|_| Code::PushCheckFailed)?,
        behind.parse().map_err(|_| Code::PushCheckFailed)?,
    ))
}

fn inspect(
    tree: &Worktree,
    job: &Job,
    pending: &[Pending],
) -> Result<(View, Option<Snapshot>), Fault> {
    tree.verify()?;
    let cwd = &tree.path;
    let Some(local_branch) = branch(job, cwd)? else {
        let mut view = View::new(State::NoBranch, None, None);
        view.unresolved = !pending.is_empty();
        return Ok((view, None));
    };
    let Some(head) = head(job, cwd)? else {
        let mut view = View::new(State::NoCommit, Some(printable(&local_branch)), None);
        view.unresolved = !pending.is_empty();
        return Ok((view, None));
    };
    let config = Config::read(job, cwd)?;
    let target = match config.destination(job, cwd, &local_branch)? {
        Destination::Ready(target) => target,
        Destination::Unavailable(state) => {
            let mut view = View::new(state, Some(printable(&local_branch)), Some(head));
            view.unresolved = !pending.is_empty();
            return Ok((view, None));
        }
    };
    if local(job, cwd, &["rev-parse", "--is-shallow-repository"])? == b"true\n" {
        let mut view = View::new(
            State::Unsupported,
            Some(target.redact.label(&local_branch)),
            Some(head),
        )
        .destination(&target);
        view.unresolved = !pending.is_empty();
        return Ok((view, None));
    }
    let tips = tips(job, cwd, &target)?;
    let checked_at = now();
    let exclude = hydrate(job, cwd, &target, &tips)?;
    let (state, behind) = match &tips {
        Tips::Branch(tip) => {
            let (ahead, behind) = left_right(job, cwd, &head, tip)?;
            (
                match (ahead, behind) {
                    (0, 0) => State::Current,
                    (_, 0) => State::Ahead,
                    (0, _) => State::Behind,
                    _ => State::Diverged,
                },
                behind,
            )
        }
        Tips::New(_) => (State::NewBranch, 0),
    };
    let commits = if matches!(state, State::NewBranch | State::Ahead | State::Diverged) {
        commits(job, cwd, &head, &exclude, &target)?
    } else {
        Vec::new()
    };
    let mut view = View::new(
        state,
        Some(target.redact.label(&local_branch)),
        Some(head.clone()),
    )
    .destination(&target);
    view.checked_at = checked_at;
    view.commits = commits;
    view.behind = behind;
    let snapshot = Snapshot {
        local_branch,
        head,
        target,
        config: config.stamp(),
        tips,
    };
    unchanged(tree, job, &snapshot)?;
    view.unresolved = pending
        .iter()
        .any(|entry| entry.target != snapshot.target.key);
    if let Some(pending) = pending
        .iter()
        .find(|pending| pending.target == snapshot.target.key && oid(&pending.head))
    {
        view.observed = Some(match &snapshot.tips {
            Tips::Branch(tip) => {
                let seen = local_optional(
                    job,
                    cwd,
                    &[
                        "rev-parse",
                        "--verify",
                        &format!("{}^{{commit}}", pending.head),
                    ],
                )?
                .is_some()
                    && is_ancestor(job, cwd, &pending.head, tip)?;
                if seen {
                    let _ = record_tip(job, cwd, &snapshot.target, tip);
                }
                seen
            }
            Tips::New(_) => false,
        });
    }
    Ok((view, Some(snapshot)))
}

fn unchanged(tree: &Worktree, job: &Job, snapshot: &Snapshot) -> Result<(), Fault> {
    tree.verify()?;
    let cwd = &tree.path;
    if branch(job, cwd)?.as_deref() != Some(snapshot.local_branch.as_str())
        || head(job, cwd)?.as_deref() != Some(snapshot.head.as_str())
        || Config::read(job, cwd)?.stamp() != snapshot.config
        || !snapshot.target.local_is_current()
    {
        return Err(Code::PushChanged.into());
    }
    Ok(())
}

fn record_tip(job: &Job, cwd: &Path, target: &Target, commit: &str) -> Result<(), Fault> {
    // Push normally updates this ref itself. For a remote without a fetch mapping, or a
    // push whose success Git never received, record the observed tip without replacing a
    // concurrently refreshed or newer tracking ref.
    let old = local_optional(job, cwd, &["show-ref", "--verify", "--hash", &target.track])?;
    if old.as_deref() == Some(commit) {
        return Ok(());
    }
    if let Some(value) = &old {
        if !is_ancestor(job, cwd, value, commit)? {
            return if is_ancestor(job, cwd, commit, value)? {
                Ok(())
            } else {
                Err(Code::PushRemoteChanged.into())
            };
        }
    }
    let absent = "0".repeat(commit.len());
    local(
        job,
        cwd,
        &[
            "update-ref",
            "--no-deref",
            &target.track,
            commit,
            old.as_deref().unwrap_or(&absent),
        ],
    )?;
    Ok(())
}

fn send(
    tree: &Worktree,
    job: &Job,
    snapshot: &Snapshot,
    journal: &Journal,
) -> Result<(View, bool), Fault> {
    unchanged(tree, job, snapshot)?;
    let cwd = &tree.path;
    let target = &snapshot.target;
    // Recheck the advertised branch. Between advertisement and receive, Git's normal
    // non-forced protocol also protects the server's ref against a concurrent update.
    let current_tips = tips(job, cwd, target)?;
    if current_tips != snapshot.tips {
        return Err(
            if matches!((&snapshot.tips, current_tips), (Tips::New(_), Tips::New(_))) {
                Code::PushNewBranchListChanged
            } else {
                Code::PushRemoteChanged
            }
            .into(),
        );
    }
    unchanged(tree, job, snapshot)?;
    if let Tips::Branch(tip) = &snapshot.tips {
        if !is_ancestor(job, cwd, tip, &snapshot.head)? {
            return Err(Code::PushRemoteChanged.into());
        }
    }
    let refspec = format!("{}:{}", snapshot.head, target.reference);
    let mirror = format!("remote.{}.mirror=false", target.name);
    journal.store(&target.key, Some(&snapshot.head))?;
    let result = target.run(
        job,
        cwd,
        &[
            "-c",
            &mirror,
            "-c",
            "push.pushOption=",
            "push",
            "--porcelain",
            "--verify",
            "--no-signed",
            "--no-follow-tags",
            "--recurse-submodules=no",
            "--",
            &target.name,
            &refspec,
        ],
        PUSH,
        None,
        true,
    );
    match result {
        Ok(output) if output.status.success() => {}
        Ok(output) => {
            let fault = network_fault(output, target, false);
            if fault.code != Code::PushUnknown {
                journal.store(&target.key, None)?;
            }
            return Err(fault);
        }
        Err(Code::GitNotRun) => {
            journal.store(&target.key, None)?;
            return Err(Code::GitNotRun.into());
        }
        Err(Code::GitTimeout) => {
            return Err(Fault::because(Code::PushUnknown, Code::GitTimeout.into()))
        }
        Err(_) => return Err(Code::PushUnknown.into()),
    };
    let tracking_warning = record_tip(job, cwd, target, &snapshot.head).is_err()
        && (!job.canceled()
            || local_optional(
                &Job::default(),
                cwd,
                &["show-ref", "--verify", "--hash", &target.track],
            )
            .ok()
            .flatten()
            .as_deref()
                != Some(snapshot.head.as_str()));
    // Git acknowledged the update. If the filesystem cannot clear the marker, a future
    // check will verify that same commit instead of resending anything.
    let _ = journal.store(&target.key, None);
    Ok((
        View::new(
            State::Current,
            Some(target.redact.label(&snapshot.local_branch)),
            Some(snapshot.head.clone()),
        )
        .destination(target),
        tracking_warning,
    ))
}
