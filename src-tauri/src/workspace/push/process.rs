use crate::fault::Code;
#[cfg(any(windows, test))]
use std::io::BufRead;
#[cfg(unix)]
use std::os::{
    fd::AsRawFd,
    unix::{net::UnixDatagram, process::CommandExt},
};
use std::{
    io::{self, Read, Write},
    path::Path,
    process::{Command, ExitStatus, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};

const LIMIT: usize = 4 * 1024 * 1024;
const TRACE_LINE_LIMIT: usize = 16 * 1024;
#[cfg(unix)]
const ASKPASS: &str = "/usr/bin/false";
#[cfg(windows)]
const ASKPASS: &str = "";

#[derive(Default)]
pub(super) struct Job(Mutex<Active>, #[cfg(test)] Option<std::path::PathBuf>);

#[derive(Default)]
struct Active {
    canceled: bool,
    #[cfg(unix)]
    pid: Option<u32>,
    #[cfg(windows)]
    child: Option<crate::child::Child>,
}

pub(super) struct Output {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub hook_failed: bool,
}

struct HookTrace {
    #[cfg(unix)]
    events: UnixDatagram,
    #[cfg(windows)]
    events: io::BufReader<std::fs::File>,
    #[cfg(windows)]
    lines: TraceLines,
    location: tempfile::TempDir,
    hook: HookEvents,
}

#[derive(Default)]
struct HookEvents {
    session: Option<String>,
    hook: Option<u64>,
    failed: bool,
}

impl HookTrace {
    #[cfg(unix)]
    fn bind() -> io::Result<Self> {
        let location = tempfile::Builder::new().prefix("mg-").tempdir()?;
        let events = UnixDatagram::bind(location.path().join("trace"))?;
        let capacity: libc::c_int = 1024 * 1024;
        // SAFETY: setsockopt copies a correctly sized integer from this stack slot.
        if unsafe {
            libc::setsockopt(
                events.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_RCVBUF,
                (&capacity as *const libc::c_int).cast(),
                std::mem::size_of_val(&capacity) as libc::socklen_t,
            )
        } == -1
        {
            return Err(io::Error::last_os_error());
        }
        events.set_nonblocking(true)?;
        Ok(Self {
            location,
            events,
            hook: HookEvents::default(),
        })
    }

    #[cfg(windows)]
    fn bind() -> io::Result<Self> {
        use crate::held_folder;
        let temp = std::env::temp_dir();
        if !temp.is_absolute() || !held_folder::is_private(&held_folder::open(&temp)?)? {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let location = tempfile::Builder::new().prefix("mg-").tempdir_in(temp)?;
        let events = std::fs::File::create_new(location.path().join("trace"))?;
        if !held_folder::is_private(&events)? {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(Self {
            events: io::BufReader::new(events),
            lines: TraceLines::default(),
            location,
            hook: HookEvents::default(),
        })
    }

    #[cfg(unix)]
    fn target(&self) -> String {
        format!(
            "af_unix:dgram:{}",
            self.location.path().join("trace").display()
        )
    }

    #[cfg(windows)]
    fn target(&self) -> std::path::PathBuf {
        self.location.path().join("trace")
    }

    #[cfg(unix)]
    fn receive(&mut self, limit: usize) {
        let mut bytes = [0; TRACE_LINE_LIMIT];
        for _ in 0..limit {
            let Ok(length) = self.events.recv(&mut bytes) else {
                break;
            };
            self.hook.record(&bytes[..length]);
        }
    }

    #[cfg(windows)]
    fn receive(&mut self, limit: usize) {
        let _ = self
            .lines
            .receive(&mut self.events, limit, |line| self.hook.record(line));
    }
}

impl HookEvents {
    fn record(&mut self, bytes: &[u8]) {
        let Ok(event) = serde_json::from_slice::<serde_json::Value>(bytes) else {
            return;
        };
        let Some(sid) = event["sid"].as_str() else {
            return;
        };
        let session = self.session.get_or_insert_with(|| sid.to_owned());
        if sid != session.as_str() {
            return;
        }
        match event["event"].as_str() {
            Some("child_start") if event["hook_name"] == "pre-push" => {
                self.hook = event["child_id"].as_u64();
            }
            Some("child_exit")
                if self.hook.is_some() && self.hook == event["child_id"].as_u64() =>
            {
                self.failed = event["code"].as_i64().is_some_and(|code| code != 0);
            }
            _ => {}
        }
    }
}

#[cfg(any(windows, test))]
#[derive(Default)]
struct TraceLines {
    pending: Vec<u8>,
    oversized: bool,
}

#[cfg(any(windows, test))]
impl TraceLines {
    fn receive(
        &mut self,
        input: &mut impl BufRead,
        limit: usize,
        mut event: impl FnMut(&[u8]),
    ) -> io::Result<()> {
        for _ in 0..limit {
            let bytes = input.fill_buf()?;
            if bytes.is_empty() {
                break;
            }
            let newline = bytes.iter().position(|&byte| byte == b'\n');
            let count = newline.map_or(bytes.len(), |end| end + 1);
            if !self.oversized {
                if self.pending.len() + count <= TRACE_LINE_LIMIT {
                    self.pending.extend_from_slice(&bytes[..count]);
                } else {
                    self.oversized = true;
                }
            }
            input.consume(count);
            if newline.is_some() {
                if !self.oversized {
                    event(&self.pending);
                }
                self.pending.clear();
                self.oversized = false;
            }
        }
        Ok(())
    }
}

impl Job {
    #[cfg(test)]
    pub(super) fn with_git(path: std::path::PathBuf) -> Self {
        Self(Mutex::default(), Some(path))
    }

    pub fn seal<T>(&self, launch: impl FnOnce() -> Result<T, Code>) -> Result<T, Code> {
        let active = self.0.lock().map_err(|_| Code::System)?;
        if active.canceled {
            return Err(Code::PushCanceled);
        }
        launch()
    }

    pub fn cancel(&self) {
        let mut active = self.0.lock().unwrap_or_else(|error| error.into_inner());
        active.canceled = true;
        #[cfg(unix)]
        if let Some(pid) = active.pid {
            kill_group(pid);
        }
        #[cfg(windows)]
        drop(active.child.take());
    }

    pub fn canceled(&self) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .canceled
    }

    pub fn run(
        &self,
        cwd: &Path,
        args: &[&str],
        timeout: Duration,
        input: Option<Vec<u8>>,
        trace_hook: bool,
    ) -> Result<Output, Code> {
        self.configured(cwd, args, timeout, input, trace_hook, &[])
    }

    pub fn configured(
        &self,
        cwd: &Path,
        args: &[&str],
        timeout: Duration,
        input: Option<Vec<u8>>,
        trace_hook: bool,
        config: &[(String, String)],
    ) -> Result<Output, Code> {
        #[cfg(windows)]
        if !can_run_in_job(args) {
            return Err(Code::GitNotRun);
        }
        let mut command = crate::git_binary::command();
        #[cfg(test)]
        if let Some(executable) = self
            .1
            .clone()
            .or_else(|| std::env::var_os("MOSSBAND_TEST_REMOTE_GIT").map(Into::into))
        {
            command = Command::new(executable);
        }
        command.current_dir(cwd).args([
            "--no-replace-objects",
            "-c",
            "credential.interactive=false",
            "-c",
            "http.followRedirects=false",
        ]);
        #[cfg(windows)]
        command.args(["-c", "core.askPass="]);
        command.args(args);
        for (key, _) in std::env::vars_os() {
            if git_env_key(&key) {
                command.env_remove(key);
            }
        }
        command
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", ASKPASS)
            .env("GCM_INTERACTIVE", "Never")
            .env("SSH_ASKPASS", ASKPASS)
            .env("SSH_ASKPASS_REQUIRE", "never")
            .env(
                "GIT_SSH_COMMAND",
                "/usr/bin/ssh -oBatchMode=yes -oStrictHostKeyChecking=yes",
            )
            .env("GIT_ALLOW_PROTOCOL", "file:git:ssh:http:https")
            .env("GIT_NO_LAZY_FETCH", "1");
        // These settings cover Git, OpenSSH and stock GCM. Configured hooks and custom helpers
        // are trusted programs and can open their own windows.
        #[cfg(windows)]
        command
            .env("GIT_SSH_VARIANT", "ssh")
            .env("GCM_GUI_PROMPT", "0")
            .env("GIT_TRACE2_EVENT", "0");
        if let Ok(paths) = std::env::join_paths(crate::codex::paths()) {
            command.env("PATH", paths);
        }
        #[cfg(test)]
        command
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("SSH_AUTH_SOCK");
        // Trace goes to a datagram socket, so neither raw Git arguments nor nested Git
        // messages are written to disk or mixed with a hook's stdout and stderr.
        #[cfg(unix)]
        let trace = trace_hook.then(HookTrace::bind).and_then(Result::ok);
        // Trace2 on Git for Windows appends to an absolute path. Refuse to expose the trace if
        // a private file cannot be created.
        #[cfg(windows)]
        let trace = trace_hook
            .then(HookTrace::bind)
            .transpose()
            .map_err(|_| Code::GitNotRun)?;
        if let Some(trace) = &trace {
            command.env("GIT_TRACE2_EVENT", trace.target());
        }
        if !config.is_empty() {
            command.env("GIT_CONFIG_COUNT", config.len().to_string());
            for (index, (key, value)) in config.iter().enumerate() {
                command.env(format!("GIT_CONFIG_KEY_{index}"), key);
                command.env(format!("GIT_CONFIG_VALUE_{index}"), value);
            }
        }
        self.run_command(command, timeout, input, trace)
    }

    #[cfg(windows)]
    pub(super) fn record_tracking(
        &self,
        cwd: &Path,
        reference: &str,
        tip: &str,
        old: &str,
    ) -> Result<(), Code> {
        if !reference.starts_with("refs/remotes/") || !super::oid(tip) || !super::oid(old) {
            return Err(Code::PushUnavailable);
        }
        let mut command = windows_ref_command(self, cwd)?;
        command.args([
            "-c",
            "core.filesRefLockTimeout=1000",
            "-c",
            "core.packedRefsTimeout=1000",
            "update-ref",
            "--no-deref",
            reference,
            tip,
            old,
        ]);
        // Git writes through its own ref lock and renames it atomically. Let it finish or
        // abort even if the app closes, so it can remove the temporary lock in either case.
        let mut child = self.seal(|| spawn_detached(command).map_err(|_| Code::GitNotRun))?;
        if !child.wait().map_err(|_| Code::GitUnreadable)?.success() {
            return Err(Code::PushUnavailable);
        }
        Ok(())
    }

    pub fn read_prepared(&self, command: Command, timeout: Duration) -> Result<Output, Code> {
        self.run_command(command, timeout, None, None)
    }

    #[cfg(unix)]
    fn run_command(
        &self,
        mut command: Command,
        timeout: Duration,
        input: Option<Vec<u8>>,
        mut trace: Option<HookTrace>,
    ) -> Result<Output, Code> {
        command
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // A session with no controlling terminal makes prompts non-interactive. The session
        // leader is also the process group we signal, including Git's transport and hooks.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = {
            let mut active = self.0.lock().map_err(|_| Code::System)?;
            if active.canceled {
                return Err(Code::PushCanceled);
            }
            let child = command.spawn().map_err(|_| Code::GitNotRun)?;
            active.pid = Some(child.id());
            child
        };
        let result = (|| {
            let stdin = input
                .map(|bytes| Ok((child.stdin.take().ok_or(Code::GitUnreadable)?, bytes)))
                .transpose()?;
            let stdout = child.stdout.take().ok_or(Code::GitUnreadable)?;
            let stderr = child.stderr.take().ok_or(Code::GitUnreadable)?;
            self.wait(
                || child.try_wait().map_err(|_| Code::GitUnreadable),
                timeout,
                Capture::start(stdin, stdout, stderr),
                trace.as_mut(),
            )
        })();
        let mut active = self.0.lock().map_err(|_| Code::System)?;
        if result.is_err() {
            kill_group(child.id());
            let _ = child.wait();
        }
        active.pid = None;
        result
    }

    #[cfg(windows)]
    fn run_command(
        &self,
        mut command: Command,
        timeout: Duration,
        input: Option<Vec<u8>>,
        mut trace: Option<HookTrace>,
    ) -> Result<Output, Code> {
        let (stdout, out) = io::pipe().map_err(|_| Code::GitNotRun)?;
        let (stderr, err) = io::pipe().map_err(|_| Code::GitNotRun)?;
        let stdin = if let Some(bytes) = input {
            let (reader, writer) = io::pipe().map_err(|_| Code::GitNotRun)?;
            command.stdin(reader);
            Some((writer, bytes))
        } else {
            command.stdin(Stdio::null());
            None
        };
        command.stdout(out).stderr(err);
        let capture = {
            let mut active = self.0.lock().map_err(|_| Code::System)?;
            if active.canceled {
                return Err(Code::PushCanceled);
            }
            if active.child.is_some() {
                return Err(Code::System);
            }
            let capture = Capture::start(stdin, stdout, stderr);
            // The launcher adds Git to the job before running it and closes the job on drop.
            active.child = Some(crate::child::spawn(&mut command).map_err(|_| Code::GitNotRun)?);
            capture
        };
        // Close our copies of the child's pipe ends before waiting for EOF.
        drop(command);
        let result = self.wait(
            || {
                let mut active = self.0.lock().map_err(|_| Code::System)?;
                active
                    .child
                    .as_mut()
                    .ok_or(Code::PushCanceled)?
                    // wait_timeout treats zero as an expired deadline before checking the child.
                    .wait_timeout(Duration::from_millis(1))
                    .map_err(|_| Code::GitUnreadable)
            },
            timeout,
            capture,
            trace.as_mut(),
        );
        let mut active = self.0.lock().unwrap_or_else(|error| error.into_inner());
        drop(active.child.take());
        if active.canceled {
            return Err(Code::PushCanceled);
        }
        result
    }

    fn wait(
        &self,
        mut poll_status: impl FnMut() -> Result<Option<ExitStatus>, Code>,
        timeout: Duration,
        capture: Capture,
        mut trace: Option<&mut HookTrace>,
    ) -> Result<Output, Code> {
        let deadline = Instant::now() + timeout;
        let (mut status, mut out, mut err) = (None, None, None);
        loop {
            if self.canceled() {
                return Err(Code::PushCanceled);
            }
            if status.is_none() {
                status = poll_status()?;
            }
            if let Some(trace) = &mut trace {
                trace.receive(1024);
            }
            receive(&capture.stdout, &mut out)?;
            receive(&capture.stderr, &mut err)?;
            if let (Some(status), Some(stdout), Some(stderr)) = (status, out.as_mut(), err.as_mut())
            {
                if let Some(trace) = &mut trace {
                    trace.receive(16_384);
                }
                return Ok(Output {
                    status,
                    stdout: std::mem::take(stdout),
                    stderr: std::mem::take(stderr),
                    hook_failed: trace.is_some_and(|trace| trace.hook.failed),
                });
            }
            if Instant::now() >= deadline {
                return Err(Code::GitTimeout);
            }
            thread::sleep(Duration::from_millis(15));
        }
    }
}

pub(super) fn git_env_key(key: &std::ffi::OsStr) -> bool {
    let name = key.to_string_lossy();
    #[cfg(windows)]
    {
        name.get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("GIT_"))
    }
    #[cfg(unix)]
    {
        name.starts_with("GIT_")
    }
}

#[cfg(windows)]
pub(super) fn spawn_detached(mut command: Command) -> io::Result<std::process::Child> {
    use std::os::windows::{io::AsRawHandle, process::CommandExt};
    use windows_sys::Win32::{
        System::JobObjects::IsProcessInJob,
        System::Threading::{CREATE_BREAKAWAY_FROM_JOB, CREATE_SUSPENDED, DETACHED_PROCESS},
    };
    let flags = CREATE_SUSPENDED | DETACHED_PROCESS;
    let mut child = match command
        .creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
    {
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            // A job that allows silent breakaway can also release a child without the flag.
            command.creation_flags(flags).spawn()?
        }
        spawned => spawned?,
    };
    let mut in_job = 0;
    // SAFETY: the child handle is live and the result is written into this stack slot.
    let checked =
        unsafe { IsProcessInJob(child.as_raw_handle(), std::ptr::null_mut(), &mut in_job) };
    let result = if checked == 0 {
        Err(io::Error::last_os_error())
    } else if in_job != 0 {
        Err(io::ErrorKind::PermissionDenied.into())
    } else {
        crate::child::resume(child.id())
    };
    if let Err(error) = result {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

#[cfg(windows)]
pub(super) fn windows_ref_command(job: &Job, cwd: &Path) -> Result<Command, Code> {
    // Starting a Git for Windows wrapper would give the wrapper the pull lease instead
    // of the process that holds the ref locks.
    let git = crate::git_binary::path().ok_or(Code::GitNotRun)?;
    let bin = git.parent().ok_or(Code::GitNotRun)?;
    let root = bin.parent().ok_or(Code::GitNotRun)?;
    let named = |path: &Path, name: &str| {
        path.file_name()
            .and_then(|part| part.to_str())
            .is_some_and(|part| part.eq_ignore_ascii_case(name))
    };
    let layouts = ["mingw64", "clangarm64", "mingw32"];
    let git = if named(bin, "bin") && layouts.iter().any(|name| named(root, name)) {
        git
    } else if named(bin, "cmd") || named(bin, "bin") {
        layouts
            .iter()
            .map(|layout| root.join(layout).join("bin").join("git.exe"))
            .find(|path| path.is_file())
            .ok_or(Code::GitNotRun)?
    } else {
        return Err(Code::GitNotRun);
    };
    // The executable is a regular file, so Git cannot find any hook beneath it.
    let mut hooks = std::ffi::OsString::from("core.hooksPath=");
    hooks.push(std::path::absolute(&git).map_err(|_| Code::GitNotRun)?);
    let prepared = || {
        let mut command = Command::new(&git);
        command
            .current_dir(cwd)
            .args(["--no-replace-objects", "-c"])
            .arg(&hooks)
            .args([
                "-c",
                "hook.reference-transaction.enabled=false",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.fsync=reference",
                "-c",
                "core.fsyncMethod=fsync",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for (key, _) in std::env::vars_os().filter(|(key, _)| git_env_key(key)) {
            command.env_remove(key);
        }
        command
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "");
        #[cfg(test)]
        command
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1");
        command
    };
    let mut probe = prepared();
    // Git introduced configured hooks before it added a switch to disable a whole event.
    // Prove the override works before letting this Git update refs outside the app job.
    probe.args([
        "-c",
        "hook.mossband-probe.event=",
        "-c",
        "hook.mossband-probe.event=reference-transaction",
        "-c",
        "hook.mossband-probe.command=false",
        "-c",
        "hook.mossband-probe.enabled=true",
        "hook",
        "list",
        "-z",
        "reference-transaction",
    ]);
    let output = job.read_prepared(probe, super::LOCAL)?;
    let disabled = if output.status.success() {
        output.stdout.strip_suffix(b"\0").is_some_and(|listed| {
            listed
                .split(|byte| *byte == 0)
                .any(|hook| hook == b"event-disabled\tmossband-probe")
        })
    } else {
        output.stdout.is_empty() && (output.status.code() == Some(1) || output.legacy_hook_list())
    };
    if !disabled {
        return Err(Code::GitNotRun);
    }
    // Before `hook list` (usage status 129), Git could only run hooks from the directory.
    Ok(prepared())
}

#[cfg(any(windows, test))]
fn can_run_in_job(mut args: &[&str]) -> bool {
    // A standalone ref update needs a different launcher so it can finish if the app exits.
    while let ["-c", _, rest @ ..] = args {
        args = rest;
    }
    args.first() != Some(&"update-ref")
}

#[cfg(unix)]
fn kill_group(pid: u32) {
    // SAFETY: a spawned child has a session and process group of its own.
    unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
}

struct Capture {
    stdout: mpsc::Receiver<Result<Vec<u8>, Code>>,
    stderr: mpsc::Receiver<Result<Vec<u8>, Code>>,
}

impl Capture {
    fn start(
        stdin: Option<(impl Write + Send + 'static, Vec<u8>)>,
        stdout: impl Read + Send + 'static,
        stderr: impl Read + Send + 'static,
    ) -> Self {
        if let Some((mut pipe, input)) = stdin {
            thread::spawn(move || {
                let _ = pipe.write_all(&input);
            });
        }
        Self {
            stdout: capture(stdout),
            stderr: capture(stderr),
        }
    }
}

fn capture(mut pipe: impl Read + Send + 'static) -> mpsc::Receiver<Result<Vec<u8>, Code>> {
    let (send, recv) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let result = (|| {
            let mut bytes = Vec::new();
            (&mut pipe)
                .take((LIMIT + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|_| Code::GitUnreadable)?;
            // Drain the pipe even when truncated, so large hook output cannot change the outcome.
            std::io::copy(&mut pipe, &mut std::io::sink()).map_err(|_| Code::GitUnreadable)?;
            Ok(bytes)
        })();
        let _ = send.send(result);
    });
    recv
}

fn receive(
    pipe: &mpsc::Receiver<Result<Vec<u8>, Code>>,
    collected: &mut Option<Vec<u8>>,
) -> Result<(), Code> {
    if collected.is_none() {
        match pipe.try_recv() {
            Ok(result) => *collected = Some(result?),
            Err(mpsc::TryRecvError::Empty) => {}
            Err(mpsc::TryRecvError::Disconnected) => return Err(Code::GitUnreadable),
        }
    }
    Ok(())
}

impl Output {
    pub fn readable(self) -> Result<Vec<u8>, Code> {
        if self.stdout.len() > LIMIT {
            return Err(Code::GitListTooLarge);
        }
        Ok(self.stdout)
    }

    #[cfg(windows)]
    pub(super) fn legacy_hook_list(&self) -> bool {
        self.status.code() == Some(129)
            && self.stdout.is_empty()
            && self.stderr.starts_with(b"error: unknown subcommand: ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs::OpenOptions, io::BufReader};

    #[test]
    fn the_windows_job_refuses_standalone_ref_updates() {
        assert!(!can_run_in_job(&["update-ref", "refs/remotes/origin/main"]));
        assert!(!can_run_in_job(&["-c", "core.hooksPath=off", "update-ref"]));
        assert!(can_run_in_job(&["-c", "push.pushOption=", "push"]));
        assert!(can_run_in_job(&["fetch", "--", "update-ref"]));
    }

    #[cfg(windows)]
    #[test]
    fn windows_tracking_update_compares_the_old_value_and_refuses_other_namespaces() {
        use crate::workspace::tests::{fixture_git, Fixture};
        let fixture = Fixture::new(true);
        let cwd = &fixture.repo;
        let job = Job::default();
        let reference = "refs/remotes/origin/main";
        let old = super::super::head(&job, cwd).unwrap().unwrap();
        let absent = "0".repeat(old.len());
        job.record_tracking(cwd, reference, &old, &absent).unwrap();
        fixture_git(
            cwd,
            &["commit", "--allow-empty", "-qm", "new", "--no-gpg-sign"],
        );
        let tip = super::super::head(&job, cwd).unwrap().unwrap();
        assert_eq!(
            job.record_tracking(cwd, reference, &tip, &absent),
            Err(Code::PushUnavailable)
        );
        assert_eq!(
            job.record_tracking(cwd, "refs/heads/main", &old, &tip),
            Err(Code::PushUnavailable)
        );
        job.record_tracking(cwd, reference, &tip, &old).unwrap();
        let tracked =
            super::super::local_optional(&job, cwd, &["show-ref", "--verify", "--hash", reference])
                .unwrap();
        assert_eq!(tracked, Some(tip));
        assert!(!cwd.join(".git/refs/remotes/origin/main.lock").exists());
    }

    #[test]
    fn growing_trace_keeps_partial_json_and_ignores_nested_git() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("trace");
        let mut writer = OpenOptions::new()
            .create_new(true)
            .append(true)
            .open(&path)
            .unwrap();
        let mut reader = BufReader::new(std::fs::File::open(path).unwrap());
        let mut lines = TraceLines::default();
        let mut hook = HookEvents::default();
        writer
            .write_all(b"{\"event\":\"child_start\",\"sid\":\"top\",\"hook_name\":\"pre-push\",\"child_id\":")
            .unwrap();
        lines
            .receive(&mut reader, 32, |line| hook.record(line))
            .unwrap();
        assert_eq!(hook.hook, None);

        writer
            .write_all(
                b"7}\n{\"event\":\"child_exit\",\"sid\":\"nested\",\"child_id\":7,\"code\":1}\n",
            )
            .unwrap();
        lines
            .receive(&mut reader, 32, |line| hook.record(line))
            .unwrap();
        assert_eq!(hook.hook, Some(7));
        assert!(!hook.failed);

        writer
            .write_all(b"{\"event\":\"child_exit\",\"sid\":\"top\",\"child_id\":7,\"code\":1}")
            .unwrap();
        lines
            .receive(&mut reader, 32, |line| hook.record(line))
            .unwrap();
        assert!(!hook.failed);
        writer.write_all(b"\n").unwrap();
        lines
            .receive(&mut reader, 32, |line| hook.record(line))
            .unwrap();
        assert!(hook.failed);
    }

    #[test]
    fn oversized_trace_line_is_discarded_and_the_next_line_is_read() {
        let mut bytes = vec![b' '; TRACE_LINE_LIMIT + 1];
        bytes.extend_from_slice(b"{}\n{\"next\":true}\n");
        let mut reader = BufReader::with_capacity(TRACE_LINE_LIMIT / 2, bytes.as_slice());
        let mut lines = TraceLines::default();
        let mut events = Vec::new();
        lines
            .receive(&mut reader, 1, |line| events.push(line.to_vec()))
            .unwrap();
        assert!(events.is_empty());
        lines
            .receive(&mut reader, 32, |line| events.push(line.to_vec()))
            .unwrap();
        assert_eq!(events, [b"{\"next\":true}\n".to_vec()]);
    }
}
