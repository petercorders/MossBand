mod editor;
mod orca;
mod terminal;

use std::sync::{Mutex, MutexGuard};
use tauri::{
    ipc::Response,
    menu::{Menu, MenuItemBuilder, MenuItemKind},
    webview::NewWindowResponse,
    Manager, RunEvent, State, WebviewWindowBuilder,
};
use terminal::{Opened, TerminalSlot};

#[derive(Default)]
struct Office {
    discovery: Mutex<()>,
    editor: editor::Editor,
    terminal: Mutex<TerminalSlot>,
}

async fn editor_operation<T: Send + 'static>(
    app: tauri::AppHandle,
    worktree_id: String,
    operation: impl FnOnce(&Office, &std::path::Path) -> Result<T, editor::Error> + Send + 'static,
) -> Result<T, editor::Error> {
    if worktree_id.is_empty() || worktree_id.len() > 4096 {
        return Err(editor::Error::new(
            "blocked",
            "워크트리 ID를 확인해 주세요.",
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let office = app.state::<Office>();
        let root = {
            let _discover = office
                .discovery
                .lock()
                .map_err(|_| editor::Error::new("io", "Orca 조회 상태를 읽을 수 없습니다."))?;
            orca::directory(&worktree_id).map_err(|error| editor::Error::new("worktree", error))?
        };
        operation(&office, &root)
    })
    .await
    .map_err(|_| editor::Error::new("unknown", "요청 결과를 확인할 수 없습니다."))?
}

#[tauri::command]
async fn editor_list(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
) -> Result<editor::Listing, editor::Error> {
    editor_operation(app, worktree_id, move |_, root| editor::list(root, &path)).await
}

#[tauri::command]
async fn editor_read(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
) -> Result<editor::Document, editor::Error> {
    editor_operation(app, worktree_id, move |_, root| editor::read(root, &path)).await
}

#[tauri::command]
async fn editor_version(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
) -> Result<String, editor::Error> {
    editor_operation(app, worktree_id, move |_, root| {
        editor::read(root, &path).map(|doc| doc.version)
    })
    .await
}

#[tauri::command]
async fn editor_save(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
    version: String,
    text: String,
) -> Result<String, editor::Error> {
    editor_operation(app, worktree_id, move |office, root| {
        office.editor.save(root, &path, &version, &text)
    })
    .await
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
        .menu(|app| {
            let menu = Menu::default(app)?;
            if let Some(MenuItemKind::Submenu(application)) = menu.items()?.first() {
                // Route the app menu's Quit through the same unsaved-file guard as window close.
                let quit = application.items()?.len() - 1;
                application.remove_at(quit)?;
                application.append(
                    &MenuItemBuilder::with_id("office-quit", "Quit Agent Office")
                        .accelerator("CmdOrCtrl+Q")
                        .build(app)?,
                )?;
            }
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == "office-quit" {
                if let Some(window) = app.get_webview_window("office") {
                    let _ = window.close();
                }
            }
        })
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
            editor_list,
            editor_read,
            editor_version,
            editor_save,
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
