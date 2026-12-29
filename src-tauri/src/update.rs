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

#[derive(Clone, Serialize)]
pub struct Progress {
    received: u64,
    total: Option<u64>,
}

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::{install, verify_release, Updates};

#[cfg(not(target_os = "macos"))]
#[derive(Default)]
pub struct Updates;

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Option<Offer>, Failure> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || macos::check(&app))
        .await
        .map_err(|_| Failure::Release)?;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err(Failure::Unavailable)
    }
}

#[tauri::command]
pub async fn update_download(app: AppHandle) -> Result<(), Failure> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || macos::download(&app))
        .await
        .map_err(|_| Failure::Network)?;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err(Failure::Unavailable)
    }
}

#[tauri::command]
pub fn update_cancel(app: AppHandle) {
    #[cfg(target_os = "macos")]
    macos::cancel(&app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}
