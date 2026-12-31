use super::Kind;
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io,
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::Path,
};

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

pub fn create_file(folder: &File, name: &OsStr) -> io::Result<File> {
    let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC;
    Ok(fs::openat(folder, name, flags, Mode::RUSR | Mode::WUSR)?.into())
}

pub fn create_folder(folder: &File, name: &OsStr) -> io::Result<()> {
    Ok(fs::mkdirat(folder, name, Mode::RWXU)?)
}

pub fn kind(folder: &File, name: &OsStr) -> io::Result<Kind> {
    let found = fs::statat(folder, name, AtFlags::SYMLINK_NOFOLLOW)?;
    Ok(match FileType::from_raw_mode(found.st_mode) {
        FileType::RegularFile => Kind::File,
        FileType::Directory => Kind::Folder,
        _ => Kind::Other,
    })
}

pub fn rename(from: &File, name: &OsStr, to: &File, new: &OsStr) -> io::Result<()> {
    Ok(fs::renameat(from, name, to, new)?)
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
