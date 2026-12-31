use std::{
    io::{self, Read},
    os::{
        fd::{AsFd, AsRawFd},
        unix::process::CommandExt,
    },
    path::PathBuf,
    process::{Child, Command},
};

/// The child leads a process group of its own.
pub struct Tree;

pub fn spawn(command: &mut Command) -> io::Result<(Child, Tree)> {
    Ok((command.process_group(0).spawn()?, Tree))
}

impl Tree {
    pub fn stop(&self, child: &Child) {
        // SAFETY: this child is leader of a new process group and hasn't been reaped.
        unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
    }
}

pub struct Unblocked<P>(P);

impl<P: Read + AsFd> Unblocked<P> {
    pub fn new(pipe: P) -> io::Result<Self> {
        let fd = pipe.as_fd().as_raw_fd();
        // SAFETY: the borrowed pipe is open. This changes only the status flags on its read end.
        if unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(pipe))
    }
}

impl<P: Read> Read for Unblocked<P> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.0.read(bytes)
    }
}

pub fn folder() -> PathBuf {
    PathBuf::from("/")
}
