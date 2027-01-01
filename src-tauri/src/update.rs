//! The renderer can select an action. Only Rust selects a release, a URL or an install path.
use serde::Serialize;
use tauri::AppHandle;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Failure {
    Unavailable,
    Busy,
    Network,
    Address,
    Release,
    Signature,
    Cancelled,
    Space,
    ReadOnly,
    MoveApp,
    Install,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    version: String,
    english: String,
    korean: String,
    downloaded: bool,
}

#[cfg(any(target_os = "macos", windows))]
#[derive(Clone, Serialize)]
pub struct Progress {
    received: u64,
    total: Option<u64>,
}

#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(target_os = "macos", windows))]
mod shared;
#[cfg(windows)]
mod windows;

#[cfg(windows)]
use self::windows as platform;
#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(any(target_os = "macos", windows))]
pub use platform::install;
#[cfg(any(target_os = "macos", windows))]
pub use shared::{verify_release, Updates};

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Option<Offer>, Failure> {
    #[cfg(any(target_os = "macos", windows))]
    return tauri::async_runtime::spawn_blocking(move || shared::check(&app))
        .await
        .map_err(|_| Failure::Release)?;

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = app;
        Err(Failure::Unavailable)
    }
}

#[tauri::command]
pub async fn update_download(app: AppHandle) -> Result<(), Failure> {
    #[cfg(any(target_os = "macos", windows))]
    return tauri::async_runtime::spawn_blocking(move || shared::download(&app))
        .await
        .map_err(|_| Failure::Network)?;

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = app;
        Err(Failure::Unavailable)
    }
}

#[tauri::command]
pub fn update_cancel(app: AppHandle) {
    #[cfg(any(target_os = "macos", windows))]
    shared::cancel(&app);
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = app;
}
