//! A lock on a file that a child process can keep.
//!
//! Unix locks with `flock`, which a child has when it has the descriptor. Windows does not pass a
//! lock of `LockFileEx` to a child, so there the file is opened so that nobody else can open it for
//! what would conflict, and the child gets its own handle of that opening.

use std::{
    io,
    path::Path,
    process::{Child, Command},
    sync::atomic::{AtomicBool, Ordering},
};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

/// Held until this is dropped and every child it was handed to has ended.
pub(crate) struct Lock {
    file: std::fs::File,
    handed_over: AtomicBool,
}

/// The lock that nobody else has at the same time. Without `wait`, fails with `WouldBlock` when
/// another has it. The file is made where it is missing, and must not be a link.
pub(crate) fn exclusive(path: &Path, wait: bool) -> io::Result<Lock> {
    Lock::new(path, false, wait)
}

/// The lock that others can have too, as long as none of them has it alone.
pub(crate) fn shared(path: &Path, wait: bool) -> io::Result<Lock> {
    Lock::new(path, true, wait)
}

impl Lock {
    fn new(path: &Path, shared: bool, wait: bool) -> io::Result<Self> {
        let file = system::lock(path, shared, wait)?;
        if !file.metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(Self {
            file,
            handed_over: AtomicBool::new(false),
        })
    }

    /// Starts `command` with the lock, which it keeps even when this process is killed.
    ///
    /// On Unix the child has the descriptor `as_raw_fd` tells, and so do the processes it starts.
    /// On Windows only the child itself has a handle, and it is not told which. There it starts
    /// without a window, in place of any creation flags of `command`.
    pub(crate) fn spawn(&self, command: Command) -> io::Result<Child> {
        let child = system::spawn(&self.file, command)?;
        self.handed_over.store(true, Ordering::Relaxed);
        Ok(child)
    }

    /// Lets go after a child that had the lock has ended. On Unix this also takes it from a process
    /// that still has the descriptor. Windows cannot, and there it is free once all have closed it.
    pub(crate) fn release(self) {
        system::unlock(&self.file);
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        // Closing is all that may happen after a child got the lock, or the child would lose it.
        // Otherwise a child that another thread is just starting can have a copy until its exec.
        if !self.handed_over.load(Ordering::Relaxed) {
            system::unlock(&self.file);
        }
    }
}

#[cfg(unix)]
impl std::os::fd::AsRawFd for Lock {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        self.file.as_raw_fd()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Read,
        process::Stdio,
        thread,
        time::{Duration, Instant},
    };

    const HELPER: &str = "MOSSBAND_TEST_LOCK";
    const PATIENCE: Duration = Duration::from_secs(20);

    /// This test program again, as the helper below. It runs until its input is closed.
    fn again() -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["file_lock::tests::helper", "--exact", "--nocapture"])
            .env(HELPER, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::null());
        command
    }

    #[test]
    fn helper() {
        if std::env::var_os(HELPER).is_some() {
            let _ = io::stdin().read_to_end(&mut Vec::new());
        }
    }

    fn end(mut child: Child) {
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
    }

    fn busy(lock: io::Result<Lock>) -> bool {
        lock.is_err_and(|error| error.kind() == io::ErrorKind::WouldBlock)
    }

    /// Another test that is starting a process can hold a descriptor for a moment.
    fn freed(path: &Path) -> bool {
        let begun = Instant::now();
        while begun.elapsed() < PATIENCE {
            if exclusive(path, false).is_ok() {
                return true;
            }
            thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn one_holder_refuses_another_until_it_is_dropped() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("lock");
        let held = exclusive(&path, false).unwrap();
        assert!(busy(exclusive(&path, false)));
        assert!(busy(shared(&path, false)));
        drop(held);
        exclusive(&path, false).unwrap();
    }

    #[test]
    fn shared_holders_refuse_only_an_exclusive_one() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("lock");
        let first = shared(&path, false).unwrap();
        let second = shared(&path, false).unwrap();
        assert!(busy(exclusive(&path, false)));
        drop(first);
        assert!(busy(exclusive(&path, false)));
        drop(second);
        exclusive(&path, false).unwrap();
    }

    #[test]
    fn waiting_takes_the_lock_once_it_is_free() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("lock");
        let held = exclusive(&path, false).unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let other = path.clone();
        let waiting = thread::spawn(move || {
            let lock = exclusive(&other, true);
            send.send(()).unwrap();
            lock.map(drop)
        });
        assert!(receive.recv_timeout(Duration::from_millis(300)).is_err());
        drop(held);
        receive.recv_timeout(PATIENCE).unwrap();
        waiting.join().unwrap().unwrap();
    }

    #[test]
    fn a_child_keeps_the_lock_until_it_ends() {
        let folder = tempfile::tempdir().unwrap();
        for (name, lock) in [
            ("alone", exclusive as fn(&Path, bool) -> io::Result<Lock>),
            ("shared", shared),
        ] {
            let path = folder.path().join(name);
            let held = lock(&path, false).unwrap();
            let child = held.spawn(again()).unwrap();
            drop(held);
            assert!(busy(exclusive(&path, false)), "{name}");
            end(child);
            assert!(freed(&path), "{name}");
        }
    }

    #[test]
    fn a_child_started_meanwhile_does_not_get_the_lock() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("lock");
        let held = exclusive(&path, false).unwrap();
        let holder = held.spawn(again()).unwrap();
        let other = again().spawn().unwrap();
        drop(held);
        end(holder);
        assert!(freed(&path));
        end(other);
    }

    #[cfg(unix)]
    #[test]
    fn releasing_frees_a_lock_a_child_still_has() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("lock");
        let held = exclusive(&path, false).unwrap();
        let child = held.spawn(again()).unwrap();
        held.release();
        exclusive(&path, false).unwrap();
        end(child);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_or_a_folder_is_not_locked() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("lock");
        std::os::unix::fs::symlink(folder.path().join("elsewhere"), &path).unwrap();
        assert!(exclusive(&path, false).is_err());
        assert!(!folder.path().join("elsewhere").exists());
        assert!(exclusive(folder.path(), false).is_err());
    }
}
