use super::install::Install;
use super::*;
use crate::{record_file, workspace::GIT};
#[cfg(not(test))]
use std::os::{fd::AsRawFd, unix::process::CommandExt};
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
pub(super) enum Outcome {
    #[default]
    Unknown,
    Applied,
    Stopped,
}

#[derive(Default, Serialize, Deserialize)]
struct Receipt {
    old: String,
    tip: String,
    attempt: String,
    branch: String,
    outcome: Outcome,
}

#[derive(Serialize)]
struct Request<'a> {
    cwd: &'a Path,
    admin: &'a Path,
    branch: &'a str,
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
        let key = tree.checkout()?;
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

pub(super) fn share(tree: &Worktree, data: &Path) -> Result<File, Fault> {
    Files::new(tree, data)?.acquire(false)
}

pub(super) fn previous(tree: &Worktree, data: &Path, job: &Job) -> Result<Option<Outcome>, Fault> {
    let files = Files::new(tree, data)?;
    let record = record_file::read::<Receipt>(&files.receipt).map_err(|_| Code::PullUnknown)?;
    if record.missing {
        // The helper may have been launched and still be preparing its receipt.
        if files.lock.exists() {
            let _lock = files.acquire(false)?;
        }
        return Ok(None);
    }
    let _lock = files.acquire(true)?;
    let mut record = record_file::read::<Receipt>(&files.receipt).map_err(|_| Code::PullUnknown)?;
    if record.newer() {
        return Err(Code::PullUnknown.into());
    }
    let receipt = &mut record.content;
    if receipt.outcome == Outcome::Unknown
        && !receipt.attempt.is_empty()
        && branch(job, &tree.path)?.as_deref() == Some(&receipt.branch)
        && head(job, &tree.path)?.is_some_and(|head| head == receipt.tip)
    {
        let expected = format!("{LOG} [{}]", receipt.attempt);
        let seen = local(
            job,
            &tree.path,
            &["reflog", "-z", "--format=%H%x00%gs", "HEAD", "--"],
        )?;
        let mut entries = seen.split(|byte| *byte == 0);
        while let (Some(oid), Some(title)) = (entries.next(), entries.next()) {
            if oid == receipt.tip.as_bytes() && title == expected.as_bytes() {
                receipt.outcome = Outcome::Applied;
                record_file::store(&files.receipt, receipt).map_err(|_| Code::PullUnknown)?;
                break;
            }
        }
    }
    Ok(Some(receipt.outcome))
}

pub(super) fn apply(
    tree: &Worktree,
    data: &Path,
    job: &Job,
    snapshot: &Snapshot,
    plan: &Plan,
    tip: &str,
) -> Result<(), Fault> {
    tree.verify()?;
    let files = Files::new(tree, data)?;
    let lock = files.acquire(true)?;
    let prior = record_file::read::<Receipt>(&files.receipt).map_err(|_| Code::PullUnknown)?;
    if prior.newer() || (!prior.missing && prior.content.outcome == Outcome::Unknown) {
        return Err(Code::PullUnknown.into());
    }
    let request = Request {
        cwd: &tree.path,
        admin: &tree.admin,
        branch: &snapshot.local_branch,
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
fn launch(job: &Job, _lock: &File, receipt: &Path, request: &Request<'_>) -> Result<(), Fault> {
    job.seal(|| Ok(()))?;
    execute(receipt, request)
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
    // SAFETY: only the helper keeps the inherited descriptor; none of its Git children do.
    if lock < 3 || unsafe { libc::fcntl(lock, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
        return;
    }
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
    let reply = Reply::from_result(execute(&receipt, &request.borrow()));
    let _ = serde_json::to_writer(std::io::stdout().lock(), &reply);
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
    let mut command = Command::new(GIT);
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

fn execute(path: &Path, request: &Request<'_>) -> Result<(), Fault> {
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
    let branch = format!("refs/heads/{}", request.branch);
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
    )?;
    let attempt = checkout.id()?.to_owned();
    let reflog = format!("{LOG} [{attempt}]");
    let mut refs = Refs::new(request.cwd, &reflog)?;
    refs.step("start")?;
    refs.line(&format!("update HEAD {} {}", request.tip, request.old))?;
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
    // HEAD and the branch are locked now; verify that update-ref prepared the reviewed HEAD.
    check(&job, request)?;
    if !checked_here(&job, request.cwd, request.branch)?
        || local_optional(&job, request.cwd, &["symbolic-ref", "--quiet", "HEAD"])?.as_deref()
            != Some(&branch)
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
    let mut receipt = Receipt {
        old: request.old.into(),
        tip: request.tip.into(),
        attempt,
        branch: request.branch.into(),
        outcome: Outcome::Unknown,
    };
    record_file::store(path, &receipt).map_err(|_| Code::PullUnknown)?;
    // Once the work files can change, the helper finishes or restores the old inodes.
    if let Err(problem) = checkout.publish(request.plan).and_then(|()| {
        if checked_here(&job, request.cwd, request.branch)? {
            Ok(())
        } else {
            Err(Code::PullCheckout.into())
        }
    }) {
        checkout.rollback()?;
        receipt.outcome = Outcome::Stopped;
        record_file::store(path, &receipt).map_err(|_| Code::PullUnknown)?;
        return Err(problem);
    }
    if let Err(problem) = refs.step("commit") {
        // A lost acknowledgement can follow publication. Roll back only when the old HEAD
        // is still observable.
        drop(refs);
        match head(&job, request.cwd)?.as_deref() {
            Some(head) if head == request.old => {
                checkout.rollback()?;
                receipt.outcome = Outcome::Stopped;
            }
            Some(head) if head == request.tip => {
                checkout.finish();
                receipt.outcome = Outcome::Applied;
            }
            _ => return Err(Code::PullUnknown.into()),
        }
        record_file::store(path, &receipt).map_err(|_| Code::PullUnknown)?;
        return Err(problem);
    }
    checkout.finish();
    receipt.outcome = Outcome::Applied;
    record_file::store(path, &receipt).map_err(|_| Code::PullUnknown)?;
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
    fn new(cwd: &Path, reflog: &str) -> Result<Self, Fault> {
        let mut child = git(cwd)
            .args(["update-ref", "-m", reflog, "--stdin"])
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
