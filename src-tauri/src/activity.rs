//! Tracks what a resident is doing from the activity messages of its PTY session.
//!
//! The hook process sends fixed names and numbers to the session's socket. This includes the
//! conversation ID and the path of its record file, and carries no request text, command, or
//! terminal output.

use crate::{
    conversation::{Follower, Talk, Thread},
    signal_pipe,
    tokens::{self, Meter},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    io,
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

// A tool message can hold two conversation ids and a turn timestamp.
/// The most a Unix datagram carries on macOS.
pub(crate) const MAX_SIGNAL: usize = 2048;
/// A finished tool stays named briefly, because most tools end before anyone could read it.
const LINGER: Duration = Duration::from_secs(5);
/// Codex sends nothing when a turn ends in an error, so silence ends what is shown.
const QUIET: Duration = Duration::from_secs(3 * 60);
const QUIET_TOOL: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    Test,
    Build,
    Install,
    Git,
    Read,
    Edit,
    Command,
    Plan,
    Delegate,
    External,
    Tool,
}

/// Turns and tools are told apart by a hash, not by the text Codex sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "event", deny_unknown_fields)]
pub(crate) enum Signal {
    Prompt { turn: u64 },
    Tool { turn: u64, id: u64, step: Step },
    ToolDone { turn: u64, id: u64 },
    Stop { turn: u64 },
    Interrupt { turn: u64 },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Message {
    pub signal: Signal,
    pub start_ms: Option<u64>,
    pub talk: Option<Talk>,
    /// The record file of the conversation, for its usage numbers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<String>,
}

/// The one value the window receives. It has a fixed sentence for each.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Report {
    /// No event so far, for example because the hooks are not trusted.
    None,
    /// A request was sent and no tool has been used for it yet.
    Request,
    /// The turn goes on between tools.
    Working,
    Done,
    Interrupted,
    Error,
    /// The turn never ended, but nothing was heard for too long.
    Quiet,
    /// A tool of this kind is in use, or was a moment ago.
    #[serde(untagged)]
    Using(Step),
}

struct Tool {
    id: u64,
    step: Step,
    ended: Option<Instant>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Turn {
    id: u64,
    thread: Option<Thread>,
}

struct Tracker {
    turn: Option<Turn>,
    start_ms: Option<u64>,
    ambiguous: bool,
    /// Whether work or completion was received before the prompt hook.
    awaiting_prompt: bool,
    /// Turns that were replaced or interrupted. Nothing that arrives late can bring them back.
    past: HashSet<Turn>,
    state: Report,
    tool: Option<Tool>,
    seen: Instant,
    prompt: Option<(Talk, Instant, Option<u64>)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Receipt {
    Ignored,
    Current,
    Uncertain,
}

impl Tracker {
    fn new(now: Instant) -> Self {
        Self {
            turn: None,
            start_ms: None,
            ambiguous: false,
            awaiting_prompt: false,
            past: HashSet::new(),
            state: Report::None,
            tool: None,
            seen: now,
            prompt: None,
        }
    }

