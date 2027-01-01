//! Keeps instructions that the user confirmed before Git or Codex can change anything.

#[cfg(windows)]
use crate::held_folder;
use crate::{
    agent::Agent,
    blocking,
    conversation::Thread,
    fault::{Code, Fault},
    terminal::Opened,
    workspace::{self, CreatedSpot, Room, Workspace, Worktree},
    Office,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::MutexGuard,
    time::{SystemTime, UNIX_EPOCH},
};
#[cfg(unix)]
use std::{
    fs::OpenOptions,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
};
use tauri::Manager;
#[cfg(unix)]
use tempfile::Builder;

pub const MAX_BYTES: usize = 32 * 1024;
const MAX_RECORD: u64 = 256 * 1024;
const STAGE_PREFIX: &str = ".assignment-stage-";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Instruction {
    pub id: String,
    pub text: String,
    replaces: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Assignment {
    New(Instruction),
    Created { id: String },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Creating,
    Ready,
    Starting,
    Failed,
    CreationUnknown,
    Uncertain,
    Retired,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub agent: Agent,
    created: u64,
    name: String,
    worktree: Option<String>,
    checkout: Option<String>,
    replaces: Option<String>,
    #[serde(default)]
    earlier_delivery_unknown: bool,
    pub stage: Stage,
}

#[derive(Default)]
pub struct Assignments {
    busy: HashSet<Thread>,
    accepted: HashSet<Thread>,
}

pub(super) type OnReceipt = Box<dyn FnOnce() + Send>;

impl Office {
    pub(super) fn claude_receipt(&self, data: &Path, draft: &Draft) -> OnReceipt {
        let assignments = self.assignments.clone();
        let data = data.to_owned();
        let id = draft.id.clone();
        Box::new(move || {
            if let Ok(mut assignments) = assignments.lock() {
                let _ = assignments.accepted(&data, &id);
            }
        })
    }

    pub(super) fn assignments(&self) -> Result<MutexGuard<'_, Assignments>, Fault> {
        self.assignments
            .lock()
            .map_err(|_| Code::TaskStorage.into())
    }

    pub(super) fn start_assignment(
        &self,
        workspace: &Workspace,
        tree: workspace::Worktree,
        assignment: Assignment,
        previous_id: Option<u32>,
        resume: bool,
        size: (u16, u16),
        expected: Option<Agent>,
    ) -> Result<Opened, Fault> {
        let agent = expected.unwrap_or_default();
        if crate::session_slots::selected(workspace, &tree)? != agent {
            return Err(Code::AgentSelection.into());
        }
        let data = crate::session_slots::data(workspace.data(), tree.is_secondary_session());
        let draft = self
            .assignments()?
            .start_for(&data, assignment, &tree, agent)?;
        let result = self.start_terminal(
            workspace,
            tree,
            previous_id,
            resume,
            size,
            Some(&draft),
            Some(agent),
        );
        let stage = match &result {
            Ok(_) => Stage::Uncertain,
            Err(error) if error.code == Code::TaskUncertain => Stage::Uncertain,
            Err(_) => Stage::Failed,
        };
        self.assignments()?
            .finish(&data, draft, stage)
            .map_err(|_| {
                if stage == Stage::Uncertain {
                    Code::TaskUncertain
                } else {
                    Code::TaskStorage
                }
            })?;
        result
    }
}

#[derive(serde::Serialize)]
pub(super) struct CreatedAssignment {
    room: CreatedSpot,
    launch: Result<Opened, Fault>,
}

#[tauri::command]
pub(super) async fn task_create(
    app: tauri::AppHandle,
    worktree_id: String,
    name: String,
    branch: Option<String>,
    expected: workspace::Start,
    instruction: Instruction,
    agent: Option<Agent>,
) -> Result<CreatedAssignment, Fault> {
    blocking(move || {
        let workspace = crate::workspace(&app)?;
        let office = app.state::<Office>();
        office.create_assignment(
            &workspace,
            &worktree_id,
            &name,
            branch.as_deref(),
            &expected,
            instruction,
            agent,
        )
    })
    .await
}

impl Office {
    fn create_assignment(
        &self,
        workspace: &Workspace,
        worktree_id: &str,
        name: &str,
        branch: Option<&str>,
        expected: &workspace::Start,
        instruction: Instruction,
        agent: Option<Agent>,
    ) -> Result<CreatedAssignment, Fault> {
        let data = workspace.data();
        let id = instruction.id.clone();
        let chosen = agent.unwrap_or_default();
        workspace.resolve(worktree_id)?;
        let draft = self
            .assignments()?
            .create(data, instruction, name.to_owned(), chosen)?;
        let room = match workspace.create_spot(worktree_id, name, branch, expected, agent) {
            Ok(room) => room,
            Err(error) => {
                let stage = if error.code == Code::WorktreePartlyCreated {
                    Stage::CreationUnknown
                } else {
                    Stage::Failed
                };
                self.assignments()?.created(data, draft, Err(stage))?;
                return Err(error);
            }
        };
        let launch = (|| {
            self.assignments()?.created(data, draft, Ok(&room.room))?;
            if let Some(fault) = &room.agent_fault {
                return Err(fault.clone());
            }
            let tree = workspace.resolve(&room.room.id)?;
            self.start_assignment(
                workspace,
                tree,
                Assignment::Created { id },
                None,
                false,
                (80, 24),
                Some(chosen),
            )
        })();
        Ok(CreatedAssignment { room, launch })
    }
}

