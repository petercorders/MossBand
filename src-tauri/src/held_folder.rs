//! Work inside a folder that is held open.
//!
//! The folder stays the one that was opened, also when its path is renamed or replaced by a link
//! meanwhile. Everything in it is reached by one name from the open folder, never by a path, and
//! a link at that name is not followed.
//!
//! A missing name is `NotFound`, and creating over something is `AlreadyExists`. A refusal, such as
//! of a link, is neither, and `is_blocked` tells it apart from other failures.

use crate::fault::Fault;
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io,
    path::{Path, PathBuf},
};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(windows, test))]
mod swap;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;
#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

/// The most that one extended attribute or stream of a file may hold.
pub const BYTE_LIMIT: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    File,
    Folder,
    /// A link, a pipe or a device.
    Other,
}

#[derive(Clone, Copy, Debug)]
pub struct Stat {
    pub kind: Kind,
    pub identity: (u64, u64),
    /// How many names it has.
    pub links: u64,
    pub size: u64,
    /// What it takes on the disk.
    pub allocated: u64,
    /// Seconds and nanoseconds since 1970.
    pub modified: (i64, i64),
    /// Also changes when only the name or the access does.
    pub changed: (i64, i64),
    /// The type and access bits of Unix, or the attributes of Windows.
    pub mode: u32,
    /// The Unix user and group. Windows has neither here, and both are 0.
    pub owner: u32,
    pub group: u32,
    /// Nobody may write it: no write bit on Unix, the attribute on Windows.
    pub read_only: bool,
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

/// Like `open_file`, for reading and writing. A file that may not be written is
/// `PermissionDenied`, or `ReadOnlyFilesystem` where the whole volume is.
pub fn open_file_to_change(folder: &File, name: impl AsRef<OsStr>) -> io::Result<File> {
    system::open_file_to_change(folder, one(name.as_ref())?)
}

/// Makes a file to write. On Unix it is for this user alone; Windows gives it the access of the
/// folder.
pub fn create_file(folder: &File, name: impl AsRef<OsStr>) -> io::Result<File> {
    system::create_file(folder, one(name.as_ref())?)
}

/// Makes a folder for this user alone. On Windows SYSTEM and Administrators have access too, and
/// what is made in the folder takes all of that.
pub fn create_folder(folder: &File, name: impl AsRef<OsStr>) -> io::Result<()> {
    system::create_folder(folder, one(name.as_ref())?)
}

/// What is at the name itself.
pub fn kind(folder: &File, name: impl AsRef<OsStr>) -> io::Result<Kind> {
    system::kind(folder, one(name.as_ref())?)
}

/// About what is at the name itself.
pub fn stat(folder: &File, name: impl AsRef<OsStr>) -> io::Result<Stat> {
    system::stat(folder, one(name.as_ref())?)
}

/// About the open file or folder.
pub fn stat_open(file: &File) -> io::Result<Stat> {
    system::stat_open(file)
}

/// Whether the error says that a link was refused, or that something other than a folder is where
/// a folder must be.
pub fn is_blocked(error: &io::Error) -> bool {
    system::is_blocked(error)
}

/// Whether this user owns the open file or folder and nobody else has access to it. SYSTEM and
/// Administrators may have it on Windows.
pub fn is_private(file: &File) -> io::Result<bool> {
    system::is_private(file)
}

#[cfg(windows)]
pub use system::is_private_parent;

/// The path that leads to the open folder now, if the system can tell.
pub fn path(folder: &File) -> Option<PathBuf> {
    system::path(folder)
}

/// Whether the folder is `root` or in it. `None` when there is no end to the folders above.
pub fn inside(folder: &File, root: (u64, u64)) -> io::Result<Option<bool>> {
    above(folder, |folder| Ok(identity(folder)? == root))
}

/// Whether the folder or one above it has something named `.git`. `None` as for `inside`.
pub fn in_git(folder: &File) -> io::Result<Option<bool>> {
    above(folder, |folder| match kind(folder, ".git") {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    })
}

/// Goes from the folder to the top and stops where `found` says yes.
fn above(
    folder: &File,
    mut found: impl FnMut(&File) -> io::Result<bool>,
) -> io::Result<Option<bool>> {
    let mut folder = folder.try_clone()?;
    for _ in 0..1024 {
        if found(&folder)? {
            return Ok(Some(true));
        }
        let here = identity(&folder)?;
        folder = parent(&folder)?;
        if here == identity(&folder)? {
            return Ok(Some(false));
        }
    }
    Ok(None)
}

/// Gives `to` what `from` has besides its text: who may read it, its flags, and on Windows its
/// creation time and other streams. What cannot be kept is an error. `to` must be new.
pub fn copy_file_metadata(from: &File, to: &File) -> Result<(), Fault> {
    system::copy_file_metadata(from, to)
}

/// A digest of what `copy_file_metadata` keeps.
pub fn attributes(file: &File) -> Result<Vec<u8>, Fault> {
    system::attributes(file)
}

/// Whether the file and the write cache of its disk were written out.
pub fn flush_volume(file: &File) -> bool {
    system::flush_volume(file)
}

#[cfg(test)]
thread_local! {
    /// Runs once, right after this thread locks a folder without waiting.
    pub static WHILE_LOCKED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// A folder that no other holder of this lock may use until this is dropped. The system lets go
/// of it when the process ends, however it ends.
///
/// Unix locks the folder itself. Windows cannot, and locks a file named `LOCK` in it.
///
/// Closing what is locked is not enough to let go of it. A process the app starts has a copy of
/// every open file until its exec, and the lock would last until that copy is closed too.
pub struct Locked {
    folder: File,
    lock: Option<system::Lock>,
}

/// The name of the file that is locked on Windows.
#[cfg(windows)]
const LOCK: &str = ".lock";

impl Locked {
    /// Fails with `WouldBlock` when another holds it.
    pub fn now(folder: File) -> io::Result<Self> {
        let locked = Self::new(folder, false)?;
        #[cfg(test)]
        if let Some(meanwhile) = WHILE_LOCKED.take() {
            meanwhile();
        }
        Ok(locked)
    }

    pub fn wait(folder: File) -> io::Result<Self> {
        Self::new(folder, true)
    }

    fn new(folder: File, wait: bool) -> io::Result<Self> {
        let lock = Some(system::lock(&folder, wait)?);
        Ok(Self { folder, lock })
    }

    /// Renames the locked folder, which is at `name` in `parent`.
    ///
    /// Windows does not rename a folder while a file in it is open, so it lets go of the lock for
    /// that moment. Only call this where nobody else can be waiting to take it.
    pub fn rename(
        &mut self,
        parent: &File,
        name: impl AsRef<OsStr>,
        new: impl AsRef<OsStr>,
    ) -> io::Result<()> {
        if system::LOCKS_A_FILE_INSIDE {
            self.lock = None;
        }
        let renamed = rename(parent, name, parent, new);
        if self.lock.is_none() {
            self.lock = system::lock(&self.folder, false).ok();
        }
        renamed
    }
}

impl std::ops::Deref for Locked {
    type Target = File;

    fn deref(&self) -> &File {
        &self.folder
    }
}

/// Removes what locking left in the folder, before the folder itself is removed.
pub fn remove_lock(folder: &File) -> io::Result<()> {
    system::remove_lock(folder)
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

/// Like `rename`, but never replaces: with something at the new name it is `AlreadyExists`.
pub fn rename_new(
    from: &File,
    name: impl AsRef<OsStr>,
    to: &File,
    new: impl AsRef<OsStr>,
) -> io::Result<()> {
    system::rename_new(from, one(name.as_ref())?, to, one(new.as_ref())?)
}

/// Swaps `staged` in the stage folder with what is at `name` in `parent`. Both folders are on one
/// volume, and the stage has nothing named `DISPLACED`.
///
/// Unix does it in one step. Windows takes three, so a failure or a stop can leave the file from
/// `name` in the stage as `DISPLACED`, which `settle_swap` then deals with.
pub fn swap(
    stage: &File,
    staged: impl AsRef<OsStr>,
    parent: &File,
    name: impl AsRef<OsStr>,
) -> Result<(), Fault> {
    system::swap(stage, one(staged.as_ref())?, parent, one(name.as_ref())?)
}

/// Where the file from `name` is in the stage while the new one takes its place.
pub const DISPLACED: &str = "displaced";

/// Whether a swap has left its file in the stage. When that cannot be told, it has.
pub fn holds_displaced(stage: &File) -> bool {
    !matches!(stat(stage, DISPLACED), Err(error) if error.kind() == io::ErrorKind::NotFound)
}

/// Finishes or takes back a swap that stopped, going by what is there. `staged`, `parent` and
/// `name` are those of the swap. Without `DISPLACED` there is nothing to do.
///
/// When another file has taken the name, all three are left as they are, and the stage still
/// holds `DISPLACED` afterwards.
pub fn settle_swap(
    stage: &File,
    staged: impl AsRef<OsStr>,
    parent: &File,
    name: impl AsRef<OsStr>,
) -> io::Result<()> {
    match stat(stage, DISPLACED) {
        Ok(_) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    match stat(stage, staged.as_ref()) {
        // The new file never got to the name. The old one goes back, unless the name is taken.
        Ok(_) => match rename_new(stage, DISPLACED, parent, name) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
            moved => moved?,
        },
        // The new file did get there. The old one takes the place it left.
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            rename_new(stage, DISPLACED, stage, staged)?
        }
        Err(error) => return Err(error),
    }
    sync(parent)?;
    sync(stage)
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
