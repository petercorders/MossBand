use super::*;
use crate::held_folder;
use std::{
    fs::File,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
};

pub(super) struct Owner(Option<OwnedHandle>);

impl Owner {
    pub(super) fn open(pid: u32) -> io::Result<Self> {
        if pid == 0 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        // SAFETY: the handle is non-inheritable and, on success, owned by this helper.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        if !handle.is_null() {
            return Ok(Self(Some(unsafe { OwnedHandle::from_raw_handle(handle) })));
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
            Ok(Self(None))
        } else {
            Err(error)
        }
    }

    pub(super) fn exited(&self) -> io::Result<bool> {
        let Some(handle) = &self.0 else {
            return Ok(true);
        };
        // SAFETY: the handle remains open for this nonblocking check.
        match unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }
}

struct Trace {
    file: BufReader<File>,
    folder: tempfile::TempDir,
    lines: trace_file::Lines,
    events: TraceEvents,
}

impl Trace {
    fn open() -> io::Result<Self> {
        let denied = |what| io::Error::new(io::ErrorKind::PermissionDenied, what);
        let temp = std::env::temp_dir();
        if !temp.is_absolute() || !held_folder::is_private_parent(&held_folder::open(&temp)?)? {
            return Err(denied("the temporary folder is not private"));
        }
        let folder = tempfile::Builder::new().prefix("mg-").tempdir_in(temp)?;
        // Made as this user's own: run as administrator, Windows would give it to the
        // Administrators, and it would not count as private.
        let held = held_folder::open(folder.path())?;
        drop(held_folder::create_file(&held, "trace")?);
        let file = held_folder::open_file(&held, "trace")?;
        if !held_folder::is_private(&file)? {
            return Err(denied("the trace file is not private"));
        }
        Ok(Self {
            folder,
            file: BufReader::new(file),
            lines: trace_file::Lines::default(),
            events: TraceEvents::default(),
        })
    }

    fn receive(&mut self, limit: usize, progress: &impl Fn(Option<&str>)) {
        let _ = self.lines.receive(&mut self.file, limit, |line| {
            self.events.record(line, progress);
        });
    }
}

pub(super) fn run_git(
    mut command: Command,
    message: String,
    stop: &AtomicBool,
    timeout: Duration,
    progress: impl Fn(Option<&str>),
) -> Result<GitResult, Fault> {
    let mut trace = Trace::open()?;
    let (input, stdin) = io::pipe()?;
    let (stdout, output) = io::pipe()?;
    let (stderr, errors) = io::pipe()?;
    command
        .env("GIT_TRACE2_EVENT", trace.folder.path().join("trace"))
        .env("LC_ALL", "C")
        .stdin(input)
        .stdout(output)
        .stderr(errors);
    if stop.load(Ordering::Relaxed) {
        return Ok(GitResult {
            end: End::CanceledBeforeStart,
            hook: None,
            signing_failed: false,
            bytes: Vec::new(),
        });
    }
    // The helper owns the job and the checkout lock. The app exiting cannot close either.
    let mut child =
        crate::child::spawn(&mut command).map_err(|error| Fault::said(Code::GitNotRun, error))?;
    drop(command);
    feed(stdin, message);
    let out = capture(stdout);
    let err = capture(stderr);
    let deadline = Instant::now() + timeout;
    let end = loop {
        trace.receive(1024, &progress);
        match child.wait_timeout(Duration::from_millis(15)) {
            Ok(Some(status)) => {
                drop(child);
                break if status.success() {
                    End::Success
                } else {
                    End::Failure
                };
            }
            Ok(None) if stop.load(Ordering::Relaxed) => {
                // Job termination cannot run Git's signal handlers. A lock whose
                // ownership was never recorded must be left for the user to inspect.
                child.stop();
                break End::Canceled;
            }
            Ok(None) if Instant::now() >= deadline => {
                child.stop();
                break End::TimedOut;
            }
            Ok(None) => {}
            Err(_) => {
                child.stop();
                break End::Failure;
            }
        }
    };
    trace.receive(16_384, &progress);
    let (hook, signing_failed) = trace.events.finish();
    Ok(GitResult {
        end,
        hook,
        signing_failed,
        bytes: collect_output(out, err),
    })
}
