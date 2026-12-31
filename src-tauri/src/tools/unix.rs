use super::Program;
use std::{os::unix::fs::PermissionsExt, path::PathBuf};

pub fn paths(codex: bool) -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut paths = super::listed(std::env::var_os("PATH"));
    if let Some(home) = home {
        paths.push(home.join(".local/bin"));
        if codex {
            paths.push(home.join(".codex/bin"));
        }
        paths.push(home.join(".volta/bin"));
    }
    #[cfg(target_os = "macos")]
    paths.push(PathBuf::from("/opt/homebrew/bin"));
    paths.extend(["/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    paths
}

pub fn executable(paths: &[PathBuf], name: &str) -> Option<Program> {
    paths
        .iter()
        .filter(|path| path.is_absolute())
        .find_map(|path| {
            let executable = path.join(name);
            let metadata = executable.metadata().ok()?;
            (metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
                .then(|| executable.into())
        })
}
