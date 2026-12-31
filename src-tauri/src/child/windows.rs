use std::{
    ffi::OsString,
    io,
    os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        },
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        SystemInformation::GetSystemDirectoryW,
        Threading::{
            OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME,
        },
    },
};

/// A job nothing can leave. No child inherits this handle, so closing it ends all in the job, even
/// when it is the app that ends.
pub struct Tree(OwnedHandle);

pub fn spawn(command: &mut Command) -> io::Result<(Child, Tree)> {
    let program = Path::new(command.get_program());
    let native = program
        .extension()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("exe"));
    // Anything else could be looked up in the current folder, or run by cmd.exe.
    if !native || !program.is_absolute() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let tree = Tree::new()?;
    let mut child = command
        // Keeps cmd.exe, which a tool may use itself, from looking in the current folder.
        .env("NoDefaultCurrentDirectoryInExePath", "1")
        // It must not start anything before it is in the job.
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .spawn()?;
    if let Err(error) = tree.add(&child).and_then(|()| resume(child.id())) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok((child, tree))
}

impl Tree {
    fn new() -> io::Result<Self> {
        // SAFETY: both arguments may be null, and the handle is owned from here on.
        let job = unsafe {
            let job = CreateJobObjectW(ptr::null(), ptr::null());
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            Self(OwnedHandle::from_raw_handle(job))
        };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the pointer and the size are those of limits, which is what this class takes.
        done(unsafe {
            SetInformationJobObject(
                job.handle(),
                JobObjectExtendedLimitInformation,
                ptr::from_ref(&limits).cast(),
                size_of_val(&limits) as u32,
            )
        })?;
        Ok(job)
    }

    fn handle(&self) -> HANDLE {
        self.0.as_raw_handle()
    }

    fn add(&self, child: &Child) -> io::Result<()> {
        // SAFETY: both handles are open.
        done(unsafe { AssignProcessToJobObject(self.handle(), child.as_raw_handle()) })
    }

    pub fn stop(&self, _child: &Child) {
        // SAFETY: the handle is open.
        unsafe { TerminateJobObject(self.handle(), 1) };
    }
}

fn done(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// The standard library closes the handle of the first thread, so it is looked up. The child is held
/// open meanwhile, so its number cannot belong to another process.
fn resume(process: u32) -> io::Result<()> {
    // SAFETY: a snapshot of threads takes no pointers, and the handle is owned from here on.
    let threads = unsafe {
        let threads = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if threads == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        OwnedHandle::from_raw_handle(threads)
    };
    let mut entry = THREADENTRY32 {
        dwSize: size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    let mut resumed = false;
    // SAFETY: entry has the size it says.
    let mut more = unsafe { Thread32First(threads.as_raw_handle(), &mut entry) };
    while more != 0 {
        if entry.th32OwnerProcessID == process {
            // SAFETY: the handle is checked before it is owned and used.
            unsafe {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if thread.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let thread = OwnedHandle::from_raw_handle(thread);
                if ResumeThread(thread.as_raw_handle()) == u32::MAX {
                    return Err(io::Error::last_os_error());
                }
            }
            resumed = true;
        }
        // SAFETY: as above.
        more = unsafe { Thread32Next(threads.as_raw_handle(), &mut entry) };
    }
    if resumed {
        Ok(())
    } else {
        Err(io::ErrorKind::NotFound.into())
    }
}

/// The system folder, which only an administrator can write to.
pub fn folder() -> PathBuf {
    let mut name = [0; 260];
    // SAFETY: the buffer is as long as it is said to be.
    let length = unsafe { GetSystemDirectoryW(name.as_mut_ptr(), name.len() as u32) } as usize;
    match name.get(..length) {
        Some(name) if length > 0 => OsString::from_wide(name).into(),
        _ => PathBuf::from(r"C:\Windows\System32"),
    }
}
