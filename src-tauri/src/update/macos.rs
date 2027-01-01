//! Replacing the app bundle on macOS.
use super::{
    shared::{disk_error, install_ready},
    Failure,
};
use std::{
    ffi::CString,
    fs, io,
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

pub(super) fn ready(app: &AppHandle) -> Result<(), Failure> {
    staging(&installed_bundle(app)?).map(drop)
}

/// Called only after the existing quit approval has stopped new sessions from starting.
pub fn install(app: &AppHandle) -> Result<(), Failure> {
    install_ready(app, |update, bytes| replace(app, update, bytes))
}

fn installed_bundle(app: &AppHandle) -> Result<PathBuf, Failure> {
    let executable = tauri::process::current_binary(&app.env()).map_err(|_| Failure::MoveApp)?;
    if executable
        .components()
        .any(|part| part.as_os_str() == "AppTranslocation")
        || !executable
            .parent()
            .is_some_and(|parent| parent.ends_with("Contents/MacOS"))
    {
        return Err(Failure::MoveApp);
    }
    let bundle = tauri_plugin_updater::extract_path_from_executable(&executable)
        .map_err(|_| Failure::MoveApp)?;
    if bundle
        .extension()
        .is_none_or(|extension| extension != "app")
        || !bundle.is_dir()
    {
        return Err(Failure::MoveApp);
    }
    Ok(bundle)
}

fn staging(bundle: &Path) -> Result<tempfile::TempDir, Failure> {
    let parent = bundle.parent().ok_or(Failure::MoveApp)?;
    tempfile::Builder::new()
        .prefix(".mossband-update-")
        .tempdir_in(parent)
        .map_err(|error| {
            if error.kind() == io::ErrorKind::ReadOnlyFilesystem {
                Failure::MoveApp
            } else {
                disk_error(&error)
            }
        })
}

/// The plugin verifies and extracts into a disposable bundle. Only the atomic exchange can
/// touch the installed bundle, and the filesystem must support that operation.
fn replace(app: &AppHandle, update: &Update, bytes: &[u8]) -> Result<(), Failure> {
    let installed = installed_bundle(app)?;
    let before = fs::symlink_metadata(&installed).map_err(|error| disk_error(&error))?;
    let directory = staging(&installed)?;
    let replacement = directory.path().join("Mossband.app");
    fs::create_dir(&replacement).map_err(|error| disk_error(&error))?;
    let candidate = app
        .updater_builder()
        .executable_path(replacement.join("Contents/MacOS/agent-office"))
        .build()
        .and_then(|updater| updater.restore_update(update.raw_json.clone()))
        .map_err(|_| Failure::Release)?
        .ok_or(Failure::Release)?;
    candidate.install(bytes).map_err(install_error)?;
    check_bundle(app, &installed, &replacement, &update.version)?;
    let now = fs::symlink_metadata(&installed).map_err(|error| disk_error(&error))?;
    if (now.dev(), now.ino()) != (before.dev(), before.ino()) {
        return Err(Failure::Install);
    }
    swap(&installed, &replacement).map_err(|error| disk_error(&error))
}

fn check_bundle(
    app: &AppHandle,
    installed: &Path,
    replacement: &Path,
    version: &str,
) -> Result<(), Failure> {
    let plist = replacement.join("Contents/Info.plist");
    for (key, expected) in [
        ("CFBundleIdentifier", app.config().identifier.as_str()),
        ("CFBundleShortVersionString", version),
    ] {
        let value = Command::new("/usr/libexec/PlistBuddy")
            .args(["-c", &format!("Print {key}")])
            .arg(&plist)
            .output()
            .map_err(|_| Failure::Install)?;
        if !value.status.success() || String::from_utf8_lossy(&value.stdout).trim() != expected {
            return Err(Failure::Signature);
        }
    }
    let mut verify = Command::new("/usr/bin/codesign");
    verify.args(["--verify", "--deep", "--strict"]);
    let current = Command::new("/usr/bin/codesign")
        .args(["-d", "-r-"])
        .arg(installed)
        .output()
        .map_err(|_| Failure::Install)?;
    let requirement = [&current.stdout, &current.stderr]
        .iter()
        .find_map(|output| {
            std::str::from_utf8(output)
                .ok()?
                .lines()
                .find_map(|line| line.strip_prefix("designated => "))
        })
        .filter(|_| current.status.success())
        .ok_or(Failure::Signature)?;
    // codesign treats the argument as a filename unless it starts with '='.
    verify.arg("-R").arg(format!("={requirement}"));
    let verified = verify
        .arg(replacement)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| Failure::Install)?;
    if !verified.success() {
        return Err(Failure::Signature);
    }
    Ok(())
}

fn swap(installed: &Path, replacement: &Path) -> io::Result<()> {
    let installed = CString::new(installed.as_os_str().as_bytes())?;
    let replacement = CString::new(replacement.as_os_str().as_bytes())?;
    // Both C strings remain alive while renamex_np reads them.
    if unsafe { libc::renamex_np(installed.as_ptr(), replacement.as_ptr(), libc::RENAME_SWAP) } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn install_error(error: Error) -> Failure {
    match error {
        Error::Io(error) => disk_error(&error),
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => Failure::Signature,
        _ => Failure::Install,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exchange_keeps_the_original_until_the_replacement_is_in_place() {
        let directory = tempfile::tempdir().unwrap();
        let installed = directory.path().join("Installed.app");
        let staged = directory.path().join("Staged.app");
        fs::create_dir(&installed).unwrap();
        fs::write(installed.join("version"), "old").unwrap();
        assert!(swap(&installed, &staged).is_err());
        assert_eq!(
            fs::read_to_string(installed.join("version")).unwrap(),
            "old"
        );

        fs::create_dir(&staged).unwrap();
        fs::write(staged.join("version"), "new").unwrap();
        swap(&installed, &staged).unwrap();
        assert_eq!(
            fs::read_to_string(installed.join("version")).unwrap(),
            "new"
        );
        assert_eq!(fs::read_to_string(staged.join("version")).unwrap(), "old");
    }
}
