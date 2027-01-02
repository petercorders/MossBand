//! Codex and Claude Code that other apps started, as the system lists the processes of this user.
//! Only process facts are read: name, program file, parent, terminal, start time and working folder.
//! Arguments, environment and the files of either tool are never read, and nothing is sent to these
//! processes. Folders stay in memory.

use crate::agent::Agent;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
};

#[cfg(any(target_os = "linux", all(unix, test)))]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
pub(crate) mod windows;

#[cfg(target_os = "linux")]
use linux as system;
#[cfg(target_os = "macos")]
use macos as system;
#[cfg(windows)]
use windows as system;

pub(crate) use system::{family, used};

#[cfg(unix)]
type Pid = libc::pid_t;
#[cfg(windows)]
type Pid = u32;

/// The system can give a number to another process, but not with the same start.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Key {
    pub pid: Pid,
    pub start: u64,
}

/// A process and who started it, for the processor time of a tree.
pub(crate) struct Member {
    pub key: Key,
    pub parent: Pid,
}

struct Process {
    key: Key,
    parent: Pid,
    /// Its controlling terminal, 0 for none. Windows has no such thing.
    terminal: u64,
    /// Milliseconds since 1970.
    started: u64,
    agent: Option<Agent>,
}

#[derive(Clone, Serialize)]
pub struct Outside {
    id: String,
    agent: Agent,
    folder: String,
    started: u64,
}

#[derive(Default)]
pub struct Agents(Mutex<State>);

#[derive(Default)]
struct State {
    /// What our sessions started, also after the process in between ended.
    ours: HashSet<Key>,
    folders: HashMap<String, PathBuf>,
}

impl Agents {
    pub fn list(&self) -> io::Result<Vec<Outside>> {
        // Held until the end, so that the folders kept here are those of the newest answer.
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let processes = system::processes()?;
        Ok(state.find(std::process::id() as Pid, &processes, folder))
    }

    /// The agents of the latest answer, by the names it gave them.
    pub(crate) fn listed(&self) -> Vec<(String, Key)> {
        let state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        state
            .folders
            .keys()
            .filter_map(|id| {
                let (pid, start) = id.split_once('-')?;
                let key = Key {
                    pid: pid.parse().ok()?,
                    start: start.parse().ok()?,
                };
                Some((id.clone(), key))
            })
            .collect()
    }

    pub fn folder(&self, id: &str) -> Option<PathBuf> {
        let state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        state.folders.get(id).cloned()
    }
}

impl State {
    fn find(
        &mut self,
        own: Pid,
        processes: &[Process],
        folder: impl Fn(&Process) -> Option<PathBuf>,
    ) -> Vec<Outside> {
        let by_pid: HashMap<_, _> = processes.iter().map(|one| (one.key.pid, one)).collect();
        // Itself first, then whoever started it. A list read while processes come and go may hold a ring.
        let line = |process| {
            std::iter::successors(Some(process), |one: &&Process| {
                by_pid.get(&one.parent).copied()
            })
            .take(processes.len())
        };
        let mut ours: HashSet<Key> = processes
            .iter()
            .filter(|process| {
                line(process).any(|one| one.key.pid == own || self.ours.contains(&one.key))
            })
            .map(|process| process.key)
            .collect();
        // A session keeps its terminal when the process in between has ended. Mossband itself can share
        // one with other agents.
        let shared = by_pid.get(&own).map_or(0, |one| one.terminal);
        let terminals: HashSet<u64> = processes
            .iter()
            .filter(|one| ours.contains(&one.key) && ![0, shared].contains(&one.terminal))
            .map(|one| one.terminal)
            .collect();
        ours.extend(
            processes
                .iter()
                .filter(|one| terminals.contains(&one.terminal))
                .map(|one| one.key),
        );
        self.ours = ours;

        let found: HashMap<Key, (Agent, PathBuf)> = processes
            .iter()
            .filter(|process| !self.ours.contains(&process.key))
            .filter_map(|process| {
                let agent = process.agent?;
                let folder = folder(process)?;
                (process.terminal != 0 || !is_background(agent, &folder))
                    .then_some((process.key, (agent, folder)))
            })
            .collect();
        let mut agents: Vec<_> = processes
            .iter()
            .filter_map(|process| {
                let (agent, folder) = found.get(&process.key)?;
                // A wrapper and the helpers of an agent are the same agent.
                let helps = line(process)
                    .skip(1)
                    .any(|one| found.get(&one.key).is_some_and(|(other, _)| other == agent));
                (!helps).then(|| (process, *agent, folder))
            })
            .collect();
        agents.sort_by_key(|(process, ..)| (process.started, process.key.pid));
        let id = |Key { pid, start }| format!("{pid}-{start}");
        self.folders = agents
            .iter()
            .map(|(process, _, folder)| (id(process.key), (*folder).clone()))
            .collect();
        agents
            .into_iter()
            .map(|(process, agent, folder)| Outside {
                id: id(process.key),
                agent,
                folder: folder.to_string_lossy().into_owned(),
                started: process.started,
            })
            .collect()
    }
}

