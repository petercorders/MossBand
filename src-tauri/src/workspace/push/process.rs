use super::super::GIT;
use crate::fault::Code;
use std::{
    io::{Read, Write},
    os::unix::process::CommandExt,
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};

const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Job(Mutex<Active>);

#[derive(Default)]
struct Active {
    canceled: bool,
    pid: Option<u32>,
}

pub(super) struct Output {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl Job {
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
        let mut command = Command::new(GIT);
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
        #[cfg(test)]
        command
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("SSH_AUTH_SOCK");
        if trace_hook {
            command.env("GIT_TRACE2_EVENT", "2");
        }
        if !config.is_empty() {
            command.env("GIT_CONFIG_COUNT", config.len().to_string());
            for (index, (key, value)) in config.iter().enumerate() {
                command.env(format!("GIT_CONFIG_KEY_{index}"), key);
                command.env(format!("GIT_CONFIG_VALUE_{index}"), value);
            }
        }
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
        let result = self.wait(&mut child, timeout, input);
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
            receive(&stdout, &mut out)?;
            receive(&stderr, &mut err)?;
            if let (Some(status), Some(stdout), Some(stderr)) = (status, out.as_mut(), err.as_mut())
            {
                return Ok(Output {
                    status,
                    stdout: std::mem::take(stdout),
                    stderr: std::mem::take(stderr),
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
