use std::{
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{FileTypeExt, OpenOptionsExt},
    },
    path::Path,
};

pub use std::os::unix::fs::FileExt;

pub(super) const PIPE: &str = "instance.pipe";

/// Where the first app reads what later starts ask.
pub type Pipe = File;

/// Whether the lock is this one's now. It stays until the file is closed.
pub fn try_lock(lock: &File) -> io::Result<bool> {
    match rustix::fs::flock(lock, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(true),
        Err(rustix::io::Errno::WOULDBLOCK | rustix::io::Errno::INTR) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub fn read_at(lock: &File, bytes: &mut [u8], offset: u64) -> io::Result<()> {
    lock.read_exact_at(bytes, offset)
}

pub fn write_at(lock: &File, bytes: &[u8], offset: u64) -> io::Result<()> {
    lock.write_all_at(bytes, offset)
}

/// Nobody reads while the first app starts or ends, and then this does nothing.
pub fn ask(data: &Path, what: u8) -> bool {
    let opened = OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(data.join(PIPE));
    opened.is_ok_and(|mut pipe| pipe.write_all(&[what]).is_ok())
}

/// Called with the lock held, so nobody else replaces the file.
pub fn pipe(data: &Path) -> io::Result<Pipe> {
    let path = data.join(PIPE);
    match fs::symlink_metadata(&path) {
        Ok(found) if found.file_type().is_fifo() => {}
        found => {
            if found.is_ok() {
                fs::remove_file(&path)?;
            }
            let name = CString::new(path.as_os_str().as_bytes())?;
            // SAFETY: the name is a valid C string for the length of the call.
            if unsafe { libc::mkfifo(name.as_ptr(), 0o600) } != 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    // Open for both, so that it does not end when a later start closes its side.
    OpenOptions::new().read(true).write(true).open(path)
}
