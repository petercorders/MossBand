use super::{agent, Key, Member, Process};
use std::{
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[cfg(target_os = "linux")]
const PROC: &str = "/proc";

#[cfg(target_os = "linux")]
pub fn processes() -> io::Result<Vec<Process>> {
    processes_in(Path::new(PROC))
}

#[cfg(target_os = "linux")]
pub fn start(pid: libc::pid_t) -> Option<u64> {
    start_in(Path::new(PROC), pid)
}

#[cfg(target_os = "linux")]
pub fn folder(pid: libc::pid_t) -> Option<(PathBuf, u64)> {
    folder_in(Path::new(PROC), pid)
}

#[cfg(all(target_os = "linux", test))]
pub(super) fn program(pid: libc::pid_t) -> Option<PathBuf> {
    fs::read_link(Path::new(PROC).join(pid.to_string()).join("exe")).ok()
}

#[cfg(target_os = "linux")]
pub fn family() -> io::Result<Vec<Member>> {
    family_in(Path::new(PROC))
}

#[cfg(target_os = "linux")]
pub fn used(key: Key) -> Option<u64> {
    used_in(Path::new(PROC), key)
}

pub fn family_in(proc: &Path) -> io::Result<Vec<Member>> {
    // SAFETY: geteuid has no arguments and cannot fail.
    let user = unsafe { libc::geteuid() };
    Ok(fs::read_dir(proc)?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let pid = entry.file_name().to_str()?.parse().ok()?;
            if entry.metadata().ok()?.uid() != user {
                return None;
            }
            let facts = Facts::read(proc, pid)?;
            Some(Member {
                key: Key {
                    pid,
                    start: facts.start,
                },
                parent: facts.parent,
            })
        })
        .collect())
}

/// Nanoseconds of processor time of a process and of the children it has collected.
pub fn used_in(proc: &Path, key: Key) -> Option<u64> {
    let facts = Facts::read(proc, key.pid)?;
    // SAFETY: the call has no pointer argument.
    let ticks = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).unwrap_or(0);
    (facts.start == key.start)
        .then(|| (u128::from(facts.ticks) * 1_000_000_000 / u128::from(ticks.max(1))) as u64)
}

pub fn processes_in(proc: &Path) -> io::Result<Vec<Process>> {
    // SAFETY: neither call has a pointer argument.
    let (user, ticks) = unsafe { (libc::geteuid(), libc::sysconf(libc::_SC_CLK_TCK)) };
    let ticks = u64::try_from(ticks).unwrap_or(0).max(1);
    let boot: u64 = fs::read_to_string(proc.join("stat"))?
        .lines()
        .find_map(|line| line.strip_prefix("btime ")?.trim().parse().ok())
        .ok_or(io::ErrorKind::InvalidData)?;
    Ok(fs::read_dir(proc)?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let pid = entry.file_name().to_str()?.parse().ok()?;
            if entry.metadata().ok()?.uid() != user {
                return None;
            }
            let facts = Facts::read(proc, pid)?;
            let program = fs::read_link(entry.path().join("exe")).ok();
            Some(Process {
                key: Key {
                    pid,
                    start: facts.start,
                },
                parent: facts.parent,
                terminal: facts.terminal,
                started: boot * 1000 + facts.start * 1000 / ticks,
                agent: agent(&facts.name, program.as_deref()),
            })
        })
        .collect())
}

pub fn start_in(proc: &Path, pid: libc::pid_t) -> Option<u64> {
    Facts::read(proc, pid).map(|facts| facts.start)
}

pub fn folder_in(proc: &Path, pid: libc::pid_t) -> Option<(PathBuf, u64)> {
    let link = proc.join(pid.to_string()).join("cwd");
    // The link leads to the folder itself, also after its path is gone.
    let inode = fs::metadata(&link).ok()?.ino();
    Some((fs::read_link(link).ok()?, inode))
}

struct Facts {
    name: String,
    parent: libc::pid_t,
    terminal: u64,
    /// Clock ticks since the system started.
    start: u64,
    /// Clock ticks of processor time, also of the children it has collected.
    ticks: u64,
}

impl Facts {
    fn read(proc: &Path, pid: libc::pid_t) -> Option<Self> {
        Self::parse(&fs::read(proc.join(pid.to_string()).join("stat")).ok()?)
    }

    fn parse(stat: &[u8]) -> Option<Self> {
        let stat = String::from_utf8_lossy(stat);
        // The name can hold spaces and brackets itself.
        let (name, rest) = stat.split_once('(')?.1.rsplit_once(')')?;
        let fields: Vec<&str> = rest.split_whitespace().collect();
        if ["Z", "X"].contains(fields.first()?) {
            return None;
        }
        // utime, stime, cutime and cstime.
        let ticks = fields.get(11..15)?.iter().try_fold(0u64, |sum, field| {
            Some(sum.saturating_add(field.parse().ok()?))
        })?;
        Some(Self {
            ticks,
            name: name.to_owned(),
            parent: fields.get(1)?.parse().ok()?,
            terminal: fields.get(4)?.parse::<i64>().ok()?.unsigned_abs(),
            start: fields.get(19)?.parse().ok()?,
        })
    }
}
