//! What tests do to files and processes, said once for every system.

use crate::held_folder::{self, Stat};
use std::{
    fs, io,
    path::{Path, PathBuf},
    process::ExitStatus,
};

/// Gives the access back when it goes, also after a failed assertion.
pub struct Denied {
    path: PathBuf,
    #[cfg(unix)]
    before: fs::Permissions,
}

/// Nobody may read this file until the returned value goes.
pub fn deny_reads(path: &Path) -> Denied {
    deny(path, 0o000, "(RD)")
}

/// Nothing in this folder may be added, removed or written until the returned value goes.
pub fn deny_changes(folder: &Path) -> Denied {
    deny(folder, 0o500, "(OI)(CI)(WD,AD,DE,DC)")
}

#[cfg(unix)]
fn deny(path: &Path, mode: u32, _: &str) -> Denied {
    use std::os::unix::fs::PermissionsExt;
    let before = fs::metadata(path).unwrap().permissions();
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    Denied {
        path: path.to_owned(),
        before,
    }
}

/// The read-only attribute stops neither reading nor changing a folder, so this is a rule in
/// the access list, for everyone.
#[cfg(windows)]
fn deny(path: &Path, _: u32, rights: &str) -> Denied {
    icacls(path, &["/deny", &format!("*S-1-1-0:{rights}")]);
    Denied {
        path: path.to_owned(),
    }
}

#[cfg(windows)]
fn icacls(path: &Path, args: &[&str]) {
    let done = std::process::Command::new("icacls")
        .arg(path)
        .args(args)
        .output()
        .unwrap();
    assert!(done.status.success(), "icacls {args:?}: {done:?}");
}

impl Drop for Denied {
    fn drop(&mut self) {
        // The test may have removed or moved what it denied.
        if !self.path.exists() {
            return;
        }
        #[cfg(unix)]
        fs::set_permissions(&self.path, self.before.clone()).unwrap();
        #[cfg(windows)]
        icacls(&self.path, &["/remove:d", "*S-1-1-0"]);
    }
}

pub fn set_modified(path: &Path, time: std::time::SystemTime) {
    // Windows changes a time only through a handle that may write.
    let file = fs::OpenOptions::new()
        .read(true)
        .write(cfg!(windows))
        .open(path)
        .unwrap();
    file.set_modified(time).unwrap();
}

/// What the system says when the disk is full.
pub fn disk_full() -> io::Error {
    // Windows: ERROR_DISK_FULL.
    #[cfg(windows)]
    return io::Error::from_raw_os_error(112);
    #[cfg(unix)]
    return io::Error::from_raw_os_error(libc::ENOSPC);
}

/// What is at the path now. A link is not followed.
pub fn seen(path: &Path) -> Stat {
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        };
        options
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    }
    held_folder::stat_open(&options.open(path).unwrap()).unwrap()
}

/// Which file is at the path.
pub fn file_identity(path: &Path) -> (u64, u64) {
    seen(path).identity
}

/// Creates a new file only its owner may use, as the app makes its own.
pub fn write_private(path: &Path, bytes: &[u8]) {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path).unwrap().write_all(bytes).unwrap();
}

/// Lets Git run this script. Git for Windows runs any file that starts with `#!`.
pub fn make_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(windows)]
    let _ = path;
}

/// A path as a shell script takes it: there a backslash is not a separator.
pub fn sh_path(path: &Path) -> String {
    let path = path.to_str().unwrap();
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

pub fn symlink(original: impl AsRef<Path>, link: impl AsRef<Path>) -> io::Result<()> {
    let (original, link) = (original.as_ref(), link.as_ref());
    #[cfg(unix)]
    return std::os::unix::fs::symlink(original, link);
    // Windows asks at creation whether the link leads to a folder.
    #[cfg(windows)]
    if link.parent().unwrap().join(original).is_dir() {
        std::os::windows::fs::symlink_dir(original, link)
    } else {
        std::os::windows::fs::symlink_file(original, link)
    }
}

#[cfg(windows)]
const STOPPED: u32 = 0x5709;

/// Ends this process with no unwinding, so that the files a sudden exit leaves stay.
pub fn stop_at_once() -> ! {
    #[cfg(unix)]
    {
        // SIGKILL can arrive after kill returns.
        let sent = unsafe { libc::kill(libc::getpid(), libc::SIGKILL) };
        assert_eq!(sent, 0, "sending SIGKILL: {}", io::Error::last_os_error());
    }
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        assert_ne!(TerminateProcess(GetCurrentProcess(), STOPPED), 0);
    }
    loop {
        std::thread::park();
    }
}

/// Whether the process ended through `stop_at_once`.
pub fn stopped_at_once(status: ExitStatus) -> bool {
    #[cfg(unix)]
    return std::os::unix::process::ExitStatusExt::signal(&status) == Some(libc::SIGKILL);
    #[cfg(windows)]
    return status.code() == Some(STOPPED as i32);
}

