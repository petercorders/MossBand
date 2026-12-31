//! Resolve Git without invoking the macOS developer-tools installer stub.
use std::{path::PathBuf, process::Command};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(windows, test))]
pub(crate) mod windows;

#[cfg(target_os = "linux")]
use linux as system;
#[cfg(target_os = "macos")]
use macos as system;
#[cfg(windows)]
use windows as system;

/// A path that cannot exist.
#[cfg(unix)]
const NOWHERE: &str = "/dev/null/git";
#[cfg(windows)]
const NOWHERE: &str = r"\\.\NUL\git.exe";

#[cfg(test)]
thread_local! {
    pub(crate) static TEST_PATH: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn path() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(path) = TEST_PATH.with(|path| path.borrow().clone()) {
        return path.is_file().then_some(path);
    }

    system::path()
}

pub(crate) fn command() -> Command {
    // Existing callers report a spawn failure where a Git operation was already in progress.
    Command::new(path().unwrap_or_else(|| PathBuf::from(NOWHERE)))
}
