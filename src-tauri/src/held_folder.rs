//! Work inside a folder that is held open.
//!
//! The folder stays the one that was opened, also when its path is renamed or replaced by a link
//! meanwhile. Everything in it is reached by one name from the open folder, never by a path, and
//! a link at that name is not followed.
//!
//! A missing name is `NotFound`, and creating over something is `AlreadyExists`. A refusal, such as
//! of a link, is neither.

use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io,
    path::Path,
};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;
#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    File,
    Folder,
    /// A link, a pipe or a device.
    Other,
}

/// Opens the folder to hold. Only its last part may not be a link.
pub fn open(path: &Path) -> io::Result<File> {
    system::open(path)
}

pub fn open_folder(folder: &File, name: impl AsRef<OsStr>) -> io::Result<File> {
    system::open_folder(folder, one(name.as_ref())?)
}

/// The folder that this one is in now. The top is in itself.
pub fn parent(folder: &File) -> io::Result<File> {
    system::parent(folder)
}

/// Opens for reading, and never waits for the other end of a pipe. Unix also opens a folder.
pub fn open_file(folder: &File, name: impl AsRef<OsStr>) -> io::Result<File> {
    system::open_file(folder, one(name.as_ref())?)
}

/// Makes a file to write. On Unix it is for this user alone; Windows gives it the access of the
/// folder.
pub fn create_file(folder: &File, name: impl AsRef<OsStr>) -> io::Result<File> {
    system::create_file(folder, one(name.as_ref())?)
}

/// Makes a folder, with access as for `create_file`.
pub fn create_folder(folder: &File, name: impl AsRef<OsStr>) -> io::Result<()> {
    system::create_folder(folder, one(name.as_ref())?)
}

/// What is at the name itself.
pub fn kind(folder: &File, name: impl AsRef<OsStr>) -> io::Result<Kind> {
    system::kind(folder, one(name.as_ref())?)
}

/// Moves in one step, and replaces a file that is at the new name.
pub fn rename(
    from: &File,
    name: impl AsRef<OsStr>,
    to: &File,
    new: impl AsRef<OsStr>,
) -> io::Result<()> {
    system::rename(from, one(name.as_ref())?, to, one(new.as_ref())?)
}

/// Removes a file, or a link and not what it leads to.
pub fn remove_file(folder: &File, name: impl AsRef<OsStr>) -> io::Result<()> {
    system::remove_file(folder, one(name.as_ref())?)
}

/// Removes an empty folder.
pub fn remove_folder(folder: &File, name: impl AsRef<OsStr>) -> io::Result<()> {
    system::remove_folder(folder, one(name.as_ref())?)
}

/// The names in the folder, from the first on for every call.
pub fn names(folder: &File) -> io::Result<impl Iterator<Item = io::Result<OsString>>> {
    let names = system::names(folder)?;
    Ok(names.filter(|name| !matches!(name, Ok(name) if name == "." || name == "..")))
}

/// Puts the names that were changed in the folder on the disk.
pub fn sync(folder: &File) -> io::Result<()> {
    system::sync(folder)
}

/// Which file or folder is open.
pub fn identity(file: &File) -> io::Result<(u64, u64)> {
    system::identity(file)
}

/// How many names an open file has.
pub fn links(file: &File) -> io::Result<u64> {
    system::links(file)
}

/// Refuses what would lead out of the folder.
fn one(name: &OsStr) -> io::Result<&OsStr> {
    let bytes = name.as_encoded_bytes();
    // On Windows a colon names another stream of a file.
    let apart = |byte: &u8| *byte == b'/' || cfg!(windows) && matches!(byte, b'\\' | b':');
    if matches!(bytes, b"" | b"." | b"..") || bytes.iter().any(apart) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(name)
}

#[cfg(test)]
mod tests;
