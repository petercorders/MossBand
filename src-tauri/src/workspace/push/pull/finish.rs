use super::*;
use super::{
    install::Install,
    recover::{self, Journal},
};
use crate::record_file;
use std::os::{
    fd::{AsRawFd, FromRawFd},
    unix::process::CommandExt,
};
use std::{
    fs::OpenOptions,
    io::{BufRead, BufReader, Write},
    os::unix::fs::OpenOptionsExt,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

pub const HELPER_FLAG: &str = "--mossband-pull-helper";
const LOG: &str = "pull --ff-only: Fast-forward";

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Outcome {
    #[default]
    Unknown,
    Applied,
    Stopped,
    Handled,
}

#[derive(Default, Serialize, Deserialize)]
struct Receipt {
    old: String,
    tip: String,
    attempt: String,
    branch: String,
    #[serde(default)]
    track: String,
    #[serde(default)]
    previous_orig: Option<String>,
    outcome: Outcome,
}

#[derive(Serialize)]
struct Request<'a> {
    cwd: &'a Path,
    admin: &'a Path,
    branch: &'a str,
    checkout: &'a str,
    old: &'a str,
    tip: &'a str,
    track: &'a str,
    config: &'a str,
    plan: &'a Plan,
}

#[derive(Deserialize)]
struct OwnedRequest {
    cwd: PathBuf,
    admin: PathBuf,
    branch: String,
    checkout: String,
    old: String,
    tip: String,
    track: String,
    config: String,
    plan: Plan,
}

impl OwnedRequest {
    fn borrow(&self) -> Request<'_> {
        Request {
            cwd: &self.cwd,
            admin: &self.admin,
            branch: &self.branch,
            checkout: &self.checkout,
            old: &self.old,
            tip: &self.tip,
            track: &self.track,
            config: &self.config,
            plan: &self.plan,
        }
    }
}

struct Files {
    lock: PathBuf,
    receipt: PathBuf,
}

impl Files {
    fn new(tree: &Worktree, data: &Path) -> Result<Self, Fault> {
        let folder = data.join("pull-attempts");
        let key = tree.place_checkout()?;
        Ok(Self {
            lock: folder.join(format!("{key}.lock")),
            receipt: folder.join(format!("{key}.json")),
        })
    }

    fn acquire(&self, exclusive: bool) -> Result<File, Fault> {
        fs::create_dir_all(self.lock.parent().ok_or(Code::PullUnknown)?)?;
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .mode(0o600)
            .open(&self.lock)?;
        if !file.metadata()?.is_file() {
            return Err(Code::PullUnknown.into());
        }
        let operation = if exclusive {
            rustix::fs::FlockOperation::NonBlockingLockExclusive
        } else {
            rustix::fs::FlockOperation::NonBlockingLockShared
        };
        rustix::fs::flock(&file, operation).map_err(|_| Code::PushBusy)?;
        Ok(file)
    }
}

// Checks and acknowledgements never hand their lease to a helper. Explicit
// unlock makes the boundary independent of a concurrent fork closing its FDs.
struct CheckLease(File);

impl CheckLease {
    fn exclusive(&self) -> Result<(), Fault> {
        rustix::fs::flock(
            &self.0,
            rustix::fs::FlockOperation::NonBlockingLockExclusive,
        )
        .map_err(|_| Code::PushBusy.into())
    }
}

impl Drop for CheckLease {
    fn drop(&mut self) {
        let _ = rustix::fs::flock(&self.0, rustix::fs::FlockOperation::Unlock);
    }
}

