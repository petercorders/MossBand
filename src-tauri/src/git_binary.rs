//! Resolve Git without invoking the macOS developer-tools installer stub.
use std::{path::PathBuf, process::Command};

#[cfg(test)]
thread_local! {
    pub(crate) static TEST_PATH: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn path() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(path) = TEST_PATH.with(|path| path.borrow().clone()) {
        return path.is_file().then_some(path);
    }

    #[cfg(target_os = "macos")]
    {
        use std::{
            sync::Mutex,
            time::{Duration, Instant},
        };
        static SELECTED: Mutex<Option<(Instant, Option<PathBuf>)>> = Mutex::new(None);
        let mut cached = SELECTED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((when, path)) = &*cached {
            if when.elapsed() < Duration::from_secs(2) {
                return path.clone();
            }
        }
        let selected = (|| {
            let output = Command::new("/usr/bin/xcode-select")
                .arg("-p")
                .output()
                .ok()?;
            if !output.status.success() {
                return None;
            }
            let location = std::str::from_utf8(&output.stdout)
                .ok()?
                .trim_end_matches('\n');
            let developer = std::path::Path::new(location);
            developer
                .is_absolute()
                .then(|| developer.join("usr/bin/git"))
        })();
        let path = selected
            .into_iter()
            .chain([
                PathBuf::from("/opt/homebrew/bin/git"),
                PathBuf::from("/usr/local/bin/git"),
            ])
            .find_map(safe_mac_git);
        *cached = Some((Instant::now(), path.clone()));
        path
    }
    #[cfg(not(target_os = "macos"))]
    {
        let path = PathBuf::from("/usr/bin/git");
        path.is_file().then_some(path)
    }
}

#[cfg(target_os = "macos")]
fn safe_mac_git(candidate: PathBuf) -> Option<PathBuf> {
    use std::{fs, os::unix::fs::MetadataExt, path::Path};

    let stub = Path::new("/usr/bin/git");
    let path = candidate.canonicalize().ok()?;
    let found = fs::metadata(&path).ok()?;
    let aliases_stub = fs::metadata(stub)
        .is_ok_and(|known| known.dev() == found.dev() && known.ino() == found.ino());
    (found.is_file() && path != stub && !aliases_stub).then_some(path)
}

pub(crate) fn command() -> Command {
    // Existing callers report a spawn failure where a Git operation was already in progress.
    Command::new(path().unwrap_or_else(|| PathBuf::from("/dev/null/git")))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn macos_git_candidates_cannot_resolve_to_the_installer_stub() {
        let temp = tempfile::tempdir().unwrap();
        let link = temp.path().join("git");
        std::os::unix::fs::symlink("/usr/bin/git", &link).unwrap();
        assert!(safe_mac_git(link).is_none());
    }
}
