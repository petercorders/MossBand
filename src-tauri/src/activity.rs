//! What a resident is doing, taken from the hooks of the Codex session in its PTY.
//!
//! Codex runs this executable with `--codex-hook` for a few documented events. That short-lived
//! process names the kind of event and sends only that to the PTY's own socket. Signals are made
//! of fixed names and numbers, so there is no field that could carry a request, a command, a path
//! or any output into the app. One of the numbers is the id of the conversation.

use crate::conversation::{beginning, number, Follower, Talk, Thread};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    io::{self, Read},
    os::unix::net::UnixDatagram,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

pub const HOOK_FLAG: &str = "--codex-hook";
const SOCKET: &str = "MOSSBAND_ACTIVITY";
const EVENTS: [&str; 5] = [
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "Interrupt",
];
const MAX_EVENT: u64 = 4 * 1024 * 1024;
// A tool message can hold two conversation ids and a turn timestamp.
const MAX_SIGNAL: usize = 384;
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
enum Signal {
    Prompt { turn: u64 },
    Tool { turn: u64, id: u64, step: Step },
    ToolDone { turn: u64, id: u64 },
    Stop { turn: u64 },
    Interrupt { turn: u64 },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    signal: Signal,
    start_ms: Option<u64>,
    talk: Option<Talk>,
}

/// The request itself is not among the fields, so it is skipped while reading.
#[derive(Deserialize)]
struct Event {
    hook_event_name: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    cwd: String,
    transcript_path: Option<PathBuf>,
    #[serde(default)]
    turn_id: String,
    agent_id: Option<String>,
    #[serde(default)]
    tool_name: String,
    #[serde(default)]
    tool_use_id: String,
    #[serde(default)]
    tool_input: serde_json::Value,
}

impl Event {
    fn signal(&self) -> Option<Signal> {
        // Helpers work inside the resident's turn and must not replace what it is doing.
        if self.agent_id.is_some() {
            return None;
        }
        if self.turn_id.is_empty() {
            return (self.hook_event_name == "UserPromptSubmit"
                && Thread::parse(&self.session_id).is_some())
            .then(|| Signal::Prompt {
                turn: number(&format!("session:{}", self.session_id)),
            });
        }
        let turn = number(&self.turn_id);
        let id = number(&self.tool_use_id);
        Some(match self.hook_event_name.as_str() {
            "UserPromptSubmit" => Signal::Prompt { turn },
            "PreToolUse" => Signal::Tool {
                turn,
                id,
                step: step(&self.tool_name, &self.tool_input),
            },
            "PostToolUse" => Signal::ToolDone { turn, id },
            "Stop" => Signal::Stop { turn },
            "Interrupt" => Signal::Interrupt { turn },
            _ => return None,
        })
    }

    fn talk(&self) -> Option<Talk> {
        let thread = Thread::parse(&self.session_id)?;
        let beginning = self
            .transcript_path
            .as_deref()
            .and_then(beginning)
            .filter(|one| Thread::parse(&one.id) == Some(thread));
        let parent = beginning
            .as_ref()
            .and_then(|one| one.forked_from_id.as_deref());
        Some(Talk {
            thread,
            folder: number(&self.cwd),
            born: beginning.as_ref().map(|one| number(&one.cwd)),
            // One that cannot be named still counts: nothing is split off from itself.
            parent: parent.map(|id| Thread::parse(id).unwrap_or(thread)),
            side: beginning
                .as_ref()
                .and_then(|one| one.thread_source.as_deref())
                == Some("tui_side_chat"),
        })
    }
}

/// The hook process. It prints nothing and always succeeds, so it cannot steer the session or
/// answer an approval.
pub fn run_hook() {
    let mut input = io::stdin().lock();
    if let Some(socket) = std::env::var_os(SOCKET) {
        forward(&mut input, Path::new(&socket));
    }
    // Codex may still be writing an event that was too large or not wanted.
    let _ = io::copy(&mut input, &mut io::sink());
}

