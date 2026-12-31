//! A virus scanner or an indexer may hold a file for a moment, and Windows then refuses to open,
//! replace or link it. Each of these is tried again for a short time.

use std::{
    fs::{self, File, OpenOptions},
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::Path,
    thread,
    time::{Duration, Instant, SystemTime},
};
use tempfile::NamedTempFile;
use windows_sys::Win32::{
    Foundation::{ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION},
    Storage::FileSystem::{
        GetFileInformationByHandle, MoveFileExW, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    },
};

/// How long a file that another program holds is waited for.
const HELD: Duration = Duration::from_secs(2);

pub fn retried<T>(mut action: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let begun = Instant::now();
    let mut pause = Duration::from_millis(1);
    loop {
        match action() {
            Err(error) if held(&error) && begun.elapsed() < HELD => {
                thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(50));
            }
            done => return done,
        }
    }
}

fn held(error: &io::Error) -> bool {
    let codes = [
        ERROR_ACCESS_DENIED,
        ERROR_SHARING_VIOLATION,
        ERROR_LOCK_VIOLATION,
    ];
    error
        .raw_os_error()
        .is_some_and(|code| codes.contains(&(code as u32)))
}

/// Opens what is there, and of a link or another reparse point never what it leads to.
pub fn open_record(path: &Path) -> io::Result<File> {
    // A folder is refused like a held file, and would be waited for.
    if fs::symlink_metadata(path).is_ok_and(|found| found.is_dir()) {
        return Err(no_file());
    }
    let file = retried(|| {
        OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    })?;
    no_link(file)
}

/// Refuses a link or another reparse point that was opened itself.
pub fn no_link(file: File) -> io::Result<File> {
    if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(no_file());
    }
    Ok(file)
}

fn no_file() -> io::Error {
    io::Error::other("record is not a regular file")
}

pub fn replace_with(file: NamedTempFile, path: &Path) -> io::Result<()> {
    publish(file, path, MOVEFILE_REPLACE_EXISTING)
}

/// Fails with `AlreadyExists` when something is there.
pub fn place_new(file: NamedTempFile, path: &Path) -> io::Result<()> {
    publish(file, path, 0)
}

fn publish(file: NamedTempFile, path: &Path, how: u32) -> io::Result<()> {
    // Keeping it also takes away the mark of a temporary file.
    let (file, from) = file.keep()?;
    drop(file);
    moved(&from, path, how).inspect_err(|_| {
        let _ = fs::remove_file(&from);
    })
}

pub fn rename(from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
    moved(from.as_ref(), to.as_ref(), MOVEFILE_REPLACE_EXISTING)
}

/// Moves in one step, and returns once that is on the disk.
fn moved(from: &Path, to: &Path, how: u32) -> io::Result<()> {
    let wide = |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
    let (from, to) = (wide(from), wide(to));
    retried(|| {
        // SAFETY: both names end in zero and live as long as the call.
        done(unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), how | MOVEFILE_WRITE_THROUGH) })
    })
}

pub fn link(from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
    retried(|| fs::hard_link(from.as_ref(), to.as_ref()))
}

/// A folder cannot be flushed as on Unix. A new record is moved with write-through instead.
pub fn sync_folder(_: &Path) -> io::Result<()> {
    Ok(())
}

pub fn set_modified(path: &Path, time: SystemTime) -> io::Result<()> {
    retried(|| {
        OpenOptions::new()
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?
            .set_modified(time)
    })
}

/// Which file is at this name.
pub fn identity(path: &Path) -> Option<(u64, u64)> {
    let file = retried(|| {
        OpenOptions::new()
            .access_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
    })
    .ok()?;
    identity_of(&file).ok()
}

pub fn identity_of(file: &File) -> io::Result<(u64, u64)> {
    let found = information(file)?;
    let number = u64::from(found.nFileIndexHigh) << 32 | u64::from(found.nFileIndexLow);
    Ok((found.dwVolumeSerialNumber.into(), number))
}

pub fn information(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut found = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is open and found is what the call fills.
    done(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut found) })?;
    Ok(found)
}

pub fn done(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
