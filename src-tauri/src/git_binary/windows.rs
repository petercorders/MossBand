use crate::tools::{listed, windows::installed};
use std::{ffi::OsString, path::PathBuf};

#[cfg(windows)]
pub fn path() -> Option<PathBuf> {
    find(&|name| std::env::var_os(name))
}

/// PATH, then where Git for Windows installs itself, for everyone or for one user.
pub(crate) fn find(var: &dyn Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let usual = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .map(|base| installed(var, base, &["Git", "cmd"]))
        .chain([installed(var, "LOCALAPPDATA", &["Programs", "Git", "cmd"])]);
    listed(var("PATH"))
        .into_iter()
        .chain(usual.flatten())
        .map(|folder| folder.join("git.exe"))
        .find(|path| path.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::windows::tests::put;
    use std::collections::HashMap;

    #[test]
    fn git_is_found_on_path_first_and_then_where_it_is_usually_installed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let env = HashMap::from([
            (
                "PATH",
                std::env::join_paths([root.join("on path")]).unwrap(),
            ),
            ("ProgramW6432", root.join("programs").into()),
            ("LOCALAPPDATA", root.join("local").into()),
        ]);
        let find = || find(&|name| env.get(name).cloned());
        assert_eq!(find(), None);
        for place in ["local/Programs/Git/cmd", "programs/Git/cmd", "on path"] {
            let git = put(root.join(place).join("git.exe"));
            assert_eq!(find(), Some(git));
        }
    }

    #[cfg(windows)]
    #[test]
    fn the_installed_git_answers() {
        let answer = crate::setup::git();
        assert!(
            matches!(&answer, crate::setup::Tool::Ready(line) if line.starts_with("git version")),
            "{answer:?}"
        );
    }
}
