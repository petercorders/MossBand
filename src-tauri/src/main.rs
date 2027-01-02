// An installed app on Windows opens no console beside its window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod agent;
#[cfg(target_os = "macos")]
mod appkit;
mod attention;
mod child;
mod claude_activity;
mod claude_conversation;
mod codex;
mod conversation;
mod diagnostics;
mod display;
mod editor;
mod fault;
#[allow(dead_code)]
mod file_lock;
mod forest_news;
mod git_binary;
mod held_folder;
mod load;
mod menu;
#[cfg(target_os = "macos")]
mod migration;
#[cfg(target_os = "macos")]
mod nudge;
mod output;
mod outside;
#[allow(dead_code)]
mod pty;
#[cfg(target_os = "macos")]
mod quit;
mod record_file;
mod session_slots;
mod setup;
#[allow(dead_code)]
mod signal_pipe;
mod single;
mod stuck;
mod task;
mod terminal;
#[cfg(test)]
mod test_support;
mod tokens;
mod tools;
mod update;
mod workspace;

use agent::Agent;
use diagnostics::{Action, Diagnostics};
use fault::{Code, Fault};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex, MutexGuard, OnceLock,
    },
    time::{Duration, Instant},
};
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuItemKind};
use tauri::{
    ipc::Response,
    webview::{NewWindowResponse, PageLoadEvent},
    Emitter, Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use terminal::{Condition, Ending, Opened, StartCheck, Terminals};
use workspace::{Known, Workspace};

#[derive(Default)]
struct Office {
    news: OnceLock<forest_news::News>,
    editor: editor::Editor,
    find: editor::find::Searches,
    drafts: editor::draft::Drafts,
    pushes: workspace::push::Pushes,
    /// Held shared by a commit, push or pull. The Windows installer ends the app, so an update
    /// takes it alone and keeps it.
    git_work: std::sync::RwLock<()>,
    /// The project with unsaved editor changes or a save in progress.
    unsaved: Mutex<Option<String>>,
    unsaved_files: Mutex<Option<UnsavedFiles>>,
    terminal: Mutex<Terminals>,
    assignments: std::sync::Arc<Mutex<task::Assignments>>,
    outside: outside::Agents,
    known: Known,
    /// What the window calls things, once it has said so.
    words: Mutex<Option<menu::Words>>,
    /// The window is hidden and about to be destroyed.
    leaving: AtomicBool,
    #[cfg(target_os = "macos")]
    restarting: AtomicBool,
    close: Mutex<CloseRequest>,
}

struct UnsavedFiles {
    project_id: String,
    worktree_id: Option<String>,
    files: Vec<String>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum CloseRequest {
    #[default]
    Idle,
    Pending(std::time::SystemTime),
    Expired,
    Approved,
}

fn workspace(app: &tauri::AppHandle) -> Result<Workspace, Fault> {
    app.path()
        .app_data_dir()
        .map(|data| Workspace::new(data, app.state::<Office>().known.clone()))
        .map_err(|error| Fault::said(Code::System, error))
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, Fault> + Send + 'static,
) -> Result<T, Fault> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| Fault::from(Code::NoAnswer))?
}

async fn editor_operation<T: Send + 'static>(
    app: tauri::AppHandle,
    worktree_id: String,
    operation: impl FnOnce(&Office, editor::Root<'_>) -> Result<T, Fault> + Send + 'static,
) -> Result<T, Fault> {
    tauri::async_runtime::spawn_blocking(move || {
        let office = app.state::<Office>();
        let workspace = workspace(&app)?;
        let tree = workspace.resolve(&worktree_id)?;
        let _pull = workspace::push::pull::share(&tree, workspace.data())?;
        operation(&office, editor::Root::worktree(&tree))
    })
    .await
    .map_err(|_| Fault::from(Code::NoAnswer))?
}

#[tauri::command]
async fn editor_list(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
) -> Result<editor::Listing, Fault> {
    editor_operation(app, worktree_id, move |office, root| {
        office.find.remember(root);
        editor::list(root, &path)
    })
    .await
}

#[tauri::command]
async fn editor_read(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
) -> Result<editor::Document, Fault> {
    editor_operation(app, worktree_id, move |_, root| editor::read(root, &path)).await
}

#[tauri::command]
async fn editor_image(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
) -> Result<Response, Fault> {
    editor_operation(app, worktree_id, move |_, root| {
        editor::preview::image(root, &path).map(Response::new)
    })
    .await
}

#[tauri::command]
async fn editor_web_link(url: String) -> Result<(), Fault> {
    blocking(move || editor::preview::open_web_link(&url)).await
}

#[tauri::command]
fn editor_find_stop(office: State<Office>) -> u64 {
    office.find.stop()
}

#[tauri::command]
async fn editor_find(
    app: tauri::AppHandle,
    worktree_id: String,
    ticket: u64,
    query: editor::find::Query,
) -> Result<Option<editor::find::Results>, Fault> {
    let started = std::time::Instant::now();
    blocking(move || {
        let office = app.state::<Office>();
        office.find.run(ticket, |current| {
            let tree = office.find.checkout(&worktree_id)?;
            let registered = workspace(&app)?;
            registered.check_registered(&tree)?;
            let results =
                editor::find::scan(editor::Root::worktree(&tree), query, started, current)?;
            if current() {
                registered.check_registered(&tree)?;
            }
            Ok(results)
        })
    })
    .await
}

#[tauri::command]
async fn editor_open(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
    discard: Option<editor::draft::Stamp>,
) -> Result<editor::draft::Opened, Fault> {
    let data = workspace(&app)?.data().to_owned();
    editor_operation(app, worktree_id, move |office, root| {
        office.drafts.open(&data, root, &path, discard)
    })
    .await
}

#[tauri::command]
async fn editor_version(
    app: tauri::AppHandle,
    worktree_id: String,
    path: String,
    for_replacement: Option<bool>,
) -> Result<String, Fault> {
    editor_operation(app, worktree_id, move |_, root| {
        if for_replacement == Some(true) {
            editor::replacement_version(root, &path)
        } else {
            editor::read(root, &path).map(|doc| doc.version)
        }
    })
    .await
}

#[tauri::command]
async fn editor_save(
    app: tauri::AppHandle,
    diagnostics: State<'_, Diagnostics>,
    worktree_id: String,
    path: String,
    version: String,
    text: String,
    draft: Option<editor::draft::Stamp>,
) -> Result<editor::draft::Saved, Fault> {
    diagnostics
        .measure(Action::EditorSave, async {
            let data = app
                .path()
                .app_data_dir()
                .map_err(|error| Fault::said(Code::RecoveryUnavailable, error))?;
            editor_operation(app, worktree_id, move |office, root| {
                let saved = office.editor.save(&data, root, &path, &version, &text)?;
                match draft {
                    Some(draft) => {
                        let draft_warning = if saved.durable {
                            office
                                .drafts
                                .saved(&data, draft, &version, &saved.version)
                                .is_err()
                        } else {
                            office
                                .drafts
                                .keep_after_save(&data, draft, &version, &saved.version, &text)
                                .is_err()
                        };
                        Ok(editor::draft::Saved::WithDraft {
                            version: saved.version,
                            draft_warning,
                            durability_warning: !saved.durable,
                            recovery_warning: saved.recovery_warning,
                        })
                    }
                    None if saved.durable && saved.recovery_warning => {
                        Ok(editor::draft::Saved::WithDraft {
                            version: saved.version,
                            draft_warning: false,
                            durability_warning: false,
                            recovery_warning: true,
                        })
                    }
                    None if saved.durable => Ok(editor::draft::Saved::Version(saved.version)),
                    None => Err(Code::SaveUnknown.into()),
                }
            })
            .await
        })
        .await
}

#[tauri::command]
async fn editor_draft(
    app: tauri::AppHandle,
    diagnostics: State<'_, Diagnostics>,
    action: editor::draft::Action,
) -> Result<editor::draft::Answer, Fault> {
    let result = blocking(move || {
        let workspace = workspace(&app).map_err(|_| Code::DraftUnavailable)?;
        app.state::<Office>().drafts.dispatch(&workspace, action)
    });
    diagnostics.measure(Action::EditorDraft, result).await
}

impl Office {
    fn has_project_edits(&self, project_id: &str) -> Result<bool, Fault> {
        self.unsaved
            .lock()
            .map(|unsaved| unsaved.as_deref() == Some(project_id))
            .map_err(|_| Code::System.into())
    }

