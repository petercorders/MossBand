use super::{Kind, Stat, BYTE_LIMIT};
use crate::fault::{Code, Fault};
use rustix::fs::{self, AtFlags, Dir, FileType, FlockOperation, Mode, OFlags};
use sha2::{Digest, Sha256};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io,
    os::{
        fd::AsRawFd,
        unix::{ffi::OsStrExt, fs::MetadataExt},
    },
    path::{Path, PathBuf},
};

#[cfg(target_os = "macos")]
use std::ffi::{c_int, c_void, CStr};

const FOLDER: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

pub fn open(path: &Path) -> io::Result<File> {
    Ok(fs::open(path, FOLDER, Mode::empty())?.into())
}

pub fn open_folder(folder: &File, name: &OsStr) -> io::Result<File> {
    Ok(fs::openat(folder, name, FOLDER, Mode::empty())?.into())
}

pub fn parent(folder: &File) -> io::Result<File> {
    open_folder(folder, OsStr::new(".."))
}

pub fn open_file(folder: &File, name: &OsStr) -> io::Result<File> {
    let flags = OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    Ok(fs::openat(folder, name, flags, Mode::empty())?.into())
}

pub fn open_file_to_change(folder: &File, name: &OsStr) -> io::Result<File> {
    let flags = OFlags::RDWR | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    Ok(fs::openat(folder, name, flags, Mode::empty())?.into())
}

pub fn create_file(folder: &File, name: &OsStr) -> io::Result<File> {
    let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC;
    Ok(fs::openat(folder, name, flags, Mode::RUSR | Mode::WUSR)?.into())
}

pub fn create_folder(folder: &File, name: &OsStr) -> io::Result<()> {
    Ok(fs::mkdirat(folder, name, Mode::RWXU)?)
}

pub fn kind(folder: &File, name: &OsStr) -> io::Result<Kind> {
    Ok(stat(folder, name)?.kind)
}

pub fn stat(folder: &File, name: &OsStr) -> io::Result<Stat> {
    Ok(told(fs::statat(folder, name, AtFlags::SYMLINK_NOFOLLOW)?))
}

pub fn stat_open(file: &File) -> io::Result<Stat> {
    Ok(told(fs::fstat(file)?))
}

pub fn is_blocked(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR))
}

#[allow(clippy::unnecessary_cast)] // The types differ between the systems.
fn told(found: fs::Stat) -> Stat {
    Stat {
        kind: match FileType::from_raw_mode(found.st_mode) {
            FileType::RegularFile => Kind::File,
            FileType::Directory => Kind::Folder,
            _ => Kind::Other,
        },
        identity: (found.st_dev as u64, found.st_ino),
        links: found.st_nlink as u64,
        size: found.st_size as u64,
        allocated: (found.st_blocks as u64).saturating_mul(512),
        modified: (found.st_mtime as i64, found.st_mtime_nsec as i64),
        changed: (found.st_ctime as i64, found.st_ctime_nsec as i64),
        mode: found.st_mode as u32,
        owner: found.st_uid,
        group: found.st_gid,
        read_only: found.st_mode & 0o222 == 0,
    }
}

pub fn rename(from: &File, name: &OsStr, to: &File, new: &OsStr) -> io::Result<()> {
    Ok(fs::renameat(from, name, to, new)?)
}

pub fn rename_new(from: &File, name: &OsStr, to: &File, new: &OsStr) -> io::Result<()> {
    renamed_in_one_step(from, name, to, new, false)
}

/// Swaps the two names, in one step.
pub fn swap(stage: &File, staged: &OsStr, parent: &File, name: &OsStr) -> Result<(), Fault> {
    if let Err(error) = renamed_in_one_step(stage, staged, parent, name, true) {
        let unsupported = error.raw_os_error() == Some(libc::ENOTSUP);
        #[cfg(target_os = "linux")]
        let unsupported =
            unsupported || matches!(error.raw_os_error(), Some(libc::ENOSYS | libc::EINVAL));
        if unsupported {
            return Err(Code::FileExchangeUnsupported.into());
        }
        return Err(error.into());
    }
    Ok(())
}