fn forward(input: &mut impl Read, socket: &Path) {
    let mut bytes = Vec::new();
    if input.take(MAX_EVENT).read_to_end(&mut bytes).is_err() {
        return;
    }
    let message = serde_json::from_slice::<Event>(&bytes)
        .ok()
        .and_then(|event| {
            Some(Message {
                signal: event.signal()?,
                // Codex uses the turn's submission UUIDv7, even when an old conversation resumes.
                start_ms: Thread::parse(&event.turn_id).and_then(Thread::began),
                talk: event.talk(),
            })
        });
    if let Some(message) = message.and_then(|message| serde_json::to_vec(&message).ok()) {
        if let Ok(sender) = UnixDatagram::unbound() {
            let _ = sender.set_nonblocking(true);
            let _ = sender.send_to(&message, socket);
        }
    }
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
        // A late tool, prompt or interrupt from the completed turn cannot put it back to work.
        if !new_turn && self.state == Report::Done && !matches!(signal, Signal::Stop { .. }) {
            return Receipt::Ignored;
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
    tracker: Arc<Mutex<Tracker>>,
    folder: TempDir,
    worked: Arc<std::sync::atomic::AtomicBool>,
    finish: mpsc::Sender<Finished>,
    thread: thread::JoinHandle<()>,
}

struct Finished {
    until: Instant,
    _tracker: Arc<Mutex<Tracker>>,
    _folder: TempDir,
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
        let folder = tempfile::Builder::new().prefix("mossband-").tempdir()?;
        let socket = UnixDatagram::bind(folder.path().join("s"))?;
        const POLL: Duration = Duration::from_millis(500);
        socket.set_read_timeout(Some(POLL))?;
        let tracker = Arc::new(Mutex::new(Tracker::new(Instant::now())));
        let shared = Arc::downgrade(&tracker);
        let work = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reported = work.clone();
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
                            draining = Some(if socket.set_nonblocking(true).is_ok() {
                                64
                            } else {
                                0
                            });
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
                    let length = match socket.recv(&mut buffer) {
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
                        Ok(Receipt::Current) if talk.is_some() => heard(talk, start_ms),
                        Ok(Receipt::Uncertain) => heard(None, None),
                        _ => {}
                    };
                }
            })?;
        Ok(Self {
            tracker,
            folder,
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
        // Let the socket's own thread receive hooks already in transit. No
        // window polling or new thread is needed to release the final resources.
        let sent = self.finish.send(Finished {
            until: Instant::now() + Duration::from_millis(500),
            _tracker: self.tracker,
            _folder: self.folder,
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

    /// Adds the hooks to this one session. Codex asks the user to trust them before running any,
    /// and keeps running the hooks from the user's own configuration beside them.
    pub fn attach(&self, command: &mut CommandBuilder, program: &Path) {
        let Some(program) = program.to_str() else {
            return;
        };
        let line = format!("'{}' {HOOK_FLAG}", program.replace('\'', r"'\''"));
        // A JSON string is also a TOML basic string.
        let Ok(line) = serde_json::to_string(&line) else {
            return;
        };
        for event in EVENTS {
            command.arg("-c");
            command.arg(format!(
                "hooks.{event}=[{{hooks=[{{type=\"command\",command={line},timeout=2}}]}}]"
            ));
        }
        command.env(SOCKET, self.folder.path().join("s"));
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

/// The kind of tool in use. Its arguments are read here and go no further.
fn step(tool: &str, input: &serde_json::Value) -> Step {
    match tool {
        "Bash" => input["command"]
            .as_str()
            .map_or(Step::Command, command_step),
        "apply_patch" => Step::Edit,
        "update_plan" => Step::Plan,
        "spawn_agent" => Step::Delegate,
        "view_image" => Step::Read,
        tool if tool.starts_with("mcp__") => Step::External,
        _ => Step::Tool,
    }
}

fn command_step(command: &str) -> Step {
    let steps: Vec<Step> = shell_commands(command)
        .iter()
        .filter_map(|words| program_step(words))
        .collect();
    for step in [Step::Test, Step::Build, Step::Install, Step::Git] {
        if steps.contains(&step) {
            return step;
        }
    }
    if !steps.is_empty() && steps.iter().all(|step| *step == Step::Read) {
        Step::Read
    } else {
        Step::Command
    }
}

/// Words of each simple command. Quoted text stays inside its word, and a here-document ends it.
fn shell_commands(command: &str) -> Vec<Vec<String>> {
    let mut commands = vec![vec![]];
    let mut word = String::new();
    let mut quote = None;
    let mut chars = command.chars().peekable();
    let end_word = |word: &mut String, commands: &mut Vec<Vec<String>>| {
        if !word.is_empty() {
            commands.last_mut().unwrap().push(std::mem::take(word));
        }
    };
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(open), c) if open == c => quote = None,
            (Some(_), c) => word.push(c),
            (None, '\'' | '"') => quote = Some(c),
            (None, '\\') => word.extend(chars.next()),
            (None, '<') if chars.peek() == Some(&'<') => break,
            (None, ';' | '|' | '&' | '\n' | '(' | ')') => {
                end_word(&mut word, &mut commands);
                commands.push(vec![]);
            }
            (None, c) if c.is_whitespace() => end_word(&mut word, &mut commands),
            (None, c) => word.push(c),
        }
    }
    end_word(&mut word, &mut commands);
    commands
}

fn program_step(words: &[String]) -> Option<Step> {
    let mut words = words
        .iter()
        .map(String::as_str)
        .skip_while(|word| word.contains('=') || matches!(*word, "sudo" | "env" | "time" | "npx"));
    let program = words.next()?.rsplit('/').next()?;
    let rest: Vec<&str> = words.collect();
    let action = rest.iter().find(|word| !word.starts_with('-')).copied();
    let named = |name: &str| rest.iter().any(|word| word.split(':').next() == Some(name));
    Some(match program {
        "cd" | "export" | "set" | "source" | "." | "echo" | "true" => return None,
        "bash" | "sh" | "zsh" if rest.first().is_some_and(|flag| flag.ends_with('c')) => {
            command_step(rest.get(1)?)
        }
        "pytest" | "vitest" | "jest" | "playwright" | "ctest" => Step::Test,
        "tsc" | "vite" | "xcodebuild" | "cmake" => Step::Build,
        "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "go" | "make" | "swift" | "flutter"
        | "dart" | "gradlew" | "gradle" | "mvn" | "node" | "python" | "python3" | "pip"
        | "pip3" | "brew" | "uv" => {
            if named("test") || rest.contains(&"--test") || named("pytest") {
                Step::Test
            } else if named("build") || (program == "cargo" && named("check")) || program == "make"
            {
                Step::Build
            } else if matches!(action, Some("install" | "ci" | "add" | "sync")) {
                Step::Install
            } else {
                Step::Command
            }
        }
        "git" | "gh" => Step::Git,
        "sed" if rest.iter().any(|flag| flag.starts_with("-i")) => Step::Command,
        "cat" if rest.iter().any(|word| word.starts_with('>')) => Step::Command,
        "rg" | "grep" | "ls" | "cat" | "sed" | "head" | "tail" | "find" | "fd" | "wc" | "nl"
        | "tree" | "pwd" | "sort" | "uniq" | "cut" | "stat" | "file" | "jq" => Step::Read,
        _ => Step::Command,
    })
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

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
            (None, Report::Done)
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
        let path = activity.folder.path().join("s");
        let sender = UnixDatagram::unbound().unwrap();
        for forged in [
            "hunter2",
            r#"{"event":"prompt","turn":1}"#,
            r#"{"signal":{"event":"prompt","turn":1,"text":"hunter2"},"talk":null}"#,
            r#"{"signal":{"event":"prompt","turn":1},"talk":null,"text":"hunter2"}"#,
            r#"{"signal":{"event":"prompt","turn":1},"talk":{"thread":"hunter2","folder":1,"born":1,"parent":null}}"#,
            r#"{"signal":{"event":"tool","turn":1,"id":1,"step":"hunter2"},"talk":null}"#,
        ] {
            sender.send_to(forged.as_bytes(), &path).unwrap();
        }
        thread::sleep(Duration::from_millis(60));
        assert_eq!(activity.report(), Some(Report::None));
        drop(activity);
        assert!(!path.exists());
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
        };
        let sender = UnixDatagram::unbound().unwrap();
        let path = activity.folder.path().join("s");
        activity.tracker.lock().unwrap().turn = Some(Turn {
            id: 0,
            thread: Some(thread),
        });
        sender
            .send_to(&serde_json::to_vec(&message).unwrap(), path)
            .unwrap();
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
        let socket = UnixDatagram::unbound().unwrap();
        let path = activity.folder.path().join("s");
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
            };
            socket
                .send_to(&serde_json::to_vec(&message).unwrap(), &path)
                .unwrap();
        };
        hook(first, 1);
        assert_eq!(received.recv_timeout(Duration::from_secs(1)), Ok(first));
        hook(last, 2);
        let worker = activity.finish(None, false);
        thread::sleep(Duration::from_millis(550));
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
                    &activity.folder.path().join("s"),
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
