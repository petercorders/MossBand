//! Inspect and preserve Linux inode metadata before an atomic editor exchange.

use super::{attribute_names, identity};
use crate::fault::{Code, Fault};
use rustix::fs::{self, Mode};
use std::{
    fs::File,
    io,
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::PathBuf,
};

pub(super) fn directory_path(dir: &File) -> Option<PathBuf> {
    let path = std::fs::read_link(format!("/proc/self/fd/{}", dir.as_raw_fd())).ok()?;
    let named = std::fs::metadata(&path).ok()?;
    (identity(&named) == identity(&dir.metadata().ok()?)).then_some(path)
}

pub(super) fn has_acl(file: &File) -> io::Result<bool> {
    Ok(attribute_names(file)?
        .split_inclusive(|byte| *byte == 0)
        .any(|name| name.starts_with(b"system.")))
}

pub(super) fn metadata_policy(file: &File) -> Result<[u32; 6], Fault> {
    use rustix::ioctl::{ioctl, opcode, Getter, Opcode};

    #[repr(C)]
    struct FileAttributes {
        flags: u32,
        extent_size: u32,
        extent_count: u32,
        project_id: u32,
        cow_extent_size: u32,
        padding: [u8; 8],
    }
    // FS_IOC_FSGETXATTR reports filesystem policy that is absent from the xattr list.
    const GET_FILE_ATTRIBUTES: Opcode = opcode::read::<FileAttributes>(b'X', 31);
    // An extent tree describes the layout of the old data, rather than a file policy.
    const EXTENTS: u32 = 0x0008_0000;
    const EXT4: u64 = libc::EXT4_SUPER_MAGIC as u64;
    const XFS: u64 = libc::XFS_SUPER_MAGIC as u64;
    let failure = |error| Fault::said(Code::FileMetadataUnsupported, error);
    let flags = fs::ioctl_getflags(file).map_err(failure)?.bits() & !EXTENTS;
    // SAFETY: the kernel writes a fully initialized Linux UAPI struct for this request.
    let request = unsafe { Getter::<GET_FILE_ATTRIBUTES, FileAttributes>::new() };
    let attrs = unsafe { ioctl(file, request) }.map_err(failure)?;
    // Visible xattr names do not prove absence: Linux can hide trusted attributes.
    let attribute_extents = match fs::fstatfs(file)?.f_type as u64 {
        EXT4 => ext4_attribute_extents(file)?,
        XFS => 0, // FS_XFLAG_HASATTR in attrs.flags includes the inline attribute fork.
        _ => return Err(Code::FileMetadataUnsupported.into()),
    };
    Ok([
        flags,
        attrs.flags,
        attrs.extent_size,
        attrs.project_id,
        attrs.cow_extent_size,
        attribute_extents,
    ])
}

fn ext4_attribute_extents(file: &File) -> Result<u32, Fault> {
    use rustix::ioctl::{ioctl, opcode, Opcode, Updater};

    #[repr(C)]
    struct Fiemap {
        start: u64,
        length: u64,
        flags: u32,
        mapped_extents: u32,
        extent_count: u32,
        reserved: u32,
    }
    const FIEMAP: Opcode = opcode::read_write::<Fiemap>(b'f', 11);
    const XATTR: u32 = 2;
    let mut map = Fiemap {
        start: 0,
        length: u64::MAX,
        flags: XATTR,
        mapped_extents: 0,
        extent_count: 0,
        reserved: 0,
    };
    // SAFETY: a zero extent_count requests only the count, so no trailing array is needed.
    unsafe { ioctl(file, Updater::<FIEMAP, _>::new(&mut map)) }
        .map_err(|error| Fault::said(Code::FileMetadataUnsupported, error))?;
    Ok(map.mapped_extents)
}

pub(in crate::editor) fn copy_metadata(from: &File, to: &File) -> Result<(), Fault> {
    fn copy(from: &File, to: &File) -> Result<(), Fault> {
        if !plain_metadata(from)? || !plain_metadata(to)? {
            return Err(Code::FileMetadataUnsupported.into());
        }
        let source = from.metadata()?;
        let target = to.metadata()?;
        if (source.uid(), source.gid()) != (target.uid(), target.gid()) {
            fs::fchown(
                to,
                Some(fs::Uid::from_raw(source.uid())),
                Some(fs::Gid::from_raw(source.gid())),
            )?;
        }
        fs::fchmod(to, Mode::from_raw_mode(source.mode()))?;
        fs::futimens(
            to,
            &fs::Timestamps {
                last_access: fs::Timespec {
                    tv_sec: source.atime(),
                    tv_nsec: source.atime_nsec() as _,
                },
                last_modification: fs::Timespec {
                    tv_sec: source.mtime(),
                    tv_nsec: source.mtime_nsec() as _,
                },
            },
        )?;
        let target = to.metadata()?;
        if (source.mode(), source.uid(), source.gid())
            != (target.mode(), target.uid(), target.gid())
            || !plain_metadata(from)?
            || !plain_metadata(to)?
        {
            return Err(Code::FileMetadataUnsupported.into());
        }
        Ok(())
    }
    copy(from, to).map_err(|error| {
        error.detail().map_or_else(
            || Code::FileMetadataUnsupported.into(),
            |detail| Fault::said(Code::FileMetadataUnsupported, detail),
        )
    })
}

fn plain_metadata(file: &File) -> Result<bool, Fault> {
    Ok(metadata_policy(file)? == [0; 6] && attribute_names(file)?.is_empty())
}
