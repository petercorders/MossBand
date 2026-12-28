//! Codex CLI arguments and the signals its interactive session emits.

use crate::{
    attention::{Composer, Kind},
    conversation::{self, Thread},
    fault::{Code, Fault},
    setup,
};
use portable_pty::CommandBuilder;
use std::{
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

pub(crate) mod hook;

/// Probe the same executable the start button would use.
pub fn readiness() -> setup::Tool {
    let paths = paths();
    setup::codex(executable(&paths), &paths)
}

pub(crate) fn home() -> Option<PathBuf> {
    let set = std::env::var_os("CODEX_HOME").filter(|path| !path.is_empty());
    set.map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".codex")))
}

pub(crate) fn paths() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut paths: Vec<_> = std::env::var_os("PATH")
        .iter()
        .flat_map(std::env::split_paths)
        .filter(|path| path.is_absolute())
        .collect();
    paths.extend(home.iter().flat_map(|home| {
        [
            home.join(".local/bin"),
            home.join(".codex/bin"),
            home.join(".volta/bin"),
        ]
    }));
    paths.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    paths
}

pub(crate) fn executable(paths: &[PathBuf]) -> Option<PathBuf> {
    paths
        .iter()
        .filter(|path| path.is_absolute())
        .find_map(|path| {
            let executable = path.join("codex");
            let metadata = executable.metadata().ok()?;
            (metadata.is_file() && metadata.permissions().mode() & 0o111 != 0).then_some(executable)
        })
}

pub fn command(
    cwd: &Path,
    paths: &[PathBuf],
    home: Option<&Path>,
    thread: Option<Thread>,
) -> Result<CommandBuilder, Fault> {
    if thread.is_some_and(|thread| home.is_some_and(|home| conversation::in_use(home, thread))) {
        return Err(Code::ConversationInUse.into());
    }
    let executable = executable(paths).ok_or(Code::CodexMissing)?;
    let mut command = CommandBuilder::new(executable);
    if let Some(thread) = thread {
        command.arg("resume");
        command.arg(thread.to_string());
    }
    command.arg("--cd");
    command.arg(cwd);
    command.env(
        "PATH",
        std::env::join_paths(paths).map_err(|error| Fault::said(Code::Terminal, error))?,
    );
    Ok(command)
}

/// Append the TUI's single positional prompt after the activity hook options.
pub fn initial_prompt(command: &mut CommandBuilder, text: &str) {
    command.arg("--");
    command.arg(text);
}

pub fn is_parent_session_var(key: &str) -> bool {
    matches!(
        key,
        "CODEX_CI" | "CODEX_SESSION_ID" | "CODEX_THREAD_ID" | "CODEX_TOOL_CALL_ID"
    )
}

pub enum Status<'a> {
    Root {
        ready: bool,
        composer: Composer,
        waiting: Option<Kind>,
    },
    Secondary {
        id: &'a str,
        active: bool,
    },
}

/// Interpret OSC 7501 after the PTY reader has framed a complete sequence.
pub fn status(command: &[u8]) -> Option<Status<'_>> {
    let pairs = std::str::from_utf8(command).ok()?.strip_prefix("7501;")?;
    let (mut state, mut kind, mut app, mut child) = ("", "", "", None);
    for (key, value) in pairs.split(':').filter_map(|pair| pair.split_once('=')) {
        match key.trim() {
            "state" => state = value.trim(),
            "kind" => kind = value.trim(),
            "app" => app = value.trim(),
            "id" => child = Some(value.trim()),
            _ => {}
        }
    }
    if let Some(id) = child {
        let active = match state {
            "blocked" | "working" => true,
            "idle" | "done" | "error" | "clear" => false,
            _ => return None,
        };
        return Some(Status::Secondary { id, active });
    }
    let waiting = match (state, app, kind) {
        ("blocked", "codex", "permission") => Some(Kind::Permission),
        ("blocked", "codex", "question") => Some(Kind::Question),
        // Every recognized state replaces the preceding wait, including unsupported reasons.
        ("blocked" | "idle" | "working" | "done" | "error" | "clear", ..) => None,
        _ => return None,
    };
    let composer = match (app, state) {
        ("codex", "idle" | "done") => Composer::Idle,
        ("codex", "working") => Composer::Working,
        ("codex", "blocked") => Composer::Waiting,
        _ => Composer::Unknown,
    };
    Some(Status::Root {
        ready: app == "codex",
        composer,
        waiting,
    })
}