    fn terminal(&self) -> Result<MutexGuard<'_, Terminals>, Fault> {
        self.terminal
            .lock()
            .map_err(|_| Code::TerminalsUnreadable.into())
    }

    fn start_terminal(
        &self,
        workspace: &Workspace,
        tree: workspace::Worktree,
        previous_id: Option<u32>,
        resume: bool,
        (cols, rows): (u16, u16),
        instruction: Option<&task::Draft>,
        expected_agent: Option<Agent>,
    ) -> Result<Opened, Fault> {
        #[cfg(target_os = "macos")]
        let verified = tree.for_place();
        let _pull = workspace::push::pull::share(&tree, workspace.data())?;
        let data = session_slots::data(workspace.data(), tree.is_secondary_session());
        let start = {
            let mut terminals = self.terminal()?;
            // Unregister checks these same reservations before changing the project list.
            workspace.check_registered(&tree)?;
            let chosen = session_slots::selected(workspace, &tree)?;
            if expected_agent.is_some_and(|expected| expected != chosen) {
                return Err(Code::AgentSelection.into());
            }
            if instruction.is_some_and(|draft| draft.agent != chosen) {
                return Err(Code::AgentSelection.into());
            }
            match terminals.begin_start(tree, previous_id, resume, cols, rows, chosen)? {
                StartCheck::Existing(opened) => {
                    return if instruction.is_none() {
                        Ok(opened)
                    } else {
                        Err(Code::TaskUnavailable.into())
                    }
                }
                StartCheck::New(mut start) => {
                    if let Some(news) = self.news.get() {
                        start.follow_news(news);
                    }
                    start
                }
            }
        };
        let mut prepared = start.prepare(&data, instruction, |draft| {
            self.claude_receipt(&data, draft)
        });
        let mut terminals = self.terminal()?;
        let opened = terminals.finish_start(&start, &mut prepared)?;
        #[cfg(target_os = "macos")]
        workspace.track_session(verified);
        Ok(opened)
    }

    /// Why a project cannot be taken off the list now.
    fn blocked(&self, terminals: &mut Terminals, project_id: &str) -> Option<Fault> {
        let live = terminals.live_in(project_id);
        if live > 0 {
            return Some(Fault::with(Code::SessionsRunning, live));
        }
        // What cannot be read may hold something to lose.
        self.has_project_edits(project_id)
            .unwrap_or(true)
            .then(|| Code::UnsavedFile.into())
    }

    /// Counts again at the last moment. No session can start until the list is written.
    fn unregister(
        &self,
        workspace: &Workspace,
        project_id: &str,
        broken_only: bool,
    ) -> Result<(), Fault> {
        let mut terminals = self.terminal()?;
        match self.blocked(&mut terminals, project_id) {
            Some(reason) => Err(reason),
            None => {
                workspace.unregister(project_id, broken_only)?;
                terminals.forget_project(project_id);
                Ok(())
            }
        }
    }

    /// What the editor holds that would be lost with a worktree.
    fn edits(&self, workspace: &Workspace, tree: &workspace::Worktree) -> Vec<Fault> {
        let mut found = Vec::new();
        match self.unsaved.lock() {
            Ok(unsaved) if unsaved.as_deref() == Some(tree.project_id()) => {
                let files = self.unsaved_files.lock().ok();
                match files
                    .as_deref()
                    .and_then(Option::as_ref)
                    .filter(|edits| edits.project_id == tree.project_id())
                {
                    Some(edits) if edits.worktree_id.as_ref().is_some_and(|id| id != &tree.id) => {}
                    Some(edits) if !edits.files.is_empty() => {
                        found.push(Fault::said(Code::WorktreeUnsaved, edits.files.join(", ")));
                    }
                    _ => found.push(Code::WorktreeUnsaved.into()),
                }
            }
            Ok(_) => (),
            Err(_) => found.push(Code::WorktreeUnsaved.into()),
        }
        let drafts = tree
            .checkout()
            .and_then(|checkout| self.drafts.of_checkout(workspace.data(), &checkout));
        match drafts {
            Ok(paths) => found.extend(
                workspace::counted(Code::WorktreeDrafts, &paths)
                    .map(|fault| fault.with_detail(paths.join(", "))),
            ),
            Err(error) => found.push(Fault::because(Code::WorktreeUnchecked, error)),
        }
        found
    }

    fn removal(&self, workspace: &Workspace, id: &str) -> Result<workspace::Removal, Fault> {
        let tree = workspace.resolve(id)?;
        let _pull = workspace::push::pull::share(&tree, workspace.data())?;
        let mut removal = workspace.removal(&tree)?;
        let session = self.terminal()?.keeps(&tree);
        let held = session.into_iter().chain(self.edits(workspace, &tree));
        removal.blocks.splice(0..0, held);
        Ok(removal)
    }

    /// Everything is looked at again, and `expected` names what the user agreed to lose. Answers
    /// where the folder went and which saved conversation links could not be cleared.
    fn remove_worktree(
        &self,
        workspace: &Workspace,
        id: &str,
        expected: &str,
    ) -> Result<RemovedWorktree, Fault> {
        let tree = workspace.resolve(id)?;
        let _no_session = self.terminal()?.begin_removal(&tree)?;
        let _pull = workspace::push::pull::share(&tree, workspace.data())?;
        if let Some(reason) = self.edits(workspace, &tree).into_iter().next() {
            return Err(reason);
        }
        let trashed = workspace.remove(&tree, expected)?;
        // The worktree has left its old path and Git's list.
        #[cfg(target_os = "macos")]
        workspace.forget_session(&tree);
        let conversations = self
            .terminal()
            .map(|mut terminals| terminals.forget_worktree(&tree));
        let uncleared = conversations
            .and_then(|(codex, claude)| {
                let key = tree.checkout()?;
                let codex = codex.forget(workspace.data(), &key).is_err();
                let claude = claude.forget(workspace.data(), &key).is_err();
                Ok([(Agent::Codex, codex), (Agent::ClaudeCode, claude)]
                    .into_iter()
                    .filter_map(|(agent, failed)| failed.then_some(agent))
                    .collect())
            })
            // Neither record could be checked if we couldn't get the stores or the key.
            .unwrap_or_else(|_| vec![Agent::Codex, Agent::ClaudeCode]);
        Ok(RemovedWorktree { trashed, uncleared })
    }
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
struct RemovedWorktree {
    trashed: bool,
    uncleared: Vec<Agent>,
}

#[tauri::command]
async fn editor_recovery(
    app: tauri::AppHandle,
    remove: Option<String>,
) -> Result<editor::History, Fault> {
    blocking(move || {
        let data = workspace(&app)?.data().to_owned();
        let office = app.state::<Office>();
        if let Some(id) = remove {
            office.editor.remove_recovery(&data, &id)?;
        }
        office.editor.recoveries(&data)
    })
    .await
}

#[tauri::command]
async fn editor_recovery_preview(
    app: tauri::AppHandle,
    id: String,
    worktree_id: Option<String>,
) -> Result<editor::RecoveryPreview, Fault> {
    blocking(move || {
        let workspace = workspace(&app)?;
        let source = app
            .state::<Office>()
            .editor
            .preview_recovery(workspace.data(), &id)?;
        let tree = worktree_id.and_then(|id| workspace.resolve(&id).ok());
        Ok(source.compare(tree.as_ref().map(editor::Root::worktree)))
    })
    .await
}

#[tauri::command]
async fn editor_recovery_open(
    app: tauri::AppHandle,
    id: String,
    worktree_id: String,
    version: String,
    discard: Option<editor::draft::Stamp>,
) -> Result<(String, editor::draft::Opened), Fault> {
    blocking(move || {
        let workspace = workspace(&app)?;
        let tree = workspace.resolve(&worktree_id)?;
        let office = app.state::<Office>();
        let data = workspace.data();
        let _pull = workspace::push::pull::share(&tree, data)?;
        let source = office.editor.preview_recovery(data, &id)?;
        office.drafts.open_recovery(
            data,
            editor::Root::worktree(&tree),
            source,
            &version,
            discard,
        )
    })
    .await
}

