//! Where Codex, Claude Code and what they start are looked for. A folder that is not absolute is
//! never searched, because it would mean a repository or wherever the app was started.

use std::{ffi::OsString, path::PathBuf, process::Command};

#[cfg(unix)]
mod unix;
#[cfg(any(windows, test))]
pub(crate) mod windows;

#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

/// A program and the arguments that have to come before any others.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Program {
    pub file: PathBuf,
    /// Empty but for a script on Windows, where `file` is what runs it.
    pub first: Vec<OsString>,
}

impl From<PathBuf> for Program {
    fn from(file: PathBuf) -> Self {
        Self {
            file,
            first: Vec::new(),
        }
    }
}

impl Program {
    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.file);
        command.args(&self.first);
        command
    }
}

/// The folders of PATH, then those a program started from the desktop would miss.
pub(crate) fn paths(codex: bool) -> Vec<PathBuf> {
    system::paths(codex)
}

pub(crate) fn executable(paths: &[PathBuf], name: &str) -> Option<Program> {
    system::executable(paths, name)
}

/// The absolute folders of a PATH.
pub(crate) fn listed(path: Option<OsString>) -> Vec<PathBuf> {
    path.iter()
        .flat_map(std::env::split_paths)
        .filter(|path| path.is_absolute())
        .collect()
}
