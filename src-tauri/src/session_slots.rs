//! Additional conversation slots are stored separately from the original checkout records.
//! The original slot still uses its existing agent, task and conversation files.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{
    agent::Agent,
    claude_conversation,
    conversation::Thread,
    fault::{Code, Fault},
    record_file,
    workspace::{Workspace, Worktree},
};

#[derive(Serialize, Deserialize)]
pub struct Slot {
    pub id: String,
    pub agent: Agent,
}

pub fn data(root: &Path, secondary: bool) -> PathBuf {
    if secondary {
        root.join("workspace-sessions-v1")
    } else {
        root.to_owned()
    }
}

fn index(workspace: &Workspace, tree: &Worktree) -> Result<PathBuf, Fault> {
    Ok(data(workspace.data(), true)
        .join("slots")
        .join(tree.place_checkout()?))
}

pub fn list(workspace: &Workspace, tree: &Worktree) -> Result<Vec<Slot>, Fault> {
    let record = record_file::read::<Vec<Slot>>(&index(workspace, tree)?)
        .map_err(|error| Fault::said(Code::Storage, error))?;
    if record.newer() {
        return Err(Code::ConversationNewer.into());
    }
    Ok(record.content)
}

pub fn create(workspace: &Workspace, tree: &Worktree, agent: Agent) -> Result<Slot, Fault> {
    let path = index(workspace, tree)?;
    let mut slots = list(workspace, tree)?;
    let slot = Slot {
        id: claude_conversation::new_id()
            .map_err(|error| Fault::said(Code::Storage, error))?
            .to_string(),
        agent,
    };
    slots.push(Slot {
        id: slot.id.clone(),
        agent,
    });
    std::fs::create_dir_all(path.parent().expect("slots directory"))
        .map_err(|error| Fault::said(Code::Storage, error))?;
    record_file::store(&path, &slots).map_err(|error| Fault::said(Code::Storage, error))?;
    Ok(slot)
}

pub fn resolve(workspace: &Workspace, key: &str) -> Result<(Worktree, Option<Agent>), Fault> {
    let Some((place, slot)) = key.split_once('.') else {
        return workspace.resolve(key).map(|tree| (tree, None));
    };
    let id = Thread::parse(slot).ok_or(Code::SessionGone)?;
    if id.to_string() != slot {
        return Err(Code::SessionGone.into());
    }
    let tree = workspace.resolve(place)?;
    let found = list(workspace, &tree)?
        .into_iter()
        .find(|one| one.id == slot)
        .ok_or(Code::SessionGone)?;
    Ok((tree.for_session(slot)?, Some(found.agent)))
}

pub fn selected(workspace: &Workspace, tree: &Worktree) -> Result<Agent, Fault> {
    if let Some((_, slot)) = tree.id.split_once('.') {
        return list(workspace, tree)?
            .into_iter()
            .find(|one| one.id == slot)
            .map(|one| one.agent)
            .ok_or_else(|| Code::AgentSelection.into());
    }
    crate::agent::selected(workspace, tree)?.ok_or_else(|| Code::AgentSelection.into())
}