/// Exchanges the two names, or else moves only to a name that nothing has.
#[cfg(target_os = "macos")]
fn renamed_in_one_step(
    from: &File,
    name: &OsStr,
    to: &File,
    new: &OsStr,
    exchange: bool,
) -> io::Result<()> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
    let text = |name: &OsStr| {
        std::ffi::CString::new(name.as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
    };
    let (name, new) = (text(name)?, text(new)?);
    let flags = if exchange {
        libc::RENAME_SWAP
    } else {
        libc::RENAME_EXCL
    };
    // SAFETY: both folders are open and both names end in a zero.
    let done = unsafe {
        libc::renameatx_np(
            from.as_raw_fd(),
            name.as_ptr(),
            to.as_raw_fd(),
            new.as_ptr(),
            flags,
        )
    };
    if done == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
fn renamed_in_one_step(
    from: &File,
    name: &OsStr,
    to: &File,
    new: &OsStr,
    exchange: bool,
) -> io::Result<()> {
    let flags = if exchange {
        fs::RenameFlags::EXCHANGE
    } else {
        fs::RenameFlags::NOREPLACE
    };
    Ok(fs::renameat_with(from, name, to, new, flags)?)
}

pub fn remove_file(folder: &File, name: &OsStr) -> io::Result<()> {
    Ok(fs::unlinkat(folder, name, AtFlags::empty())?)
}

pub fn remove_folder(folder: &File, name: &OsStr) -> io::Result<()> {
    Ok(fs::unlinkat(folder, name, AtFlags::REMOVEDIR)?)
}

pub fn names(folder: &File) -> io::Result<impl Iterator<Item = io::Result<OsString>>> {
    Ok(Dir::read_from(folder)?
        .map(|entry| Ok(OsStr::from_bytes(entry?.file_name().to_bytes()).to_owned())))
}

pub fn sync(folder: &File) -> io::Result<()> {
    folder.sync_all()
}

pub fn identity(file: &File) -> io::Result<(u64, u64)> {
    let found = file.metadata()?;
    Ok((found.dev(), found.ino()))
}

pub fn links(file: &File) -> io::Result<u64> {
    Ok(file.metadata()?.nlink())
}

pub const LOCKS_A_FILE_INSIDE: bool = false;

/// The folder once more, which shares the lock with the one it was made from.
pub struct Lock(File);

pub fn lock(folder: &File, wait: bool) -> io::Result<Lock> {
    let folder = folder.try_clone()?;
    let how = if wait {
        FlockOperation::LockExclusive
    } else {
        FlockOperation::NonBlockingLockExclusive
    };
    fs::flock(&folder, how)?;
    Ok(Lock(folder))
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::flock(&self.0, FlockOperation::Unlock);
    }
}

pub fn remove_lock(_: &File) -> io::Result<()> {
    Ok(())
}

pub fn is_private(file: &File) -> io::Result<bool> {
    let found = file.metadata()?;
    // SAFETY: it takes nothing and cannot fail.
    let user = unsafe { libc::geteuid() };
    Ok(found.mode() & 0o077 == 0 && found.uid() == user && !has_acl(file)?)
}

#[cfg(target_os = "macos")]
pub fn path(folder: &File) -> Option<PathBuf> {
    let mut path = [0; libc::PATH_MAX as usize];
    (unsafe { libc::fcntl(folder.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) } == 0).then(
        || {
            let path = unsafe { CStr::from_ptr(path.as_ptr()) }.to_bytes();
            PathBuf::from(OsStr::from_bytes(path))
        },
    )
}

#[cfg(target_os = "linux")]
pub fn path(folder: &File) -> Option<PathBuf> {
    let path = std::fs::read_link(format!("/proc/self/fd/{}", folder.as_raw_fd())).ok()?;
    let named = std::fs::metadata(&path).ok()?;
    ((named.dev(), named.ino()) == identity(folder).ok()?).then_some(path)
}

pub fn attribute_names(file: &File) -> io::Result<Vec<u8>> {
    let mut names = vec![0; fs::flistxattr_query(file)?];
    let count = fs::flistxattr(file, &mut names[..])?;
    if names.is_empty() && count != 0 {
        return Err(io::Error::other("file attributes changed"));
    }
    names.truncate(count);
    Ok(names)
}

