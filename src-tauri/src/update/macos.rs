use super::{Failure, Offer, Progress};
use serde_json::Value;
use std::{
    ffi::CString,
    fs, io,
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

mod transport;
use transport::{fetch, Origin};

const MAX_MANIFEST: u64 = 256 * 1024;
const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Checking,
    Available(Update),
    Downloading(Arc<AtomicBool>),
    Ready(Update, Vec<u8>),
    Installing,
}

#[derive(Default)]
pub struct Updates(Mutex<Phase>);

fn key_configured(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config["pubkey"].as_str())
        .is_some_and(|key| !key.trim().is_empty())
}

pub(super) fn check(app: &AppHandle) -> Result<Option<Offer>, Failure> {
    if !key_configured(app) {
        return Err(Failure::Unavailable);
    }
    let state = app.state::<Updates>();
    {
        let mut phase = state.0.lock().map_err(|_| Failure::Busy)?;
        if let Phase::Ready(update, _) = &*phase {
            return Ok(Some(offer(update, true)));
        }
        if !matches!(*phase, Phase::Idle | Phase::Available(_)) {
            return Err(Failure::Busy);
        }
        *phase = Phase::Checking;
    }
    let result = check_release(app);
    let mut phase = state.0.lock().map_err(|_| Failure::Busy)?;
    match result {
        Ok(Some(update)) => {
            let offer = offer(&update, false);
            *phase = Phase::Available(update);
            Ok(Some(offer))
        }
        other => {
            *phase = Phase::Idle;
            other.map(|_| None)
        }
    }
}

fn check_release(app: &AppHandle) -> Result<Option<Update>, Failure> {
    let origin = Origin::new(app)?;
    let manifest = fetch(
        &origin,
        origin.manifest(),
        MAX_MANIFEST,
        &AtomicBool::new(false),
        |_| {},
    )?;
    if manifest.is_empty() {
        return Ok(None);
    }
    let metadata = serde_json::from_slice(&manifest).map_err(|_| Failure::Release)?;
    let update = app
        .updater()
        .and_then(|updater| updater.restore_update(metadata))
        .map_err(|_| Failure::Release)?;
    if let Some(update) = &update {
        validate_offer(&origin, update)?;
        verify_metadata(update, &format!("darwin-{}", std::env::consts::ARCH))?;
    }
    Ok(update)
}

fn validate_offer(origin: &Origin, update: &Update) -> Result<(), Failure> {
    if update.signature.trim().is_empty() {
        return Err(Failure::Signature);
    }
    origin.archive(
        &update.download_url,
        &update.version,
        std::env::consts::ARCH,
    )
}

fn verify_metadata(update: &Update, target: &str) -> Result<(), Failure> {
    let manifest = &update.raw_json;
    let artifact = &manifest["platforms"][target];
    let metadata = artifact["metadata"].as_str().ok_or(Failure::Signature)?;
    let signature = artifact["metadataSignature"]
        .as_str()
        .ok_or(Failure::Signature)?;
    let decoded = serde_json::from_str::<Value>(metadata).map_err(|_| Failure::Signature)?;
    let expected = serde_json::json!({
        "version": update.version,
        "notes": manifest["notes"],
        "localizedNotes": manifest["localizedNotes"],
        "platform": target,
        "url": artifact["url"],
        "signature": update.signature,
    });
    if decoded != expected {
        return Err(Failure::Signature);
    }
    let mut verifier = update.clone();
    verifier.signature = signature.to_owned();
    verifier
        .verify(metadata.as_bytes())
        .map_err(|_| Failure::Signature)
}

fn offer(update: &Update, downloaded: bool) -> Offer {
    Offer {
        version: update.version.clone(),
        english: notes(update, "en"),
        korean: notes(update, "ko"),
        downloaded,
    }
}

fn notes(update: &Update, language: &str) -> String {
    update.raw_json["localizedNotes"][language]
        .as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .take(4000)
        .collect()
}

