//! One app for each data folder. Two of them could each start Codex in the same worktree.
//!
//! The first app holds a lock on a file in the data folder until its process ends, however it ends.
//! A later start asks it through a named pipe to bring its window forward, sees the number in the
//! lock file change once that is done, and ends. If the first app ends instead, the lock is free and
//! the later start becomes the first.

use std::{
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{FileExt, FileTypeExt, OpenOptionsExt},
    },
    path::Path,
    thread,
    time::{Duration, Instant},
};

const LOCK: &str = "instance.lock";
const PIPE: &str = "instance.pipe";
const PAUSE: Duration = Duration::from_millis(50);
/// An app that is just quitting can still answer. This much later it ends its sessions and cannot.
const SETTLE: Duration = Duration::from_millis(500);
/// What a later start asks for: the window, and then only whether it is still there.
const SHOW: u8 = 1;
const STILL: u8 = 2;

pub enum Start {
    First(First),
    /// The first app has shown its window.
    Shown,
    /// The first app is still there and does not answer.
    Stuck,
}

/// Held for as long as the app runs.
pub struct First {
    lock: File,
    pipe: File,
}

/// Waits up to `patience` for an app that runs already to show its window or to end.
pub fn start(data: &Path, patience: Duration) -> io::Result<Start> {
    fs::create_dir_all(data)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data.join(LOCK))?;
    let before = answers(&lock);
    let begun = Instant::now();
    let mut shown: Option<Instant> = None;
    // How many answers there were before the last question.
    let mut settled = None;
    loop {
        match rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => {
                let pipe = pipe(&data.join(PIPE))?;
                return Ok(Start::First(First { lock, pipe }));
            }
            Err(rustix::io::Errno::WOULDBLOCK | rustix::io::Errno::INTR) => {}
            Err(error) => return Err(error.into()),
        }
        let now = answers(&lock);
        match (shown, settled) {
            (_, Some(last)) if now != last => return Ok(Start::Shown),
            _ if begun.elapsed() >= patience => return Ok(Start::Stuck),
            (_, Some(_)) => ask(&data.join(PIPE), STILL),
            (Some(at), None) if at.elapsed() >= SETTLE => settled = Some(now),
            (Some(_), None) => {}
            (None, None) if now != before => shown = Some(Instant::now()),
            // Asked again each time: the first app may not have its window yet.
            (None, None) => ask(&data.join(PIPE), SHOW),
        }
        thread::sleep(PAUSE);
    }
}

/// Nobody reads while the first app starts or ends, and then this does nothing.
fn ask(pipe: &Path, what: u8) {
    let opened = OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(pipe);
    if let Ok(mut pipe) = opened {
        let _ = pipe.write(&[what]);
    }
}

fn answers(lock: &File) -> u64 {
    let mut bytes = [0; 8];
    // A new file is empty: nobody has answered yet.
    let _ = lock.read_exact_at(&mut bytes, 0);
    u64::from_le_bytes(bytes)
}

