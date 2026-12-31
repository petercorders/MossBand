use super::{agent, Key, Process};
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
        Some(Self {
            name: name.to_owned(),
            parent: fields.get(1)?.parse().ok()?,
            terminal: fields.get(4)?.parse::<i64>().ok()?.unsigned_abs(),
            start: fields.get(19)?.parse().ok()?,
        })
    }
}