pub(super) fn download(app: &AppHandle) -> Result<(), Failure> {
    let state = app.state::<Updates>();
    let cancelled = Arc::new(AtomicBool::new(false));
    let update = {
        let mut phase = state.0.lock().map_err(|_| Failure::Busy)?;
        let Phase::Available(update) = &*phase else {
            return Err(Failure::Busy);
        };
        let update = update.clone();
        *phase = Phase::Downloading(cancelled.clone());
        update
    };
    let result = download_archive(app, &update, &cancelled);
    let mut phase = state.0.lock().map_err(|_| Failure::Busy)?;
    let result = if cancelled.load(Ordering::Relaxed) {
        Err(Failure::Cancelled)
    } else {
        result
    };
    match result {
        Ok(bytes) => {
            *phase = Phase::Ready(update, bytes);
            Ok(())
        }
        Err(error) => {
            *phase = Phase::Available(update);
            Err(error)
        }
    }
}

fn download_archive(
    app: &AppHandle,
    update: &Update,
    cancelled: &AtomicBool,
) -> Result<Vec<u8>, Failure> {
    let origin = Origin::new(app)?;
    validate_offer(&origin, update)?;
    let installed = installed_bundle(app)?;
    staging(&installed)?;
    let _ = app.emit_to(
        "office",
        "update-progress",
        Progress {
            received: 0,
            total: None,
        },
    );
    let bytes = fetch(
        &origin,
        update.download_url.clone(),
        MAX_ARCHIVE,
        cancelled,
        |progress| {
            let _ = app.emit_to("office", "update-progress", progress);
        },
    )?;
    update.verify(&bytes).map_err(|_| Failure::Signature)?;
    Ok(bytes)
}

pub(super) fn cancel(app: &AppHandle) {
    let state = app.state::<Updates>();
    if let Ok(phase) = state.0.lock() {
        if let Phase::Downloading(cancelled) = &*phase {
            cancelled.store(true, Ordering::Relaxed);
        }
    };
}

/// Called only after the existing quit approval has stopped new sessions from starting.
pub fn install(app: &AppHandle) -> Result<(), Failure> {
    let state = app.state::<Updates>();
    let (update, bytes) = {
        let mut phase = state.0.lock().map_err(|_| Failure::Busy)?;
        match std::mem::replace(&mut *phase, Phase::Installing) {
            Phase::Ready(update, bytes) => (update, bytes),
            other => {
                *phase = other;
                return Err(Failure::Busy);
            }
        }
    };
    let outcome = replace(app, &update, &bytes);
    let mut phase = state.0.lock().map_err(|_| Failure::Busy)?;
    if outcome.is_err() {
        *phase = Phase::Ready(update, bytes);
    }
    outcome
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

fn disk_error(error: &io::Error) -> Failure {
    use io::ErrorKind::{PermissionDenied, QuotaExceeded, ReadOnlyFilesystem, StorageFull};
    match (error.raw_os_error(), error.kind()) {
        (Some(libc::ENOSPC | libc::EDQUOT), _) | (_, StorageFull | QuotaExceeded) => Failure::Space,
        (Some(libc::EACCES | libc::EPERM | libc::EROFS), _)
        | (_, PermissionDenied | ReadOnlyFilesystem) => Failure::ReadOnly,
        _ => Failure::Install,
    }
}

/// The release script runs this before publishing. It reads files and verifies with the
/// public key baked into the released app, without starting a window or opening app data.
pub fn verify_release(
    context: tauri::Context<tauri::Wry>,
    manifest: &Path,
    archive: &Path,
    target: &str,
) -> Result<(), Failure> {
    let arch = target
        .strip_prefix("darwin-")
        .filter(|arch| matches!(*arch, "aarch64" | "x86_64"))
        .ok_or(Failure::Release)?;
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .map_err(|_| Failure::Release)?;
    let metadata: Value =
        serde_json::from_reader(fs::File::open(manifest).map_err(|_| Failure::Release)?)
            .map_err(|_| Failure::Release)?;
    let update = app
        .updater_builder()
        .target(target)
        .version_comparator(|current, release| current == release.version)
        .build()
        .and_then(|updater| updater.restore_update(metadata))
        .map_err(|_| Failure::Release)?
        .ok_or(Failure::Release)?;
    Origin::GitHub.archive(&update.download_url, &update.version, arch)?;
    verify_metadata(&update, target)?;
    if archive.file_name().and_then(|name| name.to_str())
        != update.download_url.path_segments().and_then(Iterator::last)
    {
        return Err(Failure::Address);
    }
    update
        .verify(&fs::read(archive).map_err(|_| Failure::Release)?)
        .map_err(|_| Failure::Signature)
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