/// A server of a desktop app runs in "/" or in the folder where the tool keeps its own files. On
/// Windows it may also run among the files of the system.
fn is_background(agent: Agent, folder: &Path) -> bool {
    let own = match agent {
        Agent::Codex => ".codex",
        _ => ".claude",
    };
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    // Windows takes no notice of capital letters in paths.
    let same = |other: PathBuf| {
        if cfg!(windows) {
            folder.as_os_str().eq_ignore_ascii_case(other)
        } else {
            folder == other
        }
    };
    let system = cfg!(windows)
        && std::env::var_os("SystemRoot").is_some_and(|root| {
            let mut parts = folder.components();
            Path::new(&root).components().all(|part| {
                parts
                    .next()
                    .is_some_and(|one| one.as_os_str().eq_ignore_ascii_case(part.as_os_str()))
            })
        });
    folder.parent().is_none()
        || system
        || std::env::var_os(home).is_some_and(|home| same(Path::new(&home).join(own)))
}

#[cfg(unix)]
fn folder(process: &Process) -> Option<PathBuf> {
    let (path, inode) = system::folder(process.key.pid)?;
    // The process may have ended meanwhile and its number belong to another one.
    if system::start(process.key.pid) != Some(process.key.start) {
        return None;
    }
    still_there(&path, inode).then_some(path)
}

/// Windows lets nobody remove or rename the folder a process works in, so there is no other one to
/// mistake it for.
#[cfg(windows)]
fn folder(process: &Process) -> Option<PathBuf> {
    system::folder(process.key)
}

/// The system keeps the path of a folder that was removed, and another one may be there now.
#[cfg(unix)]
fn still_there(path: &Path, inode: u64) -> bool {
    use std::os::unix::fs::MetadataExt;
    match std::fs::metadata(path) {
        Ok(found) => found.is_dir() && found.ino() == inode,
        Err(error) => !matches!(
            error.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
        ),
    }
}

/// Both tools also come as a program that is named after its version or its platform.
fn agent(name: &str, program: Option<&Path>) -> Option<Agent> {
    let file = program
        .and_then(|path| path.file_name())
        .and_then(|file| file.to_str());
    let is = |tool: &str| name == tool || file == Some(tool);
    let codex = |name: &str| {
        ["codex-aarch64-", "codex-x86_64-"]
            .iter()
            .any(|start| name.starts_with(start))
    };
    let version = program.and_then(Path::parent);
    if is("codex") || codex(name) || file.is_some_and(codex) {
        Some(Agent::Codex)
    } else if is("claude") || version.is_some_and(|folder| folder.ends_with("claude/versions")) {
        Some(Agent::ClaudeCode)
    } else {
        None
    }
}

#[cfg(test)]
mod tests;
