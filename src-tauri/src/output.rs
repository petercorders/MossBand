//! Follows the output of one PTY, whether or not a window reads it.
//!
//! macOS holds about a kilobyte of a PTY's output and then stops the program that writes it. So one
//! thread per PTY, and nothing else, reads it: into memory, and past the watch for waits. A window
//! takes the output from there by position, so an answer that got lost is asked for again and a
//! window that starts over gets the recent output once more. Nothing is written to disk.

use crate::{
    attention::{Attention, Composer, Waiting},
    fault::Code,
};
use portable_pty::MasterPty;
use std::{
    collections::VecDeque,
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, RawFd},
        unix::net::UnixStream,
    },
    sync::{Arc, Condvar, Mutex, MutexGuard},
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime},
};

const MIB: usize = 1024 * 1024;
/// Output no window has taken yet. Beyond this the oldest is dropped, because stopping the program
/// is what this file is here to prevent.
const UNREAD: usize = 16 * MIB;
/// Output a window has taken, for the next one that starts over. Several times 3,000 lines.
const TAKEN: usize = 2 * MIB;
/// How far a window that keeps reading may fall behind before the program has to wait for it, as in
/// any terminal. It keeps endless output whole and the answer to a key close.
const AHEAD: usize = MIB / 2;
/// A window that has not asked for this long is not waited for.
const PATIENCE: Duration = Duration::from_millis(500);
/// Allow late output after the child exits, but a descendant must not keep the session open.
const DRAIN_QUIET: Duration = Duration::from_millis(120);
const DRAIN_LIMIT: Duration = Duration::from_millis(500);
const PACKET: usize = MIB / 4;
/// How much the thread reads at once.
const CHUNK: usize = 64 * 1024;
/// How much more is dropped to begin outside a control sequence.
const SEAM: usize = 64 * 1024;

pub struct Output {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

/// What a window gets for one question.
pub struct Packet {
    /// Where the next question starts.
    pub next: u64,
    pub bytes: Vec<u8>,
    /// Output was dropped that no window has ever had.
    pub skipped: bool,
    /// Older output is missing in front of this, so the screen may be incomplete.
    pub cut: bool,
    /// The program can write nothing more, and this window has everything.
    pub finished: bool,
    /// Why the reader stopped, given after the bytes it managed to read.
    pub failure: Option<String>,
}

struct Shared {
    kept: Mutex<Kept>,
    asked: Condvar,
}

enum End {
    Closed,
    Failed(String),
}

struct Drain {
    quiet_until: Instant,
    limit: Instant,
    /// The reader owns the master until it stops reading.
    _master: Box<dyn MasterPty + Send>,
}

/// Positions count the bytes since the PTY was opened.
struct Kept {
    bytes: VecDeque<u8>,
    start: u64,
    /// Everything before this has been processed by a window.
    taken: u64,
    /// Everything before this has been given to a window, which may not have received it.
    sent: u64,
    asked: Option<Instant>,
    /// What the dropped output before `start` left switched on or off.
    modes: Modes,
    attention: Attention,
    watch_status: bool,
    end: Option<End>,
    drain: Option<Drain>,
    /// Writing wakes an idle reader. Closing it asks the reader to stop.
    wake: Option<UnixStream>,
    stopped: bool,
}

impl Output {
    /// `fd` must not block, and stay open until this is stopped or dropped.
    #[cfg(test)]
    pub fn follow(fd: RawFd) -> io::Result<Self> {
        Self::follow_with_news(fd, None, true)
    }

    pub fn follow_with_news(
        fd: RawFd,
        news: Option<crate::forest_news::Reporter>,
        watch_status: bool,
    ) -> io::Result<Self> {
        let (wake, mut control) = UnixStream::pair()?;
        wake.set_nonblocking(true)?;
        let mut attention = Attention::new();
        attention.follow_news(news);
        let shared = Arc::new(Shared {
            kept: Mutex::new(Kept {
                wake: Some(wake),
                attention,
                watch_status,
                ..Kept::new()
            }),
            asked: Condvar::new(),
        });
        let reader = shared.clone();
        let thread = thread::Builder::new()
            .name("pty output".into())
            .spawn(move || reader.read_all(fd, &mut control))?;
        Ok(Self {
            shared,
            thread: Some(thread),
        })
    }

