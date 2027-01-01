use super::*;
use crate::workspace::hook_output;
use crate::workspace::push::remote::Redact;
#[cfg(any(unix, not(test)))]
use std::process::Stdio;
use std::{
    io::{self, BufRead, BufReader, Write},
    sync::mpsc,
    time::Instant,
};
#[cfg(unix)]
use std::{
    os::{
        fd::AsRawFd,
        unix::{net::UnixStream, process::CommandExt},
    },
    process::Child,
};

#[cfg(any(windows, test))]
mod trace_file;
#[cfg(windows)]
mod windows;

const DEADLINE: Duration = Duration::from_secs(15 * 60);
#[cfg(unix)]
const SIGNING_DEADLINE: Duration = Duration::from_secs(8);
const CAPTURE: usize = 8192;
#[cfg(unix)]
const TRACE_FD: RawFd = 9;
const TRACE_LINE_LIMIT: usize = 32 * 1024;

#[derive(Clone, Default)]
pub(super) struct Progress(Arc<Mutex<Option<HookProgress>>>);

#[derive(Clone)]
pub(super) struct HookProgress {
    pub name: String,
    pub started: Instant,
}

impl Progress {
    fn update(&self, hook: Option<&str>) {
        if let Ok(mut active) = self.0.lock() {
            *active = hook.map(|name| HookProgress {
                name: name.into(),
                started: Instant::now(),
            });
        }
    }

    pub fn snapshot(&self) -> Option<HookProgress> {
        self.0.lock().ok()?.clone()
    }
}

#[derive(Deserialize, Serialize)]
pub(super) struct Request {
    pub cwd: PathBuf,
    pub worktree_id: String,
    pub owner: u32,
    pub id: String,
    pub reference: String,
    pub head: String,
    pub message: String,
    pub paths: Vec<String>,
    pub sign: Option<signer::Signer>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
enum End {
    Success,
    #[default]
    Failure,
    NotRun,
    HeadChanged,
    CanceledBeforeStart,
    Canceled,
    TimedOut,
    SigningTimedOut,
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Report {
    id: String,
    end: End,
    hook: Option<String>,
    signing_failed: bool,
    pub output: String,
}

impl Report {
    pub fn successful(&self) -> bool {
        self.end == End::Success
    }

    pub fn warning(&self) -> bool {
        self.hook.as_deref() == Some("post-commit") || !self.successful()
    }

    pub fn never_started(&self) -> bool {
        matches!(
            self.end,
            End::NotRun | End::HeadChanged | End::CanceledBeforeStart
        )
    }

    pub fn failed_before_publish(&self) -> bool {
        self.end == End::Failure
            && self
                .hook
                .as_deref()
                .is_some_and(|hook| COMMIT_HOOKS[..3].contains(&hook))
    }

