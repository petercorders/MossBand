use std::{
    ffi::OsString,
    io::{self, Read},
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
    Foundation::{ERROR_BROKEN_PIPE, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        },
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Pipes::PeekNamedPipe,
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

    pub fn is_empty(&self) -> io::Result<bool> {
        let mut counts = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the pointer and the size are those of counts, which is what this class takes.
        done(unsafe {
            QueryInformationJobObject(
                self.handle(),
                JobObjectBasicAccountingInformation,
                ptr::from_mut(&mut counts).cast(),
                size_of_val(&counts) as u32,
                ptr::null_mut(),
            )
        })?;
        Ok(counts.ActiveProcesses == 0)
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
pub fn resume(process: u32) -> io::Result<()> {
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

/// A read of a pipe waits for something to be there, so it is looked into first.
pub struct Unblocked<P>(P);

impl<P: Read + AsRawHandle> Unblocked<P> {
    pub fn new(pipe: P) -> io::Result<Self> {
        Ok(Self(pipe))
    }
}

impl<P: Read + AsRawHandle> Read for Unblocked<P> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        let mut there = 0;
        // SAFETY: the pipe is open, nothing is taken from it, and there is what the call fills.
        let looked = done(unsafe {
            PeekNamedPipe(
                self.0.as_raw_handle(),
                ptr::null_mut(),
                0,
                ptr::null_mut(),
                &mut there,
                ptr::null_mut(),
            )
        });
        match looked {
            // Nothing is left, and nobody can write more.
            Err(error) if error.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) => Ok(0),
            Err(error) => Err(error),
            Ok(()) if there == 0 => Err(io::ErrorKind::WouldBlock.into()),
            Ok(()) => {
                let size = bytes.len().min(there as usize);
                self.0.read(&mut bytes[..size])
            }
        }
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
