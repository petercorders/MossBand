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
