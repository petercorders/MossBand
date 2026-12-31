//! The Windows side.

use crate::single::{sid_text, user, Descriptor};
use std::{
    fs::OpenOptions,
    io::{self, Write},
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr, thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        ERROR_BROKEN_PIPE, ERROR_MORE_DATA, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED,
        ERROR_PIPE_LISTENING, ERROR_PIPE_NOT_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
    },
    Security::{
        Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
        ACL, OBJECT_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
        SECURITY_ATTRIBUTES,
    },
    Storage::FileSystem::{
        ReadFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND, SECURITY_IDENTIFICATION,
    },
    System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, SetNamedPipeHandleState,
        PIPE_NOWAIT, PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_MESSAGE,
    },
};

const PREFIX: &str = r"\\.\pipe\mossband-signal-";
const INSTANCES: u32 = 4;
// Actual hook packets are at most 1 KiB. Leave room for growth without reserving
// several MiB of nonpaged memory for each listener.
const INBOUND_BUFFER: u32 = 64 * 1024;

// BCryptGenRandom is in a windows-sys feature this crate does not otherwise need.
#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(algorithm: HANDLE, bytes: *mut u8, len: u32, flags: u32) -> i32;
}

pub(super) struct Receiver(Vec<OwnedHandle>);

pub(super) fn listen() -> io::Result<(PathBuf, Receiver)> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let mut random = [0; 16];
    // SAFETY: the system generator takes a null algorithm handle and fills the 16 writable bytes.
    let status = unsafe {
        BCryptGenRandom(
            ptr::null_mut(),
            random.as_mut_ptr(),
            random.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(io::Error::other(format!(
            "system random generator failed ({status:#x})"
        )));
    }
    let address = format!("{PREFIX}{:032x}", u128::from_ne_bytes(random));
    let name: Vec<_> = address.encode_utf16().chain([0]).collect();
    let sid = user()?;
    let descriptor = Descriptor::new(&format!("O:{sid}D:P(A;;GA;;;{sid})"))?;
    let mut pipes = Vec::new();
    for instance in 0..INSTANCES {
        pipes.push(new_instance(&name, &descriptor, instance == 0)?);
    }
    Ok((address.into(), Receiver(pipes)))
}

fn new_instance(name: &[u16], descriptor: &Descriptor, first: bool) -> io::Result<OwnedHandle> {
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    let mut access = PIPE_ACCESS_INBOUND;
    if first {
        access |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    // SAFETY: the name is NUL-terminated and the attributes and descriptor outlive this call.
    let pipe = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            access,
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            INSTANCES,
            0,
            INBOUND_BUFFER,
            0,
            &attributes,
        )
    };
    if pipe == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateNamedPipeW returned a new owned handle.
    let pipe = unsafe { OwnedHandle::from_raw_handle(pipe) };
    arm(&pipe)?;
    Ok(pipe)
}

fn arm(pipe: &OwnedHandle) -> io::Result<()> {
    // SAFETY: the handle is synchronous and open, so no OVERLAPPED is needed.
    if unsafe { ConnectNamedPipe(pipe.as_raw_handle(), ptr::null_mut()) } == 0 {
        let error = io::Error::last_os_error();
        match error.raw_os_error().map(|code| code as u32) {
            Some(ERROR_PIPE_LISTENING | ERROR_PIPE_CONNECTED | ERROR_NO_DATA) => {}
            _ => return Err(error),
        }
    }
    Ok(())
}

pub(super) fn send(address: &Path, bytes: &[u8]) -> bool {
    send_with_busy(address, bytes, || {})
}

