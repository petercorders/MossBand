//! npm installs `codex.cmd`, which cmd.exe would run, and cmd.exe reads `%`, `&` and quotes in an
//! argument as its own. So a `.cmd` is never run: the program it names is, and a `.cmd` that is not
//! exactly what npm writes is passed over.

use super::Program;
use std::{
    ffi::OsString,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_SHIM: u64 = 16 * 1024;

#[cfg(windows)]
pub fn paths(codex: bool) -> Vec<PathBuf> {
    folders(codex, &|name| std::env::var_os(name))
}

pub(crate) fn folders(codex: bool, var: &dyn Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let mut paths = super::listed(var("PATH"));
    let mut add = |base: &str, inside: &[&str]| paths.extend(installed(var, base, inside));
    add("USERPROFILE", &[".local", "bin"]);
    if codex {
        add("LOCALAPPDATA", &["Programs", "OpenAI", "Codex", "bin"]);
    }
    add("APPDATA", &["npm"]);
    add("LOCALAPPDATA", &["Microsoft", "WinGet", "Links"]);
    add("ProgramFiles", &["nodejs"]);
    add("SystemRoot", &["System32"]);
    add("SystemRoot", &[]);
    paths
}

/// A folder below one that the environment names, if that is an absolute one.
pub(crate) fn installed(
    var: &dyn Fn(&str) -> Option<OsString>,
    base: &str,
    inside: &[&str],
) -> Option<PathBuf> {
    let mut folder = PathBuf::from(var(base)?);
    folder.extend(inside);
    folder.is_absolute().then_some(folder)
}

pub fn executable(paths: &[PathBuf], name: &str) -> Option<Program> {
    paths
        .iter()
        .filter(|path| path.is_absolute())
        .find_map(|folder| {
            native(folder, name)
                .map(Program::from)
                .or_else(|| behind(folder, name, paths))
        })
}

fn native(folder: &Path, name: &str) -> Option<PathBuf> {
    let file = folder.join(format!("{name}.exe"));
    file.is_file().then_some(file)
}

/// The program that npm's `.cmd` in this folder would start.
fn behind(folder: &Path, name: &str, paths: &[PathBuf]) -> Option<Program> {
    let mut text = String::new();
    File::open(folder.join(format!("{name}.cmd")))
        .ok()?
        .take(MAX_SHIM)
        .read_to_string(&mut text)
        .ok()?;
    let shim = read(&text)?;
    let mut target = folder.to_owned();
    target.extend(&shim.target);
    if !target.is_file() {
        return None;
    }
    if !shim.node {
        return Some(target.into());
    }
    let node = native(folder, "node").or_else(|| {
        paths
            .iter()
            .filter(|path| path.is_absolute())
            .find_map(|path| native(path, "node"))
    })?;
    let mut first: Vec<_> = shim.options.iter().map(OsString::from).collect();
    first.push(target.into());
    Some(Program { file: node, first })
}

#[derive(Debug, PartialEq, Eq)]
struct Shim<'a> {
    /// Below the folder of the `.cmd`.
    target: Vec<&'a str>,
    node: bool,
    options: Vec<&'a str>,
}