/// `fresh` asks Git even if nothing seems to have changed.
#[tauri::command]
async fn office_snapshot(
    app: tauri::AppHandle,
    diagnostics: State<'_, Diagnostics>,
    fresh: bool,
) -> Result<workspace::Snapshot, Fault> {
    let snapshot = blocking(move || {
        let workspace = workspace(&app)?;
        let office = app.state::<Office>();
        let mut snapshot = workspace.snapshot_with(fresh, |tree| office.find.refresh(tree))?;
        snapshot.draft_notice = office.drafts.waiting(workspace.data());
        match app
            .path()
            .app_data_dir()
            .map_err(|error| Fault::said(Code::RecoveryUnavailable, error))
            .and_then(|data| office.editor.recoveries(&data))
        {
            Ok(history) => {
                snapshot.recoveries = history.entries;
                snapshot.recovery_fault = history.fault.map(|error| match error.code {
                    Code::RecoveryProtectionFull | Code::RecoveryInterruptedUnkept => error,
                    _ => Fault::because(Code::RecoveryUnavailable, error),
                });
            }
            Err(error) => {
                snapshot.recovery_fault = Some(Fault::because(Code::RecoveryUnavailable, error))
            }
        }
        let mut terminals = office.terminal()?;
        for room in &mut snapshot.rooms {
            terminals.check_room(room);
        }
        for project in &mut snapshot.projects {
            project.blocked = office.blocked(&mut terminals, &project.id);
        }
        let (retained, unavailable) = terminals.missing_sessions(&snapshot.rooms, Instant::now());
        snapshot.retained_missing_sessions = retained;
        if unavailable {
            snapshot
                .warnings
                .push(workspace::Warning::from(Code::SessionOutOfReach));
        }
        Ok(snapshot)
    });
    let result = diagnostics
        .measure(Action::WorkspaceRefresh, snapshot)
        .await;
    // A missing checkout or unreadable registration can invalidate an otherwise live PTY's badge.
    #[cfg(target_os = "macos")]
    nudge::wake();
    result
}

#[tauri::command]
async fn readiness() -> Result<setup::Readiness, Fault> {
    blocking(|| {
        Ok(setup::Readiness {
            git: setup::git(),
            codex: codex::readiness(),
            claude_code: agent::claude_readiness(),
        })
    })
    .await
}

/// `replacing` is a project whose repository is gone. Choosing its new folder ends its entry, unless
/// that has a session left or can be read again.
#[tauri::command]
async fn project_register(
    window: tauri::WebviewWindow,
    replacing: Option<String>,
    from_folder: Option<String>,
) -> Result<Option<String>, Fault> {
    blocking(move || {
        let mut dialog = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_can_create_directories(false);
        if let Ok(Some(words)) = window.state::<Office>().words.lock().as_deref() {
            dialog = dialog.set_title(&words.pick_folder);
        }
        let Some(folder) = dialog.blocking_pick_folder() else {
            return Ok(None);
        };
        let began = Instant::now();
        let registered = (|| -> Result<Option<String>, Fault> {
            let path = folder
                .into_path()
                .map_err(|error| Fault::said(Code::System, error))?;
            let workspace = workspace(window.app_handle())?;
            let id = workspace.register(&path)?;
            if from_folder.as_deref() == Some(id.as_str()) {
                return Err(Code::FolderGitOptional.into());
            }
            if let Some(old) = replacing.filter(|old| *old != id) {
                // The window shows what is left of it, with the reason.
                let _ = window.state::<Office>().unregister(&workspace, &old, true);
            }
            Ok(Some(id))
        })();
        window.state::<Diagnostics>().record(
            Action::ProjectRegister,
            began,
            registered.as_ref().err().map(|fault| fault.code),
        );
        registered
    })
    .await
}

/// Codex and Claude Code of this user that Mossband did not start.
#[tauri::command]
async fn outside_agents(app: tauri::AppHandle) -> Result<Vec<outside::Outside>, Fault> {
    blocking(move || {
        app.state::<Office>()
            .outside
            .list()
            .map_err(|error| Fault::said(Code::System, error))
    })
    .await
}

/// The processor time of every session and outside agent, with everything each one started.
#[tauri::command]
async fn session_load(app: tauri::AppHandle) -> Result<load::Load, Fault> {
    blocking(move || {
        let office = app.state::<Office>();
        let outside = office.outside.listed();
        load::read(|| Ok(office.terminal()?.processes()), outside)
    })
    .await
}

/// The tokens the conversation of each running session has used, for the sessions whose record
/// is known. The records are read after the terminals are let go.
#[tauri::command]
async fn session_tokens(app: tauri::AppHandle) -> Result<HashMap<String, u64>, Fault> {
    blocking(move || {
        let meters = app.state::<Office>().terminal()?.meters();
        Ok(meters
            .into_iter()
            .filter_map(|(key, meter)| Some((key, meter.used()?)))
            .collect())
    })
    .await
}

/// Adds the folder where one of them runs. The window names the agent and never a path.
#[tauri::command]
async fn outside_register(app: tauri::AppHandle, id: String) -> Result<String, Fault> {
    blocking(move || {
        let began = Instant::now();
        let folder = app.state::<Office>().outside.folder(&id);
        let registered = folder
            .ok_or(Fault::from(Code::OutsideGone))
            .and_then(|folder| workspace(&app)?.register(&folder));
        app.state::<Diagnostics>().record(
            Action::ProjectRegister,
            began,
            registered.as_ref().err().map(|fault| fault.code),
        );
        registered
    })
    .await
}

/// Takes a project off the list. Its repository, worktrees and branches stay as they are.
#[tauri::command]
async fn project_unregister(app: tauri::AppHandle, project_id: String) -> Result<(), Fault> {
    blocking(move || {
        app.state::<Office>()
            .unregister(&workspace(&app)?, &project_id, false)
    })
    .await
}

/// What can be done about a project list that is damaged. Nothing when it is not.
#[tauri::command]
async fn projects_damage(app: tauri::AppHandle) -> Result<Option<workspace::Damage>, Fault> {
    blocking(move || workspace(&app)?.damage()).await
}

/// Puts back the backup the window showed, and answers where the damaged list is kept.
#[tauri::command]
async fn projects_restore(
    app: tauri::AppHandle,
    stamp: String,
) -> Result<Option<std::path::PathBuf>, Fault> {
    blocking(move || workspace(&app)?.restore(&stamp)).await
}

#[tauri::command]
async fn worktree_start(
    app: tauri::AppHandle,
    worktree_id: String,
) -> Result<workspace::Start, Fault> {
    blocking(move || workspace(&app)?.start(&worktree_id)).await
}

#[tauri::command]
async fn worktree_suggest_branch(
    app: tauri::AppHandle,
    worktree_id: String,
    name: String,
) -> Result<String, Fault> {
    blocking(move || workspace(&app)?.suggested_branch(&worktree_id, &name)).await
}

#[tauri::command]
async fn worktree_create(
    app: tauri::AppHandle,
    diagnostics: State<'_, Diagnostics>,
    worktree_id: String,
    name: String,
    branch: Option<String>,
    expected: workspace::Start,
    agent: Option<Agent>,
) -> Result<workspace::CreatedSpot, Fault> {
    let created = blocking(move || {
        workspace(&app)?.create_spot(&worktree_id, &name, branch.as_deref(), &expected, agent)
    });
    diagnostics.measure(Action::WorktreeCreate, created).await
}

/// What removing a worktree would take away, and why it cannot be removed now.
#[tauri::command]
async fn worktree_removal(
    app: tauri::AppHandle,
    worktree_id: String,
) -> Result<workspace::Removal, Fault> {
    blocking(move || {
        app.state::<Office>()
            .removal(&workspace(&app)?, &worktree_id)
    })
    .await
}

#[tauri::command]
async fn forest_news(
    app: tauri::AppHandle,
    action: forest_news::Action,
) -> Result<forest_news::View, Fault> {
    blocking(move || {
        Ok(app
            .state::<Office>()
            .news
            .get()
            .map_or_else(forest_news::View::unavailable, |news| news.view(action)))
    })
    .await
}

#[tauri::command]
async fn worktree_changes(
    app: tauri::AppHandle,
    worktree_id: String,
    scope: workspace::changes::Scope,
    selected: Option<String>,
) -> Result<workspace::changes::View, Fault> {
    blocking(move || workspace(&app)?.changes(&worktree_id, scope, selected.as_deref())).await
}

