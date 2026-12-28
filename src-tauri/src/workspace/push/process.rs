use super::super::GIT;
use crate::fault::Code;
use std::{
    io::{Read, Write},
    os::{
        fd::AsRawFd,
        unix::{net::UnixDatagram, process::CommandExt},
    },
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};

const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Job(Mutex<Active>, #[cfg(test)] Option<std::path::PathBuf>);

#[derive(Default)]
struct Active {
    canceled: bool,
    pid: Option<u32>,
}

pub(super) struct Output {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub hook_failed: bool,
}

struct HookTrace {
    location: tempfile::TempDir,
    events: UnixDatagram,
    session: Option<String>,
    hook: Option<u64>,
    failed: bool,
}

impl HookTrace {
    fn bind() -> std::io::Result<Self> {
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
            return Err(std::io::Error::last_os_error());
        }
        events.set_nonblocking(true)?;
        Ok(Self {
            location,
            events,
            session: None,
            hook: None,
            failed: false,
        })
    }

    fn target(&self) -> String {
        format!(
            "af_unix:dgram:{}",
            self.location.path().join("trace").display()
        )
    }

    fn receive(&mut self, limit: usize) {
        let mut bytes = [0; 16 * 1024];
        for _ in 0..limit {
            let Ok(length) = self.events.recv(&mut bytes) else {
                break;
            };
            let Ok(event) = serde_json::from_slice::<serde_json::Value>(&bytes[..length]) else {
                continue;
            };
            let Some(sid) = event["sid"].as_str() else {
                continue;
            };
            let session = self.session.get_or_insert_with(|| sid.to_owned());
            if sid != session.as_str() {
                continue;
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
        if let Some(pid) = active.pid {
            kill_group(pid);
        }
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
        #[cfg(not(test))]
        let executable = GIT;
        #[cfg(test)]
        let executable = self
            .1
            .clone()
            .or_else(|| std::env::var_os("MOSSBAND_TEST_REMOTE_GIT").map(Into::into))
            .unwrap_or_else(|| GIT.into());
        let mut command = Command::new(executable);
        command
            .current_dir(cwd)
            .args([
                "--no-replace-objects",
                "-c",
                "credential.interactive=false",
                "-c",
                "http.followRedirects=false",
            ])
            .args(args);
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("GIT_") {
                command.env_remove(key);
            }
        }
        command
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "/usr/bin/false")
            .env("GCM_INTERACTIVE", "Never")
            .env("SSH_ASKPASS", "/usr/bin/false")
            .env("SSH_ASKPASS_REQUIRE", "never")
            .env(
                "GIT_SSH_COMMAND",
                "/usr/bin/ssh -oBatchMode=yes -oStrictHostKeyChecking=yes",
            )
            .env("GIT_ALLOW_PROTOCOL", "file:git:ssh:http:https")
            .env("GIT_NO_LAZY_FETCH", "1")
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Ok(paths) = std::env::join_paths(crate::terminal::codex_paths()) {
            command.env("PATH", paths);
        }
        #[cfg(test)]
        command
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("SSH_AUTH_SOCK");
        // Trace goes to a datagram socket, so neither raw Git arguments nor nested Git
        // messages are written to disk or mixed with a hook's stdout and stderr.
        let trace = trace_hook.then(HookTrace::bind).and_then(Result::ok);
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

    pub fn read_prepared(&self, mut command: Command, timeout: Duration) -> Result<Output, Code> {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        self.run_command(command, timeout, None, None)
    }

    fn run_command(
        &self,
        mut command: Command,
        timeout: Duration,
        input: Option<Vec<u8>>,
        mut trace: Option<HookTrace>,
    ) -> Result<Output, Code> {
        // A session with no controlling terminal makes prompts non-interactive. The session
        // leader is also the process group we signal, including Git's transport and hooks.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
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
        let result = self.wait(&mut child, timeout, input, trace.as_mut());
        let mut active = self.0.lock().map_err(|_| Code::System)?;
        if result.is_err() {
            kill_group(child.id());
            let _ = child.wait();
        }
        active.pid = None;
        result
    }

    fn wait(
        &self,
        child: &mut Child,
        timeout: Duration,
        input: Option<Vec<u8>>,
        mut trace: Option<&mut HookTrace>,
    ) -> Result<Output, Code> {
        if let Some(input) = input {
            let mut stdin = child.stdin.take().ok_or(Code::GitUnreadable)?;
            thread::spawn(move || {
                let _ = stdin.write_all(&input);
            });
        }
        let stdout = capture(child.stdout.take().ok_or(Code::GitUnreadable)?);
        let stderr = capture(child.stderr.take().ok_or(Code::GitUnreadable)?);
        let deadline = Instant::now() + timeout;
        let (mut status, mut out, mut err) = (None, None, None);
        loop {
            if self.canceled() {
                return Err(Code::PushCanceled);
            }
            if status.is_none() {
                status = child.try_wait().map_err(|_| Code::GitUnreadable)?;
            }
            if let Some(trace) = &mut trace {
                trace.receive(1024);
            }
            receive(&stdout, &mut out)?;
            receive(&stderr, &mut err)?;
            if let (Some(status), Some(stdout), Some(stderr)) = (status, out.as_mut(), err.as_mut())
            {
                if let Some(trace) = &mut trace {
                    trace.receive(16_384);
                }
                return Ok(Output {
                    status,
                    stdout: std::mem::take(stdout),
                    stderr: std::mem::take(stderr),
                    hook_failed: trace.is_some_and(|trace| trace.failed),
                });
            }
            if Instant::now() >= deadline {
                return Err(Code::GitTimeout);
            }
            thread::sleep(Duration::from_millis(15));
        }
    }
}

fn kill_group(pid: u32) {
    // SAFETY: a spawned child has a session and process group of its own.
    unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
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
}
