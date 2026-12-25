mod activity;
mod attention;
mod editor;
#[cfg(target_os = "macos")]
mod quit;
mod setup;
mod terminal;
mod workspace;

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, MutexGuard,
    },
};
use tauri::{
    ipc::Response,
    menu::{Menu, MenuItemBuilder, MenuItemKind},
    webview::{NewWindowResponse, PageLoadEvent},
    Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use terminal::{Condition, Ending, Opened, Terminals};
use workspace::Workspace;

#[derive(Default)]
struct Office {
    editor: editor::Editor,
    unsaved: AtomicBool,
    terminal: Mutex<Terminals>,
}

fn workspace(app: &tauri::AppHandle) -> Result<Workspace, String> {
    app.path()
        .app_data_dir()
        .map(Workspace::new)
        .map_err(|error| error.to_string())
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| "요청 결과를 확인할 수 없습니다. 새로고침해 주세요.".to_owned())?
}

async fn editor_operation<T: Send + 'static>(
    app: tauri::AppHandle,
    worktree_id: String,
    operation: impl FnOnce(&Office, editor::Root<'_>) -> Result<T, editor::Error> + Send + 'static,
) -> Result<T, editor::Error> {
    tauri::async_runtime::spawn_blocking(move || {
        let office = app.state::<Office>();
        let tree = workspace(&app)
            .and_then(|workspace| workspace.resolve(&worktree_id))
            .map_err(|error| editor::Error::new("worktree", error))?;
        operation(&office, editor::Root::worktree(&tree))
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
    fn terminal(&self) -> Result<MutexGuard<'_, Terminals>, String> {
        self.terminal
            .lock()
            .map_err(|_| "터미널 상태를 읽을 수 없습니다.".into())
    }
}

#[tauri::command]
async fn office_snapshot(app: tauri::AppHandle) -> Result<workspace::Snapshot, String> {
    blocking(move || {
        let mut snapshot = workspace(&app)?.snapshot()?;
        let office = app.state::<Office>();
        let mut terminals = office.terminal()?;
        for room in &mut snapshot.rooms {
            room.state = terminals.status(&room.id);
        }
        if terminals.has_unavailable_session(&snapshot.rooms) {
            snapshot.warnings.push("경로를 확인할 수 없는 워크트리에 Codex 세션이 남아 있습니다. 앱을 종료하면 세션도 정리됩니다.".into());
        }
        Ok(snapshot)
    })
    .await
}

#[tauri::command]
async fn readiness() -> Result<setup::Readiness, String> {
    blocking(|| {
        Ok(setup::Readiness {
            git: setup::git(),
            codex: terminal::codex_readiness(),
        })
    })
    .await
}

#[tauri::command]
async fn project_register(window: tauri::WebviewWindow) -> Result<bool, String> {
    blocking(move || {
        let Some(folder) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_can_create_directories(false)
            .set_title("로컬 Git 작업 폴더 선택")
            .blocking_pick_folder()
        else {
            return Ok(false);
        };
        let path = folder.into_path().map_err(|error| error.to_string())?;
        workspace(window.app_handle())?.register(&path)?;
        Ok(true)
    })
    .await
}

#[tauri::command]
async fn worktree_create(
    app: tauri::AppHandle,
    worktree_id: String,
    name: String,
) -> Result<workspace::Room, String> {
    blocking(move || workspace(&app)?.create(&worktree_id, &name)).await
}

#[tauri::command]
async fn terminal_attach(
    app: tauri::AppHandle,
    worktree_id: String,
) -> Result<Option<Opened>, String> {
    blocking(move || {
        let tree = workspace(&app)?.resolve(&worktree_id)?;
        app.state::<Office>().terminal()?.attach(&tree)
    })
    .await
}

#[tauri::command]
async fn terminal_start(
    app: tauri::AppHandle,
    worktree_id: String,
    previous_id: Option<u32>,
    cols: u16,
    rows: u16,
) -> Result<Opened, String> {
    blocking(move || {
        let tree = workspace(&app)?.resolve(&worktree_id)?;
        app.state::<Office>()
            .terminal()?
            .start(tree, previous_id, cols, rows)
    })
    .await
}

#[tauri::command]
fn terminal_read(office: State<Office>, worktree_id: String, id: u32) -> Result<Response, String> {
    office.terminal()?.read(&worktree_id, id)
}

#[tauri::command]
fn terminal_activity(office: State<Office>) -> Result<HashMap<String, Condition>, String> {
    Ok(office.terminal()?.activity())
}

#[tauri::command]
fn terminal_write(
    office: State<Office>,
    worktree_id: String,
    id: u32,
    bytes: Vec<u8>,
) -> Result<usize, String> {
    office.terminal()?.write(&worktree_id, id, &bytes)
}

#[tauri::command]
fn terminal_resize(
    office: State<Office>,
    worktree_id: String,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    office.terminal()?.resize(&worktree_id, id, cols, rows)
}

/// The sessions that quitting now would end.
#[tauri::command]
fn quit_check(office: State<Office>) -> Result<Vec<Ending>, String> {
    Ok(office.terminal()?.ending())
}

/// Refused when a session is running that the user has not agreed to end.
#[tauri::command]
fn quit_approve(office: State<Office>, ids: Vec<u32>) -> Result<bool, String> {
    Ok(office.terminal()?.approve_quit(&ids))
}

/// The window stayed after the approval, so sessions may start and quitting asks again.
#[tauri::command]
fn quit_cancel(office: State<Office>) -> Result<(), String> {
    office.terminal()?.cancel_quit();
    Ok(())
}

/// The editor tells whether it holds changes that are not on disk.
#[tauri::command]
fn quit_unsaved(office: State<Office>, unsaved: bool) {
    office.unsaved.store(unsaved, Ordering::Relaxed);
}

/// Sessions that cannot be read may be running, so they count.
fn has_sessions(app: &tauri::AppHandle) -> bool {
    app.state::<Office>()
        .terminal()
        .map_or(true, |mut terminals| !terminals.ending().is_empty())
}

/// Whether quitting without closing the window would lose something. Once the window is gone,
/// its questions have been answered.
#[cfg(target_os = "macos")]
fn must_ask(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("office").is_some()
        && (app.state::<Office>().unsaved.load(Ordering::Relaxed) || has_sessions(app))
}

/// The window asks about unsaved files and live sessions, then closes itself.
fn request_quit(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("office") {
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.close();
    }
}

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|flag| flag == activity::HOOK_FLAG)
    {
        return activity::run_hook();
    }
    tauri::Builder::default()
        .manage(Office::default())
        .plugin(tauri_plugin_dialog::init())
        .menu(|app| {
            let menu = Menu::default(app)?;
            if let Some(MenuItemKind::Submenu(application)) = menu.items()?.first() {
                // Route the app menu's Quit through the same questions as window close.
                let quit = application.items()?.len() - 1;
                application.remove_at(quit)?;
                let quit_label = format!("Quit {}", app.package_info().name);
                application.append(
                    &MenuItemBuilder::with_id("office-quit", quit_label)
                        .accelerator("CmdOrCtrl+Q")
                        .build(app)?,
                )?;
            }
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == "office-quit" {
                request_quit(app);
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // The page asks and then destroys the window. Until it listens, as after a
                // reload, closing must not end a session unasked.
                if has_sessions(window.app_handle()) {
                    api.prevent_close();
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
                // A page that loads again has no question open and no close under way.
                .on_page_load(|window, payload| {
                    if payload.event() == PageLoadEvent::Started {
                        if let Ok(mut terminal) = window.state::<Office>().terminal() {
                            terminal.cancel_quit();
                        }
                    }
                })
                .build()?;
            #[cfg(target_os = "macos")]
            quit::guard_termination(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            office_snapshot,
            project_register,
            readiness,
            worktree_create,
            editor_list,
            editor_read,
            editor_version,
            editor_save,
            terminal_attach,
            terminal_start,
            terminal_read,
            terminal_activity,
            terminal_write,
            terminal_resize,
            quit_check,
            quit_unsaved,
            quit_approve,
            quit_cancel
        ])
        .build(tauri::generate_context!())
        .expect("initialize Mossband")
        .run(|app, event| {
            if matches!(event, RunEvent::ExitRequested { .. }) {
                if let Ok(mut terminal) = app.state::<Office>().terminal() {
                    terminal.shutdown();
                }
            }
        });
}
