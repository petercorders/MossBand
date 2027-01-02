use super::{queue, Drain, Output, OutputControl, OutputReceiver, CHUNK};
use portable_pty::{CommandBuilder, ExitStatus, PtySize};
use std::{
    ffi::{c_void, OsStr},
    fs::File,
    io::{self, Read, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr,
    sync::{
        mpsc::{self, SyncSender, TrySendError},
        Arc, Mutex, TryLockError,
    },
    thread,
};
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        Console::{ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON},
        JobObjects::{
            CreateJobObjectW, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Pipes::CreatePipe,
        Threading::{
            CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, GetProcessId,
            InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
            CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
            LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
        },
    },
};

const QUEUED_WRITES: usize = 4;

pub(crate) struct Pty {
    output: OutputControl,
    released: bool,
    session: Arc<Mutex<Option<Session>>>,
    process: Arc<OwnedHandle>,
}

struct Session {
    // On teardown, disconnect input and close the job before closing the console.
    input: Option<SyncSender<Vec<u8>>>,
    job: Option<OwnedHandle>,
    console: Console,
}

impl Pty {
    pub(crate) fn spawn(
        command: CommandBuilder,
        size: PtySize,
    ) -> io::Result<(Self, OutputReceiver)> {
        let mut launch = Launch::new(&command)?;
        let job = kill_on_close_job()?;
        let (console_input, mut write) = pipe()?;
        let (mut read, console_output) = pipe()?;
        let (output, received) = queue::channel();
        let (input, queued) = mpsc::sync_channel::<Vec<u8>>(QUEUED_WRITES);

        // Start both workers before attaching a process. If setup fails, the host pipe ends
        // close as the workers exit, or the reader drains any data during console shutdown.
        thread::Builder::new()
            .name("pty reader".into())
            .spawn(move || {
                let mut buffer = [0; CHUNK];
                let end = loop {
                    match read.read(&mut buffer) {
                        Ok(0) => break Output::Closed,
                        // Read on when nobody takes it: ClosePseudoConsole waits for this.
                        Ok(count) => {
                            output.chunk(&buffer[..count]);
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
                            break Output::Closed;
                        }
                        Err(error) => break Output::Failed(error),
                    }
                };
                output.finish(end);
            })?;
        thread::Builder::new()
            .name("pty writer".into())
            .spawn(move || {
                for bytes in queued {
                    if write.write_all(&bytes).is_err() {
                        break;
                    }
                }
            })?;
        let console = Console::new(size, &console_input, &console_output)?;
        drop((console_input, console_output));
        let process = Arc::new(launch.spawn(&console, &job)?);

        let session = Arc::new(Mutex::new(Some(Session {
            input: Some(input),
            job: Some(job),
            console,
        })));
        let resources = Arc::clone(&session);
        let child = Arc::clone(&process);
        thread::Builder::new()
            .name("pty close".into())
            .spawn(move || {
                // SAFETY: child keeps its process handle open.
                unsafe { WaitForSingleObject(child.as_raw_handle(), INFINITE) };
                let session = resources.lock().unwrap().take();
                // ClosePseudoConsole can wait while the reader drains the last output.
                drop(session);
            })?;
        Ok((
            Self {
                output: received.control(),
                released: false,
                session,
                process,
            },
            received,
        ))
    }

