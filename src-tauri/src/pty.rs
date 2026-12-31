//! A program in a terminal of its own.

use std::io;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub(crate) type Pty = unix::Pty;
#[cfg(windows)]
pub(crate) type Pty = windows::Pty;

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
