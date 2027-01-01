//! One app for each data folder. Two of them could each start Codex in the same worktree.
//!
//! The first app holds a lock on a file in the data folder until its process ends, however it ends.
//! A later start asks it through a named pipe to bring its window forward, sees the number in the
//! lock file change once that is done, and ends. If the first app ends instead, the lock is free and
//! the later start becomes the first.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read},
    path::Path,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
pub(crate) mod windows;
#[cfg(unix)]
use unix as system;
#[cfg(windows)]
use windows as system;
#[cfg(windows)]
pub(crate) use windows::{sid_text, user, Descriptor};

const LOCK: &str = "instance.lock";
const PAUSE: Duration = Duration::from_millis(50);
/// An app that is just quitting can still answer. This much later it ends its sessions and cannot.
const SETTLE: Duration = Duration::from_millis(500);
/// What a later start asks for: the window, and then only whether it is still there.
const SHOW: u8 = 1;
const STILL: u8 = 2;
const EXPIRE: u8 = 3;
/// Time to collect the native reply that settles an undecided close, or take its lock.
const LAST_REPLY: Duration = Duration::from_secs(2);
const EXPIRY_SENT: u64 = 24;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Question {
    Show,
    Still,
    Expire(SystemTime),
}

#[derive(Clone, Copy)]
pub enum Answer {
    Silent,
    Shown,
    Staying,
    Leaving,
}

impl Answer {
    fn offset(self) -> Option<u64> {
        match self {
            Self::Silent => None,
            Self::Shown => Some(0),
            Self::Staying => Some(8),
            Self::Leaving => Some(16),
        }
    }
}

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
    pipe: system::Pipe,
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
    let before = answers(&lock, Answer::Shown);
    let before_leaving = answers(&lock, Answer::Leaving);
    let begun = Instant::now();
    let mut shown: Option<Instant> = None;
    // How many answers there were before the last question.
    let mut settled = None;
    let mut sent_expiry = false;
    loop {
        if system::try_lock(&lock)? {
            let pipe = system::pipe(data)?;
            return Ok(Start::First(First { lock, pipe }));
        }
        let now = answers(&lock, Answer::Staying);
        let leaving = answers(&lock, Answer::Leaving) != before_leaving;
        match (shown, settled) {
            (_, Some(last)) if now != last => return Ok(Start::Shown),
            // Once the close was approved, wait for the lock to pass to us. If closing fails,
            // the first app can still report that it is staying.
            _ if leaving => {
                settled.get_or_insert(now);
                system::ask(data, STILL);
            }
            _ if begun.elapsed() >= patience + LAST_REPLY => return Ok(Start::Stuck),
            _ if begun.elapsed() >= patience => {
                settled.get_or_insert(now);
                if !sent_expiry {
                    let sent = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_nanos() as u64;
                    sent_expiry = system::write_at(&lock, &sent.to_le_bytes(), EXPIRY_SENT).is_ok()
                        && system::ask(data, EXPIRE);
                }
            }
            (_, Some(_)) => {
                system::ask(data, STILL);
            }
            (Some(at), None) if at.elapsed() >= SETTLE => settled = Some(now),
            (Some(_), None) => {}
            (None, None) if answers(&lock, Answer::Shown) != before => shown = Some(Instant::now()),
            // Asked again each time: the first app may not have its window yet.
            (None, None) => {
                system::ask(data, SHOW);
            }
        }
        thread::sleep(PAUSE);
    }
}

pub fn expiry_current(sent: SystemTime) -> bool {
    sent.elapsed().is_ok_and(|age| age < LAST_REPLY)
}

fn number_at(lock: &File, offset: u64) -> u64 {
    let mut bytes = [0; 8];
    // A new file is empty: nobody has answered yet.
    let _ = system::read_at(lock, &mut bytes, offset);
    u64::from_le_bytes(bytes)
}

fn answers(lock: &File, answer: Answer) -> u64 {
    number_at(lock, answer.offset().expect("a recorded answer"))
}

