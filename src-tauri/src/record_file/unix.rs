use std::{
    fs::{self, File, OpenOptions},
    io,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    time::SystemTime,
};
use tempfile::NamedTempFile;

pub use std::fs::{hard_link as link, rename};

/// Opens what is there without following a link, and without waiting for the other end of a pipe.
pub fn open_record(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

pub fn replace_with(file: NamedTempFile, path: &Path) -> io::Result<()> {
    file.persist(path)?;
    Ok(())
}

/// Fails with `AlreadyExists` when something is there.
pub fn place_new(file: NamedTempFile, path: &Path) -> io::Result<()> {
    file.persist_noclobber(path)?;
    Ok(())
}

/// Puts the names that are in the folder on the disk.
pub fn sync_folder(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

pub fn set_modified(path: &Path, time: SystemTime) -> io::Result<()> {
    File::open(path)?.set_modified(time)
}

/// Which file is at this name.
pub fn identity(path: &Path) -> Option<(u64, u64)> {
    fs::symlink_metadata(path)
        .map(|of| (of.dev(), of.ino()))
        .ok()
}
