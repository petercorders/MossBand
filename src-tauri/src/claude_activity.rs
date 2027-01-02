//! Privacy boundary for Claude Code's observational hooks. Only Signal crosses the socket.
use crate::{
    activity::Report,
    attention::{Kind, Waiting},
    claude_conversation::{Record, TerminalClaims},
    conversation::{self, Thread},
    forest_news::{self, Reporter},
    signal_pipe,
    tokens::{self, Meter},
};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::{self, Read},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

pub const HOOK_FLAG: &str = "--mossband-claude-hook";
const SETTLE: Duration = Duration::from_secs(3);
const QUIET: Duration = Duration::from_secs(3 * 60);
const TASK_SIGNAL_WAIT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(100);
const INPUT_LIMIT: u64 = 512 * 1024;
const PACKET_LIMIT: usize = 2048;
const ITEM_LIMIT: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
enum Event {
    SessionStart,
    SessionEnd,
    UserPromptSubmit,
    PreToolUse,
    PostToolUse,
    PostToolUseFailure,
    PostToolBatch,
    MessageDisplay,
    Notification,
    Stop,
    StopFailure,
    Interrupt,
    SubagentStart,
    SubagentStop,
}

impl Event {
    const HOOKS: &[&str] = &[
        "SessionStart",
        "SessionEnd",
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "PostToolUseFailure",
        "PostToolBatch",
        "MessageDisplay",
        "Notification",
        "Stop",
        "StopFailure",
        "Interrupt",
        "SubagentStart",
        "SubagentStop",
    ];
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
enum Dialog {
    Permission,
    Idle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
enum Lifecycle {
    Startup,
    Clear,
    Resume,
    Fork,
    Other,
}

#[derive(Debug, Deserialize, Serialize)]
struct Signal {
    event: Event,
    session: String,
    scope: Option<String>,
    child: bool,
    tool: Option<String>,
    question: bool,
    dialog: Option<Dialog>,
    lifecycle: Lifecycle,
    background: Option<usize>,
    folder: Option<u64>,
    response: bool,
    prompt_id: Option<String>,
    #[serde(default)]
    assignment_matches: bool,
    /// The record file of the conversation, for its usage numbers.
    #[serde(default)]
    record: Option<String>,
}

#[derive(Deserialize)]
struct Hook {
    hook_event_name: Event,
    session_id: String,
    agent_id: Option<String>,
    agent_transcript_path: Option<serde::de::IgnoredAny>,
    tool_use_id: Option<String>,
    tool_name: Option<String>,
    notification_type: Option<String>,
    source: Option<String>,
    reason: Option<String>,
    background_tasks: Option<Vec<serde::de::IgnoredAny>>,
    cwd: Option<String>,
    seconds_since_last_response: Option<f64>,
    #[serde(rename = "final")]
    final_message: Option<bool>,
    prompt: Option<String>,
    prompt_id: Option<String>,
    transcript_path: Option<String>,
}

impl Hook {
    fn signal_for(self, expected: Option<&str>) -> Option<Signal> {
        let matches = self.hook_event_name == Event::UserPromptSubmit
            && expected.is_some_and(|expected| {
                self.prompt
                    .as_deref()
                    .is_some_and(|text| task_fingerprint(text) == expected)
            });
        let mut signal = self.signal()?;
        signal.assignment_matches = matches;
        Some(signal)
    }

    fn signal(self) -> Option<Signal> {
        let id = |id: &str| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        };
        if !id(&self.session_id)
            || self.agent_id.as_deref().is_some_and(|s| !id(s))
            || self.tool_use_id.as_deref().is_some_and(|s| !id(s))
        {
            return None;
        }
        let record = self
            .transcript_path
            .filter(|path| tokens::claude_record(Path::new(path), &self.session_id));
        Some(Signal {
            event: self.hook_event_name,
            session: self.session_id,
            child: self.agent_id.is_some() || self.agent_transcript_path.is_some(),
            scope: self.agent_id,
            tool: self.tool_use_id,
            question: self.tool_name.as_deref() == Some("AskUserQuestion"),
            dialog: match self.notification_type.as_deref() {
                Some("permission_prompt") => Some(Dialog::Permission),
                Some("idle_prompt") => Some(Dialog::Idle),
                _ => None,
            },
            lifecycle: match (self.source.as_deref(), self.reason.as_deref()) {
                (Some("startup"), _) => Lifecycle::Startup,
                (Some("clear"), _) | (_, Some("clear")) => Lifecycle::Clear,
                (Some("resume"), _) | (_, Some("resume")) => Lifecycle::Resume,
                (Some("fork"), _) | (_, Some("fork")) => Lifecycle::Fork,
                _ => Lifecycle::Other,
            },
            background: self.background_tasks.map(|tasks| tasks.len()),
            folder: self.cwd.as_deref().map(conversation::number),
            response: self.final_message == Some(true)
                || self.seconds_since_last_response.is_some(),
            prompt_id: self
                .prompt_id
                .filter(|value| Thread::parse(value).is_some()),
            assignment_matches: false,
            record,
        })
    }
}

#[derive(Deserialize, Serialize)]
struct Packet {
    stamp: u64,
    signal: Option<Signal>,
}

impl Packet {
    fn bytes(&mut self) -> Option<Vec<u8>> {
        let bytes = serde_json::to_vec(self).ok()?;
        if bytes.len() < PACKET_LIMIT {
            return Some(bytes);
        }
        // A path too long for one message must not cost the signal.
        self.signal.as_mut()?.record = None;
        serde_json::to_vec(self).ok()
    }
}

#[cfg(unix)]
fn timestamp() -> u64 {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut time) } != 0 {
        return 0;
    }
    (time.tv_sec as u64).saturating_mul(1_000_000_000) + time.tv_nsec as u64
}