    pub fn fault(self) -> Fault {
        match (self.end, self.hook, self.signing_failed) {
            (End::HeadChanged, _, _) => Code::CommitHeadChanged.into(),
            (End::Canceled | End::CanceledBeforeStart, _, _) => {
                Fault::said(Code::CommitCanceled, self.output)
            }
            (End::TimedOut, _, _) => Fault::said(Code::CommitRunTimeout, self.output),
            (End::SigningTimedOut, _, _) => Fault::said(Code::CommitSigning, self.output),
            (_, Some(hook), _) => Fault::with(Code::CommitHookFailed, hook)
                .with_cause(Fault::said(Code::CommitGitFailed, self.output)),
            (_, _, true) => Fault::said(Code::CommitSigning, self.output),
            (End::NotRun, _, _) => Fault::said(Code::GitNotRun, self.output),
            _ => Fault::said(Code::CommitGitFailed, self.output),
        }
    }
}

pub fn report(path: &Path, id: &str) -> Result<Option<Report>, Fault> {
    if !present(path)? {
        return Ok(None);
    }
    let report: Report = serde_json::from_reader(transaction::regular(path)?.take(MAX_CONFIG))
        .map_err(|_| Code::CommitUnknown)?;
    Ok((report.id == id).then_some(report))
}

pub fn not_run(path: &Path, id: &str) -> Result<(), Fault> {
    transaction::store(
        path,
        &Report {
            id: id.into(),
            end: End::NotRun,
            ..Report::default()
        },
    )
}

// The helper keeps the checkout lock while Git runs. Unix cancels on EOF and
// lets Git's signal handler clean up. Windows uses a byte for an explicit cancel
// so losing the app alone lets Git finish with its own locks still intact.
#[cfg(not(test))]
pub fn launch(
    #[cfg(unix)] lock: RawFd,
    #[cfg(windows)] lock: &crate::file_lock::Lock,
    path: &Path,
    request: &Request,
    stop: Arc<AtomicBool>,
    progress: Progress,
) -> Result<Report, Fault> {
    if stop.load(Ordering::Relaxed) {
        let report = run_report(request, &stop, DEADLINE, |_| {});
        transaction::store(path, &report)?;
        return Ok(report);
    }
    let mut command = Command::new(std::env::current_exe()?);
    command.arg(HELPER_FLAG).arg(path);
    #[cfg(unix)]
    command.arg(lock.to_string());
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // SAFETY: modify the inherited descriptor in the child, without allocating.
    #[cfg(unix)]
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(lock, libc::F_SETFD, 0) == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    #[cfg(unix)]
    let child = command.spawn();
    #[cfg(windows)]
    let child = lock.spawn(command);
    let mut child = child.map_err(|err| Fault::said(Code::GitNotRun, err))?;
    let updates = child.stdout.take().ok_or(Code::GitNotRun)?;
    thread::spawn(move || {
        for name in BufReader::new(updates).lines().map_while(Result::ok) {
            progress.update(COMMIT_HOOKS.contains(&name.as_str()).then_some(&name));
        }
        progress.update(None);
    });
    let mut pipe = child.stdin.take().ok_or(Code::GitNotRun)?;
    let sent = serde_json::to_writer(&mut pipe, request).is_ok() && pipe.write_all(b"\n").is_ok();
    let mut pipe = sent.then_some(pipe);
    loop {
        if stop.load(Ordering::Relaxed) {
            #[cfg(unix)]
            pipe.take();
            #[cfg(windows)]
            if let Some(mut pipe) = pipe.take() {
                let _ = pipe.write_all(&[1]);
            }
        }
        if child.try_wait()?.is_some() {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    report(path, &request.id)?.ok_or_else(|| Code::CommitUnknown.into())
}

#[cfg(test)]
pub fn launch(
    #[cfg(unix)] _lock: RawFd,
    #[cfg(windows)] _lock: &crate::file_lock::Lock,
    path: &Path,
    request: &Request,
    stop: Arc<AtomicBool>,
    progress: Progress,
) -> Result<Report, Fault> {
    let result = run_report(request, &stop, test_deadline(), move |hook| {
        progress.update(hook)
    });
    transaction::store(path, &result)?;
    Ok(result)
}

pub fn helper() -> Result<(), Fault> {
    let path = PathBuf::from(std::env::args_os().nth(2).ok_or(Code::CommitUnknown)?);
    #[cfg(unix)]
    {
        let lock: RawFd = std::env::args_os()
            .nth(3)
            .and_then(|arg| arg.to_str()?.parse().ok())
            .ok_or(Code::CommitUnknown)?;
        // SAFETY: prevent Git and hooks from inheriting the helper's copy of the flock.
        if lock < 3 || unsafe { libc::fcntl(lock, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
            return Err(Code::CommitUnknown.into());
        }
    }
    let mut stdin = BufReader::new(std::io::stdin());
    let mut frame = String::new();
    (&mut stdin).take(MAX_OUTPUT).read_line(&mut frame)?;
    let request: Request = serde_json::from_str(&frame).map_err(|_| Code::CommitUnknown)?;
    #[cfg(windows)]
    let owner = windows::Owner::open(request.owner)?;
    let stop = Arc::new(AtomicBool::new(false));
    #[cfg(windows)]
    if owner.exited()? {
        stop.store(true, Ordering::Relaxed);
    }
    let disconnected = stop.clone();
    thread::spawn(move || {
        let mut byte = [0; 1];
        let read = stdin.read(&mut byte);
        if cfg!(unix) || matches!(read, Ok(1)) {
            disconnected.store(true, Ordering::Relaxed);
        }
    });
    let result = run_report(&request, &stop, DEADLINE, |hook| {
        let _ = writeln!(std::io::stdout(), "{}", hook.unwrap_or_default());
    });
    transaction::store(&path, &result)?;
    // If the owner died, finish index cleanup with the checkout lock we already hold.
    #[cfg(unix)]
    let orphaned = unsafe { libc::getppid() } as u32 != request.owner;
    #[cfg(windows)]
    let orphaned = owner.exited()?;
    if orphaned {
        recover_orphaned_stage(&path, &request)?;
    }
    Ok(())
}

fn run_report(
    request: &Request,
    stop: &AtomicBool,
    timeout: Duration,
    progress: impl Fn(Option<&str>) + Send + 'static,
) -> Report {
    let result = if stop.load(Ordering::Relaxed) {
        Ok(Report {
            end: End::CanceledBeforeStart,
            ..Report::default()
        })
    } else {
        run(request, stop, timeout, progress)
    };
    Report {
        id: request.id.clone(),
        ..result.unwrap_or_else(|error| Report {
            end: End::NotRun,
            signing_failed: error.code == Code::CommitSigning,
            output: safe_output(
                error
                    .detail()
                    .or(error.value.as_deref())
                    .unwrap_or_default()
                    .as_bytes(),
            ),
            ..Report::default()
        })
    }
}

fn run(
    request: &Request,
    stop: &AtomicBool,
    timeout: Duration,
    progress: impl Fn(Option<&str>) + Send + 'static,
) -> Result<Report, Fault> {
    #[cfg(windows)]
    {
        signer::require_unsigned(request.sign.is_some())?;
        signer::check_unsigned(&request.cwd)?;
    }
    let mut command = crate::git_binary::command();
    command.current_dir(&request.cwd).args([
        "--no-pager",
        "--no-replace-objects",
        "-c",
        "core.logAllRefUpdates=true",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
    ]);
    for (key, _) in std::env::vars_os().filter(|(key, _)| {
        let key = key.to_string_lossy();
        key.starts_with("GIT_")
            || cfg!(windows)
                && key
                    .get(..4)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("GIT_"))
    }) {
        command.env_remove(key);
    }
    command
        .env(
            "GIT_REFLOG_ACTION",
            transaction::reflog_message(&request.id),
        )
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_TRACE2_CONFIG_PARAMS", "")
        .env("GIT_TRACE2_ENV_VARS", "")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env(
            "PATH",
            std::env::join_paths(crate::codex::paths()).map_err(io::Error::other)?,
        );
    #[cfg(test)]
    command
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("SSH_AUTH_SOCK", request.cwd.join("test-agent.sock"))
        .env("GNUPGHOME", request.cwd.join("test-gnupg"));
    #[cfg(all(test, unix))]
    command.env("GIT_CONFIG_GLOBAL", "/dev/null");
    #[cfg(all(test, windows))]
    command.env("GIT_CONFIG_GLOBAL", "NUL");
    signer::prevent_prompts(&mut command, request.sign.is_some());
    #[cfg(unix)]
    let _signer = request
        .sign
        .as_ref()
        .map(|sign| sign.wrap(&mut command, &request.cwd))
        .transpose()?;
    command.args(["commit", "--only", "-F", "-"]);
    if request.sign.is_some() {
        command.arg("--gpg-sign");
    }
    command
        .arg("--")
        .args(request.paths.iter().map(|path| format!(":(literal){path}")));
    let head = git(&request.cwd, &["rev-parse", "--verify", "HEAD"], TIME);
    let branch = git(
        &request.cwd,
        &["symbolic-ref", "--quiet", "--no-recurse", "HEAD"],
        TIME,
    );
    if !head.is_ok_and(|head| text_line(&head).ok() == Some(&request.head))
        || !branch.is_ok_and(|branch| text_line(&branch).ok() == Some(&request.reference))
    {
        return Ok(Report {
            end: End::HeadChanged,
            ..Report::default()
        });
    }
    if stop.load(Ordering::Relaxed) {
        return Ok(Report {
            end: End::CanceledBeforeStart,
            ..Report::default()
        });
    }
    let message = format!("{}\n", request.message);
    #[cfg(windows)]
    let result = windows::run_git(command, message, stop, timeout, progress)?;
    #[cfg(unix)]
    let result = run_git(command, message, stop, timeout, progress)?;
    let signing_failed = (cfg!(windows) || request.sign.is_some())
        && (result.signing_failed
            || result
                .bytes
                .windows(15)
                .any(|part| part == b"failed to sign "));
    Ok(Report {
        end: result.end,
        hook: result.hook,
        signing_failed,
        output: safe_output(hook_output::strip(&result.bytes).as_bytes()),
        ..Report::default()
    })
}

struct GitResult {
    end: End,
    hook: Option<String>,
    signing_failed: bool,
    bytes: Vec<u8>,
}

#[cfg(unix)]
fn run_git(
    mut command: Command,
    message: String,
    stop: &AtomicBool,
    timeout: Duration,
    progress: impl Fn(Option<&str>) + Send + 'static,
) -> Result<GitResult, Fault> {
    let (trace_input, trace_output) = UnixStream::pair()?;
    let trace_fd = trace_output.as_raw_fd();
    command
        .env("GIT_TRACE2_EVENT", TRACE_FD.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // SAFETY: use only async-signal-safe syscalls. Git is the session and process group leader,
    // so tools inherit a group that can be ended together and have no controlling terminal.
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() == -1
                || libc::dup2(trace_fd, TRACE_FD) == -1
                || libc::fcntl(TRACE_FD, libc::F_SETFD, 0) == -1
            {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = command
        .spawn()
        .map_err(|err| Fault::said(Code::GitNotRun, err))?;
    drop(trace_output);
    feed(child.stdin.take().expect("piped Git input"), message);
    let out = capture(child.stdout.take().expect("piped Git output"));
    let err = capture(child.stderr.take().expect("piped Git errors"));
    let signing = Arc::new(Mutex::new(None));
    let trace = trace(trace_input, signing.clone(), progress);
    let end = supervise(&mut child, stop, timeout, &signing);
    let (hook, signing_failed) = trace
        .recv_timeout(Duration::from_millis(300))
        .unwrap_or_default();
    Ok(GitResult {
        end,
        hook,
        signing_failed,
        bytes: collect_output(out, err),
    })
}

fn feed(mut stdin: impl Write + Send + 'static, message: String) {
    thread::spawn(move || {
        let _ = stdin.write_all(message.as_bytes());
    });
}

fn collect_output(out: mpsc::Receiver<Vec<u8>>, err: mpsc::Receiver<Vec<u8>>) -> Vec<u8> {
    let mut bytes = err
        .recv_timeout(Duration::from_millis(300))
        .unwrap_or_default();
    let stdout = out
        .recv_timeout(Duration::from_millis(300))
        .unwrap_or_default();
    if !bytes.is_empty() && !stdout.is_empty() {
        bytes.push(b'\n');
    }
    bytes.extend(stdout);
    bytes
}

#[cfg(unix)]
fn supervise(
    child: &mut Child,
    stop: &AtomicBool,
    timeout: Duration,
    signing: &Mutex<Option<Instant>>,
) -> End {
    let deadline = Instant::now() + timeout;
    let pid = child.id() as libc::pid_t;
    let mut ending = None;
    loop {
        // Observe exit without reaping the leader, so the group ID cannot be reused before
        // we kill inherited background children, including ones that closed their stdio.
        let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                info.as_mut_ptr(),
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result == 0 {
            // SAFETY: waitid initialized the record (or left the zeroed no-event record).
            if unsafe { info.assume_init().si_pid() } != 0 {
                break;
            }
        } else if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            break;
        }
        if let Some((_, grace)) = ending {
            if Instant::now() >= grace {
                break;
            }
        } else {
            let end = if stop.load(Ordering::Relaxed) {
                Some(End::Canceled)
            } else if signing
                .lock()
                .ok()
                .and_then(|start| *start)
                .is_some_and(|start| start.elapsed() >= SIGNING_DEADLINE)
            {
                Some(End::SigningTimedOut)
            } else if Instant::now() >= deadline {
                Some(End::TimedOut)
            } else {
                None
            };
            if let Some(end) = end {
                // Give Git time to run its tempfile cleanup before enforcing the deadline.
                unsafe { libc::kill(-pid, libc::SIGTERM) };
                ending = Some((end, Instant::now() + Duration::from_millis(500)));
            }
        }
        thread::sleep(Duration::from_millis(15));
    }
    // SAFETY: this PID is still reserved for our session leader.
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    let succeeded = child.wait().is_ok_and(|status| status.success());
    ending.map_or(
        if succeeded {
            End::Success
        } else {
            End::Failure
        },
        |(end, _)| end,
    )
}

fn capture(mut pipe: impl Read + Send + 'static) -> mpsc::Receiver<Vec<u8>> {
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = (&mut pipe).take(CAPTURE as u64 + 1).read_to_end(&mut bytes);
        if bytes.len() > CAPTURE {
            bytes.truncate(CAPTURE);
            bytes.extend_from_slice("\n[…]\n".as_bytes());
        }
        let _ = send.send(bytes);
        let _ = io::copy(&mut pipe, &mut io::sink());
    });
    receive
}

#[derive(Default)]
struct TraceEvents {
    session: Option<String>,
    hook: Option<(u64, String)>,
    failed: Option<String>,
    #[cfg(unix)]
    signer: Option<u64>,
    signing_failed: bool,
}

impl TraceEvents {
    fn record(
        &mut self,
        line: &[u8],
        progress: &impl Fn(Option<&str>),
        #[cfg(unix)] signing: &Mutex<Option<Instant>>,
    ) {
        let Ok(event) = serde_json::from_slice::<serde_json::Value>(line) else {
            return;
        };
        let Some(sid) = event["sid"].as_str() else {
            return;
        };
        if sid != self.session.get_or_insert_with(|| sid.to_owned()).as_str() {
            return;
        }
        let Some(child) = event["child_id"].as_u64() else {
            return;
        };
        match event["event"].as_str() {
            Some("child_start")
                if event["hook_name"]
                    .as_str()
                    .is_some_and(|name| COMMIT_HOOKS.contains(&name)) =>
            {
                self.hook = event["hook_name"].as_str().map(|name| (child, name.into()));
                progress(self.hook.as_ref().map(|(_, name)| name.as_str()));
            }
            #[cfg(unix)]
            Some("child_start")
                if event["argv"][0]
                    .as_str()
                    .is_some_and(|path| path.ends_with("/mossband-signer")) =>
            {
                self.signer = Some(child);
                if let Ok(mut start) = signing.lock() {
                    *start = Some(Instant::now());
                }
            }
            Some("child_exit") => {
                let nonzero = event["code"].as_i64().is_some_and(|code| code != 0);
                if self.hook.as_ref().is_some_and(|(id, _)| *id == child) {
                    let active = self.hook.take();
                    if nonzero {
                        self.failed = active.map(|(_, name)| name);
                    }
                    progress(None);
                }
                #[cfg(unix)]
                if self.signer == Some(child) {
                    self.signing_failed |= nonzero;
                    if let Ok(mut start) = signing.lock() {
                        *start = None;
                    }
                }
            }
            _ => {}
        }
    }

    fn finish(self) -> (Option<String>, bool) {
        (
            self.failed.or_else(|| self.hook.map(|(_, name)| name)),
            self.signing_failed,
        )
    }
}

#[cfg(unix)]
fn trace(
    input: UnixStream,
    signing: Arc<Mutex<Option<Instant>>>,
    progress: impl Fn(Option<&str>) + Send + 'static,
) -> mpsc::Receiver<(Option<String>, bool)> {
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut reader = BufReader::new(input);
        let mut line = Vec::new();
        let mut events = TraceEvents::default();
        while (&mut reader)
            .take(TRACE_LINE_LIMIT as u64)
            .read_until(b'\n', &mut line)
            .is_ok_and(|size| size != 0)
        {
            if !line.ends_with(b"\n") {
                let _ = reader.skip_until(b'\n');
            }
            events.record(&line, &progress, &signing);
            line.clear();
        }
        let _ = send.send(events.finish());
    });
    receive
}

#[cfg(test)]
thread_local! {
    static TEST_DEADLINE: std::cell::Cell<Duration> = const { std::cell::Cell::new(DEADLINE) };
}

#[cfg(test)]
fn test_deadline() -> Duration {
    TEST_DEADLINE.with(std::cell::Cell::get)
}

#[cfg(test)]
pub(in crate::workspace::changes::commit) fn with_deadline<T>(
    time: Duration,
    run: impl FnOnce() -> T,
) -> T {
    let old = TEST_DEADLINE.replace(time);
    let result = run();
    TEST_DEADLINE.set(old);
    result
}

pub(super) fn safe_output(bytes: &[u8]) -> String {
    let mut output = String::new();
    let redacted = Redact::default().text(&String::from_utf8_lossy(bytes));
    for ch in redacted.chars() {
        if output.len() >= 12_000 {
            output.push_str("\n[…]");
            break;
        }
        if (ch.is_control() && !matches!(ch, '\n' | '\t'))
            || matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        {
            output.extend(ch.escape_default());
        } else {
            output.push(ch);
        }
    }
    output.trim_end().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{make_executable, sh_path};
    use crate::workspace::tests::{fixture_git, Fixture};

    fn fixture() -> (Fixture, Request) {
        let repo = Fixture::new(true);
        let head = git(&repo.repo, &["rev-parse", "--verify", "HEAD"], TIME).unwrap();
        let reference = git(&repo.repo, &["symbolic-ref", "HEAD"], TIME).unwrap();
        fs::write(repo.repo.join("readme.txt"), "reviewed\n").unwrap();
        let request = Request {
            cwd: repo.repo.clone(),
            worktree_id: String::new(),
            owner: std::process::id(),
            id: "00000000-0000-4000-8000-000000000005".into(),
            reference: text_line(&reference).unwrap().into(),
            head: text_line(&head).unwrap().into(),
            paths: vec!["readme.txt".into()],
            message: "reviewed change".into(),
            sign: None,
        };
        (repo, request)
    }

    #[test]
    fn native_launch_checks_a_switch_to_another_branch_at_the_same_commit() {
        let (repo, request) = fixture();
        fixture_git(&repo.repo, &["switch", "-c", "same-parent"]);
        let report = run_report(
            &request,
            &AtomicBool::new(false),
            Duration::from_secs(3),
            |_| {},
        );
        assert_eq!(report.fault().code, Code::CommitHeadChanged);
        let head = git(&repo.repo, &["rev-parse", "--verify", "HEAD"], TIME).unwrap();
        assert_eq!(text_line(&head).unwrap(), request.head);
    }

    #[test]
    fn cancellation_before_launch_is_definitive_even_if_the_branch_moved() {
        let (repo, request) = fixture();
        fixture_git(&repo.repo, &["switch", "-c", "same-parent"]);
        let report = run_report(
            &request,
            &AtomicBool::new(true),
            Duration::from_secs(3),
            |_| {},
        );
        assert!(report.never_started());
        assert_eq!(report.fault().code, Code::CommitCanceled);
    }

    #[test]
    fn windows_preflight_refuses_required_signing_before_the_helper_can_run() {
        let (repo, _) = fixture();
        fixture_git(&repo.repo, &["config", "commit.gpgsign", "false"]);
        signer::check_unsigned(&repo.repo).unwrap();
        fixture_git(&repo.repo, &["config", "commit.gpgsign", "yes"]);
        let fault = signer::check_unsigned(&repo.repo).unwrap_err();
        assert_eq!(fault.code, Code::CommitSigning);
        assert_eq!(
            signer::require_unsigned(true).unwrap_err().code,
            Code::CommitSigning
        );
    }

    #[test]
    fn enabling_signing_after_review_cannot_run_a_signer_or_move_head() {
        let (repo, request) = fixture();
        fixture_git(&repo.repo, &["config", "user.name", "Fixture"]);
        fixture_git(&repo.repo, &["config", "user.email", "fixture"]);
        let signer = repo.repo.join("unexpected-signer");
        fs::write(&signer, "#!/bin/sh\ntouch signer-started\n").unwrap();
        make_executable(&signer);
        fixture_git(&repo.repo, &["config", "gpg.program", &sh_path(&signer)]);
        fixture_git(&repo.repo, &["config", "commit.gpgsign", "true"]);
        let report = run_report(
            &request,
            &AtomicBool::new(false),
            Duration::from_secs(3),
            |_| {},
        );
        assert!(!report.successful());
        #[cfg(windows)]
        assert_eq!(report.fault().code, Code::CommitSigning);
        assert!(!repo.repo.join("signer-started").exists());
        let head = git(&repo.repo, &["rev-parse", "--verify", "HEAD"], TIME).unwrap();
        assert_eq!(text_line(&head).unwrap(), request.head);
    }

    /// A request whose commit runs `script` as its pre-commit hook.
    fn hooked_fixture(script: &str) -> (Fixture, Request) {
        let (repo, request) = fixture();
        // fixture_git supplies identity only to its own commands. The supervised Git
        // invocation uses the checkout config and runs with global Git config disabled.
        fixture_git(&repo.repo, &["config", "user.name", "Fixture"]);
        fixture_git(&repo.repo, &["config", "user.email", "fixture"]);
        let folder = repo.repo.join("slow-hooks");
        fs::create_dir(&folder).unwrap();
        fixture_git(&repo.repo, &["config", "core.hooksPath", "slow-hooks"]);
        let path = folder.join("pre-commit");
        fs::write(&path, script).unwrap();
        make_executable(&path);
        (repo, request)
    }

    #[test]
    fn native_timeout_lets_git_clean_its_index_lock() {
        assert_eq!(DEADLINE, Duration::from_secs(900));
        let (repo, request) = hooked_fixture("#!/bin/sh\ntouch started\nsleep 120\n");
        let report = run_report(
            &request,
            &AtomicBool::new(false),
            // Windows takes seconds to start a hook's shell.
            Duration::from_secs(if cfg!(windows) { 15 } else { 2 }),
            |_| {},
        );
        let fault = report.fault();
        assert_eq!(fault.code, Code::CommitRunTimeout, "{fault:?}");
        assert!(repo.repo.join("started").exists());
        assert!(!repo.repo.join(".git/index.lock").exists());
    }

    #[test]
    fn a_canceled_commit_leaves_the_repository_ready_for_the_next_one() {
        // The hook records the Windows numbers of its shell and of what the shell started.
        let (repo, request) = hooked_fixture(if cfg!(windows) {
            "#!/bin/sh\nsleep 120 &\nsleep 1\ncat /proc/$$/winpid /proc/$!/winpid > pids\ntouch started\nwait\n"
        } else {
            "#!/bin/sh\ntouch started\nsleep 120\n"
        });
        let stop = AtomicBool::new(false);
        let started = repo.repo.join("started");
        let report = thread::scope(|scope| {
            scope.spawn(|| {
                let limit = Instant::now() + Duration::from_secs(60);
                while !started.exists() && Instant::now() < limit {
                    thread::sleep(Duration::from_millis(20));
                }
                stop.store(true, Ordering::Relaxed);
            });
            run_report(&request, &stop, Duration::from_secs(90), |_| {})
        });
        assert!(started.exists());
        let fault = report.fault();
        assert_eq!(fault.code, Code::CommitCanceled, "{fault:?}");
        assert!(!repo.repo.join(".git/index.lock").exists());

        #[cfg(windows)]
        {
            let pids = fs::read_to_string(repo.repo.join("pids")).unwrap();
            let pids: Vec<u32> = pids
                .split_whitespace()
                .map(|pid| pid.parse().unwrap())
                .collect();
            assert_eq!(pids.len(), 2);
            for pid in pids {
                let process = windows::Owner::open(pid).unwrap();
                let limit = Instant::now() + Duration::from_secs(10);
                while !process.exited().unwrap() {
                    assert!(
                        Instant::now() < limit,
                        "the hook's process {pid} is still running"
                    );
                    thread::sleep(Duration::from_millis(20));
                }
            }
        }

        fs::remove_file(repo.repo.join("slow-hooks/pre-commit")).unwrap();
        let next = run_report(
            &request,
            &AtomicBool::new(false),
            Duration::from_secs(60),
            |_| {},
        );
        assert!(next.successful(), "{:?}", next.fault());
    }
}