#[tauri::command]
async fn worktree_commit(
    app: tauri::AppHandle,
    worktree_id: String,
    action: workspace::changes::commit::Action,
) -> Result<workspace::changes::commit::Answer, Fault> {
    use workspace::changes::commit::{self, Action, Answer};
    blocking(move || {
        let workspace = workspace(&app)?;
        let tree = workspace.resolve(&worktree_id)?;
        if matches!(action, Action::Cancel { .. } | Action::Progress { .. }) {
            return commit::dispatch(&tree, workspace.data(), action);
        }
        tree.verify_git()?;
        let _pull = workspace::push::pull::share(&tree, workspace.data())?;
        let unsaved = app.state::<Office>().has_project_edits(tree.project_id())?;
        if unsaved && !matches!(action, Action::Status) {
            return Err(Code::WorktreeUnsaved.into());
        }
        let committing = matches!(action, Action::Commit { .. });
        let office = app.state::<Office>();
        let _work = committing
            .then(|| office.git_work.try_read().map_err(|_| Code::CommitBusy))
            .transpose()?;
        let receipt = commit::dispatch(&tree, workspace.data(), action)?;
        if let Answer::Committed { commit, .. } = &receipt {
            if committing {
                if let Some(resident) = app
                    .state::<Office>()
                    .news
                    .get()
                    .and_then(|news| news.resident(&tree))
                {
                    resident.committed(commit);
                }
            }
        }
        if unsaved && !matches!(receipt, Answer::Blocked { .. }) {
            return Ok(Answer::Blocked {
                receipt: Box::new(receipt),
                problem: Code::WorktreeUnsaved.into(),
            });
        }
        Ok(receipt)
    })
    .await
}

#[tauri::command]
async fn worktree_push(
    app: tauri::AppHandle,
    worktree_id: String,
    action: workspace::push::Action,
) -> Result<workspace::push::Answer, Fault> {
    use workspace::push::{Action, Answer};
    if matches!(action, Action::Cancel) {
        app.state::<Office>().pushes.cancel(&worktree_id);
        return Ok(Answer::Done);
    }
    blocking(move || {
        let workspace = workspace(&app)?;
        let office = app.state::<Office>();
        let _work = office.git_work.try_read().map_err(|_| Code::PushBusy)?;
        let resident = if matches!(action, Action::Push { .. }) {
            office
                .news
                .get()
                .and_then(|news| news.resident(&workspace.resolve(&worktree_id).ok()?))
        } else {
            None
        };
        let result =
            office
                .pushes
                .dispatch_with(&workspace, &worktree_id, action, |tree, reserve| {
                    let (resident, reservation) = {
                        let mut terminals = office.terminal()?;
                        let resident = terminals.keeps(tree).is_some();
                        let reservation = if reserve && !resident {
                            Some(terminals.begin_removal(tree)?)
                        } else {
                            None
                        };
                        (resident, reservation)
                    };
                    let buffers = {
                        let unsaved = office.unsaved.lock().map_err(|_| Code::PullEditorUnknown)?;
                        let files = office
                            .unsaved_files
                            .lock()
                            .map_err(|_| Code::PullEditorUnknown)?;
                        if unsaved.as_deref() == Some(tree.project_id()) {
                            let files = files
                                .as_ref()
                                .filter(|files| files.project_id == tree.project_id())
                                .ok_or(Code::PullEditorUnknown)?;
                            match &files.worktree_id {
                                Some(id) if id != &tree.id => Vec::new(),
                                Some(_) if !files.files.is_empty() => files.files.clone(),
                                _ => return Err(Code::PullEditorUnknown.into()),
                            }
                        } else {
                            Vec::new()
                        }
                    };
                    let drafts = office
                        .drafts
                        .of_checkout(workspace.data(), &tree.checkout()?)
                        .map_err(|_| Code::PullEditorUnknown)?;
                    Ok((
                        workspace::push::pull::Local {
                            buffers,
                            drafts,
                            resident,
                        },
                        reservation,
                    ))
                });
        if matches!(result, Ok(Answer::Pushed { .. })) {
            if let Some(resident) = resident {
                resident.note(forest_news::Kind::Pushed);
            }
        }
        result
    })
    .await
}

#[tauri::command]
async fn worktree_remove(
    app: tauri::AppHandle,
    diagnostics: State<'_, Diagnostics>,
    worktree_id: String,
    expected: String,
) -> Result<RemovedWorktree, Fault> {
    let removed = blocking(move || {
        app.state::<Office>()
            .remove_worktree(&workspace(&app)?, &worktree_id, &expected)
    });
    diagnostics.measure(Action::WorktreeRemove, removed).await
}

#[derive(serde::Serialize)]
struct SessionTab {
    key: String,
    checkout: String,
    agent: Agent,
    opened: Option<Opened>,
    closed: bool,
    recoverable: bool,
}

#[tauri::command]
async fn terminal_tabs(
    app: tauri::AppHandle,
    worktree_id: String,
) -> Result<Vec<SessionTab>, Fault> {
    blocking(move || {
        let workspace = workspace(&app)?;
        let tree = workspace.resolve(&worktree_id)?;
        app.state::<Office>().session_tabs(&workspace, &tree)
    })
    .await
}

impl Office {
    fn session_tabs(
        &self,
        workspace: &Workspace,
        tree: &workspace::Worktree,
    ) -> Result<Vec<SessionTab>, Fault> {
        let mut terminals = self.terminal()?;
        let mut slots = session_slots::list(workspace, tree)?;
        let mut opened: HashMap<_, _> = terminals.attached_in(tree).into_iter().collect();
        let mut tabs = Vec::new();
        let mut removed = HashSet::new();
        for slot in &slots {
            let first = slot.id.is_empty();
            let scoped = if first {
                tree.clone()
            } else {
                tree.clone().for_session(&slot.id)?
            };
            let checkout = scoped.checkout()?;
            let recoverable = if slot.closed {
                let data = session_slots::data(workspace.data(), !first);
                let offer = match terminals.conversation_check(&scoped) {
                    Err(offer) => offer,
                    Ok(_) if slot.agent == Agent::Shell => conversation::Offer::None,
                    Ok(_) if slot.agent == Agent::ClaudeCode => terminals
                        .claude_records(&scoped)
                        .record(&data, &scoped)?
                        .offer(),
                    Ok(conversations) => conversations.offer(&data, &checkout, None),
                };
                let saved = match offer {
                    conversation::Offer::None => false,
                    conversation::Offer::Unsure if slot.agent == Agent::Codex => {
                        conversation::Conversations::has_saved_record(&data, &checkout)
                    }
                    _ => true,
                };
                let keep = saved
                    || self
                        .assignments()?
                        .list(&data)?
                        .iter()
                        .any(|draft| draft.belongs_to(&checkout));
                if !keep && !first {
                    removed.insert(slot.id.clone());
                    continue;
                }
                keep
            } else {
                false
            };
            tabs.push(SessionTab {
                checkout,
                opened: opened.remove(&scoped.id),
                key: scoped.id,
                agent: slot.agent,
                closed: slot.closed,
                recoverable,
            });
        }
        if !removed.is_empty() {
            slots.retain(|slot| !removed.contains(&slot.id));
            session_slots::save(workspace, tree, &slots)?;
        }
        Ok(tabs)
    }
}

#[cfg(test)]
#[test]
fn closed_slots_are_hidden_retained_or_pruned_after_reload() {
    use crate::workspace::tests::Fixture;
    let fixture = Fixture::new(true);
    let room = fixture.register();
    let workspace = fixture.workspace();
    let tree = workspace.resolve(&room.id).unwrap();
    let extra = |agent| {
        let slot = session_slots::create(&workspace, &tree, agent).unwrap();
        tree.clone().for_session(&slot.id).unwrap()
    };
    let saved = extra(Agent::ClaudeCode);
    let empty = extra(Agent::Codex);
    let shell = extra(Agent::Shell);
    let with_draft = extra(Agent::Codex);
    let data = session_slots::data(workspace.data(), true);
    claude_conversation::Store::default()
        .record(&data, &saved)
        .unwrap()
        .remember(claude_conversation::new_id().unwrap())
        .unwrap();
    let instruction = serde_json::from_value(serde_json::json!({
        "id": claude_conversation::new_id().unwrap().to_string(), "text": "Save this draft"
    }))
    .unwrap();
    let mut assignments = task::Assignments::default();
    let draft = assignments
        .create(&data, instruction, "fern".into(), Agent::Codex)
        .unwrap();
    assignments
        .created(&data, draft, Ok(&with_draft.room()))
        .unwrap();
    for (tree, agent) in [
        (&tree, Agent::Codex),
        (&saved, Agent::ClaudeCode),
        (&empty, Agent::Codex),
        (&shell, Agent::Shell),
        (&with_draft, Agent::Codex),
    ] {
        session_slots::set_closed(&workspace, tree, agent, true).unwrap();
    }

    let reopened = fixture.workspace();
    let tabs = Office::default().session_tabs(&reopened, &tree).unwrap();
    assert_eq!(tabs.len(), 3);
    assert!(tabs[0].closed && !tabs[0].recoverable && tabs[0].key == tree.id);
    assert!(tabs[1].closed && tabs[1].recoverable && tabs[1].key == saved.id);
    assert!(tabs[2].closed && tabs[2].recoverable && tabs[2].key == with_draft.id);
    assert!(session_slots::resolve(&reopened, &empty.id).is_err());
    assert!(session_slots::resolve(&reopened, &shell.id).is_err());
    session_slots::set_closed(&reopened, &saved, Agent::ClaudeCode, false).unwrap();
    let tabs = Office::default()
        .session_tabs(&fixture.workspace(), &tree)
        .unwrap();
    assert!(!tabs[1].closed);
}

