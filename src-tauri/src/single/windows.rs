use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{
        fs::{FileExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr, thread,
    time::{Duration, Instant},
};
use windows_sys::{
    core::PWSTR,
    Win32::{
        Foundation::{
            LocalFree, ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_NO_DATA, ERROR_PIPE_BUSY,
            ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
        },
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                SDDL_REVISION_1,
            },
            GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
            TOKEN_QUERY, TOKEN_USER,
        },
        Storage::FileSystem::{
            LockFileEx, FILE_FLAG_FIRST_PIPE_INSTANCE, LOCKFILE_EXCLUSIVE_LOCK,
            LOCKFILE_FAIL_IMMEDIATELY, PIPE_ACCESS_INBOUND, SECURITY_IDENTIFICATION,
        },
        System::{
            Pipes::{
                ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe,
                GetNamedPipeServerProcessId, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_TYPE_BYTE, PIPE_WAIT,
            },
            Threading::{GetCurrentProcess, OpenProcessToken},
            IO::OVERLAPPED,
        },
        UI::WindowsAndMessaging::AllowSetForegroundWindow,
    },
};

/// Windows keeps others from reading and writing what is locked. So the locked byte is far behind
/// the numbers, which every later start reads and writes.
const LOCKED_HIGH: u32 = 1;
/// The pipe of an app that was just killed may outlast its lock for a moment.
const LEFT_OVER: Duration = Duration::from_secs(2);

/// Whether the lock is this one's now. It stays until the file is closed.
pub fn try_lock(lock: &File) -> io::Result<bool> {
    let mut place = OVERLAPPED::default();
    place.Anonymous.Anonymous.OffsetHigh = LOCKED_HIGH;
    // SAFETY: the handle is open, and the call ends before place does, as the file is synchronous.
    let locked = unsafe {
        LockFileEx(
            lock.as_raw_handle(),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut place,
        )
    };
    if locked != 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
        Ok(false)
    } else {
        Err(error)
    }
}

pub fn read_at(lock: &File, mut bytes: &mut [u8], mut offset: u64) -> io::Result<()> {
    while !bytes.is_empty() {
        let count = lock.seek_read(bytes, offset)?;
        if count == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        bytes = &mut bytes[count..];
        offset += count as u64;
    }
    Ok(())
}

pub fn write_at(lock: &File, mut bytes: &[u8], mut offset: u64) -> io::Result<()> {
    while !bytes.is_empty() {
        let count = lock.seek_write(bytes, offset)?;
        if count == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[count..];
        offset += count as u64;
    }
    Ok(())
}

/// One name for each data folder, however its path is written.
pub(super) fn name(data: &Path) -> io::Result<String> {
    let folder = fs::canonicalize(data)?;
    let hash: String = Sha256::digest(folder.as_os_str().as_encoded_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(format!(r"\\.\pipe\mossband-{hash}"))
}

/// Nobody reads while the first app ends, and then this does nothing.
pub fn ask(data: &Path, what: u8) -> bool {
    let Ok(name) = name(data) else {
        return false;
    };
    // Whoever made the pipe may learn who asks and no more.
    let opened = OpenOptions::new()
        .write(true)
        .security_qos_flags(SECURITY_IDENTIFICATION)
        .open(name);
    let Ok(mut pipe) = opened else {
        return false;
    };
    let mut first = 0;
    // Windows lets only the process the user just started, or one it names, take the foreground.
    // SAFETY: the handle is open and first is what the call fills.
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut first) } != 0 {
        // SAFETY: the call takes no pointers. It fails when this one has no right to pass on.
        unsafe { AllowSetForegroundWindow(first) };
    }
    pipe.write_all(&[what]).is_ok()
}

/// Where the first app reads what later starts ask: one of them at a time.
pub struct Pipe(File);

impl Read for Pipe {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        loop {
            // SAFETY: the handle is open and not overlapped.
            if unsafe { ConnectNamedPipe(self.0.as_raw_handle(), ptr::null_mut()) } == 0 {
                let error = io::Error::last_os_error();
                // One that asked before this call, and may be gone again already.
                let came = [ERROR_PIPE_CONNECTED, ERROR_NO_DATA]
                    .map(|code| Some(code as i32))
                    .contains(&error.raw_os_error());
                if !came {
                    return Err(error);
                }
            }
            let read = self.0.read(bytes);
            // SAFETY: the handle is open.
            unsafe { DisconnectNamedPipe(self.0.as_raw_handle()) };
            if let Ok(count @ 1..) = read {
                return Ok(count);
            }
        }
    }
}

