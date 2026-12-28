//! Agent selection belongs to the checkout. Older Mossband versions keep their project list.

use crate::{
    fault::{Code, Fault},
    record_file, setup,
    workspace::{Workspace, Worktree},
};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, os::unix::fs::PermissionsExt, path::PathBuf};

const FILE: &str = "worktree-agents.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Agent {
    #[default]
    Codex,
    ClaudeCode,
}

#[derive(Default, Serialize, Deserialize)]
struct Choices {
    // Preserve values from other checkouts even when this version does not know their agent.
    agents: BTreeMap<String, Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    agent: Option<Agent>,
    claude_available: bool,
}

impl Choice {
    pub fn read(workspace: &Workspace, tree: &Worktree) -> Result<Self, Fault> {
        Ok(Self {
            agent: selected(workspace, tree)?,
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
    tree.verify()?;
    let key = tree.checkout()?;
    Ok(match read(workspace)?.agents.remove(&key) {
        Some(value) => serde_json::from_value(value).ok(),
        None => Some(Agent::default()),
    })
}

pub fn select(workspace: &Workspace, tree: &Worktree, agent: Agent) -> Result<(), Fault> {
    let _lock = workspace.lock("worktree-agents.lock")?;
    let key = tree.checkout()?;
    let mut choices = read(workspace)?;
    let value = serde_json::to_value(agent).map_err(|_| Code::AgentSettings)?;
    tree.verify()?;
    if choices.agents.get(&key) != Some(&value) {
        choices.agents.insert(key, value);
        record_file::store(&workspace.data().join(FILE), &choices)
            .map_err(|_| Code::AgentSettings)?;
    }
    Ok(())
}

pub(crate) fn paths(agent: Agent) -> Vec<PathBuf> {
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
    paths.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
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
}
