use super::*;
use portable_pty::{CommandBuilder, ExitStatus, PtySize};
use std::{
    fs,
    io::{BufRead, Write},
    path::Path,
    process::{self, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const MODE: &str = "MOSSBAND_PTY_TEST_MODE";
const FOLDER: &str = "MOSSBAND_PTY_TEST_FOLDER";
const HELPER: [&str; 3] = ["--exact", "pty::tests::terminal_program", "--nocapture"];
const LIMIT: Duration = Duration::from_secs(20);
const LINES: usize = 2048;

fn size(rows: u16, cols: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn spawn(mode: &str, folder: &Path) -> (Pty, OutputReceiver) {
    let mut command = CommandBuilder::new(std::env::current_exe().unwrap());
    command.args(HELPER);
    command.cwd(folder);
    command.env(FOLDER, folder);
    command.env(MODE, mode);
    Pty::spawn(command, size(24, 80)).unwrap()
}

fn until<T>(limit: Duration, mut ready: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + limit;
    loop {
        if let Some(value) = ready() {
            return value;
        }
        assert!(Instant::now() < deadline, "state did not become ready");
        thread::park_timeout(Duration::from_millis(10));
    }
}

fn wait(pty: &mut Pty) -> ExitStatus {
    until(LIMIT, || pty.try_wait().unwrap())
}

fn send(pty: &Pty, mut bytes: &[u8]) {
    until(LIMIT, || {
        bytes = &bytes[pty.try_write(bytes).unwrap()..];
        bytes.is_empty().then_some(())
    });
}

fn read_until(output: &OutputReceiver, marker: Option<&str>) -> Vec<u8> {
    let mut bytes = Vec::new();
    let deadline = Instant::now() + LIMIT;
    loop {
        match output.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Some(Output::Chunk(chunk)) => {
                bytes.extend(chunk);
                if marker.is_some_and(|marker| {
                    bytes
                        .windows(marker.len())
                        .any(|part| part == marker.as_bytes())
                }) {
                    return bytes;
                }
            }
            Some(Output::Closed) if marker.is_none() => return bytes,
            end => panic!(
                "expected {:?}, received {end:?} after {:?}",
                marker,
                String::from_utf8_lossy(&bytes)
            ),
        }
    }
}

#[test]
fn echo_round_trip() {
    let folder = tempfile::tempdir().unwrap();
    let (mut pty, output) = spawn("echo", folder.path());
    read_until(&output, Some("input-ready"));
    send(&pty, b"plain input\r");
    let text = read_until(&output, None);
    assert!(String::from_utf8_lossy(&text).contains("reply: [plain input]"));
    assert!(wait(&mut pty).success());
}

#[test]
fn resize_reaches_the_program() {
    let folder = tempfile::tempdir().unwrap();
    let (mut pty, output) = spawn("resize", folder.path());
    read_until(&output, Some("initial: 24x80"));
    pty.resize(size(43, 101)).unwrap();
    send(&pty, b"\r");
    read_until(&output, Some("resized: 43x101"));
    assert!(wait(&mut pty).success());
}

#[test]
fn exit_code_is_available_after_output_closes() {
    let folder = tempfile::tempdir().unwrap();
    let (mut pty, output) = spawn("exit", folder.path());
    // 259 is also the Windows STILL_ACTIVE sentinel returned by GetExitCodeProcess.
    let expected = if cfg!(windows) { 259 } else { 37 };
    read_until(&output, None);
    assert_eq!(wait(&mut pty).exit_code(), expected);
    assert_eq!(pty.try_wait().unwrap().unwrap().exit_code(), expected);
}

fn line(index: usize) -> String {
    format!("DATA{index:04}: abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
}

#[test]
fn large_output_is_complete_after_exit() {
    let folder = tempfile::tempdir().unwrap();
    let (mut pty, output) = spawn("large", folder.path());
    // Read first: a program that nobody reads waits instead of exiting.
    let bytes = read_until(&output, None);
    assert!(wait(&mut pty).success());
    let text = String::from_utf8_lossy(&bytes);
    #[cfg(unix)]
    {
        let expected: String = (0..LINES).map(|index| line(index) + "\n").collect();
        assert!(text.replace("\r\n", "\n").contains(&expected));
    }
    #[cfg(windows)]
    {
        // ConPTY translates screen updates to VT, so compare the text of each line in order.
        let mut rest = text.as_ref();
        for index in 0..LINES {
            let expected = line(index);
            let position = rest.find(&expected).unwrap_or_else(|| {
                panic!("missing {expected:?}, next bytes: {:?}", rest.get(..240))
            });
            rest = &rest[position + expected.len()..];
        }
    }
}

/// An endless program in front of a queue nobody reads, once the reader has had to wait.
fn full_queue(folder: &Path) -> (Pty, OutputReceiver) {
    let (pty, output) = spawn("endless", folder);
    let queued = until(LIMIT, || {
        let (waited, queued, finished) = output.state();
        assert!(!finished, "the program ended by itself");
        (waited || queued > queue::CAPACITY).then_some(queued)
    });
    assert_eq!(queued, queue::CAPACITY);
    (pty, output)
}

#[test]
fn a_program_that_is_not_read_waits_and_stop_ends_it() {
    let folder = tempfile::tempdir().unwrap();
    let (mut pty, output) = full_queue(folder.path());
    assert!(pty.try_wait().unwrap().is_none());
    pty.stop().unwrap();
    until(LIMIT, || output.state().2.then_some(()));
    wait(&mut pty);
}

#[test]
fn dropping_a_pty_with_a_full_queue_ends_its_reader() {
    let folder = tempfile::tempdir().unwrap();
    let (pty, output) = full_queue(folder.path());
    drop(pty);
    until(LIMIT, || output.state().2.then_some(()));
}

#[test]
fn output_counts_as_pending_until_the_next_is_asked_for() {
    let (sender, output) = channel();
    let control = output.control();
    assert!(!control.pending());
    assert!(sender.chunk(b"one"));
    assert!(control.pending());
    // Taken off the queue, and still not dealt with.
    assert!(matches!(output.recv(None), Some(Output::Chunk(_))));
    assert!(control.pending());
    assert!(output.recv(Some(Duration::ZERO)).is_none());
    assert!(!control.pending());
}

#[cfg(unix)]
#[test]
fn output_is_pending_while_it_is_between_the_terminal_and_the_queue() {
    /// Looks from where the bytes have just left the terminal.
    struct Terminal(OutputControl, usize);
    impl io::Read for Terminal {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            assert!(self.0.pending(), "the bytes are nowhere");
            match self.1 {
                0 => Err(io::ErrorKind::WouldBlock.into()),
                length => Ok(length),
            }
        }
    }
    let (sender, output) = channel();
    let control = output.control();
    let mut buffer = [0; 4];
    let mut terminal = Terminal(control.clone(), 4);
    assert_eq!(unix::take(&mut terminal, &mut buffer, &sender).unwrap(), 4);
    assert!(control.pending());
    assert!(sender.chunk(&buffer));
    assert!(matches!(output.recv(None), Some(Output::Chunk(_))));
    assert!(output.recv(Some(Duration::ZERO)).is_none());
    assert!(!control.pending());
    terminal.1 = 0;
    assert!(unix::take(&mut terminal, &mut buffer, &sender).is_err());
    assert!(!control.pending());
}

#[cfg(unix)]
#[test]
fn an_exit_leaves_what_it_started_and_releasing_closes_the_terminal() {
    let folder = tempfile::tempdir().unwrap();
    let mut command = CommandBuilder::new("/bin/sh");
    // The background program ignores the hangup, from before it starts, and reports when it can
    // no longer write.
    command.args([
        "-c",
        "trap '' HUP; ( while [ ! -e go ]; do sleep 0.01; done; \
         if printf late >/dev/tty 2>/dev/null; then echo open >result; else echo closed >result; fi) &",
    ]);
    command.cwd(folder.path());
    let (mut pty, output) = Pty::spawn(command, size(24, 80)).unwrap();
    assert!(wait(&mut pty).success());
    drop(pty.release().expect("the terminal is still held"));
    assert!(pty.release().is_none());
    until(LIMIT, || output.state().2.then_some(()));
    fs::write(folder.path().join("go"), []).unwrap();
    let result = until(LIMIT, || {
        fs::read_to_string(folder.path().join("result"))
            .ok()
            .filter(|result| !result.is_empty())
    });
    assert_eq!(result.trim(), "closed");
}

#[test]
fn stop_kills_a_grandchild() {
    let folder = tempfile::tempdir().unwrap();
    let (mut pty, output) = spawn("parent", folder.path());
    let lock = folder.path().join("grandchild.lock");
    until(LIMIT, || {
        folder
            .path()
            .join("grandchild.ready")
            .exists()
            .then_some(())
    });
    assert!(matches!(
        crate::file_lock::exclusive(&lock, false),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock
    ));
    assert!(pty.try_wait().unwrap().is_none());
    pty.stop().unwrap();
    until(LIMIT, || match crate::file_lock::exclusive(&lock, false) {
        Ok(lock) => Some(lock),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => None,
        Err(error) => panic!("could not check grandchild: {error}"),
    });
    let status = wait(&mut pty);
    // Windows can report exit code zero when closing a job kills its processes.
    assert!(cfg!(windows) || !status.success());
    read_until(&output, None);
}

#[test]
fn stop_returns_within_two_seconds_with_pending_input() {
    let folder = tempfile::tempdir().unwrap();
    let (pty, output) = spawn("park", folder.path());
    read_until(&output, Some("park-ready"));
    let block = [b'x'; CHUNK];
    until(LIMIT, || {
        (0..32)
            .any(|_| pty.try_write(&block).unwrap() == 0)
            .then_some(())
    });
    let (result, stopped) = mpsc::channel();
    thread::spawn(move || {
        let mut pty = pty;
        let status = pty.stop();
        let _ = result.send(status);
    });
    stopped
        .recv_timeout(Duration::from_secs(2))
        .unwrap()
        .unwrap();
    read_until(&output, None);
}

#[cfg(windows)]
#[test]
fn npm_shim_first_arguments_arrive_through_the_pty() {
    use crate::tools;
    let folder = tempfile::tempdir().unwrap();
    let npm = folder.path().join("npm folder");
    let script = tools::windows::tests::put(npm.join("node_modules/echo/echo.js"));
    fs::write(
        script,
        r#"process.argv.slice(2).forEach((arg, i) => console.log('arg' + i + '=' + JSON.stringify(arg)));
console.log('option=' + process.execArgv.includes('--no-warnings'));
console.log('cwd=' + require('node:path').basename(process.cwd()));
console.log('env=' + process.env.MOSSBAND_PTY_TEST_VALUE);"#,
    )
    .unwrap();
    let shim = tools::windows::tests::script_shim("--no-warnings", r"node_modules\echo\echo.js");
    fs::write(npm.join("codex.cmd"), shim).unwrap();

    let mut paths = vec![npm];
    paths.extend(tools::paths(true));
    let program = tools::executable(&paths, "codex").unwrap();
    let args = [
        "",
        "space here",
        "x\"y",
        "ends with \\",
        "%PATH% & | > <",
        "日本語",
    ];
    let mut command = CommandBuilder::new(program.file);
    command.args(program.first);
    command.args(args);
    command.cwd(folder.path());
    command.env("MOSSBAND_PTY_TEST_VALUE", "retained");
    let (mut pty, output) = Pty::spawn(command, size(24, 80)).unwrap();
    let bytes = read_until(&output, None);
    let text = String::from_utf8_lossy(&bytes);
    for (index, arg) in args.iter().enumerate() {
        let expected = format!("arg{index}={}", serde_json::to_string(arg).unwrap());
        assert!(
            text.contains(&expected),
            "{expected:?} missing from {text:?}"
        );
    }
    assert!(text.contains("option=true"), "{text:?}");
    let basename = folder.path().file_name().unwrap().to_str().unwrap();
    assert!(text.contains(&format!("cwd={basename}")), "{text:?}");
    assert!(text.contains("env=retained"), "{text:?}");
    assert!(wait(&mut pty).success());
}

#[test]
fn terminal_program() {
    let Ok(mode) = std::env::var(MODE) else {
        return;
    };
    println!();
    match mode.as_str() {
        "echo" => {
            println!("input-ready");
            let mut line = String::new();
            io::stdin().lock().read_line(&mut line).unwrap();
            println!("reply: [{}]", line.trim_end());
        }
        "resize" => {
            until(LIMIT, || (terminal_size() == (24, 80)).then_some(()));
            println!("initial: 24x80");
            io::stdin().lock().read_line(&mut String::new()).unwrap();
            until(LIMIT, || (terminal_size() == (43, 101)).then_some(()));
            println!("resized: 43x101");
        }
        "exit" => process::exit(if cfg!(windows) { 259 } else { 37 }),
        "large" => {
            let mut text = String::new();
            for index in 0..LINES {
                text.push_str(&line(index));
                text.push('\n');
            }
            io::stdout().lock().write_all(text.as_bytes()).unwrap();
        }
        "endless" => loop {
            let block = [b'y'; CHUNK];
            if io::stdout().lock().write_all(&block).is_err() {
                break;
            }
        },
        "parent" => descendant("child"),
        "child" => descendant("grandchild"),
        "grandchild" => {
            let folder = std::path::PathBuf::from(std::env::var_os(FOLDER).unwrap());
            let _lock =
                crate::file_lock::exclusive(&folder.join("grandchild.lock"), false).unwrap();
            fs::write(folder.join("grandchild.ready"), []).unwrap();
            // In a failing test the scratch directory goes away, releasing surviving helpers.
            until(LIMIT + LIMIT, || (!folder.exists()).then_some(()));
        }
        "park" => {
            raw_input();
            println!("park-ready");
            let folder = std::path::PathBuf::from(std::env::var_os(FOLDER).unwrap());
            until(LIMIT + LIMIT, || (!folder.exists()).then_some(()));
        }
        other => panic!("unexpected test program: {other}"),
    }
}

fn descendant(mode: &str) {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(HELPER)
        .env(MODE, mode)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        // The descendants have no console connection, so ConPTY shutdown cannot kill them.
        command.creation_flags(CREATE_NO_WINDOW);
    }
    assert!(command.status().unwrap().success());
}

#[cfg(unix)]
fn raw_input() {
    // SAFETY: stdin is the PTY, and settings is writable for tcgetattr and cfmakeraw.
    unsafe {
        let mut settings = std::mem::zeroed();
        assert_eq!(libc::tcgetattr(libc::STDIN_FILENO, &mut settings), 0);
        libc::cfmakeraw(&mut settings);
        assert_eq!(
            libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &settings),
            0
        );
    }
}

#[cfg(windows)]
fn raw_input() {
    use windows_sys::Win32::System::Console::{GetStdHandle, SetConsoleMode, STD_INPUT_HANDLE};
    // SAFETY: the test program runs attached to the pseudoconsole.
    assert_ne!(
        unsafe { SetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), 0) },
        0
    );
}

#[cfg(unix)]
fn terminal_size() -> (u16, u16) {
    let mut size = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: stdout is open and ioctl writes into the winsize buffer.
    assert_eq!(
        unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut size) },
        0
    );
    (size.ws_row, size.ws_col)
}

#[cfg(windows)]
fn terminal_size() -> (u16, u16) {
    use windows_sys::Win32::System::Console::{
        GetConsoleScreenBufferInfo, GetStdHandle, CONSOLE_SCREEN_BUFFER_INFO, STD_OUTPUT_HANDLE,
    };
    let mut info = CONSOLE_SCREEN_BUFFER_INFO::default();
    // SAFETY: info is writable and the test program runs attached to the pseudoconsole.
    assert_ne!(
        unsafe { GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &mut info) },
        0
    );
    (
        (info.srWindow.Bottom - info.srWindow.Top + 1) as u16,
        (info.srWindow.Right - info.srWindow.Left + 1) as u16,
    )
}