#[cfg(windows)]
fn timestamp() -> u64 {
    use windows_sys::Win32::System::Performance::QueryPerformanceCounter;
    let mut ticks = 0;
    // SAFETY: QueryPerformanceCounter writes one i64. Only order, not units, is used.
    if unsafe { QueryPerformanceCounter(&mut ticks) } == 0 {
        return 0;
    }
    u64::try_from(ticks).unwrap_or_default()
}

fn read_hook(expected: Option<&str>) -> Option<Signal> {
    serde_json::from_slice::<Hook>(&read_input()?)
        .ok()?
        .signal_for(expected)
}

#[cfg(unix)]
fn read_input() -> Option<Vec<u8>> {
    let mut input = Vec::new();
    let started = Instant::now();
    let stdin = io::stdin();
    let mut stdin = stdin.lock().take(INPUT_LIMIT + 1);
    let mut chunk = [0; 8192];
    loop {
        let left = POLL.checked_sub(started.elapsed())?;
        let mut fd = libc::pollfd {
            fd: libc::STDIN_FILENO,
            events: libc::POLLIN,
            revents: 0,
        };
        if unsafe { libc::poll(&mut fd, 1, left.as_millis() as i32) } <= 0 {
            return None;
        }
        let len = stdin.read(&mut chunk).ok()?;
        if len == 0 {
            break;
        }
        input.extend_from_slice(&chunk[..len]);
        if input.len() as u64 > INPUT_LIMIT {
            return None;
        }
    }
    Some(input)
}

#[cfg(windows)]
fn read_input() -> Option<Vec<u8>> {
    read_with_timeout(|| io::stdin().lock(), POLL)
}

#[cfg(any(windows, test))]
fn read_with_timeout<R: Read>(
    input: impl FnOnce() -> R + Send + 'static,
    timeout: Duration,
) -> Option<Vec<u8>> {
    let (done, reading) = std::sync::mpsc::channel();
    // A blocked reader is left behind only in the short-lived hook process.
    thread::Builder::new()
        .spawn(move || {
            let mut bytes = Vec::new();
            let ok = input()
                .take(INPUT_LIMIT + 1)
                .read_to_end(&mut bytes)
                .is_ok()
                && bytes.len() as u64 <= INPUT_LIMIT;
            let _ = done.send(ok.then_some(bytes));
        })
        .ok()?;
    reading.recv_timeout(timeout).ok().flatten()
}

