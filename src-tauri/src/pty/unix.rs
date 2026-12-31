use super::{Output, CHUNK};
use portable_pty::{native_pty_system, Child, CommandBuilder, ExitStatus, MasterPty, PtySize};
use std::{
    fs::File,
    io::{self, Read},
    os::{
        fd::{AsRawFd, FromRawFd, RawFd},
        unix::net::UnixStream,
    },
    sync::mpsc::{self, Receiver, Sender},
    thread,
};

type ChildHandle = Box<dyn Child + Send + Sync>;

pub(crate) struct Pty {
    master: Option<Box<dyn MasterPty + Send>>,
    child: Option<ChildHandle>,
    status: Option<ExitStatus>,
    wake: Option<UnixStream>,
    reap: Sender<ChildHandle>,
}

impl Pty {
    pub(crate) fn spawn(
        command: CommandBuilder,
        size: PtySize,
    ) -> io::Result<(Self, Receiver<Output>)> {
        let pair = native_pty_system()
            .openpty(size)
            .map_err(io::Error::other)?;
        let fd = pair.master.as_raw_fd().ok_or(io::ErrorKind::Unsupported)?;
        // SAFETY: master owns fd. Its duplicate shares the nonblocking I/O mode.
        let reader = unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
                return Err(io::Error::last_os_error());
            }
            let copy = libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0);
            if copy < 0 {
                return Err(io::Error::last_os_error());
            }
            File::from_raw_fd(copy)
        };
        let (wake, control) = UnixStream::pair()?;
        let (output, received) = mpsc::channel();
        let (reap, exited) = mpsc::channel::<ChildHandle>();
        // Keep the slave open until spawn completes so the reader can start before the child.
        thread::Builder::new()
            .name("pty reader".into())
            .spawn(move || {
                let end = match read_output(reader, control, &output) {
                    Ok(()) => Output::Closed,
                    Err(error) => Output::Failed(error),
                };
                let _ = output.send(end);
                drop(output);
                if let Ok(mut child) = exited.recv() {
                    let _ = child.wait();
                }
            })?;
        let child = pair
            .slave
            .spawn_command(command)
            .map_err(io::Error::other)?;
        Ok((
            Self {
                master: Some(pair.master),
                child: Some(child),
                status: None,
                wake: Some(wake),
                reap,
            },
            received,
        ))
    }

    /// Accepts at most the bytes that fit now. A return of zero means to retry later.
    pub(crate) fn try_write(&self, bytes: &[u8]) -> io::Result<usize> {
        let fd = self
            .master
            .as_ref()
            .and_then(|master| master.as_raw_fd())
            .ok_or(io::ErrorKind::BrokenPipe)?;
        // SAFETY: master owns fd and bytes is readable for its full length.
        let written = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if written >= 0 {
            return Ok(written as usize);
        }
        let error = io::Error::last_os_error();
        match error.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => Ok(0),
            _ => Err(error),
        }
    }

    pub(crate) fn resize(&self, size: PtySize) -> io::Result<()> {
        if let Some(master) = &self.master {
            master.resize(size).map_err(io::Error::other)?;
        }
        Ok(())
    }

    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        if let Some(child) = &mut self.child {
            if self.master.is_some() {
                let pid = child.process_id().ok_or(io::ErrorKind::NotFound)?;
                // Leave the PID reserved until stop has signaled its process group.
                if !exited(pid)? {
                    return Ok(None);
                }
                // Darwin can reject a group signal when its only members are zombies.
                // Keep the child's recorded exit status even if group cleanup reports an error.
                let _ = self.stop();
            }
            if let Some(status) = self.child.as_mut().unwrap().try_wait()? {
                self.status = Some(status);
                self.child.take();
            }
        }
        Ok(self.status.clone())
    }

    /// Signals the session's initial and foreground process groups and wakes the reader to drain.
    /// Unix job control allows descendants to move to other groups or create their own sessions.
    pub(crate) fn stop(&mut self) -> io::Result<()> {
        let Some(master) = self.master.take() else {
            return Ok(());
        };
        let leader = self.child.as_ref().and_then(|child| child.process_id());
        let foreground = master.process_group_leader().filter(|group| *group > 0);
        let mut result = Ok(());
        if let Some(group) = foreground.filter(|group| Some(*group as u32) != leader) {
            result = kill_group(group);
        }
        if let Some(leader) = leader {
            result = result.and(kill_group(leader as libc::pid_t));
        }
        self.wake.take();
        result
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        let _ = self.stop();
        if let Some(child) = self.child.take() {
            // Reap off the caller's thread even if the kill has yet to take effect.
            let _ = self.reap.send(child);
        }
    }
}

fn kill_group(group: libc::pid_t) -> io::Result<()> {
    // SAFETY: group is a positive process group ID.
    if unsafe { libc::kill(-group, libc::SIGKILL) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ESRCH) {
        return Ok(());
    }
    Err(error)
}

fn exited(pid: u32) -> io::Result<bool> {
    loop {
        // SAFETY: waitid writes a siginfo_t. Start cleared for a nonblocking wait without status.
        let mut status: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut status,
                libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
            )
        };
        if result == 0 {
            // SAFETY: status has the initialized result of waitid.
            return Ok(unsafe { status.si_pid() } != 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

fn read_output(mut reader: File, control: UnixStream, output: &Sender<Output>) -> io::Result<()> {
    let mut buffer = [0; CHUNK];
    let mut draining = false;
    loop {
        if !draining {
            draining = woken(reader.as_raw_fd(), control.as_raw_fd())?;
        }
        match reader.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(length) => {
                if output
                    .send(Output::Chunk(buffer[..length].to_vec()))
                    .is_err()
                {
                    return Ok(());
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if draining {
                    return Ok(());
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            // Linux reports EIO when the last slave descriptor closes.
            Err(error) if error.raw_os_error() == Some(libc::EIO) => return Ok(()),
            Err(error) => return Err(error),
        }
    }
}

fn woken(master: RawFd, control: RawFd) -> io::Result<bool> {
    let mut watched = [master, control].map(|fd| libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    });
    loop {
        // SAFETY: both descriptors are owned by the reader and the array has two entries.
        if unsafe { libc::poll(watched.as_mut_ptr(), 2, -1) } >= 0 {
            return Ok(watched[1].revents != 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}
