use std::{
    io,
    os::unix::process::CommandExt,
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

pub fn folder() -> PathBuf {
    PathBuf::from("/")
}
