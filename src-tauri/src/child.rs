//! Runs a program for a limited time and ends it with everything it started.

use crate::fault::{Code, Fault};
use std::{
    io::{self, Read, Write},
    process::{self, Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use wait_timeout::ChildExt;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

/// A folder with nothing of a repository in it.
pub(crate) use system::folder;
/// Lets a child that was started suspended run.
#[cfg(windows)]
pub(crate) use system::resume;
/// A pipe from a child that is read without waiting: a read takes what is there, and says
/// `WouldBlock` when nothing is.
pub(crate) type Unblocked<P> = system::Unblocked<P>;

pub(crate) const MAX_OUTPUT: u64 = 8 * 1024 * 1024;

/// On Windows, dropping it ends whatever is left of it as well.
pub(crate) struct Child {
    process: process::Child,
    tree: system::Tree,
}

pub(crate) fn spawn(command: &mut Command) -> io::Result<Child> {
    let (process, tree) = system::spawn(command)?;
    Ok(Child { process, tree })
}

impl Child {
    pub fn wait_timeout(&mut self, timeout: Duration) -> io::Result<Option<ExitStatus>> {
        self.process.wait_timeout(timeout)
    }

    #[cfg(windows)]
    pub fn id(&self) -> u32 {
        self.process.id()
    }

    /// Whether the program and all it started have ended.
    #[cfg(windows)]
    pub fn all_ended(&self) -> io::Result<bool> {
        self.tree.is_empty()
    }

    /// Ends the program and all it started. It must not have been seen to exit.
    pub fn stop(mut self) {
        self.tree.stop(&self.process);
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// What Git answers. `strict` takes a word on the error output as a failure, too.
pub(crate) fn read(
    mut command: Command,
    timeout: Duration,
    input: Option<Vec<u8>>,
    strict: bool,
    accepts_difference: bool,
) -> Result<Vec<u8>, Fault> {
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = spawn(&mut command).map_err(|error| Fault::said(Code::GitNotRun, error))?;
    let read = |source: Box<dyn Read + Send>| {
        let (send, receive) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let result = source.take(MAX_OUTPUT + 1).read_to_end(&mut bytes);
            let _ = send.send(result.map(|_| bytes));
        });
        receive
    };
    let sent = input.map(|input| {
        let mut stdin = child.process.stdin.take().expect("piped Git stdin");
        thread::spawn(move || stdin.write_all(&input))
    });
    let output = read(Box::new(
        child.process.stdout.take().expect("piped Git stdout"),
    ));
    let error = read(Box::new(
        child.process.stderr.take().expect("piped Git stderr"),
    ));
    let deadline = Instant::now() + timeout;
    let status = match child.wait_timeout(timeout) {
        Ok(Some(status)) => status,
        _ => {
            child.stop();
            return Err(Code::GitTimeout.into());
        }
    };
    let receive = |receiver: mpsc::Receiver<io::Result<Vec<u8>>>| {
        receiver
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .ok()
            .and_then(Result::ok)
            .ok_or(Code::GitUnreadable)
    };
    let output = receive(output)?;
    if output.len() as u64 > MAX_OUTPUT {
        return Err(Code::GitListTooLarge.into());
    }
    let success = status.success() || (accepts_difference && status.code() == Some(1));
    let bytes = if strict || !success {
        receive(error)?
    } else {
        Vec::new()
    };
    if !success || !bytes.is_empty() {
        let said = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
        return Err(Fault::said(Code::GitFailed, said.trim()));
    }
    if sent.is_some_and(|sent| !matches!(sent.join(), Ok(Ok(())))) {
        return Err(Code::GitUnreadable.into());
    }
    Ok(output)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::net::{SocketAddr, TcpListener, TcpStream};

    const MODE: &str = "MOSSBAND_TEST_CHILD";
    const HOST: &str = "MOSSBAND_TEST_HOST";
    const PART: usize = 64 * 1024;
    const PATIENCE: Duration = Duration::from_secs(20);

    pub const ARGUMENTS: [&str; 8] = [
        "two words",
        "a \"quoted\" word",
        "one & echo two",
        "\" & echo out",
        "%PATH% 100%",
        r"C:\a folder\",
        r#"back\"slash"#,
        "^|<>!",
    ];

    /// This test program again, as the helper below.
    fn again(mode: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["child::tests::helper", "--exact", "--nocapture"])
            .env(MODE, mode);
        command
    }

    #[test]
    fn helper() {
        let Ok(mode) = std::env::var(MODE) else {
            return;
        };
        if let Ok(parts) = mode.parse::<usize>() {
            let part = [b'x'; PART];
            for _ in 0..parts {
                let _ = io::stderr().write_all(&part);
                let _ = io::stdout().write_all(&part);
            }
            return;
        }
        if mode != "leaf" {
            again("leaf").spawn().unwrap();
        }
        if mode != "gone" {
            // Its end is how the test sees that this process is gone, and that of the test is how
            // this process never outlives it.
            let mut line = TcpStream::connect(std::env::var(HOST).unwrap()).unwrap();
            let _ = line.read(&mut [0]);
        }
    }

    /// Answers with the next `count` processes that have started.
    fn started(count: usize) -> (SocketAddr, mpsc::Receiver<Vec<TcpStream>>) {
        let host = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = host.local_addr().unwrap();
        let (send, receive) = mpsc::channel();
        thread::spawn(move || {
            let lines = host.incoming().take(count).map(Result::unwrap).collect();
            let _ = send.send(lines);
        });
        (address, receive)
    }

    fn all_gone(lines: Vec<TcpStream>) -> bool {
        lines.into_iter().all(|mut line| {
            line.set_read_timeout(Some(PATIENCE)).unwrap();
            match line.read(&mut [0]) {
                Ok(length) => length == 0,
                Err(error) => error.kind() == io::ErrorKind::ConnectionReset,
            }
        })
    }

    #[test]
    fn a_child_and_its_grandchild_are_gone_after_the_deadline() {
        let (host, lines) = started(2);
        let mut command = again("tree");
        command.env(HOST, host.to_string());
        let answer = read(command, Duration::from_secs(5), None, false, false);
        assert_eq!(answer.unwrap_err().code, Code::GitTimeout);
        let lines = lines.recv_timeout(PATIENCE).expect("both had started");
        assert!(all_gone(lines));
    }

    #[cfg(windows)]
    #[test]
    fn dropping_it_ends_what_is_left_even_when_the_child_has_exited() {
        for (mode, count) in [("tree", 2), ("gone", 1)] {
            let (host, lines) = started(count);
            let mut child = spawn(again(mode).env(HOST, host.to_string())).unwrap();
            let lines = lines.recv_timeout(PATIENCE).unwrap();
            if mode == "gone" {
                assert!(child.wait_timeout(PATIENCE).unwrap().is_some());
            }
            drop(child);
            assert!(all_gone(lines), "{mode}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn only_a_program_with_an_absolute_path_is_started() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("tool.cmd");
        std::fs::write(&script, "@exit /b 0\r\n").unwrap();
        for program in [script, "git.exe".into(), r"bin\git.exe".into()] {
            let error = spawn(&mut Command::new(program)).err().unwrap();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        }
    }

    #[test]
    fn large_output_on_both_streams_does_not_hang() {
        let bytes = read(again("64"), PATIENCE, None, false, false).unwrap();
        assert!(bytes.len() >= 64 * PART);
        let fault = read(again("64"), PATIENCE, None, true, false).unwrap_err();
        assert_eq!(fault.code, Code::GitFailed);
        let fault = read(again("129"), PATIENCE, None, false, false).unwrap_err();
        assert_eq!(fault.code, Code::GitListTooLarge);
    }

    #[test]
    fn arguments_and_input_reach_git_unchanged() {
        let git = || {
            let mut command = crate::git_binary::command();
            command.current_dir(folder());
            command
        };
        let mut command = git();
        command.args(["rev-parse", "--sq-quote"]).args(ARGUMENTS);
        let output = read(command, PATIENCE, None, true, false).unwrap();
        // Git also puts a backslash before an exclamation mark.
        let expected = ARGUMENTS.map(|argument| format!(" '{}'", argument.replace('!', r"'\!'")));
        assert_eq!(
            String::from_utf8(output).unwrap().trim_end(),
            expected.concat()
        );

        let mut command = git();
        command.args(["stripspace"]);
        let input = b"line\n".repeat(200_000);
        let output = read(command, PATIENCE, Some(input.clone()), true, false).unwrap();
        assert!(output == input);
    }

    #[test]
    fn an_unblocked_pipe_says_would_block_then_gives_the_data_then_the_end() {
        // A program that writes only once it was told to, and then ends.
        let mut command = if cfg!(windows) {
            let mut command = Command::new(folder().join("cmd.exe"));
            command.args(["/d", "/c", "set /p go= & echo data"]);
            command
        } else {
            let mut command = Command::new("sh");
            command.args(["-c", "read go; echo data"]);
            command
        };
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut child = command.spawn().unwrap();
        let mut pipe = Unblocked::new(child.stdout.take().unwrap()).unwrap();
        // On a thread, so that a read which waits fails the test instead of stopping it.
        let (send, receive) = mpsc::channel();
        thread::spawn(move || {
            let first = pipe.read(&mut [0; 64]).map_err(|error| error.kind());
            send.send((first, pipe))
        });
        let (first, mut pipe) = receive.recv_timeout(PATIENCE).expect("the read waited");
        assert_eq!(first, Err(io::ErrorKind::WouldBlock));
        let mut chunk = [0; 64];

        child.stdin.take().unwrap().write_all(b"go\n").unwrap();
        let deadline = Instant::now() + PATIENCE;
        let mut output = Vec::new();
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(size) => output.extend_from_slice(&chunk[..size]),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "no end of the output");
                    thread::yield_now();
                }
                Err(error) => panic!("{error}"),
            }
        }
        assert_eq!(String::from_utf8(output).unwrap().trim_end(), "data");
        child.wait().unwrap();
    }
}
