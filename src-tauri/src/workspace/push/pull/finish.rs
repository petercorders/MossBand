use super::*;
use super::{
    install::Install,
    recover::{self, Journal},
};
use crate::record_file;
#[cfg(windows)]
use crate::{file_lock, held_folder, workspace::Identity};
#[cfg(unix)]
use std::os::{
    fd::{AsRawFd, FromRawFd},
    unix::{fs::OpenOptionsExt, process::CommandExt},
};
use std::{
    fs::OpenOptions,
    io::{BufRead, BufReader, Write},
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
    #[cfg(windows)]
    root_identity: &'a Identity,
    #[cfg(windows)]
    admin_identity: &'a Identity,
    #[cfg(windows)]
    common_identity: &'a Identity,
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
    #[cfg(windows)]
    root_identity: Identity,
    #[cfg(windows)]
    admin_identity: Identity,
    #[cfg(windows)]
    common_identity: Identity,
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
            #[cfg(windows)]
            root_identity: &self.root_identity,
            #[cfg(windows)]
            admin_identity: &self.admin_identity,
            #[cfg(windows)]
            common_identity: &self.common_identity,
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

    #[cfg(unix)]
    fn acquire(&self, exclusive: bool) -> Result<Lease, Fault> {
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

    #[cfg(windows)]
    fn acquire(&self, exclusive: bool) -> Result<Lease, Fault> {
        fs::create_dir_all(self.lock.parent().ok_or(Code::PullUnknown)?)?;
        let result = if exclusive {
            file_lock::exclusive(&self.lock, false)
        } else {
            file_lock::shared(&self.lock, false)
        };
        result.map_err(|error| match error.kind() {
            io::ErrorKind::WouldBlock => Code::PushBusy.into(),
            _ => Fault::said(Code::PullUnknown, error),
        })
    }
}

// Checks and acknowledgements never hand their lease to a helper. Explicit
// unlock makes the boundary independent of a concurrent fork closing its FDs.
#[cfg(unix)]
struct CheckLease(Lease);

#[cfg(unix)]
impl CheckLease {
    fn exclusive(&self) -> Result<(), Fault> {
        rustix::fs::flock(
            &self.0,
            rustix::fs::FlockOperation::NonBlockingLockExclusive,
        )
        .map_err(|_| Code::PushBusy.into())
    }
}

#[cfg(unix)]
impl Drop for CheckLease {
    fn drop(&mut self) {
        let _ = rustix::fs::flock(&self.0, rustix::fs::FlockOperation::Unlock);
    }
}

pub(super) fn share(tree: &Worktree, data: &Path) -> Result<Lease, Fault> {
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
    let lease = files.acquire(false)?;
    #[cfg(unix)]
    let lease = CheckLease(lease);
    let read = || {
        let record = record_file::read::<Receipt>(&files.receipt).map_err(|_| Code::PullUnknown)?;
        if record.newer() {
            return Err(Code::PullUnknown);
        }
        Ok(record)
    };
    let mut record = read()?;
    let lease = if !record.missing && record.content.outcome == Outcome::Unknown {
        #[cfg(unix)]
        lease.exclusive()?;
        #[cfg(windows)]
        let lease = {
            drop(lease);
            files.acquire(true)?
        };
        record = read()?;
        lease
    } else {
        lease
    };
    let mut view = Recovery::default();
    let common = tree.recovery_admin_path();
    #[cfg(unix)]
    let matches = tree.matches_recovery_admin(&fs::symlink_metadata(common)?);
    #[cfg(windows)]
    let matches = tree.matches_recovery_admin(&held_folder::open(common)?);
    if !matches {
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
    let _lock = files.acquire(true)?;
    #[cfg(unix)]
    let _lock = CheckLease(_lock);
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
        #[cfg(windows)]
        root_identity: &tree.identity,
        #[cfg(windows)]
        admin_identity: &tree.admin_identity,
        #[cfg(windows)]
        common_identity: &tree.project.identity,
    };
    launch(job, &files, &request)
}

fn check_prior(receipt: &Path) -> Result<(), Fault> {
    let prior = record_file::read::<Receipt>(receipt).map_err(|_| Code::PullUnknown)?;
    if prior.newer() || (!prior.missing && prior.content.outcome == Outcome::Unknown) {
        return Err(Code::PullUnknown.into());
    }
    Ok(())
}

#[cfg(all(unix, not(test)))]
fn launch(job: &Job, files: &Files, request: &Request<'_>) -> Result<(), Fault> {
    let lease = files.acquire(true)?;
    check_prior(&files.receipt)?;
    let lock = lease.as_raw_fd();
    let mut cmd = helper_command(&files.receipt)?;
    cmd.arg(lock.to_string());
    // SAFETY: detach from the app's process group and pass the existing checkout lease.
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() == -1 || libc::fcntl(lock, libc::F_SETFD, 0) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = job.seal(|| cmd.spawn().map_err(|_| Code::GitNotRun))?;
    exchange(child, request)
}

#[cfg(all(windows, not(test)))]
fn launch(job: &Job, files: &Files, request: &Request<'_>) -> Result<(), Fault> {
    let command = helper_command(&files.receipt)?;
    let child =
        job.seal(|| super::super::process::spawn_detached(command).map_err(|_| Code::GitNotRun))?;
    exchange(child, request)
}

#[cfg(not(test))]
fn helper_command(receipt: &Path) -> io::Result<Command> {
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg(HELPER_FLAG)
        .arg(receipt)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    Ok(command)
}

#[cfg(any(windows, not(test)))]
fn exchange(mut child: Child, request: &Request<'_>) -> Result<(), Fault> {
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

// Tests pull in their own process: a test binary has no helper to start. The process that
// Windows starts for a pull is tried on its own below.
#[cfg(all(windows, test))]
fn launch(job: &Job, files: &Files, request: &Request<'_>) -> Result<(), Fault> {
    job.seal(|| Ok(()))?;
    if let Some(result) = recover::tests::kill_at_checkpoint(request, &files.receipt) {
        return result;
    }
    execute_locked(&files.receipt, request)
}

#[cfg(all(unix, test))]
fn launch(job: &Job, files: &Files, request: &Request<'_>) -> Result<(), Fault> {
    let lock = files.acquire(true)?;
    check_prior(&files.receipt)?;
    job.seal(|| Ok(()))?;
    if let Some(result) = recover::tests::kill_at_checkpoint(request, &files.receipt, &lock) {
        return result;
    }
    execute(&files.receipt, request, &lock)
}

pub fn run_helper() {
    let Some(receipt) = std::env::args_os().nth(2).map(PathBuf::from) else {
        return;
    };
    #[cfg(unix)]
    let Some(lock) = inherited_lease() else {
        return;
    };
    let Some(request) = read_request(std::io::stdin().lock()) else {
        return;
    };
    #[cfg(unix)]
    let result = execute(&receipt, &request.borrow(), &lock);
    #[cfg(windows)]
    let result = execute_locked(&receipt, &request.borrow());
    // The parent may be gone when we report. The receipt has already been written.
    let reply = Reply::from_result(result);
    let _ = serde_json::to_writer(std::io::stdout().lock(), &reply);
}

fn read_request(input: impl BufRead) -> Option<OwnedRequest> {
    let mut message = String::new();
    input.take(8 * 1024 * 1024).read_line(&mut message).ok()?;
    // The parent can exit halfway through writing the request. Only a complete line
    // authorizes the helper to modify the checkout.
    #[cfg(windows)]
    if !message.ends_with('\n') {
        return None;
    }
    serde_json::from_str(&message).ok()
}

#[cfg(unix)]
fn inherited_lease() -> Option<Lease> {
    let lock = std::env::args_os().nth(3)?.to_str()?.parse::<i32>().ok()?;
    // SAFETY: adopt the inherited descriptor and make it close on exec by default.
    if lock < 3 || unsafe { libc::fcntl(lock, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
        return None;
    }
    Some(unsafe { File::from_raw_fd(lock) })
}

#[cfg(windows)]
fn execute_locked(receipt: &Path, request: &Request<'_>) -> Result<(), Fault> {
    // The helper acquires the lease itself. All checks after the user confirmed are
    // repeated with this lease, and the ref writer gets a copy before receiving input.
    let files = Files {
        lock: receipt.with_extension("lock"),
        receipt: receipt.to_owned(),
    };
    let lock = files.acquire(true)?;
    check_prior(receipt)?;
    execute(receipt, request, &lock)
}

#[cfg(test)]
#[test]
fn crash_helper() {
    let Some(receipt) = std::env::var_os("MOSSBAND_PULL_TEST_RECEIPT") else {
        return;
    };
    #[cfg(unix)]
    let lock = {
        let lock: i32 = std::env::var("MOSSBAND_PULL_TEST_LEASE")
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(
            unsafe { libc::fcntl(lock, libc::F_SETFD, libc::FD_CLOEXEC) },
            0
        );
        unsafe { File::from_raw_fd(lock) }
    };
    let mut request = String::new();
    std::io::stdin().lock().read_line(&mut request).unwrap();
    let request = serde_json::from_str::<OwnedRequest>(&request).unwrap();
    #[cfg(unix)]
    execute(Path::new(&receipt), &request.borrow(), &lock).unwrap();
    #[cfg(windows)]
    execute_locked(Path::new(&receipt), &request.borrow()).unwrap();
    panic!("helper completed without reaching the requested checkpoint");
}

// Keep the reply private to the app and helper. Only these failures are sent with a value.
#[derive(Serialize, Deserialize)]
struct Reply {
    error: Option<String>,
    value: Option<String>,
}

#[cfg(any(windows, not(test)))]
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

    #[cfg(any(windows, not(test)))]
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
    for (key, _) in std::env::vars_os().filter(|(key, _)| super::super::process::git_env_key(key)) {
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

fn execute(path: &Path, request: &Request<'_>, lease: &Lease) -> Result<(), Fault> {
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
    #[cfg(windows)]
    let ref_command = super::super::process::windows_ref_command(&job, request.cwd)?;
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
    #[cfg(all(windows, test))]
    windows_tests::after_recording();
    recover::checkpoint("recorded");
    let reflog = format!("{LOG} [{}]", receipt.attempt);
    #[cfg(unix)]
    let ref_command = git(request.cwd);
    let mut refs = Refs::new(ref_command, &reflog, lease)?;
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
    let common = recover::common(request.cwd)?;
    #[cfg(windows)]
    let common = crate::workspace::canonical(&common)?;
    sync_refs(&job, request.cwd, &common, request.branch, request.track)?;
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
    Ok(crate::workspace::from_git(path_text(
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
        match open_ref_for_sync(&path) {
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

#[cfg(unix)]
use super::open_git_file as open_ref_for_sync;

#[cfg(windows)]
fn open_ref_for_sync(path: &Path) -> io::Result<File> {
    use crate::record_file::windows::{no_link, retried};
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    // FlushFileBuffers requires a writable handle, even though we only flush the ref.
    no_link(retried(|| {
        OpenOptions::new()
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    })?)
}

fn check(job: &Job, request: &Request<'_>) -> Result<(), Fault> {
    let cwd = request.cwd;
    let admin = local(job, cwd, &["rev-parse", "--absolute-git-dir"])?;
    let admin = Path::new(path_text(
        admin.strip_suffix(b"\n").ok_or(Code::GitUnreadable)?,
    )?);
    if crate::workspace::canonical(admin)? != request.admin
        || branch(job, cwd)?.as_deref() != Some(request.branch)
        || head(job, cwd)?.as_deref() != Some(request.old)
        || Config::read(job, cwd)?.stamp() != request.config
        || guard(job, cwd, request.admin, &request.plan.paths)? != request.plan.guards
    {
        return Err(Code::PullChanged.into());
    }
    #[cfg(windows)]
    for (path, expected) in [
        (request.cwd, request.root_identity),
        (request.admin, request.admin_identity),
        (&recover::common(request.cwd)?, request.common_identity),
    ] {
        let folder = held_folder::open(path).map_err(|_| Code::PullChanged)?;
        if Identity::of_open(&folder).as_ref() != Ok(expected) {
            return Err(Code::PullChanged.into());
        }
    }
    Ok(())
}

struct Refs {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Refs {
    fn new(mut command: Command, reflog: &str, lease: &Lease) -> Result<Self, Fault> {
        #[cfg(unix)]
        command.args(["-c", "core.fsync=reference", "-c", "core.fsyncMethod=fsync"]);
        command
            .args([
                "-c",
                "core.logAllRefUpdates=true",
                "update-ref",
                "-m",
                reflog,
                "--stdin",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut child = spawn_ref_writer(command, lease).map_err(|_| Code::GitNotRun)?;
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
        #[cfg(windows)]
        if answer.ends_with("\r\n") {
            answer.remove(answer.len() - 2);
        }
        if answer != format!("{step}: ok\n") {
            return Err(Code::PullUnknown.into());
        }
        Ok(())
    }
}

#[cfg(unix)]
fn spawn_ref_writer(mut command: Command, lease: &Lease) -> io::Result<Child> {
    let fd = lease.as_raw_fd();
    // SAFETY: Git gets the existing lease until it commits or aborts and removes its locks.
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command.spawn()
}

#[cfg(windows)]
fn spawn_ref_writer(command: Command, lease: &Lease) -> io::Result<Child> {
    lease.spawn(command)
}

impl Drop for Refs {
    fn drop(&mut self) {
        // EOF aborts a prepared transaction and Git removes its own ref locks.
        self.input.take();
        let _ = self.child.wait();
    }
}

#[cfg(all(windows, test))]
mod windows_tests {
    use super::*;
    use crate::{
        record_file::windows::done,
        workspace::tests::{fixture_git, Fixture},
    };
    use std::{
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        ptr, thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED},
    };

    const TEST_ROOT: &str = "MOSSBAND_WINDOWS_PULL_TEST_ROOT";
    const TEST_NAME: &str = "workspace::push::pull::finish::windows_tests";

    fn process(test: &str, root: &Path) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", &format!("{TEST_NAME}::{test}"), "--nocapture"])
            .env(TEST_ROOT, root);
        command
    }

    fn wait_for(condition: impl Fn() -> bool) {
        let start = Instant::now();
        while !condition() {
            assert!(
                start.elapsed() < Duration::from_secs(20),
                "pull test checkpoint timed out"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn job(flags: u32) -> OwnedHandle {
        // SAFETY: the job is created with default security and no name.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        assert!(!job.is_null());
        // SAFETY: the job handle is newly owned and the limits buffer is live for the call.
        let handle = unsafe { OwnedHandle::from_raw_handle(job) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | flags;
        done(unsafe {
            SetInformationJobObject(
                handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                ptr::from_ref(&limits).cast(),
                size_of_val(&limits) as u32,
            )
        })
        .unwrap();
        handle
    }

    fn app_in_job(root: &Path, flags: u32) -> (Child, OwnedHandle) {
        let job = job(flags);
        let mut app = process("app_process", root)
            .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
            .spawn()
            .unwrap();
        // SAFETY: both owned handles are live and the app has not started.
        let assigned =
            done(unsafe { AssignProcessToJobObject(job.as_raw_handle(), app.as_raw_handle()) });
        if let Err(error) = assigned.and_then(|()| crate::child::resume(app.id())) {
            let _ = app.kill();
            let _ = app.wait();
            panic!("test app could not start inside the job: {error}");
        }
        (app, job)
    }

    #[test]
    fn app_process() {
        let Some(root) = std::env::var_os(TEST_ROOT).map(PathBuf::from) else {
            return;
        };
        let request: OwnedRequest =
            serde_json::from_slice(&fs::read(root.join("request")).unwrap()).unwrap();
        let mut command = process("helper_process", &root);
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        match super::super::super::process::spawn_detached(command) {
            Ok(child) => {
                let _ = exchange(child, &request.borrow());
            }
            Err(error) => fs::write(root.join("refused"), error.to_string()).unwrap(),
        }
    }

    #[test]
    fn helper_process() {
        let Some(root) = std::env::var_os(TEST_ROOT).map(PathBuf::from) else {
            return;
        };
        let request = read_request(io::stdin().lock()).unwrap();
        execute_locked(&root.join("receipt.json"), &request.borrow()).unwrap();
    }

    pub(super) fn after_recording() {
        if let Some(root) = std::env::var_os(TEST_ROOT).map(PathBuf::from) {
            fs::write(root.join("ready"), "ready").unwrap();
            wait_for(|| root.join("continue").exists());
        }
    }

    #[test]
    fn pull_finishes_after_the_app_job_closes_and_refuses_a_job_it_cannot_leave() {
        let name = "pull_finishes_after_the_app_job_closes_and_refuses_a_job_it_cannot_leave";
        if crate::test_support::ran_outside_the_runner(&format!("{TEST_NAME}::{name}")) {
            return;
        }
        let fixture = Fixture::new(true);
        let root = &fixture.data;
        fs::create_dir_all(root).unwrap();
        let job = Job::default();
        let cwd = &fixture.repo;
        let old = head(&job, cwd).unwrap().unwrap();
        fs::write(cwd.join("readme.txt"), "pulled\n").unwrap();
        fixture_git(cwd, &["commit", "-qam", "remote", "--no-gpg-sign"]);
        let tip = head(&job, cwd).unwrap().unwrap();
        fixture_git(cwd, &["reset", "--hard", &old]);
        let room = fixture.register();
        let tree = fixture.workspace().resolve(&room.id).unwrap();
        let changed = incoming(&job, cwd, &old, &tip).unwrap();
        let plan = Plan {
            guards: guard(&job, cwd, &tree.admin, &changed.paths).unwrap(),
            paths: changed.paths,
            old_paths: changed.old_paths,
            new_paths: changed.new_paths,
            local: Local::default(),
            tracking: None,
        };
        let request = Request {
            cwd,
            admin: &tree.admin,
            branch: "main",
            checkout: &tree.checkout().unwrap(),
            old: &old,
            tip: &tip,
            track: "refs/remotes/origin/main",
            config: &Config::read(&job, cwd).unwrap().stamp(),
            plan: &plan,
            root_identity: &tree.identity,
            admin_identity: &tree.admin_identity,
            common_identity: &tree.project.identity,
        };
        fs::write(root.join("request"), serde_json::to_vec(&request).unwrap()).unwrap();
        let receipt = root.join("receipt.json");
        let (mut app, job_handle) = app_in_job(root, 0);
        assert!(app.wait().unwrap().success());
        drop(job_handle);
        assert!(root.join("refused").exists());
        assert!(!receipt.exists());
        assert_eq!(head(&job, cwd).unwrap(), Some(old.clone()));
        fs::remove_file(root.join("refused")).unwrap();

        let (mut app, job_handle) = app_in_job(root, JOB_OBJECT_LIMIT_BREAKAWAY_OK);
        wait_for(|| root.join("ready").exists() || root.join("refused").exists());
        assert!(
            !root.join("refused").exists(),
            "the helper could not leave the app job: {:?}",
            fs::read_to_string(root.join("refused"))
        );
        assert!(file_lock::exclusive(&receipt.with_extension("lock"), false)
            .is_err_and(|error| error.kind() == io::ErrorKind::WouldBlock));
        drop(job_handle);
        assert!(!app.wait().unwrap().success());
        fs::write(root.join("continue"), "continue").unwrap();
        wait_for(|| {
            record_file::read::<Receipt>(&receipt)
                .is_ok_and(|record| record.content.outcome == Outcome::Applied)
        });
        assert_eq!(head(&job, cwd).unwrap().as_deref(), Some(tip.as_str()));
        assert_eq!(read_ref(&job, cwd, request.track).unwrap(), Some(tip));
        assert_eq!(
            fs::read_to_string(cwd.join("readme.txt"))
                .unwrap()
                .trim_end(),
            "pulled"
        );
    }
}
