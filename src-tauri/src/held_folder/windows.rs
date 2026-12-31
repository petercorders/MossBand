//! Windows opens a name from an open folder only through the native calls. The calls with a path
//! would look the folder up again.

use super::Kind;
use crate::record_file::windows::{done, information, no_link, retried};
use std::{
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io, mem,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr,
};
use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            FileDispositionInformation, FileDispositionInformationEx, FileRenameInformation,
            FileRenameInformationEx, NtCreateFile, NtSetInformationFile, FILE_CREATE,
            FILE_DIRECTORY_FILE, FILE_DISPOSITION_DELETE, FILE_DISPOSITION_INFORMATION,
            FILE_DISPOSITION_INFORMATION_EX, FILE_DISPOSITION_POSIX_SEMANTICS,
            FILE_INFORMATION_CLASS, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_REPARSE_POINT,
            FILE_RENAME_INFORMATION, FILE_RENAME_POSIX_SEMANTICS, FILE_RENAME_REPLACE_IF_EXISTS,
            FILE_SYNCHRONOUS_IO_NONALERT, FILE_WRITE_THROUGH,
        },
    },
    Win32::{
        Foundation::{
            RtlNtStatusToDosError, ERROR_NO_MORE_FILES, HANDLE, INVALID_HANDLE_VALUE, NTSTATUS,
            OBJ_CASE_INSENSITIVE, STATUS_FILE_IS_A_DIRECTORY, STATUS_INVALID_DEVICE_REQUEST,
            STATUS_INVALID_INFO_CLASS, STATUS_INVALID_PARAMETER, STATUS_NOT_SUPPORTED,
            UNICODE_STRING,
        },
        Storage::FileSystem::{
            ExtendedFileIdType, FileFullDirectoryInfo, FileIdType, GetFileInformationByHandleEx,
            OpenFileById, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_FULL_DIR_INFO, FILE_GENERIC_READ,
            FILE_GENERIC_WRITE, FILE_ID_DESCRIPTOR, FILE_ID_DESCRIPTOR_0, FILE_READ_ATTRIBUTES,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, SYNCHRONIZE,
        },
        System::{
            Ioctl::{FSCTL_READ_FILE_USN_DATA, READ_FILE_USN_DATA, USN_RECORD_V2, USN_RECORD_V3},
            IO::{DeviceIoControl, IO_STATUS_BLOCK},
        },
    },
};

/// Listing, looking around and going into it.
const FOLDER: u32 = FILE_GENERIC_READ | FILE_TRAVERSE;
/// Others may go on using what is open here, and may rename or remove it.
const SHARED: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

pub fn open(path: &Path) -> io::Result<File> {
    let folder = retried(|| {
        OpenOptions::new()
            .access_mode(FOLDER)
            .share_mode(SHARED)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
    })?;
    a_folder(no_link(folder)?)
}

fn a_folder(file: File) -> io::Result<File> {
    if !file.metadata()?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    Ok(file)
}

pub fn open_folder(folder: &File, name: &OsStr) -> io::Result<File> {
    no_link(at(folder, name, FOLDER, FILE_OPEN, FILE_DIRECTORY_FILE)?)
}

