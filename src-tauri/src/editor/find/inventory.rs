use super::super::{allowed_name, preview};
use crate::{
    fault::{Code, Fault},
    held_folder::{self, Kind},
};
use std::{
    fs::File,
    io::{self, Read},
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

/// Without Git ignore rules, take only ordinary files from readable, same-volume directories.
pub(super) fn folder_paths(
    root: &File,
    limit: usize,
    deadline: Instant,
    current: &dyn Fn() -> bool,
) -> Result<(Vec<u8>, bool), Fault> {
    let mut scan = FolderScan {
        device: held_folder::identity(root)?.0,
        remaining: 25_000,
        bytes: Vec::new(),
        limit,
        limited: false,
        running: &|| current() && Instant::now() < deadline,
    };
    scan.visit(root, "", 0)?;
    Ok((scan.bytes, scan.limited))
}

struct FolderScan<'a> {
    device: u64,
    remaining: usize,
    bytes: Vec<u8>,
    limit: usize,
    limited: bool,
    running: &'a dyn Fn() -> bool,
}

impl FolderScan<'_> {
    fn visit(&mut self, folder: &File, prefix: &str, depth: usize) -> Result<(), Fault> {
        if depth == 32 {
            self.limited = true;
            return Ok(());
        }
        for entry in held_folder::names(folder)? {
            if self.remaining == 0 || !(self.running)() {
                self.limited = true;
                break;
            }
            self.remaining -= 1;
            let name = entry?;
            let Some(text) = name.to_str() else { continue };
            if !allowed_name(text) {
                continue;
            }
            let Ok(stat) = held_folder::stat(folder, text) else {
                continue;
            };
            if stat.identity.0 != self.device {
                continue;
            }
            let path = format!("{prefix}{text}");
            if path.len() > 4096 {
                self.limited = true;
                continue;
            }
            match stat.kind {
                Kind::Folder
                    if !text.eq_ignore_ascii_case("dist")
                        && !text.eq_ignore_ascii_case("build") =>
                {
                    if let Ok(child) = held_folder::open_folder(folder, text) {
                        if held_folder::identity(&child).is_ok_and(|child| child.0 == self.device)
                            && held_folder::kind(&child, ".git")
                                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
                        {
                            if self.visit(&child, &format!("{path}/"), depth + 1).is_err() {
                                self.limited = true;
                            }
                        }
                    }
                }
                Kind::File
                    if stat.links == 1 && stat.size <= preview::listing_limit(text) as u64 =>
                {
                    if self.bytes.len() + path.len() + 1 > self.limit {
                        self.remaining = 0;
                        self.limited = true;
                        break;
                    }
                    self.bytes.extend_from_slice(path.as_bytes());
                    self.bytes.push(0);
                }
                _ => (),
            }
        }
        Ok(())
    }
}

fn git_command(root: &Path, mode: &[&str]) -> Command {
    let mut command = crate::git_binary::command();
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

#[cfg(unix)]
fn nonblocking(pipe: &impl std::os::fd::AsFd) -> io::Result<()> {
    use std::os::fd::AsRawFd;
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
