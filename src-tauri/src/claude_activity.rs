//! Privacy boundary for Claude Code's observational hooks. Only Signal crosses the socket.
use crate::{
    activity::Report,
    attention::{Kind, Waiting},
    claude_conversation::{Record, TerminalClaims},
    conversation::{self, Thread},
    forest_news::{self, Reporter},
};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    io::{self, Read},
    os::unix::{fs::PermissionsExt, net::UnixDatagram},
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
const POLL: Duration = Duration::from_millis(100);
const INPUT_LIMIT: u64 = 512 * 1024;
const PACKET_LIMIT: usize = 1024;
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
}

impl Hook {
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
        })
    }
}

#[derive(Deserialize, Serialize)]
struct Packet {
    stamp: u64,
    signal: Option<Signal>,
}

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

fn read_hook() -> Option<Signal> {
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
    serde_json::from_slice::<Hook>(&input).ok()?.signal()
}

pub fn run_hook() {
    let stamp = timestamp();
    let Some(socket_path) = std::env::args_os().nth(2) else {
        return;
    };
    let packet = Packet {
        stamp,
        signal: read_hook(),
    };
    let Ok(bytes) = serde_json::to_vec(&packet) else {
        return;
    };
    let Ok(socket) = UnixDatagram::unbound() else {
        return;
    };
    if socket.set_nonblocking(true).is_ok() {
        let _ = socket.send_to(&bytes, socket_path);
    }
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
    }

    fn lost(&mut self) {
        self.reset_turn(State::Unknown);
        self.children.clear();
        self.display_stamp = 0;
        self.transition = None;
    }

    fn apply(&mut self, packet: Packet, now: Instant) -> Option<forest_news::Kind> {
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
                self.lost();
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
            if !signal.child && packet.stamp > self.stamp.max(self.display_stamp) {
                self.display_stamp = packet.stamp;
                if signal.response && self.turn_started {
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
                && self.background_stop
                && self.tools.is_empty()
                && self.waiting.is_none()
            {
                self.background_stop = false;
                self.state = State::Resting;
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
                    }
                }
                if self.waiting.is_none() {
                    self.pending_dialog = false;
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
        match signal.event {
            Event::UserPromptSubmit => {
                self.reset_turn(State::Working);
                self.turn_started = true;
                self.pending_dialog = !self.resolved_dialog;
            }
            Event::PreToolUse => {
                self.settle = None;
                self.state = State::Working;
                if let Some(id) = signal.tool.filter(|_| self.tools.len() < ITEM_LIMIT) {
                    self.tools.insert(id, signal.question);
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
                if self
                    .final_display
                    .is_some_and(|display| display <= packet.stamp)
                {
                    if let Some(observation) = &self.observation {
                        observation.remember(&signal);
                    }
                }
                let resting = self.state == State::Resting;
                let can_observe_idle = self.tools.is_empty() && self.waiting.is_none();
                self.reset_turn(State::Unknown);
                match signal.background {
                    Some(_) if self.display_stamp > packet.stamp => self.state = State::Working,
                    Some(_) if resting => self.state = State::Resting,
                    Some(0) => {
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
                self.reset_turn(State::Error);
                return Some(forest_news::Kind::Error);
            }
            Event::Interrupt => {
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
            return Some(forest_news::Kind::Finished);
        }
        None
    }

    fn view(&self) -> View {
        View {
            started: self.started,
            state: self.state,
            quiet_since: if self.waiting.is_none()
                && self.tools.is_empty()
                && self.children.is_empty()
            {
                self.last
            } else {
                None
            },
            waiting: self.waiting,
            ended_wait: self.ended_wait,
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
}

impl View {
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
    view: Arc<Mutex<View>>,
    ending: Arc<AtomicBool>,
    listener: Option<thread::JoinHandle<()>>,
}

impl Activity {
    pub fn attach(
        command: &mut CommandBuilder,
        news: Option<Reporter>,
        observation: Observation,
    ) -> io::Result<Self> {
        let folder = tempfile::Builder::new()
            .prefix("mossband-claude-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()?;
        let socket_path = folder.path().join("s");
        let socket = UnixDatagram::bind(&socket_path)?;
        socket.set_read_timeout(Some(POLL))?;
        let settings = folder.path().join("settings.json");
        let helper = std::env::current_exe()?;
        let hook = [
            shell_word(helper.as_os_str())?,
            HOOK_FLAG.into(),
            shell_word(socket_path.as_os_str())?,
        ]
        .join(" ");
        let hooks: serde_json::Map<_, _> = Event::HOOKS
            .iter()
            .map(|&event| {
                (
                    event.to_owned(),
                    serde_json::json!([{"hooks":[{"type":"command","command":hook,"timeout":1}]}]),
                )
            })
            .collect();
        std::fs::write(
            &settings,
            serde_json::to_vec(&serde_json::json!({ "hooks": hooks }))?,
        )?;

        let mut tracker = Tracker {
            observation: Some(observation),
            ..Tracker::default()
        };
        let view = Arc::new(Mutex::new(tracker.view()));
        let shared = view.clone();
        let ending = Arc::new(AtomicBool::new(false));
        let stop = ending.clone();
        let listener = thread::Builder::new()
            .name("claude-activity".into())
            .spawn(move || {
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
                    let received = socket.recv(&mut bytes);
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
            view,
            ending,
            listener: Some(listener),
        })
    }

    pub fn started(&self) -> bool {
        self.view.lock().is_ok_and(|view| view.started)
    }

    pub fn finish(mut self) -> thread::JoinHandle<()> {
        self.ending.store(true, Ordering::Release);
        self.listener.take().expect("one Claude listener")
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

fn shell_word(word: &OsStr) -> io::Result<String> {
    let word = word
        .to_str()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
    Ok(format!("'{}'", word.replace('\'', "'\\''")))
}

#[cfg(test)]
mod tests;
