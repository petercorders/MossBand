//! What a Windows file has besides its text: its owner and access list, the attributes that can be
//! set, its creation time and its other streams. All of it goes through open handles.

use super::{at, query, SHARED};
use crate::{
    fault::{Code, Fault},
    held_folder::BYTE_LIMIT,
    record_file::windows::{done, retried},
    single::sid_text,
};
use sha2::{Digest, Sha256};
use std::{
    ffi::{c_void, OsString},
    fs::File,
    io::{self, Read, Write},
    mem,
    os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle},
    },
    ptr, slice,
};
use windows_sys::Wdk::Storage::FileSystem::{FILE_CREATE, FILE_OPEN};
use windows_sys::Win32::{
    Foundation::{
        ERROR_HANDLE_EOF, ERROR_INSUFFICIENT_BUFFER, ERROR_MORE_DATA, INVALID_HANDLE_VALUE,
    },
    Security::{
        GetAce, GetKernelObjectSecurity, GetSecurityDescriptorControl, GetSecurityDescriptorDacl,
        GetSecurityDescriptorOwner, SetKernelObjectSecurity, SetSecurityDescriptorControl,
        ACE_HEADER, ACL, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR, SE_DACL_AUTO_INHERITED, SE_DACL_AUTO_INHERIT_REQ, SE_DACL_PROTECTED,
    },
    Storage::FileSystem::{
        FileBasicInfo, FileStreamInfo, GetFileInformationByHandleEx, ReOpenFile,
        SetFileInformationByHandle, FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_ENCRYPTED,
        FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NOT_CONTENT_INDEXED, FILE_ATTRIBUTE_READONLY,
        FILE_ATTRIBUTE_SYSTEM, FILE_BASIC_INFO, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
        FILE_STREAM_INFO, WRITE_DAC,
    },
};

/// The attributes that are kept. The archive bit says that a file was changed, which it was.
const KEPT: u32 = FILE_ATTRIBUTE_READONLY
    | FILE_ATTRIBUTE_HIDDEN
    | FILE_ATTRIBUTE_SYSTEM
    | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;

/// Gives `to`, which is new, what `from` has besides its text. The owner cannot be given, and has
/// to be the same already.
pub fn copy_file_metadata(from: &File, to: &File) -> Result<(), Fault> {
    copy(from, to).map_err(|error| {
        error.detail().map_or_else(
            || Code::FileMetadataUnsupported.into(),
            |detail| Fault::said(Code::FileMetadataUnsupported, detail),
        )
    })
}

fn copy(from: &File, to: &File) -> Result<(), Fault> {
    let unsupported = || Fault::from(Code::FileMetadataUnsupported);
    let original = basic(from)?;
    if (original.FileAttributes | basic(to)?.FileAttributes) & FILE_ATTRIBUTE_ENCRYPTED != 0 {
        return Err(unsupported());
    }
    let mut security = Security::of(from)?;
    if security.owner()? != Security::of(to)?.owner()? {
        return Err(unsupported());
    }
    let streams = streams(from)?;
    if streams.iter().any(|(_, size)| *size > BYTE_LIMIT) {
        return Err(unsupported());
    }
    for (name, _) in &streams {
        let bytes = content(from, name)?.ok_or_else(unsupported)?;
        let mut stream = stream(to, name, FILE_GENERIC_WRITE, FILE_CREATE)?;
        stream.write_all(&bytes)?;
        stream.sync_all()?;
    }
    // After the streams, which the list may not let this user add.
    security.set_list(to)?;
    // Last: nothing can be added to a file that is read-only.
    let kept = FILE_BASIC_INFO {
        CreationTime: original.CreationTime,
        // Zero leaves a time as it is.
        LastAccessTime: 0,
        LastWriteTime: 0,
        ChangeTime: 0,
        // Never zero, which would leave the attributes as they are.
        FileAttributes: original.FileAttributes & KEPT | FILE_ATTRIBUTE_ARCHIVE,
    };
    // SAFETY: the file is open, and the size is that of what is passed.
    done(unsafe {
        SetFileInformationByHandle(
            to.as_raw_handle(),
            FileBasicInfo,
            ptr::from_ref(&kept).cast(),
            mem::size_of_val(&kept) as u32,
        )
    })?;
    // A file system may leave out what it was given.
    if attributes(from)? != attributes(to)? {
        return Err(unsupported());
    }
    Ok(())
}

