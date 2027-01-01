//! Small messages to the app from the processes it starts, for this user only.
use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;

// Codex caps the original hook JSON at 4 MiB; Claude caps it at 512 KiB.
// The actual signals fit in the app's 384-byte and 1 KiB receive buffers.
const MAX_MESSAGE: usize = 4 * 1024 * 1024;

pub(crate) struct Receiver(system::Receiver);

impl Receiver {
    /// Reads one whole message, skipping packets that do not fit.
    /// With a zero timeout, returns WouldBlock if no packet is ready.
    pub(crate) fn recv(&mut self, bytes: &mut [u8], timeout: Duration) -> io::Result<usize> {
        if bytes.is_empty() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let limit = bytes.len().min(MAX_MESSAGE);
        self.0.recv(&mut bytes[..limit], timeout)
    }
}

/// The address can be passed to a hook as a path argument or environment variable.
/// It stops receiving when the receiver is dropped.
pub(crate) fn listen() -> io::Result<(PathBuf, Receiver)> {
    let (address, receiver) = system::listen()?;
    Ok((address, Receiver(receiver)))
}

#[cfg(unix)]
pub(crate) fn listen_with_prefix(prefix: &str) -> io::Result<(PathBuf, Receiver)> {
    let (address, receiver) = unix::listen_with_prefix(prefix)?;
    Ok((address, Receiver(receiver)))
}

/// Tries to send a nonempty message. Windows gives busy instances a short time to free up.
pub(crate) fn send(address: &Path, bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.len() <= MAX_MESSAGE && system::send(address, bytes)
}