#[tauri::command]
pub(super) async fn task_drafts(
    app: tauri::AppHandle,
    secondary: Option<bool>,
) -> Result<Vec<Draft>, Fault> {
    blocking(move || {
        app.state::<Office>()
            .assignments()?
            .list(&crate::session_slots::data(
                crate::workspace(&app)?.data(),
                secondary.unwrap_or(false),
            ))
    })
    .await
}

#[tauri::command]
pub(super) async fn task_discard(app: tauri::AppHandle, id: String) -> Result<(), Fault> {
    blocking(move || {
        app.state::<Office>()
            .assignments()?
            .discard(crate::workspace(&app)?.data(), &id)
    })
    .await
}

fn id(raw: &str) -> Result<Thread, Fault> {
    Thread::parse(raw).ok_or_else(|| Code::TaskUnavailable.into())
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| since.as_millis().try_into().ok())
        .unwrap_or(0)
}

pub fn validate(text: &str) -> Result<(), Fault> {
    validate_for(text, Agent::Codex)
}

pub fn initial_argument(command: &mut portable_pty::CommandBuilder, text: &str) {
    command.arg("--");
    command.arg(text);
}

pub fn validate_for(text: &str, agent: Agent) -> Result<(), Fault> {
    if text.len() > MAX_BYTES {
        return Err(Code::TaskTooLarge.into());
    }
    // The TUI interprets a leading bang as a shell command, even in a positional prompt.
    if agent == Agent::Codex && text.starts_with('!') {
        return Err(Code::TaskShellEscape.into());
    }
    if agent == Agent::ClaudeCode && text.trim_start().starts_with('/') {
        return Err(Code::TaskSlashCommand.into());
    }
    // Codex's TUI normalizes CR to LF, and exec cannot accept NUL.
    if text.trim().is_empty() || text.contains(['\0', '\r']) {
        return Err(Code::TaskInvalid.into());
    }
    Ok(())
}

impl Draft {
    pub fn belongs_to(&self, checkout: &str) -> bool {
        self.checkout.as_deref() == Some(checkout)
    }
}

impl Assignments {
    pub fn create(
        &mut self,
        data: &Path,
        input: Instruction,
        name: String,
        agent: Agent,
    ) -> Result<Draft, Fault> {
        let attempt = id(&input.id)?;
        validate_for(&input.text, agent)?;
        if input.replaces.is_some() {
            return Err(Code::TaskUnavailable.into());
        }
        workspace::validate_workspace_name(&name)?;
        let draft = Draft {
            id: attempt.to_string(),
            text: input.text,
            agent,
            created: now(),
            name,
            worktree: None,
            checkout: None,
            replaces: None,
            earlier_delivery_unknown: false,
            stage: Stage::Creating,
        };
        self.add(data, attempt, &draft)?;
        self.busy.insert(attempt);
        Ok(draft)
    }

    pub fn created(
        &mut self,
        data: &Path,
        mut draft: Draft,
        room: Result<&Room, Stage>,
    ) -> Result<(), Fault> {
        let attempt = id(&draft.id)?;
        self.busy.remove(&attempt);
        let previous = draft.clone();
        draft.stage = match room {
            Ok(room) => {
                draft.worktree = Some(room.id.clone());
                draft.checkout = room.checkout_key.clone();
                Stage::Ready
            }
            Err(stage) => stage,
        };
        write(data, &draft, Some(&previous))
    }

    #[cfg(test)]
    fn start(
        &mut self,
        data: &Path,
        assignment: Assignment,
        tree: &Worktree,
    ) -> Result<Draft, Fault> {
        self.start_for(data, assignment, tree, Agent::Codex)
    }