    fn apply(&mut self, message: Message, now: Instant) -> Receipt {
        let Message {
            signal,
            start_ms,
            talk,
            record: _,
        } = message;
        let (Signal::Prompt { turn }
        | Signal::Tool { turn, .. }
        | Signal::ToolDone { turn, .. }
        | Signal::Stop { turn }
        | Signal::Interrupt { turn }) = signal;
        let thread = talk.map(|talk| talk.thread);
        let turn = Turn { id: turn, thread };
        let current_thread = self.turn.and_then(|current| current.thread);
        let order = start_ms
            .zip(self.start_ms)
            .map(|(new, last)| new.cmp(&last));
        use std::cmp::Ordering::{Equal, Greater, Less};
        if self.past.contains(&turn)
            || order == Some(Less)
            || self.ambiguous && order != Some(Greater)
        {
            return Receipt::Ignored;
        }

        let new_turn = Some(turn) != self.turn;
        let unnamed = new_turn && thread.is_none() && current_thread.is_some();
        if new_turn {
            let ended = matches!(self.state, Report::Done | Report::Interrupted);
            let ordered = start_ms.is_some() && (self.turn.is_none() || order == Some(Greater));
            match signal {
                Signal::Prompt { .. } => {}
                Signal::Tool { .. } if ended || ordered => {}
                Signal::ToolDone { .. } | Signal::Stop { .. } | Signal::Interrupt { .. }
                    if ordered || thread.is_some() => {}
                _ => return Receipt::Ignored,
            }
            // UUIDv7's remaining bits cannot order different turns in the same millisecond.
            // Only a strictly later timestamp can resolve a tie. Opaque ids give no such bound.
            if self.turn.is_some() && thread != current_thread && order != Some(Greater) {
                self.ambiguous = true;
                self.start_ms = start_ms.filter(|_| order == Some(Equal));
                self.state = Report::None;
                self.tool = None;
                return Receipt::Uncertain;
            }
            if let Some(previous) = self.turn {
                self.past.insert(previous);
            }
            self.ambiguous = false;
            self.turn = Some(turn);
            self.start_ms = start_ms;
            self.awaiting_prompt = !matches!(signal, Signal::Prompt { .. });
            self.tool = None;
            self.prompt = None;
        } else if matches!(signal, Signal::Prompt { .. }) && self.awaiting_prompt {
            self.awaiting_prompt = false;
            self.prompt = talk.map(|talk| (talk, now, start_ms));
            return Receipt::Current;
        }
        match signal {
            Signal::Prompt { .. } => {
                self.state = Report::Request;
                self.tool = None;
                self.prompt = talk.map(|talk| (talk, now, start_ms));
            }
            Signal::Tool { id, step, .. } => {
                self.state = Report::Working;
                self.tool = Some(Tool {
                    id,
                    step,
                    ended: None,
                });
            }
            Signal::ToolDone { id, .. } => {
                if new_turn {
                    self.state = Report::Working;
                }
                if let Some(tool) = self.tool.as_mut().filter(|tool| tool.id == id) {
                    tool.ended = Some(now);
                }
            }
            Signal::Stop { .. } => {
                self.state = Report::Done;
                self.tool = None;
            }
            Signal::Interrupt { .. } => {
                self.state = Report::Interrupted;
                self.tool = None;
                self.past.insert(turn);
            }
        }
        self.seen = now;
        if unnamed {
            Receipt::Uncertain
        } else {
            Receipt::Current
        }
    }

    fn news(&self, receipt: Receipt, last: &mut Option<Turn>) -> Option<crate::forest_news::Kind> {
        use crate::forest_news::Kind;
        if receipt != Receipt::Current || self.turn == *last {
            return None;
        }
        let kind = match self.state {
            Report::Done => Kind::Finished,
            Report::Interrupted => Kind::Interrupted,
            _ => return None,
        };
        *last = self.turn;
        Some(kind)
    }

    fn report(&self, now: Instant) -> Report {
        if !matches!(self.state, Report::Request | Report::Working) {
            return self.state;
        }
        let since = |time| now.saturating_duration_since(time);
        let running = self.tool.as_ref().is_some_and(|tool| tool.ended.is_none());
        if since(self.seen) >= if running { QUIET_TOOL } else { QUIET } {
            return Report::Quiet;
        }
        match &self.tool {
            Some(tool) if tool.ended.is_none_or(|ended| since(ended) < LINGER) => {
                Report::Using(tool.step)
            }
            _ => self.state,
        }
    }
}

/// Listens for one PTY. Another PTY has another socket, so signals cannot mix.
pub struct Activity {
    pub(crate) meter: Meter,
    tracker: Arc<Mutex<Tracker>>,
    address: PathBuf,
    worked: Arc<std::sync::atomic::AtomicBool>,
    finish: mpsc::Sender<Finished>,
    thread: thread::JoinHandle<()>,
}

struct Finished {
    until: Instant,
    _tracker: Arc<Mutex<Tracker>>,
    follower: Option<Follower>,
    worked: bool,
}

impl Activity {
    /// `heard` is told which conversation is current, or that its order cannot be determined.
    #[cfg(test)]
    pub fn listen(
        heard: impl Fn(Option<Talk>, Option<u64>) + Send + 'static,
        worked: impl Fn() + Send + 'static,
    ) -> io::Result<Self> {
        Self::listen_with_news(None, heard, worked)
    }