/// There is no name for the folder above. The file system tells its number, which is opened.
///
/// A volume that is mounted in a folder ends at its own top.
pub fn parent(folder: &File) -> io::Result<File> {
    let versions = READ_FILE_USN_DATA {
        MinMajorVersion: 2,
        MaxMajorVersion: 3,
    };
    // Room for the record with the longest name.
    let mut record = [0u64; 128];
    let mut length = 0;
    // SAFETY: the folder is open, and the sizes are those of what is passed.
    done(unsafe {
        DeviceIoControl(
            folder.as_raw_handle(),
            FSCTL_READ_FILE_USN_DATA,
            ptr::from_ref(&versions).cast(),
            mem::size_of_val(&versions) as u32,
            record.as_mut_ptr().cast(),
            mem::size_of_val(&record) as u32,
            &mut length,
            ptr::null_mut(),
        )
    })?;
    let start = record.as_ptr();
    // SAFETY: record is aligned for both and longer than either, and any bytes are valid in them.
    let version = unsafe { (*start.cast::<USN_RECORD_V2>()).MajorVersion };
    let (kind, number) = match version {
        2 => (
            FileIdType,
            FILE_ID_DESCRIPTOR_0 {
                // SAFETY: as above.
                FileId: unsafe { (*start.cast::<USN_RECORD_V2>()).ParentFileReferenceNumber }
                    as i64,
            },
        ),
        3 => (
            ExtendedFileIdType,
            FILE_ID_DESCRIPTOR_0 {
                // SAFETY: as above.
                ExtendedFileId: unsafe {
                    (*start.cast::<USN_RECORD_V3>()).ParentFileReferenceNumber
                },
            },
        ),
        _ => return Err(io::ErrorKind::Unsupported.into()),
    };
    let above = FILE_ID_DESCRIPTOR {
        dwSize: mem::size_of::<FILE_ID_DESCRIPTOR>() as u32,
        Type: kind,
        Anonymous: number,
    };
    let above = retried(|| {
        // SAFETY: the folder is open and says on which volume to look.
        let handle = unsafe {
            OpenFileById(
                folder.as_raw_handle(),
                &above,
                FOLDER,
                SHARED,
                ptr::null(),
                FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the handle was just opened and belongs to nobody else.
        Ok(unsafe { File::from_raw_handle(handle) })
    })?;
    a_folder(no_link(above)?)
}

pub fn open_file(folder: &File, name: &OsStr) -> io::Result<File> {
    no_link(at(
        folder,
        name,
        FILE_GENERIC_READ,
        FILE_OPEN,
        FILE_NON_DIRECTORY_FILE,
    )?)
}

pub fn create_file(folder: &File, name: &OsStr) -> io::Result<File> {
    let access = FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES;
    let options = FILE_NON_DIRECTORY_FILE | FILE_WRITE_THROUGH;
    created(at(folder, name, access, FILE_CREATE, options))
}

pub fn create_folder(folder: &File, name: &OsStr) -> io::Result<()> {
    let options = FILE_DIRECTORY_FILE | FILE_WRITE_THROUGH;
    created(at(folder, name, FILE_READ_ATTRIBUTES, FILE_CREATE, options)).map(drop)
}

/// When what has the name is of the other kind, Windows may say only that. Something is there.
fn created(result: io::Result<File>) -> io::Result<File> {
    result.map_err(|error| match error.kind() {
        io::ErrorKind::IsADirectory | io::ErrorKind::NotADirectory => {
            io::ErrorKind::AlreadyExists.into()
        }
        _ => error,
    })
}

pub fn kind(folder: &File, name: &OsStr) -> io::Result<Kind> {
    let found = at(folder, name, FILE_READ_ATTRIBUTES, FILE_OPEN, 0)?;
    let Ok(found) = no_link(found) else {
        return Ok(Kind::Other);
    };
    Ok(if found.metadata()?.is_dir() {
        Kind::Folder
    } else {
        Kind::File
    })
}

pub fn rename(from: &File, name: &OsStr, to: &File, new: &OsStr) -> io::Result<()> {
    let file = at(from, name, DELETE, FILE_OPEN, FILE_WRITE_THROUGH)?;
    let new: Vec<u16> = new.encode_wide().collect();
    let length = mem::size_of_val(new.as_slice());
    let mut target = vec![0u64; (mem::size_of::<FILE_RENAME_INFORMATION>() + length).div_ceil(8)];
    let size = mem::size_of_val(target.as_slice()) as u32;
    let start = target.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
    // SAFETY: target is aligned for the structure and has room for the name behind it.
    unsafe {
        (*start).RootDirectory = to.as_raw_handle();
        (*start).FileNameLength = length as u32;
        ptr::copy_nonoverlapping(new.as_ptr(), (&raw mut (*start).FileName).cast(), new.len());
    }
    let replacing = |flags, class| {
        // SAFETY: as above. The first field is either these flags or whether to replace, as a byte.
        unsafe { (*start).Anonymous.Flags = flags };
        set(&file, start.cast(), size, class)
    };
    retried(|| {
        // Also replaces a file that another program has open, where the file system can do that.
        let flags = FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS;
        let mut status = replacing(flags, FileRenameInformationEx);
        if unknown(status) {
            status = replacing(1, FileRenameInformation);
        }
        checked(status)
    })
}

pub fn remove_file(folder: &File, name: &OsStr) -> io::Result<()> {
    let access = DELETE | FILE_READ_ATTRIBUTES;
    let file = at(folder, name, access, FILE_OPEN, FILE_WRITE_THROUGH)?;
    // A link to a folder is itself a kind of folder here, but not for `is_dir`.
    if file.metadata()?.is_dir() {
        return Err(io::ErrorKind::IsADirectory.into());
    }
    remove(file)
}

pub fn remove_folder(folder: &File, name: &OsStr) -> io::Result<()> {
    let options = FILE_DIRECTORY_FILE | FILE_WRITE_THROUGH;
    let access = DELETE | FILE_READ_ATTRIBUTES;
    remove(no_link(at(folder, name, access, FILE_OPEN, options)?)?)
}

fn remove(file: File) -> io::Result<()> {
    retried(|| {
        // The name is free at once, also while another program has the file open.
        let how = FILE_DISPOSITION_INFORMATION_EX {
            Flags: FILE_DISPOSITION_DELETE | FILE_DISPOSITION_POSIX_SEMANTICS,
        };
        let size = mem::size_of_val(&how) as u32;
        let mut status = set(
            &file,
            ptr::from_ref(&how).cast(),
            size,
            FileDispositionInformationEx,
        );
        if unknown(status) {
            let how = FILE_DISPOSITION_INFORMATION { DeleteFile: true };
            let size = mem::size_of_val(&how) as u32;
            status = set(
                &file,
                ptr::from_ref(&how).cast(),
                size,
                FileDispositionInformation,
            );
        }
        checked(status)
    })
}

pub fn names(folder: &File) -> io::Result<impl Iterator<Item = io::Result<OsString>>> {
    // An open folder remembers how far it was read, so each list opens it once more.
    let folder = at(
        folder,
        OsStr::new(""),
        FOLDER,
        FILE_OPEN,
        FILE_DIRECTORY_FILE,
    )?;
    let mut names = Vec::new();
    let mut entries = vec![0u64; 8 * 1024];
    loop {
        // SAFETY: the folder is open and the size is that of entries.
        let read = done(unsafe {
            GetFileInformationByHandleEx(
                folder.as_raw_handle(),
                FileFullDirectoryInfo,
                entries.as_mut_ptr().cast(),
                mem::size_of_val(entries.as_slice()) as u32,
            )
        });
        match read {
            Err(error) if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) => break,
            read => read?,
        }
        let mut offset = 0;
        loop {
            // SAFETY: the call filled entries with aligned records, each telling where the next is
            // and how long the name behind it is.
            unsafe {
                let entry = entries
                    .as_ptr()
                    .byte_add(offset)
                    .cast::<FILE_FULL_DIR_INFO>();
                let name = (&raw const (*entry).FileName).cast::<u16>();
                let length = (*entry).FileNameLength as usize / 2;
                names.push(Ok(OsString::from_wide(std::slice::from_raw_parts(
                    name, length,
                ))));
                match (*entry).NextEntryOffset {
                    0 => break,
                    next => offset += next as usize,
                }
            }
        }
    }
    Ok(names.into_iter())
}

/// A folder cannot be flushed as on Unix. Every change of a name here is written through instead.
pub fn sync(_: &File) -> io::Result<()> {
    Ok(())
}

pub fn identity(file: &File) -> io::Result<(u64, u64)> {
    crate::record_file::windows::identity_of(file)
}

pub fn links(file: &File) -> io::Result<u64> {
    Ok(information(file)?.nNumberOfLinks.into())
}

/// Opens or makes what is at the name in the open folder, and of a link the link itself. An empty
/// name is the folder.
fn at(folder: &File, name: &OsStr, access: u32, how: u32, options: u32) -> io::Result<File> {
    let mut name: Vec<u16> = name.encode_wide().collect();
    let length = u16::try_from(mem::size_of_val(name.as_slice()))
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let name = UNICODE_STRING {
        Length: length,
        MaximumLength: length,
        Buffer: name.as_mut_ptr(),
    };
    let target = OBJECT_ATTRIBUTES {
        Length: mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: folder.as_raw_handle(),
        ObjectName: &name,
        Attributes: OBJ_CASE_INSENSITIVE,
        SecurityDescriptor: ptr::null(),
        SecurityQualityOfService: ptr::null(),
    };
    retried(|| {
        let mut handle: HANDLE = ptr::null_mut();
        let mut outcome = IO_STATUS_BLOCK::default();
        // SAFETY: target and the name in it live as long as the call, and the rest is filled by it.
        checked(unsafe {
            NtCreateFile(
                &mut handle,
                access | SYNCHRONIZE,
                &target,
                &mut outcome,
                ptr::null(),
                FILE_ATTRIBUTE_NORMAL,
                SHARED,
                how,
                options | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
                ptr::null(),
                0,
            )
        })?;
        // SAFETY: the handle was just opened and belongs to nobody else.
        Ok(unsafe { File::from_raw_handle(handle) })
    })
}

/// `information` is what the class asks for and `size` long.
fn set(
    file: &File,
    information: *const std::ffi::c_void,
    size: u32,
    class: FILE_INFORMATION_CLASS,
) -> NTSTATUS {
    let mut outcome = IO_STATUS_BLOCK::default();
    // SAFETY: the file is open, and both callers pass a structure of this class and its size.
    unsafe { NtSetInformationFile(file.as_raw_handle(), &mut outcome, information, size, class) }
}

/// Whether the file system does not know this way to rename or remove.
fn unknown(status: NTSTATUS) -> bool {
    matches!(
        status,
        STATUS_INVALID_PARAMETER
            | STATUS_INVALID_INFO_CLASS
            | STATUS_INVALID_DEVICE_REQUEST
            | STATUS_NOT_SUPPORTED
    )
}

fn checked(status: NTSTATUS) -> io::Result<()> {
    match status {
        0.. => Ok(()),
        // As a Windows error this is a refused access, and would be waited for.
        STATUS_FILE_IS_A_DIRECTORY => Err(io::ErrorKind::IsADirectory.into()),
        // SAFETY: it only looks the number up.
        _ => Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        )),
    }
}