#[tauri::command]
async fn terminal_add(
    app: tauri::AppHandle,
    worktree_id: String,
    agent: Agent,
) -> Result<SessionTab, Fault> {
    blocking(move || {
        let workspace = workspace(&app)?;
        let tree = workspace.resolve(&worktree_id)?;
        let office = app.state::<Office>();
        let mut terminals = office.terminal()?;
        workspace.check_registered(&tree)?;
        terminals.check_start_allowed(&tree)?;
        tree.verify()?;
        let slot = session_slots::create(&workspace, &tree, agent)?;
        let scoped = tree.for_session(&slot.id)?;
        Ok(SessionTab {
            checkout: scoped.checkout()?,
            key: scoped.id,
            agent,
            opened: None,
            closed: false,
            recoverable: false,
        })
    })
    .await
}

#[tauri::command]
async fn terminal_end(
    app: tauri::AppHandle,
    worktree_id: String,
    id: Option<u32>,
    confirmed: bool,
) -> Result<bool, Fault> {
    blocking(move || {
        let workspace = workspace(&app)?;
        let (tree, agent) = session_slots::resolve(&workspace, &worktree_id)?;
        let office = app.state::<Office>();
        let mut terminals = office.terminal()?;
        workspace.check_registered(&tree)?;
        terminals.close(&tree, id, confirmed, |running| {
            let agent = match running.or(agent) {
                Some(agent) => agent,
                None => agent::selected(&workspace, &tree)?.unwrap_or_default(),
            };
            session_slots::set_closed(&workspace, &tree, agent, true)
        })
    })
    .await
}

#[tauri::command]
async fn terminal_reopen(app: tauri::AppHandle, worktree_id: String) -> Result<(), Fault> {
    blocking(move || {
        let workspace = workspace(&app)?;
        let (tree, selected) = session_slots::resolve(&workspace, &worktree_id)?;
        let office = app.state::<Office>();
        let mut terminals = office.terminal()?;
        workspace.check_registered(&tree)?;
        terminals.check_start_allowed(&tree)?;
        session_slots::set_closed(&workspace, &tree, selected.unwrap_or_default(), false)
    })
    .await
}

#[tauri::command]
async fn terminal_attach(
    app: tauri::AppHandle,
    worktree_id: String,
) -> Result<Option<Opened>, Fault> {
    blocking(move || {
        let (tree, _) = session_slots::resolve(&workspace(&app)?, &worktree_id)?;
        app.state::<Office>().terminal()?.attach(&tree)
    })
    .await
}

#[tauri::command]
async fn session_agent(
    app: tauri::AppHandle,
    worktree_id: String,
    selected: Option<Agent>,
) -> Result<agent::Choice, Fault> {
    blocking(move || {
        let workspace = workspace(&app)?;
        let (tree, agent) = session_slots::resolve(&workspace, &worktree_id)?;
        if let Some(agent) = agent {
            if selected.is_some_and(|selected| selected != agent) {
                return Err(Code::AgentSelection.into());
            }
            return Ok(agent::Choice::fixed(agent));
        }
        if let Some(selected) = selected {
            if selected == Agent::Shell {
                return Err(Code::AgentSelection.into());
            }
            let office = app.state::<Office>();
            let mut terminals = office.terminal()?;
            workspace.check_registered(&tree)?;
            terminals.check_agent_change(&tree)?;
            // A checkout can appear in a refresh while Git is still creating it.
            let _creation = workspace
                .try_lock("worktrees.lock")
                .map_err(|_| Code::AgentSelection)?;
            agent::select(&workspace, &tree, selected)?;
        }
        agent::Choice::read(&workspace, &tree)
    })
    .await
}

#[tauri::command]
async fn terminal_start(
    app: tauri::AppHandle,
    worktree_id: String,
    previous_id: Option<u32>,
    resume: bool,
    cols: u16,
    rows: u16,
    assignment: Option<task::Assignment>,
    expected_agent: Option<Agent>,
) -> Result<Opened, Fault> {
    let worker = app.clone();
    let started = blocking(move || {
        let workspace = workspace(&worker)?;
        let (tree, _) = session_slots::resolve(&workspace, &worktree_id)?;
        let office = worker.state::<Office>();
        match assignment {
            Some(assignment) => office.start_assignment(
                &workspace,
                tree,
                assignment,
                previous_id,
                resume,
                (cols, rows),
                expected_agent,
            ),
            None => office.start_terminal(
                &workspace,
                tree,
                previous_id,
                resume,
                (cols, rows),
                None,
                expected_agent,
            ),
        }
    });
    app.state::<Diagnostics>()
        .measure(Action::TerminalStart, started)
        .await
}

/// Whether a conversation can go on in a worktree where no session runs.
#[tauri::command]
async fn conversation_offer(
    app: tauri::AppHandle,
    diagnostics: State<'_, Diagnostics>,
    worktree_id: String,
    expected_agent: Option<Agent>,
) -> Result<conversation::Offer, Fault> {
    let began = Instant::now();
    let offer = blocking(move || {
        let workspace = workspace(&app)?;
        let (tree, agent) = session_slots::resolve(&workspace, &worktree_id)?;
        let office = app.state::<Office>();
        let mut terminals = office.terminal()?;
        let chosen = match agent {
            Some(agent) => agent,
            None => agent::selected(&workspace, &tree)?.ok_or(Code::AgentSelection)?,
        };
        if expected_agent.is_some_and(|expected| expected != chosen) {
            return Err(Code::AgentSelection.into());
        }
        if chosen == Agent::Shell {
            return Ok(conversation::Offer::None);
        }
        let data = session_slots::data(workspace.data(), tree.is_secondary_session());
        let check = terminals.conversation_check(&tree);
        let claude = terminals.claude_records(&tree);
        drop(terminals);
        Ok(match check {
            Ok(_) if chosen == Agent::ClaudeCode => claude.record(&data, &tree)?.offer(),
            Ok(conversations) => conversations.offer(
                &data,
                &tree.checkout()?,
                codex::home().as_deref().map(|home| conversation::Recovery {
                    home,
                    folder: &tree.path,
                }),
            ),
            Err(offer) => offer,
        })
    })
    .await;
    diagnostics.record(
        Action::ConversationOffer,
        began,
        match &offer {
            Ok(conversation::Offer::Unwritten) => Some(Code::ConversationNotSaved),
            Ok(conversation::Offer::Newer) => Some(Code::ConversationNewer),
            Ok(_) => None,
            Err(error) => Some(error.code),
        },
    );
    offer
}

#[tauri::command]
fn terminal_read(
    app: tauri::AppHandle,
    office: State<Office>,
    worktree_id: String,
    id: u32,
    from: u64,
    hidden: bool,
) -> Result<Response, Fault> {
    let (output, accepted) = {
        let mut terminals = office.terminal()?;
        let output = terminals.read(&worktree_id, id, from, hidden)?;
        (output, terminals.take_accepted_tasks())
    };
    save_task_receipts(app, accepted);
    Ok(output)
}

#[tauri::command]
fn terminal_activity(
    app: tauri::AppHandle,
    office: State<Office>,
    all: Option<bool>,
) -> Result<HashMap<String, Condition>, Fault> {
    let (conditions, accepted) = {
        let mut terminals = office.terminal()?;
        let conditions = if all.unwrap_or(false) {
            terminals.activity_by_session()
        } else {
            terminals.activity()
        };
        (conditions, terminals.take_accepted_tasks())
    };
    save_task_receipts(app, accepted);
    Ok(conditions)
}

fn save_task_receipts(app: tauri::AppHandle, accepted: Vec<(bool, String)>) {
    if !accepted.is_empty() {
        tauri::async_runtime::spawn_blocking(move || -> Result<(), Fault> {
            let workspace = workspace(&app)?;
            let office = app.state::<Office>();
            let mut assignments = office.assignments()?;
            for (secondary, id) in accepted {
                let _ =
                    assignments.accepted(&session_slots::data(workspace.data(), secondary), &id);
            }
            Ok(())
        });
    }
}

