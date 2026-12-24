//! Whether Codex is stopped until the user approves something or answers a question.
//!
//! Codex reports this itself with OSC 7501, the terminal program status protocol, in the output
//! of its PTY. Only the fixed state and kind are taken from it. Nothing is inferred from text on
//! the screen, titles, silence or hooks, and nothing is ever written back.

use serde::Serialize;
use std::time::{Duration, Instant, SystemTime};

/// The protocol's limit for a whole sequence. A longer one is dropped.
const MAX_SEQUENCE: usize = 4096;
/// The window reads every PTY several times a second. A state it could not follow for this long
/// may be over, so it is no longer claimed.
const UNREAD: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Permission,
    Question,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Waiting {
    kind: Kind,
    seconds: u64,
}

/// The wall clock counts the time a Mac spends asleep. The other clock does not.
#[derive(Clone, Copy)]
struct Now {
    awake: Instant,
    wall: SystemTime,
}

impl Now {
    fn get() -> Self {
        Self {
            awake: Instant::now(),
            wall: SystemTime::now(),
        }
    }
}

enum Scan {
    Text,
    Escape,
    Command(Vec<u8>),
    /// ESC inside a command, which either ends it or starts another sequence.
    CommandEscape(Vec<u8>),
}

pub struct Attention {
    scan: Scan,
    waiting: Option<(Kind, SystemTime)>,
    read: Instant,
}

impl Attention {
    pub fn new() -> Self {
        Self {
            scan: Scan::Text,
            waiting: None,
            read: Instant::now(),
        }
    }

    /// Takes the next output of the PTY, which may be empty or end in the middle of a sequence.
    pub fn read(&mut self, bytes: &[u8]) {
        self.read_at(bytes, Now::get());
    }

    pub fn waiting(&self) -> Option<Waiting> {
        self.waiting_at(Now::get())
    }

    fn read_at(&mut self, bytes: &[u8], now: Now) {
        self.read = now.awake;
        for &byte in bytes {
            self.scan = match (std::mem::replace(&mut self.scan, Scan::Text), byte) {
                (Scan::Command(command), 0x07) | (Scan::CommandEscape(command), b'\\') => {
                    self.report(&command, now);
                    Scan::Text
                }
                (Scan::Command(command), 0x1b) => Scan::CommandEscape(command),
                (Scan::Escape | Scan::CommandEscape(_), b']') => Scan::Command(Vec::new()),
                (Scan::Escape | Scan::CommandEscape(_), b'c') => {
                    // A full terminal reset removes every status.
                    self.waiting = None;
                    Scan::Text
                }
                (_, 0x1b) => Scan::Escape,
                (Scan::Command(mut command), byte)
                    if byte >= 0x20 && command.len() < MAX_SEQUENCE =>
                {
                    command.push(byte);
                    Scan::Command(command)
                }
                _ => Scan::Text,
            };
        }
    }

    fn report(&mut self, command: &[u8], now: Now) {
        let Some(pairs) = std::str::from_utf8(command)
            .ok()
            .and_then(|command| command.strip_prefix("7501;"))
        else {
            return;
        };
        let (mut state, mut kind, mut app) = ("", "", "");
        for (key, value) in pairs.split(':').filter_map(|pair| pair.split_once('=')) {
            match key.trim() {
                "state" => state = value.trim(),
                "kind" => kind = value.trim(),
                "app" => app = value.trim(),
                // A part of the program, such as a dialog before the session has started.
                "id" => return,
                _ => {}
            }
        }
        let kind = match (state, app, kind) {
            ("blocked", "codex", "permission") => Some(Kind::Permission),
            ("blocked", "codex", "question") => Some(Kind::Question),
            // Every report replaces the one before, also with a reason that is not supported.
            ("blocked" | "idle" | "working" | "done" | "error" | "clear", ..) => None,
            _ => return,
        };
        self.waiting = kind.map(|kind| match self.waiting {
            Some((same, since)) if same == kind => (kind, since),
            _ => (kind, now.wall),
        });
    }