#[cfg(target_os = "linux")]
fn has_acl(file: &File) -> io::Result<bool> {
    Ok(attribute_names(file)?
        .split_inclusive(|byte| *byte == 0)
        .any(|name| name.starts_with(b"system.")))
}

#[cfg(target_os = "macos")]
fn has_acl(file: &File) -> io::Result<bool> {
    Ok(acl(file)?.is_some())
}

// Darwin's ACL is separate from the POSIX mode and from the listed xattrs.
#[cfg(target_os = "macos")]
extern "C" {
    fn acl_get_fd(fd: c_int) -> *mut c_void;
    fn acl_size(acl: *mut c_void) -> isize;
    fn acl_copy_ext(buffer: *mut c_void, acl: *mut c_void, size: isize) -> isize;
    fn acl_free(acl: *mut c_void) -> c_int;
}

#[cfg(target_os = "macos")]
pub fn acl(file: &File) -> io::Result<Option<Vec<u8>>> {
    let acl = unsafe { acl_get_fd(file.as_raw_fd()) };
    if acl.is_null() {
        let error = io::Error::last_os_error();
        return match error.raw_os_error() {
            Some(libc::ENOENT | libc::ENOTSUP) => Ok(None),
            _ => Err(error),
        };
    }
    let result = (|| {
        let size = checked(unsafe { acl_size(acl) })?;
        let mut bytes = vec![0; size];
        checked(unsafe { acl_copy_ext(bytes.as_mut_ptr().cast(), acl, size as isize) })?;
        Ok(Some(bytes))
    })();
    unsafe { acl_free(acl) };
    result
}

#[cfg(target_os = "macos")]
fn checked(size: isize) -> io::Result<usize> {
    usize::try_from(size).map_err(|_| io::Error::last_os_error())
}

/// Preserves mode, ownership, ACL and extended attributes, while the new file is private.
#[cfg(target_os = "macos")]
pub fn copy_file_metadata(original: &File, replacement: &File) -> Result<(), Fault> {
    use std::os::fd::AsRawFd;
    if unsafe {
        libc::fcopyfile(
            original.as_raw_fd(),
            replacement.as_raw_fd(),
            std::ptr::null_mut(),
            libc::COPYFILE_METADATA,
        )
    } != 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn copy_file_metadata(original: &File, replacement: &File) -> Result<(), Fault> {
    super::linux::copy_metadata(original, replacement)
}

#[cfg(target_os = "macos")]
pub fn flush_volume(file: &File) -> bool {
    use std::os::fd::AsRawFd;
    loop {
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC) } == 0 {
            return true;
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return false;
        }
    }
}

#[cfg(target_os = "linux")]
pub fn flush_volume(file: &File) -> bool {
    // Linux fsync flushes file data and metadata, including the device write cache.
    file.sync_all().is_ok()
}

/// A digest of the extended attributes, the access list and the flags.
pub fn attributes(file: &File) -> Result<Vec<u8>, Fault> {
    use std::ffi::CStr;
    fn attribute(file: &File, name: &CStr) -> Result<Vec<u8>, Fault> {
        let size = fs::fgetxattr_query(file, name)?;
        if size as u64 > BYTE_LIMIT {
            return Err(Code::RecoveryUnavailable.into());
        }
        let mut value = vec![0; size];
        if fs::fgetxattr(file, name, &mut value[..])? != size {
            return Err(Code::FileChanged.into());
        }
        Ok(value)
    }
    let names = attribute_names(file)?;
    let mut names: Vec<_> = names.split_inclusive(|byte| *byte == 0).collect();
    names.sort_unstable();
    let mut hash = Sha256::new();
    for name in names {
        let name = CStr::from_bytes_with_nul(name).map_err(|_| Code::FileChanged)?;
        let value = attribute(file, name)?;
        hash.update(name.to_bytes_with_nul());
        hash.update((value.len() as u64).to_le_bytes());
        hash.update(value);
    }
    #[cfg(target_os = "macos")]
    {
        hash.update(fs::fstat(file)?.st_flags.to_le_bytes());
        if let Some(bytes) = acl(file)? {
            hash.update(bytes);
        }
    }
    #[cfg(target_os = "linux")]
    for word in super::linux::metadata_policy(file)? {
        hash.update(word.to_le_bytes());
    }
    Ok(hash.finalize().to_vec())
}
