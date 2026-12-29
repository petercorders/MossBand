//! What the first screen can tell before anything is registered: whether Git and the session CLIs answer.
//! It reads versions only. It does not sign in, install or change anything.

use crate::fault::{Code, Fault};
use serde::Serialize;
use std::{
    io::{Read, Seek},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use wait_timeout::ChildExt;

const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", content = "detail", rename_all = "lowercase")]
pub enum Tool {
    /// The first line the program answered with.
    Ready(String),
    Missing,
    /// It is there and did not answer: what it said, or that it took too long.
    Broken(Fault),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    pub git: Tool,
    pub codex: Tool,
    pub claude_code: Tool,
}

pub fn git() -> Tool {
    #[cfg(target_os = "macos")]
    {
        // Without the developer tools /usr/bin/git opens an installer of its own. Asking first keeps
        // that window from appearing before the card has said what it is.
        let tools = Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if tools.is_ok_and(|status| !status.success()) {
            return Tool::Missing;
        }
    }
    #[cfg(target_os = "linux")]
    if !Path::new("/usr/bin/git").is_file() {
        return Tool::Missing;
    }
    let mut command = Command::new("/usr/bin/git");
    command.arg("--version").env("LC_ALL", "C");
    version(command, TIMEOUT)
}

/// `paths` are the folders a session looks in, so the card and the start button agree.
pub fn cli(executable: Option<PathBuf>, paths: &[PathBuf]) -> Tool {
    let Some(executable) = executable else {
        return Tool::Missing;
    };
    let mut command = Command::new(executable);
    command.arg("--version");
    match std::env::join_paths(paths) {
        Ok(path) => command.env("PATH", path),
        Err(error) => return Tool::Broken(Fault::said(Code::ToolFailed, error)),
    };
    version(command, TIMEOUT)
}

fn version(mut command: Command, timeout: Duration) -> Tool {
    // Files, not pipes: a program left behind by the one we ran cannot keep the reading open.
    let output = tempfile::tempfile().and_then(|out| Ok((out, tempfile::tempfile()?)));
    let (mut out, mut error) = match output {
        Ok(files) => files,
        Err(error) => return Tool::Broken(Fault::said(Code::ToolFailed, error)),
    };
    let (Ok(out_copy), Ok(error_copy)) = (out.try_clone(), error.try_clone()) else {
        return Tool::Broken(Code::ToolFailed.into());
    };
    let child = command
        .current_dir(Path::new("/"))
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(out_copy)
        .stderr(error_copy)
        .spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(error) => return Tool::Broken(Fault::said(Code::ToolFailed, error)),
    };
    let Ok(Some(status)) = child.wait_timeout(timeout) else {
        // SAFETY: this child leads its own process group and hasn't been reaped.
        unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
        let _ = child.wait();
        return Tool::Broken(Code::ToolTimeout.into());
    };
    let first_line = |file: &mut std::fs::File| {
        let mut bytes = Vec::new();
        let _ = file
            .rewind()
            .and_then(|()| file.take(400).read_to_end(&mut bytes));
        String::from_utf8_lossy(&bytes)
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_owned)
    };
    match (status.success(), first_line(&mut out)) {
        (true, Some(line)) => Tool::Ready(line),
        _ => Tool::Broken(Fault::said(
            Code::ToolFailed,
            first_line(&mut error).unwrap_or_else(|| format!("{status}")),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt};

    fn program(body: &str) -> (tempfile::TempDir, PathBuf) {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("codex");
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        (folder, path)
    }

    fn ask(body: &str) -> Tool {
        let (folder, path) = program(body);
        cli(Some(path), &[folder.path().to_path_buf()])
    }

    #[test]
    fn nothing_to_run_is_missing() {
        assert_eq!(cli(None, &[]), Tool::Missing);
    }

    #[test]
    fn the_first_line_is_the_version() {
        assert_eq!(
            ask("echo; echo 'codex-cli 9.8.7'; echo more"),
            Tool::Ready("codex-cli 9.8.7".into())
        );
    }

    #[test]
    fn a_failure_keeps_what_the_program_said() {
        assert_eq!(
            ask("echo 'env: node: No such file or directory' >&2; exit 127"),
            Tool::Broken(Fault::said(
                Code::ToolFailed,
                "env: node: No such file or directory"
            ))
        );
    }

    #[test]
    fn a_failing_program_is_not_ready_whatever_it_printed() {
        assert!(matches!(
            ask("echo 'codex-cli 9.8.7'; exit 1"),
            Tool::Broken(_)
        ));
    }

    #[test]
    fn an_answer_without_a_line_is_not_ready() {
        assert!(matches!(ask("exit 0"), Tool::Broken(_)));
    }

    #[test]
    fn a_program_that_never_answers_is_given_up_on() {
        let (_folder, path) = program("sleep 30");
        let started = std::time::Instant::now();
        let answer = version(Command::new(path), Duration::from_millis(200));
        assert!(matches!(answer, Tool::Broken(_)), "{answer:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn its_own_search_path_is_passed_on() {
        let (folder, path) = program("echo \"$PATH\"");
        assert_eq!(
            cli(Some(path), &[folder.path().to_path_buf()]),
            Tool::Ready(folder.path().display().to_string())
        );
    }
}