    /// Queues at most one chunk and returns immediately even if the input pipe is full.
    pub(crate) fn try_write(&self, bytes: &[u8]) -> io::Result<usize> {
        let session = match self.session.try_lock() {
            Ok(session) => session,
            Err(TryLockError::WouldBlock) => return Ok(0),
            Err(TryLockError::Poisoned(_)) => return Err(pty_state_error()),
        };
        let input = session
            .as_ref()
            .and_then(|session| session.input.as_ref())
            .ok_or(io::ErrorKind::BrokenPipe)?;
        let count = CHUNK.min(bytes.len());
        if count == 0 {
            return Ok(0);
        }
        match input.try_send(bytes[..count].to_vec()) {
            Ok(()) => Ok(count),
            Err(TrySendError::Full(_)) => Ok(0),
            Err(TrySendError::Disconnected(_)) => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }

    pub(crate) fn id(&self) -> Option<u32> {
        // SAFETY: process owns handle.
        let id = unsafe { GetProcessId(self.process.as_raw_handle()) };
        (id != 0).then_some(id)
    }

    /// Nanoseconds of processor time of everything that ran in the job, ended or not.
    pub(crate) fn processor_time(&self) -> Option<u64> {
        let session = self.session.lock().ok()?;
        let job = session.as_ref()?.job.as_ref()?;
        let mut counts = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the pointer and the size are those of counts, which is what this class takes.
        let read = unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                ptr::from_mut(&mut counts).cast(),
                size_of_val(&counts) as u32,
                ptr::null_mut(),
            )
        };
        (read != 0).then(|| (counts.TotalUserTime + counts.TotalKernelTime) as u64 * 100)
    }

    pub(crate) fn resize(&self, size: PtySize) -> io::Result<()> {
        let session = self.session.lock().map_err(|_| pty_state_error())?;
        if let Some(session) = session.as_ref() {
            // SAFETY: the console belongs to the session while the lock is held.
            succeeded(unsafe { ResizePseudoConsole(session.console.0, dimensions(size)?) })?;
        }
        Ok(())
    }

    /// Output on its way from the console. Yes once the session no longer takes input.
    pub(crate) fn output_pending(&self) -> bool {
        self.released || self.output.pending()
    }

    pub(crate) fn size(&self) -> Option<PtySize> {
        None
    }

    /// The close worker owns the console, so there is nothing to hold here.
    pub(crate) fn release(&mut self) -> Option<Drain> {
        (!std::mem::replace(&mut self.released, true)).then_some(Drain {})
    }

    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let handle = self.process.as_raw_handle();
        // SAFETY: process owns handle. A zero timeout only checks its state.
        match unsafe { WaitForSingleObject(handle, 0) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                checked(unsafe { GetExitCodeProcess(handle, &mut code) })?;
                Ok(Some(ExitStatus::with_exit_code(code)))
            }
            WAIT_FAILED => Err(io::Error::last_os_error()),
            other => Err(io::Error::other(format!(
                "Unexpected process wait result {other}"
            ))),
        }
    }

    /// Ends the job. The close worker will release ConPTY once the process has exited.
    pub(crate) fn stop(&mut self) -> io::Result<()> {
        self.output.discard();
        let job = {
            let mut session = self.session.lock().map_err(|_| pty_state_error())?;
            session.as_mut().and_then(|session| {
                session.input.take();
                session.job.take()
            })
        };
        drop(job);
        Ok(())
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

fn pty_state_error() -> io::Error {
    io::Error::other("PTY state lock was poisoned")
}

struct Console(HPCON);

impl Console {
    fn new(size: PtySize, input: &File, output: &File) -> io::Result<Self> {
        let mut console = 0;
        // Leave cursor inheritance off to avoid a cursor-position exchange at startup.
        // SAFETY: both synchronous pipe handles are open.
        succeeded(unsafe {
            CreatePseudoConsole(
                dimensions(size)?,
                input.as_raw_handle(),
                output.as_raw_handle(),
                0,
                &mut console,
            )
        })?;
        Ok(Self(console))
    }
}

impl Drop for Console {
    fn drop(&mut self) {
        // SAFETY: this is the unique owner of the pseudoconsole.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

fn dimensions(size: PtySize) -> io::Result<COORD> {
    let invalid = |_| io::Error::from(io::ErrorKind::InvalidInput);
    Ok(COORD {
        X: i16::try_from(size.cols).map_err(invalid)?,
        Y: i16::try_from(size.rows).map_err(invalid)?,
    })
}

fn pipe() -> io::Result<(File, File)> {
    let (mut read, mut write) = (ptr::null_mut(), ptr::null_mut());
    // SAFETY: both out-pointers are writable. A null security descriptor keeps handles private.
    unsafe {
        checked(CreatePipe(&mut read, &mut write, ptr::null(), 0))?;
        Ok((File::from_raw_handle(read), File::from_raw_handle(write)))
    }
}

fn kill_on_close_job() -> io::Result<OwnedHandle> {
    // SAFETY: a null descriptor makes an unnamed, non-inheritable job.
    let job = unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        OwnedHandle::from_raw_handle(job)
    };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the pointer and size describe the limits structure.
    checked(unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            ptr::from_ref(&limits).cast(),
            size_of_val(&limits) as u32,
        )
    })?;
    Ok(job)
}

struct Attributes(Vec<usize>);

impl Attributes {
    fn new() -> io::Result<Self> {
        let mut bytes = 0;
        // SAFETY: the first call with a null list reports the required buffer size.
        unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), 2, 0, &mut bytes) };
        let mut list = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        // SAFETY: list has room for bytes with pointer alignment.
        checked(unsafe {
            InitializeProcThreadAttributeList(list.as_mut_ptr().cast(), 2, 0, &mut bytes)
        })?;
        Ok(Self(list))
    }

    fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: the list was initialized and its buffer is still live.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

