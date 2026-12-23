mod orca;
mod terminal;

use std::sync::{Mutex, MutexGuard};
use tauri::{
    ipc::Response, webview::NewWindowResponse, Manager, RunEvent, State, WebviewWindowBuilder,
};
use terminal::{Opened, TerminalSlot};

#[derive(Default)]
struct Office {
    discovery: Mutex<()>,
    terminal: Mutex<TerminalSlot>,
}

impl Office {
    fn terminal(&self) -> Result<MutexGuard<'_, TerminalSlot>, String> {
        self.terminal
            .lock()
            .map_err(|_| "터미널 상태를 읽을 수 없습니다.".into())
    }
}

#[tauri::command]
async fn office_snapshot(app: tauri::AppHandle) -> Result<orca::Snapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let office = app.state::<Office>();
        let _discover = office
            .discovery
            .lock()
            .map_err(|_| "Orca 조회 상태를 읽을 수 없습니다.")?;
        orca::snapshot()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn terminal_open(
    app: tauri::AppHandle,
    worktree_id: String,
    cols: u16,
    rows: u16,
) -> Result<Opened, String> {
    if worktree_id.len() > 4096 {
        return Err("워크트리 ID가 너무 깁니다.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let office = app.state::<Office>();
        let _discover = office
            .discovery
            .lock()
            .map_err(|_| "Orca 조회 상태를 읽을 수 없습니다.")?;
        let cwd = orca::directory(&worktree_id)?;
        let mut terminal = office.terminal()?;
        terminal.open(cwd, cols, rows)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn terminal_read(office: State<Office>, id: u32) -> Result<Response, String> {
    office.terminal()?.read(id)
}

#[tauri::command]
fn terminal_write(office: State<Office>, id: u32, bytes: Vec<u8>) -> Result<usize, String> {
    office.terminal()?.write(id, &bytes)
}

#[tauri::command]
fn terminal_resize(office: State<Office>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    office.terminal()?.resize(id, cols, rows)
}

#[tauri::command]
async fn terminal_close(app: tauri::AppHandle, id: u32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Office>().terminal()?.close(id);
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn main() {
    tauri::Builder::default()
        .manage(Office::default())
        .setup(|app| {
            let window = &app.config().app.windows[0];
            WebviewWindowBuilder::from_config(app, window)?
                .on_navigation(|url| {
                    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                        || (cfg!(debug_assertions)
                            && url.origin().ascii_serialization() == "http://127.0.0.1:1420")
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            office_snapshot,
            terminal_open,
            terminal_read,
            terminal_write,
            terminal_resize,
            terminal_close
        ])
        .build(tauri::generate_context!())
        .expect("build Agent Office")
        .run(|app, event| {
            if matches!(event, RunEvent::ExitRequested { .. }) {
                if let Ok(mut terminal) = app.state::<Office>().terminal() {
                    terminal.shutdown();
                }
            }
        });
}