    fn start_for(
        &mut self,
        data: &Path,
        assignment: Assignment,
        tree: &Worktree,
        agent: Agent,
    ) -> Result<Draft, Fault> {
        let draft = match assignment {
            Assignment::New(input) => {
                let attempt = id(&input.id)?;
                validate_for(&input.text, agent)?;
                let source = input.replaces.as_deref().map(id).transpose()?;
                let earlier_delivery_unknown = if let Some(source) = source {
                    let prior = read(data, source)?.ok_or(Code::TaskUnavailable)?;
                    if self.busy.contains(&source)
                        || self.accepted.contains(&source)
                        || prior.agent != agent
                        || !prior.can_recover_at(tree)?
                    {
                        return Err(Code::TaskUnavailable.into());
                    }
                    matches!(prior.stage, Stage::Starting | Stage::Uncertain)
                        || prior.earlier_delivery_unknown
                } else {
                    false
                };
                let mut draft = Draft {
                    id: attempt.to_string(),
                    text: input.text,
                    agent,
                    created: now(),
                    name: tree.branch.clone().unwrap_or_else(|| {
                        tree.path
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned()
                    }),
                    worktree: None,
                    checkout: None,
                    replaces: source.map(|source| source.to_string()),
                    earlier_delivery_unknown,
                    stage: Stage::Starting,
                };
                draft.bind(tree)?;
                self.add(data, attempt, &draft)?;
                // Keep one copy of the text. The new copy is durable before the old one goes.
                if let Some(source) = source {
                    retire(data, source)?;
                }
                draft
            }
            Assignment::Created { id: raw } => {
                let attempt = id(&raw)?;
                let mut draft = read(data, attempt)?.ok_or(Code::TaskUnavailable)?;
                let checkout = tree.checkout()?;
                if self.busy.contains(&attempt)
                    || draft.agent != agent
                    || draft.stage != Stage::Ready
                    || draft.checkout.as_deref() != Some(checkout.as_str())
                    || draft.worktree.as_deref() != Some(tree.id.as_str())
                {
                    return Err(Code::TaskUnavailable.into());
                }
                validate_for(&draft.text, agent)?;
                let previous = draft.clone();
                draft.stage = Stage::Starting;
                write(data, &draft, Some(&previous))?;
                draft
            }
        };
        self.busy.insert(id(&draft.id)?);
        Ok(draft)
    }

    pub fn finish(&mut self, data: &Path, mut draft: Draft, stage: Stage) -> Result<(), Fault> {
        let attempt = id(&draft.id)?;
        self.busy.remove(&attempt);
        if self.accepted.contains(&attempt) {
            return self.publish_receipt(data, attempt);
        }
        let previous = draft.clone();
        draft.stage = if stage == Stage::Failed && draft.earlier_delivery_unknown {
            Stage::Uncertain
        } else {
            stage
        };
        write(data, &draft, Some(&previous))
    }

    pub fn accepted(&mut self, data: &Path, raw: &str) -> Result<(), Fault> {
        let attempt = id(raw)?;
        self.accepted.insert(attempt);
        self.publish_receipt(data, attempt)
    }

    fn publish_receipt(&mut self, data: &Path, attempt: Thread) -> Result<(), Fault> {
        if !self.busy.contains(&attempt) {
            retire(data, attempt)?;
            self.accepted.remove(&attempt);
        }
        Ok(())
    }

    pub fn list(&mut self, data: &Path) -> Result<Vec<Draft>, Fault> {
        for attempt in self.accepted.clone() {
            let _ = self.publish_receipt(data, attempt);
        }
        #[cfg(unix)]
        let entries = fs::read_dir(folder(data)?).map_err(storage)?;
        #[cfg(windows)]
        let directory = held_folder::Locked::wait(open_assignments(data)?).map_err(storage)?;
        #[cfg(windows)]
        let entries = held_folder::names(&directory).map_err(storage)?;
        let mut drafts = Vec::new();
        for entry in entries {
            let entry = entry.map_err(storage)?;
            #[cfg(unix)]
            let filename = entry.file_name();
            #[cfg(windows)]
            let filename = entry;
            if filename
                .to_str()
                .is_some_and(|name| name.starts_with(STAGE_PREFIX))
            {
                // Serialized writes leave these behind only when interrupted before publication.
                #[cfg(unix)]
                if entry.file_type().map_err(storage)?.is_file() {
                    fs::remove_file(entry.path()).map_err(storage)?;
                    continue;
                }
                #[cfg(windows)]
                if held_folder::kind(&directory, &filename).map_err(storage)?
                    == held_folder::Kind::File
                {
                    held_folder::remove_file(&directory, &filename).map_err(storage)?;
                    continue;
                }
            }
            let Some(attempt) = Path::new(&filename)
                .file_stem()
                .and_then(|name| Thread::parse(name.to_str()?))
            else {
                continue;
            };
            // One unreadable or newer record should not hide the other saved drafts.
            #[cfg(unix)]
            let draft = read(data, attempt);
            #[cfg(windows)]
            let draft = read_in(&directory, attempt);
            let Ok(Some(mut draft)) = draft else {
                continue;
            };
            if draft.stage == Stage::Retired {
                continue;
            }
            if !self.busy.contains(&attempt) {
                draft.stage = match draft.stage {
                    Stage::Creating => Stage::CreationUnknown,
                    Stage::Starting => Stage::Uncertain,
                    stage => stage,
                };
            }
            drafts.push(draft);
        }
        // Retiring takes the same lock.
        #[cfg(windows)]
        drop(directory);
        // Interruption between persisting a replacement and retiring its source can leave both files.
        let replaced: HashSet<_> = drafts
            .iter()
            .filter_map(|draft| draft.replaces.clone())
            .collect();
        // Only retire sources that were readable in this scan.
        for draft in drafts.iter().filter(|draft| replaced.contains(&draft.id)) {
            retire(data, id(&draft.id)?)?;
        }
        drafts.retain(|draft| !replaced.contains(&draft.id));
        drafts.sort_unstable_by(|left, right| {
            left.created
                .cmp(&right.created)
                .then(left.id.cmp(&right.id))
        });
        Ok(drafts)
    }

