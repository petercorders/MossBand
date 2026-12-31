use crate::tools::{listed, windows::installed};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};

/// The folders Git for Windows keeps its own programs in, one for each kind of processor.
const SYSTEMS: [&str; 4] = ["ucrt64", "mingw64", "clangarm64", "mingw32"];

/// The `git.exe` that does the work, behind the wrappers Git for Windows and package managers
/// put in front of it. A process that is to hold a lock has to be this one: a lock handed to a
/// wrapper would stay with the wrapper, not with Git.
#[cfg(windows)]
pub(crate) fn real(git: &Path) -> Option<PathBuf> {
    behind(git).or_else(|| {
        // A shim is in no layout of Git's, but it can ask the Git behind it where that is.
        let mut command = std::process::Command::new(git);
        command.arg("--exec-path").env_remove("GIT_EXEC_PATH");
        std::os::windows::process::CommandExt::creation_flags(
            &mut command,
            windows_sys::Win32::System::Threading::CREATE_NO_WINDOW,
        );
        let answer = command.output().ok().filter(|done| done.status.success())?;
        let folder = String::from_utf8(answer.stdout).ok()?;
        behind(&Path::new(folder.trim_end()).join("git.exe"))
    })
}

/// The same, as far as the place of `git` in an installation tells.
fn behind(git: &Path) -> Option<PathBuf> {
    let named = |path: &Path, names: &[&str]| {
        path.file_name()
            .and_then(|part| part.to_str())
            .is_some_and(|part| names.iter().any(|name| part.eq_ignore_ascii_case(name)))
    };
    let folder = git.parent()?;
    let above = folder.parent()?;
    let root = if named(folder, &["bin"]) && named(above, &SYSTEMS) {
        return git.is_file().then(|| git.to_owned());
    } else if named(folder, &["bin"]) && named(above, &["usr"]) {
        above.parent()?
    } else if named(folder, &["cmd", "bin"]) {
        above
    } else if named(folder, &["git-core"]) && named(above, &["libexec"]) {
        // <system>/libexec/git-core, which hooks find first on their PATH.
        above.parent()?.parent()?
    } else {
        return None;
    };
    SYSTEMS
        .iter()
        .map(|system| root.join(system).join("bin").join("git.exe"))
        .find(|path| path.is_file())
}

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

    #[test]
    fn the_git_behind_every_wrapper_of_an_installation_is_found() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for system in ["ucrt64", "mingw64", "clangarm64", "mingw32"] {
            let root = root.join(format!("for {system}"));
            let git = put(root.join(system).join("bin/git.exe"));
            for wrapper in ["cmd", "bin", "usr/bin"] {
                let wrapper = put(root.join(wrapper).join("git.exe"));
                assert_eq!(behind(&wrapper), Some(git.clone()), "{wrapper:?}");
            }
            let core = put(root.join(system).join("libexec/git-core/git.exe"));
            assert_eq!(behind(&core), Some(git.clone()));
            assert_eq!(behind(&git), Some(git.clone()));
        }
        assert_eq!(behind(&put(root.join("shims/git.exe"))), None);
        assert_eq!(behind(&put(root.join("alone/cmd/git.exe"))), None);
    }

    #[cfg(windows)]
    #[test]
    fn the_installed_git_answers() {
        let found = super::path().unwrap();
        let git = real(&found);
        assert!(git.is_some_and(|git| git.is_file()), "{found:?}");
        let answer = crate::setup::git();
        assert!(
            matches!(&answer, crate::setup::Tool::Ready(line) if line.starts_with("git version")),
            "{answer:?}"
        );
    }
}