    fn waiting_at(&self, now: Now) -> Option<Waiting> {
        let (kind, since) = self.waiting?;
        let followed = now.awake.saturating_duration_since(self.read) < UNREAD;
        followed.then(|| Waiting {
            kind,
            seconds: now.wall.duration_since(since).unwrap_or_default().as_secs(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const APPROVAL: &str = "\x1b]7501;state=blocked:app=codex:kind=permission\x1b\\";
    const QUESTION: &str = "\x1b]7501;state=blocked:app=codex:kind=question\x1b\\";

    fn after(output: &[&str]) -> Option<Kind> {
        let mut attention = Attention::new();
        for bytes in output {
            attention.read(bytes.as_bytes());
        }
        attention.waiting().map(|waiting| waiting.kind)
    }

    #[test]
    fn only_an_approval_or_a_question_of_the_session_is_a_wait() {
        assert_eq!(after(&[APPROVAL]), Some(Kind::Permission));
        assert_eq!(after(&[QUESTION]), Some(Kind::Question));
        assert_eq!(
            after(&[
                "\x1b]7501; state = blocked : future=1 : app=codex:nonsense:kind=question\x07"
            ]),
            Some(Kind::Question)
        );
        for other in [
            "",
            "Allow command? hunter2 (y/n)",
            "7501;state=blocked:app=codex:kind=permission",
            "\x1b]0;[ ! ] Action Required | hunter2\x07",
            "\x1b]7501;state=idle:app=codex\x1b\\",
            "\x1b]7501;state=blocked:app=codex\x1b\\",
            "\x1b]7501;state=blocked:app=codex:kind=auth\x1b\\",
            "\x1b]7501;state=blocked:app=codex:kind=hunter2\x1b\\",
            "\x1b]7501;state=blocked:app=other:kind=permission\x1b\\",
            "\x1b]7501;state=blocked:kind=permission\x1b\\",
            "\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/hooks\x1b\\",
            "\x1b]75010;state=blocked:app=codex:kind=permission\x1b\\",
        ] {
            assert_eq!(after(&[other]), None, "{other:?}");
        }
    }

    #[test]
    fn every_other_state_ends_a_wait_and_unknown_reports_change_nothing() {
        for state in ["idle", "working", "done", "error", "clear"] {
            let report = format!("\x1b]7501;state={state}:app=codex\x1b\\");
            assert_eq!(after(&[APPROVAL, &report]), None, "{state}");
            assert_eq!(after(&[&report, APPROVAL]), Some(Kind::Permission));
        }
        assert_eq!(after(&[APPROVAL, QUESTION]), Some(Kind::Question));
        assert_eq!(after(&[APPROVAL, "\x1bc"]), None);
        assert_eq!(
            after(&[
                APPROVAL,
                "\x1b]7501;state=blocked:app=codex:kind=auth\x1b\\"
            ]),
            None
        );
        for ignored in [
            "\x1b]7501;state=dreaming:app=codex\x1b\\",
            "\x1b]7501;app=codex\x1b\\",
            "\x1b]7501;state=clear:id=startup/trust\x1b\\",
            "\x1b]0;idle\x07",
            "text",
        ] {
            assert_eq!(after(&[APPROVAL, ignored]), Some(Kind::Permission));
        }
    }

    #[test]
    fn a_report_may_arrive_in_pieces_but_never_half_or_too_long() {
        let output = format!("a\x1b[1m{APPROVAL}b");
        for cut in 0..output.len() {
            let (first, second) = output.split_at(cut);
            assert_eq!(after(&[first, "", second]), Some(Kind::Permission), "{cut}");
        }
        let unfinished = &APPROVAL[..APPROVAL.len() - 2];
        assert_eq!(after(&[unfinished]), None);
        assert_eq!(after(&[unfinished, "\x1b[2J text \x07"]), None);
        assert_eq!(after(&[unfinished, "\n\x07"]), None);
        assert_eq!(after(&[unfinished, QUESTION]), Some(Kind::Question));
        let long = format!("{unfinished}:msg={}\x07", "a".repeat(MAX_SEQUENCE));
        assert_eq!(after(&[&long]), None);
        assert_eq!(after(&[&long, APPROVAL]), Some(Kind::Permission));
    }

    #[test]
    fn a_wait_counts_from_its_first_report_and_expires_when_it_cannot_be_followed() {
        let start = Now::get();
        let later = |seconds| Now {
            awake: start.awake + Duration::from_secs(seconds),
            wall: start.wall + Duration::from_secs(seconds),
        };
        let mut attention = Attention::new();
        let mut see = |output: &str, seconds| {
            attention.read_at(output.as_bytes(), later(seconds));
            attention.waiting_at(later(seconds))
        };
        let waiting = |kind, seconds| Some(Waiting { kind, seconds });
        assert_eq!(see(APPROVAL, 0), waiting(Kind::Permission, 0));
        assert_eq!(see(APPROVAL, 70), waiting(Kind::Permission, 70));
        assert_eq!(see("", 90_000), waiting(Kind::Permission, 90_000));
        assert_eq!(see(QUESTION, 90_010), waiting(Kind::Question, 0));
        assert_eq!(
            attention.waiting_at(later(90_019)),
            waiting(Kind::Question, 9)
        );
        assert_eq!(attention.waiting_at(later(90_020)), None);
        // Reading goes on, for example after the window was reloaded.
        attention.read_at(b"", later(90_030));
        assert_eq!(
            attention.waiting_at(later(90_030)),
            waiting(Kind::Question, 20)
        );
        assert_eq!(
            serde_json::to_string(&attention.waiting_at(later(90_030))).unwrap(),
            r#"{"kind":"question","seconds":20}"#
        );
    }
}