/// A digest of what `copy_file_metadata` keeps.
pub fn attributes(file: &File) -> Result<Vec<u8>, Fault> {
    let mut hash = Sha256::new();
    let security = Security::of(file)?;
    let owner = security.owner()?;
    hash.update((owner.len() as u64).to_le_bytes());
    hash.update(owner);
    let inheritance = security.control()? & (SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED);
    hash.update(inheritance.to_le_bytes());
    security.hash_list(&mut hash)?;
    let basic = basic(file)?;
    hash.update((basic.FileAttributes & KEPT).to_le_bytes());
    hash.update(basic.CreationTime.to_le_bytes());
    let streams = streams(file)?;
    hash.update((streams.len() as u64).to_le_bytes());
    for (name, size) in streams {
        if size > BYTE_LIMIT {
            return Err(Code::RecoveryUnavailable.into());
        }
        let bytes = content(file, &name)?.ok_or(Code::FileChanged)?;
        if bytes.len() as u64 != size {
            return Err(Code::FileChanged.into());
        }
        hash.update((name.len() as u64).to_le_bytes());
        for unit in name {
            hash.update(unit.to_le_bytes());
        }
        hash.update(size.to_le_bytes());
        hash.update(bytes);
    }
    Ok(hash.finalize().to_vec())
}

/// Windows writes out only through a handle that may write, so one that may only read is opened
/// once more. A read-only file cannot be.
pub fn flush_volume(file: &File) -> bool {
    match file.sync_all() {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            reopen(file, FILE_GENERIC_WRITE)
                .and_then(|file| file.sync_all())
                .is_ok()
        }
        Err(_) => false,
    }
}

/// The same file, not looked up by a name, with other rights.
fn reopen(file: &File, access: u32) -> io::Result<File> {
    retried(|| {
        // SAFETY: the file is open.
        let handle = unsafe { ReOpenFile(file.as_raw_handle(), access, SHARED, 0) };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the handle was just opened and belongs to nobody else.
        Ok(unsafe { File::from_raw_handle(handle) })
    })
}

fn basic(file: &File) -> io::Result<FILE_BASIC_INFO> {
    let mut basic = FILE_BASIC_INFO::default();
    query(file, FileBasicInfo, &mut basic)?;
    Ok(basic)
}

/// The owner and the access list of a file, as it has them. The calls that take a path or an object
/// type would work out again what is inherited, from the folder the file is in now.
struct Security(Vec<u64>);

impl Security {
    fn of(file: &File) -> io::Result<Self> {
        let what = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        let mut length = 0;
        // SAFETY: with no room, the call only says how much is needed.
        unsafe {
            GetKernelObjectSecurity(file.as_raw_handle(), what, ptr::null_mut(), 0, &mut length)
        };
        let mut bytes = vec![0u64; (length as usize).div_ceil(8)];
        // SAFETY: the buffer is at least as long as it is said to be.
        done(unsafe {
            GetKernelObjectSecurity(
                file.as_raw_handle(),
                what,
                bytes.as_mut_ptr().cast(),
                length,
                &mut length,
            )
        })?;
        Ok(Self(bytes))
    }

    /// Valid as long as `self`, and only read through.
    fn descriptor(&self) -> PSECURITY_DESCRIPTOR {
        self.0.as_ptr().cast_mut().cast::<c_void>()
    }

    fn owner(&self) -> io::Result<String> {
        let (mut owner, mut defaulted) = (ptr::null_mut(), 0);
        // SAFETY: the descriptor was filled by the system.
        done(unsafe { GetSecurityDescriptorOwner(self.descriptor(), &mut owner, &mut defaulted) })?;
        if owner.is_null() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        sid_text(owner)
    }

    fn control(&self) -> io::Result<u16> {
        let (mut control, mut revision) = (0, 0);
        // SAFETY: as above.
        done(unsafe {
            GetSecurityDescriptorControl(self.descriptor(), &mut control, &mut revision)
        })?;
        Ok(control)
    }

    /// Null when there is none, which lets everybody do everything.
    fn list(&self) -> io::Result<*mut ACL> {
        let (mut present, mut defaulted) = (0, 0);
        let mut list = ptr::null_mut();
        // SAFETY: as above.
        done(unsafe {
            GetSecurityDescriptorDacl(self.descriptor(), &mut present, &mut list, &mut defaulted)
        })?;
        Ok(if present == 0 { ptr::null_mut() } else { list })
    }