pub(super) fn share(tree: &Worktree, data: &Path) -> Result<File, Fault> {
    Files::new(tree, data)?.acquire(false)
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Recovery {
    pub previous: Option<Outcome>,
    pub refreshed: bool,
    pub manual: Option<recover::Manual>,
    pub retained: Vec<recover::Manual>,
}

impl Recovery {
    pub(in crate::workspace::push) fn visible(&self) -> bool {
        self.previous.is_some() || self.manual.is_some() || !self.retained.is_empty()
    }
}

pub(in crate::workspace::push) fn previous<G>(
    tree: &Worktree,
    data: &Path,
    job: &Job,
    protect: impl FnOnce() -> Result<(Local, G), Fault>,
) -> Result<Recovery, Fault> {
    tree.verify_git()?;
    let files = Files::new(tree, data)?;
    let lease = CheckLease(files.acquire(false)?);
    let read = || {
        let record = record_file::read::<Receipt>(&files.receipt).map_err(|_| Code::PullUnknown)?;
        if record.newer() {
            return Err(Code::PullUnknown);
        }
        Ok(record)
    };
    let mut record = read()?;
    if !record.missing && record.content.outcome == Outcome::Unknown {
        lease.exclusive()?;
        record = read()?;
    }
    let mut view = Recovery::default();
    let common = tree.recovery_admin_path();
    if !tree.matches_recovery_admin(&fs::symlink_metadata(common)?) {
        return Err(Code::PullUnknown.into());
    }
    if !record.missing {
        let receipt = &mut record.content;
        if receipt.outcome == Outcome::Unknown {
            let stage = recover::folder(common, &receipt.attempt);
            let result = stage
                .as_deref()
                .ok_or(Code::PullUnknown.into())
                .and_then(|stage| reconcile(stage, tree, job, receipt, &files.receipt, protect));
            match result {
                Ok(()) => view.refreshed = true,
                Err(problem) => {
                    view.manual = Some(recover::Manual::new(
                        &receipt.attempt,
                        stage.as_deref(),
                        (problem.code != Code::PullUnknown).then_some(problem),
                    ));
                }
            }
        }
        view.previous = match receipt.outcome {
            Outcome::Applied | Outcome::Stopped => Some(receipt.outcome),
            _ => None,
        };
    }
    let active = view
        .manual
        .as_ref()
        .map_or("", |_| record.content.attempt.as_str());
    drop(lease);
    view.retained = recover::prune(common, data, active);
    Ok(view)
}

fn reconcile<G>(
    stage: &Path,
    tree: &Worktree,
    job: &Job,
    receipt: &mut Receipt,
    file: &Path,
    protect: impl FnOnce() -> Result<(Local, G), Fault>,
) -> Result<(), Fault> {
    let mut journal = Journal::load(stage)?;
    if !journal.owned(file.parent().ok_or(Code::PullUnknown)?, &receipt.attempt)
        || !journal.belongs(tree)?
        || !super::super::oid(&receipt.old)
        || !super::super::oid(&receipt.tip)
        || !receipt.track.starts_with("refs/remotes/")
    {
        return Err(Code::PullUnknown.into());
    }
    let Some(current) = head(job, &tree.path)? else {
        return Err(Code::PullUnknown.into());
    };
    let applied = current == receipt.tip;
    let outcome = if applied {
        Outcome::Applied
    } else {
        Outcome::Stopped
    };
    let repair_job = Job::default();
    let stable = || -> Result<bool, Fault> {
        tree.verify_git()?;
        Ok(
            branch(&repair_job, &tree.path)?.as_deref() == Some(&receipt.branch)
                && head(&repair_job, &tree.path)?.as_deref() == Some(current.as_str()),
        )
    };
    let expected_orig = if applied {
        Some(receipt.old.as_str())
    } else {
        receipt.previous_orig.as_deref()
    };
    if !stable()?
        || !(applied || current == receipt.old)
        || read_ref(job, &tree.path, "ORIG_HEAD")?.as_deref() != expected_orig
        || applied && !logged(job, &tree.path, receipt)?
    {
        return Err(Code::PullUnknown.into());
    }
    if applied {
        sync_refs(
            job,
            &tree.path,
            tree.recovery_admin_path(),
            &receipt.branch,
            &receipt.track,
        )?;
    }
    if journal.outcome() == outcome {
        receipt.outcome = outcome;
        return save(file, receipt);
    }
    if journal.outcome() != Outcome::Unknown {
        return Err(Code::PullUnknown.into());
    }
    let (local, _reservation) = protect()?;
    if let Some(problem) = journal.conflict(&local) {
        return Err(problem);
    }
    let refs = ref_paths(job, &tree.path, &receipt.branch, &receipt.track)?;
    // Cancel can interrupt inspection, but should not strand a second partially
    // recovered checkout once local exchanges start.
    job.seal(|| Ok(()))?;
    let repair_job = Job::default();
    journal.repair(stage, tree, &refs, applied, || {
        tree.verify_git()?;
        Ok(
            branch(&repair_job, &tree.path)?.as_deref() == Some(&receipt.branch)
                && head(&repair_job, &tree.path)?.as_deref() == Some(current.as_str()),
        )
    })?;
    settle(file, receipt, stage, &mut journal, outcome)
}

fn logged(job: &Job, cwd: &Path, receipt: &Receipt) -> Result<bool, Fault> {
    let expected = format!("{LOG} [{}]", receipt.attempt);
    let seen = local(
        job,
        cwd,
        &["reflog", "-z", "-1", "--format=%H%x00%gs", "HEAD", "--"],
    )?;
    let mut entries = seen.split(|byte| *byte == 0);
    Ok(entries.next() == Some(receipt.tip.as_bytes())
        && entries.next() == Some(expected.as_bytes()))
}

pub(in crate::workspace::push) fn acknowledge(
    tree: &Worktree,
    data: &Path,
    job: &Job,
    attempt: &str,
) -> Result<(), Fault> {
    tree.verify_git()?;
    let files = Files::new(tree, data)?;
    let _lock = CheckLease(files.acquire(true)?);
    let mut record = record_file::read::<Receipt>(&files.receipt).map_err(|_| Code::PullUnknown)?;
    if record.missing
        || record.newer()
        || record.content.outcome != Outcome::Unknown
        || record.content.attempt != attempt
        || head(job, &tree.path)?.is_none()
    {
        return Err(Code::PullUnknown.into());
    }
    let index_lock = tree.admin.join("index.lock");
    if recover::present(&index_lock)? {
        return Err(Fault::with(Code::CommitOperation, index_lock.display()));
    }
    if !record.content.track.is_empty() {
        let refs = ref_paths(
            job,
            &tree.path,
            &record.content.branch,
            &record.content.track,
        )?;
        for path in refs {
            if recover::present(&path)? {
                return Err(Fault::with(Code::CommitOperation, path.display()));
            }
        }
    }
    index_version(&tree.admin.join("index"))?;
    local(job, &tree.path, &["ls-files", "--stage", "-z"])?;
    record.content.outcome = Outcome::Handled;
    save(&files.receipt, &record.content)
}

pub(super) fn current_unsettled(data: &Path, checkout: &str, attempt: &str) -> bool {
    if checkout.len() != 64 || !checkout.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return true;
    }
    let file = data.join("pull-attempts").join(format!("{checkout}.json"));
    match record_file::read::<Receipt>(&file) {
        Ok(record) if !record.missing && !record.newer() => {
            record.content.attempt == attempt
                && matches!(record.content.outcome, Outcome::Unknown | Outcome::Handled)
        }
        _ => true,
    }
}