/// The two forms npm writes: `"%dp0%\x.exe" %*`, and `"%_prog%" --option "%dp0%\x.js" %*` with node.
fn read(text: &str) -> Option<Shim<'_>> {
    let mut starts = text
        .lines()
        .map(str::trim)
        .filter(|line| line.contains("%*"));
    let line = starts.next()?.strip_suffix("%*")?;
    // Variables the script asks for would be lost.
    let sets = text
        .lines()
        .any(|line| line.trim_start().starts_with("@SET "));
    if starts.next().is_some() || sets {
        return None;
    }
    let (before, target) = line.trim_end().strip_suffix('"')?.rsplit_once('"')?;
    let target: Vec<_> = target.strip_prefix(r"%dp0%\")?.split('\\').collect();
    let plain = |part: &&str| {
        !matches!(*part, "" | "." | "..")
            && !part.contains(['/', ':', '%', '&', '^', '|', '<', '>'])
    };
    if !target.iter().all(plain) {
        return None;
    }
    let is = |ends: &[&str]| {
        let kind = target.last().and_then(|name| name.rsplit_once('.'));
        kind.is_some_and(|(_, kind)| ends.iter().any(|end| kind.eq_ignore_ascii_case(end)))
    };
    if before.trim().is_empty() {
        return is(&["exe"]).then_some(Shim {
            target,
            node: false,
            options: Vec::new(),
        });
    }
    let (_, options) = before.split_once(r#"& "%_prog%""#)?;
    let options: Vec<_> = options.split_whitespace().collect();
    let harmless = |option: &&str| {
        option.starts_with("--")
            && option
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_=.".contains(&byte))
    };
    (is(&["js", "cjs", "mjs"])
        && text.contains(r#"SET "_prog=node""#)
        && options.iter().all(harmless))
    .then_some(Shim {
        target,
        node: true,
        options,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::{collections::HashMap, fs, process::Command};

    const HEAD: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";

    /// As npm's cmd-shim writes it for a script with `#!/usr/bin/env node`.
    pub fn script_shim(options: &str, target: &str) -> String {
        format!(
            "{HEAD}\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\" {options} \"%dp0%\\{target}\" %*\r\n"
        )
    }

    fn native_shim(target: &str) -> String {
        format!("{HEAD}\"%dp0%\\{target}\"   %*\r\n")
    }

    /// An empty file, with the folders above it. The path has the separators of this system.
    pub fn put(file: PathBuf) -> PathBuf {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, "").unwrap();
        file.components().collect()
    }

    #[test]
    fn a_tool_is_found_on_path_first_and_then_where_it_is_usually_installed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let env = HashMap::from([
            (
                "PATH",
                std::env::join_paths([root.join("on path")]).unwrap(),
            ),
            ("USERPROFILE", root.join("me").into()),
            ("APPDATA", root.join("roaming").into()),
            ("LOCALAPPDATA", root.join("local").into()),
            ("ProgramFiles", "relative".into()),
        ]);
        let paths = |codex| folders(codex, &|name| env.get(name).cloned());
        assert!(paths(true).iter().all(|path| path.is_absolute()));
        assert_eq!(executable(&paths(true), "codex"), None);
        // From the last place to the first, so each one is preferred to those before it.
        let claude = put(root.join("me/.local/bin/claude.exe"));
        assert_eq!(executable(&paths(false), "claude"), Some(claude.into()));
        for place in [
            "local/Microsoft/WinGet/Links",
            "roaming/npm",
            "local/Programs/OpenAI/Codex/bin",
            "me/.local/bin",
            "on path",
        ] {
            let codex = put(root.join(place).join("codex.exe"));
            assert_eq!(executable(&paths(true), "codex"), Some(codex.into()));
        }
    }

    #[test]
    fn a_shim_of_npm_leads_to_the_program_behind_it() {
        let temp = tempfile::tempdir().unwrap();
        let npm = temp.path().join("npm");
        let paths = [npm.clone(), temp.path().join("nodejs")];
        let script = put(npm.join("node_modules/@openai/codex/bin/codex.js"));
        let shim = script_shim("--no-warnings", r"node_modules\@openai\codex\bin\codex.js");
        fs::write(npm.join("codex.cmd"), &shim).unwrap();
        assert_eq!(executable(&paths, "codex"), None, "there is no node");

        let with = |file: PathBuf| {
            let first = vec!["--no-warnings".into(), script.clone().into()];
            Some(Program { file, first })
        };
        let node = put(temp.path().join("nodejs/node.exe"));
        assert_eq!(executable(&paths, "codex"), with(node));
        let node = put(npm.join("node.exe"));
        assert_eq!(executable(&paths, "codex"), with(node));

        let shim = native_shim(r"node_modules\claude\bin\claude.exe");
        fs::write(npm.join("claude.cmd"), shim).unwrap();
        assert_eq!(executable(&paths, "claude"), None, "it is not there");
        let claude = put(npm.join("node_modules/claude/bin/claude.exe"));
        assert_eq!(executable(&paths, "claude"), Some(claude.into()));
    }

    #[test]
    fn a_shim_that_npm_did_not_write_is_refused() {
        let good = script_shim("", r"node_modules\codex.js");
        assert!(read(&good).is_some());
        for bad in [
            "@echo off\r\nvolta run codex %*\r\n".to_owned(),
            good.replace("_prog=node\"", "_prog=other\""),
            good.replace(":start", "@SET MODE=1\r\n:start"),
            good.replace("%*", "%* & more"),
            format!("{good}{good}"),
            script_shim("-e", r"node_modules\codex.js"),
            script_shim("--a&b", r"node_modules\codex.js"),
            script_shim("", r"..\codex.js"),
            script_shim("", r"C:\codex.js"),
            script_shim("", r"%TEMP%\codex.js"),
            script_shim("", r"node_modules\codex.exe"),
            native_shim(r"node_modules\codex.cmd"),
            native_shim(r"node_modules\codex.js"),
        ] {
            assert_eq!(read(&bad), None, "{bad}");
        }
    }

    const LOOKS: &str = "MOSSBAND_TEST_LOOKS";

    /// The other half of the test below, in a process of its own.
    #[test]
    fn looks_from_its_current_folder() {
        if std::env::var_os(LOOKS).is_none() {
            return;
        }
        assert!(Path::new("codex.exe").is_file() && Path::new("git.exe").is_file());
        let var = |name: &str| {
            (name != "SystemRoot")
                .then(|| std::env::var_os(name))
                .flatten()
        };
        let mut paths = folders(true, &var);
        assert_eq!(executable(&paths, "codex"), None);
        assert_eq!(crate::git_binary::windows::find(&var), None);
        paths.extend(["", "."].map(PathBuf::from));
        assert_eq!(executable(&paths, "codex"), None);
        println!("looked");
    }

    #[test]
    fn a_tool_in_the_current_folder_is_not_chosen() {
        let temp = tempfile::tempdir().unwrap();
        for tool in ["codex.exe", "git.exe", "bin/codex.exe", "bin/git.exe"] {
            put(temp.path().join(tool));
        }
        let mut command = Command::new(std::env::current_exe().unwrap());
        for base in ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles"] {
            command.env(base, "bin");
        }
        let output = command
            .args(["tools::windows::tests::looks_from_its_current_folder"])
            .args(["--exact", "--nocapture"])
            .current_dir(temp.path())
            .env(LOOKS, "1")
            .env("PATH", std::env::join_paths(["", ".", "bin"]).unwrap())
            .env_remove("ProgramW6432")
            .env_remove("ProgramFiles(x86)")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && said.contains("looked"),
            "{output:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn arguments_arrive_unchanged_through_a_shim() {
        let temp = tempfile::tempdir().unwrap();
        let script = put(temp.path().join("node_modules/echo/echo.js"));
        fs::write(
            script,
            "process.stdout.write(process.argv.slice(2).join('\\n'))",
        )
        .unwrap();
        let shim = script_shim("", r"node_modules\echo\echo.js");
        fs::write(temp.path().join("codex.cmd"), shim).unwrap();
        let mut paths = vec![temp.path().to_owned()];
        paths.extend(super::paths(true));
        let mut command = executable(&paths, "codex").unwrap().command();
        command.args(crate::child::tests::ARGUMENTS);
        let limit = std::time::Duration::from_secs(30);
        let output = crate::child::read(command, limit, None, true, false).unwrap();
        assert_eq!(
            String::from_utf8(output).unwrap(),
            crate::child::tests::ARGUMENTS.join("\n")
        );
    }
}