/// Called with the lock held. The pipe is for this user alone, and for this computer alone.
pub fn pipe(data: &Path) -> io::Result<Pipe> {
    let name: Vec<u16> = self::name(data)?.encode_utf16().chain([0]).collect();
    let descriptor = Descriptor::new(&format!("D:P(A;;GA;;;{})", user()?))?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    let begun = Instant::now();
    loop {
        // SAFETY: the name ends in zero, and the attributes and their descriptor outlive the call.
        let pipe = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                0,
                512,
                0,
                &attributes,
            )
        };
        if pipe != INVALID_HANDLE_VALUE {
            // SAFETY: the handle is new and owned from here on.
            let pipe = unsafe { OwnedHandle::from_raw_handle(pipe) };
            return Ok(Pipe(pipe.into()));
        }
        let error = io::Error::last_os_error();
        let taken = [ERROR_ACCESS_DENIED, ERROR_PIPE_BUSY]
            .map(|code| Some(code as i32))
            .contains(&error.raw_os_error());
        if !taken || begun.elapsed() >= LEFT_OVER {
            return Err(error);
        }
        thread::sleep(super::PAUSE);
    }
}

/// Memory that Windows allocated and that is given back with `LocalFree`.
pub(crate) struct Descriptor(pub(crate) PSECURITY_DESCRIPTOR);

impl Descriptor {
    pub(crate) fn new(text: &str) -> io::Result<Self> {
        let text: Vec<u16> = text.encode_utf16().chain([0]).collect();
        let mut descriptor = ptr::null_mut();
        // SAFETY: the text ends in zero, and descriptor is what the call fills.
        done(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                ptr::null_mut(),
            )
        })?;
        Ok(Self(descriptor))
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: Windows allocated it, and nothing uses it any more.
        unsafe { LocalFree(self.0) };
    }
}

/// The security identifier of the user this process runs as, as text.
pub(crate) fn user() -> io::Result<String> {
    // SAFETY: the handle of the own process is always valid.
    user_of(unsafe { GetCurrentProcess() })
}

/// That of the user a process runs as. `process` must be open for limited questions.
pub(crate) fn user_of(process: HANDLE) -> io::Result<String> {
    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: token is what the call fills, and it is owned from here on.
    let token = unsafe {
        done(OpenProcessToken(process, TOKEN_QUERY, &mut token))?;
        OwnedHandle::from_raw_handle(token)
    };
    // Room for the structure and the longest identifier, aligned for the pointer in it.
    let mut bytes = [0u64; 32];
    let mut length = 0;
    // SAFETY: the buffer is as long as it is said to be.
    done(unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            bytes.as_mut_ptr().cast(),
            size_of_val(&bytes) as u32,
            &mut length,
        )
    })?;
    // SAFETY: the call filled the buffer with this structure.
    let found = unsafe { &*bytes.as_ptr().cast::<TOKEN_USER>() };
    sid_text(found.User.Sid)
}

/// An identifier as text. `sid` must point to one.
pub(crate) fn sid_text(sid: PSID) -> io::Result<String> {
    let mut text: PWSTR = ptr::null_mut();
    // SAFETY: the identifier is valid, and text is what the call fills.
    done(unsafe { ConvertSidToStringSidW(sid, &mut text) })?;
    // SAFETY: the text ends in zero and is given back once it is copied.
    unsafe {
        let length = (0..).take_while(|&at| *text.add(at) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        Ok(sid)
    }
}

fn done(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Security::{
        Authorization::{
            ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo, SE_KERNEL_OBJECT,
        },
        DACL_SECURITY_INFORMATION,
    };

    /// Who may open it, in the words Windows has for that.
    fn rights(descriptor: PSECURITY_DESCRIPTOR) -> String {
        let mut text: PWSTR = ptr::null_mut();
        // SAFETY: the descriptor is valid, and text is what the call fills and is given back here.
        unsafe {
            done(ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                ptr::null_mut(),
            ))
            .unwrap();
            let length = (0..).take_while(|&at| *text.add(at) != 0).count();
            let rights = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
            LocalFree(text.cast());
            rights
        }
    }

    #[test]
    fn the_pipe_is_open_to_this_user_alone() {
        let data = tempfile::tempdir().unwrap();
        let server = pipe(data.path()).unwrap();
        let mut found = ptr::null_mut();
        // SAFETY: the handle is open, and found is what the call fills.
        let error = unsafe {
            GetSecurityInfo(
                server.0.as_raw_handle(),
                SE_KERNEL_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                &mut found,
            )
        };
        assert_eq!(error, 0);
        let found = Descriptor(found);
        // All rights on a pipe read back as those on a file.
        let expected = Descriptor::new(&format!("D:P(A;;FA;;;{})", user().unwrap())).unwrap();
        // Only the entries: how the list itself is marked is up to Windows.
        let entries = |rights: String| rights[rights.find('(').unwrap()..].to_owned();
        assert_eq!(entries(rights(found.0)), entries(rights(expected.0)));
    }
}
