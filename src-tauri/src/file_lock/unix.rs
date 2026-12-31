//! The Unix side.

use rustix::fs::{flock, FlockOperation};
use std::{
    fs::{File, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::{fs::OpenOptionsExt, process::CommandExt},
    },
    path::Path,
    process::{Child, Command},
};

pub fn lock(path: &Path, shared: bool, wait: bool) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let operation = match (shared, wait) {
        (false, false) => FlockOperation::NonBlockingLockExclusive,
        (false, true) => FlockOperation::LockExclusive,
        (true, false) => FlockOperation::NonBlockingLockShared,
        (true, true) => FlockOperation::LockShared,
    };
    loop {
        match flock(&file, operation) {
            Ok(()) => return Ok(file),
            // A signal ended the wait, not the lock.
            Err(rustix::io::Errno::INTR) => {}
            Err(error) => return Err(error.into()),
        }
    }
}

pub fn unlock(file: &File) {
    let _ = flock(file, FlockOperation::Unlock);
}

pub fn spawn(file: &File, mut command: Command) -> io::Result<Child> {
    let lock = file.as_raw_fd();
    // SAFETY: the child only calls fcntl before exec, which does not allocate. The descriptor is
    // open, as the file is borrowed until the command is gone.
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(lock, libc::F_SETFD, 0) == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    command.spawn()
}
