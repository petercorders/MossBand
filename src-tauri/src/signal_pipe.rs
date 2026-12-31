//! Small messages to the app from the processes it starts, for this user only.

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;
