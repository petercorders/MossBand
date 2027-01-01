//! What updating is on every system: the signed release list, the offer, the download and the
//! phases between them. Installing is in the module of each system.
use super::{platform, Failure, Offer, Progress};
use serde_json::Value;
use std::{
    fs, io,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterBuilder, UpdaterExt};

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
    read_release(app.updater_builder(), &origin, metadata, &platform_target())
}

/// This system's entry in the signed release list.
fn platform_target() -> String {
    let system = if cfg!(windows) { "windows" } else { "darwin" };
    format!("{system}-{}", std::env::consts::ARCH)
}

/// A newer release for `target`, or nothing. Older and equal versions are not offered.
fn read_release(
    builder: UpdaterBuilder,
    origin: &Origin,
    metadata: Value,
    target: &str,
) -> Result<Option<Update>, Failure> {
    // The entry that is verified below must be the one that is downloaded.
    let update = builder
        .target(target)
        .build()
        .and_then(|updater| updater.restore_update(metadata))
        .map_err(|_| Failure::Release)?;
    if let Some(update) = &update {
        validate_offer(origin, update, target)?;
        verify_metadata(update, target)?;
    }
    Ok(update)
}

fn validate_offer(origin: &Origin, update: &Update, target: &str) -> Result<(), Failure> {
    if update.signature.trim().is_empty() {
        return Err(Failure::Signature);
    }
    origin.archive(&update.download_url, &update.version, target)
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
    validate_offer(&origin, update, &platform_target())?;
    // Nothing is downloaded for an app that could not be replaced.
    platform::ready(app)?;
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

/// Hands the verified download to this system's installation. Called only after the quit approval.
/// A failed installation keeps the download.
pub(super) fn install_ready(
    app: &AppHandle,
    install: impl FnOnce(&Update, &[u8]) -> Result<(), Failure>,
) -> Result<(), Failure> {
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
    let outcome = install(&update, &bytes);
    let mut phase = state.0.lock().map_err(|_| Failure::Busy)?;
    if outcome.is_err() {
        *phase = Phase::Ready(update, bytes);
    }
    outcome
}

/// Opens the saved installer so that nobody can change, move or replace it while the file is
/// open, and checks what is in it. The bytes that were checked are the bytes that will run.
#[cfg(any(windows, test))]
pub(super) fn hold_verified(file: &Path, update: &Update) -> Result<fs::File, Failure> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Others may read it, as starting it does, but not write or delete it.
        options.share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ);
    }
    use io::Read;
    let mut held = options.open(file).map_err(|error| disk_error(&error))?;
    let mut bytes = Vec::new();
    held.read_to_end(&mut bytes)
        .map_err(|error| disk_error(&error))?;
    update.verify(&bytes).map_err(|_| Failure::Signature)?;
    Ok(held)
}

pub(super) fn disk_error(error: &io::Error) -> Failure {
    use io::ErrorKind::{PermissionDenied, QuotaExceeded, ReadOnlyFilesystem, StorageFull};
    #[cfg(unix)]
    match error.raw_os_error() {
        Some(libc::ENOSPC | libc::EDQUOT) => return Failure::Space,
        Some(libc::EACCES | libc::EPERM | libc::EROFS) => return Failure::ReadOnly,
        _ => {}
    }
    match error.kind() {
        StorageFull | QuotaExceeded => Failure::Space,
        PermissionDenied | ReadOnlyFilesystem => Failure::ReadOnly,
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
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .map_err(|_| Failure::Release)?;
    check_files(app.updater_builder(), manifest, archive, target)
}

fn check_files(
    builder: UpdaterBuilder,
    manifest: &Path,
    archive: &Path,
    target: &str,
) -> Result<(), Failure> {
    if !matches!(
        target,
        "darwin-aarch64" | "darwin-x86_64" | "windows-aarch64" | "windows-x86_64"
    ) {
        return Err(Failure::Release);
    }
    let metadata: Value =
        serde_json::from_reader(fs::File::open(manifest).map_err(|_| Failure::Release)?)
            .map_err(|_| Failure::Release)?;
    let update = builder
        .target(target)
        .version_comparator(|current, release| current == release.version)
        .build()
        .and_then(|updater| updater.restore_update(metadata))
        .map_err(|_| Failure::Release)?
        .ok_or(Failure::Release)?;
    Origin::GitHub.archive(&update.download_url, &update.version, target)?;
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
mod tests;