    /// The child exited. Finish reading within a bounded time, then close its PTY.
    pub fn drain(&self, master: Box<dyn MasterPty + Send>) {
        let mut kept = self.shared.kept();
        if kept.end.is_some() {
            return;
        }
        let now = Instant::now();
        kept.drain = Some(Drain {
            quiet_until: now + DRAIN_QUIET,
            limit: now + DRAIN_LIMIT,
            _master: master,
        });
        if let Some(mut wake) = kept.wake.as_ref() {
            // A signal is needed only once, when ownership of the master moves here.
            loop {
                match wake.write(&[0]) {
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    _ => break,
                }
            }
        }
        drop(kept);
        self.shared.asked.notify_all();
    }

    /// The output from a position on, or from the oldest there is. The program never waits for a
    /// window out of sight, which macOS lets run only now and then.
    pub fn take(&self, from: u64, hidden: bool) -> Result<Packet, Code> {
        let mut kept = self.shared.kept();
        let packet = kept.take(from, Instant::now())?;
        if hidden {
            kept.asked = None;
        }
        drop(kept);
        self.shared.asked.notify_all();
        Ok(packet)
    }

    /// Everything before this has been given to a window.
    pub fn sent(&self) -> u64 {
        self.shared.kept().sent
    }

    /// An answer from the window confirmed the last byte the reader could get.
    pub fn acknowledged_end(&self) -> bool {
        let kept = self.shared.kept();
        kept.end.is_some() && kept.taken == kept.end()
    }

    /// Whether the session got as far as taking requests, and since when it has worked on one.
    pub fn progress(&self) -> (bool, Option<SystemTime>) {
        let kept = self.shared.kept();
        (kept.attention.ready(), kept.attention.worked())
    }

    /// Claimed only while the output is followed. After that the wait may be over.
    pub fn waiting(&self) -> Option<Waiting> {
        self.wait_status().0
    }

    pub fn wait_status(&self) -> (Option<Waiting>, Option<u64>) {
        let followed = self
            .thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished());
        let kept = self.shared.kept();
        (
            kept.attention
                .waiting()
                .filter(|_| followed && kept.end.is_none()),
            kept.attention.ended_wait(),
        )
    }

    /// Keeps the status and the inspected bytes together while the owner decides whether to write.
    pub fn with_composer<T>(&self, inspect: impl FnOnce(Composer, bool, u64) -> T) -> T {
        let kept = self.shared.kept();
        let (mut state, paste) = kept.attention.composer();
        if kept.end.is_some() || kept.stopped {
            state = Composer::Unknown;
        }
        inspect(state, paste, kept.end())
    }

    #[cfg(test)]
    pub fn behind(&self) -> u64 {
        let kept = self.shared.kept();
        kept.end() - kept.taken
    }

    #[cfg(test)]
    pub fn watch(&self) -> std::sync::Weak<impl Sized> {
        Arc::downgrade(&self.shared)
    }

    pub fn stopped(&self) -> bool {
        self.thread.is_none()
    }