pub fn task_fingerprint(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn run_hook() {
    let stamp = timestamp();
    let mut args = std::env::args_os().skip(2);
    let Some(address) = args.next() else {
        return;
    };
    let expected = args.next().and_then(|value| value.into_string().ok());
    // Claim the first submit before writing to the socket. A dropped packet must not
    // let a later, identical manual prompt stand in for the positional argument.
    let first = expected.is_some() && args.next().is_some_and(|mode| mode == "submit") && {
        #[cfg(unix)]
        let marker = Some(Path::new(&address).with_file_name("first-prompt"));
        #[cfg(windows)]
        let marker = args.next().map(std::path::PathBuf::from);
        marker.is_some_and(|path| claim_first_prompt(&path))
    };
    let mut signal = read_hook(expected.as_deref());
    if let Some(signal) = &mut signal {
        signal.assignment_matches &= first;
    }
    let mut packet = Packet { stamp, signal };
    let Some(bytes) = packet.bytes() else {
        return;
    };
    let _ = signal_pipe::send(Path::new(&address), &bytes);
}

fn claim_first_prompt(marker: &Path) -> bool {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(marker)
        .is_ok()
}

#[derive(Clone, Copy)]
struct Wait {
    kind: Kind,
    number: u64,
    since: Instant,
}

impl Wait {
    fn snapshot(self, now: Instant) -> Waiting {
        Waiting::new(
            self.number,
            self.kind,
            now.saturating_duration_since(self.since).as_secs(),
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Unknown,
    Working,
    Resting,
    Interrupted,
    Error,
}

pub struct Observation {
    record: Record,
    claims: TerminalClaims,
    folder: Option<u64>,
    first: Thread,
    resumed: bool,
}

impl Observation {
    pub fn new(
        record: Record,
        claims: TerminalClaims,
        path: &std::path::Path,
        first: Thread,
        resumed: bool,
    ) -> Self {
        Self {
            record,
            claims,
            folder: path.to_str().map(conversation::number),
            first,
            resumed,
        }
    }

    fn at_checkout(&self, signal: &Signal) -> bool {
        self.folder.is_some() && signal.folder == self.folder
    }

    fn remember(&self, signal: &Signal) {
        if let Some(id) = Thread::parse(&signal.session) {
            // The generation is already admitted. A shell cd does not change its ownership.
            let _ = self.record.remember(id);
        }
    }
}

struct Tracker {
    session: Option<String>,
    retired: Option<String>,
    transition: Option<Lifecycle>,
    observation: Option<Observation>,
    started: bool,
    turn_started: bool,
    final_display: Option<u64>,
    resume_stamp: u64,
    stamp: u64,
    display_stamp: u64,
    state: State,
    last: Option<Instant>,
    settle: Option<Instant>,
    background_stop: bool,
    tools: HashMap<String, bool>,
    children: HashSet<String>,
    pending_dialog: bool,
    resolved_dialog: bool,
    wait_tool: Option<String>,
    waiting: Option<Wait>,
    ended_wait: Option<u64>,
    receipt: Option<Receipt>,
    task_started: Option<Instant>,
    task_received: bool,
    task_missing_response: bool,
    task_turn_over: bool,
    turn_prompt: Option<String>,
    first_display: Option<u64>,
    stopped_prompt: Option<String>,
    meter: Meter,
}

enum Receipt {
    FirstPrompt,
    Response(String),
}

impl Default for Tracker {
    fn default() -> Self {
        Self {
            session: None,
            retired: None,
            transition: None,
            observation: None,
            started: false,
            turn_started: false,
            final_display: None,
            resume_stamp: 0,
            stamp: 0,
            display_stamp: 0,
            state: State::Unknown,
            last: None,
            settle: None,
            background_stop: false,
            tools: HashMap::new(),
            children: HashSet::new(),
            pending_dialog: false,
            resolved_dialog: false,
            wait_tool: None,
            waiting: None,
            ended_wait: None,
            receipt: None,
            task_started: None,
            task_received: false,
            task_missing_response: false,
            task_turn_over: false,
            turn_prompt: None,
            first_display: None,
            stopped_prompt: None,
            meter: Meter::new(tokens::Tool::ClaudeCode),
        }
    }
}

impl Tracker {
    fn admit(&mut self, signal: &Signal) -> bool {
        let Some(observation) = &mut self.observation else {
            return (!self.started && signal.lifecycle == Lifecycle::Startup)
                || (self.transition == Some(Lifecycle::Clear)
                    && signal.lifecycle == Lifecycle::Clear
                    && self.retired.as_ref() != Some(&signal.session));
        };
        if !self.started {
            return Thread::parse(&signal.session) == Some(observation.first)
                && observation.at_checkout(signal)
                && if observation.resumed {
                    signal.lifecycle == Lifecycle::Fork && signal.response
                } else {
                    signal.lifecycle == Lifecycle::Startup
                };
        }
        let transition = self.transition.take();
        let Some(id) = Thread::parse(&signal.session).filter(|_| observation.at_checkout(signal))
        else {
            if transition == Some(Lifecycle::Resume) && signal.lifecycle == Lifecycle::Resume {
                let _ = observation.record.unsure();
            }
            return false;
        };
        let eligible = match (transition, signal.lifecycle) {
            (Some(Lifecycle::Clear), Lifecycle::Clear) => {
                self.retired.as_ref() != Some(&signal.session) && !observation.record.knows(id)
            }
            (Some(Lifecycle::Resume), Lifecycle::Resume) => {
                signal.response && observation.record.knows(id)
            }
            _ => false,
        };
        if !eligible || observation.claims.take(id).is_err() {
            if transition == Some(Lifecycle::Resume) && signal.lifecycle == Lifecycle::Resume {
                let _ = observation.record.unsure();
            }
            return false;
        }
        if signal.lifecycle == Lifecycle::Resume {
            observation.remember(signal);
        }
        true
    }

    fn end_wait(&mut self) {
        self.wait_tool = None;
        if let Some(wait) = self.waiting.take() {
            self.ended_wait = Some(wait.number);
        }
    }

    fn reset_turn(&mut self, state: State) {
        self.resolved_dialog |= self.waiting.is_some() || !self.tools.is_empty();
        self.end_wait();
        self.state = state;
        self.tools.clear();
        self.pending_dialog = false;
        self.settle = None;
        self.background_stop = false;
        self.turn_started = false;
        self.final_display = None;
        self.first_display = None;
        self.turn_prompt = None;
        self.stopped_prompt = None;
    }

    fn reset_activity(&mut self) {
        self.reset_turn(State::Unknown);
        self.children.clear();
        self.display_stamp = 0;
        self.transition = None;
    }

    fn lost(&mut self) {
        self.reset_activity();
        self.receipt = None;
    }

    fn matches_task(&self, signal: &Signal) -> bool {
        matches!(
            &self.receipt,
            Some(Receipt::Response(id)) if signal.prompt_id.as_ref() == Some(id)
        )
    }

    fn apply(&mut self, packet: Packet, now: Instant) -> Option<forest_news::Kind> {
        // A subagent's hook names nothing that is read.
        let told = packet
            .signal
            .as_ref()
            .filter(|signal| !signal.child)
            .map(|signal| (signal.session.clone(), signal.record.clone()));
        let news = self.admit_packet(packet, now);
        match &self.session {
            Some(held) => {
                let record = told
                    .filter(|(session, _)| session == held)
                    .and_then(|(_, record)| record);
                self.meter.follow(held, record.as_deref());
            }
            None => self.meter.forget(),
        }
        news
    }

    fn admit_packet(&mut self, packet: Packet, now: Instant) -> Option<forest_news::Kind> {
        let Some(signal) = packet.signal else {
            self.lost();
            return None;
        };
        if signal.event == Event::SessionStart {
            if !signal.child
                && packet.stamp > self.stamp
                && self.session.is_none()
                && self.admit(&signal)
            {
                self.reset_activity();
                self.resolved_dialog = false;
                self.pending_dialog = true;
                self.session = Some(signal.session);
                self.transition = None;
                self.started = true;
                self.resume_stamp = if signal.lifecycle == Lifecycle::Resume {
                    packet.stamp
                } else {
                    0
                };
                self.stamp = packet.stamp;
                self.last = Some(now);
            }
            return None;
        }
        if self.session.as_ref() != Some(&signal.session) {
            return None;
        }
        // A native switch can reopen an ID used earlier in this same PTY.
        if packet.stamp != 0 && packet.stamp <= self.resume_stamp {
            return None;
        }
        // A display is delivered in parallel with the tool hooks. It can prove that
        // work continued, but it must not reorder the tool and resolution events.
        if signal.event == Event::MessageDisplay {
            let stopped_display = signal.response
                && self.stopped_prompt.is_some()
                && self.stopped_prompt == signal.prompt_id;
            if !signal.child
                && packet.stamp > self.display_stamp
                && (packet.stamp > self.stamp || stopped_display)
            {
                self.display_stamp = packet.stamp;
                if signal.response && self.matches_task(&signal) {
                    self.task_received = true;
                }
                if stopped_display {
                    // Stop and the first final display run in parallel. Complete the
                    // observed pair without cancelling the pending rest or idle check.
                    self.stopped_prompt = None;
                    if let Some(observation) = &self.observation {
                        observation.remember(&signal);
                    }
                    return None;
                }
                self.stopped_prompt = None;
                if matches!(self.receipt, Some(Receipt::FirstPrompt)) {
                    self.receipt = None;
                }
                if signal.response && self.turn_started && self.turn_prompt == signal.prompt_id {
                    self.first_display.get_or_insert(packet.stamp);
                    self.final_display = Some(packet.stamp);
                }
                self.last = Some(now);
                self.settle = None;
                self.background_stop = false;
                if self.waiting.is_none() {
                    self.state = State::Working;
                }
            }
            return None;
        }
        if packet.stamp == 0 || packet.stamp < self.stamp {
            self.lost();
            return None;
        }
        self.stamp = packet.stamp;

        if signal.event == Event::Notification && signal.dialog == Some(Dialog::Permission) {
            // Resolution invalidates the old notification, even if it is delivered later.
            if !self.pending_dialog || self.waiting.is_some() {
                return None;
            }
            self.last = Some(now);
            self.settle = None;
            self.stopped_prompt = None;
            self.background_stop = false;
            let kind = if self.children.is_empty() && !signal.child && self.tools.len() == 1 {
                let (id, question) = self.tools.iter().next().expect("one tool");
                self.wait_tool = Some(id.clone());
                if *question {
                    Kind::Question
                } else {
                    Kind::Permission
                }
            } else {
                Kind::Confirmation
            };
            self.waiting = Some(Wait {
                kind,
                number: Waiting::next_number(),
                since: now,
            });
            return match kind {
                Kind::Permission => Some(forest_news::Kind::Permission),
                Kind::Question => Some(forest_news::Kind::Question),
                // The live news list can show this without changing the saved history schema.
                Kind::Confirmation => None,
            };
        }
        if signal.event == Event::Notification {
            if signal.dialog == Some(Dialog::Idle)
                && !signal.child
                && self.waiting.is_none()
                && self.tools.is_empty()
                && matches!(&self.receipt, Some(Receipt::Response(id)) if signal.prompt_id.as_ref() == Some(id))
            {
                // A rejected submit can become idle without ever sending a Stop.
                self.task_missing_response = true;
                if !self.task_received && self.turn_started && self.children.is_empty() {
                    self.state = State::Unknown;
                    self.pending_dialog = false;
                }
            }
            if signal.dialog == Some(Dialog::Idle)
                && !signal.child
                && self.background_stop
                && self.tools.is_empty()
                && self.waiting.is_none()
            {
                self.background_stop = false;
                self.state = State::Resting;
                self.task_turn_over = true;
                return Some(forest_news::Kind::Finished);
            }
            return None;
        }

        match signal.event {
            Event::SubagentStart => {
                if let Some(id) = signal.scope.filter(|_| self.children.len() < ITEM_LIMIT) {
                    self.children.insert(id);
                    self.pending_dialog = true;
                    self.settle = None;
                    self.stopped_prompt = None;
                    self.background_stop = false;
                    self.last = Some(now);
                } else {
                    self.lost();
                }
                return None;
            }
            Event::SubagentStop => {
                if let Some(id) = signal.scope {
                    if self.children.remove(&id) {
                        self.last = Some(now);
                        if self.waiting.is_none()
                            && self.tools.is_empty()
                            && self.children.is_empty()
                        {
                            self.pending_dialog = false;
                        }
                    }
                }
                return None;
            }
            Event::PostToolUse | Event::PostToolUseFailure
                if signal.child
                    && self
                        .waiting
                        .is_some_and(|wait| wait.kind == Kind::Confirmation) =>
            {
                self.end_wait();
                self.state = State::Unknown;
                self.pending_dialog = !self.tools.is_empty();
                self.resolved_dialog = true;
                return None;
            }
            _ if signal.child => return None,
            _ => {}
        }

        self.last = Some(now);
        self.background_stop = false;
        self.stopped_prompt = None;
        match signal.event {
            Event::UserPromptSubmit => {
                self.receipt = match self.receipt.take() {
                    Some(Receipt::FirstPrompt) if signal.assignment_matches => {
                        signal.prompt_id.clone().map(Receipt::Response)
                    }
                    _ => None,
                };
                self.reset_turn(State::Working);
                self.turn_started = true;
                self.turn_prompt = signal.prompt_id;
                self.pending_dialog = !self.resolved_dialog;
            }
            Event::PreToolUse => {
                self.settle = None;
                self.state = State::Working;
                if let Some(id) = signal
                    .tool
                    .as_ref()
                    .filter(|_| self.tools.len() < ITEM_LIMIT)
                {
                    self.task_received |= self.matches_task(&signal);
                    self.tools.insert(id.clone(), signal.question);
                    self.pending_dialog = true;
                } else {
                    self.lost();
                }
            }
            Event::PostToolUse | Event::PostToolUseFailure => {
                self.settle = None;
                let completed = signal
                    .tool
                    .as_ref()
                    .is_some_and(|id| self.tools.remove(id).is_some());
                let bound = self.wait_tool.is_some();
                if bound && self.wait_tool != signal.tool {
                    return None;
                }
                self.pending_dialog = !self.tools.is_empty();
                self.resolved_dialog = true;
                if self.waiting.is_some() {
                    self.end_wait();
                    self.state = if completed && bound {
                        State::Working
                    } else {
                        State::Unknown
                    };
                }
            }
            Event::PostToolBatch => {
                self.settle = None;
                if self.tools.is_empty() && self.waiting.is_none() {
                    self.state = State::Working;
                }
            }
            Event::Stop => {
                if !self.task_received {
                    self.task_missing_response = true;
                    if matches!(self.receipt, Some(Receipt::FirstPrompt)) {
                        self.receipt = None;
                    }
                }
                let same_turn = self.turn_started && self.turn_prompt == signal.prompt_id;
                let paired_display = same_turn
                    && self.turn_prompt.is_some()
                    && self.first_display == Some(self.display_stamp);
                if same_turn
                    && (paired_display
                        || self
                            .final_display
                            .is_some_and(|display| display <= packet.stamp))
                {
                    if let Some(observation) = &self.observation {
                        observation.remember(&signal);
                    }
                }
                let previous = self.state;
                let can_observe_idle = self.tools.is_empty() && self.waiting.is_none();
                let awaiting_display = same_turn && self.first_display.is_none();
                self.reset_turn(State::Unknown);
                if awaiting_display {
                    self.stopped_prompt = signal.prompt_id;
                }
                match signal.background {
                    Some(_) if self.display_stamp > packet.stamp && !paired_display => {
                        self.state = State::Working;
                    }
                    Some(_) if previous == State::Resting => self.state = State::Resting,
                    Some(0) => {
                        self.state = previous;
                        self.settle = Some(now + SETTLE);
                    }
                    Some(_) => {
                        self.state = State::Working;
                        self.background_stop = can_observe_idle;
                    }
                    _ => {}
                }
            }
            Event::StopFailure => {
                self.receipt = None;
                self.reset_turn(State::Error);
                return Some(forest_news::Kind::Error);
            }
            Event::Interrupt => {
                self.receipt = None;
                self.reset_turn(State::Interrupted);
                return Some(forest_news::Kind::Interrupted);
            }
            Event::SessionEnd => {
                self.lost();
                self.retired = self.session.take();
                self.transition = Some(signal.lifecycle);
            }
            Event::Notification
            | Event::MessageDisplay
            | Event::SessionStart
            | Event::SubagentStart
            | Event::SubagentStop => unreachable!(),
        }
        None
    }

    fn tick(&mut self, now: Instant) -> Option<forest_news::Kind> {
        if self.settle.is_some_and(|settle| now >= settle) {
            self.settle = None;
            self.state = State::Resting;
            self.task_turn_over = true;
            return Some(forest_news::Kind::Finished);
        }
        None
    }

    fn view(&self) -> View {
        let engaged = self.waiting.is_some() || !self.tools.is_empty() || !self.children.is_empty();
        View {
            started: self.started,
            state: self.state,
            quiet_since: if engaged { None } else { self.last },
            waiting: self.waiting,
            ended_wait: self.ended_wait,
            task_received: self.task_received,
            task_active: !self.task_turn_over && matches!(self.receipt, Some(Receipt::Response(_))),
            task_no_proof: self.task_started.is_some()
                && (self.task_missing_response || self.receipt.is_none()),
            task_deadline: self.task_started.filter(|_| !engaged).map(|started| {
                let wait = if matches!(self.receipt, Some(Receipt::Response(_))) {
                    QUIET
                } else {
                    TASK_SIGNAL_WAIT
                };
                self.last.unwrap_or(started) + wait
            }),
        }
    }

    #[cfg(test)]
    fn snapshot(&self, now: Instant) -> (Option<Report>, Option<Waiting>, Option<u64>) {
        self.view().snapshot(now)
    }
}

// The listener owns the tracker and processes hooks in socket order. Readers share only this
// presentation state, so a slow checkout or record write never holds the UI's mutex.
struct View {
    started: bool,
    state: State,
    quiet_since: Option<Instant>,
    waiting: Option<Wait>,
    ended_wait: Option<u64>,
    task_received: bool,
    task_active: bool,
    task_no_proof: bool,
    task_deadline: Option<Instant>,
}

#[derive(Default)]
pub struct TaskStatus {
    pub received: bool,
    pub active: bool,
    pub unconfirmed: bool,
}

impl View {
    fn task_status(&self, now: Instant) -> TaskStatus {
        TaskStatus {
            received: self.task_received,
            active: self.task_active && self.snapshot(now).0 == Some(Report::Working),
            unconfirmed: !self.task_received
                && (self.task_no_proof
                    || self.task_deadline.is_some_and(|deadline| now >= deadline)),
        }
    }

    fn snapshot(&self, now: Instant) -> (Option<Report>, Option<Waiting>, Option<u64>) {
        let report = match self.state {
            State::Unknown => None,
            State::Working
                if self
                    .quiet_since
                    .is_some_and(|last| now.saturating_duration_since(last) >= QUIET) =>
            {
                Some(Report::Quiet)
            }
            State::Working => Some(Report::Working),
            State::Resting => Some(Report::Done),
            State::Interrupted => Some(Report::Interrupted),
            State::Error => Some(Report::Error),
        };
        (
            report,
            self.waiting.map(|wait| wait.snapshot(now)),
            self.ended_wait,
        )
    }
}

pub struct Activity {
    pub(crate) meter: Meter,
    view: Arc<Mutex<View>>,
    ending: Arc<AtomicBool>,
    listener: Option<thread::JoinHandle<()>>,
}

impl Activity {
    #[cfg(test)]
    pub fn attach(
        command: &mut CommandBuilder,
        news: Option<Reporter>,
        observation: Observation,
    ) -> io::Result<Self> {
        Self::attach_for_task(command, news, observation, None)
    }

    pub fn attach_for_task(
        command: &mut CommandBuilder,
        news: Option<Reporter>,
        observation: Observation,
        task: Option<(String, crate::task::OnReceipt)>,
    ) -> io::Result<Self> {
        let (expected, mut on_receipt) = task.unzip();
        #[cfg(unix)]
        let (address, mut receiver) = signal_pipe::listen_with_prefix("mossband-claude-")?;
        #[cfg(windows)]
        let (address, mut receiver) = signal_pipe::listen()?;
        #[cfg(unix)]
        let settings = address.with_file_name("settings.json");
        #[cfg(windows)]
        let folder = WindowsSessionFolder::create(&address)?;
        #[cfg(windows)]
        let settings = folder.path().join("settings.json");
        let helper = std::env::current_exe()?;
        #[cfg(windows)]
        let marker = folder.path().join("first-prompt");
        let hooks: serde_json::Map<_, _> = Event::HOOKS
            .iter()
            .map(|&event| {
                let submit = event == "UserPromptSubmit";
                #[cfg(unix)]
                let hook = unix_hook(&helper, &address, expected.as_deref(), submit)?;
                #[cfg(windows)]
                let hook = windows_hook(&helper, &address, &marker, expected.as_deref(), submit)?;
                Ok((event.to_owned(), serde_json::json!([{"hooks":[hook]}])))
            })
            .collect::<io::Result<_>>()?;
        std::fs::write(
            &settings,
            serde_json::to_vec(&serde_json::json!({ "hooks": hooks }))?,
        )?;

        let mut tracker = Tracker {
            observation: Some(observation),
            task_started: expected.as_ref().map(|_| Instant::now()),
            receipt: expected.map(|_| Receipt::FirstPrompt),
            ..Tracker::default()
        };
        let meter = tracker.meter.clone();
        let view = Arc::new(Mutex::new(tracker.view()));
        let shared = view.clone();
        let ending = Arc::new(AtomicBool::new(false));
        let stop = ending.clone();
        let listener = thread::Builder::new()
            .name("claude-activity".into())
            .spawn(move || {
                #[cfg(windows)]
                let _folder = folder;
                let mut bytes = [0; PACKET_LIMIT];
                let mut drain_until = None;
                loop {
                    if stop.load(Ordering::Acquire)
                        && Instant::now()
                            >= *drain_until.get_or_insert_with(|| Instant::now() + POLL)
                    {
                        break;
                    }
                    let received = receiver.recv(&mut bytes, POLL);
                    let now = Instant::now();
                    let before = tracker.waiting.map(|wait| wait.number);
                    let note = match received {
                        Ok(size) if size < bytes.len() => {
                            match serde_json::from_slice(&bytes[..size]) {
                                Ok(packet) => tracker.apply(packet, now),
                                Err(_) => {
                                    tracker.lost();
                                    None
                                }
                            }
                        }
                        Err(error)
                            if matches!(
                                error.kind(),
                                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                            ) =>
                        {
                            if stop.load(Ordering::Acquire) {
                                break;
                            }
                            None
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        _ => {
                            tracker.lost();
                            if let Ok(mut view) = shared.lock() {
                                *view = tracker.view();
                            }
                            break;
                        }
                    };
                    // This listener is joined at shutdown even if no window polls the PTY.
                    if tracker.task_received {
                        if let Some(save) = on_receipt.take() {
                            save();
                        }
                    }
                    let finished = tracker.tick(now);
                    let changed = before != tracker.waiting.map(|wait| wait.number);
                    if let Ok(mut view) = shared.lock() {
                        *view = tracker.view();
                    }
                    if let (Some(news), Some(note)) = (&news, note) {
                        news.note(note);
                    }
                    if let (Some(news), Some(note)) = (&news, finished) {
                        news.note(note);
                    }
                    #[cfg(target_os = "macos")]
                    if changed {
                        crate::nudge::changed();
                    }
                    #[cfg(not(target_os = "macos"))]
                    let _ = changed;
                }
                #[cfg(target_os = "macos")]
                crate::nudge::changed();
            })?;
        command.arg("--settings");
        command.arg(settings);
        Ok(Self {
            meter,
            view,
            ending,
            listener: Some(listener),
        })
    }

    pub fn started(&self) -> bool {
        self.view.lock().is_ok_and(|view| view.started)
    }

    pub fn task_status(&self) -> TaskStatus {
        self.view.lock().map_or(
            TaskStatus {
                unconfirmed: true,
                ..TaskStatus::default()
            },
            |view| view.task_status(Instant::now()),
        )
    }

    pub fn finish(&mut self) -> Option<thread::JoinHandle<()>> {
        self.ending.store(true, Ordering::Release);
        self.listener.take()
    }

    pub fn snapshot(&self) -> (Option<Report>, Option<Waiting>, Option<u64>) {
        self.view
            .lock()
            .map_or((None, None, None), |view| view.snapshot(Instant::now()))
    }
}

impl Drop for Activity {
    fn drop(&mut self) {
        self.ending.store(true, Ordering::Release);
    }
}

#[cfg(unix)]
fn unix_hook(
    helper: &Path,
    address: &Path,
    expected: Option<&str>,
    submit: bool,
) -> io::Result<serde_json::Value> {
    let mut command = format!(
        "{} {HOOK_FLAG} {}",
        shell_word(helper)?,
        shell_word(address)?
    );
    if let Some(expected) = expected {
        command.push(' ');
        command.push_str(expected);
        if submit {
            command.push_str(" submit");
        }
    }
    Ok(serde_json::json!({"type":"command","command":command,"timeout":1}))
}

#[cfg(unix)]
fn shell_word(word: &Path) -> io::Result<String> {
    let word = word
        .to_str()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
    Ok(format!("'{}'", word.replace('\'', "'\\''")))
}

#[cfg(any(windows, test))]
fn windows_hook(
    helper: &Path,
    address: &Path,
    marker: &Path,
    expected: Option<&str>,
    submit: bool,
) -> io::Result<serde_json::Value> {
    // Claude Code's exec form substitutes path placeholders but never interprets shell quoting.
    let [helper, address, marker] = [helper, address, marker].map(|path| {
        path.to_str()
            .filter(|path| !path.contains("${"))
            .ok_or(io::ErrorKind::InvalidData)
    });
    let mut args = vec![HOOK_FLAG, address?];
    if let Some(expected) = expected {
        args.extend([expected, if submit { "submit" } else { "observe" }, marker?]);
    }
    Ok(serde_json::json!({"type":"command","command":helper?,"args":args,"timeout":1}))
}

#[cfg(windows)]
struct WindowsSessionFolder(std::path::PathBuf);

#[cfg(windows)]
impl WindowsSessionFolder {
    fn create(address: &Path) -> io::Result<Self> {
        use std::{
            ffi::OsString,
            os::windows::ffi::{OsStrExt, OsStringExt},
            ptr,
        };
        use windows_sys::Win32::{
            Security::SECURITY_ATTRIBUTES,
            Storage::FileSystem::CreateDirectoryW,
            UI::Shell::{SHGetFolderPathW, CSIDL_LOCAL_APPDATA, SHGFP_TYPE_CURRENT},
        };

        let name = address.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let mut data = [0; 260];
        // SAFETY: SHGetFolderPathW takes a writable MAX_PATH buffer.
        let result = unsafe {
            SHGetFolderPathW(
                ptr::null_mut(),
                CSIDL_LOCAL_APPDATA as i32,
                ptr::null_mut(),
                SHGFP_TYPE_CURRENT as u32,
                data.as_mut_ptr(),
            )
        };
        let len = data
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(data.len());
        if result < 0 || len == 0 || len == data.len() {
            return Err(io::Error::other(
                "could not find the Windows user data directory",
            ));
        }
        let path = std::path::PathBuf::from(OsString::from_wide(&data[..len]))
            .join("Temp")
            .join(name);
        let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        let sid = crate::single::user()?;
        let descriptor = crate::single::Descriptor::new(&format!("O:{sid}D:P(A;OICI;GA;;;{sid})"))?;
        let attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: 0,
        };
        // SAFETY: the path is NUL-terminated and the descriptor is live during creation.
        if unsafe { CreateDirectoryW(wide.as_ptr(), &attrs) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(path))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

#[cfg(windows)]
impl Drop for WindowsSessionFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests;
