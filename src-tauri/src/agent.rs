//! Agent selection belongs to the checkout. Older Mossband versions keep their project list.

use crate::{
    fault::{Code, Fault},
    record_file, setup,
    workspace::{Workspace, Worktree},
};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

const FILE: &str = "worktree-agents.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Agent {
    #[default]
    Codex,
    ClaudeCode,
    Shell,
}

#[derive(Default, Serialize, Deserialize)]
struct Choices {
    // Preserve values from other checkouts even when this version does not know their agent.
    agents: BTreeMap<String, Value>,
    // A path is only a reservation. It can never establish a checkout's tool.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pending: BTreeMap<String, Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    agent: Option<Agent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_agent: Option<Agent>,
    claude_available: bool,
}

impl Choice {
    pub fn fixed(agent: Agent) -> Self {
        Self {
            agent: Some(agent),
            pending_agent: None,
            claude_available: true,
        }
    }

    pub fn read(workspace: &Workspace, tree: &Worktree) -> Result<Self, Fault> {
        let (agent, pending_agent) = choice(workspace, tree)?;
        Ok(Self {
            agent,
            pending_agent,
            claude_available: executable(&paths(Agent::ClaudeCode), "claude").is_some(),
        })
    }
}

fn read(workspace: &Workspace) -> Result<Choices, Fault> {
    let record = record_file::read::<Choices>(&workspace.data().join(FILE))
        .map_err(|_| Code::AgentSettings)?;
    if record.newer() {
        return Err(Code::AgentSettings.into());
    }
    Ok(record.content)
}

pub fn selected(workspace: &Workspace, tree: &Worktree) -> Result<Option<Agent>, Fault> {
    Ok(choice(workspace, tree)?.0)
}

fn choice(workspace: &Workspace, tree: &Worktree) -> Result<(Option<Agent>, Option<Agent>), Fault> {
    tree.verify()?;
    let key = tree.checkout()?;
    let mut choices = read(workspace)?;
    if let Some(value) = choices
        .pending
        .remove(&creation_key(tree.project_id(), &tree.path)?)
    {
        return Ok((None, serde_json::from_value(value).ok()));
    }
    let agent = match choices.agents.remove(&key) {
        Some(value) => serde_json::from_value(value).ok(),
        None => Some(Agent::default()),
    };
    Ok((agent, None))
}

fn creation_key(project: &str, path: &Path) -> Result<String, Fault> {
    crate::workspace::key(&(project, path))
}

pub(super) fn reserve_creation(
    workspace: &Workspace,
    project: &str,
    path: &Path,
    agent: Agent,
) -> Result<(), Fault> {
    let _lock = workspace
        .try_lock("worktree-agents.lock")
        .map_err(|_| Code::AgentSettings)?;
    let mut choices = read(workspace)?;
    let value = serde_json::to_value(agent).map_err(|_| Code::AgentSettings)?;
    choices.pending.insert(creation_key(project, path)?, value);
    store(workspace, &choices)
}

pub(super) fn cancel_creation(
    workspace: &Workspace,
    project: &str,
    path: &Path,
) -> Result<(), Fault> {
    let _lock = workspace
        .try_lock("worktree-agents.lock")
        .map_err(|_| Code::AgentSettings)?;
    let mut choices = read(workspace)?;
    if choices
        .pending
        .remove(&creation_key(project, path)?)
        .is_some()
    {
        store(workspace, &choices)?;
    }
    Ok(())
}

fn store(workspace: &Workspace, choices: &Choices) -> Result<(), Fault> {
    record_file::store(&workspace.data().join(FILE), choices)
        .map_err(|_| Code::AgentSettings.into())
}

