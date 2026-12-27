//! Whether Codex is stopped until the user approves something or answers a question.
//!
//! Codex reports this itself with OSC 7501, the terminal program status protocol, in the output
//! of its PTY. Only the fixed state and kind are taken from it. Nothing is inferred from text on
//! the screen, titles, silence or hooks, and nothing is ever written back.

use serde::Serialize;
use std::{
    collections::HashSet,
    sync::atomic::{AtomicU64, Ordering},
    time::SystemTime,
};

/// The protocol's limit for a whole sequence. A longer one is dropped.
const MAX_SEQUENCE: usize = 4096;
/// Counts the waits of all sessions, so a number belongs to one wait of one session and a later wait
/// always has a greater one.
static WAITS: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Permission,
    Question,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Composer {
    Unknown,
    Idle,
    Working,
    Waiting,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Waiting {
    number: u64,
    kind: Kind,
    seconds: u64,
}

#[cfg(test)]
impl Waiting {
    pub fn number(self) -> u64 {
        self.number
    }
}

enum Scan {
    Text,
    Escape,
    Command(Vec<u8>),
    /// ESC inside a command, which either ends it or starts another sequence.
    CommandEscape(Vec<u8>),
    Csi,
    Mode(Vec<u8>),
}

pub struct Attention {
    news: Option<crate::forest_news::Reporter>,
    scan: Scan,
    /// The wall clock counts the time a Mac spends asleep.
    waiting: Option<(u64, Kind, SystemTime)>,
    ended_wait: Option<u64>,
    /// Whether the session itself has reported anything. It does once it can take a request.
    ready: bool,
    /// When it first worked on a request.
    worked: Option<SystemTime>,
    composer: Composer,
    bracketed_paste: bool,
    drawing: bool,
    cursor: bool,
    secondary: HashSet<String>,
    too_many_secondary: bool,
}

impl Attention {
    pub fn new() -> Self {
        Self {
            news: None,
            scan: Scan::Text,
            waiting: None,
            ended_wait: None,
            ready: false,
            worked: None,
            composer: Composer::Unknown,
            bracketed_paste: false,
            drawing: false,
            cursor: true,
            secondary: HashSet::new(),
            too_many_secondary: false,
        }
    }

    pub fn follow_news(&mut self, news: Option<crate::forest_news::Reporter>) {
        self.news = news;
    }

    pub fn ready(&self) -> bool {
        self.ready
    }

    pub fn worked(&self) -> Option<SystemTime> {
        self.worked
    }

    /// Takes the next output of the PTY, which may be empty or end in the middle of a sequence.
    pub fn read(&mut self, bytes: &[u8]) {
        self.read_at(bytes, SystemTime::now());
    }

    pub fn waiting(&self) -> Option<Waiting> {
        self.waiting_at(SystemTime::now())
    }

    pub fn ended_wait(&self) -> Option<u64> {
        self.ended_wait
    }

    pub fn composer(&self) -> (Composer, bool) {
        let status = if self.secondary.is_empty() && !self.too_many_secondary {
            self.composer
        } else {
            Composer::Waiting
        };
        (status, self.bracketed_paste && !self.drawing && self.cursor)
    }

    #[cfg(target_os = "macos")]
    pub fn wait_number(&self) -> Option<u64> {
        self.waiting.map(|(number, _, _)| number)
    }

    fn read_at(&mut self, bytes: &[u8], now: SystemTime) {
        for &byte in bytes {
            self.scan = match (std::mem::replace(&mut self.scan, Scan::Text), byte) {
                (Scan::Command(command), 0x07) | (Scan::CommandEscape(command), b'\\') => {
                    self.report(&command, now);
                    Scan::Text
                }
                (Scan::Command(command), 0x1b) => Scan::CommandEscape(command),
                (Scan::Escape | Scan::CommandEscape(_), b']') => Scan::Command(Vec::new()),
                (Scan::Escape, b'[') => Scan::Csi,
                (Scan::Csi, b'?') => Scan::Mode(Vec::new()),
                (Scan::Mode(params), b'h' | b'l') => {
                    let on = byte == b'h';
                    for mode in params.split(|&byte| byte == b';') {
                        match mode {
                            b"25" => self.cursor = on,
                            b"2004" => self.bracketed_paste = on,
                            b"2026" => self.drawing = on,
                            _ => {}
                        }
                    }
                    Scan::Text
                }
                (Scan::Mode(mut params), 0x20..=0x3f) if params.len() < 64 => {
                    params.push(byte);
                    Scan::Mode(params)
                }
                (Scan::Escape | Scan::CommandEscape(_), b'c') => {
                    // A full terminal reset removes every status.
                    if let Some((number, ..)) = self.waiting.take() {
                        self.ended_wait = Some(number);
                    }
                    self.composer = Composer::Unknown;
                    self.bracketed_paste = false;
                    self.drawing = false;
                    self.cursor = true;
                    self.secondary.clear();
                    self.too_many_secondary = false;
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

    fn report(&mut self, command: &[u8], now: SystemTime) {
        let Some(pairs) = std::str::from_utf8(command)
            .ok()
            .and_then(|command| command.strip_prefix("7501;"))
        else {
            return;
        };
        let (mut state, mut kind, mut app, mut child) = ("", "", "", None);
        for (key, value) in pairs.split(':').filter_map(|pair| pair.split_once('=')) {
            match key.trim() {
                "state" => state = value.trim(),
                "kind" => kind = value.trim(),
                "app" => app = value.trim(),
                // A part of the program, such as a dialog before the session has started.
                "id" => child = Some(value.trim()),
                _ => {}
            }
        }
        if let Some(id) = child {
            // Startup and secondary prompts can have their own status. A root report does not
            // prove those have closed, so remember each active status independently.
            match state {
                "blocked" | "working" if self.secondary.len() < 64 => {
                    self.secondary.insert(id.to_owned());
                }
                "blocked" | "working" => self.too_many_secondary = true,
                "idle" | "done" | "error" | "clear" => {
                    self.secondary.remove(id);
                }
                _ => {}
            }
            return;
        }
        let kind = match (state, app, kind) {
            ("blocked", "codex", "permission") => Some(Kind::Permission),
            ("blocked", "codex", "question") => Some(Kind::Question),
            // Every report replaces the one before, also with a reason that is not supported.
            ("blocked" | "idle" | "working" | "done" | "error" | "clear", ..) => None,
            _ => return,
        };
        if app == "codex" {
            self.ready = true;
            self.composer = match state {
                "idle" | "done" => Composer::Idle,
                "working" => Composer::Working,
                "blocked" => Composer::Waiting,
                _ => Composer::Unknown,
            };
            if state == "working" {
                self.worked.get_or_insert(now);
            }
        } else {
            self.composer = Composer::Unknown;
        }
        let before = self.waiting;
        self.waiting = kind.map(|kind| match self.waiting {
            Some(same) if same.1 == kind => same,
            _ => {
                if let Some(news) = &self.news {
                    use crate::forest_news::Kind as News;
                    news.note(match kind {
                        Kind::Permission => News::Permission,
                        Kind::Question => News::Question,
                    });
                }
                (WAITS.fetch_add(1, Ordering::Relaxed) + 1, kind, now)
            }
        });
        if let Some((number, ..)) = before {
            if self.waiting.is_none_or(|(next, ..)| next != number) {
                self.ended_wait = Some(number);
            }
        }
    }

    fn waiting_at(&self, now: SystemTime) -> Option<Waiting> {
        self.waiting.map(|(number, kind, since)| Waiting {
            number,
            kind,
            seconds: now.duration_since(since).unwrap_or_default().as_secs(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    const APPROVAL: &str = "\x1b]7501;state=blocked:app=codex:kind=permission\x1b\\";
    const QUESTION: &str = "\x1b]7501;state=blocked:app=codex:kind=question\x1b\\";

    #[test]
    fn a_composer_needs_complete_terminal_modes_and_no_secondary_wait() {
        let mut attention = Attention::new();
        attention.read(b"\x1b[?2004h\x1b]7501;state=idle:app=codex\x07");
        assert_eq!(attention.composer(), (Composer::Idle, true));
        attention.read(b"\x1b[?25;2026h\x1b[?25l");
        assert_eq!(attention.composer(), (Composer::Idle, false));
        attention
            .read(b"\x1b[?25h\x1b[?2026l\x1b]7501;state=blocked:app=codex:id=startup/hooks\x07");
        assert_eq!(attention.composer(), (Composer::Waiting, true));
        attention.read(
            b"\x1b]7501;state=clear:id=startup/hooks\x07\x1b]7501;state=working:app=codex\x07",
        );
        assert_eq!(attention.composer(), (Composer::Working, true));
        attention.read(b"\x1bc");
        assert_eq!(attention.composer(), (Composer::Unknown, false));
    }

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
    fn a_wait_counts_from_its_first_report_however_quiet_it_is() {
        let start = SystemTime::now();
        let later = |seconds| start + Duration::from_secs(seconds);
        let mut attention = Attention::new();
        let mut see = |output: &str, seconds| {
            attention.read_at(output.as_bytes(), later(seconds));
            attention.waiting_at(later(seconds))
        };
        let first = see(APPROVAL, 0).unwrap().number;
        let waiting = |kind, seconds| {
            Some(Waiting {
                number: first,
                kind,
                seconds,
            })
        };
        assert_eq!(see(APPROVAL, 70), waiting(Kind::Permission, 70));
        assert_eq!(see("text", 90_000), waiting(Kind::Permission, 90_000));
        let second = see(QUESTION, 90_010).unwrap().number;
        assert!(second > first);
        let waiting = |kind, seconds| {
            Some(Waiting {
                number: second,
                kind,
                seconds,
            })
        };
        assert_eq!(
            attention.waiting_at(later(90_019)),
            waiting(Kind::Question, 9)
        );
        assert_eq!(
            attention.waiting_at(later(90_030)),
            waiting(Kind::Question, 20)
        );
        assert_eq!(
            serde_json::to_string(&attention.waiting_at(later(90_030))).unwrap(),
            format!(r#"{{"number":{second},"kind":"question","seconds":20}}"#)
        );
    }

    #[test]
    fn a_wait_has_one_number_and_the_next_one_a_greater_number_in_any_session() {
        let (mut one, mut other) = (Attention::new(), Attention::new());
        let number = |attention: &mut Attention, output: &str| {
            attention.read(output.as_bytes());
            attention.waiting().unwrap().number
        };
        let first = number(&mut one, APPROVAL);
        let elsewhere = number(&mut other, APPROVAL);
        assert_eq!(number(&mut one, &format!("text{APPROVAL}")), first);
        // Answered and asked again, all within one read.
        let released = format!("\x1b]7501;state=working:app=codex\x1b\\{APPROVAL}");
        let second = number(&mut one, &released);
        let third = number(&mut one, QUESTION);
        assert!(first < elsewhere && elsewhere < second && second < third);
    }
}
