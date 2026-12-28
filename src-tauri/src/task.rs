//! Keeps instructions that the user confirmed before Git or Codex can change anything.

use crate::{
    agent::Agent,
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

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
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
        expected: Option<Agent>,
    ) -> Result<Opened, Fault> {
        let agent = expected.unwrap_or_default();
        if crate::agent::selected(workspace, &tree)? != Some(agent) {
            return Err(Code::AgentSelection.into());
        }
        let draft = self
            .assignments()?
            .start_for(workspace.data(), assignment, &tree, agent)?;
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
        workspace.resolve(&worktree_id)?;
        let draft = office
            .assignments()?
            .create(data, instruction, name.clone())?;
        let room = match workspace.create_confirmed(&worktree_id, &name, &expected) {
            Ok(room) => room,
            Err(error) => {
                let stage = if error.code == Code::WorktreePartlyCreated {
                    Stage::CreationUnknown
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
                Some(Agent::Codex),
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

impl Assignments {
    pub fn create(
        &mut self,
        data: &Path,
        input: Instruction,
        branch: String,
    ) -> Result<Draft, Fault> {
        let attempt = id(&input.id)?;
        validate(&input.text)?;
        if input.replaces.is_some() {
            return Err(Code::TaskUnavailable.into());
        }
        if branch.is_empty()
            || branch.len() > 64
            || !branch.as_bytes()[0].is_ascii_alphanumeric()
            || !branch
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        {
            return Err(Code::BadBranchName.into());
        }
        let draft = Draft {
            id: attempt.to_string(),
            text: input.text,
            agent: Agent::Codex,
            created: now(),
            name: branch,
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
        if self.accepted.contains(&attempt) {
            return self.publish_receipt(data, attempt);
        }
        draft.stage = if stage == Stage::Failed && draft.earlier_delivery_unknown {
            Stage::Uncertain
        } else {
            stage
        };
        write(data, &draft)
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
        // Interruption between persisting a replacement and retiring its source can leave both files.
        let replaced: HashSet<_> = drafts
            .iter()
            .filter_map(|draft| draft.replaces.clone())
            .collect();
        for source in &replaced {
            retire(data, id(source)?)?;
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
        write(data, draft)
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

fn retire(data: &Path, attempt: Thread) -> Result<(), Fault> {
    if read(data, attempt)?.is_some_and(|draft| draft.stage != Stage::Retired) {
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
        )?;
    }
    Ok(())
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
            replaces: None,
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
        assert!(live.create(data, instruction(), "fern".into()).is_ok());
        assert_eq!(live.list(data).unwrap()[0].stage, Stage::Creating);
        assert!(live.create(data, instruction(), "fern".into()).is_err());
        assert!(live.discard(data, ID).is_err());

        let mut reopened = Assignments::default();
        let mut drafts = reopened.list(data).unwrap();
        let draft = drafts.pop().unwrap();
        assert_eq!(draft.stage, Stage::CreationUnknown);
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
        assert!(Assignments::default()
            .create(data, instruction(), "fern".into())
            .is_err());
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
    fn a_crash_after_git_keeps_the_text_without_claiming_a_checkout_identity() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let data = workspace.data();
        let mut original = Assignments::default();
        original.create(data, instruction(), "fern".into()).unwrap();
        let child = workspace.create(&main.id, "fern").unwrap();

        let mut reopened = Assignments::default();
        let drafts = reopened.list(data).unwrap();
        assert_eq!(drafts[0].stage, Stage::CreationUnknown);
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
