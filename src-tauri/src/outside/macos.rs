use super::{agent, Key, Member, Process};
use std::{
    ffi::{CStr, OsStr},
    io,
    mem::{size_of, MaybeUninit},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
};

// From sys/proc_info.h, which libc does not cover completely.
const PROC_UID_ONLY: u32 = 4;
const PROC_PIDLISTTHREADS: libc::c_int = 6;
const ENDED: u32 = 5;

pub fn processes() -> io::Result<Vec<Process>> {
    let (user, pids) = own_pids()?;
    Ok(pids
        .into_iter()
        .filter_map(|pid| process(pid, user))
        .collect())
}

pub fn family() -> io::Result<Vec<Member>> {
    let (user, pids) = own_pids()?;
    Ok(pids
        .into_iter()
        .filter_map(|pid| {
            let facts = facts(pid)?;
            (facts.pbi_uid == user && facts.pbi_status != ENDED).then(|| Member {
                key: Key {
                    pid,
                    start: start_of(&facts),
                },
                parent: facts.pbi_ppid as libc::pid_t,
            })
        })
        .collect())
}

/// Nanoseconds of processor time of a process and of the children it has collected.
#[allow(deprecated)] // libc points to another crate for the time base.
pub fn used(key: Key) -> Option<u64> {
    let mut usage = MaybeUninit::<libc::rusage_info_v2>::zeroed();
    // SAFETY: the buffer is the structure this flavour writes.
    let read =
        unsafe { libc::proc_pid_rusage(key.pid, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast()) };
    // The process may have ended meanwhile and its number belong to another one.
    if read != 0 || start(key.pid) != Some(key.start) {
        return None;
    }
    // SAFETY: the call filled it, and any bytes are valid for it.
    let usage = unsafe { usage.assume_init() };
    let ticks = [
        usage.ri_user_time,
        usage.ri_system_time,
        usage.ri_child_user_time,
        usage.ri_child_system_time,
    ]
    .into_iter()
    .fold(0u64, u64::saturating_add);
    // These are Mach time units, which are not nanoseconds on Apple Silicon.
    let (scale, known) = unsafe {
        let mut scale = libc::mach_timebase_info { numer: 0, denom: 0 };
        // SAFETY: the structure is what the call fills.
        let known = libc::mach_timebase_info(&mut scale) == 0;
        (scale, known)
    };
    (known && scale.denom != 0)
        .then(|| (u128::from(ticks) * u128::from(scale.numer) / u128::from(scale.denom)) as u64)
}

fn own_pids() -> io::Result<(libc::uid_t, Vec<libc::pid_t>)> {
    // SAFETY: geteuid has no arguments and cannot fail.
    let user = unsafe { libc::geteuid() };
    // SAFETY: a null buffer only asks for the size.
    let needed = unsafe { libc::proc_listpids(PROC_UID_ONLY, user, std::ptr::null_mut(), 0) };
    if needed <= 0 {
        return Err(io::Error::last_os_error());
    }
    // Some may start in between.
    let mut pids = vec![0 as libc::pid_t; needed as usize / size_of::<libc::pid_t>() + 256];
    // SAFETY: the buffer is writable for the size passed with it.
    let read = unsafe {
        libc::proc_listpids(
            PROC_UID_ONLY,
            user,
            pids.as_mut_ptr().cast(),
            (pids.len() * size_of::<libc::pid_t>()) as libc::c_int,
        )
    };
    if read <= 0 {
        return Err(io::Error::last_os_error());
    }
    pids.truncate(read as usize / size_of::<libc::pid_t>());
    pids.retain(|pid| *pid > 0);
    Ok((user, pids))
}

fn process(pid: libc::pid_t, user: libc::uid_t) -> Option<Process> {
    let facts = facts(pid)?;
    if facts.pbi_uid != user || facts.pbi_status == ENDED {
        return None;
    }
    let name = text(&facts.pbi_name);
    Some(Process {
        key: Key {
            pid,
            start: start_of(&facts),
        },
        parent: facts.pbi_ppid as libc::pid_t,
        // A process without one has NODEV here.
        terminal: match facts.e_tdev {
            u32::MAX => 0,
            terminal => terminal.into(),
        },
        started: start_of(&facts) / 1000,
        agent: agent(&name, program(pid).as_deref()).or_else(|| {
            // Claude Code from npm runs in Node and gives itself this name.
            (name == "node")
                .then(|| main_thread(pid))
                .flatten()
                .and_then(|name| agent(&name, None))
        }),
    })
}

pub fn start(pid: libc::pid_t) -> Option<u64> {
    facts(pid).map(|facts| start_of(&facts))
}

pub fn folder(pid: libc::pid_t) -> Option<(PathBuf, u64)> {
    let folder = info::<libc::proc_vnodepathinfo>(pid, libc::PROC_PIDVNODEPATHINFO, 0)?.pvi_cdir;
    let path = text_bytes(folder.vip_path.as_flattened());
    (!path.is_empty()).then(|| {
        (
            Path::new(OsStr::from_bytes(&path)).to_owned(),
            folder.vip_vi.vi_stat.vst_ino,
        )
    })
}

fn facts(pid: libc::pid_t) -> Option<libc::proc_bsdinfo> {
    info(pid, libc::PROC_PIDTBSDINFO, 0)
}

fn start_of(facts: &libc::proc_bsdinfo) -> u64 {
    facts.pbi_start_tvsec * 1_000_000 + facts.pbi_start_tvusec
}

pub(super) fn program(pid: libc::pid_t) -> Option<PathBuf> {
    let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the buffer is writable for the size passed with it.
    let length = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    (length > 0).then(|| Path::new(OsStr::from_bytes(&path[..length as usize])).to_owned())
}

fn main_thread(pid: libc::pid_t) -> Option<String> {
    let first = info::<u64>(pid, PROC_PIDLISTTHREADS, 0)?;
    info::<libc::proc_threadinfo>(pid, libc::PROC_PIDTHREADINFO, first)
        .map(|thread| text(&thread.pth_name))
}

/// `T` is what the system writes for this question: a C structure or number for which any bytes are valid.
fn info<T: Copy>(pid: libc::pid_t, question: libc::c_int, about: u64) -> Option<T> {
    let mut answer = MaybeUninit::<T>::zeroed();
    let size = size_of::<T>() as libc::c_int;
    // SAFETY: the buffer is writable for the size passed with it, and is read only when it was filled.
    unsafe {
        (libc::proc_pidinfo(pid, question, about, answer.as_mut_ptr().cast(), size) == size)
            .then(|| answer.assume_init())
    }
}

fn text(field: &[libc::c_char]) -> String {
    String::from_utf8_lossy(&text_bytes(field)).into_owned()
}

fn text_bytes(field: &[libc::c_char]) -> Vec<u8> {
    let bytes: Vec<u8> = field.iter().map(|byte| *byte as u8).collect();
    CStr::from_bytes_until_nul(&bytes).map_or(bytes.clone(), |text| text.to_bytes().to_vec())
}
