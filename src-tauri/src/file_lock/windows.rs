//! The Windows side. A share mode lasts as long as any handle of the opening it came with.

use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle, process::CommandExt},
    path::Path,
    process::{Child, Command},
    ptr, thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, ERROR_SHARING_VIOLATION},
    Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ},
    System::Threading::{GetCurrentProcess, CREATE_NO_WINDOW, CREATE_SUSPENDED},
};

const PAUSE: Duration = Duration::from_millis(20);
/// A virus scanner or the like can have the file open for a moment, which looks like a lock.
const PASSING: Duration = Duration::from_millis(200);

pub fn lock(path: &Path, shared: bool, wait: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    // A link is opened itself, and then refused as it is not a file.
    options
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    if shared {
        // A shared holder must not ask to write, or the next one would be refused. So the file is
        // made first. Where that fails, the opening below says why.
        let _ = OpenOptions::new().write(true).create_new(true).open(path);
        options.share_mode(FILE_SHARE_READ);
    } else {
        options
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0);
    }
    let begun = Instant::now();
    loop {
        match options.open(path) {
            Err(error) if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => {
                if !wait && begun.elapsed() >= PASSING {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                thread::sleep(PAUSE);
            }
            opened => return opened,
        }
    }
}

/// Closing the handle is what lets go.
pub fn unlock(_file: &File) {}

/// The child gets its handle before it runs. No handle here is inheritable, so no other child that
/// starts meanwhile gets one.
///
/// Were this process killed before the child runs, the child would stay suspended, and keep the
/// lock if it has its handle by then.
pub fn spawn(file: &File, mut command: Command) -> io::Result<Child> {
    let mut child = command
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .spawn()?;
    if let Err(error) = give(file, &child).and_then(|()| crate::child::resume(child.id())) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

fn give(file: &File, child: &Child) -> io::Result<()> {
    // The child closes it when it ends. Nothing here needs its number.
    let mut theirs = ptr::null_mut();
    // SAFETY: the file and the child are open, and theirs is what the call fills.
    let given = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            file.as_raw_handle(),
            child.as_raw_handle(),
            &mut theirs,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if given == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
