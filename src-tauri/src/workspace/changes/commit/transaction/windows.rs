use super::{io, open_git_file, Child, Command, Fault, Identity, Lock, Path};
use crate::{git_binary, record_file::windows as files};
use std::{
    ffi::OsString,
    os::windows::{
        fs::MetadataExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    ptr,
};
use windows_sys::Win32::{
    Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
    System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject},
};

pub(in crate::workspace::changes::commit) fn same_file(
    path: &Path,
    identity: &Identity,
) -> Result<bool, Fault> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata)
            if !metadata.is_file()
                || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 =>
        {
            return Ok(false);
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
        Ok(_) => {}
    }
    match open_git_file(path) {
        Ok(file) => Ok(Identity::of_open(&file)? == *identity),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn git_command(lock_path: &Path) -> io::Result<(Command, OsString)> {
    // Git for Windows' cmd and top-level bin entries can be wrappers. A Windows lock is
    // duplicated into one process, so start the installed Git binary that owns the transaction.
    let git = git_binary::path().ok_or(io::ErrorKind::NotFound)?;
    let bin = git.parent().ok_or(io::ErrorKind::NotFound)?;
    let parent = bin.parent().ok_or(io::ErrorKind::NotFound)?;
    let named = |path: &Path, name: &str| {
        path.file_name()
            .and_then(|part| part.to_str())
            .is_some_and(|part| part.eq_ignore_ascii_case(name))
    };
    let layouts = ["mingw64", "clangarm64", "mingw32"];
    let executable = if named(bin, "bin") && layouts.iter().any(|name| named(parent, name)) {
        git
    } else if named(bin, "cmd") || named(bin, "bin") {
        layouts
            .iter()
            .map(|layout| parent.join(layout).join("bin").join("git.exe"))
            .find(|path| path.is_file())
            .ok_or(io::ErrorKind::NotFound)?
    } else {
        return Err(io::ErrorKind::NotFound.into());
    };

    // Git for Windows maps the exact name /dev/null, but hook lookup appends a name to
    // hooksPath. Point at the locked regular file so nothing can be found beneath it.
    let mut hooks = OsString::from("core.hooksPath=");
    hooks.push(std::path::absolute(lock_path)?);
    Ok((Command::new(executable), hooks))
}

pub(super) struct RefTree(OwnedHandle);

impl RefTree {
    pub(super) fn spawn(command: Command, lock: &Lock) -> io::Result<(Child, Self)> {
        // SAFETY: null arguments create a private job with default limits. Closing the last
        // handle leaves Git running so it can finish or abort after an app crash.
        let job = unsafe {
            let handle = CreateJobObjectW(ptr::null(), ptr::null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            Self(OwnedHandle::from_raw_handle(handle))
        };
        // Only the actual Git process gets the lock. No protocol input is sent until it is in
        // the job. update-ref has no subprocesses at startup with this command's configuration.
        let mut child = lock.spawn(command)?;
        // SAFETY: both owned handles remain live for the call.
        if let Err(error) = files::done(unsafe {
            AssignProcessToJobObject(job.0.as_raw_handle(), child.as_raw_handle())
        }) {
            child.stdin.take();
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok((child, job))
    }

    pub(super) fn stop(&self, child: &mut Child) {
        // SAFETY: the job is live and owns the ref writer and its process tree.
        if unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) } == 0 {
            let _ = child.kill();
        }
    }
}
