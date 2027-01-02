use super::{queue, Drain, Output, OutputControl, OutputReceiver, CHUNK};
use portable_pty::{native_pty_system, Child, CommandBuilder, ExitStatus, MasterPty, PtySize};
use std::{
    fs::File,
    io::{self, Read},
    os::{
        fd::{AsRawFd, FromRawFd, RawFd},
        unix::net::UnixStream,
    },
    thread,
    time::Duration,
};

type ChildHandle = Box<dyn Child + Send + Sync>;

pub(crate) struct Pty {
    master: Option<Box<dyn MasterPty + Send>>,
    pub(crate) child: ChildHandle,
    wake: Option<UnixStream>,
    output: OutputControl,
}

impl Pty {
    pub(crate) fn spawn(
        command: CommandBuilder,
        size: PtySize,
    ) -> io::Result<(Self, OutputReceiver)> {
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
        let (output, received) = queue::channel();
        // Keep the slave open until spawn completes so the reader can start before the child.
        thread::Builder::new()
            .name("pty reader".into())
            .spawn(move || {
                let end = match read_output(reader, control, &output) {
                    Ok(()) => Output::Closed,
                    Err(error) => Output::Failed(error),
                };
                output.finish(end);
            })?;
        let child = pair
            .slave
            .spawn_command(command)
            .map_err(io::Error::other)?;
        Ok((
            Self {
                master: Some(pair.master),
                child,
                wake: Some(wake),
                output: received.control(),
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

    pub(crate) fn size(&self) -> Option<PtySize> {
        self.master
            .as_ref()
            .and_then(|master| master.get_size().ok())
    }

    /// Output in the terminal or on its way from it. Yes when that cannot be told.
    pub(crate) fn output_pending(&self) -> bool {
        let Some(fd) = self.master.as_ref().and_then(|master| master.as_raw_fd()) else {
            return true;
        };
        let mut ready = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // The terminal first: what leaves it meanwhile is already counted by the queue.
        // SAFETY: one initialized pollfd lives for this non-blocking poll.
        unsafe { libc::poll(&mut ready, 1, 0) != 0 || self.output.pending() }
    }

    /// Reaps the program only. What it left in the background goes on.
    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// The number of the program, until its end has been collected.
    pub(crate) fn id(&self) -> Option<u32> {
        self.child.process_id()
    }

    /// Only Windows counts the processor time of a whole terminal itself.
    pub(crate) fn processor_time(&self) -> Option<u64> {
        None
    }

    /// Hands the terminal to whoever reads the last output. Dropping it closes the terminal.
    pub(crate) fn release(&mut self) -> Option<Drain> {
        Some(Drain {
            _master: self.master.take()?,
            _wake: self.wake.take()?,
        })
    }

    /// Hangs up, closes the terminal and reaps the program before it returns.
    /// Unix job control allows descendants to move to other groups or create their own sessions.
    pub(crate) fn stop(&mut self) -> io::Result<()> {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            if let Some(group) = self
                .master
                .as_ref()
                .and_then(|master| master.process_group_leader())
            {
                // SAFETY: portable-pty reports the foreground group on this controlling tty.
                unsafe {
                    libc::kill(-group, libc::SIGHUP);
                    libc::kill(-group, libc::SIGCONT);
                }
            }
            let _ = self.child.kill();
        }
        self.output.discard();
        // Closing the master also hangs up the tty and releases pending I/O.
        self.wake.take();
        self.master.take();
        for _ in 0..10 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(15));
        }
        if let Some(pid) = self.child.process_id() {
            // SAFETY: the child has not been reaped and still owns this PID.
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        }
        self.child.wait().map(drop)
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

fn read_output(
    mut reader: File,
    control: UnixStream,
    output: &queue::OutputSender,
) -> io::Result<()> {
    let mut buffer = [0; CHUNK];
    let mut draining = false;
    loop {
        if !draining {
            draining = woken(reader.as_raw_fd(), control.as_raw_fd())?;
        }
        match take(&mut reader, &mut buffer, output) {
            Ok(0) => return Ok(()),
            Ok(length) => {
                if !output.chunk(&buffer[..length]) {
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

/// Reads with the queue counting the bytes as on their way. The chunk that follows ends that.
pub(super) fn take(
    reader: &mut impl Read,
    buffer: &mut [u8],
    output: &queue::OutputSender,
) -> io::Result<usize> {
    output.taking(true);
    let read = reader.read(buffer);
    if !matches!(read, Ok(length) if length > 0) {
        output.taking(false);
    }
    read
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