    /// The entries, without the room the list may have left over.
    fn hash_list(&self, hash: &mut Sha256) -> io::Result<()> {
        let list = self.list()?;
        if list.is_null() {
            hash.update([0]);
            return Ok(());
        }
        // SAFETY: the list is valid as long as the descriptor.
        let count = unsafe { (*list).AceCount };
        hash.update([1]);
        hash.update(count.to_le_bytes());
        for index in 0..u32::from(count) {
            let mut entry = ptr::null_mut();
            // SAFETY: the index is in the list, and entry is what the call fills.
            done(unsafe { GetAce(list, index, &mut entry) })?;
            // SAFETY: every entry begins with this, which says how long all of it is.
            let entry = unsafe {
                let size = (*entry.cast::<ACE_HEADER>()).AceSize;
                slice::from_raw_parts(entry.cast::<u8>(), size.into())
            };
            hash.update(entry);
        }
        Ok(())
    }

    /// Gives `to` this list, with the inherited entries as they are and protected or not.
    fn set_list(&mut self, to: &File) -> io::Result<()> {
        if self.control()? & SE_DACL_AUTO_INHERITED != 0 {
            // Without the request, the mark is dropped.
            // SAFETY: the descriptor is our own copy, and this bit may be set in it.
            done(unsafe {
                SetSecurityDescriptorControl(
                    self.descriptor(),
                    SE_DACL_AUTO_INHERIT_REQ,
                    SE_DACL_AUTO_INHERIT_REQ,
                )
            })?;
        }
        let to = reopen(to, WRITE_DAC)?;
        // SAFETY: the file is open and the descriptor was filled by the system.
        done(unsafe {
            SetKernelObjectSecurity(
                to.as_raw_handle(),
                DACL_SECURITY_INFORMATION,
                self.descriptor(),
            )
        })
    }
}

/// The names and sizes of the streams other than the text, in a fixed order. A name is like
/// `:name:$DATA`.
fn streams(file: &File) -> io::Result<Vec<(Vec<u16>, u64)>> {
    let mut buffer = vec![0u64; 512];
    loop {
        // SAFETY: the file is open and the size is that of the buffer.
        let listed = done(unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileStreamInfo,
                buffer.as_mut_ptr().cast(),
                mem::size_of_val(buffer.as_slice()) as u32,
            )
        });
        let Err(error) = listed else { break };
        match error.raw_os_error().map(|code| code as u32) {
            // A file without even a text stream.
            Some(ERROR_HANDLE_EOF) => return Ok(Vec::new()),
            Some(ERROR_MORE_DATA | ERROR_INSUFFICIENT_BUFFER) if buffer.len() < 1 << 17 => {
                buffer = vec![0; buffer.len() * 2];
            }
            _ => return Err(error),
        }
    }
    let main: Vec<u16> = "::$DATA".encode_utf16().collect();
    let mut found = Vec::new();
    let mut offset = 0;
    loop {
        // SAFETY: the system filled the buffer with entries that each say where the next one is,
        // aligned for this structure, with the name right in it.
        let (name, size, next) = unsafe {
            let entry = buffer
                .as_ptr()
                .cast::<u8>()
                .add(offset)
                .cast::<FILE_STREAM_INFO>();
            let name = slice::from_raw_parts(
                (&raw const (*entry).StreamName).cast::<u16>(),
                (*entry).StreamNameLength as usize / 2,
            );
            (
                name.to_vec(),
                (*entry).StreamSize as u64,
                (*entry).NextEntryOffset as usize,
            )
        };
        if name != main {
            found.push((name, size));
        }
        if next == 0 {
            break;
        }
        offset += next;
    }
    found.sort_unstable();
    Ok(found)
}

/// Opens a stream from the open file, as a name is opened from an open folder.
fn stream(file: &File, name: &[u16], access: u32, how: u32) -> io::Result<File> {
    at(file, &OsString::from_wide(name), access, how, 0)
}

/// `None` when it is longer than is kept.
fn content(file: &File, name: &[u16]) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    stream(file, name, FILE_GENERIC_READ, FILE_OPEN)?
        .take(BYTE_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= BYTE_LIMIT).then_some(bytes))
}

#[cfg(test)]
mod tests;