#[cfg(any(windows, test))]
fn open_when_available<T>(mut open: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    #[cfg(windows)]
    use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;
    #[cfg(not(windows))]
    const ERROR_PIPE_BUSY: u32 = 231;
    use std::{thread, time::Instant};

    const WAIT: Duration = Duration::from_millis(100);
    let start = Instant::now();
    loop {
        match open() {
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                let left = WAIT.saturating_sub(start.elapsed());
                if left.is_zero() {
                    return Err(error);
                }
                thread::sleep(left.min(Duration::from_millis(2)));
                if start.elapsed() >= WAIT {
                    return Err(error);
                }
            }
            result => return result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        process::{Child, Command, Stdio},
        time::{Duration, Instant},
    };
    use wait_timeout::ChildExt;

    const ADDRESS: &str = "MOSSBAND_TEST_SIGNAL_PIPE";
    const MESSAGE: &str = "MOSSBAND_TEST_SIGNAL_MESSAGE";
    #[cfg(windows)]
    const BURST: &str = "MOSSBAND_TEST_SIGNAL_BURST";
    const PATIENCE: Duration = Duration::from_secs(5);

    #[test]
    fn hook() {
        if let Some(address) = std::env::var_os(ADDRESS) {
            let message = std::env::var(MESSAGE).unwrap();
            let address = Path::new(&address);
            #[cfg(windows)]
            if let Some(folder) = std::env::var_os(BURST) {
                return burst_hook(address, &message, Path::new(&folder));
            }
            match message.as_str() {
                "absent" => {
                    let start = Instant::now();
                    assert!(!send(address, b"gone"));
                    assert!(start.elapsed() < Duration::from_millis(500));
                }
                "fill" => {
                    assert!(send(address, b"full"));
                    assert!((0..1024).any(|_| !send(address, b"full")));
                }
                _ => assert!(send(address, message.as_bytes())),
            }
        }
    }

    fn hook_command(address: &Path, message: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["signal_pipe::tests::hook", "--exact", "--nocapture"])
            .env(ADDRESS, address)
            .env(MESSAGE, message)
            .stdout(Stdio::null());
        command
    }

    fn hook_process(address: &Path, message: &str) -> Child {
        hook_command(address, message).spawn().unwrap()
    }

    fn finished(mut hook: Child) {
        if let Some(status) = hook.wait_timeout(PATIENCE).unwrap() {
            assert!(status.success());
        } else {
            hook.kill().unwrap();
            hook.wait().unwrap();
            panic!("the hook did not return promptly");
        }
    }

    fn receive(receiver: &mut Receiver) -> Vec<u8> {
        let mut bytes = [0; 32];
        let length = receiver.recv(&mut bytes, PATIENCE).unwrap();
        bytes[..length].to_vec()
    }

    #[test]
    fn round_trip() {
        let (address, mut receiver) = listen().unwrap();
        finished(hook_process(&address, "signal"));
        assert_eq!(receive(&mut receiver), b"signal");
    }

    #[test]
    fn two_hooks_can_send_before_the_app_reads() {
        let (address, mut receiver) = listen().unwrap();
        let first = hook_process(&address, "first");
        let second = hook_process(&address, "second");
        finished(first);
        finished(second);
        let mut messages = [receive(&mut receiver), receive(&mut receiver)];
        messages.sort();
        assert_eq!(messages, [b"first".to_vec(), b"second".to_vec()]);
    }

    #[test]
    fn no_listener_does_not_hold_up_a_hook() {
        let (address, receiver) = listen().unwrap();
        drop(receiver);
        finished(hook_process(&address, "absent"));
    }

    #[test]
    fn a_full_listener_does_not_hold_up_a_hook() {
        let (address, _receiver) = listen().unwrap();
        finished(hook_process(&address, "fill"));
    }

    #[test]
    fn an_overlong_packet_is_not_delivered_in_pieces() {
        let (address, mut receiver) = listen().unwrap();
        assert!(send(&address, &[b'x'; 64]));
        assert!(send(&address, b"next"));
        assert_eq!(receive(&mut receiver), b"next");
    }

    #[test]
    fn a_busy_open_is_retried() {
        let mut attempts = 0;
        assert_eq!(
            open_when_available(|| {
                attempts += 1;
                if attempts == 1 {
                    Err(io::Error::from_raw_os_error(231))
                } else {
                    Ok("connected")
                }
            })
            .unwrap(),
            "connected"
        );
    }

    #[test]
    fn a_busy_open_has_a_deadline() {
        let start = Instant::now();
        let error = open_when_available(|| {
            assert!(start.elapsed() < Duration::from_millis(250));
            Err::<(), _>(io::Error::from_raw_os_error(231))
        })
        .unwrap_err();
        assert_eq!(error.raw_os_error(), Some(231));
        assert!(start.elapsed() >= Duration::from_millis(90));
    }

    #[cfg(windows)]
    #[test]
    fn sixteen_hooks_arrive_while_the_app_reads() {
        let (address, mut receiver) = listen().unwrap();
        for _ in 0..4 {
            assert!(send(&address, b"queued"));
        }
        let gate = tempfile::tempdir().unwrap();
        let hooks: Vec<_> = (0..16)
            .map(|id| {
                hook_command(&address, &id.to_string())
                    .env(BURST, gate.path())
                    .spawn()
                    .unwrap()
            })
            .collect();
        wait_for(|| (0..16).all(|id| gate.path().join(id.to_string()).exists()));
        std::fs::write(gate.path().join("start"), []).unwrap();
        wait_for(|| gate.path().join("busy").exists());
        let mut messages = [false; 16];
        let mut queued = 0;
        for _ in 0..20 {
            let packet = receive(&mut receiver);
            if packet == b"queued" {
                queued += 1;
            } else {
                let id: usize = std::str::from_utf8(&packet).unwrap().parse().unwrap();
                assert!(!messages[id]);
                messages[id] = true;
            }
        }
        for hook in hooks {
            finished(hook);
        }
        assert_eq!(queued, 4);
        assert!(messages.into_iter().all(|received| received));
    }

    #[cfg(windows)]
    fn burst_hook(address: &Path, message: &str, gate: &Path) {
        std::fs::write(gate.join(message), []).unwrap();
        wait_for(|| gate.join("start").exists());
        let mut noted = false;
        assert!(windows::send_with_busy(address, message.as_bytes(), || {
            if !noted {
                let _ = std::fs::write(gate.join("busy"), []);
                noted = true;
            }
        }));
    }

    #[cfg(windows)]
    fn wait_for(mut condition: impl FnMut() -> bool) {
        let start = Instant::now();
        while !condition() {
            assert!(start.elapsed() < PATIENCE);
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}