#[tauri::command]
fn terminal_write(
    office: State<Office>,
    worktree_id: String,
    id: u32,
    bytes: Vec<u8>,
) -> Result<usize, Fault> {
    office.terminal()?.write(&worktree_id, id, &bytes)
}

#[tauri::command]
async fn terminal_review(
    app: tauri::AppHandle,
    worktree_id: String,
    id: u32,
    action: terminal::ReviewAction,
) -> Result<terminal::ReviewReply, Fault> {
    blocking(move || {
        let office = app.state::<Office>();
        let request = match office.terminal()?.begin_review(worktree_id, id, action) {
            terminal::ReviewStart::Reply(reply) => return Ok(reply),
            terminal::ReviewStart::Send(request) => request,
        };
        let outcome = request.deliver(|write| {
            office
                .terminal()
                .map_err(|_| terminal::ReviewReply::Unavailable)?
                .commit_review(&request, write)
        });
        office.terminal()?.finish_review(&request, outcome);
        Ok(outcome)
    })
    .await
}

#[tauri::command]
fn terminal_resize(
    office: State<Office>,
    worktree_id: String,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), Fault> {
    office.terminal()?.resize(&worktree_id, id, cols, rows)
}

/// The sessions that quitting now would end.
#[tauri::command]
fn quit_check(office: State<Office>) -> Result<Vec<Ending>, Fault> {
    Ok(office.terminal()?.ending())
}

/// Refused when a session is running that the user has not agreed to end.
#[tauri::command]
fn quit_approve(office: State<Office>, ids: Option<Vec<u32>>) -> Result<Option<bool>, Fault> {
    office.approve_quit(ids.as_deref())
}

/// The window stayed after the approval, so sessions may start and quitting asks again.
#[tauri::command]
fn quit_cancel(office: State<Office>) -> Result<(), Fault> {
    office.cancel_quit()
}

#[tauri::command]
async fn quit_destroy(window: tauri::WebviewWindow) -> Result<(), Fault> {
    blocking(move || {
        // A later start or a click on the Dock icon must not show the window again meanwhile: it
        // would stay, and the app with it.
        let office = window.state::<Office>();
        if !office.is_approved() {
            return Err(Code::NoAnswer.into());
        }
        office.leaving.store(true, Ordering::SeqCst);
        let destroyed = destroy(&window);
        if destroyed.is_err() {
            office.leaving.store(false, Ordering::SeqCst);
        }
        destroyed
    })
    .await
}

#[tauri::command]
async fn update_restart(
    window: tauri::WebviewWindow,
    relaunch: bool,
) -> Result<(), update::Failure> {
    #[cfg(any(target_os = "macos", windows))]
    return tauri::async_runtime::spawn_blocking(move || {
        let office = window.state::<Office>();
        if !office.is_approved() {
            return Err(update::Failure::Busy);
        }
        #[cfg(target_os = "macos")]
        update::install(window.app_handle())?;
        // The installer replaces files, so the sessions end before it starts. It also starts the
        // app again if asked to, so the app does not.
        #[cfg(windows)]
        {
            let alone = office.git_work.try_write();
            let alone = alone.map_err(|_| update::Failure::Busy)?;
            update::install(window.app_handle(), relaunch, || office.stop_terminals())?;
            // No commit or push may start while the app is closing for the installer.
            std::mem::forget(alone);
        }
        office.leaving.store(true, Ordering::SeqCst);
        #[cfg(target_os = "macos")]
        office.restarting.store(relaunch, Ordering::SeqCst);
        if destroy(&window).is_err() {
            // The replacement has already succeeded. Finish the approved quit even if
            // WebKit could not close its window the usual way.
            if let Ok(data) = window.app_handle().path().app_data_dir() {
                office.drafts.window_closed(&data);
            }
            window.app_handle().exit(0);
        }
        Ok(())
    })
    .await
    .map_err(|_| update::Failure::Install)?;

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (window, relaunch);
        Err(update::Failure::Unavailable)
    }
}

fn destroy(window: &tauri::WebviewWindow) -> Result<(), Fault> {
    #[cfg(target_os = "macos")]
    {
        window
            .hide()
            .map_err(|error| Fault::said(Code::System, error))?;
        // Read visibility on the window thread, then give WebKit time to drain display-link
        // callbacks before the window and its scrolling tree are destroyed.
        if !matches!(window.is_visible(), Ok(false)) {
            let _ = window.show();
            return Err(Code::NoAnswer.into());
        }
        std::thread::sleep(Duration::from_millis(120));
        if !matches!(window.is_visible(), Ok(false)) {
            let _ = window.show();
            return Err(Code::NoAnswer.into());
        }
    }
    window.destroy().map_err(|error| {
        #[cfg(target_os = "macos")]
        let _ = window.show();
        Fault::said(Code::System, error)
    })
}

/// The editor tells which files it holds changes of that are not on disk, if any.
#[tauri::command]
fn quit_unsaved(
    office: State<Office>,
    project_id: Option<String>,
    worktree_id: Option<String>,
    files: Option<Vec<String>>,
) -> Result<(), Fault> {
    // This order keeps the project flag and the worktree paths consistent for readers.
    let mut unsaved = office.unsaved.lock().map_err(|_| Code::NoAnswer)?;
    let mut unsaved_files = office.unsaved_files.lock().map_err(|_| Code::NoAnswer)?;
    *unsaved_files = project_id.as_ref().map(|project_id| UnsavedFiles {
        project_id: project_id.clone(),
        worktree_id,
        files: files.unwrap_or_default(),
    });
    *unsaved = project_id;
    Ok(())
}

