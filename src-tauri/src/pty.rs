//! A program in a terminal of its own.

use std::io;

mod queue;
#[cfg(test)]
pub(crate) use queue::channel;
pub(crate) use queue::{OutputControl, OutputReceiver};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub(crate) type Pty = unix::Pty;
#[cfg(windows)]
pub(crate) type Pty = windows::Pty;

/// Holds the Unix terminal open while descendants finish writing. Windows closes its
/// pseudoconsole on the close worker as soon as the root process exits.
pub(crate) struct Drain {
    #[cfg(unix)]
    pub(crate) _master: Box<dyn portable_pty::MasterPty + Send>,
    #[cfg(unix)]
    pub(crate) _wake: std::os::unix::net::UnixStream,
}

/// Output arrives in order, followed by exactly one terminal event.
#[derive(Debug)]
pub(crate) enum Output {
    Chunk(Vec<u8>),
    Closed,
    Failed(io::Error),
}

const CHUNK: usize = 8192;

#[cfg(test)]
mod tests;