pub(super) fn send_with_busy(address: &Path, bytes: &[u8], mut busy: impl FnMut()) -> bool {
    let mut try_send = || -> io::Result<bool> {
        let name = address
            .to_str()
            .and_then(|address| address.strip_prefix(PREFIX))
            .filter(|name| name.len() == 32 && name.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or(io::ErrorKind::InvalidInput)?;
        let address = format!("{PREFIX}{name}");
        let mut pipe = super::open_when_available(|| {
            let opened = OpenOptions::new()
                .write(true)
                .security_qos_flags(SECURITY_IDENTIFICATION)
                .open(&address);
            if opened
                .as_ref()
                .is_err_and(|error| error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32))
            {
                busy();
            }
            opened
        })?;
        let mut owner = ptr::null_mut();
        // Verify ownership on the connected handle before sending, in case the original
        // listener has quit and another account has created a pipe with its former name.
        let _descriptor = security(
            pipe.as_raw_handle(),
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
        )?;
        if owner.is_null() || sid_text(owner)? != user()? {
            return Ok(false);
        }
        // SAFETY: the handle is open and the mode flags live for the duration of the call.
        if unsafe {
            SetNamedPipeHandleState(pipe.as_raw_handle(), &PIPE_NOWAIT, ptr::null(), ptr::null())
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // A single message-mode write either queues the whole message or queues nothing.
        Ok(pipe.write(bytes)? == bytes.len())
    };
    try_send().unwrap_or(false)
}

fn security(
    pipe: HANDLE,
    info: OBJECT_SECURITY_INFORMATION,
    owner: *mut PSID,
    dacl: *mut *mut ACL,
) -> io::Result<Descriptor> {
    let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
    // SAFETY: the callers pass an open pipe and writable output pointers or null.
    let status = unsafe {
        GetSecurityInfo(
            pipe,
            SE_FILE_OBJECT,
            info,
            owner,
            ptr::null_mut(),
            dacl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    Ok(Descriptor(descriptor))
}

impl Receiver {
    pub(super) fn recv(&mut self, bytes: &mut [u8], timeout: Duration) -> io::Result<usize> {
        let start = Instant::now();
        loop {
            for (index, pipe) in self.0.iter().enumerate() {
                if let Some(count) = read_one(pipe, bytes)? {
                    self.0.rotate_left(index + 1);
                    return Ok(count);
                }
            }
            if timeout.is_zero() {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            let remaining = timeout.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            // The server uses nonblocking instances so one slow client cannot hold up the rest.
            thread::sleep(remaining.min(Duration::from_millis(10)));
        }
    }
}

fn read_one(pipe: &OwnedHandle, bytes: &mut [u8]) -> io::Result<Option<usize>> {
    let handle = pipe.as_raw_handle();
    let mut count = 0;
    // SAFETY: the handle is synchronous, and count and bytes are writable for the call.
    let read = unsafe {
        ReadFile(
            handle,
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            &mut count,
            ptr::null_mut(),
        )
    };
    if read == 0 {
        let error = io::Error::last_os_error();
        match error.raw_os_error().map(|code| code as u32) {
            Some(ERROR_PIPE_LISTENING | ERROR_NO_DATA) => return Ok(None),
            // Discard a partial message along with the rest of its connection.
            Some(ERROR_MORE_DATA | ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED) => count = 0,
            _ => return Err(error),
        }
    }
    // SAFETY: the handle is open.
    if unsafe { DisconnectNamedPipe(handle) } == 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_PIPE_NOT_CONNECTED as i32) {
            return Err(error);
        }
    }
    arm(pipe)?;
    Ok((count != 0).then_some(count as usize))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::{
        Foundation::{ERROR_ACCESS_DENIED, GENERIC_ALL},
        Security::{
            GetAce, GetSecurityDescriptorControl, ACCESS_ALLOWED_ACE, ACE_HEADER,
            DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED,
        },
        Storage::FileSystem::FILE_ALL_ACCESS,
    };

    #[test]
    fn a_second_first_instance_is_denied_with_free_slots() {
        let (address, receiver) = listen().unwrap();
        let mut pipes = receiver.0;
        drop(pipes.split_off(1));
        let name: Vec<_> = address
            .to_str()
            .unwrap()
            .encode_utf16()
            .chain([0])
            .collect();
        let sid = user().unwrap();
        let descriptor = Descriptor::new(&format!("D:P(A;;GA;;;{sid})")).unwrap();
        let error = new_instance(&name, &descriptor, true).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(ERROR_ACCESS_DENIED as i32));
        new_instance(&name, &descriptor, false).unwrap();
    }

    #[test]
    fn a_client_cannot_open_the_inbound_pipe_for_reading() {
        let (address, _receiver) = listen().unwrap();
        let error = OpenOptions::new().read(true).open(address).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(ERROR_ACCESS_DENIED as i32));
    }

    #[test]
    fn every_instance_has_a_protected_dacl_for_only_the_current_user() {
        const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
        let (_, receiver) = listen().unwrap();
        let sid = user().unwrap();
        for pipe in &receiver.0 {
            let mut owner = ptr::null_mut();
            let mut dacl = ptr::null_mut();
            let descriptor = security(
                pipe.as_raw_handle(),
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                &mut dacl,
            )
            .unwrap();
            assert!(!owner.is_null());
            assert_eq!(sid_text(owner).unwrap(), sid);
            let (mut control, mut revision) = (0, 0);
            // SAFETY: the descriptor and its DACL are live, with writable outputs for each API.
            unsafe {
                assert_ne!(
                    GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision),
                    0
                );
                assert_ne!(control & SE_DACL_PROTECTED, 0);
                assert!(!dacl.is_null());
                assert_eq!((*dacl).AceCount, 1);
                let mut ace = ptr::null_mut();
                assert_ne!(GetAce(dacl, 0, &mut ace), 0);
                assert_eq!((*ace.cast::<ACE_HEADER>()).AceType, ACCESS_ALLOWED_ACE_TYPE);
                let ace = ace.cast::<ACCESS_ALLOWED_ACE>();
                assert!([GENERIC_ALL, FILE_ALL_ACCESS].contains(&(*ace).Mask));
                assert_eq!(
                    sid_text(ptr::addr_of_mut!((*ace).SidStart).cast()).unwrap(),
                    sid
                );
            }
        }
    }
}