    /// Returns when nothing uses the file descriptor any more.
    pub fn stop(&mut self) {
        {
            let mut kept = self.shared.kept();
            kept.stopped = true;
            kept.wake.take();
        }
        self.shared.asked.notify_all();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Shared {
    /// What is kept stays usable whatever happened to a thread that held it.
    fn kept(&self) -> MutexGuard<'_, Kept> {
        self.kept
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn read_all(&self, fd: RawFd, control: &mut UnixStream) {
        let mut buffer = vec![0; CHUNK];
        let end = loop {
            let wait = {
                let kept = self.kept();
                if kept.stopped {
                    break End::Closed;
                }
                kept.drain.as_ref().map(|drain| {
                    drain
                        .quiet_until
                        .min(drain.limit)
                        .saturating_duration_since(Instant::now())
                })
            };
            if wait.is_some_and(|remaining| remaining.is_zero()) {
                break End::Closed;
            }
            match readable(fd, control, wait) {
                Ok(Ready::Output) => {}
                Ok(Ready::Wake) => continue,
                Ok(Ready::Stop) => break End::Closed,
                Err(error) => break End::Failed(error.to_string()),
            }
            // SAFETY: the owner keeps fd open until this thread has ended, and buffer is writable
            // for its full length.
            let mut kept = self.kept();
            let length = unsafe { libc::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
            if length == 0 {
                break End::Closed;
            }
            if length < 0 {
                let error = io::Error::last_os_error();
                match error.kind() {
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => continue,
                    _ if error.raw_os_error() == Some(libc::EIO) => break End::Closed,
                    _ => break End::Failed(error.to_string()),
                }
            }
            kept.add(&buffer[..length as usize]);
            if let Some(drain) = &mut kept.drain {
                drain.quiet_until = Instant::now() + DRAIN_QUIET;
            }
            while let Some(time) = kept.wait(Instant::now()) {
                kept = self
                    .asked
                    .wait_timeout(kept, time)
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .0;
            }
        };
        let mut kept = self.kept();
        drop(kept.drain.take());
        kept.wake.take();
        kept.end = Some(end);
        #[cfg(target_os = "macos")]
        crate::nudge::changed();
    }
}

enum Ready {
    Output,
    Wake,
    Stop,
}

fn readable(fd: RawFd, control: &mut UnixStream, wait: Option<Duration>) -> io::Result<Ready> {
    let mut wanted = [fd, control.as_raw_fd()].map(|fd| libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    });
    // The only finite wait is shorter than DRAIN_LIMIT.
    let timeout = wait.map_or(-1, |duration| duration.as_millis().max(1) as i32);
    // SAFETY: wanted holds as many entries as its length says.
    let ready = unsafe { libc::poll(wanted.as_mut_ptr(), wanted.len() as libc::nfds_t, timeout) };
    if ready < 0 {
        let error = io::Error::last_os_error();
        return if error.kind() == io::ErrorKind::Interrupted {
            Ok(Ready::Wake)
        } else {
            Err(error)
        };
    }
    if wanted[1].revents != 0 {
        return match control.read(&mut [0]) {
            Ok(0) => Ok(Ready::Stop),
            Ok(_) => Ok(Ready::Wake),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => Ok(Ready::Wake),
            Err(error) => Err(error),
        };
    }
    Ok(if ready == 0 {
        Ready::Wake
    } else {
        Ready::Output
    })
}

impl Kept {
    fn new() -> Self {
        Self {
            bytes: VecDeque::new(),
            start: 0,
            taken: 0,
            sent: 0,
            asked: None,
            modes: Modes::default(),
            attention: Attention::new(),
            watch_status: true,
            end: None,
            drain: None,
            wake: None,
            stopped: false,
        }
    }

    fn end(&self) -> u64 {
        self.start + self.bytes.len() as u64
    }

    fn add(&mut self, bytes: &[u8]) {
        #[cfg(target_os = "macos")]
        let before = self.attention.wait_number();
        if self.watch_status {
            self.attention.read(bytes);
        }
        #[cfg(target_os = "macos")]
        if before != self.attention.wait_number() {
            crate::nudge::changed();
        }
        // Room grows with the output, but not to twice of what can ever be there.
        let needed = self.bytes.len() + bytes.len();
        if needed > self.bytes.capacity() {
            let room = (2 * needed).min(UNREAD + CHUNK).max(needed);
            self.bytes.reserve_exact(room - self.bytes.len());
        }
        self.bytes.extend(bytes);
        self.trim();
    }

    /// How long the reader has to wait for the window, if at all.
    fn wait(&self, now: Instant) -> Option<Duration> {
        let since = now.saturating_duration_since(self.asked?);
        let behind = self.drain.is_none() && self.end() - self.taken > AHEAD as u64;
        (behind && !self.stopped)
            .then(|| PATIENCE.checked_sub(since))
            .flatten()
            .filter(|time| !time.is_zero())
    }

    fn take(&mut self, from: u64, now: Instant) -> Result<Packet, Code> {
        if from > self.sent {
            return Err(Code::OutputPosition);
        }
        self.asked = Some(now);
        self.taken = self.taken.max(from);
        self.trim();
        let begin = from.clamp(self.start, self.end());
        let mut bytes = if from < begin {
            self.modes.restore()
        } else {
            Vec::new()
        };
        let offset = (begin - self.start) as usize;
        let length = PACKET.min(self.bytes.len() - offset);
        bytes.extend(self.bytes.range(offset..offset + length));
        let next = begin + length as u64;
        let skipped = begin > self.sent.max(from);
        self.sent = self.sent.max(next);
        let failure = match (length, &self.end) {
            (0, Some(End::Failed(error))) => Some(error.clone()),
            _ => None,
        };
        Ok(Packet {
            next,
            bytes,
            skipped,
            cut: from < begin,
            finished: length == 0 && self.end.is_some(),
            failure,
        })
    }

    fn trim(&mut self) {
        let end = self.end();
        let from = (end.saturating_sub(UNREAD as u64)).max(self.taken.saturating_sub(TAKEN as u64));
        if from <= self.start {
            return;
        }
        // A window that starts here must not get the rest of a control sequence or a character.
        let seam = from + SEAM as u64;
        while let Some(&byte) = self.bytes.front() {
            let whole = self.modes.between() && byte & 0xc0 != 0x80;
            if self.start >= from && (whole || self.start >= seam) {
                break;
            }
            self.modes.read(byte);
            self.bytes.pop_front();
            self.start += 1;
        }
        // The room for a burst is given back after it.
        if self.bytes.capacity() > 4 * self.bytes.len().max(MIB) {
            self.bytes.shrink_to(2 * self.bytes.len());
        }
    }
}

/// The private modes of the terminal, such as bracketed paste and the alternate screen. A program
/// sets them once, so a window that never got that part would send it the wrong input.
#[derive(Default)]
struct Modes {
    /// In the order in which they were last set, because some replace others.
    set: Vec<(u16, bool)>,
    place: Place,
}

#[derive(Default)]
enum Place {
    #[default]
    Text,
    Escape,
    Control(Vec<u8>),
    /// A title, a status or another string of any length.
    Words,
    WordsEscape,
}

impl Modes {
    fn between(&self) -> bool {
        matches!(self.place, Place::Text)
    }

    fn read(&mut self, byte: u8) {
        self.place = match (std::mem::take(&mut self.place), byte) {
            (Place::Words, 0x1b) => Place::WordsEscape,
            (Place::Words, 0x07 | 0x18 | 0x1a) | (Place::WordsEscape, b'\\') => Place::Text,
            (Place::Words, _) => Place::Words,
            (_, 0x1b) => Place::Escape,
            (Place::Escape | Place::WordsEscape, b'[') => Place::Control(Vec::new()),
            (Place::Escape | Place::WordsEscape, b']' | b'P' | b'X' | b'^' | b'_') => Place::Words,
            (Place::Escape | Place::WordsEscape, b'c') => {
                self.set.clear();
                Place::Text
            }
            (Place::Escape, 0x20..=0x2f) => Place::Escape,
            (Place::Control(parameters), b'h' | b'l') => {
                self.switch(&parameters, byte == b'h');
                Place::Text
            }
            (Place::Control(mut parameters), 0x20..=0x3f) if parameters.len() < 64 => {
                parameters.push(byte);
                Place::Control(parameters)
            }
            _ => Place::Text,
        };
    }

    fn switch(&mut self, parameters: &[u8], on: bool) {
        let numbers = std::str::from_utf8(parameters)
            .ok()
            .and_then(|parameters| parameters.strip_prefix('?'));
        for number in numbers.into_iter().flat_map(|numbers| numbers.split(';')) {
            // The cursor saved by 1048 is from a place that is gone.
            if let Some(number) = number.parse().ok().filter(|number| *number != 1048) {
                self.set.retain(|(known, _)| *known != number);
                self.set.push((number, on));
            }
        }
    }

    /// What brings a terminal to these modes. It may have stopped in the middle of a sequence, which
    /// the first character ends, or of colored text. What it shows stays.
    fn restore(&self) -> Vec<u8> {
        let mut bytes = b"\x18\x1b[m".to_vec();
        for (number, on) in &self.set {
            let mode = match (number, on) {
                // Leaving the alternate screen moves the cursor to where it was on entering, so this
                // enters first. Else what comes next is written over what is there.
                (1049, false) => "1049h\x1b[?1049l".to_owned(),
                (number, true) => format!("{number}h"),
                (number, false) => format!("{number}l"),
            };
            bytes.extend(format!("\x1b[?{mode}").bytes());
        }
        bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(length: usize) -> Vec<u8> {
        (0..length).map(|at| b'a' + (at % 26) as u8).collect()
    }

    /// As a window does it: a question from where the last answer ended.
    fn all(kept: &mut Kept, mut from: u64) -> (Vec<u8>, bool, u64) {
        let (mut bytes, mut skipped) = (Vec::new(), false);
        loop {
            let packet = kept.take(from, Instant::now()).unwrap();
            skipped |= packet.skipped;
            if packet.next == from {
                return (bytes, skipped, from);
            }
            bytes.extend(packet.bytes);
            from = packet.next;
        }
    }

    #[test]
    fn reading_cannot_acknowledge_output_that_was_never_sent() {
        let mut kept = Kept::new();
        kept.add(b"seen");
        let first = kept.take(0, Instant::now()).unwrap();
        kept.add(b"unseen");

        assert!(kept.take(first.next + 1, Instant::now()).is_err());
        assert_eq!((kept.sent, kept.taken), (first.next, 0));
        assert_eq!(kept.take(0, Instant::now()).unwrap().bytes, b"seenunseen");
        assert_eq!(
            kept.take(first.next, Instant::now()).unwrap().bytes,
            b"unseen"
        );
    }

    #[test]
    fn a_lost_answer_is_given_again_and_a_new_window_gets_the_recent_output() {
        let mut kept = Kept::new();
        kept.add(b"one ");
        let first = kept.take(0, Instant::now()).unwrap();
        assert_eq!((first.bytes, first.next), (b"one ".to_vec(), 4));
        kept.add(b"two ");
        // The answer never arrived.
        assert_eq!(kept.take(0, Instant::now()).unwrap().bytes, b"one two ");
        let rest = kept.take(4, Instant::now()).unwrap();
        assert_eq!((rest.bytes, rest.next), (b"two ".to_vec(), 8));
        assert!(kept.take(8, Instant::now()).unwrap().bytes.is_empty());

        let output = text(TAKEN * 3);
        kept.add(&output);
        let (bytes, skipped, end) = all(&mut kept, 8);
        assert!(bytes == output && !skipped && end == 8 + output.len() as u64);
        assert_eq!(kept.sent, end);
        // A page that loads again knows no position. What an earlier one had is no loss.
        let (again, skipped, next) = all(&mut kept, 0);
        assert!(!skipped && next == end);
        assert!(again.len() >= TAKEN && again.len() < TAKEN + 2 * PACKET);
        // Behind what ends an unfinished sequence.
        assert!(output.ends_with(&again[4..]));
        // A question from before, or a page that starts over, moves nothing back.
        kept.take(0, Instant::now()).unwrap();
        assert_eq!((kept.sent, kept.taken), (end, end));
    }

    #[test]
    fn output_nobody_takes_is_whole_up_to_the_limit_and_loses_its_oldest_part_beyond_it() {
        let mut kept = Kept::new();
        let output = text(UNREAD);
        output.chunks(1000).for_each(|part| kept.add(part));
        let (bytes, skipped, _) = all(&mut kept, 0);
        assert!(bytes == output && !skipped);

        let mut kept = Kept::new();
        kept.add(b"seen");
        let from = kept.take(0, Instant::now()).unwrap().next;
        for _ in 0..3 {
            output.chunks(1000).for_each(|part| kept.add(part));
            assert!(kept.bytes.len() <= UNREAD && kept.bytes.capacity() < UNREAD + 2 * CHUNK);
        }
        let (bytes, skipped, end) = all(&mut kept, from);
        assert!(skipped && end == 4 + 3 * UNREAD as u64);
        assert!(bytes.len() == UNREAD + 4 && output.ends_with(&bytes[UNREAD / 2..]));
        // Told once, and the room is given back.
        kept.add(b"next");
        let packet = kept.take(end, Instant::now()).unwrap();
        assert!(!packet.skipped && packet.bytes == b"next");
        assert!(kept.bytes.capacity() <= 4 * TAKEN);
    }

    #[test]
    fn output_begins_between_sequences_with_the_modes_that_were_set_before() {
        // The cut falls into each of these, and always leaves the same text behind it.
        for cut in [
            "\x1b[38;5;1",
            "\x1b]0;a long title",
            "\x1b]0;title\x1b",
            "\x1b(",
            "\u{c232}",
        ] {
            let rest = match cut {
                "\x1b[38;5;1" => "2m",
                "\x1b]0;a long title" => " goes on\x07",
                "\x1b]0;title\x1b" => "\\",
                "\x1b(" => "B",
                _ => "",
            };
            let mut kept = Kept::new();
            kept.add(
                b"\x1b[?1000;2004;1h\x1b[?25l\x1b[?1049h\x1b[4h\x1b[?1048h\x1b[?1049l\x1b[?1000h",
            );
            kept.add(cut.as_bytes());
            kept.add(rest.as_bytes());
            let head = kept.end();
            // As much as makes the last byte of `cut` the first one to be dropped.
            let last = (rest.len() + 1).max(2);
            kept.add(&text(UNREAD - last + 1));
            assert_eq!(kept.start, head, "{cut:?}");
            let packet = kept.take(0, Instant::now()).unwrap();
            let modes = b"\x18\x1b[m\x1b[?2004h\x1b[?1h\x1b[?25l\x1b[?1049h\x1b[?1049l\x1b[?1000h";
            assert!(packet.bytes.starts_with(modes), "{cut:?}");
            assert!(packet.bytes[modes.len()..].starts_with(b"abc"), "{cut:?}");
            assert_eq!(
                packet.next,
                head + (packet.bytes.len() - modes.len()) as u64
            );
        }
        // A full reset clears them, and a string that never ends does not take everything with it.
        let mut kept = Kept::new();
        kept.add(b"\x1b[?2004h\x1bc\x1b]0;");
        kept.add(&text(UNREAD));
        assert!(kept.bytes.len() >= UNREAD - SEAM - 8);
        let bytes = kept.take(0, Instant::now()).unwrap().bytes;
        assert!(bytes.starts_with(b"\x18\x1b[m") && bytes[4].is_ascii_lowercase());
    }

    #[test]
    fn a_wait_is_claimed_only_while_the_output_is_followed() {
        use std::io::Write;

        let (mut program, terminal) = UnixStream::pair().unwrap();
        terminal.set_nonblocking(true).unwrap();
        let output = Output::follow(terminal.as_raw_fd()).unwrap();
        let until = |test: &dyn Fn() -> bool| {
            let deadline = Instant::now() + Duration::from_secs(4);
            while !test() {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(2));
            }
        };
        program
            .write_all(b"\x1b]7501;state=blocked:app=codex:kind=question\x07")
            .unwrap();
        until(&|| output.waiting().is_some());
        // Nothing is left to take, and yet it goes on.
        let next = output.take(0, false).unwrap().next;
        assert!(!output.take(next, false).unwrap().finished);
        drop(program);
        until(&|| output.waiting().is_none());
        // Its last words are given before its end.
        let last = output.take(0, false).unwrap();
        assert!(!last.cut && !last.finished && !last.bytes.is_empty());
        assert!(output.take(last.next, false).unwrap().finished);
    }

    #[test]
    fn the_program_waits_only_for_a_window_that_keeps_asking() {
        let mut kept = Kept::new();
        let now = Instant::now();
        let later = |milliseconds| now + Duration::from_millis(milliseconds);
        kept.add(&text(AHEAD + 1));
        assert_eq!(kept.wait(now), None);
        let next = kept.take(0, now).unwrap().next;
        assert_eq!(kept.wait(later(100)), Some(Duration::from_millis(400)));
        assert_eq!(kept.wait(later(500)), None);
        // It took some and asked for more.
        kept.take(next, later(200)).unwrap();
        assert_eq!(kept.wait(later(200)), None);
        kept.add(&text(AHEAD));
        assert!(kept.wait(later(600)).is_some());
        kept.stopped = true;
        assert_eq!(kept.wait(later(600)), None);
    }
}