    pub fn discard(&mut self, data: &Path, raw: &str) -> Result<(), Fault> {
        let attempt = id(raw)?;
        if self.busy.contains(&attempt) {
            return Err(Code::TaskUnavailable.into());
        }
        retire(data, attempt)
    }

    fn add(&self, data: &Path, attempt: Thread, draft: &Draft) -> Result<(), Fault> {
        if read(data, attempt)?.is_some() {
            return Err(Code::TaskUnavailable.into());
        }
        write(data, draft, None)
    }
}

impl Draft {
    fn can_recover_at(&self, tree: &Worktree) -> Result<bool, Fault> {
        if self.stage == Stage::Retired {
            return Ok(false);
        }
        // Git can leave a folder before its checkout identity is recorded. A later checkout can
        // have the same path and branch, so the saved text stays in Information in that case.
        Ok(self.checkout.as_deref() == Some(tree.checkout()?.as_str()))
    }

    fn bind(&mut self, tree: &Worktree) -> Result<(), Fault> {
        tree.verify()?;
        self.checkout = Some(tree.checkout()?);
        self.worktree = Some(tree.id.clone());
        Ok(())
    }
}

fn storage(_: io::Error) -> Fault {
    Code::TaskStorage.into()
}

#[cfg(unix)]
fn folder(data: &Path) -> Result<PathBuf, Fault> {
    fs::create_dir_all(data).map_err(storage)?;
    let dir = data.join("assignments");
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(storage(error)),
    }
    if !fs::symlink_metadata(&dir).map_err(storage)?.is_dir() {
        return Err(Code::TaskStorage.into());
    }
    Ok(dir)
}

#[cfg(unix)]
fn read(data: &Path, attempt: Thread) -> Result<Option<Draft>, Fault> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(folder(data)?.join(format!("{attempt}.json")));
    read_draft(file, attempt)
}

fn read_draft(file: io::Result<File>, attempt: Thread) -> Result<Option<Draft>, Fault> {
    let file = match file {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(storage(error)),
    };
    let meta = file.metadata().map_err(storage)?;
    if !meta.is_file() || meta.len() > MAX_RECORD {
        return Err(Code::TaskStorage.into());
    }
    let draft: Draft =
        serde_json::from_reader(file.take(MAX_RECORD)).map_err(|_| Code::TaskStorage)?;
    if draft.id != attempt.to_string() {
        return Err(Code::TaskStorage.into());
    }
    Ok(Some(draft))
}

#[cfg(unix)]
fn write(data: &Path, draft: &Draft, previous: Option<&Draft>) -> Result<(), Fault> {
    let dir = folder(data)?;
    let mut file = Builder::new()
        .prefix(STAGE_PREFIX)
        .tempfile_in(&dir)
        .map_err(storage)?;
    serde_json::to_writer(file.as_file_mut(), draft).map_err(|_| Code::TaskStorage)?;
    file.as_file().sync_all().map_err(storage)?;
    let directory = File::open(&dir).map_err(storage)?;
    directory.lock().map_err(storage)?;
    let path = dir.join(format!("{}.json", draft.id));
    if let Some(previous) = previous {
        if read(data, id(&draft.id)?)?.as_ref() != Some(previous) {
            return Err(Code::TaskStorage.into());
        }
        file.persist(path).map_err(|error| storage(error.error))?;
    } else {
        file.persist_noclobber(path)
            .map_err(|error| storage(error.error))?;
    }
    directory.sync_all().map_err(storage)
}

#[cfg(windows)]
fn open_assignments(data: &Path) -> Result<File, Fault> {
    const DIR: &str = "assignments";
    fs::create_dir_all(data).map_err(storage)?;
    let data = held_folder::open(data).map_err(storage)?;
    match held_folder::create_folder(&data, DIR) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(storage(error)),
    }
    let dir = held_folder::open_folder(&data, DIR).map_err(storage)?;
    if !held_folder::is_private(&dir).map_err(storage)? {
        return Err(Code::TaskStorage.into());
    }
    Ok(dir)
}

#[cfg(windows)]
fn read(data: &Path, attempt: Thread) -> Result<Option<Draft>, Fault> {
    read_in(&open_assignments(data)?, attempt)
}

#[cfg(windows)]
fn read_in(dir: &File, attempt: Thread) -> Result<Option<Draft>, Fault> {
    read_draft(
        held_folder::open_file(dir, format!("{attempt}.json")),
        attempt,
    )
}

#[cfg(windows)]
fn write(data: &Path, draft: &Draft, previous: Option<&Draft>) -> Result<(), Fault> {
    let dir = held_folder::Locked::wait(open_assignments(data)?).map_err(storage)?;
    let attempt = id(&draft.id)?;
    let name = format!("{attempt}.json");
    if let Some(previous) = previous {
        if read_in(&dir, attempt)?.as_ref() != Some(previous) {
            return Err(Code::TaskStorage.into());
        }
    }
    let unique = crate::claude_conversation::new_id().map_err(storage)?;
    let stage = format!("{STAGE_PREFIX}{unique}");
    let mut file = held_folder::create_file(&dir, &stage).map_err(storage)?;
    let publish = || -> Result<(), Fault> {
        serde_json::to_writer(&mut file, draft).map_err(|_| Code::TaskStorage)?;
        file.sync_all().map_err(storage)?;
        drop(file);
        // These held-folder renames write the name through on Windows.
        if previous.is_some() {
            held_folder::rename(&dir, &stage, &dir, &name).map_err(storage)
        } else {
            held_folder::rename_new(&dir, &stage, &dir, &name).map_err(storage)
        }
    };
    let result = publish();
    if result.is_err() {
        let _ = held_folder::remove_file(&dir, &stage);
    }
    result
}