pub(super) fn apply(
    tree: &Worktree,
    data: &Path,
    job: &Job,
    snapshot: &Snapshot,
    plan: &Plan,
    tip: &str,
) -> Result<(), Fault> {
    tree.verify_git()?;
    let files = Files::new(tree, data)?;
    let lock = files.acquire(true)?;
    let prior = record_file::read::<Receipt>(&files.receipt).map_err(|_| Code::PullUnknown)?;
    if prior.newer() || (!prior.missing && prior.content.outcome == Outcome::Unknown) {
        return Err(Code::PullUnknown.into());
    }
    let key = tree.checkout()?;
    let request = Request {
        cwd: &tree.path,
        admin: &tree.admin,
        branch: &snapshot.local_branch,
        checkout: &key,
        old: &snapshot.head,
        tip,
        track: &snapshot.target.track,
        config: &snapshot.config,
        plan,
    };
    launch(job, &lock, &files.receipt, &request)
}

#[cfg(not(test))]
fn launch(job: &Job, lock: &File, receipt: &Path, request: &Request<'_>) -> Result<(), Fault> {
    let lock = lock.as_raw_fd();
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg(HELPER_FLAG)
        .arg(receipt)
        .arg(lock.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // SAFETY: detach from the app's process group and pass the existing checkout lease.
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() == -1 || libc::fcntl(lock, libc::F_SETFD, 0) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = job.seal(|| cmd.spawn().map_err(|_| Code::GitNotRun))?;
    let mut input = child.stdin.take().ok_or(Code::PullUnknown)?;
    let sent = serde_json::to_writer(&mut input, request).is_ok() && input.write_all(b"\n").is_ok();
    drop(input);
    let mut output = child.stdout.take().ok_or(Code::PullUnknown)?;
    let mut answer = Vec::new();
    let read = (&mut output).take(65536).read_to_end(&mut answer).is_ok();
    child.wait().map_err(|_| Code::PullUnknown)?;
    if !sent || !read {
        return Err(Code::PullUnknown.into());
    }
    serde_json::from_slice::<Reply>(&answer)
        .map_err(|_| Code::PullUnknown)?
        .result()
}

#[cfg(test)]
fn launch(job: &Job, lock: &File, receipt: &Path, request: &Request<'_>) -> Result<(), Fault> {
    job.seal(|| Ok(()))?;
    if let Some(result) = recover::tests::kill_at_checkpoint(request, receipt, lock) {
        return result;
    }
    execute(receipt, request, lock)
}

pub fn run_helper() {
    let Some(receipt) = std::env::args_os().nth(2).map(PathBuf::from) else {
        return;
    };
    let Some(lock) = std::env::args()
        .nth(3)
        .and_then(|fd| fd.parse::<i32>().ok())
    else {
        return;
    };
    // SAFETY: adopt the inherited descriptor and make it close on exec by default.
    if lock < 3 || unsafe { libc::fcntl(lock, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
        return;
    }
    let lock = unsafe { File::from_raw_fd(lock) };
    let mut message = String::new();
    if std::io::stdin()
        .lock()
        .take(8 * 1024 * 1024)
        .read_line(&mut message)
        .is_err()
    {
        return;
    }
    let Ok(request) = serde_json::from_str::<OwnedRequest>(&message) else {
        return;
    };
    // The parent may be gone when we report. The receipt has already been written.
    let reply = Reply::from_result(execute(&receipt, &request.borrow(), &lock));
    let _ = serde_json::to_writer(std::io::stdout().lock(), &reply);
}

#[cfg(test)]
#[test]
fn crash_helper() {
    let Some(receipt) = std::env::var_os("MOSSBAND_PULL_TEST_RECEIPT") else {
        return;
    };
    let lock: i32 = std::env::var("MOSSBAND_PULL_TEST_LEASE")
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        unsafe { libc::fcntl(lock, libc::F_SETFD, libc::FD_CLOEXEC) },
        0
    );
    let lock = unsafe { File::from_raw_fd(lock) };
    let mut request = String::new();
    std::io::stdin().lock().read_line(&mut request).unwrap();
    let request = serde_json::from_str::<OwnedRequest>(&request).unwrap();
    execute(Path::new(&receipt), &request.borrow(), &lock).unwrap();
    panic!("helper completed without reaching the requested checkpoint");
}

// Keep the reply private to the app and helper. Only these failures are sent with a value.
#[derive(Serialize, Deserialize)]
struct Reply {
    error: Option<String>,
    value: Option<String>,
}

#[cfg(not(test))]
const REPLY_CODES: &[Code] = &[
    Code::PullChanged,
    Code::PullCheckout,
    Code::PullUnknown,
    Code::PullUnsupported,
    Code::PullSetting,
    Code::PullHook,
    Code::PullFilter,
    Code::PullUntracked,
    Code::PullEdited,
    Code::PullStaged,
    Code::PullHidden,
    Code::CommitOperation,
    Code::PushBusy,
    Code::GitNotRun,
];

impl Reply {
    fn from_result(result: Result<(), Fault>) -> Self {
        match result {
            Ok(()) => Self {
                error: None,
                value: None,
            },
            Err(problem) => Self {
                error: Some(format!("{:?}", problem.code)),
                value: problem.value,
            },
        }
    }

    #[cfg(not(test))]
    fn result(self) -> Result<(), Fault> {
        let Some(error) = self.error else {
            return Ok(());
        };
        let code = REPLY_CODES
            .iter()
            .copied()
            .find(|code| format!("{code:?}") == error)
            .unwrap_or(Code::PullUnknown);
        Err(self
            .value
            .map_or_else(|| code.into(), |value| Fault::with(code, value)))
    }
}

pub(super) fn git(cwd: &Path) -> Command {
    let mut command = crate::git_binary::command();
    command
        .current_dir(cwd)
        .args([
            "--no-replace-objects",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for (key, _) in std::env::vars_os().filter(|(key, _)| key.to_string_lossy().starts_with("GIT_"))
    {
        command.env_remove(key);
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1");
    #[cfg(test)]
    command
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    command
}

fn execute(path: &Path, request: &Request<'_>, lease: &File) -> Result<(), Fault> {
    let job = Job::default();
    if !super::super::oid(request.old)
        || !super::super::oid(request.tip)
        || !is_ancestor(&job, request.cwd, request.old, request.tip)?
        || !request.track.starts_with("refs/remotes/")
    {
        return Err(Code::PullChanged.into());
    }
    local(&job, request.cwd, &["check-ref-format", request.track])?;
    check(&job, request)?;
    if let Some(problem) = setup(
        &job,
        request.cwd,
        request.admin,
        request.branch,
        &request.plan.paths,
        request.tip,
    )? {
        return Err(problem);
    }
    let blocked = conflicts(
        &job,
        request.cwd,
        request.admin,
        &request.plan.paths,
        request.plan.guards.folded,
        &request.plan.local,
    )?;
    if let Some(problem) = blocked.into_iter().next() {
        return Err(problem);
    }
    let branch_ref = format!("refs/heads/{}", request.branch);
    let track = local_optional(
        &job,
        request.cwd,
        &["show-ref", "--verify", "--hash", request.track],
    )?;
    if track != request.plan.tracking {
        return Err(Code::PullChanged.into());
    }
    if track.as_deref().is_some_and(|track| track != request.tip)
        && is_ancestor(&job, request.cwd, request.tip, track.as_deref().unwrap())?
    {
        return Err(Code::PullChanged.into());
    }
    if local_optional(
        &job,
        request.cwd,
        &["symbolic-ref", "--quiet", request.track],
    )?
    .is_some()
    {
        return Err(Code::PullChanged.into());
    }
    let mut checkout = Install::prepare(
        request.cwd,
        request.admin,
        request.plan,
        request.old,
        request.tip,
        path.parent().ok_or(Code::PullUnknown)?,
        request.checkout,
    )?;
    let stage = checkout.path().to_owned();
    let attempt = stage
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(Code::PullUnknown)?
        .to_owned();
    let previous_orig = read_ref(&job, request.cwd, "ORIG_HEAD")?;
    let mut journal = checkout.journal(request.checkout, request.plan.guards.folded)?;
    journal.prepare(&stage)?;
    journal.sync_originals(request.cwd, request.admin)?;
    let mut receipt = Receipt {
        old: request.old.into(),
        tip: request.tip.into(),
        attempt,
        branch: request.branch.into(),
        track: request.track.into(),
        previous_orig,
        outcome: Outcome::Unknown,
    };
    checkout.arm();
    save(path, &receipt)?;
    recover::checkpoint("recorded");
    let reflog = format!("{LOG} [{}]", receipt.attempt);
    let mut refs = Refs::new(request.cwd, &reflog, lease)?;
    refs.step("start")?;
    refs.line(&format!("update HEAD {} {}", request.tip, request.old))?;
    refs.line("option no-deref")?;
    refs.line(&format!("update ORIG_HEAD {}", request.old))?;
    let absent = "0".repeat(request.tip.len());
    refs.line("option no-deref")?;
    refs.line(&format!(
        "update {} {} {}",
        request.track,
        request.tip,
        track.as_deref().unwrap_or(&absent)
    ))?;
    refs.step("prepare").map_err(|_| Code::PullChanged)?;
    journal.record_refs(
        &stage,
        ref_paths(&job, request.cwd, request.branch, request.track)?,
    )?;
    // HEAD and the branch are locked now; verify that update-ref prepared the reviewed HEAD.
    check(&job, request)?;
    if !checked_here(&job, request.cwd, request.branch)?
        || local_optional(&job, request.cwd, &["symbolic-ref", "--quiet", "HEAD"])?.as_deref()
            != Some(&branch_ref)
    {
        return Err(Code::PullCheckout.into());
    }
    if let Some(problem) = setup(
        &job,
        request.cwd,
        request.admin,
        request.branch,
        &request.plan.paths,
        request.tip,
    )? {
        return Err(problem);
    }
    checkout.lock_index()?;
    // A killed helper leaves the durable journal in charge of any unfinished exchanges.
    if let Err(problem) = checkout.publish(request.plan).and_then(|()| {
        if !checked_here(&job, request.cwd, request.branch)? {
            return Err(Code::PullCheckout.into());
        }
        journal.sync_moves(&stage, request.cwd, request.admin)
    }) {
        drop(refs);
        checkout.rollback()?;
        journal.sync_moves(&stage, request.cwd, request.admin)?;
        checkout.settle()?;
        settle(path, &mut receipt, &stage, &mut journal, Outcome::Stopped)?;
        return Err(problem);
    }
    if let Err(problem) = refs.step("commit") {
        drop(refs);
        // A lost acknowledgement can follow publication. Roll back only when
        // both local refs still have their original values.
        if branch(&job, request.cwd)?.as_deref() == Some(request.branch)
            && head(&job, request.cwd)?.as_deref() == Some(request.old)
            && read_ref(&job, request.cwd, "ORIG_HEAD")? == receipt.previous_orig
        {
            checkout.rollback()?;
            journal.sync_moves(&stage, request.cwd, request.admin)?;
            checkout.settle()?;
            settle(path, &mut receipt, &stage, &mut journal, Outcome::Stopped)?;
        }
        return Err(problem);
    }
    recover::checkpoint("ref-committed");
    drop(refs);
    sync_refs(
        &job,
        request.cwd,
        &recover::common(request.cwd)?,
        request.branch,
        request.track,
    )?;
    checkout.settle()?;
    settle(path, &mut receipt, &stage, &mut journal, Outcome::Applied)
}

fn save(path: &Path, receipt: &Receipt) -> Result<(), Fault> {
    record_file::store(path, receipt).map_err(|_| Code::PullUnknown.into())
}

fn settle(
    path: &Path,
    receipt: &mut Receipt,
    stage: &Path,
    journal: &mut Journal,
    outcome: Outcome,
) -> Result<(), Fault> {
    journal.settled(stage, outcome)?;
    receipt.outcome = outcome;
    save(path, receipt)
}

fn read_ref(job: &Job, cwd: &Path, name: &str) -> Result<Option<String>, Fault> {
    local_optional(job, cwd, &["rev-parse", "--verify", "--quiet", name])
}

fn ref_paths(job: &Job, cwd: &Path, branch: &str, track: &str) -> Result<Vec<PathBuf>, Fault> {
    let branch = format!("refs/heads/{branch}");
    let mut paths = Vec::new();
    for name in ["HEAD", "ORIG_HEAD", &branch, track] {
        paths.push(git_path(job, cwd, &format!("{name}.lock"))?);
    }
    Ok(paths)
}

fn git_path(job: &Job, cwd: &Path, name: &str) -> Result<PathBuf, Fault> {
    let raw = local(
        job,
        cwd,
        &["rev-parse", "--path-format=absolute", "--git-path", name],
    )?;
    Ok(PathBuf::from(path_text(
        raw.strip_suffix(b"\n").ok_or(Code::PullUnknown)?,
    )?))
}

fn sync_refs(job: &Job, cwd: &Path, common: &Path, branch: &str, track: &str) -> Result<(), Fault> {
    let branch = format!("refs/heads/{branch}");
    for reference in [
        "HEAD",
        "ORIG_HEAD",
        &branch,
        "logs/HEAD",
        &format!("logs/{branch}"),
        track,
        &format!("logs/{track}"),
    ] {
        let path = git_path(job, cwd, reference)?;
        // A linked checkout can fetch, pack, or delete a shared tracking ref.
        // Recovery never restores the tracking value from the earlier attempt.
        let optional = reference == track || reference == format!("logs/{track}");
        match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(file) if file.metadata()?.is_file() => file.sync_all()?,
            Err(error) if optional && error.kind() == io::ErrorKind::NotFound => continue,
            _ => return Err(Code::PullUnknown.into()),
        }
        for folder in path
            .ancestors()
            .skip(1)
            .take_while(|path| path.starts_with(common))
        {
            recover::sync_dir(folder)?;
        }
    }
    Ok(())
}

fn check(job: &Job, request: &Request<'_>) -> Result<(), Fault> {
    let cwd = request.cwd;
    let admin = local(job, cwd, &["rev-parse", "--absolute-git-dir"])?;
    let admin = Path::new(path_text(
        admin.strip_suffix(b"\n").ok_or(Code::GitUnreadable)?,
    )?);
    if fs::canonicalize(admin)? != request.admin
        || branch(job, cwd)?.as_deref() != Some(request.branch)
        || head(job, cwd)?.as_deref() != Some(request.old)
        || Config::read(job, cwd)?.stamp() != request.config
        || guard(job, cwd, request.admin, &request.plan.paths)? != request.plan.guards
    {
        return Err(Code::PullChanged.into());
    }
    Ok(())
}

struct Refs {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Refs {
    fn new(cwd: &Path, reflog: &str, lease: &File) -> Result<Self, Fault> {
        let mut command = git(cwd);
        let fd = lease.as_raw_fd();
        // Git must finish or abort its transaction before recovery takes the checkout lease.
        unsafe {
            command.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = command
            .args([
                "-c",
                "core.logAllRefUpdates=true",
                "-c",
                "core.fsync=reference",
                "-c",
                "core.fsyncMethod=fsync",
                "update-ref",
                "-m",
                reflog,
                "--stdin",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| Code::GitNotRun)?;
        let input = child.stdin.take();
        let output = child.stdout.take().ok_or(Code::PullUnknown)?;
        Ok(Self {
            child,
            input,
            output: BufReader::new(output),
        })
    }

    fn line(&mut self, line: &str) -> Result<(), Fault> {
        let pipe = self.input.as_mut().ok_or(Code::PullUnknown)?;
        writeln!(pipe, "{line}").map_err(|_| Code::PullUnknown.into())
    }

    fn step(&mut self, step: &str) -> Result<(), Fault> {
        self.line(step)?;
        let mut answer = String::new();
        self.output
            .read_line(&mut answer)
            .map_err(|_| Code::PullUnknown)?;
        if answer != format!("{step}: ok\n") {
            return Err(Code::PullUnknown.into());
        }
        Ok(())
    }
}

impl Drop for Refs {
    fn drop(&mut self) {
        // EOF aborts a prepared transaction and Git removes its own ref locks.
        self.input.take();
        let _ = self.child.wait();
    }
}