/// Shell text that waits for nothing but writes the id this system knows for the last background
/// process. The shell of Git for Windows counts its own.
pub fn sh_save_last_pid(file: &str) -> String {
    if cfg!(windows) {
        // The id is the one of the program only after the shell has started it.
        format!("sleep 1\ncat \"/proc/$!/winpid\" > {file}")
    } else {
        format!("printf '%s\\n' \"$!\" > {file}")
    }
}

/// Whether the process with this id has not ended yet.
pub fn process_runs(pid: u32) -> bool {
    #[cfg(unix)]
    return unsafe { libc::kill(pid as libc::pid_t, 0) } == 0;
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, WAIT_TIMEOUT},
            System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
        };
        // SAFETY: the handle is used only here and closed before returning.
        unsafe {
            let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if process.is_null() {
                return false;
            }
            let runs = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
            CloseHandle(process);
            runs
        }
    }
}

/// Ends a process a test left behind.
pub fn end_process(pid: u32) {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGKILL);
    }
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .output();
}

/// A process taken hold of while it runs. Windows gives the id of an ended process to the next one
/// at once, and a handle stays with the process it was opened for.
pub struct Held {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    handle: std::os::windows::io::OwnedHandle,
}

impl Held {
    #[cfg(unix)]
    pub fn new(pid: u32) -> Self {
        assert!(process_runs(pid), "process {pid} does not run");
        Self { pid }
    }

    #[cfg(windows)]
    pub fn new(pid: u32) -> Self {
        use std::os::windows::io::{FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        };
        // SAFETY: no pointer is passed, and the handle gets one owner below.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
        assert!(!handle.is_null(), "process {pid} does not run");
        // SAFETY: the handle is open and nothing else closes it.
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        let held = Self { handle };
        assert!(held.runs(), "process {pid} does not run");
        held
    }

    pub fn runs(&self) -> bool {
        #[cfg(unix)]
        return process_runs(self.pid);
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::{
                Foundation::WAIT_TIMEOUT, System::Threading::WaitForSingleObject,
            };
            // SAFETY: the handle is open for as long as self.
            unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 0) == WAIT_TIMEOUT }
        }
    }

    pub fn end(&self) {
        #[cfg(unix)]
        end_process(self.pid);
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            // SAFETY: the handle is open for as long as self.
            unsafe {
                windows_sys::Win32::System::Threading::TerminateProcess(
                    self.handle.as_raw_handle(),
                    1,
                );
            }
        }
    }
}

/// Cargo runs tests in a job that no process can leave, so under it nothing that has to outlive
/// the app can start. There, this runs the test in a process that Windows Management starts,
/// which is in no job of the runner's, requires that it passes, and answers true: the caller is
/// then done.
#[cfg(windows)]
pub fn ran_outside_the_runner(test: &str) -> bool {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    const OUTSIDE: &str = "MOSSBAND_TEST_OUTSIDE_THE_RUNNER";
    if std::env::var_os(OUTSIDE).is_some() || !held_by_the_runner() {
        return false;
    }
    let folder = tempfile::tempdir().unwrap();
    let log = folder.path().join("log");
    let line = format!(
        r#"cmd.exe /d /s /c "set "{OUTSIDE}=1"&& "{}" --exact {test} --nocapture > "{}" 2>&1""#,
        std::env::current_exe().unwrap().display(),
        log.display(),
    );
    let started = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg("exit (Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:MOSSBAND_LINE}).ReturnValue")
        .env("MOSSBAND_LINE", line)
        .output()
        .unwrap();
    assert!(started.status.success(), "{started:?}");
    let read = || fs::read_to_string(&log).unwrap_or_default();
    let start = Instant::now();
    while !read().contains("test result:") {
        assert!(start.elapsed() < Duration::from_secs(600), "{}", read());
        thread::sleep(Duration::from_millis(50));
    }
    assert!(read().contains("test result: ok. 1 passed"), "{}", read());
    true
}

/// Whether this process is in a job it cannot leave.
#[cfg(windows)]
fn held_by_the_runner() -> bool {
    use windows_sys::Win32::System::{
        JobObjects::{
            IsProcessInJob, JobObjectExtendedLimitInformation, QueryInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        },
        Threading::GetCurrentProcess,
    };
    let mut in_job = 0;
    // SAFETY: the current process handle is always live; no job is named.
    let asked = unsafe { IsProcessInJob(GetCurrentProcess(), std::ptr::null_mut(), &mut in_job) };
    assert_ne!(asked, 0, "{}", io::Error::last_os_error());
    if in_job == 0 {
        return false;
    }
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    // SAFETY: a null job means the job of this process; the buffer has the stated size.
    let asked = unsafe {
        QueryInformationJobObject(
            std::ptr::null_mut(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_mut(&mut limits).cast(),
            size_of_val(&limits) as u32,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(asked, 0, "{}", io::Error::last_os_error());
    limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK == 0
}
