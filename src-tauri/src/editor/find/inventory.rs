use crate::fault::{Code, Fault};
use std::{
    io::{self, Read},
    os::fd::{AsFd, AsRawFd},
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

struct Git(Child);

impl Drop for Git {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub(super) fn paths(
    root: &Path,
    limit: usize,
    deadline: Instant,
    current: &dyn Fn() -> bool,
) -> Result<(Vec<u8>, bool), Fault> {
    let stopped = || !current() || Instant::now() >= deadline;
    let (mut tracked, limited) = collect(git_command(root, &["--cached"]), limit, &stopped)?;
    if limited {
        return Ok((tracked, true));
    }
    let (untracked, limited) = collect(
        git_command(root, &["--others", "--exclude-standard"]),
        limit - tracked.len(),
        &stopped,
    )?;
    tracked.extend(untracked);
    Ok((tracked, limited))
}

fn git_command(root: &Path, mode: &[&str]) -> Command {
    let mut command = Command::new("/usr/bin/git");
    for (key, _) in std::env::vars_os().filter(|(key, _)| key.to_string_lossy().starts_with("GIT_"))
    {
        command.env_remove(key);
    }
    command
        .current_dir(root)
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "ls-files",
            "-z",
        ])
        .args(mode)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C");
    if let Some(parent) = root.parent() {
        command.env("GIT_CEILING_DIRECTORIES", parent);
    }
    command
}

fn collect(
    mut command: Command,
    limit: usize,
    stopped: &dyn Fn() -> bool,
) -> Result<(Vec<u8>, bool), Fault> {
    if stopped() {
        return Ok((vec![], true));
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut git = Git(command
        .spawn()
        .map_err(|error| Fault::said(Code::GitNotRun, error))?);
    let mut stdout = git.0.stdout.take().expect("piped stdout");
    let mut stderr = git.0.stderr.take().expect("piped stderr");
    nonblocking(&stdout)?;
    nonblocking(&stderr)?;
    let mut output = Vec::new();
    let mut chunk = [0; 16 * 1024];
    let mut eof = false;
    while !stopped() {
        // Git can succeed even if it could not read an ignore file. Its error output can
        // contain protected names, so fail with a generic error rather than forwarding it.
        if read(&mut stderr, &mut chunk[..1])?.is_some_and(|size| size > 0) {
            return Err(Code::GitUnreadable.into());
        }
        if eof {
            if let Some(status) = git.0.try_wait()? {
                if !status.success() || read(&mut stderr, &mut chunk[..1])? != Some(0) {
                    return Err(Code::GitUnreadable.into());
                }
                return Ok((output, false));
            }
        } else {
            let available = chunk.len().min(limit + 1 - output.len());
            match read(&mut stdout, &mut chunk[..available])? {
                Some(0) => eof = true,
                Some(size) => {
                    output.extend_from_slice(&chunk[..size]);
                    if output.len() > limit {
                        output.truncate(limit);
                        break;
                    }
                    continue;
                }
                None => (),
            }
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    if read(&mut stderr, &mut chunk[..1])?.is_some_and(|size| size > 0) {
        return Err(Code::GitUnreadable.into());
    }
    // The last write may have stopped in the middle of a path.
    output.truncate(
        output
            .iter()
            .rposition(|byte| *byte == 0)
            .map_or(0, |last| last + 1),
    );
    Ok((output, true))
}

fn nonblocking(pipe: &impl AsFd) -> io::Result<()> {
    let fd = pipe.as_fd().as_raw_fd();
    // SAFETY: the borrowed pipe is open. This changes only the status flags on its read end.
    if unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn read(pipe: &mut impl Read, output: &mut [u8]) -> io::Result<Option<usize>> {
    match pipe.read(output) {
        Ok(size) => Ok(Some(size)),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}
