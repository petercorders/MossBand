//! Windows lists every process in a snapshot, and no public call says in which folder another one
//! works. That one text is read from the process parameters of a recognised agent of this user and
//! session, and nothing else of its memory is.

use super::{Key, Member, Pid, Process};
use crate::{agent::Agent, single::windows::user_of};
use std::{
    collections::HashMap,
    ffi::OsString,
    io,
    mem::{size_of, MaybeUninit},
    os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Component, Path, PathBuf, Prefix},
};
use windows_sys::{
    Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation},
    Win32::{
        Foundation::{FILETIME, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::{
                Debug::ReadProcessMemory,
                ToolHelp::{
                    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                    TH32CS_SNAPPROCESS,
                },
            },
            RemoteDesktop::ProcessIdToSessionId,
            SystemInformation::IMAGE_FILE_MACHINE_UNKNOWN,
            Threading::{
                GetCurrentProcess, GetProcessTimes, IsWow64Process2, OpenProcess,
                QueryFullProcessImageNameW, PROCESS_BASIC_INFORMATION,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
            },
        },
    },
};

// The offsets below are those of a 64-bit process, which x64 and ARM64 share.
const _: () = assert!(size_of::<usize>() == 8);
/// Where the process block names the process parameters.
const PARAMETERS: usize = 0x20;
/// Where the process parameters hold the path of the current folder.
const CURRENT_FOLDER: usize = 0x38;
/// The longest path of Windows, in bytes.
const LONGEST: u16 = 32_767 * 2;

/// One entry of the system's snapshot.
pub(crate) struct Entry {
    pub pid: Pid,
    pub parent: Pid,
    /// The file name of its program.
    pub name: OsString,
}

/// Every process of the computer.
pub(crate) fn snapshot() -> io::Result<Vec<Entry>> {
    // SAFETY: a snapshot of the processes takes no pointers.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the handle is new and owned only here.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    // SAFETY: the snapshot is open and `entry` says its own size.
    let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    if found == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut entries = Vec::new();
    while found != 0 {
        let end = entry.szExeFile.iter().position(|&unit| unit == 0);
        entries.push(Entry {
            pid: entry.th32ProcessID,
            parent: entry.th32ParentProcessID,
            name: OsString::from_wide(&entry.szExeFile[..end.unwrap_or(entry.szExeFile.len())]),
        });
        // SAFETY: as above.
        found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    Ok(entries)
}

/// None for a process that is gone or another account keeps closed.
pub(crate) fn open(pid: Pid, access: u32) -> Option<OwnedHandle> {
    // SAFETY: asking for a process takes no pointers.
    let handle = unsafe { OpenProcess(access, 0, pid) };
    // SAFETY: the handle is new and owned only here.
    (!handle.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(handle) })
}

/// The path of the program file.
pub(crate) fn image(process: &OwnedHandle) -> Option<PathBuf> {
    let mut text = vec![0u16; 32_768];
    let mut length = text.len() as u32;
    // SAFETY: `length` is the size of `text` in characters.
    let read = unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, text.as_mut_ptr(), &mut length)
    };
    (read != 0).then(|| PathBuf::from(OsString::from_wide(&text[..length as usize])))
}

/// When it started, in hundreds of nanoseconds since 1601.
fn created(process: &OwnedHandle) -> Option<u64> {
    times(process).map(|(created, _)| created)
}

/// When it started, and the nanoseconds of processor time it has used, user and system together.
fn times(process: &OwnedHandle) -> Option<(u64, u64)> {
    let [mut created, mut ended, mut kernel, mut user] = [FILETIME::default(); 4];
    // SAFETY: the four times are what the call fills.
    let read = unsafe {
        GetProcessTimes(
            process.as_raw_handle(),
            &mut created,
            &mut ended,
            &mut kernel,
            &mut user,
        )
    };
    let whole =
        |time: FILETIME| u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime);
    (read != 0).then(|| (whole(created), (whole(kernel) + whole(user)) * 100))
}

fn milliseconds_since_1970(created: u64) -> u64 {
    created.saturating_sub(116_444_736_000_000_000) / 10_000
}

fn session(pid: Pid) -> Option<u32> {
    let mut session = 0;
    // SAFETY: the number is what the call fills.
    (unsafe { ProcessIdToSessionId(pid, &mut session) } != 0).then_some(session)
}

