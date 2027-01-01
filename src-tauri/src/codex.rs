//! Codex CLI arguments and the signals its interactive session emits.

use crate::{
    agent::{self, Agent},
    attention::{Composer, Kind},
    conversation::{self, Thread},
    fault::{Code, Fault},
    setup,
    tools::{self, Program},
};
use portable_pty::CommandBuilder;
use std::path::{Path, PathBuf};

pub(crate) mod hook;

/// Probe the same executable the start button would use.
pub fn readiness() -> setup::Tool {
    let paths = paths();
    setup::cli(executable(&paths), &paths)
}

pub(crate) fn home() -> Option<PathBuf> {
    let set = std::env::var_os("CODEX_HOME").filter(|path| !path.is_empty());
    set.map(PathBuf::from).or_else(|| {
        #[cfg(unix)]
        let home = std::env::var_os("HOME").map(PathBuf::from);
        #[cfg(windows)]
        let home = std::env::home_dir().filter(|path| path.is_absolute());
        Some(home?.join(".codex"))
    })
}

pub(crate) fn paths() -> Vec<PathBuf> {
    agent::paths(Agent::Codex)
}

pub(crate) fn executable(paths: &[PathBuf]) -> Option<Program> {
    tools::executable(paths, "codex")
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
    let program = executable(paths).ok_or(Code::CodexMissing)?;
    let mut command = CommandBuilder::new(program.file);
    command.args(program.first);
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

pub const PARENT_SESSION_VARS: [&str; 4] = [
    "CODEX_CI",
    "CODEX_SESSION_ID",
    "CODEX_THREAD_ID",
    "CODEX_TOOL_CALL_ID",
];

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
