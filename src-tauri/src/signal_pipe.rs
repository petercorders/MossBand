//! Small messages to the app from the processes it starts, for this user only.
// The hooks will use this when their callers are switched over.
#![allow(dead_code)]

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

/// Tries once to send a nonempty message. A full or unavailable pipe drops it.
pub(crate) fn send(address: &Path, bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.len() <= MAX_MESSAGE && system::send(address, bytes)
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
    const PATIENCE: Duration = Duration::from_secs(5);

    #[test]
    fn hook() {
        if let Some(address) = std::env::var_os(ADDRESS) {
            let message = std::env::var(MESSAGE).unwrap();
            let address = Path::new(&address);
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

    fn hook_process(address: &Path, message: &str) -> Child {
        Command::new(std::env::current_exe().unwrap())
            .args(["signal_pipe::tests::hook", "--exact", "--nocapture"])
            .env(ADDRESS, address)
            .env(MESSAGE, message)
            .stdout(Stdio::null())
            .spawn()
            .unwrap()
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
}