struct Launch {
    executable: Vec<u16>,
    arguments: Vec<u16>,
    environment: Vec<u16>,
    cwd: Option<Vec<u16>>,
}

impl Launch {
    fn new(command: &CommandBuilder) -> io::Result<Self> {
        let argv = command.get_argv();
        let path = argv
            .first()
            .map(Path::new)
            .ok_or(io::ErrorKind::InvalidInput)?;
        // A tools::Program already resolves a script shim to an absolute native executable.
        if !path.is_absolute()
            || !path
                .extension()
                .is_some_and(|kind| kind.eq_ignore_ascii_case("exe"))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "PTY requires an absolute .exe path",
            ));
        }
        let mut arguments = Vec::new();
        for arg in argv {
            if !arguments.is_empty() {
                arguments.push(u16::from(b' '));
            }
            quote(arg, &mut arguments)?;
        }
        arguments.push(0);
        let mut environment = Vec::new();
        // CommandBuilder exposes the full environment through its Unicode iterator.
        for (key, value) in command.iter_full_env_as_str() {
            environment.extend(wide(OsStr::new(&format!("{key}={value}")))?);
        }
        if environment.is_empty() {
            environment.push(0);
        }
        environment.push(0);
        Ok(Self {
            executable: wide(path.as_os_str())?,
            arguments,
            environment,
            cwd: command.get_cwd().map(|cwd| wide(cwd)).transpose()?,
        })
    }

    fn spawn(&mut self, console: &Console, job: &OwnedHandle) -> io::Result<OwnedHandle> {
        let jobs: [HANDLE; 1] = [job.as_raw_handle()];
        let mut attributes = Attributes::new()?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        // Let ConPTY install the child's console handles even when the parent has redirected I/O.
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
        startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
        startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
        startup.lpAttributeList = attributes.as_ptr();
        let mut process = PROCESS_INFORMATION::default();
        // SAFETY: the attribute list and job handle array remain live through CreateProcessW.
        // The pseudoconsole attribute takes the handle value itself. JOB_LIST assigns the job
        // before any child code runs. Failure to install either attribute fails the launch.
        unsafe {
            checked(UpdateProcThreadAttribute(
                attributes.as_ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                console.0 as *const c_void,
                size_of::<HPCON>(),
                ptr::null_mut(),
                ptr::null_mut(),
            ))?;
            checked(UpdateProcThreadAttribute(
                attributes.as_ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                jobs.as_ptr().cast(),
                size_of_val(&jobs),
                ptr::null_mut(),
                ptr::null_mut(),
            ))?;
            checked(CreateProcessW(
                self.executable.as_ptr(),
                self.arguments.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                self.environment.as_ptr().cast(),
                self.cwd.as_ref().map_or(ptr::null(), |cwd| cwd.as_ptr()),
                &startup.StartupInfo,
                &mut process,
            ))?;
            drop(OwnedHandle::from_raw_handle(process.hThread));
            Ok(OwnedHandle::from_raw_handle(process.hProcess))
        }
    }
}

fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
    let mut encoded: Vec<_> = value.encode_wide().collect();
    if encoded.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    encoded.push(0);
    Ok(encoded)
}

fn quote(arg: &OsStr, line: &mut Vec<u16>) -> io::Result<()> {
    const QUOTE: u16 = b'"' as u16;
    const SLASH: u16 = b'\\' as u16;
    line.push(QUOTE);
    let mut slashes = 0;
    // A backslash escapes a quote only immediately before it. Double trailing backslashes
    // so the closing quote remains a delimiter.
    for unit in arg.encode_wide() {
        match unit {
            0 => return Err(io::ErrorKind::InvalidInput.into()),
            SLASH => slashes += 1,
            _ => {
                let count = if unit == QUOTE {
                    2 * slashes + 1
                } else {
                    slashes
                };
                line.extend(std::iter::repeat_n(SLASH, count));
                line.push(unit);
                slashes = 0;
            }
        }
    }
    line.extend(std::iter::repeat_n(SLASH, 2 * slashes));
    line.push(QUOTE);
    Ok(())
}

fn checked(ok: i32) -> io::Result<()> {
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn succeeded(result: i32) -> io::Result<()> {
    if result >= 0 {
        return Ok(());
    }
    if result as u32 >> 16 == 0x8007 {
        return Err(io::Error::from_raw_os_error(result & 0xffff));
    }
    Err(io::Error::other(format!(
        "ConPTY returned HRESULT {result:#010x}"
    )))
}
