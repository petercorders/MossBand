//! A program in a terminal of its own.

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;
