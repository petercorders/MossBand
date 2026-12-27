//! Keeps instructions that the user confirmed before Git or Codex can change anything.

use crate::{
    blocking,
    conversation::Thread,
    fault::{Code, Fault},
    terminal::Opened,
    workspace::{self, Room, Workspace, Worktree},
    Office,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::MutexGuard,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Manager;
use tempfile::Builder;

pub const MAX_BYTES: usize = 32 * 1024;
const MAX_RECORD: u64 = 256 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Instruction {
    pub id: String,
    pub text: String,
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
    Uncertain,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: String,
    pub text: String,
    created: u64,
    name: String,
    worktree: Option<String>,
    checkout: Option<String>,
    pub stage: Stage,
}

#[derive(Default)]
pub struct Assignments {
    // A retained or discarded attempt cannot execute twice during this app's lifetime.
    used: HashSet<Thread>,
    busy: HashSet<Thread>,
    accepted: HashSet<Thread>,
}

impl Office {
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
    ) -> Result<Opened, Fault> {
        let draft = self
            .assignments()?
            .start(workspace.data(), assignment, &tree)?;
        let result = self.start_terminal(workspace, tree, previous_id, resume, size, Some(&draft));
        let stage = match &result {
            Ok(_) => Stage::Uncertain,
            Err(error) if error.code == Code::TaskUncertain => Stage::Uncertain,
            Err(_) => Stage::Failed,
        };
        self.assignments()?
            .finish(workspace.data(), draft, stage)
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
    room: Room,
    launch: Result<Opened, Fault>,
}

#[tauri::command]
pub(super) async fn task_create(
    app: tauri::AppHandle,
    worktree_id: String,
    name: String,
    expected: workspace::Start,
    instruction: Instruction,
) -> Result<CreatedAssignment, Fault> {
    blocking(move || {
        let workspace = crate::workspace(&app)?;
        let data = workspace.data();
        let office = app.state::<Office>();
        let id = instruction.id.clone();
        let draft = office
            .assignments()?
            .create(data, instruction, name.clone())?;
        let room = match workspace.create_confirmed(&worktree_id, &name, &expected) {
            Ok(room) => room,
            Err(error) => {
                let stage = if error.code == Code::WorktreePartlyCreated {
                    Stage::Uncertain
                } else {
                    Stage::Failed
                };
                office.assignments()?.created(data, draft, Err(stage))?;
                return Err(error);
            }
        };
        let launch = (|| {
            office.assignments()?.created(data, draft, Ok(&room))?;
            let tree = workspace.resolve(&room.id)?;
            office.start_assignment(
                &workspace,
                tree,
                Assignment::Created { id },
                None,
                false,
                (80, 24),
            )
        })();
        Ok(CreatedAssignment { room, launch })
    })
    .await
}

#[tauri::command]
pub(super) async fn task_drafts(app: tauri::AppHandle) -> Result<Vec<Draft>, Fault> {
    blocking(move || {
        app.state::<Office>()
            .assignments()?
            .list(crate::workspace(&app)?.data())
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
    if text.len() > MAX_BYTES {
        return Err(Code::TaskTooLarge.into());
    }
    // The TUI interprets a leading bang as a shell command, even in a positional prompt.
    if text.starts_with('!') {
        return Err(Code::TaskShellEscape.into());
    }
    // Codex's TUI normalizes CR to LF, and exec cannot accept NUL.
    if text.trim().is_empty() || text.contains(['\0', '\r']) {
        return Err(Code::TaskInvalid.into());
    }
    Ok(())
}

impl Assignments {
    pub fn create(
        &mut self,
        data: &Path,
        input: Instruction,
        branch: String,
    ) -> Result<Draft, Fault> {
        let attempt = id(&input.id)?;
        validate(&input.text)?;
        if branch.len() > 64 {
            return Err(Code::BadBranchName.into());
        }
        let draft = Draft {
            id: attempt.to_string(),
            text: input.text,
            created: now(),
            name: branch,
            worktree: None,
            checkout: None,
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
        draft.stage = match room {
            Ok(room) => {
                draft.worktree = Some(room.id.clone());
                draft.checkout = room.checkout_key.clone();
                Stage::Ready
            }
            Err(stage) => stage,
        };
        write(data, &draft)
    }

    pub fn start(
        &mut self,
        data: &Path,
        assignment: Assignment,
        tree: &Worktree,
    ) -> Result<Draft, Fault> {
        let draft = match assignment {
            Assignment::New(input) => {
                let attempt = id(&input.id)?;
                validate(&input.text)?;
                let mut draft = Draft {
                    id: attempt.to_string(),
                    text: input.text,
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
                    stage: Stage::Starting,
                };
                draft.bind(tree)?;
                self.add(data, attempt, &draft)?;
                draft
            }
            Assignment::Created { id: raw } => {
                let attempt = id(&raw)?;
                let mut draft = read(data, attempt)?.ok_or(Code::TaskUnavailable)?;
                let checkout = tree.checkout()?;
                if self.busy.contains(&attempt)
                    || draft.stage != Stage::Ready
                    || draft.checkout.as_deref() != Some(checkout.as_str())
                    || draft.worktree.as_deref() != Some(tree.id.as_str())
                {
                    return Err(Code::TaskUnavailable.into());
                }
                validate(&draft.text)?;
                draft.stage = Stage::Starting;
                write(data, &draft)?;
                draft
            }
        };
        self.busy.insert(id(&draft.id)?);
        Ok(draft)
    }

    pub fn finish(&mut self, data: &Path, mut draft: Draft, stage: Stage) -> Result<(), Fault> {
        let attempt = id(&draft.id)?;
        self.busy.remove(&attempt);
        if self.accepted.remove(&attempt) {
            return erase(data, attempt);
        }
        draft.stage = stage;
        write(data, &draft)
    }

    pub fn accepted(&mut self, data: &Path, raw: &str) -> Result<(), Fault> {
        let attempt = id(raw)?;
        if self.busy.contains(&attempt) {
            self.accepted.insert(attempt);
            Ok(())
        } else {
            erase(data, attempt)
        }
    }

    pub fn list(&self, data: &Path) -> Result<Vec<Draft>, Fault> {
        let dir = folder(data)?;
        let mut drafts = Vec::new();
        for entry in fs::read_dir(dir).map_err(storage)? {
            let entry = entry.map_err(storage)?;
            let filename = entry.file_name();
            if filename
                .to_str()
                .is_some_and(|name| name.starts_with(".assignment-stage-"))
                && entry.file_type().map_err(storage)?.is_file()
            {
                // Serialized writes leave these behind only when interrupted before publication.
                fs::remove_file(entry.path()).map_err(storage)?;
                continue;
            }
            let Some(attempt) = entry
                .path()
                .file_stem()
                .and_then(|name| Thread::parse(name.to_str()?))
            else {
                continue;
            };
            let Some(mut draft) = read(data, attempt)? else {
                continue;
            };
            if matches!(draft.stage, Stage::Creating | Stage::Starting)
                && !self.busy.contains(&attempt)
            {
                draft.stage = Stage::Uncertain;
            }
            drafts.push(draft);
        }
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
        erase(data, attempt)?;
        self.used.insert(attempt);
        Ok(())
    }

    fn add(&mut self, data: &Path, attempt: Thread, draft: &Draft) -> Result<(), Fault> {
        if self.used.contains(&attempt) || read(data, attempt)?.is_some() {
            return Err(Code::TaskUnavailable.into());
        }
        write(data, draft)?;
        self.used.insert(attempt);
        Ok(())
    }
}

impl Draft {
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

fn read(data: &Path, attempt: Thread) -> Result<Option<Draft>, Fault> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(folder(data)?.join(format!("{attempt}.json")))
    {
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

fn write(data: &Path, draft: &Draft) -> Result<(), Fault> {
    let dir = folder(data)?;
    let mut file = Builder::new()
        .prefix(".assignment-stage-")
        .tempfile_in(&dir)
        .map_err(storage)?;
    serde_json::to_writer(file.as_file_mut(), draft).map_err(|_| Code::TaskStorage)?;
    file.as_file().sync_all().map_err(storage)?;
    file.persist(dir.join(format!("{}.json", draft.id)))
        .map_err(|error| storage(error.error))?;
    File::open(dir)
        .and_then(|dir| dir.sync_all())
        .map_err(storage)
}

fn erase(data: &Path, attempt: Thread) -> Result<(), Fault> {
    let dir = folder(data)?;
    match fs::remove_file(dir.join(format!("{attempt}.json"))) {
        Ok(()) => File::open(dir)
            .and_then(|dir| dir.sync_all())
            .map_err(storage),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(storage(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::tests::Fixture;
    use std::os::unix::fs::PermissionsExt;

    const ID: &str = "8942016d-018c-430e-a7f9-47baf45974bf";
    const TASK: &str = "- 한글 ' \" 🌿 $(literal) | &\n\t 둘째 줄 \\\n";

    fn instruction() -> Instruction {
        Instruction {
            id: ID.into(),
            text: TASK.into(),
        }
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
    fn reserve_before_git_keeps_exact_text_after_interruption_and_refuses_a_replay() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let mut live = Assignments::default();
        assert!(live.create(data, instruction(), "fern".into()).is_ok());
        assert_eq!(live.list(data).unwrap()[0].stage, Stage::Creating);
        assert!(live.create(data, instruction(), "fern".into()).is_err());
        assert!(live.discard(data, ID).is_err());

        let mut reopened = Assignments::default();
        let mut drafts = reopened.list(data).unwrap();
        let draft = drafts.pop().unwrap();
        assert_eq!(draft.stage, Stage::Uncertain);
        assert_eq!(draft.text.as_bytes(), TASK.as_bytes());
        assert_eq!(
            fs::metadata(folder(data).unwrap().join(format!("{ID}.json")))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600,
        );
        assert!(reopened.create(data, instruction(), "fern".into()).is_err());
        reopened.discard(data, ID).unwrap();
        assert!(reopened.list(data).unwrap().is_empty());
        assert!(reopened.create(data, instruction(), "fern".into()).is_err());
    }

    #[test]
    fn created_draft_starts_only_its_own_checkout_and_never_starts_twice() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let mut tasks = Assignments::default();
        let reserved = tasks.create(data, instruction(), "fern".into()).unwrap();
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