/// The page speaks another language now, or says at its start which one it speaks. Nothing else
/// changes. Runs on the main thread, as the menu bar needs.
#[tauri::command]
fn language_set(
    app: tauri::AppHandle,
    choice: String,
    words: menu::Words,
    nudge_words: Option<[String; 2]>,
) -> Result<(), Fault> {
    #[cfg(target_os = "macos")]
    if let Some(words) = nudge_words {
        nudge::words(&app, words);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = nudge_words;
    let menu = menu::build(&app, &choice, &words).and_then(|menu| app.set_menu(menu));
    // For a later start that finds this app stuck. Without them it speaks English.
    if let Ok(data) = app.path().app_data_dir() {
        let _ = stuck::keep(&data, &words.stuck);
    }
    if let Ok(mut known) = app.state::<Office>().words.lock() {
        *known = Some(words);
    }
    menu.map(drop)
        .map_err(|error| Fault::said(Code::System, error))
}

/// Sessions that cannot be read may be running, so they count.
fn has_sessions(app: &tauri::AppHandle) -> bool {
    app.state::<Office>()
        .terminal()
        .map_or(true, |mut terminals| !terminals.ending().is_empty())
}

impl Office {
    fn page_asked(&self) {
        if let Ok(mut close) = self.close.lock() {
            if *close == CloseRequest::Idle {
                *close = CloseRequest::Pending(std::time::SystemTime::now());
            }
        }
    }

    fn approve_quit(&self, ids: Option<&[u32]>) -> Result<Option<bool>, Fault> {
        let mut close = self.close.lock().map_err(|_| Fault::from(Code::NoAnswer))?;
        if !matches!(*close, CloseRequest::Pending(_)) {
            return Ok(None);
        }
        // A user who agrees with the sessions unreadable has agreed to end all of them.
        let approved = match ids {
            Some(ids) => self.terminal()?.approve_quit(ids),
            None => {
                if let Ok(mut terminal) = self.terminal() {
                    terminal.approve_quit_unread();
                }
                true
            }
        };
        if approved {
            *close = CloseRequest::Approved;
        }
        Ok(Some(approved))
    }

    fn cancel_quit(&self) -> Result<(), Fault> {
        let mut close = self.close.lock().map_err(|_| Fault::from(Code::NoAnswer))?;
        let terminal = self.terminal().map(|mut terminal| terminal.cancel_quit());
        *close = CloseRequest::Idle;
        terminal
    }

    fn is_approved(&self) -> bool {
        self.close
            .lock()
            .is_ok_and(|close| *close == CloseRequest::Approved)
    }

    /// The later start has waited long enough. Only a request still awaiting a decision can expire.
    fn expire_quit(&self, sent: std::time::SystemTime) -> bool {
        let Ok(mut close) = self.close.lock() else {
            return false;
        };
        if !single::expiry_current(sent)
            || !matches!(*close, CloseRequest::Pending(begun) if begun <= sent)
        {
            return false;
        }
        *close = CloseRequest::Expired;
        true
    }

    /// The window is closing for good.
    fn is_leaving(&self) -> bool {
        self.leaving.load(Ordering::SeqCst) || self.is_approved()
    }

    /// Whether a later start may end because this app stays. Not while the page may still let it
    /// quit: then neither app would be there.
    fn is_staying(&self) -> bool {
        !self.leaving.load(Ordering::SeqCst)
            && self
                .close
                .lock()
                .is_ok_and(|close| matches!(*close, CloseRequest::Idle | CloseRequest::Expired))
    }

    fn stop_terminals(&self) {
        let finish = self
            .terminal()
            .map(|mut terminals| terminals.take_shutdown());
        if let Ok(finish) = finish {
            finish();
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn must_ask(&self, has_window: bool) -> bool {
        // An edit can be visible before its first IPC reaches Rust. The window can
        // decide from the current buffer and approve under the terminal lock.
        if has_window {
            return true;
        }
        self.stop_terminals();
        false
    }

    fn finish_exit(&self, event: &RunEvent) {
        if matches!(event, RunEvent::Exit) {
            self.pushes.stop();
            self.stop_terminals();
            if let Some(news) = self.news.get() {
                news.view(forest_news::Action::Read);
            }
        }
    }
}

/// Whether quitting without closing the window would lose something. Once the window is gone,
/// its questions have been answered.
#[cfg(target_os = "macos")]
fn must_ask(app: &tauri::AppHandle) -> bool {
    app.state::<Office>()
        .must_ask(app.get_webview_window("office").is_some())
}

#[cfg(test)]
#[test]
fn appkit_asks_the_open_window_before_the_first_edit_is_reported() {
    let office = Office::default();
    assert!(office.must_ask(true));
    assert!(!office.must_ask(false));
}

#[cfg(test)]
#[test]
fn a_later_start_ends_only_for_an_app_that_stays() {
    let office = Office::default();
    assert!(office.is_staying());
    // Until the page has answered, the window may be shown but is no reason to end.
    office.page_asked();
    assert!(!office.is_staying() && !office.is_leaving());
    // A delayed page can approve until a later start explicitly expires the request.
    let sent = std::time::SystemTime::now();
    assert!(!office.expire_quit(sent - Duration::from_secs(3)));
    assert!(office.expire_quit(sent));
    assert!(office.is_staying());
    assert_eq!(office.approve_quit(Some(&[])).unwrap(), None);
    assert_eq!(office.approve_quit(None).unwrap(), None);
    office.cancel_quit().unwrap();
    // Approved: the window goes, unless the page takes that back.
    office.page_asked();
    assert_eq!(office.approve_quit(Some(&[])).unwrap(), Some(true));
    assert!(!office.expire_quit(std::time::SystemTime::now()));
    assert!(!office.is_staying() && office.is_leaving());
    office.cancel_quit().unwrap();
    assert!(office.is_staying() && !office.is_leaving());
    // Sessions that cannot be read approve nothing, and the window goes all the same.
    std::thread::scope(|scope| {
        let broken = scope.spawn(|| {
            let _held = office.terminal();
            panic!("the lock breaks");
        });
        assert!(broken.join().is_err());
    });
    office.page_asked();
    assert!(office.approve_quit(Some(&[])).is_err() && !office.is_leaving());
    office.leaving.store(true, Ordering::SeqCst);
    assert!(!office.is_staying() && office.is_leaving());
}

/// The window asks about unsaved files and live sessions, then closes itself.
fn request_quit(app: &tauri::AppHandle) {
    if let Some(window) = staying(app) {
        show_window(&window);
        let _ = window.close();
    }
}

/// For a later start of the app, and for a click on its Dock icon. Whether there is a window.
fn bring_forward(app: &tauri::AppHandle) -> bool {
    let Some(window) = staying(app) else {
        return false;
    };
    show_window(&window);
    true
}

/// The window shows the app's own page, and in a debug build the development server's. Windows has
/// the page at `http://tauri.localhost`: tauri 2.13.1 `src/protocol/mod.rs:33-36`, with
/// `useHttpsScheme` left off. A port or a name would leave the app's own pages for the network.
fn may_show(url: &tauri::Url, windows: bool, debug: bool) -> bool {
    let own = if windows {
        url.scheme() == "http"
            && url.host_str() == Some("tauri.localhost")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    own || (debug && url.origin().ascii_serialization() == "http://127.0.0.1:1420")
}

#[cfg(test)]
#[test]
fn the_window_shows_only_the_apps_own_page() {
    let shows = |url: &str, windows, debug| may_show(&url.parse().unwrap(), windows, debug);
    assert!(shows("tauri://localhost/", false, false));
    assert!(!shows("http://tauri.localhost/", false, false));
    assert!(shows("http://tauri.localhost/", true, false));
    assert!(shows("http://tauri.localhost/index.html#a", true, false));
    for other in [
        "tauri://localhost/",
        "https://tauri.localhost/",
        "http://tauri.localhost:8080/",
        "http://someone@tauri.localhost/",
        "http://:secret@tauri.localhost/",
        "http://tauri.localhost./",
        "http://a.tauri.localhost/",
        "http://tauri.localhost.example.com/",
        "http://localhost/",
        "http://ipc.localhost/",
        "about:blank",
    ] {
        assert!(!shows(other, true, false), "{other}");
    }
    for windows in [false, true] {
        assert!(shows("http://127.0.0.1:1420/", windows, true));
        assert!(!shows("http://127.0.0.1:1420/", windows, false));
    }
}

/// The window, unless it is just closing for good.
fn staying(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("office")
        .filter(|_| !app.state::<Office>().is_leaving())
}

fn show_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    let _ = window.app_handle().show();
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// Whether this is the only app on its data folder. Otherwise the other one has come forward.
fn is_first(app: &tauri::AppHandle, import_needs_lock: bool) -> bool {
    let started = app
        .path()
        .app_data_dir()
        .map_err(std::io::Error::other)
        .and_then(|data| single::start(&data, Duration::from_secs(15)));
    match started {
        Ok(single::Start::First(first)) => {
            let app = app.clone();
            first.listen(move |question| {
                use single::Answer;
                if app.state::<Office>().is_leaving() {
                    return Answer::Leaving;
                }
                let (answer, shown) = mpsc::channel();
                let window = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let office = window.state::<Office>();
                    let reply = match question {
                        _ if office.is_leaving() => Answer::Leaving,
                        single::Question::Show if bring_forward(&window) => Answer::Shown,
                        single::Question::Still
                            if office.is_staying() && staying(&window).is_some() =>
                        {
                            Answer::Staying
                        }
                        single::Question::Expire(sent) if single::expiry_current(sent) => {
                            if office.expire_quit(sent) {
                                let _ = window.emit_to("office", "quit-expired", ());
                            }
                            if office.is_staying() && bring_forward(&window) {
                                Answer::Staying
                            } else if office.is_leaving() {
                                Answer::Leaving
                            } else {
                                Answer::Silent
                            }
                        }
                        _ => Answer::Silent,
                    };
                    let _ = answer.send(reply);
                });
                shown.recv().unwrap_or(Answer::Silent)
            });
            true
        }
        Ok(single::Start::Shown) => false,
        Ok(single::Start::Stuck) => {
            eprintln!("Mossband is already running and does not answer.");
            if let Ok(data) = app.path().app_data_dir() {
                stuck::show(&stuck::kept(&data));
            }
            false
        }
        Err(error) => {
            eprintln!("Mossband cannot tell whether it is already running: {error}");
            if import_needs_lock {
                stuck::show(&stuck::Notice {
                    title: "Mossband could not open its data folder".into(),
                    text: "Check that the folder is accessible, then open Mossband again.".into(),
                    button: "OK".into(),
                });
            }
            !import_needs_lock
        }
    }
}

fn main() {
    use workspace::changes::commit;
    use workspace::push::pull;
    if std::env::args_os()
        .nth(1)
        .is_some_and(|flag| flag == pull::HELPER_FLAG)
    {
        return pull::run_helper();
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|flag| flag == commit::HELPER_FLAG)
    {
        return commit::run_helper();
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|flag| flag == claude_activity::HOOK_FLAG)
    {
        return claude_activity::run_hook();
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|flag| flag == codex::hook::HOOK_FLAG)
    {
        return codex::hook::run_hook();
    }
    let context = tauri::generate_context!();
    #[cfg(any(target_os = "macos", windows))]
    if std::env::args_os()
        .nth(1)
        .is_some_and(|flag| flag == "--verify-update")
    {
        let args = std::env::args_os().skip(2).collect::<Vec<_>>();
        let [manifest, archive, target] = args.as_slice() else {
            std::process::exit(2);
        };
        if let Err(failure) = update::verify_release(
            context,
            manifest.as_ref(),
            archive.as_ref(),
            target.to_str().unwrap_or(""),
        ) {
            eprintln!("Update artifact verification failed: {failure:?}");
            std::process::exit(1);
        }
        return;
    }
    let builder = tauri::Builder::default()
        .manage(Office::default())
        .manage(Diagnostics::default())
        .plugin(tauri_plugin_dialog::init());
    #[cfg(any(target_os = "macos", windows))]
    let builder = builder
        .manage(update::Updates::default())
        .plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        .menu(|app| {
            #[cfg(any(target_os = "linux", windows))]
            return menu::initial(app);
            #[cfg(target_os = "macos")]
            {
                let menu = Menu::default(app)?;
                if let Some(MenuItemKind::Submenu(application)) = menu.items()?.first() {
                    // Route the app menu's Quit through the same questions as window close.
                    let quit = application.items()?.len() - 1;
                    application.remove_at(quit)?;
                    application.insert(
                        &tauri::menu::MenuItem::with_id(
                            app,
                            menu::UPDATE,
                            "Check for updates",
                            true,
                            None::<&str>,
                        )?,
                        1,
                    )?;
                    let quit_label = format!("Quit {}", app.package_info().name);
                    application.append(&menu::quit(app, &quit_label)?)?;
                }
                Ok(menu)
            }
        })
        .on_menu_event(|app, event| {
            if event.id() == menu::QUIT {
                request_quit(app);
            } else if event.id() == menu::UPDATE {
                bring_forward(app);
                let _ = app.emit_to("office", "check-for-updates", ());
            } else if let Some(choice) = event.id().as_ref().strip_prefix(menu::LANGUAGE) {
                // The page changes its language and answers with language_set.
                let _ = app.emit_to("office", "language", choice);
            }
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                window.state::<Office>().pushes.stop();
                workspace::changes::commit::stop();
            }
            if matches!(event, WindowEvent::Focused(false) | WindowEvent::Destroyed) {
                window.state::<Office>().find.stop();
            }
            #[cfg(target_os = "macos")]
            if matches!(event, WindowEvent::Focused(_) | WindowEvent::Destroyed) {
                nudge::wake();
            }
            if matches!(event, WindowEvent::Destroyed) {
                if let Ok(data) = window.app_handle().path().app_data_dir() {
                    window.state::<Office>().drafts.window_closed(&data);
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                window.state::<Office>().page_asked();
                // The page asks and then destroys the window. Until it listens, as after a
                // reload, closing must not end a session unasked.
                if has_sessions(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            display::watch(app.handle());
            let window = &app.config().app.windows[0];
            let builder = WebviewWindowBuilder::from_config(app, window)?;
            // Windows opens a window larger than the screen, or half under the taskbar. A laptop at
            // 1920 by 1080 and 150% has no room for the height the window asks for.
            #[cfg(windows)]
            let builder = builder.prevent_overflow().center();
            builder
                .on_navigation(|url| may_show(url, cfg!(windows), cfg!(debug_assertions)))
                .initialization_script(format!(
                    "window.__MOSSBAND_VERSION__ = {};",
                    serde_json::to_string(&app.package_info().version.to_string())?
                ))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                // A page that loads again has no question open, no close under way and no file open.
                .on_page_load(|window, payload| {
                    if payload.event() == PageLoadEvent::Started {
                        let office = window.state::<Office>();
                        if let Ok(data) = window.path().app_data_dir() {
                            office.drafts.reset_window(&data);
                        }
                        let _ = office.cancel_quit();
                        if let Ok(mut unsaved) = office.unsaved.lock() {
                            *unsaved = None;
                            if let Ok(mut files) = office.unsaved_files.lock() {
                                *files = None;
                            }
                        };
                        office.find.stop();
                    }
                })
                .build()?;
            #[cfg(target_os = "macos")]
            quit::guard_termination(app.handle());
            if let Ok(workspace) = workspace(app.handle()) {
                // Nothing waits for it, and a list without a backup is no reason not to start.
                tauri::async_runtime::spawn_blocking(move || workspace.back_up());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            display::display_preferences,
            #[cfg(target_os = "macos")]
            nudge::nudge_settings,
            #[cfg(target_os = "macos")]
            nudge::nudge_lower,
            #[cfg(target_os = "macos")]
            nudge::nudge_take_open,
            diagnostics::diagnostics_preview,
            diagnostics::diagnostics_save,
            office_snapshot,
            project_register,
            project_unregister,
            outside_agents,
            session_load,
            session_tokens,
            outside_register,
            projects_damage,
            projects_restore,
            readiness,
            worktree_create,
            worktree_suggest_branch,
            task::task_create,
            task::task_drafts,
            task::task_discard,
            worktree_removal,
            forest_news,
            worktree_changes,
            worktree_commit,
            worktree_push,
            worktree_remove,
            worktree_start,
            editor_list,
            editor_read,
            editor_image,
            editor_web_link,
            editor_find,
            editor_find_stop,
            editor_open,
            editor_version,
            editor_save,
            editor_draft,
            editor_recovery,
            editor_recovery_preview,
            editor_recovery_open,
            terminal_attach,
            terminal_tabs,
            terminal_add,
            terminal_end,
            terminal_reopen,
            session_agent,
            terminal_start,
            conversation_offer,
            terminal_read,
            terminal_activity,
            terminal_write,
            terminal_review,
            terminal_resize,
            quit_check,
            quit_unsaved,
            quit_approve,
            quit_cancel,
            quit_destroy,
            update::update_check,
            update::update_download,
            update::update_cancel,
            update_restart,
            language_set
        ])
        .build(context)
        .expect("initialize Mossband");
    #[cfg(target_os = "macos")]
    let import_legacy = !cfg!(debug_assertions) && app.config().identifier == migration::RELEASE_ID;
    #[cfg(not(target_os = "macos"))]
    let import_legacy = false;
    // Tauri runs setup from the event loop. Take the lock and import before it
    // creates the window or WebKit opens its store.
    if !is_first(app.handle(), import_legacy) {
        return;
    }
    #[cfg(target_os = "macos")]
    if import_legacy {
        let imported = app
            .path()
            .app_data_dir()
            .and_then(|data| Ok((data, app.path().home_dir()?)))
            .map_err(std::io::Error::other)
            .and_then(|(data, home)| migration::migrate(&data, &home));
        if let Err(error) = imported {
            let text = match error.kind() {
                std::io::ErrorKind::WouldBlock => "Quit the previous Mossband app and let any Git operation finish, then open this copy again.",
                std::io::ErrorKind::InvalidData => "The old app's Git records changed after the import was interrupted. Both copies are safe. See the migration instructions in the Mossband release plan before retrying.",
                _ => "Mossband could not copy its previous data. The originals are still in place. Check that the disk has space and the app data folders are accessible, then open Mossband again.",
            };
            eprintln!("Mossband data migration: {error}");
            stuck::show(&stuck::Notice {
                title: "Mossband data import".into(),
                text: text.into(),
                button: "OK".into(),
            });
            return;
        }
    }
    if let Ok(data) = app.path().app_data_dir() {
        let window = app.handle().clone();
        if let Ok(news) = forest_news::News::open(&data, move || {
            let _ = window.emit_to("office", "forest-news-changed", ());
        }) {
            let _ = app.state::<Office>().news.set(news);
        }
    }
    #[cfg(target_os = "macos")]
    nudge::start(app.handle());
    let events = |app: &tauri::AppHandle, event| {
        app.state::<Office>().finish_exit(&event);
        #[cfg(target_os = "macos")]
        if matches!(event, RunEvent::Exit) {
            nudge::stop(app);
        }
        // macOS sends this instead of starting an app that runs already, and for the Dock icon.
        #[cfg(target_os = "macos")]
        if matches!(event, RunEvent::Reopen { .. }) {
            bring_forward(app);
        }
    };
    #[cfg(target_os = "macos")]
    {
        let handle = app.handle().clone();
        let code = app.run_return(events);
        if handle.state::<Office>().restarting.load(Ordering::SeqCst) {
            // Relaunch only after normal draft, terminal and WebKit shutdown.
            tauri::process::restart(&handle.env());
        }
        std::process::exit(code);
    }
    #[cfg(not(target_os = "macos"))]
    app.run(events);
}