    pub fn listen_with_news(
        news: Option<crate::forest_news::Reporter>,
        heard: impl Fn(Option<Talk>, Option<u64>) + Send + 'static,
        worked: impl Fn() + Send + 'static,
    ) -> io::Result<Self> {
        use std::sync::atomic::Ordering::Relaxed;
        let (address, mut receiver) = signal_pipe::listen()?;
        const POLL: Duration = Duration::from_millis(500);
        let tracker = Arc::new(Mutex::new(Tracker::new(Instant::now())));
        let shared = Arc::downgrade(&tracker);
        let work = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reported = work.clone();
        let meter = Meter::new(tokens::Tool::Codex);
        let told = meter.clone();
        let (finish, finishing) = mpsc::channel::<Finished>();
        let thread = thread::Builder::new()
            .name("codex-activity".into())
            .spawn(move || {
                let mut buffer = [0; MAX_SIGNAL];
                let mut finished: Option<Finished> = None;
                let mut draining = None;
                let mut last_news = None;
                while shared.strong_count() > 0 {
                    if finished.is_none() {
                        finished = finishing.try_recv().ok();
                    }
                    if let Some(finished) = &finished {
                        // A hook can spend the whole grace period in the callback while
                        // a newer observation is already queued in the socket.
                        if draining.is_none() && Instant::now() >= finished.until {
                            draining = Some(64);
                        }
                        if let Some(remaining) = draining.as_mut() {
                            if *remaining == 0 {
                                if let Some(follower) = &finished.follower {
                                    follower.unsure();
                                }
                                return;
                            }
                            *remaining -= 1;
                        }
                    }
                    if finished.is_none() && reported.swap(false, Relaxed) {
                        worked();
                    }
                    let wait = if draining.is_some() {
                        Duration::ZERO
                    } else {
                        POLL
                    };
                    let length = match receiver.recv(&mut buffer, wait) {
                        Ok(length) => length,
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error) => {
                            if let (Some(_), Some(finished)) = (draining, &finished) {
                                if error.kind() != io::ErrorKind::WouldBlock {
                                    if let Some(follower) = &finished.follower {
                                        follower.unsure();
                                    }
                                } else if finished.worked {
                                    worked();
                                }
                                return;
                            }
                            continue;
                        }
                    };
                    let Some(tracker) = shared.upgrade() else {
                        return;
                    };
                    let Ok(message) = serde_json::from_slice::<Message>(&buffer[..length]) else {
                        continue;
                    };
                    let talk = message.talk;
                    let record = message.record.clone();
                    let start_ms = message.start_ms;
                    match tracker.lock().map(|mut tracker| {
                        let receipt = tracker.apply(message, Instant::now());
                        if let Some(news) = &news {
                            if let Some(kind) = tracker.news(receipt, &mut last_news) {
                                news.note(kind);
                            }
                        }
                        receipt
                    }) {
                        Ok(Receipt::Current) if talk.is_some() => {
                            if let (Some(talk), Some(record)) = (talk, &record) {
                                // A hook names no record for a side chat, which leaves the main one in place.
                                told.follow(&talk.thread.to_string(), Some(record));
                            }
                            heard(talk, start_ms)
                        }
                        Ok(Receipt::Uncertain) => heard(None, None),
                        _ => {}
                    };
                }
            })?;
        Ok(Self {
            meter,
            tracker,
            address,
            worked: work,
            finish,
            thread,
        })
    }

