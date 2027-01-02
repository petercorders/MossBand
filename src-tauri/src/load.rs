//! How much processor time each session and each agent outside has used, with everything it
//! started. Only process numbers, parents, start times and processor times are read. Nothing is kept
//! between two readings: whoever asks takes the difference.

use crate::outside::{family, used, Key, Member};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    io,
    sync::LazyLock,
    time::Instant,
};

#[cfg(unix)]
type Pid = libc::pid_t;
#[cfg(windows)]
type Pid = u32;

/// A running session, as its terminal knows it.
pub(crate) struct Session {
    pub key: String,
    /// The number of the program the terminal started, not yet collected.
    pub pid: u32,
    /// Nanoseconds the system counted for the whole terminal, which only Windows does.
    pub used: Option<u64>,
}

#[derive(Serialize)]
pub struct Load {
    /// Milliseconds on a clock that only goes forward, from an arbitrary moment.
    at: u64,
    /// Milliseconds of processor time, user and system together, by session key.
    sessions: HashMap<String, u64>,
    /// The same by the names of the agents outside.
    outside: HashMap<String, u64>,
}

/// `sessions` is asked after the processes are listed, so that a number it names belonged to its
/// session already when the list was made.
pub(crate) fn read<E: From<io::Error>>(
    sessions: impl FnOnce() -> Result<Vec<Session>, E>,
    outside: Vec<(String, Key)>,
) -> Result<Load, E> {
    static BEGAN: LazyLock<Instant> = LazyLock::new(Instant::now);
    let at = BEGAN.elapsed().as_millis() as u64;
    // The job of a terminal needs no list.
    let members = if cfg!(unix) || !outside.is_empty() {
        family()?
    } else {
        Vec::new()
    };
    let own = std::process::id();
    let mut load = Load {
        at,
        sessions: HashMap::new(),
        outside: HashMap::new(),
    };
    let mut roots = HashMap::new();
    for session in sessions()? {
        if let Some(nanoseconds) = session.used {
            load.sessions.insert(session.key, nanoseconds / 1_000_000);
        } else if let Some(root) = members
            .iter()
            .find(|one| one.key.pid == session.pid as Pid && one.parent == own as Pid)
        {
            roots.insert(root.key, (true, session.key));
        }
    }
    roots.extend(outside.into_iter().map(|(id, key)| (key, (false, id))));
    let keys = roots.keys().copied().collect();
    for (key, nanoseconds) in totals(&members, &keys, own as Pid, used) {
        if let Some((session, name)) = roots.remove(&key) {
            let found = if session {
                &mut load.sessions
            } else {
                &mut load.outside
            };
            found.insert(name, nanoseconds / 1_000_000);
        }
    }
    Ok(load)
}

/// Adds up each process under its nearest root. Nothing below `own` belongs to a root above it: an
/// agent may have started Mossband. A root that cannot be read is left out, and so is any other
/// such process.
fn totals(
    members: &[Member],
    roots: &HashSet<Key>,
    own: Pid,
    used: impl Fn(Key) -> Option<u64>,
) -> HashMap<Key, u64> {
    let by_pid: HashMap<_, _> = members.iter().map(|one| (one.key.pid, one)).collect();
    let mut read = HashSet::new();
    let mut totals = HashMap::<Key, u64>::new();
    for member in members {
        // A list read while processes come and go may hold a ring.
        let root = std::iter::successors(Some(member), |one| by_pid.get(&one.parent).copied())
            .take(members.len())
            .take_while(|one| one.key.pid != own)
            .find(|one| roots.contains(&one.key));
        let Some(root) = root else { continue };
        let Some(time) = used(member.key) else {
            continue;
        };
        if root.key == member.key {
            read.insert(root.key);
        }
        let total = totals.entry(root.key).or_default();
        *total = total.saturating_add(time);
    }
    totals.retain(|key, _| read.contains(key));
    totals
}

#[cfg(test)]
mod tests;