pub fn select(workspace: &Workspace, tree: &Worktree, agent: Agent) -> Result<(), Fault> {
    let _lock = workspace
        .try_lock("worktree-agents.lock")
        .map_err(|_| Code::AgentSettings)?;
    let key = tree.checkout()?;
    let mut choices = read(workspace)?;
    let value = serde_json::to_value(agent).map_err(|_| Code::AgentSettings)?;
    tree.verify()?;
    let pending = choices
        .pending
        .remove(&creation_key(tree.project_id(), &tree.path)?);
    if pending.is_some() || choices.agents.get(&key) != Some(&value) {
        choices.agents.insert(key, value);
        store(workspace, &choices)?;
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    pub static TEST_PATHS: std::cell::RefCell<Option<Vec<PathBuf>>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn paths(agent: Agent) -> Vec<PathBuf> {
    #[cfg(test)]
    if let Some(paths) = TEST_PATHS.with_borrow(Clone::clone) {
        return paths;
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut paths: Vec<_> = std::env::var_os("PATH")
        .iter()
        .flat_map(std::env::split_paths)
        .filter(|path| path.is_absolute())
        .collect();
    if let Some(home) = home {
        paths.push(home.join(".local/bin"));
        if agent == Agent::Codex {
            paths.push(home.join(".codex/bin"));
        }
        paths.push(home.join(".volta/bin"));
    }
    #[cfg(target_os = "macos")]
    paths.push(PathBuf::from("/opt/homebrew/bin"));
    paths.extend(["/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    paths
}

pub(crate) fn executable(paths: &[PathBuf], name: &str) -> Option<PathBuf> {
    paths
        .iter()
        .filter(|path| path.is_absolute())
        .find_map(|path| {
            let executable = path.join(name);
            let metadata = executable.metadata().ok()?;
            (metadata.is_file() && metadata.permissions().mode() & 0o111 != 0).then_some(executable)
        })
}

pub fn claude_readiness() -> setup::Tool {
    let paths = paths(Agent::ClaudeCode);
    setup::cli(executable(&paths, "claude"), &paths)
}

pub fn claude_command(paths: &[PathBuf]) -> Result<CommandBuilder, Fault> {
    let executable = executable(paths, "claude").ok_or(Code::ClaudeMissing)?;
    let mut command = CommandBuilder::new(executable);
    command.env(
        "PATH",
        std::env::join_paths(paths).map_err(|error| Fault::said(Code::Terminal, error))?,
    );
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        record_file::published,
        workspace::tests::{fixture_git, Fixture},
    };
    use std::{fs, path::Path};

    #[test]
    fn an_unassigned_spot_persists_its_tool_and_an_interrupted_choice_requires_confirmation() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let expected = workspace.start(&main.id).unwrap();
        let created = workspace
            .create_spot(&main.id, "fern", None, &expected, Some(Agent::ClaudeCode))
            .unwrap();
        assert!(created.agent_fault.is_none());
        let reopened = fixture.workspace();
        let tree = reopened.resolve(&created.room.id).unwrap();
        assert_eq!(selected(&reopened, &tree).unwrap(), Some(Agent::ClaudeCode));

        let path = tree.path.with_file_name("interrupted");
        reserve_creation(&workspace, tree.project_id(), &path, Agent::ClaudeCode).unwrap();
        let child = workspace.create(&main.id, "interrupted").unwrap();
        let interrupted = reopened.resolve(&child.id).unwrap();
        let choice = Choice::read(&reopened, &interrupted).unwrap();
        assert_eq!(choice.pending_agent, Some(Agent::ClaudeCode));
        assert_eq!(choice.agent, None);
        select(&reopened, &interrupted, Agent::ClaudeCode).unwrap();
        assert_eq!(
            selected(&reopened, &interrupted).unwrap(),
            Some(Agent::ClaudeCode)
        );
    }

    #[test]
    fn agent_selection_survives_legacy_project_registry_rewrites() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        assert_eq!(selected(&workspace, &tree).unwrap(), Some(Agent::Codex));
        let registry = fixture.data.join("projects.json");
        let before = fs::read(&registry).unwrap();
        select(&workspace, &tree, Agent::ClaudeCode).unwrap();
        assert_eq!(fs::read(&registry).unwrap(), before);

        let mut old_list = published::read::<Vec<published::Project>>(&registry).unwrap();
        old_list[0].name = "Renamed by the old version".into();
        published::store(&registry, &old_list).unwrap();
        let reopened = fixture.workspace();
        assert_eq!(
            reopened.snapshot(true).unwrap().projects[0].name,
            "Renamed by the old version"
        );
        let tree = reopened.resolve(&room.id).unwrap();
        assert_eq!(selected(&reopened, &tree).unwrap(), Some(Agent::ClaudeCode));
        let other = reopened.create(&room.id, "another").unwrap();
        let other = reopened.resolve(&other.id).unwrap();
        assert_eq!(selected(&reopened, &other).unwrap(), Some(Agent::Codex));
    }

    #[test]
    fn unknown_choices_remain_and_a_damaged_record_is_not_replaced() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let path = fixture.data.join(FILE);
        let key = tree.checkout().unwrap();
        let mut choices = Choices::default();
        for entry in [key.as_str(), "another-checkout"] {
            choices
                .agents
                .insert(entry.to_owned(), Value::String("future-agent".into()));
        }
        record_file::store(&path, &choices).unwrap();
        assert_eq!(selected(&workspace, &tree).unwrap(), None);
        let office = crate::Office::default();
        assert_eq!(
            office
                .start_terminal(&workspace, tree.clone(), None, false, (0, 0), None, None)
                .err()
                .unwrap()
                .code,
            Code::AgentSelection
        );
        select(&workspace, &tree, Agent::ClaudeCode).unwrap();
        assert_eq!(
            read(&workspace).unwrap().agents["another-checkout"],
            "future-agent"
        );
        fs::write(&path, b"{").unwrap();
        assert_eq!(
            office
                .start_terminal(&workspace, tree.clone(), None, false, (0, 0), None, None)
                .err()
                .unwrap()
                .code,
            Code::AgentSettings
        );
        assert_eq!(
            select(&workspace, &tree, Agent::Codex).unwrap_err().code,
            Code::AgentSettings
        );
        assert_eq!(fs::read(path).unwrap(), b"{");
    }

    #[test]
    fn selecting_an_agent_follows_a_moved_checkout_and_not_its_old_path() {
        let fixture = Fixture::new(true);
        let primary = fixture.register();
        let workspace = fixture.workspace();
        let room = workspace.create(&primary.id, "former").unwrap();
        let tree = workspace.resolve(&room.id).unwrap();
        select(&workspace, &tree, Agent::ClaudeCode).unwrap();
        let moved = fixture.repo.parent().unwrap().join("moved");
        let old_path = room.path.to_str().unwrap();
        let new_path = moved.to_str().unwrap();
        fixture_git(&fixture.repo, &["worktree", "move", old_path, new_path]);
        fixture_git(
            &fixture.repo,
            &["worktree", "add", "-b", "replacement", old_path],
        );
        let rooms = workspace.snapshot(true).unwrap().rooms;
        let choice_at = |path: &Path| {
            let room = rooms.iter().find(|room| room.path == path).unwrap();
            let tree = workspace.resolve(&room.id).unwrap();
            selected(&workspace, &tree).unwrap()
        };
        assert_eq!(choice_at(&moved), Some(Agent::ClaudeCode));
        assert_eq!(choice_at(&room.path), Some(Agent::Codex));
    }

    #[test]
    fn a_locked_agent_record_does_not_block_terminal_operations() {
        use std::{sync::mpsc, thread, time::Duration};
        let fixture = crate::workspace::tests::Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&main.id).unwrap();
        let guard = workspace.try_lock("worktree-agents.lock").unwrap();
        thread::scope(|scope| {
            let (send, receive) = mpsc::channel();
            scope.spawn(move || {
                let selected = select(&workspace, &tree, Agent::ClaudeCode);
                let reserved =
                    reserve_creation(&workspace, tree.project_id(), &tree.path, Agent::ClaudeCode);
                let cancelled = cancel_creation(&workspace, tree.project_id(), &tree.path);
                let _ = send.send([selected, reserved, cancelled]);
            });
            let result = receive.recv_timeout(Duration::from_secs(2));
            drop(guard);
            for operation in result.unwrap() {
                assert_eq!(operation.unwrap_err().code, Code::AgentSettings);
            }
        });
    }
}