impl First {
    /// Calls `window` from a thread of its own to bring a window forward or learn if it stays.
    pub fn listen(self, window: impl Fn(Question) -> Answer + Send + 'static) {
        thread::spawn(move || {
            let First { lock, mut pipe } = self;
            // Several requests at once are one.
            let mut bytes = [0; 512];
            loop {
                match pipe.read(&mut bytes) {
                    Ok(count) => {
                        let questions = &bytes[..count];
                        let sent = UNIX_EPOCH + Duration::from_nanos(number_at(&lock, EXPIRY_SENT));
                        for (byte, question) in [
                            (SHOW, Question::Show),
                            (EXPIRE, Question::Expire(sent)),
                            (STILL, Question::Still),
                        ] {
                            if questions.contains(&byte) {
                                if let Some(offset) = window(question).offset() {
                                    let next = number_at(&lock, offset).wrapping_add(1);
                                    let _ = system::write_at(&lock, &next.to_le_bytes(), offset);
                                }
                            }
                        }
                    }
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
    use std::{
        process::{Child, Command, Stdio},
        sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc, Mutex,
        },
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

    fn visible(question: Question) -> Answer {
        match question {
            Question::Show => Answer::Shown,
            Question::Still | Question::Expire(_) => Answer::Staying,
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
            if show == Question::Show {
                count.fetch_add(1, Ordering::SeqCst);
                *at.lock().unwrap() = Instant::now();
            }
            visible(show)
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
        first(data.path()).listen(move |question| {
            if there.load(Ordering::SeqCst) {
                visible(question)
            } else {
                Answer::Silent
            }
        });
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
            system::write_at(&ending.lock, &7u64.to_le_bytes(), 0).unwrap();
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
                        first.listen(visible);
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
        assert!(data.path().join(LOCK).exists());
        drop(first(data.path()));
        // Something else in the place of the pipe, which on Windows is no file.
        #[cfg(unix)]
        {
            let pipe = data.path().join(unix::PIPE);
            fs::remove_file(&pipe).unwrap();
            fs::write(pipe, "").unwrap();
        }
        let shown = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&shown);
        first(data.path()).listen(move |question| {
            count.fetch_add(1, Ordering::SeqCst);
            visible(question)
        });
        thread::sleep(SHORT);
        assert_eq!(shown.load(Ordering::SeqCst), 0, "shown without being asked");
        assert!(matches!(start(data.path(), LONG).unwrap(), Start::Shown));
    }

    const DATA: &str = "MOSSBAND_SINGLE_DATA";
    const DEAF: &str = "MOSSBAND_SINGLE_DEAF";

    /// Does nothing by itself. It is the first app of the test below, in a process of its own.
    #[test]
    fn what_a_child_does() {
        let Some(data) = std::env::var_os(DATA) else {
            return;
        };
        let data = Path::new(&data);
        let first = first(data);
        let _deaf = match std::env::var_os(DEAF) {
            Some(_) => Some(first),
            None => {
                first.listen(visible);
                None
            }
        };
        fs::write(data.join("ready"), "").unwrap();
        loop {
            thread::park();
        }
    }

    /// Killed when the test ends, however it ends.
    struct Running(Child);

    impl Drop for Running {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn app(data: &Path, deaf: bool) -> Running {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "single::tests::what_a_child_does"])
            .env(DATA, data)
            .stdout(Stdio::null());
        if deaf {
            command.env(DEAF, "1");
        }
        let running = Running(command.spawn().unwrap());
        let begun = Instant::now();
        while !data.join("ready").exists() {
            assert!(begun.elapsed() < LONG, "the other app did not start");
            thread::sleep(PAUSE);
        }
        running
    }

    #[test]
    fn a_first_app_in_another_process_answers_until_it_is_killed() {
        let data = tempfile::tempdir().unwrap();
        let running = app(data.path(), false);
        assert!(matches!(start(data.path(), LONG).unwrap(), Start::Shown));
        drop(running);
        assert!(matches!(start(data.path(), LONG).unwrap(), Start::First(_)));
    }

    #[test]
    fn a_first_app_that_does_not_answer_is_stuck_until_it_is_killed() {
        let data = tempfile::tempdir().unwrap();
        let running = app(data.path(), true);
        assert!(matches!(start(data.path(), SHORT).unwrap(), Start::Stuck));
        drop(running);
        assert!(matches!(start(data.path(), LONG).unwrap(), Start::First(_)));
    }

    #[test]
    fn another_data_folder_is_another_app() {
        let (one, two) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let _one = first(one.path());
        let _two = first(two.path());
    }
}