fn retire(data: &Path, attempt: Thread) -> Result<(), Fault> {
    if let Some(previous) = read(data, attempt)?.filter(|draft| draft.stage != Stage::Retired) {
        // Keep a durable replay fence without the instruction or its location.
        write(
            data,
            &Draft {
                id: attempt.to_string(),
                text: String::new(),
                agent: Agent::Codex,
                created: 0,
                name: String::new(),
                worktree: None,
                checkout: None,
                replaces: None,
                earlier_delivery_unknown: false,
                stage: Stage::Retired,
            },
            Some(&previous),
        )?;
    }
    Ok(())
}

#[cfg(unix)]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agent,
        workspace::tests::{fixture_git, Fixture, BEFORE_CHECKOUT},
    };
    use std::os::unix::fs::PermissionsExt;

    const ID: &str = "8942016d-018c-430e-a7f9-47baf45974bf";
    const TASK: &str = "- 한글 ' \" 🌿 $(literal) | &\n\t 둘째 줄 \\\n";

    fn instruction() -> Instruction {
        Instruction {
            id: ID.into(),
            text: TASK.into(),
            replaces: None,
        }
    }

    #[test]
    fn creates_with_claude_saves_the_choice_and_delivers_the_literal_task_once() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let office = Office::default();
        let bin = fixture.dir.path().join("test-bin");
        fs::create_dir(&bin).unwrap();
        for tool in ["claude", "codex"] {
            let file = bin.join(tool);
            fs::write(
                &file,
                format!("#!/bin/sh\nfor last do :; done\nprintf '%s\\0%s\\0' '{tool}' \"$last\" >> deliveries\n"),
            )
            .unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o700)).unwrap();
        }
        agent::TEST_PATHS.set(Some(vec![bin]));
        let start = workspace.start(&main.id).unwrap();
        let mut task = instruction();
        task.text.insert(0, '!');
        let expected = format!("claude\0{}\0", task.text);
        let created = office
            .create_assignment(
                &workspace,
                &main.id,
                "fern",
                Some("fern"),
                &start,
                task,
                Some(Agent::ClaudeCode),
            )
            .unwrap();
        let room = created.room.room;
        assert!(created.launch.is_ok(), "{:?}", created.launch.err());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let deliveries = room.path.join("deliveries");
        while fs::read_to_string(&deliveries).unwrap_or_default() != expected {
            assert!(
                std::time::Instant::now() < deadline,
                "{:?}",
                fs::read(&deliveries)
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let tree = workspace.resolve(&room.id).unwrap();
        assert_eq!(
            agent::selected(&fixture.workspace(), &tree).unwrap(),
            Some(Agent::ClaudeCode)
        );
        let replay = || {
            office.create_assignment(
                &workspace,
                &main.id,
                "second",
                Some("second"),
                &start,
                instruction(),
                Some(Agent::ClaudeCode),
            )
        };
        assert_eq!(replay().err().unwrap().code, Code::TaskUnavailable);
        assert_eq!(workspace.snapshot(true).unwrap().rooms.len(), 2);
        office
            .assignments()
            .unwrap()
            .accepted(workspace.data(), ID)
            .unwrap();
        assert_eq!(replay().err().unwrap().code, Code::TaskUnavailable);
        assert!(office
            .assignments()
            .unwrap()
            .list(workspace.data())
            .unwrap()
            .is_empty());
        assert_eq!(fs::read_to_string(deliveries).unwrap(), expected);
    }

    #[test]
    fn older_drafts_default_to_codex_and_keep_their_original_text() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let mut live = Assignments::default();
        let draft = live
            .create(data, instruction(), "fern".into(), Agent::Codex)
            .unwrap();
        let mut legacy = serde_json::to_value(draft).unwrap();
        legacy.as_object_mut().unwrap().remove("agent");
        fs::write(
            folder(data).unwrap().join(format!("{ID}.json")),
            serde_json::to_vec(&legacy).unwrap(),
        )
        .unwrap();
        let saved = Assignments::default().list(data).unwrap().pop().unwrap();
        assert_eq!(saved.agent, Agent::Codex);
        assert_eq!(saved.text, TASK);
        assert_eq!(saved.stage, Stage::CreationUnknown);
    }

    #[test]
    fn failed_choice_save_leaves_the_checkout_blocked_and_the_claude_draft_recoverable() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let start = workspace.start(&main.id).unwrap();
        let lock = workspace.data().join("worktree-agents.lock");
        let blocked = lock.clone();
        BEFORE_CHECKOUT.set(Some(Box::new(move || {
            fs::remove_file(&blocked).unwrap();
            fs::create_dir(blocked).unwrap();
        })));
        agent::TEST_PATHS.set(Some(Vec::new()));
        let office = Office::default();
        let created = office
            .create_assignment(
                &workspace,
                &main.id,
                "fern",
                Some("fern"),
                &start,
                instruction(),
                Some(Agent::ClaudeCode),
            )
            .unwrap();
        assert!(created.room.agent_fault.is_some());
        assert_eq!(created.launch.err(), created.room.agent_fault);
        let tree = workspace.resolve(&created.room.room.id).unwrap();
        let reopened = fixture.workspace();
        assert_eq!(agent::selected(&reopened, &tree).unwrap(), None);
        assert_eq!(
            office
                .start_terminal(&reopened, tree.clone(), None, false, (80, 24), None, None)
                .err()
                .unwrap()
                .code,
            Code::AgentSelection
        );
        let saved = Assignments::default()
            .list(workspace.data())
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(saved.agent, Agent::ClaudeCode);
        assert_eq!(saved.stage, Stage::Ready);
        assert_eq!(saved.text, TASK);
        assert!(saved.can_recover_at(&tree).unwrap());
        fs::remove_dir(lock).unwrap();
        agent::select(&reopened, &tree, Agent::ClaudeCode).unwrap();
        assert_eq!(
            agent::selected(&reopened, &tree).unwrap(),
            Some(Agent::ClaudeCode)
        );
    }

    #[test]
    fn program_disappearance_after_readiness_keeps_the_choice_and_the_task() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let start = workspace.start(&main.id).unwrap();
        let bin = fixture.dir.path().join("isolated-bin");
        fs::create_dir(&bin).unwrap();
        let cli = bin.join("claude");
        fs::write(&cli, b"#!/bin/sh\nprintf 'Claude Code fixture\\n'\n").unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
        agent::TEST_PATHS.set(Some(vec![bin]));
        assert!(matches!(
            agent::claude_readiness(),
            crate::setup::Tool::Ready(_)
        ));
        BEFORE_CHECKOUT.set(Some(Box::new(move || fs::remove_file(cli).unwrap())));
        let office = Office::default();
        let created = office
            .create_assignment(
                &workspace,
                &main.id,
                "fern",
                Some("fern"),
                &start,
                instruction(),
                Some(Agent::ClaudeCode),
            )
            .unwrap();
        assert_eq!(created.launch.err().unwrap().code, Code::ClaudeMissing);
        let tree = workspace.resolve(&created.room.room.id).unwrap();
        assert_eq!(
            agent::selected(&workspace, &tree).unwrap(),
            Some(Agent::ClaudeCode)
        );
        let saved = Assignments::default()
            .list(workspace.data())
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(
            (saved.agent, saved.stage, saved.text.as_str()),
            (Agent::ClaudeCode, Stage::Failed, TASK)
        );
    }

    #[test]
    fn git_refusal_and_partial_creation_keep_claudes_text() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let start = workspace.start(&main.id).unwrap();
        fixture_git(&fixture.repo, &["branch", "existing"]);
        let office = Office::default();
        assert_eq!(
            office
                .create_assignment(
                    &workspace,
                    &main.id,
                    "existing",
                    Some("existing"),
                    &start,
                    instruction(),
                    Some(Agent::ClaudeCode)
                )
                .err()
                .unwrap()
                .code,
            Code::BranchExists
        );
        let repo = fixture.repo.clone();
        BEFORE_CHECKOUT.set(Some(Box::new(move || {
            fixture_git(&repo, &["branch", "partial"])
        })));
        let mut second = instruction();
        second.id = "8942016d-018c-430e-a7f9-47baf45974c0".into();
        assert_eq!(
            office
                .create_assignment(
                    &workspace,
                    &main.id,
                    "partial",
                    Some("partial"),
                    &start,
                    second,
                    Some(Agent::ClaudeCode)
                )
                .err()
                .unwrap()
                .code,
            Code::WorktreePartlyCreated
        );
        let saved = Assignments::default().list(workspace.data()).unwrap();
        assert_eq!(
            saved.iter().map(|draft| draft.stage).collect::<Vec<_>>(),
            [Stage::Failed, Stage::CreationUnknown]
        );
        assert!(saved.iter().all(|draft| draft.agent == Agent::ClaudeCode
            && draft.text == TASK
            && draft.checkout.is_none()));
    }

    #[test]
    fn task_limit_is_utf8_bytes_and_validation_does_not_rewrite_text() {
        let max = "🌿".repeat(MAX_BYTES / 4);
        assert!(validate(&max).is_ok());
        assert_eq!(validate(&(max + "x")).unwrap_err().code, Code::TaskTooLarge);
        assert_eq!(validate("line\rother").unwrap_err().code, Code::TaskInvalid);
        assert_eq!(
            validate("before\0after").unwrap_err().code,
            Code::TaskInvalid
        );
        assert_eq!(
            validate("!shell command").unwrap_err().code,
            Code::TaskShellEscape
        );
        assert!(validate("- keep ! and shell characters literally").is_ok());
        assert!(validate(TASK).is_ok());
    }

    #[test]
    fn an_approved_claude_task_can_only_be_recovered_for_claude() {
        let fixture = crate::workspace::tests::Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let data = workspace.data();
        let mut tasks = Assignments::default();
        let initial = tasks
            .start_for(
                data,
                Assignment::New(instruction()),
                &tree,
                Agent::ClaudeCode,
            )
            .unwrap();
        let original = initial.id.clone();
        tasks.finish(data, initial, Stage::Uncertain).unwrap();
        let mut retry = instruction();
        retry.id = crate::claude_conversation::new_id().unwrap().to_string();
        retry.replaces = Some(original.clone());
        assert_eq!(
            tasks
                .start_for(data, Assignment::New(retry), &tree, Agent::Codex)
                .err()
                .unwrap()
                .code,
            Code::TaskUnavailable
        );
        let saved = tasks.list(data).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].id, original);
        assert_eq!(saved[0].agent, Agent::ClaudeCode);
    }

    #[test]
    fn a_claude_attempt_cannot_be_delivered_twice_after_reopening() {
        let fixture = crate::workspace::tests::Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let data = workspace.data();
        let mut tasks = Assignments::default();
        tasks
            .start_for(
                data,
                Assignment::New(instruction()),
                &tree,
                Agent::ClaudeCode,
            )
            .unwrap();
        // Reopen after a crash between reserving the attempt and confirming delivery.
        let mut reopened = Assignments::default();
        assert!(reopened
            .start_for(
                data,
                Assignment::New(instruction()),
                &tree,
                Agent::ClaudeCode
            )
            .is_err());
        let saved = reopened.list(data).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].stage, Stage::Uncertain);
        assert_eq!(saved[0].text, TASK);
    }

    #[test]
    fn reserve_before_git_keeps_exact_text_after_interruption_and_refuses_a_replay() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let mut live = Assignments::default();
        assert!(live
            .create(data, instruction(), "fern".into(), Agent::ClaudeCode)
            .is_ok());
        assert_eq!(live.list(data).unwrap()[0].stage, Stage::Creating);
        assert!(live
            .create(data, instruction(), "fern".into(), Agent::ClaudeCode)
            .is_err());
        assert!(live.discard(data, ID).is_err());

        let mut reopened = Assignments::default();
        let mut drafts = reopened.list(data).unwrap();
        let draft = drafts.pop().unwrap();
        assert_eq!(draft.stage, Stage::CreationUnknown);
        assert_eq!(draft.agent, Agent::ClaudeCode);
        assert_eq!(draft.text.as_bytes(), TASK.as_bytes());
        assert_eq!(
            fs::metadata(folder(data).unwrap().join(format!("{ID}.json")))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600,
        );
        assert!(reopened
            .create(data, instruction(), "fern".into(), Agent::ClaudeCode)
            .is_err());
        reopened.discard(data, ID).unwrap();
        assert!(reopened.list(data).unwrap().is_empty());
        assert!(Assignments::default()
            .create(data, instruction(), "fern".into(), Agent::ClaudeCode)
            .is_err());
    }

    #[test]
    fn created_draft_starts_only_its_own_checkout_and_never_starts_twice() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let mut tasks = Assignments::default();
        let reserved = tasks
            .create(data, instruction(), "fern".into(), Agent::Codex)
            .unwrap();
        let child = workspace.create(&main.id, "fern").unwrap();
        tasks.created(data, reserved, Ok(&child)).unwrap();
        assert_eq!(tasks.list(data).unwrap()[0].stage, Stage::Ready);
        let choose = || Assignment::Created { id: ID.into() };
        assert!(tasks
            .start(data, choose(), &workspace.resolve(&main.id).unwrap())
            .is_err());
        let tree = workspace.resolve(&child.id).unwrap();
        let started = tasks.start(data, choose(), &tree).unwrap();
        assert_eq!(started.text, TASK);
        assert!(tasks.start(data, choose(), &tree).is_err());

        let mut reopened = Assignments::default();
        assert_eq!(reopened.list(data).unwrap()[0].stage, Stage::Uncertain);
        assert!(reopened.start(data, choose(), &tree).is_err());
        tasks.finish(data, started, Stage::Failed).unwrap();
        let kept = reopened.list(data).unwrap();
        assert_eq!(kept[0].stage, Stage::Failed);
        assert_eq!(kept[0].worktree.as_deref(), Some(child.id.as_str()));
        assert_eq!(workspace.resolve(&child.id).unwrap().path, child.path);
    }

    #[test]
    fn a_newer_assignment_record_does_not_hide_other_saved_drafts() {
        const NEWER: &str = "8942016d-018c-430e-a7f9-47baf45974c0";
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let mut tasks = Assignments::default();
        tasks
            .create(data, instruction(), "fern".into(), Agent::Codex)
            .unwrap();
        let path = folder(data).unwrap();
        let ordinary = path.join(format!("{ID}.json"));
        let newer = path.join(format!("{NEWER}.json"));
        let mut record: serde_json::Value =
            serde_json::from_slice(&fs::read(&ordinary).unwrap()).unwrap();
        record["replaces"] = NEWER.into();
        fs::write(&ordinary, serde_json::to_vec(&record).unwrap()).unwrap();
        record["replaces"] = serde_json::Value::Null;
        record["id"] = NEWER.into();
        record["futureField"] = "keep this".into();
        let bytes = serde_json::to_vec(&record).unwrap();
        fs::write(&newer, &bytes).unwrap();

        let mut reopened = Assignments::default();
        let drafts = reopened.list(data).unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].id, ID);
        assert_eq!(drafts[0].text, TASK);
        assert!(reopened.discard(data, NEWER).is_err());
        reopened.discard(data, ID).unwrap();
        assert!(reopened.list(data).unwrap().is_empty());
        assert_eq!(fs::read(newer).unwrap(), bytes);
    }

    #[test]
    fn late_assignment_completion_preserves_a_replaced_record() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let mut tasks = Assignments::default();
        let reserved = tasks
            .create(data, instruction(), "fern".into(), Agent::Codex)
            .unwrap();
        let child = workspace.create(&main.id, "fern").unwrap();
        tasks.created(data, reserved, Ok(&child)).unwrap();
        let tree = workspace.resolve(&child.id).unwrap();
        let started = tasks
            .start(data, Assignment::Created { id: ID.into() }, &tree)
            .unwrap();
        let path = folder(data).unwrap().join(format!("{ID}.json"));
        let mut replacement: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        replacement["text"] = "newer instructions".into();
        let bytes = serde_json::to_vec(&replacement).unwrap();
        fs::write(&path, &bytes).unwrap();
        assert_eq!(
            tasks.finish(data, started, Stage::Failed).unwrap_err().code,
            Code::TaskStorage
        );
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn a_crash_after_git_keeps_the_text_without_claiming_a_checkout_identity() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let mut original = Assignments::default();
        original
            .create(data, instruction(), "fern".into(), Agent::ClaudeCode)
            .unwrap();
        let child = workspace.create(&main.id, "fern").unwrap();

        let mut reopened = Assignments::default();
        let drafts = reopened.list(data).unwrap();
        assert_eq!(drafts[0].stage, Stage::CreationUnknown);
        assert_eq!(drafts[0].agent, Agent::ClaudeCode);
        assert_eq!(drafts[0].text, TASK);
        let created = workspace.resolve(&child.id).unwrap();
        assert!(!drafts[0].can_recover_at(&created).unwrap());
        let retry = Assignment::New(Instruction {
            id: "8942016d-018c-430e-a7f9-47baf45974c0".into(),
            text: TASK.into(),
            replaces: Some(ID.into()),
        });
        assert!(reopened.start(data, retry, &created).is_err());
        assert_eq!(reopened.list(data).unwrap()[0].text, TASK);
    }

    #[test]
    fn a_failed_retry_does_not_hide_the_earlier_unknown_delivery() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let tree = workspace.resolve(&room.id).unwrap();
        let mut tasks = Assignments::default();
        let original = tasks
            .start(data, Assignment::New(instruction()), &tree)
            .unwrap();
        tasks.finish(data, original, Stage::Uncertain).unwrap();
        let retry = Assignment::New(Instruction {
            id: "8942016d-018c-430e-a7f9-47baf45974c0".into(),
            text: "수정한 할 일".into(),
            replaces: Some(ID.into()),
        });
        let replacement = tasks.start(data, retry, &tree).unwrap();
        tasks.finish(data, replacement, Stage::Failed).unwrap();
        let drafts = tasks.list(data).unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].stage, Stage::Uncertain);
        assert_eq!(drafts[0].text, "수정한 할 일");
        assert!(read(data, id(ID).unwrap())
            .unwrap()
            .unwrap()
            .text
            .is_empty());
    }

    #[test]
    fn retrying_an_already_received_draft_waits_for_a_new_user_decision() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let tree = workspace.resolve(&room.id).unwrap();
        let mut tasks = Assignments::default();
        let original = tasks
            .start(data, Assignment::New(instruction()), &tree)
            .unwrap();
        tasks.finish(data, original, Stage::Uncertain).unwrap();
        tasks.accepted(data, ID).unwrap();

        let mut reopened = Assignments::default();
        let retry = Assignment::New(Instruction {
            id: "8942016d-018c-430e-a7f9-47baf45974c0".into(),
            text: TASK.into(),
            replaces: Some(ID.into()),
        });
        assert!(reopened.start(data, retry, &tree).is_err());
        assert!(reopened
            .start(data, Assignment::New(instruction()), &tree)
            .is_err());
        assert!(reopened.list(data).unwrap().is_empty());
    }

    #[test]
    fn a_receipt_retires_text_even_if_it_arrives_before_the_start_reply() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let tree = workspace.resolve(&room.id).unwrap();
        let mut tasks = Assignments::default();
        let draft = tasks
            .start(data, Assignment::New(instruction()), &tree)
            .unwrap();
        tasks.accepted(data, ID).unwrap();
        tasks.finish(data, draft, Stage::Uncertain).unwrap();
        assert!(tasks.list(data).unwrap().is_empty());
        assert!(tasks
            .start(data, Assignment::New(instruction()), &tree)
            .is_err());
    }
}