/// Called with the lock held, so nobody else replaces the file.
fn pipe(path: &Path) -> io::Result<File> {
    match fs::symlink_metadata(path) {
        Ok(found) if found.file_type().is_fifo() => {}
        found => {
            if found.is_ok() {
                fs::remove_file(path)?;
            }
            let name = CString::new(path.as_os_str().as_bytes())?;
            // SAFETY: the name is a valid C string for the length of the call.
            if unsafe { libc::mkfifo(name.as_ptr(), 0o600) } != 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    // Open for both, so that it does not end when a later start closes its side.
    OpenOptions::new().read(true).write(true).open(path)
}

impl First {
    /// Calls `window` for later starts, from a thread of its own: with true to bring the window
    /// forward, with false only to look. It says whether there is one, and whether it stays.
    pub fn listen(self, window: impl Fn(bool) -> bool + Send + 'static) {
        thread::spawn(move || {
            let First { lock, mut pipe } = self;
            // Several requests at once are one.
            let mut bytes = [0; 512];
            loop {
                match pipe.read(&mut bytes) {
                    Ok(count) if window(bytes[..count].contains(&SHOW)) => {
                        let next = answers(&lock).wrapping_add(1);
                        let _ = lock.write_all_at(&next.to_le_bytes(), 0);
                    }
                    Ok(_) => {}
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
            // Requests cannot be read any more, but this is still the app that runs.
            std::mem::forget(lock);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    };

    const LONG: Duration = Duration::from_secs(20);
    const SHORT: Duration = Duration::from_millis(200);

    fn first(data: &Path) -> First {
        match start(data, SHORT).unwrap() {
            Start::First(first) => first,
            Start::Shown => panic!("another app answered"),
            Start::Stuck => panic!("the lock is held"),
        }
    }

    #[test]
    fn a_later_start_shows_the_first_window_and_ends() {
        let folder = tempfile::tempdir().unwrap();
        // The data folder of a first start is not there yet.
        let data = folder.path().join("local.example");
        let shown = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&shown);
        let last = Arc::new(Mutex::new(Instant::now()));
        let at = Arc::clone(&last);
        first(&data).listen(move |show| {
            if show {
                count.fetch_add(1, Ordering::SeqCst);
                *at.lock().unwrap() = Instant::now();
            }
            true
        });
        for _ in 0..3 {
            let before = shown.load(Ordering::SeqCst);
            assert!(matches!(start(&data, LONG).unwrap(), Start::Shown));
            assert!(shown.load(Ordering::SeqCst) > before);
            // The user may have gone on to another window by the time it asks again.
            assert!(last.lock().unwrap().elapsed() > SETTLE / 2);
        }
    }

    #[test]
    fn a_later_start_waits_for_a_window_that_is_not_there_yet() {
        let data = tempfile::tempdir().unwrap();
        let window = Arc::new(AtomicBool::new(false));
        let there = Arc::clone(&window);
        first(data.path()).listen(move |_| there.load(Ordering::SeqCst));
        // Long enough for a false answer to be taken.
        assert!(matches!(
            start(data.path(), 3 * SETTLE).unwrap(),
            Start::Stuck
        ));
        let opening = thread::spawn(move || {
            thread::sleep(SHORT);
            window.store(true, Ordering::SeqCst);
        });
        assert!(matches!(start(data.path(), LONG).unwrap(), Start::Shown));
        opening.join().unwrap();
    }

    #[test]
    fn a_later_start_becomes_the_first_when_that_one_ends() {
        let data = tempfile::tempdir().unwrap();
        let ending = first(data.path());
        let path = data.path().to_owned();
        let later = thread::spawn(move || start(&path, LONG).unwrap());
        thread::sleep(SHORT);
        assert!(!later.is_finished());
        drop(ending);
        assert!(matches!(later.join().unwrap(), Start::First(_)));
    }

    #[test]
    fn an_answer_just_before_the_end_is_not_enough() {
        // Ending the sessions may take longer than the later start waits before it asks again.
        for ending_takes in [SHORT, 3 * SETTLE] {
            let data = tempfile::tempdir().unwrap();
            let ending = first(data.path());
            let path = data.path().to_owned();
            let later = thread::spawn(move || start(&path, LONG).unwrap());
            thread::sleep(SHORT);
            ending.lock.write_all_at(&7u64.to_le_bytes(), 0).unwrap();
            thread::sleep(ending_takes);
            drop(ending);
            assert!(matches!(later.join().unwrap(), Start::First(_)));
        }
    }

    #[test]
    fn many_starts_at_once_leave_one() {
        let data = tempfile::tempdir().unwrap();
        let starts: Vec<_> = (0..12)
            .map(|_| {
                let path = data.path().to_owned();
                thread::spawn(move || match start(&path, LONG).unwrap() {
                    Start::First(first) => {
                        first.listen(|_| true);
                        1
                    }
                    Start::Shown => 0,
                    Start::Stuck => panic!("nobody answered"),
                })
            })
            .collect();
        let firsts: usize = starts.into_iter().map(|one| one.join().unwrap()).sum();
        assert_eq!(firsts, 1);
    }

    #[test]
    fn what_an_ended_app_left_behind_stops_nobody() {
        let data = tempfile::tempdir().unwrap();
        drop(first(data.path()));
        assert!(data.path().join(LOCK).exists() && data.path().join(PIPE).exists());
        drop(first(data.path()));
        // Something else in the place of the pipe.
        fs::remove_file(data.path().join(PIPE)).unwrap();
        fs::write(data.path().join(PIPE), "").unwrap();
        let shown = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&shown);
        first(data.path()).listen(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            true
        });
        thread::sleep(SHORT);
        assert_eq!(shown.load(Ordering::SeqCst), 0, "shown without being asked");
        assert!(matches!(start(data.path(), LONG).unwrap(), Start::Shown));
    }

    #[test]
    fn another_data_folder_is_another_app() {
        let (one, two) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let _one = first(one.path());
        let _two = first(two.path());
    }
}
