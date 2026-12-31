//! The Unix side.

use std::{
    fs::{self, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::{
            fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
            net::UnixDatagram,
        },
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub(super) struct Receiver {
    socket: UnixDatagram,
    _folder: tempfile::TempDir,
}

pub(super) fn listen() -> io::Result<(PathBuf, Receiver)> {
    listen_with_prefix("mossband-")
}

pub(super) fn listen_with_prefix(prefix: &str) -> io::Result<(PathBuf, Receiver)> {
    let folder = tempfile::Builder::new()
        .prefix(prefix)
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?;
    let address = folder.path().join("s");
    let socket = UnixDatagram::bind(&address)?;
    Ok((
        address,
        Receiver {
            socket,
            _folder: folder,
        },
    ))
}

pub(super) fn send(address: &Path, bytes: &[u8]) -> bool {
    let try_send = || -> io::Result<bool> {
        let parent = address.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let folder = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(parent)?;
        let before = folder.metadata()?;
        // SAFETY: geteuid takes no arguments and has no memory preconditions.
        if before.uid() != unsafe { libc::geteuid() } || before.mode() & 0o077 != 0 {
            return Ok(false);
        }
        let socket = UnixDatagram::unbound()?;
        socket.set_nonblocking(true)?;
        socket.connect(address)?;
        // The connection pins the peer. Check that the private folder was still in place
        // when we connected, even if the app stopped and its socket path was reused.
        let after = fs::symlink_metadata(parent)?;
        if before.dev() != after.dev() || before.ino() != after.ino() {
            return Ok(false);
        }
        Ok(socket.send(bytes)? == bytes.len())
    };
    try_send().unwrap_or(false)
}

impl Receiver {
    pub(super) fn recv(&mut self, bytes: &mut [u8], timeout: Duration) -> io::Result<usize> {
        let start = Instant::now();
        loop {
            if !timeout.is_zero() {
                let remaining = timeout.saturating_sub(start.elapsed());
                if remaining.is_zero() {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                self.socket
                    .set_read_timeout(Some(remaining.max(Duration::from_micros(1))))?;
            }
            let mut data = libc::iovec {
                iov_base: bytes.as_mut_ptr().cast(),
                iov_len: bytes.len(),
            };
            // SAFETY: zeroed pointers make the optional address and control buffers absent.
            let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
            message.msg_iov = &mut data;
            message.msg_iovlen = 1;
            let flags = if timeout.is_zero() {
                libc::MSG_DONTWAIT
            } else {
                0
            };
            // SAFETY: the socket is open and the iovec lives as long as this call.
            let len = unsafe { libc::recvmsg(self.socket.as_raw_fd(), &mut message, flags) };
            if len < 0 {
                let error = io::Error::last_os_error();
                match error.kind() {
                    io::ErrorKind::Interrupted => continue,
                    io::ErrorKind::WouldBlock if !timeout.is_zero() => {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                    _ => return Err(error),
                }
            }
            if len > 0 && message.msg_flags & libc::MSG_TRUNC == 0 {
                return Ok(len as usize);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_listener_cannot_take_the_socket() {
        let (address, _receiver) = listen().unwrap();
        assert_eq!(
            UnixDatagram::bind(address).unwrap_err().kind(),
            io::ErrorKind::AddrInUse
        );
    }

    #[test]
    fn only_the_current_user_can_access_the_socket_folder() {
        let (address, _receiver) = listen().unwrap();
        let mode = fs::metadata(address.parent().unwrap()).unwrap().mode();
        assert_eq!(mode & 0o777, 0o700);
    }

    #[test]
    fn the_hook_refuses_to_write_to_a_public_folder() {
        let (address, _receiver) = listen().unwrap();
        fs::set_permissions(address.parent().unwrap(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!send(&address, b"private"));
    }
}