/// The processes of this Windows session that this account may ask about.
fn open_processes() -> io::Result<Vec<(Entry, OwnedHandle, u64)>> {
    let own = session(std::process::id()).ok_or_else(io::Error::last_os_error)?;
    Ok(snapshot()?
        .into_iter()
        .filter(|entry| session(entry.pid) == Some(own))
        .filter_map(|entry| {
            let handle = open(entry.pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
            let start = created(&handle)?;
            Some((entry, handle, start))
        })
        .collect())
}

/// Where each process stands among them, by its number.
fn by_number(open: &[(Entry, OwnedHandle, u64)]) -> HashMap<Pid, usize> {
    open.iter()
        .enumerate()
        .map(|(at, (entry, ..))| (entry.pid, at))
        .collect()
}

pub fn family() -> io::Result<Vec<Member>> {
    let open = open_processes()?;
    let by_pid = by_number(&open);
    Ok(open
        .iter()
        .map(|(entry, _, start)| Member {
            key: Key {
                pid: entry.pid,
                start: *start,
            },
            // Windows gives the number of an ended parent to a newer process.
            parent: by_pid
                .get(&entry.parent)
                .filter(|&&at| open[at].2 <= *start)
                .map_or(0, |_| entry.parent),
        })
        .collect())
}

/// Nanoseconds of processor time of a process. Windows adds nothing of its children to it.
pub fn used(key: Key) -> Option<u64> {
    let process = open(key.pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    let (created, used) = times(&process)?;
    (created == key.start).then_some(used)
}

pub(super) fn processes() -> io::Result<Vec<Process>> {
    let open = open_processes()?;
    let by_pid = by_number(&open);
    Ok(open
        .iter()
        .map(|(entry, handle, start)| {
            // Windows gives the number of an ended parent to a newer process.
            let parent = by_pid
                .get(&entry.parent)
                .map(|&at| &open[at])
                .filter(|(.., began)| began <= start);
            let name = stem(Path::new(&entry.name));
            let mut found = agent_of(&name, || image(handle));
            // The Codex app starts a server for itself, also from a copy outside its own folder.
            if found == Some(Agent::Codex)
                && parent.is_some_and(|(entry, handle, _)| {
                    stem(Path::new(&entry.name)) == "codex"
                        && image(handle).is_some_and(|program| is_desktop_app(&program))
                })
            {
                found = None;
            }
            Process {
                key: Key {
                    pid: entry.pid,
                    start: *start,
                },
                parent: parent.map_or(0, |(entry, ..)| entry.pid),
                terminal: 0,
                started: milliseconds_since_1970(*start),
                agent: found,
            }
        })
        .collect())
}

/// The name without `.exe`, in small letters.
fn stem(file: &Path) -> String {
    let name = file
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    name.strip_suffix(".exe")
        .map_or(name.clone(), str::to_owned)
}

/// The shared rules for the name, but not for the apps that carry the same one.
fn agent_of(name: &str, program: impl FnOnce() -> Option<PathBuf>) -> Option<Agent> {
    let version = name.starts_with(|first: char| first.is_ascii_digit());
    // Asking for the path of every process costs more than a look at its name.
    if !version && !name.starts_with("codex") && name != "claude" {
        return None;
    }
    let program = program()?;
    if is_desktop_app(&program) {
        return None;
    }
    // The shared rules compare names without `.exe`.
    super::agent(name, Some(&program.with_file_name(name)))
}

/// A desktop app, or a helper that it carries with itself.
pub(super) fn is_desktop_app(program: &Path) -> bool {
    let Some(folder) = program.parent() else {
        return false;
    };
    let packaged = program.components().any(|part| {
        part.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case("WindowsApps")
    });
    let carries = |resources: PathBuf| resources.join("app.asar").is_file();
    packaged
        || carries(folder.join("resources"))
        || (folder
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("resources"))
            && carries(folder.to_owned()))
}

/// Where a recognised agent works. None unless it is surely known.
pub(super) fn folder(key: Key) -> Option<PathBuf> {
    let process = open(key.pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ)?;
    // While it is open, its number cannot go to another process.
    if created(&process) != Some(key.start) {
        return None;
    }
    // SAFETY: the handle of the own process is always valid.
    let own = user_of(unsafe { GetCurrentProcess() }).ok()?;
    if user_of(process.as_raw_handle()).ok()? != own {
        return None;
    }
    // A 32-bit process keeps its folder elsewhere. Neither tool comes as one.
    let [mut machine, mut native] = [IMAGE_FILE_MACHINE_UNKNOWN; 2];
    // SAFETY: both numbers are what the call fills.
    let known = unsafe { IsWow64Process2(process.as_raw_handle(), &mut machine, &mut native) };
    if known == 0 || machine != IMAGE_FILE_MACHINE_UNKNOWN {
        return None;
    }
    let mut about = PROCESS_BASIC_INFORMATION::default();
    // SAFETY: the buffer is as long as it is said to be.
    let status = unsafe {
        NtQueryInformationProcess(
            process.as_raw_handle(),
            ProcessBasicInformation,
            (&raw mut about).cast(),
            size_of::<PROCESS_BASIC_INFORMATION>() as u32,
            std::ptr::null_mut(),
        )
    };
    if status != 0 || about.PebBaseAddress.is_null() {
        return None;
    }
    let parameters: usize = read(&process, about.PebBaseAddress as usize + PARAMETERS)?;
    if parameters == 0 {
        return None;
    }
    // It may change its folder while it is read, so both readings have to agree.
    let first = current_folder(&process, parameters)?;
    (current_folder(&process, parameters)? == first).then_some(())?;
    plain_folder(&first).map(as_stored)
}

/// The process keeps the text it was given, which may use short names or other capital letters than
/// the folder has. Folders of the forest are stored as the system itself names them.
fn as_stored(folder: PathBuf) -> PathBuf {
    std::fs::canonicalize(&folder)
        .ok()
        .and_then(|found| {
            let plain = found.to_str()?.strip_prefix(r"\\?\")?;
            plain.chars().nth(1).filter(|&two| two == ':')?;
            Some(PathBuf::from(plain))
        })
        .unwrap_or(folder)
}

/// A UNICODE_STRING of a 64-bit process.
#[repr(C)]
#[derive(Clone, Copy)]
struct Text {
    length: u16,
    room: u16,
    at: usize,
}

fn current_folder(process: &OwnedHandle, parameters: usize) -> Option<Vec<u16>> {
    let text: Text = read(process, parameters.checked_add(CURRENT_FOLDER)?)?;
    if text.length == 0
        || text.length % 2 != 0
        || text.length > text.room
        || text.length > LONGEST
        || text.at == 0
    {
        return None;
    }
    let mut units = vec![0u16; usize::from(text.length) / 2];
    read_into(
        process,
        text.at,
        units.as_mut_ptr().cast(),
        text.length.into(),
    )?;
    Some(units)
}

/// `T` is a number or a structure of numbers, for which any bytes are valid.
fn read<T: Copy>(process: &OwnedHandle, at: usize) -> Option<T> {
    let mut value = MaybeUninit::<T>::zeroed();
    read_into(process, at, value.as_mut_ptr().cast(), size_of::<T>())?;
    // SAFETY: every byte of it was written.
    Some(unsafe { value.assume_init() })
}

/// `buffer` has room for `size` bytes.
fn read_into(process: &OwnedHandle, at: usize, buffer: *mut u8, size: usize) -> Option<()> {
    let mut read = 0;
    // SAFETY: the buffer is writable for the size passed with it. An address that the other process
    // does not have makes the call fail.
    let done = unsafe {
        ReadProcessMemory(
            process.as_raw_handle(),
            at as *const _,
            buffer.cast(),
            size,
            &mut read,
        )
    };
    (done != 0 && read == size).then_some(())
}

/// The path of a drive or a share, without the separator Windows puts at its end.
fn plain_folder(text: &[u16]) -> Option<PathBuf> {
    let path = PathBuf::from(OsString::from_wide(text));
    let prefixed = matches!(
        path.components().next(),
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::UNC(..))
    );
    // Components leave the separator at the end of a folder out, but keep that of a drive.
    (prefixed && path.has_root()).then(|| path.components().collect())
}

#[cfg(test)]
pub(super) fn program(pid: Pid) -> Option<PathBuf> {
    image(&open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?)
}