    pub fn worked(&self) {
        self.worked
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn finish(self, follower: Option<Follower>, worked: bool) -> thread::JoinHandle<()> {
        self.finish_at(
            Instant::now() + Duration::from_millis(500),
            follower,
            worked,
        )
    }

    fn finish_at(
        self,
        until: Instant,
        follower: Option<Follower>,
        worked: bool,
    ) -> thread::JoinHandle<()> {
        // Let the socket's own thread receive hooks already in transit. No
        // window polling or new thread is needed to release the final resources.
        let sent = self.finish.send(Finished {
            until,
            _tracker: self.tracker,
            follower,
            worked,
        });
        match sent {
            Ok(()) => self.thread,
            Err(finish) => thread::spawn(move || {
                let _ = self.thread.join();
                if let Some(follower) = &finish.0.follower {
                    follower.unsure();
                }
            }),
        }
    }

    pub fn socket_path(&self) -> PathBuf {
        self.address.clone()
    }

    pub fn report(&self) -> Option<Report> {
        let tracker = self.tracker.lock().ok()?;
        Some(tracker.report(Instant::now()))
    }

    pub fn review_target(&self) -> Option<(Talk, Instant, Option<u64>)> {
        let tracker = self.tracker.lock().ok()?;
        (!tracker.ambiguous).then_some(tracker.prompt).flatten()
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::codex::hook::{forward, step, Event};
    use serde_json::json;
    use std::path::Path;

    #[test]
    fn tools_are_named_by_kind_only() {
        for (command, expected) in [
            ("npm test", Step::Test),
            (
                "cd app && CI=1 npm run test:unit -- --watch=false",
                Step::Test,
            ),
            ("bash -lc 'cargo test --locked'", Step::Test),
            ("node --test tests/*.mjs", Step::Test),
            ("npm run build", Step::Build),
            ("npx tsc --noEmit", Step::Build),
            ("npm ci", Step::Install),
            ("git diff --stat", Step::Git),
            ("rg -n 'a; cargo test' src | head -5", Step::Read),
            ("sed -n 1,20p a.ts", Step::Read),
            ("sed -i '' s/a/b/ a.ts", Step::Command),
            ("cat > a <<EOF\ncargo test\nEOF", Step::Command),
            (
                "curl -H 'Authorization: x' https://a.example",
                Step::Command,
            ),
            ("", Step::Command),
        ] {
            assert_eq!(
                step("Bash", &json!({ "command": command })),
                expected,
                "{command}"
            );
        }
        assert_eq!(step("apply_patch", &json!({})), Step::Edit);
        assert_eq!(step("mcp__secret__name", &json!({})), Step::External);
        assert_eq!(step("something_new", &json!(null)), Step::Tool);
    }

    /// Delivers a hook event the way the hook process does.
    pub fn deliver(socket: &Path, event: serde_json::Value) {
        forward(&mut event.to_string().as_bytes(), socket);
    }

    pub fn event(name: &str, turn: &str, tool: &str, command: &str) -> serde_json::Value {
        json!({
            "hook_event_name": name, "session_id": "s", "turn_id": turn, "prompt": command,
            "tool_name": "Bash", "tool_use_id": tool, "tool_input": { "command": command },
        })
    }

    fn follow(tracker: &mut Tracker, now: Instant, event: serde_json::Value) {
        if let Some(signal) = serde_json::from_value::<Event>(event).unwrap().signal() {
            tracker.apply(
                Message {
                    signal,
                    start_ms: None,
                    talk: None,
                    record: None,
                },
                now,
            );
        }
    }

    #[test]
    fn what_is_shown_follows_the_turn_and_ends_with_it() {
        let now = Instant::now();
        let mut tracker = Tracker::new(now);
        let t = &mut tracker;
        let mut see = |name: &str, turn: &str, tool: &str, command: &str| {
            follow(t, now, event(name, turn, tool, command));
            t.report(now)
        };
        assert_eq!(see("PreToolUse", "1", "a", "npm test"), Report::None);
        assert_eq!(see("UserPromptSubmit", "1", "", "hunter2"), Report::Request);
        assert_eq!(
            see("PreToolUse", "1", "a", "npm test"),
            Report::Using(Step::Test)
        );
        assert_eq!(
            see("PreToolUse", "1", "b", "rg x"),
            Report::Using(Step::Read)
        );
        assert_eq!(see("Stop", "1", "", ""), Report::Done);
        assert_eq!(see("UserPromptSubmit", "2", "", ""), Report::Request);
        assert_eq!(see("PreToolUse", "1", "late", "npm test"), Report::Request);
        assert_eq!(see("Stop", "1", "", ""), Report::Request);
        assert_eq!(
            see("PreToolUse", "2", "c", "npm test"),
            Report::Using(Step::Test)
        );
        assert_eq!(see("Interrupt", "2", "", ""), Report::Interrupted);

        let mut helper = event("PreToolUse", "3", "h", "npm test");
        helper["agent_id"] = json!("x");
        follow(t, now, event("UserPromptSubmit", "3", "", ""));
        follow(t, now, helper);
        assert_eq!(t.report(now), Report::Request);
    }

    #[test]
    fn news_uses_each_accepted_turn_once_and_drops_reordered_signals() {
        use crate::forest_news::Kind;
        let now = Instant::now();
        let mut tracker = Tracker::new(now);
        let mut last = None;
        let mut apply = |signal, start_ms| {
            let receipt = tracker.apply(
                Message {
                    signal,
                    start_ms: Some(start_ms),
                    talk: None,
                    record: None,
                },
                now,
            );
            let kind = tracker.news(receipt, &mut last);
            (kind, tracker.report(now))
        };
        assert!(matches!(
            apply(Signal::Prompt { turn: 1 }, 100),
            (None, Report::Request)
        ));
        assert!(matches!(
            apply(Signal::Stop { turn: 1 }, 100),
            (Some(Kind::Finished), Report::Done)
        ));
        assert!(matches!(
            apply(Signal::Stop { turn: 1 }, 100),
            (None, Report::Done)
        ));
        assert!(matches!(
            apply(
                Signal::Tool {
                    turn: 1,
                    id: 4,
                    step: Step::Read
                },
                100
            ),
            (None, Report::Using(Step::Read))
        ));
        assert!(matches!(
            apply(Signal::Prompt { turn: 2 }, 200),
            (None, Report::Request)
        ));
        assert!(matches!(
            apply(Signal::Stop { turn: 1 }, 100),
            (None, Report::Request)
        ));
        assert!(matches!(
            apply(Signal::Interrupt { turn: 2 }, 200),
            (Some(Kind::Interrupted), Report::Interrupted)
        ));
        assert!(matches!(
            apply(Signal::Stop { turn: 2 }, 200),
            (None, Report::Interrupted)
        ));
    }

    #[test]
    fn only_the_stop_of_the_current_turn_means_a_finished_answer() {
        let now = Instant::now();
        let mut tracker = Tracker::new(now);
        let mut see = |name: &str, turn: &str| {
            follow(&mut tracker, now, event(name, turn, "a", "npm test"));
            tracker.report(now)
        };
        // Hooks trusted in the middle of a turn never saw its request.
        assert_eq!(see("Stop", "0"), Report::None);
        assert_eq!(see("UserPromptSubmit", "1"), Report::Request);
        assert_eq!(see("Interrupt", "1"), Report::Interrupted);
        for late in ["Stop", "PostToolUse", "PreToolUse", "UserPromptSubmit"] {
            assert_eq!(see(late, "1"), Report::Interrupted, "{late}");
        }
        assert_eq!(see("Stop", "unknown"), Report::Interrupted);

        // The next request may follow within milliseconds, before the last events of the old turn.
        assert_eq!(see("UserPromptSubmit", "2"), Report::Request);
        assert_eq!(see("Stop", "2"), Report::Done);
        assert_eq!(see("UserPromptSubmit", "3"), Report::Request);
        for late in ["Stop", "PreToolUse", "UserPromptSubmit", "Interrupt"] {
            assert_eq!(see(late, "2"), Report::Request, "{late}");
        }
        assert_eq!(see("PreToolUse", "unseen"), Report::Request);
        assert_eq!(see("Stop", "3"), Report::Done);
        assert_eq!(see("UserPromptSubmit", "2"), Report::Done);
        assert_eq!(see("PostToolUse", "3"), Report::Done);

        // A stop hook of the user can continue the same turn, and Codex can start one itself.
        assert_eq!(see("PreToolUse", "3"), Report::Using(Step::Test));
        assert_eq!(see("Stop", "3"), Report::Done);
        assert_eq!(see("UserPromptSubmit", "3"), Report::Request);
        assert_eq!(see("Stop", "3"), Report::Done);
        assert_eq!(see("PreToolUse", "4"), Report::Using(Step::Test));
        assert_eq!(see("Stop", "3"), Report::Using(Step::Test));
        assert_eq!(see("Stop", "4"), Report::Done);
    }

    #[test]
    fn silence_ends_what_is_shown() {
        let start = Instant::now();
        let after = |seconds| start + Duration::from_secs(seconds);
        let mut t = Tracker::new(start);
        follow(&mut t, start, event("UserPromptSubmit", "1", "", ""));
        assert_eq!(t.report(after(179)), Report::Request);
        assert_eq!(t.report(after(180)), Report::Quiet);
        assert_eq!(t.report(after(90_000)), Report::Quiet);

        follow(&mut t, start, event("PreToolUse", "1", "a", "npm test"));
        assert_eq!(t.report(after(599)), Report::Using(Step::Test));
        assert_eq!(t.report(after(600)), Report::Quiet);
        // Another tool's end leaves this one running.
        follow(&mut t, start, event("PostToolUse", "1", "other", ""));
        assert_eq!(t.report(after(100)), Report::Using(Step::Test));
        follow(&mut t, after(10), event("PostToolUse", "1", "a", ""));
        assert_eq!(t.report(after(14)), Report::Using(Step::Test));
        assert_eq!(t.report(after(15)), Report::Working);
        assert_eq!(t.report(after(190)), Report::Quiet);
        follow(&mut t, after(200), event("Stop", "1", "", ""));
        assert_eq!(t.report(after(9000)), Report::Done);
    }

    #[test]
    fn a_socket_takes_only_known_signals() {
        let activity = Activity::listen(|_, _| panic!("nothing was said"), || {}).unwrap();
        let path = activity.socket_path();
        for forged in [
            "hunter2",
            r#"{"event":"prompt","turn":1}"#,
            r#"{"signal":{"event":"prompt","turn":1,"text":"hunter2"},"talk":null}"#,
            r#"{"signal":{"event":"prompt","turn":1},"talk":null,"text":"hunter2"}"#,
            r#"{"signal":{"event":"prompt","turn":1},"talk":{"thread":"hunter2","folder":1,"born":1,"parent":null}}"#,
            r#"{"signal":{"event":"tool","turn":1,"id":1,"step":"hunter2"},"talk":null}"#,
        ] {
            assert!(signal_pipe::send(&path, forged.as_bytes()));
        }
        let tracker = activity.tracker.clone();
        activity
            .finish_at(Instant::now(), None, false)
            .join()
            .unwrap();
        assert_eq!(tracker.lock().unwrap().report(Instant::now()), Report::None);
        assert!(!signal_pipe::send(&path, b"gone"));
        deliver(&path, event("UserPromptSubmit", "1", "", ""));
    }

    #[test]
    fn a_socket_takes_the_whole_tool_signal_for_a_fork() {
        let (send, received) = std::sync::mpsc::channel();
        let activity = Activity::listen(move |talk, _| send.send(talk).unwrap(), || {}).unwrap();
        let thread = Thread::parse("ffffffff-ffff-7fff-bfff-ffffffffffff").unwrap();
        let talk = Talk {
            thread,
            folder: u64::MAX,
            born: Some(u64::MAX),
            parent: Thread::parse("ffffffff-ffff-7fff-bfff-fffffffffffe"),
            side: false,
        };
        let message = Message {
            signal: Signal::Tool {
                turn: 0,
                id: u64::MAX,
                step: Step::Delegate,
            },
            start_ms: Some(u64::MAX),
            talk: Some(talk),
            record: None,
        };
        let path = activity.socket_path();
        activity.tracker.lock().unwrap().turn = Some(Turn {
            id: 0,
            thread: Some(thread),
        });
        assert!(signal_pipe::send(
            &path,
            &serde_json::to_vec(&message).unwrap()
        ));
        assert_eq!(
            received.recv_timeout(Duration::from_secs(1)),
            Ok(Some(talk))
        );
        assert_eq!(activity.report(), Some(Report::Using(Step::Delegate)));
    }

    #[test]
    fn finishing_receives_a_hook_queued_while_the_previous_callback_is_busy() {
        let (send, received) = mpsc::channel();
        let (release, paused) = mpsc::channel();
        let first = Thread::parse("00000000-0001-7000-8000-000000000001").unwrap();
        let last = Thread::parse("00000000-0002-7000-8000-000000000002").unwrap();
        let activity = Activity::listen(
            move |talk, _| {
                let talk = talk.unwrap();
                send.send(talk.thread).unwrap();
                if talk.thread == first {
                    paused.recv_timeout(Duration::from_secs(5)).unwrap();
                }
            },
            || {},
        )
        .unwrap();
        let path = activity.socket_path();
        let hook = |thread, turn| {
            let message = Message {
                signal: Signal::Prompt { turn },
                start_ms: Some(turn),
                talk: Some(Talk {
                    thread,
                    folder: 1,
                    born: Some(1),
                    parent: None,
                    side: false,
                }),
                record: None,
            };
            assert!(signal_pipe::send(
                &path,
                &serde_json::to_vec(&message).unwrap()
            ));
        };
        hook(first, 1);
        assert_eq!(received.recv_timeout(Duration::from_secs(1)), Ok(first));
        hook(last, 2);
        let worker = activity.finish_at(Instant::now(), None, false);
        release.send(()).unwrap();
        worker.join().unwrap();
        assert_eq!(received.try_recv(), Ok(last));
    }

    #[test]
    fn a_late_first_prompt_does_not_replace_the_latest_conversation() {
        use crate::conversation::{Conversations, Offer};
        use std::fs;

        let ids = [
            "01900000-0000-7000-8000-000000000001",
            "01900000-0001-7000-8000-000000000002",
        ];
        let turns = [
            "01900000-0002-7000-8000-000000000003",
            "01900000-0003-7000-8000-000000000003",
            "01900000-0004-7000-8000-000000000003",
        ];
        let check = |events: &[(usize, &str, &str)], expected: Option<usize>, report| {
            let data = tempfile::tempdir().unwrap();
            let root = data.path().to_str().unwrap();
            let list = Conversations::default();
            let follower = list
                .follow_guarded(data.path(), "tree".into(), data.path(), Some(1))
                .unwrap();
            let hearing = follower.clone();
            let activity = Activity::listen(
                move |talk, start_ms| match talk {
                    Some(talk) => hearing.heard_at(talk, start_ms),
                    None => hearing.unsure(),
                },
                || {},
            )
            .unwrap();
            let tracker = activity.tracker.clone();
            for &(thread, turn, name) in events {
                let transcript = data.path().join(format!("thread-{thread}.jsonl"));
                fs::write(
                    &transcript,
                    json!({"type": "session_meta", "payload": {"cwd": root, "id": ids[thread]}})
                        .to_string(),
                )
                .unwrap();
                deliver(
                    &activity.socket_path(),
                    json!({
                        "hook_event_name": name, "cwd": root, "session_id": ids[thread],
                        "turn_id": turn,
                        "transcript_path": transcript,
                    }),
                );
            }
            activity.finish(Some(follower), true).join().unwrap();
            assert_eq!(
                tracker.lock().unwrap().report(Instant::now()),
                report,
                "{events:?}"
            );
            if let Some(expected) = expected {
                assert_eq!(
                    list.offer(data.path(), "tree", None),
                    Offer::Ready,
                    "{events:?}"
                );
                assert_eq!(
                    list.of(data.path(), "tree"),
                    Ok(Thread::parse(ids[expected])),
                    "{events:?}"
                );
            } else {
                assert_eq!(
                    list.offer(data.path(), "tree", None),
                    Offer::Unsure,
                    "{events:?}"
                );
                assert_eq!(list.of(data.path(), "tree"), Err(()), "{events:?}");
            }
        };
        let prompt = "UserPromptSubmit";
        for end in ["Stop", "Interrupt"] {
            let signals = [
                (0, turns[0], prompt),
                (1, turns[1], prompt),
                (1, turns[1], end),
            ];
            for order in [
                [0, 1, 2],
                [0, 2, 1],
                [1, 0, 2],
                [1, 2, 0],
                [2, 0, 1],
                [2, 1, 0],
            ] {
                let report = if end == "Stop" {
                    Report::Done
                } else {
                    Report::Interrupted
                };
                check(&order.map(|index| signals[index]), Some(1), report);
            }
            let report = if end == "Stop" {
                Report::Done
            } else {
                Report::Interrupted
            };
            check(&[signals[0], signals[2]], Some(1), report);
        }
        let returned = [
            (0, turns[0], prompt),
            (1, turns[1], prompt),
            (0, turns[2], prompt),
        ];
        for order in [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ] {
            check(
                &order.map(|index| returned[index]),
                Some(0),
                Report::Request,
            );
        }
        for unranked in ["opaque", "", "01900000-0002-7000-8000-000000000004"] {
            let pair = [(0, turns[0], prompt), (1, unranked, prompt)];
            check(&pair, None, Report::None);
            check(&[pair[1], pair[0]], None, Report::None);
        }
        let tie = (1, "01900000-0002-7000-8000-000000000004", prompt);
        check(&[returned[0], tie, returned[2]], Some(0), Report::Request);
        check(&[(0, "1", prompt), (1, "1", prompt)], None, Report::None);
    }
}
