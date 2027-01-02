#[cfg(test)]
use crate::workspace::Workspace;
use crate::{
    activity::{Activity, Report},
    agent::{self, Agent},
    attention::Waiting,
    claude_activity, claude_conversation, codex,
    conversation::{self, Conversations, Follower, LookupError, Offer, Thread},
    fault::{Code, Fault},
    forest_news::{self, Reporter},
    output::Output,
    workspace::Worktree,
};
use portable_pty::{CommandBuilder, PtySize};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::{Duration, Instant, SystemTime},
};
use tauri::ipc::Response;

mod assignment;
mod review;
pub use review::{ReviewAction, ReviewReply, ReviewStart};

/// A hook names the conversation within moments of the request. After this it is not coming.
const HOOK_TAKES: Duration = Duration::from_secs(5);
const MISSING_ENDED_AGE: Duration = Duration::from_secs(30);
const MISSING_ENDED_LIMIT: usize = 16;
const MAX_LIVE_SESSIONS: usize = 32;

#[derive(Default)]
pub struct Terminals {
    conversations: Conversations,
    secondary_conversations: Conversations,
    secondary_claude_records: claude_conversation::Store,
    claude_claims: claude_conversation::Claims,
    claude_records: claude_conversation::Store,
    next_id: u32,
    sessions: HashMap<String, Session>,
    retired: Vec<(Option<Worktree>, thread::JoinHandle<()>)>,
    starting: HashMap<u32, (Worktree, mpsc::Receiver<()>)>,
    removing: Vec<(Worktree, mpsc::Receiver<()>)>,
    shutting_down: bool,
    accepted_tasks: Vec<(bool, String)>,
}

struct Session {
    id: u32,
    agent: Agent,
    news: Option<Reporter>,
    ended_told: bool,
    tree: Worktree,
    pty: Pty,
    // Absent when its socket could not be opened. The session runs all the same.
    activity: Option<Activity>,
    claude_activity: Option<claude_activity::Activity>,
    finishing: Option<thread::JoinHandle<()>>,
    follower: Option<Follower>,
    missing_since: Option<Instant>,
    /// Started to go on with an earlier conversation.
    resumed: bool,
    review: review::Review,
    assignment: Option<assignment::AssignedWork>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Idle,
    Running,
    Exited,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    id: u32,
    agent: Agent,
    state: Status,
    /// The size its output was written for.
    cols: u16,
    rows: u16,
    /// The output before this was in a window already, which answered what it asked the terminal.
    sent: u64,
    /// The CLI ended with an error before the earlier conversation was open.
    failed: bool,
    task_unconfirmed: bool,
}

/// What the window may know about a session: fixed names and a number of seconds.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Condition {
    session_id: u32,
    session_key: String,
    #[serde(skip)]
    rank: u8,
    /// Absent where no signal can arrive.
    report: Option<Report>,
    waiting: Option<Waiting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    assigned_work: Option<String>,
    task_unconfirmed: bool,
    ended_wait: Option<u64>,
}

/// A session that quitting would end. One whose process could not be checked counts too.
#[derive(Serialize)]
pub struct Ending {
    id: u32,
    state: Status,
    waiting: bool,
}

pub enum StartCheck {
    Existing(Opened),
    New(Box<Start>),
}

pub struct Start {
    id: u32,
    agent: Agent,
    news: Option<Reporter>,
    tree: Worktree,
    size: PtySize,
    resume: bool,
    conversations: Conversations,
    claude_claims: claude_conversation::Claims,
    claude_records: claude_conversation::Store,
    _done: mpsc::Sender<()>,
}

pub struct Prepared {
    assignment: Option<assignment::AssignedWork>,
    command: Option<CommandBuilder>,
    activity: Option<Activity>,
    claude_activity: Option<claude_activity::Activity>,
    follower: Option<Follower>,
    thread: Option<Thread>,
}

impl Start {
    pub fn follow_news(&mut self, news: &forest_news::News) {
        self.news = news.resident(&self.tree);
    }

    pub fn prepare(
        &self,
        data: &Path,
        instruction: Option<&crate::task::Draft>,
        receipt: impl FnOnce(&crate::task::Draft) -> crate::task::OnReceipt,
    ) -> Result<Prepared, Fault> {
        if self.agent == Agent::ClaudeCode {
            return self.prepare_claude_for_task(
                data,
                &agent::paths(self.agent),
                instruction.map(|draft| (draft, receipt(draft))),
            );
        }
        if self.agent == Agent::Shell {
            if instruction.is_some() || self.resume {
                return Err(Code::TaskUnavailable.into());
            }
            return Ok(Prepared {
                command: Some(shell_command()),
                assignment: None,
                activity: None,
                claude_activity: None,
                follower: None,
                thread: None,
            });
        }
        let home = codex::home();
        let mut prepared = self.prepare_with(Some(data), home.as_deref(), |cwd, thread| {
            codex::command(cwd, &codex::paths(), home.as_deref(), thread)
        })?;
        if let Some(draft) = instruction {
            let text = &draft.text;
            crate::task::validate(text)?;
            let command = prepared.command.as_mut().expect("prepared launcher");
            crate::task::initial_argument(command, text);
            prepared.assignment = Some(assignment::AssignedWork::new(draft, prepared.thread));
        }
        Ok(prepared)
    }

    #[cfg(test)]
    fn prepare_claude(&self, data: &Path, paths: &[PathBuf]) -> Result<Prepared, Fault> {
        self.prepare_claude_for_task(data, paths, None)
    }

    fn prepare_claude_for_task(
        &self,
        data: &Path,
        paths: &[PathBuf],
        task: Option<(&crate::task::Draft, crate::task::OnReceipt)>,
    ) -> Result<Prepared, Fault> {
        let instruction = task.as_ref().map(|(draft, _)| *draft);
        if let Some(draft) = instruction {
            crate::task::validate_for(&draft.text, Agent::ClaudeCode)?;
        }
        let record = self.claude_records.record(data, &self.tree)?;
        let mut claims = self.claude_claims.for_terminal();
        let mut command = agent::claude_command(paths)?;
        if self.resume {
            let source = record.last()?.ok_or(Code::ConversationUnsure)?;
            claims.take(source)?;
            command.arg("--resume");
            command.arg(source.to_string());
            command.arg("--fork-session");
        }
        let id = claude_conversation::new_id()
            .map_err(|error| Fault::said(Code::ConversationStartUnsafe, error))?;
        claims.take(id)?;
        command.arg("--session-id");
        command.arg(id.to_string());
        let observation =
            claude_activity::Observation::new(record, claims, &self.tree.path, id, self.resume);
        let expected =
            task.map(|(draft, save)| (claude_activity::task_fingerprint(&draft.text), save));
        let claude_activity = match claude_activity::Activity::attach_for_task(
            &mut command,
            self.news.clone(),
            observation,
            expected,
        ) {
            Ok(activity) => Some(activity),
            Err(error) if self.resume => {
                return Err(Fault::said(Code::ConversationStartUnsafe, error))
            }
            Err(_) => None,
        };
        if let Some(draft) = instruction {
            crate::task::initial_argument(&mut command, &draft.text);
        }
        Ok(Prepared {
            command: Some(command),
            assignment: instruction.map(|draft| assignment::AssignedWork::new(draft, None)),
            activity: None,
            claude_activity,
            follower: None,
            thread: None,
        })
    }

    fn prepare_with(
        &self,
        data: Option<&Path>,
        home: Option<&Path>,
        command: impl FnOnce(&Path, Option<Thread>) -> Result<CommandBuilder, Fault>,
    ) -> Result<Prepared, Fault> {
        let tree = &self.tree;
        let key = tree.checkout()?;
        // Looked up again here: what the window was told may be old by now.
        let thread = match data.filter(|_| self.resume) {
            Some(data) => match self.conversations.lookup(
                data,
                &key,
                home.map(|home| conversation::Recovery {
                    home,
                    folder: &tree.path,
                }),
            ) {
                Ok(saved) => saved.map(|saved| saved.thread),
                Err(LookupError::Unwritten) => return Err(Code::ConversationNotSaved.into()),
                Err(LookupError::Newer) => return Err(Code::ConversationNewer.into()),
                Err(LookupError::Unsure | LookupError::Unfinished(_)) => None,
            },
            None => None,
        };
        if self.resume && thread.is_none() {
            return Err(Code::ConversationUnsure.into());
        }
        let mut command = command(&tree.path, thread)?;
        let starting = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .ok()
            .and_then(|since| u64::try_from(since.as_millis()).ok());
        let follower = data
            .map(|data| {
                self.conversations
                    .follow_guarded(data, key, &tree.path, starting)
            })
            .transpose()
            .map_err(|error| Fault::said(Code::ConversationStartUnsafe, error))?;
        if let (Some(follower), Some(thread)) = (&follower, thread) {
            follower.resumed(thread);
        }
        let hearing = follower.clone();
        let checkout = tree.clone();
        let working = follower.clone();
        let activity = data.and_then(|_| {
            Activity::listen_with_news(
                self.news.clone(),
                move |talk, start_ms| {
                    if let Some(follower) = &hearing {
                        if let Some(talk) = talk.filter(|_| checkout.verify().is_ok()) {
                            follower.heard_at(talk, start_ms);
                        } else {
                            follower.unsure();
                        }
                    }
                },
                move || {
                    if let Some(follower) = &working {
                        follower.worked();
                    }
                },
            )
            .ok()
        });
        if let (Some(activity), Ok(program)) = (&activity, std::env::current_exe()) {
            codex::hook::attach(&mut command, &program, &activity.socket_path());
        }
        Ok(Prepared {
            assignment: None,
            command: Some(command),
            activity,
            claude_activity: None,
            follower,
            thread,
        })
    }
}

impl Session {
    fn opened(&mut self) -> Opened {
        let (state, failed) = match self.pty.poll_child() {
            Ok(Some(status)) => {
                if !self.ended_told {
                    self.ended_told = true;
                    if let Some(news) = &self.news {
                        news.note(if status.success() {
                            forest_news::Kind::Ended
                        } else {
                            forest_news::Kind::Error
                        });
                    }
                }
                self.finish_hooks();
                (Status::Exited, !status.success())
            }
            Ok(None) => (Status::Running, false),
            Err(_) => (Status::Unknown, false),
        };
        let size = self.pty.size();
        Opened {
            id: self.id,
            agent: self.agent,
            state,
            cols: size.cols,
            rows: size.rows,
            sent: self.pty.output.sent(),
            failed: failed
                && self.resumed
                && match self.agent {
                    Agent::Shell => false,
                    Agent::Codex => !self.pty.output.progress().0,
                    Agent::ClaudeCode => !self
                        .claude_activity
                        .as_ref()
                        .is_some_and(claude_activity::Activity::started),
                },
            task_unconfirmed: self.claude_task_unconfirmed(&self.claude_task_status(), state),
        }
    }

    fn signals(&self) -> (Option<Report>, Option<Waiting>, Option<u64>) {
        if self.agent == Agent::ClaudeCode {
            self.claude_activity
                .as_ref()
                .map_or((None, None, None), claude_activity::Activity::snapshot)
        } else {
            let (waiting, ended) = self.pty.output.wait_status();
            (
                self.activity.as_ref().and_then(Activity::report),
                waiting,
                ended,
            )
        }
    }

    fn claude_task_status(&self) -> claude_activity::TaskStatus {
        self.claude_activity.as_ref().map_or(
            claude_activity::TaskStatus {
                unconfirmed: true,
                ..Default::default()
            },
            claude_activity::Activity::task_status,
        )
    }

    fn claude_task_unconfirmed(&self, task: &claude_activity::TaskStatus, state: Status) -> bool {
        self.agent == Agent::ClaudeCode
            && !task.received
            && (task.unconfirmed || matches!(state, Status::Exited))
            && self
                .assignment
                .as_ref()
                .is_some_and(assignment::AssignedWork::pending)
    }

    /// Notes work that no hook has told about, once `patience` has passed since it began.
    fn follow(&self, patience: Duration) {
        let worked = self.pty.output.progress().1;
        let since = |time| SystemTime::now().duration_since(time).unwrap_or(HOOK_TAKES);
        if let Some(activity) = &self.activity {
            if worked.is_some_and(|time| since(time) >= patience) {
                activity.worked();
            }
        }
    }

    fn finish_hooks(&mut self) {
        if let Some(hooks) = self
            .claude_activity
            .as_mut()
            .and_then(claude_activity::Activity::finish)
        {
            self.finishing = Some(hooks);
        }
        let worked = self.pty.output.progress().1.is_some();
        let follower = self.follower.take();
        if let Some(activity) = self.activity.take() {
            if let Some(assignment) = &mut self.assignment {
                assignment.remember(&self.tree.path, activity.review_target(), activity.report());
            }
            self.finishing = Some(activity.finish(follower, worked));
        } else if let Some(follower) = follower {
            // The socket could not start. Record unobserved work without doing disk I/O here.
            self.finishing = Some(thread::spawn(move || {
                if worked {
                    follower.worked();
                }
            }));
        }
    }
}

impl Terminals {
    fn starting(&mut self, matches: impl Fn(&Worktree) -> bool) -> usize {
        self.starting
            .retain(|_, (_, done)| matches!(done.try_recv(), Err(mpsc::TryRecvError::Empty)));
        self.starting
            .values()
            .filter(|(tree, _)| matches(tree))
            .count()
    }

    fn remove(&mut self, id: &str) {
        if let Some(session) = self.sessions.remove(id) {
            self.retire(session);
        }
    }

    fn retire(&mut self, mut session: Session) {
        self.retired.retain(|(_, worker)| !worker.is_finished());
        let tree = (!matches!(session.opened().state, Status::Exited)
            || session.activity.is_some()
            || (session.claude_activity.is_some() && session.finishing.is_none())
            || session.follower.is_some()
            || session
                .finishing
                .as_ref()
                .is_some_and(|hooks| !hooks.is_finished()))
        .then(|| session.tree.clone());
        self.retired.push((
            tree,
            thread::spawn(move || {
                session.finish_hooks();
                let hooks = session.finishing.take();
                drop(session);
                if let Some(hooks) = hooks {
                    let _ = hooks.join();
                }
            }),
        ));
    }

    fn hooks_finishing(&mut self, tree: &Worktree) -> bool {
        self.hooks_finishing_for(tree, false)
    }

    fn hooks_finishing_for(&mut self, tree: &Worktree, same_session: bool) -> bool {
        let matches =
            |prior: &Worktree| tree.same_checkout(prior) && (!same_session || tree.id == prior.id);
        self.retired.retain(|(_, worker)| !worker.is_finished());
        self.retired
            .iter()
            .any(|(prior, _)| prior.as_ref().is_some_and(matches))
            || self.sessions.values().any(|session| {
                matches(&session.tree)
                    && session
                        .finishing
                        .as_ref()
                        .is_some_and(|hooks| !hooks.is_finished())
            })
    }

    fn removing(&mut self, tree: &Worktree) -> bool {
        self.removing
            .retain(|(_, done)| matches!(done.try_recv(), Err(mpsc::TryRecvError::Empty)));
        self.removing.iter().any(|(one, _)| tree.same_checkout(one))
    }

    /// Why a worktree cannot be removed now, as far as its sessions go. One whose process could not
    /// be checked counts as running.
    pub fn keeps(&mut self, tree: &Worktree) -> Option<Fault> {
        let starting = self.starting(|one| tree.same_checkout(one));
        let running = self
            .sessions
            .values_mut()
            .filter_map(|session| {
                (tree.same_checkout(&session.tree)
                    && !matches!(session.opened().state, Status::Exited))
                .then_some(())
            })
            .count();
        if starting + running > 0 {
            return Some(Fault::with(Code::WorktreeSession, starting + running));
        }
        if self.hooks_finishing(tree) {
            return Some(Code::ConversationChecking.into());
        }
        self.removing(tree).then(|| Code::WorktreeRemoving.into())
    }

    /// No session starts in the worktree until the answer is dropped. The lock is free meanwhile, so
    /// that the other sessions go on.
    pub fn begin_removal(&mut self, tree: &Worktree) -> Result<mpsc::Sender<()>, Fault> {
        if self.shutting_down {
            return Err(Code::Quitting.into());
        }
        if let Some(reason) = self.keeps(tree) {
            return Err(reason);
        }
        let (send, done) = mpsc::channel();
        self.removing.push((tree.clone(), done));
        Ok(send)
    }

    /// Lets go of the ended sessions of a worktree that was removed. Its conversation is on disk, so
    /// the caller releases the terminal lock before forgetting that.
    pub fn forget_worktree(
        &mut self,
        tree: &Worktree,
    ) -> (Conversations, claude_conversation::Store) {
        let ids: Vec<_> = self
            .sessions
            .iter()
            .filter(|(_, session)| tree.same_checkout(&session.tree))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.remove(&id);
        }
        (self.conversations(tree), self.claude_records(tree))
    }

    pub fn claude_records(&self, tree: &Worktree) -> claude_conversation::Store {
        if tree.is_secondary_session() {
            self.secondary_claude_records.clone()
        } else {
            self.claude_records.clone()
        }
    }

    fn conversations(&self, tree: &Worktree) -> Conversations {
        if tree.is_secondary_session() {
            self.secondary_conversations.clone()
        } else {
            self.conversations.clone()
        }
    }

    pub fn check_room(&mut self, room: &mut crate::workspace::Room) {
        let mut live = 0;
        let chosen = self
            .sessions
            .values_mut()
            .filter(|one| one.tree.place_id() == room.id)
            .map(|session| {
                let opened = session.opened();
                live += usize::from(!matches!(opened.state, Status::Exited));
                let (report, waiting, _) = session.signals();
                (priority(opened.state, report, &waiting), opened.id, opened)
            })
            .max_by_key(|(rank, id, _)| (*rank, *id));
        room.live_sessions = live;
        if let Some((_, _, opened)) = chosen {
            room.session_id = Some(opened.id);
            room.agent = Some(opened.agent);
            room.state = opened.state;
        }
    }

    #[cfg(test)]
    fn status(&mut self, worktree_id: &str) -> Status {
        self.sessions
            .get_mut(worktree_id)
            .map_or(Status::Idle, |session| session.opened().state)
    }

    pub fn missing_sessions(
        &mut self,
        rooms: &[crate::workspace::Room],
        now: Instant,
    ) -> (Vec<u32>, bool) {
        let present: HashSet<_> = rooms.iter().map(|room| room.id.as_str()).collect();
        let mut live = Vec::new();
        let mut ended = Vec::new();
        let mut expired = Vec::new();
        for (id, session) in &mut self.sessions {
            if present.contains(session.tree.place_id()) {
                session.missing_since = None;
                continue;
            }
            if !matches!(session.opened().state, Status::Exited) {
                live.push(session.id);
                continue;
            }
            let since = *session.missing_since.get_or_insert(now);
            if now.saturating_duration_since(since) >= MISSING_ENDED_AGE {
                expired.push(id.clone());
                continue;
            }
            ended.push((since, session.id, id.clone()));
        }
        for id in expired {
            self.remove(&id);
        }
        let unavailable = !live.is_empty();
        ended.sort_unstable_by_key(|entry| std::cmp::Reverse((entry.0, entry.1)));
        for (index, (_, session_id, room_id)) in ended.into_iter().enumerate() {
            if index < MISSING_ENDED_LIMIT {
                live.push(session_id);
            } else {
                self.remove(&room_id);
            }
        }
        live.sort_unstable();
        (live, unavailable)
    }

    /// Sessions of a project that may be running, wherever its worktrees are by now.
    pub fn live_in(&mut self, project_id: &str) -> usize {
        let starting = self.starting(|tree| tree.project_id() == project_id);
        starting
            + self
                .sessions
                .values_mut()
                .filter(|session| session.tree.project_id() == project_id)
                .filter_map(|session| {
                    (!matches!(session.opened().state, Status::Exited)).then_some(())
                })
                .count()
    }

    /// Called after unregistering under the same lock that ruled out live sessions.
    pub fn forget_project(&mut self, project_id: &str) {
        let ids: Vec<_> = self
            .sessions
            .iter()
            .filter(|(_, session)| session.tree.project_id() == project_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.remove(&id);
        }
    }

    pub fn attach(&mut self, tree: &Worktree) -> Result<Option<Opened>, Fault> {
        tree.verify()?;
        Ok(self.sessions.get_mut(&tree.id).map(Session::opened))
    }

    pub fn close(
        &mut self,
        tree: &Worktree,
        id: Option<u32>,
        confirmed: bool,
        save: impl FnOnce(Option<Agent>) -> Result<(), Fault>,
    ) -> Result<bool, Fault> {
        if self.starting(|prior| tree.same_session(prior)) != 0 {
            return Err(Code::ConversationChecking.into());
        }
        let agent = match (self.sessions.get_mut(&tree.id), id) {
            (Some(session), Some(id)) if session.id == id => {
                if !confirmed && !matches!(session.opened().state, Status::Exited) {
                    return Ok(false);
                }
                Some(session.agent)
            }
            (None, None) => None,
            _ => return Err(Code::SessionGone.into()),
        };
        save(agent)?;
        self.remove(&tree.id);
        Ok(true)
    }

    pub fn attached_in(&mut self, tree: &Worktree) -> Vec<(String, Opened)> {
        self.sessions
            .iter_mut()
            .filter_map(|(key, session)| {
                (tree.id == session.tree.place_id()).then(|| (key.clone(), session.opened()))
            })
            .collect()
    }

    pub fn check_agent_change(&mut self, tree: &Worktree) -> Result<(), Fault> {
        if self.shutting_down {
            return Err(Code::Quitting.into());
        }
        if self.removing(tree) {
            return Err(Code::WorktreeRemoving.into());
        }
        match self.conversation_check(tree) {
            Ok(_) => Ok(()),
            Err(_) => Err(Code::AgentBusy.into()),
        }
    }

    /// A conversation lookup can touch disk, so the caller releases the terminal lock first.
    pub fn conversation_check(&mut self, tree: &Worktree) -> Result<Conversations, Offer> {
        if self.sessions.values_mut().any(|session| {
            tree.same_session(&session.tree) && !matches!(session.opened().state, Status::Exited)
        }) {
            return Err(Offer::None);
        }
        if self.hooks_finishing_for(tree, true)
            || self.starting(|prior| tree.same_session(prior)) != 0
        {
            return Err(Offer::Checking);
        }
        Ok(self.conversations(tree))
    }

    #[cfg(test)]
    fn offer(&mut self, workspace: &Workspace, tree: &Worktree) -> Result<Offer, Fault> {
        Ok(match self.conversation_check(tree) {
            Ok(conversations) => conversations.offer(workspace.data(), &tree.checkout()?, None),
            Err(offer) => offer,
        })
    }

    #[cfg(test)]
    fn start_with(
        &mut self,
        tree: Worktree,
        previous_id: Option<u32>,
        cols: u16,
        rows: u16,
        command: impl FnOnce(&Path) -> Result<CommandBuilder, Fault>,
    ) -> Result<Opened, Fault> {
        self.start_in(None, tree, previous_id, false, cols, rows, |cwd, _| {
            command(cwd)
        })
    }

    /// `command` gets the conversation to go on with. `data` is where conversations are remembered.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    fn start_in(
        &mut self,
        data: Option<&Path>,
        tree: Worktree,
        previous_id: Option<u32>,
        resume: bool,
        cols: u16,
        rows: u16,
        command: impl FnOnce(&Path, Option<Thread>) -> Result<CommandBuilder, Fault>,
    ) -> Result<Opened, Fault> {
        match self.begin_start(tree, previous_id, resume, cols, rows, Agent::Codex)? {
            StartCheck::Existing(opened) => Ok(opened),
            StartCheck::New(start) => {
                let mut prepared = start.prepare_with(data, None, command);
                self.finish_start(&start, &mut prepared)
            }
        }
    }

    pub fn check_start_allowed(&mut self, tree: &Worktree) -> Result<(), Fault> {
        if self.shutting_down {
            return Err(Code::Quitting.into());
        }
        if self.removing(tree) {
            return Err(Code::WorktreeRemoving.into());
        }
        Ok(())
    }

    pub fn begin_start(
        &mut self,
        tree: Worktree,
        previous_id: Option<u32>,
        resume: bool,
        cols: u16,
        rows: u16,
        agent: Agent,
    ) -> Result<StartCheck, Fault> {
        self.check_start_allowed(&tree)?;
        tree.verify()?;
        if let Some(session) = self.sessions.get_mut(&tree.id) {
            let opened = session.opened();
            if previous_id != Some(opened.id)
                || !matches!(opened.state, Status::Exited)
                || !session.pty.output.acknowledged_end()
            {
                return Ok(StartCheck::Existing(opened));
            }
        }
        if self.sessions.iter_mut().any(|(_, session)| {
            session.tree.place_id() != tree.place_id()
                && tree.same_checkout(&session.tree)
                && !matches!(session.opened().state, Status::Exited)
        }) {
            return Err(Code::SessionElsewhere.into());
        }
        if self.hooks_finishing_for(&tree, true)
            || self.starting(|prior| tree.same_session(prior)) != 0
        {
            return Err(Code::ConversationChecking.into());
        }
        let starting = self.starting(|_| true);
        let live = self
            .sessions
            .values_mut()
            .filter_map(|session| (!matches!(session.opened().state, Status::Exited)).then_some(()))
            .count();
        if live + starting >= MAX_LIVE_SESSIONS {
            return Err(Fault::with(Code::SessionLimit, MAX_LIVE_SESSIONS));
        }
        let size = grid(cols, rows)?;
        self.next_id = self.next_id.checked_add(1).ok_or(Code::Terminal)?;
        let (send, done) = mpsc::channel();
        self.starting.insert(self.next_id, (tree.clone(), done));
        Ok(StartCheck::New(Box::new(Start {
            id: self.next_id,
            agent,
            news: None,
            conversations: self.conversations(&tree),
            claude_records: self.claude_records(&tree),
            tree,
            size,
            resume,
            claude_claims: self.claude_claims.clone(),
            _done: send,
        })))
    }

    pub fn finish_start(
        &mut self,
        start: &Start,
        prepared: &mut Result<Prepared, Fault>,
    ) -> Result<Opened, Fault> {
        if self.shutting_down {
            return Err(Code::Quitting.into());
        }
        let prepared = prepared.as_mut().map_err(|error| error.clone())?;
        start.tree.verify()?;
        let assigned = prepared.assignment.is_some();
        let pty = Pty::spawn_with_news(
            prepared.command.take().expect("one launch"),
            &start.tree.path,
            start.size,
            start.news.clone(),
            assigned,
            start.agent,
        )?;
        let mut session = Session {
            id: start.id,
            agent: start.agent,
            news: start.news.clone(),
            ended_told: false,
            pty,
            tree: start.tree.clone(),
            activity: prepared.activity.take(),
            claude_activity: prepared.claude_activity.take(),
            finishing: None,
            follower: prepared.follower.take(),
            missing_since: None,
            resumed: start.resume,
            review: review::Review::default(),
            assignment: prepared.assignment.take(),
        };
        if let Err(error) = session.tree.verify() {
            self.retire(session);
            return Err(if assigned {
                Code::TaskUncertain.into()
            } else {
                error
            });
        }
        let opened = session.opened();
        self.remove(&session.tree.id);
        self.sessions.insert(session.tree.id.clone(), session);
        Ok(opened)
    }

    pub fn activity_by_session(&mut self) -> HashMap<String, Condition> {
        self.sessions
            .iter_mut()
            .map(|(id, session)| {
                session.follow(HOOK_TAKES);
                let claude_task = session.claude_task_status();
                let assigned_work = session.assignment.as_mut().and_then(|assignment| {
                    if session.agent == Agent::ClaudeCode {
                        assignment.observe_claude(claude_task.received, claude_task.active);
                    } else {
                        let activity = session.activity.as_ref();
                        let report = activity.and_then(Activity::report);
                        let target = activity.and_then(Activity::review_target);
                        if let Some(accepted) =
                            assignment.observe(&session.tree.path, target, report)
                        {
                            self.accepted_tasks
                                .push((session.tree.is_secondary_session(), accepted));
                        }
                    }
                    assignment.summary().map(str::to_owned)
                });
                // Codex cannot take back its last status when it is killed.
                let state = session.opened().state;
                let running = matches!(state, Status::Running);
                let (report, waiting, ended_wait) = session.signals();
                let condition = Condition {
                    session_id: session.id,
                    session_key: id.clone(),
                    rank: priority(state, report, &waiting),
                    report: report.filter(|_| running || session.agent == Agent::Codex),
                    waiting: waiting.filter(|_| running),
                    ended_wait,
                    assigned_work: assigned_work.filter(|_| {
                        running
                            && (session.agent == Agent::Codex || report == Some(Report::Working))
                    }),
                    task_unconfirmed: session.claude_task_unconfirmed(&claude_task, state),
                };
                (id.clone(), condition)
            })
            .collect()
    }

    /// The conversation meter of every running session that has one, for its tokens.
    pub fn meters(&self) -> Vec<(String, crate::tokens::Meter)> {
        self.sessions
            .iter()
            .filter(|(_, session)| !session.pty.released)
            .filter_map(|(key, session)| {
                let codex = session.activity.as_ref().map(|one| &one.meter);
                let claude = session.claude_activity.as_ref().map(|one| &one.meter);
                Some((key.clone(), codex.or(claude)?.clone()))
            })
            .collect()
    }

    /// The process of every running session, for its processor time.
    pub fn processes(&self) -> Vec<crate::load::Session> {
        self.sessions
            .iter()
            // An ended program's number may go to another process.
            .filter(|(_, session)| !session.pty.released)
            .filter_map(|(key, session)| {
                Some(crate::load::Session {
                    key: key.clone(),
                    pid: session.pty.process.id()?,
                    used: session.pty.process.processor_time(),
                })
            })
            .collect()
    }

    pub fn activity(&mut self) -> HashMap<String, Condition> {
        let mut visible: HashMap<String, Condition> = HashMap::new();
        for (key, state) in self.activity_by_session() {
            let place = key.split_once('.').map_or(key.as_str(), |(place, _)| place);
            let prior = visible
                .entry(place.to_owned())
                .or_insert_with(|| state.clone());
            if (state.rank, state.session_id) > (prior.rank, prior.session_id) {
                *prior = state.clone();
            }
            visible.insert(format!("@{key}"), state);
        }
        visible
    }

    pub fn take_accepted_tasks(&mut self) -> Vec<(bool, String)> {
        std::mem::take(&mut self.accepted_tasks)
    }

    pub fn ending(&mut self) -> Vec<Ending> {
        if self.shutting_down {
            return Vec::new();
        }
        self.sessions
            .values_mut()
            .filter_map(|session| {
                let Opened { id, state, .. } = session.opened();
                let waiting = matches!(state, Status::Running)
                    && if session.agent == Agent::ClaudeCode {
                        session
                            .claude_activity
                            .as_ref()
                            .is_some_and(|activity| activity.snapshot().1.is_some())
                    } else {
                        session.pty.output.waiting().is_some()
                    };
                (!matches!(state, Status::Exited)).then_some(Ending { id, state, waiting })
            })
            .collect()
    }

    /// Lets the app quit if the user agreed to end every session there is by now. Nothing can
    /// start afterwards, unless the window stays and the approval is taken back.
    pub fn approve_quit(&mut self, agreed: &[u32]) -> bool {
        let approved = self.ending().iter().all(|one| agreed.contains(&one.id));
        self.shutting_down |= approved;
        approved
    }

    pub fn approve_quit_unread(&mut self) {
        self.shutting_down = true;
    }

    /// Takes an approval back. Not for an app that is already exiting.
    pub fn cancel_quit(&mut self) {
        self.shutting_down = false;
    }

    /// What the window needs next: flags, the position to ask from after this, and the output.
    /// Flag 1 says the session ended and this was all, flag 2 that no window ever had some output
    /// before this, flag 4 that some is missing here, and flag 8 that an earlier conversation
    /// could not be opened, and flag 16 that an ended Claude task's receipt is unknown.
    pub fn read(
        &mut self,
        worktree_id: &str,
        id: u32,
        from: u64,
        hidden: bool,
    ) -> Result<Response, Fault> {
        self.packet(worktree_id, id, from, hidden)
            .map(Response::new)
    }

    fn packet(
        &mut self,
        worktree_id: &str,
        id: u32,
        from: u64,
        hidden: bool,
    ) -> Result<Vec<u8>, Fault> {
        let session = self.get(worktree_id, id)?;
        let taken = session.pty.output.take(from, hidden)?;
        let exited = session.pty.poll_child();
        let ended = taken.finished && exited.map_err(terminal_error)?.is_some();
        if let Some(error) = taken.failure {
            let code = if ended {
                Code::OutputUnreadable
            } else {
                Code::Terminal
            };
            return Err(Fault::said(code, error));
        }
        let opened = ended.then(|| session.opened());
        // Poll again rather than losing an observation already queued when Claude exited.
        let drained = session.agent != Agent::ClaudeCode
            || session
                .finishing
                .as_ref()
                .is_none_or(|hooks| hooks.is_finished());
        let ended = ended && drained;
        let failed = ended && opened.is_some_and(|opened| opened.failed);
        let task_unconfirmed = ended
            && session.agent == Agent::ClaudeCode
            && session.claude_task_unconfirmed(&session.claude_task_status(), Status::Exited);
        let mut packet = Vec::with_capacity(9 + taken.bytes.len());
        packet.push(
            u8::from(ended)
                | u8::from(taken.skipped) << 1
                | u8::from(taken.cut) << 2
                | u8::from(failed) << 3
                | u8::from(task_unconfirmed) << 4,
        );
        packet.extend(taken.next.to_le_bytes());
        packet.extend(taken.bytes);
        Ok(packet)
    }

    pub fn write(&mut self, worktree_id: &str, id: u32, bytes: &[u8]) -> Result<usize, Fault> {
        if bytes.len() > 8192 {
            return Err(Code::InputTooLarge.into());
        }
        let session = self.get(worktree_id, id)?;
        // xterm sends focus notifications while the review dialogue covers the terminal.
        if !bytes.is_empty() && !matches!(bytes, b"\x1b[I" | b"\x1b[O") {
            session.review.manual_input();
        }
        session.pty.write(bytes).map_err(terminal_error)
    }

    pub fn resize(
        &mut self,
        worktree_id: &str,
        id: u32,
        cols: u16,
        rows: u16,
    ) -> Result<(), Fault> {
        self.get(worktree_id, id)?.pty.resize(grid(cols, rows)?)
    }

    pub fn take_shutdown(&mut self) -> impl FnOnce() {
        self.shutting_down = true;
        let sessions = std::mem::take(&mut self.sessions);
        let retired = std::mem::take(&mut self.retired);
        let starting = std::mem::take(&mut self.starting);
        move || {
            let mut workers: Vec<_> = retired.into_iter().map(|(_, worker)| worker).collect();
            for mut session in sessions.into_values() {
                session.opened();
                session.finish_hooks();
                workers.extend(session.finishing.take());
            }
            for worker in workers {
                let _ = worker.join();
            }
            for (_, done) in starting.into_values() {
                let _ = done.recv();
            }
        }
    }

    #[cfg(test)]
    fn shutdown(&mut self) {
        self.take_shutdown()();
    }

    fn get(&mut self, worktree_id: &str, id: u32) -> Result<&mut Session, Fault> {
        let session = self
            .sessions
            .get_mut(worktree_id)
            .filter(|session| session.id == id)
            .ok_or(Code::SessionGone)?;
        session.tree.verify()?;
        Ok(session)
    }
}

fn priority(state: Status, report: Option<Report>, waiting: &Option<Waiting>) -> u8 {
    match state {
        Status::Running if waiting.is_some() => 3,
        Status::Running if report == Some(Report::Done) => 1,
        Status::Running | Status::Unknown => 2,
        _ => 0,
    }
}

fn grid(cols: u16, rows: u16) -> Result<PtySize, Fault> {
    if !(2..=500).contains(&cols) || !(2..=300).contains(&rows) {
        return Err(terminal_error(format!("{cols}x{rows}")));
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn terminal_error(error: impl std::fmt::Display) -> Fault {
    Fault::said(Code::Terminal, error)
}

struct Pty {
    output: Output,
    process: crate::pty::Pty,
    size: PtySize,
    /// The program has exited and the output is reading what is left.
    released: bool,
}

#[cfg(unix)]
fn shell_command() -> CommandBuilder {
    let mut command =
        CommandBuilder::new(std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into()));
    command.arg("-i");
    command
}

#[cfg(windows)]
fn shell_command() -> CommandBuilder {
    CommandBuilder::new(windows_shell(|name| std::env::var_os(name)))
}

#[cfg(any(windows, test))]
fn windows_shell(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> PathBuf {
    let set = |name| var(name).filter(|value| !value.is_empty());
    set("COMSPEC").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(set("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
            .join("System32")
            .join("cmd.exe")
    })
}

fn clear_parent_session(command: &mut CommandBuilder) {
    // The PTY starts its own session. A later tool in either CLI should not see the
    // identity of the process that started Mossband. Keep user-provided settings.
    for key in codex::PARENT_SESSION_VARS.into_iter().chain([
        "CLAUDECODE",
        "CLAUDE_CODE_CHILD_SESSION",
        "CLAUDE_CODE_SESSION_ID",
    ]) {
        command.env_remove(key);
    }
    for (key, _) in
        std::env::vars_os().filter(|(key, _)| key.to_string_lossy().starts_with("ORCA_"))
    {
        command.env_remove(key);
    }
}

impl Pty {
    #[cfg(test)]
    fn spawn(command: CommandBuilder, cwd: &Path, size: PtySize) -> Result<Self, Fault> {
        Self::spawn_with_news(command, cwd, size, None, false, Agent::Codex)
    }

    fn spawn_with_news(
        mut command: CommandBuilder,
        cwd: &Path,
        size: PtySize,
        news: Option<Reporter>,
        private: bool,
        agent: Agent,
    ) -> Result<Self, Fault> {
        command.cwd(cwd);
        command.env("PWD", cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        if ["LANG", "LC_ALL", "LC_CTYPE"]
            .into_iter()
            .all(|key| std::env::var_os(key).is_none())
        {
            command.env("LANG", "en_US.UTF-8");
        }
        clear_parent_session(&mut command);
        // Some PTY launch errors include the complete command in their diagnostic context.
        let (process, received) = crate::pty::Pty::spawn(command, size).map_err(|error| {
            if private {
                Fault::from(Code::Terminal)
            } else {
                terminal_error(error)
            }
        })?;
        let output = Output::follow_with_news(received, news, agent == Agent::Codex)
            .map_err(terminal_error)?;
        Ok(Self {
            output,
            process,
            size,
            released: false,
        })
    }

    fn size(&self) -> PtySize {
        self.process.size().unwrap_or(self.size)
    }

    fn poll_child(&mut self) -> io::Result<Option<portable_pty::ExitStatus>> {
        let status = self.process.try_wait()?;
        if status.is_some() {
            self.size = self.size();
            if let Some(terminal) = self.process.release() {
                self.released = true;
                self.output.drain(terminal);
            }
        }
        Ok(status)
    }

    fn resize(&mut self, size: PtySize) -> Result<(), Fault> {
        // The screen may still be displaying the final output when the terminal starts draining.
        if self.released {
            return Ok(());
        }
        self.process.resize(size).map_err(terminal_error)?;
        self.size = size;
        Ok(())
    }

    fn write(&self, bytes: &[u8]) -> io::Result<usize> {
        self.process.try_write(bytes)
    }

    /// Whether the program has written something the output has not kept yet.
    fn output_pending(&self) -> bool {
        self.process.output_pending()
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        // Nothing takes output once the tab is closing.
        self.output.stop();
        debug_assert!(self.output.stopped());
        let _ = self.process.stop();
    }
}

// The fixtures are shell scripts.
#[cfg(unix)]
#[cfg(test)]
mod tests {
    use super::*;
    use portable_pty::Child;
    use std::{os::unix::fs::PermissionsExt, time::Instant};

    #[test]
    fn the_windows_shell_is_comspec_or_cmd_from_system32() {
        let shell = |set: &[(&str, &str)]| {
            windows_shell(|name| {
                let found = set.iter().find(|(known, _)| *known == name);
                found.map(|(_, value)| value.into())
            })
        };
        assert_eq!(shell(&[("COMSPEC", "other.exe")]), Path::new("other.exe"));
        let system = Path::new("root").join("System32").join("cmd.exe");
        assert_eq!(shell(&[("SystemRoot", "root")]), system);
        assert_eq!(shell(&[("COMSPEC", ""), ("SystemRoot", "root")]), system);
        assert!(shell(&[]).starts_with(r"C:\Windows"));
    }

    const PTY_SETUP_TIMEOUT: Duration = Duration::from_secs(30);

    #[test]
    fn both_agent_ptys_drop_parent_markers_and_keep_user_settings() {
        let folder = tempfile::tempdir().unwrap();
        for agent in [Agent::Codex, Agent::ClaudeCode] {
            let mut command = CommandBuilder::new("/bin/sh");
            command.args([
                "-c",
                r#"
test -z "${CLAUDECODE+x}${CLAUDE_CODE_CHILD_SESSION+x}${CLAUDE_CODE_SESSION_ID+x}" || exit 41
test -z "${CODEX_CI+x}${CODEX_SESSION_ID+x}${CODEX_THREAD_ID+x}${CODEX_TOOL_CALL_ID+x}" || exit 42
test "$CLAUDE_CONFIG_DIR" = fixture &&
test "$CLAUDE_CODE_ENTRYPOINT" = fixture &&
test "$ANTHROPIC_API_KEY" = fixture &&
test "$ANTHROPIC_MODEL" = fixture &&
test "$CODEX_HOME" = fixture
"#,
            ]);
            for key in [
                "CLAUDECODE",
                "CLAUDE_CODE_CHILD_SESSION",
                "CLAUDE_CODE_SESSION_ID",
                "CODEX_CI",
                "CODEX_SESSION_ID",
                "CODEX_THREAD_ID",
                "CODEX_TOOL_CALL_ID",
                "CLAUDE_CONFIG_DIR",
                "CLAUDE_CODE_ENTRYPOINT",
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_MODEL",
                "CODEX_HOME",
            ] {
                command.env(key, "fixture");
            }
            let size = PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            };
            let mut pty =
                Pty::spawn_with_news(command, folder.path(), size, None, false, agent).unwrap();
            let status = pty.process.child.wait().unwrap();
            assert!(status.success(), "{agent:?}: {status:?}");
        }
    }

    #[test]
    fn claude_starts_in_the_worktree_with_no_codex_activity_or_arguments() {
        use crate::workspace::tests::Fixture;
        use std::fs;

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let bin = fixture.dir.path().join("fake cli");
        fs::create_dir(&bin).unwrap();
        let executable = bin.join("claude");
        fs::write(&executable, include_bytes!("../tests/fixtures/claude")).unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();

        let mut terminals = Terminals::default();
        let StartCheck::New(start) = terminals
            .begin_start(tree.clone(), None, false, 80, 24, Agent::ClaudeCode)
            .unwrap()
        else {
            panic!("expected a new start");
        };
        assert_eq!(
            terminals.check_agent_change(&tree).unwrap_err().code,
            Code::AgentBusy
        );
        assert_eq!(
            terminals
                .begin_start(tree.clone(), None, false, 80, 24, Agent::ClaudeCode)
                .err()
                .unwrap()
                .code,
            Code::ConversationChecking
        );
        let mut prepared = start.prepare_claude(workspace.data(), &[bin]);
        let opened = terminals.finish_start(&start, &mut prepared).unwrap();
        assert_eq!(opened.agent, Agent::ClaudeCode);
        terminals.write(&room.id, opened.id, b"cwd\nosc\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut from = 0;
        let mut bytes = Vec::new();
        loop {
            let packet = terminals.sessions[&room.id]
                .pty
                .output
                .take(from, false)
                .unwrap();
            from = packet.next;
            bytes.extend(packet.bytes);
            let output = String::from_utf8_lossy(&bytes);
            if output.contains("ignored-status") {
                assert!(output.contains("FAKE CLAUDE READY"));
                assert!(output.contains(&format!("cwd={}", tree.path.display())));
                break;
            }
            assert!(Instant::now() < deadline, "{output}");
            thread::sleep(Duration::from_millis(10));
        }
        let conditions = terminals.activity();
        assert!(conditions[&room.id].waiting.is_none());
        assert!(conditions[&room.id].report.is_none());
        assert!(!workspace.data().join("conversations.json").exists());
        assert!(!workspace.data().join("conversations-in-progress").exists());
    }

    #[test]
    fn failed_claude_resume_keeps_the_output_and_does_not_start_new() {
        use crate::workspace::tests::Fixture;
        use std::{fs, os::unix::fs::PermissionsExt};

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let bin = fixture.dir.path().join("isolated cli");
        fs::create_dir(&bin).unwrap();
        let executable = bin.join("claude");
        fs::write(&executable, include_bytes!("../tests/fixtures/claude")).unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        let record = claude_conversation::Record::new(workspace.data(), &tree).unwrap();
        let original = claude_conversation::new_id().unwrap();
        record.remember(original).unwrap();
        let mut terminals = Terminals::default();
        let StartCheck::New(start) = terminals
            .begin_start(tree.clone(), None, true, 80, 24, Agent::ClaudeCode)
            .unwrap()
        else {
            panic!("expected a new resume attempt");
        };
        let draft = serde_json::from_value(serde_json::json!({
            "id": "fixture", "text": "preserved task", "agent": "claude-code",
            "created": 0, "name": "fixture", "stage": "starting"
        }))
        .unwrap();
        let mut prepared = start.prepare_claude_for_task(
            workspace.data(),
            &[bin],
            Some((
                &draft,
                Box::new(|| panic!("failed resume issued a receipt")),
            )),
        );
        let newer = claude_conversation::new_id().unwrap();
        record.remember(newer).unwrap();
        assert_eq!(
            prepared
                .as_ref()
                .unwrap()
                .command
                .as_ref()
                .unwrap()
                .get_argv()[2]
                .to_str(),
            Some(original.to_string().as_str())
        );
        let id = terminals.finish_start(&start, &mut prepared).unwrap().id;
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut from = 0;
        let mut output = Vec::new();
        loop {
            let packet = terminals.packet(&room.id, id, from, false).unwrap();
            output.extend_from_slice(&packet[9..]);
            from = u64::from_le_bytes(packet[1..9].try_into().unwrap());
            if packet[0] & 1 != 0 {
                assert_ne!(packet[0] & 8, 0);
                assert_ne!(packet[0] & 16, 0);
                assert!(terminals.take_accepted_tasks().is_empty());
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        assert!(String::from_utf8_lossy(&output).contains(&format!(
            "No conversation found with session ID: {original}"
        )));
        assert!(!String::from_utf8_lossy(&output).contains("FAKE CLAUDE READY"));
        assert_eq!(record.last().unwrap(), Some(newer));
    }

    fn ended_with_unfinished_hook() -> (
        crate::workspace::tests::Fixture,
        Worktree,
        Terminals,
        u32,
        std::sync::mpsc::Sender<()>,
    ) {
        use crate::workspace::tests::Fixture;
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&main.id).unwrap();
        let mut terminals = Terminals::default();
        let id = terminals
            .start_with(tree.clone(), None, 80, 24, |_| {
                Ok(CommandBuilder::new("/usr/bin/true"))
            })
            .unwrap()
            .id;
        let setup_deadline = Instant::now() + PTY_SETUP_TIMEOUT;
        let mut from = 0;
        loop {
            let packet = terminals.packet(&tree.id, id, from, false).unwrap();
            from = u64::from_le_bytes(packet[1..9].try_into().unwrap());
            if packet[0] & 1 != 0 {
                break;
            }
            assert!(Instant::now() < setup_deadline, "fixture PTY did not end");
            thread::sleep(Duration::from_millis(5));
        }
        let (release, paused) = std::sync::mpsc::channel();
        terminals.sessions.get_mut(&tree.id).unwrap().finishing = Some(thread::spawn(move || {
            let _ = paused.recv();
        }));
        (fixture, tree, terminals, id, release)
    }

    #[test]
    fn restarting_does_not_wait_for_the_final_hook_under_the_terminal_lock() {
        use std::sync::{mpsc, Mutex};
        let (_fixture, tree, terminals, id, release) = ended_with_unfinished_hook();
        let terminals = Mutex::new(terminals);
        let (returned, response) = mpsc::channel();
        thread::scope(|scope| {
            scope.spawn(|| {
                let result = terminals
                    .lock()
                    .unwrap()
                    .start_with(tree, Some(id), 80, 24, |_| {
                        Ok(CommandBuilder::new("/usr/bin/true"))
                    });
                returned.send(result).unwrap();
            });
            let result = response.recv_timeout(Duration::from_millis(400));
            let available = terminals.try_lock().is_ok();
            release.send(()).unwrap();
            assert!(
                result.is_ok() && available,
                "restart kept terminal requests waiting for the hook"
            );
        });
    }

    #[test]
    fn quitting_waits_until_a_prepared_start_cleans_up_its_marker() {
        use crate::workspace::tests::Fixture;
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&main.id).unwrap();
        let mut terminals = Terminals::default();
        let StartCheck::New(start) = terminals
            .begin_start(tree.clone(), None, false, 80, 24, Agent::Codex)
            .unwrap()
        else {
            panic!("expected a preparation reservation");
        };
        let mut prepared = start.prepare_with(Some(workspace.data()), None, |_, _| {
            Ok(CommandBuilder::new("/usr/bin/true"))
        });
        assert!(prepared.is_ok());
        assert_eq!(terminals.live_in(tree.project_id()), 1);
        assert!(terminals.approve_quit(&[]));
        let finish = terminals.take_shutdown();
        thread::scope(|threads| {
            let (completed, waiting) = mpsc::channel();
            threads.spawn(move || {
                finish();
                completed.send(()).unwrap();
            });
            let prematurely_returned = waiting.recv_timeout(Duration::from_millis(100)).is_ok();
            let refused = terminals.finish_start(&start, &mut prepared);
            drop(prepared);
            drop(start);
            assert!(!prematurely_returned);
            assert!(matches!(refused, Err(fault) if fault.code == Code::Quitting));
            assert_eq!(waiting.recv_timeout(Duration::from_secs(3)), Ok(()));
        });
        assert_eq!(
            Conversations::default().of(workspace.data(), &tree.checkout().unwrap()),
            Ok(None)
        );
    }

    #[test]
    fn conversation_offer_stays_pending_until_the_final_hook_is_written() {
        let (fixture, tree, mut terminals, _, release) = ended_with_unfinished_hook();
        let workspace = fixture.workspace();
        let first = Thread::parse("00000000-0001-7000-8000-000000000001").unwrap();
        let last = Thread::parse("00000000-0002-7000-8000-000000000002").unwrap();
        let folder = conversation::number(tree.path.to_str().unwrap());
        let follower = terminals.conversations.follow(
            workspace.data(),
            tree.checkout().unwrap(),
            &tree.path,
            Some(0),
        );
        let talk = |thread| conversation::Talk {
            thread,
            folder,
            born: Some(folder),
            parent: None,
            side: false,
        };
        follower.heard(talk(first));

        let offer = terminals.offer(&workspace, &tree).unwrap();
        release.send(()).unwrap();
        terminals
            .sessions
            .get_mut(&tree.id)
            .unwrap()
            .finishing
            .take()
            .unwrap()
            .join()
            .unwrap();
        follower.heard(talk(last));
        assert_eq!(serde_json::to_value(offer).unwrap(), "checking");
        assert_eq!(terminals.offer(&workspace, &tree).unwrap(), Offer::Ready);
        assert_eq!(
            terminals
                .conversations
                .of(workspace.data(), &tree.checkout().unwrap()),
            Ok(Some(last))
        );
    }

    #[test]
    fn ended_output_survives_a_worktree_round_trip_and_expires_after_removal() {
        use crate::workspace::tests::{fixture_git, Fixture};
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let room = workspace.create(&main.id, "missing-history").unwrap();
        let tree = workspace.resolve(&room.id).unwrap();
        let original = tree.path.clone();
        let moved = original.with_file_name("moved-history");
        let mut terminals = Terminals::default();
        let opened = terminals
            .start_with(tree, None, 80, 24, |_| {
                let mut command = CommandBuilder::new("/bin/sh");
                command.args(["-c", "printf retained-history"]);
                Ok(command)
            })
            .unwrap();
        let setup_deadline = Instant::now() + PTY_SETUP_TIMEOUT;
        while !matches!(terminals.status(&room.id), Status::Exited) {
            assert!(Instant::now() < setup_deadline, "fixture PTY did not exit");
            thread::sleep(Duration::from_millis(5));
        }
        fixture_git(
            &fixture.repo,
            &[
                "worktree",
                "move",
                original.to_str().unwrap(),
                moved.to_str().unwrap(),
            ],
        );
        let now = Instant::now();
        let snapshot = workspace.snapshot(true).unwrap();
        assert_eq!(
            terminals.missing_sessions(&snapshot.rooms, now),
            (vec![opened.id], false)
        );
        assert!(terminals.sessions[&room.id].activity.is_none());
        fixture_git(
            &fixture.repo,
            &[
                "worktree",
                "move",
                moved.to_str().unwrap(),
                original.to_str().unwrap(),
            ],
        );
        let returned = workspace.resolve(&room.id).unwrap();
        assert_eq!(terminals.attach(&returned).unwrap().unwrap().id, opened.id);
        terminals.missing_sessions(&workspace.snapshot(true).unwrap().rooms, now);
        let deadline = Instant::now() + Duration::from_secs(5);
        let packet = loop {
            let packet = terminals.packet(&room.id, opened.id, 0, false).unwrap();
            if packet.len() > 9 {
                break packet;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        };
        assert!(String::from_utf8_lossy(&packet[9..]).contains("retained-history"));
        fixture_git(
            &fixture.repo,
            &["worktree", "remove", original.to_str().unwrap()],
        );
        let snapshot = workspace.snapshot(true).unwrap();
        assert_eq!(
            terminals.missing_sessions(&snapshot.rooms, now),
            (vec![opened.id], false)
        );
        assert_eq!(
            terminals.missing_sessions(&snapshot.rooms, now + MISSING_ENDED_AGE),
            (vec![], false)
        );
        assert!(!terminals.sessions.contains_key(&room.id));
    }

    fn read_until(pty: &Pty, marker: &str) -> String {
        let mut output = Vec::new();
        let mut from = 0;
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            let packet = pty.output.take(from, false).unwrap();
            from = packet.next;
            output.extend(packet.bytes);
            if String::from_utf8_lossy(&output).contains(marker) {
                return String::from_utf8_lossy(&output).into_owned();
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "PTY did not write expected output: {}",
            String::from_utf8_lossy(&output)
        );
    }

    #[test]
    fn both_agents_open_a_pty_in_a_plain_place_without_git() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let folder = base.join("field notes");
        std::fs::create_dir(&folder).unwrap();
        crate::git_binary::TEST_PATH.with_borrow_mut(|path| *path = Some(base.join("missing")));
        let workspace = Workspace::new(base.join("app data"), Default::default());
        workspace.register(&folder).unwrap();
        let room = workspace.snapshot(false).unwrap().rooms.remove(0);
        assert!(!room.git);

        for agent in [Agent::Codex, Agent::ClaudeCode] {
            let mut terminals = Terminals::default();
            let tree = workspace.resolve(&room.id).unwrap();
            let StartCheck::New(start) = terminals
                .begin_start(tree, None, false, 80, 24, agent)
                .unwrap()
            else {
                panic!("a new terminal was expected");
            };
            let mut prepared = start.prepare_with(None, None, |cwd, _| {
                assert_eq!(cwd, folder);
                let mut command = CommandBuilder::new("/bin/sh");
                command.args(["-c", "test -t 0 && test -t 1 && pwd -P"]);
                Ok(command)
            });
            let opened = terminals.finish_start(&start, &mut prepared).unwrap();
            assert_eq!(opened.agent, agent);
            let listed = terminals.processes();
            assert_eq!((listed.len(), &listed[0].key), (1, &room.id));
            let session = terminals.sessions.get(&room.id).unwrap();
            assert!(read_until(&session.pty, folder.to_str().unwrap()).contains("field notes"));
        }
    }

    #[test]
    fn shell_is_interactive_respects_cwd_and_is_reaped_on_close() {
        #[cfg(target_os = "macos")]
        let mut shell = CommandBuilder::new("/bin/zsh");
        #[cfg(target_os = "macos")]
        shell.args(["-f", "-i"]);
        #[cfg(target_os = "linux")]
        let mut shell = CommandBuilder::new("/bin/sh");
        #[cfg(target_os = "linux")]
        shell.arg("-i");
        let repo = tempfile::tempdir().unwrap();
        let cwd = repo.path().canonicalize().unwrap();
        let mut pty = Pty::spawn(shell, &cwd, grid(80, 24).unwrap()).unwrap();
        let pid = pty.process.child.process_id().unwrap() as libc::pid_t;
        pty.resize(grid(73, 19).unwrap()).unwrap();
        pty.write(b"test -t 0 && printf '\\nPWD=%s size=%s\\n' \"$(pwd)\" \"$(stty size)\"\r")
            .unwrap();
        read_until(&pty, &format!("PWD={} size=19 73", cwd.display()));
        drop(pty);
        // SAFETY: signal 0 only reports whether the PID exists.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }
    fn wait_for_packet(
        terminals: &mut Terminals,
        room: &str,
        id: u32,
        marker: Option<&str>,
    ) -> String {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut captured = Vec::new();
        // On from what an earlier call was given.
        let mut from = terminals.sessions[room].pty.output.sent();
        while Instant::now() < deadline {
            let packet = terminals.packet(room, id, from, false).unwrap();
            from = u64::from_le_bytes(packet[1..9].try_into().unwrap());
            captured.extend_from_slice(&packet[9..]);
            let matches = marker.map_or(packet[0] == 1, |needle| {
                String::from_utf8_lossy(&captured).contains(needle)
            });
            if matches {
                return String::from_utf8(captured).unwrap();
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "expected {marker:?}, got {}",
            String::from_utf8_lossy(&captured)
        );
    }

    fn shown(terminals: &mut Terminals, room: &str) -> serde_json::Value {
        serde_json::to_value(terminals.activity()[room].report).unwrap()
    }

    fn waiting(terminals: &mut Terminals, room: &str) -> serde_json::Value {
        let waiting = serde_json::to_value(&terminals.activity()[room].waiting).unwrap();
        assert!(
            waiting.is_null()
                || waiting["seconds"].is_u64()
                    && waiting["number"].is_u64()
                    && waiting.as_object().unwrap().len() == 3
        );
        waiting["kind"].clone()
    }

    fn wait_until(terminals: &mut Terminals, room: &str, activity: &str) {
        let deadline = Instant::now() + Duration::from_secs(4);
        while shown(terminals, room) != activity {
            assert!(Instant::now() < deadline, "{}", shown(terminals, room));
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[derive(Debug)]
    struct Unreadable;

    impl portable_pty::ChildKiller for Unreadable {
        fn kill(&mut self) -> io::Result<()> {
            Err(io::Error::other("unreadable"))
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(Unreadable)
        }
    }

    impl Child for Unreadable {
        fn try_wait(&mut self) -> io::Result<Option<portable_pty::ExitStatus>> {
            Err(io::Error::other("unreadable"))
        }
        fn wait(&mut self) -> io::Result<portable_pty::ExitStatus> {
            Err(io::Error::other("unreadable"))
        }
        fn process_id(&self) -> Option<u32> {
            None
        }
    }

    fn shell(script: &str) -> CommandBuilder {
        let mut command = CommandBuilder::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    /// Everything from a position on, until the program has ended.
    fn rest(terminals: &mut Terminals, room: &str, id: u32, mut from: u64) -> Vec<u8> {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut output = Vec::new();
        loop {
            assert!(Instant::now() < deadline, "{} bytes", output.len());
            let packet = terminals.packet(room, id, from, false).unwrap();
            assert_eq!(packet[0] & 2, 0, "some of it was dropped");
            from = u64::from_le_bytes(packet[1..9].try_into().unwrap());
            output.extend(&packet[9..]);
            if packet[0] & 1 == 1 {
                return output;
            }
        }
    }

    #[test]
    fn concurrent_sessions_share_only_their_place() {
        use crate::{session_slots, workspace::tests::Fixture};

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let slot = session_slots::create(&workspace, &tree, Agent::Codex).unwrap();
        let second = tree.clone().for_session(&slot.id).unwrap();
        let mut terminals = Terminals::default();
        let command = |_: &Path| {
            Ok(shell(
                r#"stty -echo; printf ready; read -r line; printf 'answer:%s' "$line""#,
            ))
        };
        let first = terminals
            .start_with(tree.clone(), None, 80, 24, command)
            .unwrap();
        let another = terminals
            .start_with(second.clone(), None, 80, 24, command)
            .unwrap();
        assert_ne!(first.id, another.id);
        let mut view = tree.room();
        terminals.check_room(&mut view);
        assert_eq!(view.live_sessions, 2);
        assert_eq!(terminals.live_in(tree.project_id()), 2);
        assert_eq!(
            terminals.keeps(&tree),
            Some(Fault::with(Code::WorktreeSession, 2))
        );
        assert_eq!(terminals.ending().len(), 2);
        assert!(!terminals.approve_quit(&[first.id]));
        assert!(terminals
            .missing_sessions(&[room], Instant::now())
            .0
            .is_empty());
        wait_for_packet(&mut terminals, &tree.id, first.id, Some("ready"));
        wait_for_packet(&mut terminals, &second.id, another.id, Some("ready"));
        assert_eq!(
            terminals
                .write(&tree.id, another.id, b"misdirected\r")
                .unwrap_err()
                .code,
            Code::SessionGone
        );
        assert_eq!(
            terminals
                .read(&second.id, first.id, 0, false)
                .err()
                .unwrap()
                .code,
            Code::SessionGone
        );
        assert!(!terminals
            .close(&second, Some(another.id), false, |_| Ok(()))
            .unwrap());
        let failed = terminals.close(&second, Some(another.id), true, |_| {
            Err(Code::Storage.into())
        });
        assert_eq!(failed.unwrap_err().code, Code::Storage);
        assert_eq!(terminals.live_in(tree.project_id()), 2);
        terminals.write(&tree.id, first.id, b"one\r").unwrap();
        let output = wait_for_packet(&mut terminals, &tree.id, first.id, None);
        assert!(output.contains("answer:one"));
        assert_eq!(terminals.live_in(tree.project_id()), 1);
        assert_eq!(
            terminals.keeps(&tree),
            Some(Fault::with(Code::WorktreeSession, 1))
        );
        assert!(terminals
            .close(&second, Some(another.id), true, |_| Ok(()))
            .unwrap());
        assert_eq!(
            terminals
                .read(&second.id, another.id, 0, false)
                .err()
                .unwrap()
                .code,
            Code::SessionGone
        );
        assert_eq!(
            terminals
                .write(&second.id, another.id, b"late\r")
                .unwrap_err()
                .code,
            Code::SessionGone
        );
        assert_eq!(terminals.live_in(tree.project_id()), 0);
        let deadline = Instant::now() + Duration::from_secs(5);
        while terminals.hooks_finishing_for(&second, true) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        let restarted = terminals
            .start_with(second.clone(), None, 80, 24, command)
            .unwrap();
        assert_ne!(restarted.id, another.id);
        assert_eq!(
            terminals
                .write(&second.id, another.id, b"late\r")
                .unwrap_err()
                .code,
            Code::SessionGone
        );
        assert!(terminals.approve_quit(&[restarted.id]));
    }

    #[test]
    fn reopening_keeps_legacy_and_secondary_conversations_separate() {
        use crate::{session_slots, workspace::tests::Fixture};

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        agent::select(&workspace, &tree, Agent::Codex).unwrap();
        let extra = session_slots::create(&workspace, &tree, Agent::Codex).unwrap();
        let claude = session_slots::create(&workspace, &tree, Agent::ClaudeCode).unwrap();
        let extra = tree.clone().for_session(&extra.id).unwrap();
        let claude = tree.clone().for_session(&claude.id).unwrap();
        let legacy_thread = claude_conversation::new_id().unwrap();
        let extra_thread = claude_conversation::new_id().unwrap();
        let claude_thread = claude_conversation::new_id().unwrap();
        let root = workspace.data();
        let secondary = session_slots::data(root, true);
        let records = Terminals::default();
        let save = |data: &Path, tree: &Worktree, thread| {
            let folder = conversation::number(tree.path.to_str().unwrap());
            let follow = records.conversations(tree).follow(
                data,
                tree.checkout().unwrap(),
                &tree.path,
                None,
            );
            follow.resumed(thread);
            follow.heard(conversation::Talk {
                thread,
                folder,
                born: Some(folder),
                parent: None,
                side: false,
            });
        };
        save(root, &tree, legacy_thread);
        save(&secondary, &extra, extra_thread);
        claude_conversation::Store::default()
            .record(&secondary, &claude)
            .unwrap()
            .remember(claude_thread)
            .unwrap();

        // An app with only the original files may update them while the slot records stay intact.
        let replacement = claude_conversation::new_id().unwrap();
        save(root, &tree, replacement);
        let reopened = fixture.workspace();
        assert_eq!(session_slots::list(&reopened, &tree).unwrap().len(), 2);
        assert_eq!(
            agent::selected(&reopened, &tree).unwrap(),
            Some(Agent::Codex)
        );
        assert_eq!(
            session_slots::resolve(&reopened, &extra.id).unwrap().1,
            Some(Agent::Codex)
        );
        assert_eq!(
            session_slots::selected(&reopened, &extra).unwrap(),
            Agent::Codex
        );
        assert_eq!(
            claude_conversation::Store::default()
                .record(&secondary, &claude)
                .unwrap()
                .last()
                .unwrap(),
            Some(claude_thread)
        );
        assert_eq!(
            Conversations::default().of(root, &tree.checkout().unwrap()),
            Ok(Some(replacement))
        );
        assert_eq!(
            Conversations::default().of(root, &extra.checkout().unwrap()),
            Ok(None)
        );
        for (data, key, expected) in [(root, tree, replacement), (&secondary, extra, extra_thread)]
        {
            let mut restarted = Terminals::default();
            let opened = restarted
                .start_in(Some(data), key.clone(), None, true, 80, 24, |_, thread| {
                    assert_eq!(thread, Some(expected));
                    Ok(shell("printf resumed"))
                })
                .unwrap();
            assert!(wait_for_packet(&mut restarted, &key.id, opened.id, None).contains("resumed"));
        }
    }

    #[test]
    fn a_program_runs_on_and_is_followed_while_no_window_reads() {
        use crate::workspace::tests::Fixture;

        let f = Fixture::new(true);
        let room = f.register();
        let tree = || f.workspace().resolve(&room.id).unwrap();
        let mut terminals = Terminals::default();
        // Ten megabytes, how long the longest write took, and a question.
        let script = r#"stty raw; exec /usr/bin/perl -MTime::HiRes=time -e '
            my ($longest, $line) = (0, 0);
            while ($line < 100_000) {
                my $text = "";
                $text .= sprintf("%099d\n", $line++) for 1 .. 40;
                my $began = time;
                for (my $at = 0; $at < length $text;) {
                    $at += syswrite(STDOUT, $text, length($text) - $at, $at);
                }
                $longest = time - $began if time - $began > $longest;
            }
            syswrite(STDOUT, sprintf("longest=%d;", 1000 * $longest));
            syswrite(STDOUT, "\e]7501;state=blocked:app=codex:kind=question\a");
            sysread(STDIN, my $answer, 1)'"#;
        let one = terminals
            .start_with(tree(), None, 91, 31, |_| Ok(shell(script)))
            .unwrap();
        assert_eq!((one.cols, one.rows, one.sent), (91, 31, 0));
        let deadline = Instant::now() + Duration::from_secs(20);
        while waiting(&mut terminals, &room.id) != "question" {
            assert!(Instant::now() < deadline, "nobody saw it wait");
            thread::sleep(Duration::from_millis(5));
        }
        terminals.write(&room.id, one.id, b"y").unwrap();
        let output = rest(&mut terminals, &room.id, one.id, 0);
        let expected: String = (0..100_000).map(|line| format!("{line:099}\n")).collect();
        assert_eq!(expected.len(), 10_000_000);
        assert!(output.starts_with(expected.as_bytes()), "it was changed");
        let end = String::from_utf8_lossy(&output[expected.len()..]).into_owned();
        let longest = end.split(['=', ';']).nth(1).unwrap();
        assert!(longest.parse::<u32>().unwrap() < 1000, "held up: {end}");

        // A page that loads again finds the recent output, although the program has ended.
        let again = terminals.attach(&tree()).unwrap().unwrap();
        assert_eq!((again.id, again.sent), (one.id, output.len() as u64));
        let recent = rest(&mut terminals, &room.id, one.id, 0);
        assert!(recent.len() > 1_000_000 && output.ends_with(&recent[4..]));

        // The next session starts from nothing, and the number before reaches it no more.
        let two = terminals
            .start_with(tree(), Some(one.id), 80, 24, |_| {
                Ok(shell("printf next; (trap '' HUP; sleep 9) &"))
            })
            .unwrap();
        assert_eq!(two.sent, 0);
        assert!(terminals.packet(&room.id, one.id, 0, false).is_err());
        // Its end is seen although a program it left behind still has the terminal.
        assert_eq!(rest(&mut terminals, &room.id, two.id, 0), b"next");
    }

    #[test]
    fn endless_output_stays_whole_for_a_window_that_keeps_reading_and_ends_with_the_pty() {
        let endless = shell("stty raw; exec yes 0123456");
        let dir = tempfile::tempdir().unwrap();
        let pty = Pty::spawn(endless, dir.path(), grid(80, 24).unwrap()).unwrap();
        let mut output = Vec::new();
        let mut from = 0;
        while output.len() < 6_000_000 {
            let packet = pty.output.take(from, false).unwrap();
            let behind = pty.output.behind();
            assert!(!packet.skipped && behind < 1_000_000, "{behind}");
            from = packet.next;
            output.extend(packet.bytes);
            thread::sleep(Duration::from_millis(10));
        }
        assert!(output.chunks_exact(8).all(|line| line == b"0123456\n"));
        // When the window falls behind the program waits, and goes on as soon as some is taken.
        let mut waited = Duration::ZERO;
        let deadline = Instant::now() + Duration::from_secs(5);
        for _ in 0..4 {
            while pty.output.behind() <= 512 * 1024 {
                assert!(Instant::now() < deadline, "{}", pty.output.behind());
                pty.output.take(from, false).unwrap();
                thread::sleep(Duration::from_millis(2));
            }
            let end = from + pty.output.behind();
            while from < end {
                from = pty.output.take(from, false).unwrap().next;
            }
            let began = Instant::now();
            while pty.output.take(from, false).unwrap().bytes.is_empty() {
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(2));
            }
            waited += began.elapsed();
        }
        assert!(waited < Duration::from_secs(1), "{waited:?}");
        // Out of sight it is not waited for, however often it asks.
        let deadline = Instant::now() + Duration::from_secs(5);
        while pty.output.behind() < 5_000_000 {
            assert!(Instant::now() < deadline, "{}", pty.output.behind());
            pty.output.take(from, true).unwrap();
            thread::sleep(Duration::from_millis(10));
        }
        // Closing neither waits for the output nor leaves the reader behind.
        let reader = pty.output.watch();
        let began = Instant::now();
        drop(pty);
        assert!(began.elapsed() < Duration::from_millis(400));
        assert_eq!(reader.strong_count(), 0);
    }

    #[test]
    fn system_quit_blocks_a_first_start_that_already_resolved_its_worktree() {
        use crate::{workspace::tests::Fixture, Office};

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let tree = fixture.workspace().resolve(&room.id).unwrap();
        for has_window in [false, true] {
            let office = Office::default();
            assert_eq!(office.must_ask(has_window), has_window);
            let mut terminals = office.terminal().unwrap();
            if has_window {
                assert!(terminals.approve_quit(&[]));
            }
            let late = terminals.start_with(tree.clone(), None, 80, 24, |_| {
                let mut command = CommandBuilder::new("/bin/sh");
                command.args(["-c", "read -r line"]);
                Ok(command)
            });
            assert_eq!(late.err().map(|error| error.code), Some(Code::Quitting));
        }
    }

    #[test]
    fn appkit_quit_can_be_cancelled_and_only_exit_cleans_up() {
        use crate::{workspace::tests::Fixture, Office};

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let tree = fixture.workspace().resolve(&room.id).unwrap();
        let office = Office::default();
        let opened = office
            .terminal()
            .unwrap()
            .start_with(tree, None, 80, 24, |_| {
                let mut command = CommandBuilder::new("/bin/sh");
                command.args(["-c", "read -r line"]);
                Ok(command)
            })
            .unwrap();

        assert!(office.must_ask(true));
        let mut terminals = office.terminal().unwrap();
        assert!(terminals.approve_quit(&[opened.id]));
        terminals.cancel_quit();
        assert!(matches!(terminals.status(&room.id), Status::Running));
        assert_eq!(terminals.ending()[0].id, opened.id);
        drop(terminals);

        office.finish_exit(&tauri::RunEvent::Exit);
        office.finish_exit(&tauri::RunEvent::Exit);
        let mut terminals = office.terminal().unwrap();
        assert!(matches!(terminals.status(&room.id), Status::Idle));
        assert!(terminals.shutting_down);
    }

    #[test]
    fn quitting_needs_agreement_to_end_every_live_session() {
        use crate::workspace::tests::Fixture;

        let f = Fixture::new(true);
        let first = f.register();
        let workspace = f.workspace();
        let second = workspace.create(&first.id, "second").unwrap();
        let third = workspace.create(&first.id, "third").unwrap();
        let shell = |script: &'static str| {
            move |_: &Path| {
                let mut command = CommandBuilder::new("/bin/sh");
                command.args(["-c", script]);
                Ok(command)
            }
        };
        let idle = "while read -r line; do test \"$line\" = exit && exit; done";
        let ask = "printf '\\033]7501;state=blocked:app=codex:kind=permission\\033\\\\asked'; read -r line";
        let mut terminals = Terminals::default();
        let start = |terminals: &mut Terminals, room: &str, script| {
            let tree = workspace.resolve(room).unwrap();
            terminals.start_with(tree, None, 80, 24, shell(script))
        };
        let ending = |terminals: &mut Terminals| {
            let mut all: Vec<_> = terminals
                .ending()
                .iter()
                .map(|one| serde_json::to_value(one).unwrap())
                .collect();
            all.sort_by_key(|one| one["id"].as_u64());
            serde_json::Value::from(all)
        };

        let one = start(&mut terminals, &first.id, idle).unwrap().id;
        let two = start(&mut terminals, &second.id, ask).unwrap().id;
        wait_for_packet(&mut terminals, &second.id, two, Some("asked"));
        assert_eq!(
            ending(&mut terminals),
            serde_json::json!([
                { "id": one, "state": "running", "waiting": false },
                { "id": two, "state": "running", "waiting": true },
            ])
        );

        // The user saw one session, and another is there by the time they agree.
        assert!(!terminals.approve_quit(&[]));
        assert!(!terminals.approve_quit(&[one]));
        assert!(matches!(terminals.status(&first.id), Status::Running));

        // One that ended meanwhile asks for nothing.
        terminals.write(&first.id, one, b"exit\r").unwrap();
        wait_for_packet(&mut terminals, &first.id, one, None);
        assert_eq!(
            ending(&mut terminals),
            serde_json::json!([{ "id": two, "state": "running", "waiting": true }])
        );

        // Its process may be alive, so it is neither forgotten nor said to wait.
        let session = terminals.sessions.get_mut(&second.id).unwrap();
        let mut child = std::mem::replace(&mut session.pty.process.child, Box::new(Unreadable));
        assert_eq!(
            ending(&mut terminals),
            serde_json::json!([{ "id": two, "state": "unknown", "waiting": false }])
        );
        assert!(!terminals.approve_quit(&[one]));

        assert!(terminals.approve_quit(&[one, two]));
        assert_eq!(ending(&mut terminals), serde_json::json!([]));
        assert!(start(&mut terminals, &third.id, idle).is_err());

        // The window stayed after all: sessions start again and quitting asks again.
        terminals.cancel_quit();
        let three = start(&mut terminals, &third.id, idle).unwrap().id;
        assert!(!terminals.approve_quit(&[one, two]));
        assert!(terminals.approve_quit(&[two, three]));
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn a_project_with_a_live_session_or_unsaved_file_stays_registered() {
        use crate::{workspace::tests::Fixture, Office};

        let f = Fixture::new(true);
        let first = f.register();
        let workspace = f.workspace();
        let second = workspace.create(&first.id, "second").unwrap();
        let office = Office::default();
        let start = |room: &str| {
            let tree = workspace.resolve(room).unwrap();
            let opened = office
                .terminal()
                .unwrap()
                .start_with(tree, None, 80, 24, |_| {
                    let mut command = CommandBuilder::new("/bin/sh");
                    command.args(["-c", "read -r line"]);
                    Ok(command)
                });
            opened.unwrap().id
        };
        let refused = |reason: Fault| {
            let error = office
                .unregister(&workspace, &first.project_id, false)
                .unwrap_err();
            assert_eq!(error, reason);
            assert_eq!(workspace.snapshot(false).unwrap().project_count, 1);
        };
        let one = start(&first.id);
        let two = start(&second.id);
        refused(Fault::with(Code::SessionsRunning, 2));
        let end = |room: &str, id| {
            let mut terminals = office.terminal().unwrap();
            terminals.write(room, id, b"\r").unwrap();
            wait_for_packet(&mut terminals, room, id, None);
        };
        end(&second.id, two);
        refused(Fault::with(Code::SessionsRunning, 1));

        // Not knowing whether it runs is no permission.
        let mut child = {
            let mut terminals = office.terminal().unwrap();
            let session = terminals.sessions.get_mut(&first.id).unwrap();
            std::mem::replace(&mut session.pty.process.child, Box::new(Unreadable))
        };
        refused(Fault::with(Code::SessionsRunning, 1));
        let mut terminals = office.terminal().unwrap();
        std::mem::swap(
            &mut terminals
                .sessions
                .get_mut(&first.id)
                .unwrap()
                .pty
                .process
                .child,
            &mut child,
        );
        drop(terminals);

        // The session outlives the path its repository had.
        let moved = f.repo.with_file_name("moved");
        std::fs::rename(&f.repo, &moved).unwrap();
        refused(Fault::with(Code::SessionsRunning, 1));
        std::fs::rename(&moved, &f.repo).unwrap();
        end(&first.id, one);

        *office.unsaved.lock().unwrap() = Some(first.project_id.clone());
        refused(Code::UnsavedFile.into());
        // Another project's file is no reason.
        *office.unsaved.lock().unwrap() = Some("another".into());
        let tree = workspace.resolve(&first.id).unwrap();
        office
            .unregister(&workspace, &first.project_id, false)
            .unwrap();
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 0);

        // A start that found its worktree before that. The empty size starts nothing by itself.
        let late = office.start_terminal(&workspace, tree, None, false, (0, 0), None, None);
        assert_eq!(late.err().unwrap().code, Code::ProjectUnregistered);
    }

    /// Two worktrees that nothing keeps, as far as Git goes.
    struct Finished {
        fixture: crate::workspace::tests::Fixture,
        workspace: Workspace,
        office: crate::Office,
        tree: Worktree,
        other: Worktree,
    }

    impl Finished {
        fn new() -> Self {
            use crate::workspace::tests::{fixture_git, Fixture};
            let fixture = Fixture::new(true);
            let origin = fixture.repo.with_file_name("origin.git");
            let origin = origin.to_str().unwrap();
            fixture_git(&fixture.repo, &["init", "-q", "--bare", origin]);
            fixture_git(&fixture.repo, &["remote", "add", "origin", origin]);
            fixture_git(&fixture.repo, &["push", "-q", "origin", "main"]);
            let main = fixture.register();
            let workspace = fixture.workspace();
            let [tree, other] = ["finished", "other"].map(|name| {
                let room = workspace.create(&main.id, name).unwrap();
                workspace.resolve(&room.id).unwrap()
            });
            Self {
                fixture,
                workspace,
                office: crate::Office::default(),
                tree,
                other,
            }
        }

        fn run(&self, tree: &Worktree, script: &str) -> u32 {
            let command = |_: &Path| {
                let mut command = CommandBuilder::new("/bin/sh");
                command.args(["-c", script]);
                Ok(command)
            };
            let mut terminals = self.office.terminal().unwrap();
            let opened = terminals.start_with(tree.clone(), None, 80, 24, command);
            opened.unwrap().id
        }

        fn wait(&self, tree: &Worktree, id: u32) {
            wait_for_packet(&mut self.office.terminal().unwrap(), &tree.id, id, None);
        }

        fn look(&self) -> crate::workspace::Removal {
            self.office.removal(&self.workspace, &self.tree.id).unwrap()
        }

        fn remove(&self) -> Result<crate::RemovedWorktree, Fault> {
            let stamp = self.look().stamp;
            self.office
                .remove_worktree(&self.workspace, &self.tree.id, &stamp)
        }

        /// Shown as the reason, and refused also when it is asked for all the same.
        fn keeps(&self, reason: impl Into<Fault>) {
            let reason = reason.into();
            assert_eq!(self.look().blocks, std::slice::from_ref(&reason));
            assert_eq!(self.remove().unwrap_err(), reason);
            self.tree.verify().unwrap();
            let kept = std::fs::read_to_string(self.tree.path.join("readme.txt"));
            assert!(!kept.unwrap().is_empty());
        }
    }

    #[test]
    fn a_worktree_with_a_session_is_not_removed() {
        let lab = Finished::new();
        // One next to it is no reason.
        lab.run(&lab.other, "read -r line");
        assert_eq!(lab.look().blocks, []);

        let id = lab.run(&lab.tree, "read -r line");
        lab.keeps(Fault::with(Code::WorktreeSession, 1));
        // Not knowing whether it runs is no permission.
        let swap = |child| {
            let mut terminals = lab.office.terminal().unwrap();
            let session = terminals.sessions.get_mut(&lab.tree.id).unwrap();
            std::mem::replace(&mut session.pty.process.child, child)
        };
        let child = swap(Box::new(Unreadable));
        lab.keeps(Fault::with(Code::WorktreeSession, 1));
        swap(child);
        let mut terminals = lab.office.terminal().unwrap();
        terminals.write(&lab.tree.id, id, b"\r").unwrap();
        drop(terminals);
        lab.wait(&lab.tree, id);

        // Its last hook may still write which conversation it was.
        let (release, paused) = mpsc::channel::<()>();
        let mut terminals = lab.office.terminal().unwrap();
        let session = terminals.sessions.get_mut(&lab.tree.id).unwrap();
        let hooks = session.finishing.replace(thread::spawn(move || {
            let _ = paused.recv();
        }));
        drop(terminals);
        lab.keeps(Code::ConversationChecking);
        drop(release);
        let mut terminals = lab.office.terminal().unwrap();
        terminals.sessions.get_mut(&lab.tree.id).unwrap().finishing = hooks;

        // One that is being prepared has no process yet.
        let start = terminals.begin_start(lab.tree.clone(), Some(id), false, 80, 24, Agent::Codex);
        let Ok(StartCheck::New(start)) = start else {
            panic!("expected a preparation reservation");
        };
        drop(terminals);
        lab.keeps(Fault::with(Code::WorktreeSession, 1));
        drop(start);

        let mut terminals = lab.office.terminal().unwrap();
        terminals.shutting_down = true;
        let refused = terminals.begin_removal(&lab.tree).err().unwrap();
        assert_eq!(refused.code, Code::Quitting);
        terminals.shutting_down = false;
    }

    #[test]
    fn no_session_starts_in_a_worktree_while_it_is_removed() {
        use crate::workspace::tests::BEFORE_REMOVAL;
        let lab = Finished::new();
        let office = std::sync::Arc::new(crate::Office::default());
        let start = |office: &crate::Office, tree: &Worktree| {
            let mut terminals = office.terminal().unwrap();
            terminals
                .begin_start(tree.clone(), None, false, 80, 24, Agent::Codex)
                .map(|_| ())
                .map_err(|fault| fault.code)
        };
        for late in [true, false] {
            let stamp = office.removal(&lab.workspace, &lab.tree.id).unwrap().stamp;
            let (inside, tree, other) = (office.clone(), lab.tree.clone(), lab.other.clone());
            BEFORE_REMOVAL.set(Some(Box::new(move || {
                assert_eq!(start(&inside, &tree), Err(Code::WorktreeRemoving));
                let again = inside.terminal().unwrap().keeps(&tree).unwrap();
                assert_eq!(again.code, Code::WorktreeRemoving);
                // The others go on.
                assert_eq!(start(&inside, &other), Ok(()));
                if late {
                    std::fs::write(tree.path.join("late.txt"), "late").unwrap();
                }
            })));
            let removed = office.remove_worktree(&lab.workspace, &lab.tree.id, &stamp);
            assert!(BEFORE_REMOVAL.take().is_none());
            if late {
                // It stayed, so it can be used again.
                assert_eq!(removed.unwrap_err().code, Code::WorktreeRemovalChanged);
                assert_eq!(start(&office, &lab.tree), Ok(()));
                std::fs::remove_file(lab.tree.path.join("late.txt")).unwrap();
            } else {
                assert_eq!(
                    removed,
                    Ok(crate::RemovedWorktree {
                        trashed: false,
                        uncleared: Vec::new()
                    })
                );
                assert!(start(&office, &lab.tree).is_err());
            }
        }
    }

    #[test]
    fn a_worktree_with_unsaved_text_or_a_draft_is_not_removed() {
        use crate::editor::Root;
        let lab = Finished::new();
        *lab.office.unsaved.lock().unwrap() = Some("another".into());
        assert_eq!(lab.look().blocks, []);
        *lab.office.unsaved.lock().unwrap() = Some(lab.tree.project_id().into());
        lab.keeps(Code::WorktreeUnsaved);
        *lab.office.unsaved.lock().unwrap() = None;

        let data = lab.workspace.data();
        let write = |tree: &Worktree| {
            let drafts = &lab.office.drafts;
            let opened = drafts.open(data, Root::worktree(tree), "readme.txt", None);
            let opened = serde_json::to_value(opened.unwrap()).unwrap();
            let stamp = serde_json::json!({ "ticket": opened["ticket"], "sequence": 1 });
            let version = opened["disk"]["version"].as_str().unwrap();
            let stamp = serde_json::from_value(stamp).unwrap();
            drafts.write(data, stamp, version, "draft\n").unwrap();
        };
        let folder = data.join("editor-drafts");
        let files = || {
            let entries = std::fs::read_dir(&folder).unwrap();
            let mut paths: Vec<_> = entries.map(|entry| entry.unwrap().path()).collect();
            paths.sort();
            paths
        };
        // That of another worktree is no reason.
        write(&lab.other);
        let others = files();
        assert_eq!(lab.look().blocks, []);
        write(&lab.tree);
        let counted = crate::workspace::counted(Code::WorktreeDrafts, &["readme.txt".into()]);
        lab.keeps(counted.unwrap());

        // One that cannot be read may be of this worktree.
        let own = files().into_iter().find(|path| !others.contains(path));
        std::fs::write(own.unwrap(), "{").unwrap();
        let blocks = lab.look().blocks;
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].code, Code::WorktreeUnchecked);
        lab.keeps(blocks[0].clone());
    }

    fn check_removed_conversation_links(codex_fails: bool, claude_fails: bool, expected: &[&str]) {
        use serde_json::json;

        const ID: &str = "00000000-0005-7a92-a615-7a479eff6fb1";
        let lab = Finished::new();
        let data = lab.workspace.data();
        let [own, other] = [&lab.tree, &lab.other].map(|tree| tree.checkout().unwrap());
        let codex = data.join("conversations.json");
        let claude = data.join("claude-conversations.json");
        let mut codex_records = json!({ (&own): ID, (&other): ID });
        let [first_thread, second_thread] =
            [(); 2].map(|_| crate::claude_conversation::new_id().unwrap());
        let mut claude_records = json!({ "checkouts": {
            (&own): { "last": first_thread, "known": [first_thread] },
            (&other): { "last": second_thread, "known": [second_thread] },
        } });
        // A later format prevents cleanup while preserving the actual links on disk.
        for (path, records, fails) in [
            (&codex, &mut codex_records, codex_fails),
            (&claude, &mut claude_records, claude_fails),
        ] {
            if fails {
                records["format"] = json!(999);
            }
            std::fs::write(path, records.to_string()).unwrap();
        }
        for tree in [&lab.tree, &lab.other] {
            let id = lab.run(tree, "printf done");
            lab.wait(tree, id);
        }
        let marks = data.join("conversations-in-progress");
        std::fs::create_dir_all(&marks).unwrap();
        for key in [&own, &other] {
            std::fs::write(marks.join(key), ID).unwrap();
        }

        let removed = lab.remove().unwrap();
        assert!(!lab.tree.path.exists());
        assert!(lab.fixture.repo.exists());
        let sessions = &lab.office.terminal().unwrap().sessions;
        assert_eq!(sessions.keys().collect::<Vec<_>>(), [&lab.other.id]);
        assert!(!marks.join(&own).exists());
        assert!(marks.join(&other).exists());
        for (path, fails) in [(&codex, codex_fails), (&claude, claude_fails)] {
            let left = std::fs::read_to_string(path).unwrap();
            assert_eq!(left.contains(&own), fails);
            assert!(left.contains(&other));
        }
        assert_eq!(
            serde_json::to_value(removed.uncleared).unwrap(),
            json!(expected)
        );
    }

    #[test]
    fn removed_conversation_links_only_codex_fails() {
        check_removed_conversation_links(true, false, &["codex"]);
    }

    #[test]
    fn removed_conversation_links_only_claude_fails() {
        check_removed_conversation_links(false, true, &["claude-code"]);
    }

    #[test]
    fn removed_conversation_links_both_fail() {
        check_removed_conversation_links(true, true, &["codex", "claude-code"]);
    }

    #[test]
    fn removed_conversation_links_neither_fails() {
        check_removed_conversation_links(false, false, &[]);
    }

    #[test]
    fn restart_keeps_the_ended_pty_until_the_window_acknowledges_its_last_output() {
        use crate::workspace::tests::Fixture;

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let mut terminals = Terminals::default();
        let launch = |_: &Path| {
            let mut command = CommandBuilder::new("/bin/sh");
            command.args(["-c", "printf farewell"]);
            Ok(command)
        };
        let start = |terminals: &mut Terminals, previous_id| {
            terminals
                .start_with(
                    workspace.resolve(&room.id).unwrap(),
                    previous_id,
                    80,
                    24,
                    launch,
                )
                .unwrap()
                .id
        };
        let old = start(&mut terminals, None);
        let setup_deadline = Instant::now() + PTY_SETUP_TIMEOUT;
        while !matches!(terminals.status(&room.id), Status::Exited) {
            assert!(Instant::now() < setup_deadline, "fixture PTY did not exit");
            thread::sleep(Duration::from_millis(5));
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        assert_eq!(start(&mut terminals, Some(old)), old, "output never read");
        let last = loop {
            let packet = terminals.packet(&room.id, old, 0, false).unwrap();
            if packet[9..].ends_with(b"farewell") {
                break u64::from_le_bytes(packet[1..9].try_into().unwrap());
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(
            start(&mut terminals, Some(old)),
            old,
            "output sent but unacknowledged"
        );
        loop {
            let packet = terminals.packet(&room.id, old, last, false).unwrap();
            if packet[0] & 1 != 0 {
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        assert_ne!(start(&mut terminals, Some(old)), old);
    }

    #[test]
    fn a_quiet_descendant_does_not_hold_a_restart() {
        restart_with_descendant(false);
    }

    #[test]
    fn a_continuously_writing_descendant_does_not_hold_a_restart() {
        restart_with_descendant(true);
    }

    fn restart_with_descendant(flood: bool) {
        use crate::workspace::tests::Fixture;
        use std::fs;

        let fixture = Fixture::new(true);
        let room = fixture.register();
        let tree = fixture.workspace().resolve(&room.id).unwrap();
        let path = &room.path;
        let mut terminals = Terminals::default();
        let setup_timeout = PTY_SETUP_TIMEOUT.as_secs().to_string();
        let old = terminals
            .start_with(tree.clone(), None, 80, 24, |_| {
                let mut command = CommandBuilder::new("/usr/bin/python3");
                // On macOS the controlling session leader's exit can hang up the slave even
                // while a descendant holds it. Exercise the case where the slave stays usable.
                command.set_controlling_tty(false);
                command.args([
                    "-c",
                    r#"import os, pathlib, sys, time

def mark(name, value=""):
    pathlib.Path(name).write_text(value)

exercise_timeout = 8
# Give Rust time to reap the leader and send the go signal before timing the exercise.
until = time.monotonic() + int(sys.argv[2]) + exercise_timeout
def wait(name):
    while not pathlib.Path(name).exists():
        if time.monotonic() >= until:
            os._exit(70)
        time.sleep(.001)

if os.fork() != 0:
    wait("descendant-ready")
    os.write(1, b"codex-final\n")
    os._exit(0)

os.setsid()
mark("descendant-ready")
wait("descendant-go")
until = time.monotonic() + exercise_timeout
os.set_blocking(1, False)
try:
    os.write(1, b"descendant-final\n")
except OSError as error:
    mark("descendant-error", str(error))
    raise
if sys.argv[1] == "flood":
    while time.monotonic() < until and not pathlib.Path("descendant-late").exists():
        try:
            os.write(1, b"old-stream\n" * 32)
        except BlockingIOError:
            pass
        except OSError:
            break
        time.sleep(.001)
wait("descendant-late")
try:
    os.write(1, b"old-late\n")
except OSError as error:
    mark("descendant-alive", str(error.errno))
else:
    mark("descendant-alive", "open")
wait("descendant-restarted")
mark("descendant-survived-restart")
"#,
                    if flood { "flood" } else { "quiet" },
                    &setup_timeout,
                ]);
                Ok(command)
            })
            .unwrap()
            .id;
        let reader = terminals.sessions[&room.id].pty.output.watch();
        let restart = |terminals: &mut Terminals| {
            terminals
                .start_with(tree.clone(), Some(old), 80, 24, |_| {
                    let mut command = CommandBuilder::new("/bin/sh");
                    command.args(["-c", "printf new-session"]);
                    Ok(command)
                })
                .unwrap()
                .id
        };
        let setup_deadline = Instant::now() + PTY_SETUP_TIMEOUT;
        let pty = &mut terminals.sessions.get_mut(&room.id).unwrap().pty;
        // Reap the leader without starting the drain. The descendant must first get a turn to
        // write after the leader's exit, even when this test shares the machine with other tests.
        loop {
            if let Some(status) = pty.process.child.try_wait().unwrap() {
                assert!(status.success(), "fixture leader failed: {status}");
                break;
            }
            assert!(
                Instant::now() < setup_deadline,
                "fixture leader did not exit"
            );
            thread::sleep(Duration::from_millis(5));
        }
        let began = Instant::now();
        fs::write(path.join("descendant-go"), b"").unwrap();
        let limit = began + Duration::from_secs(2);
        let first_output = b"codex-final\ndescendant-final\n".len();
        let expected = if flood {
            first_output + b"old-stream\n".len()
        } else {
            first_output
        };
        while pty.output.behind() < expected as u64 {
            assert!(
                Instant::now() < limit,
                "the descendant did not write before the drain: {} bytes, {:?}",
                pty.output.behind(),
                fs::read_to_string(path.join("descendant-error"))
            );
            thread::sleep(Duration::from_millis(5));
        }
        assert!(matches!(terminals.status(&room.id), Status::Exited));
        terminals
            .resize(&room.id, old, 100, 30)
            .expect("resizing the screen must not report a lost session while it drains");
        let mut from = 0;
        let mut output = Vec::new();
        loop {
            let packet = terminals.packet(&room.id, old, from, false).unwrap();
            from = u64::from_le_bytes(packet[1..9].try_into().unwrap());
            output.extend_from_slice(&packet[9..]);
            if output
                .windows(b"descendant-final".len())
                .any(|part| part == b"descendant-final")
            {
                break;
            }
            assert!(
                Instant::now() < limit,
                "the descendant's output never arrived: {:?}, {:?}",
                String::from_utf8_lossy(&output),
                fs::read_to_string(path.join("descendant-error"))
            );
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            restart(&mut terminals),
            old,
            "last packet is not acknowledged"
        );
        loop {
            let packet = terminals.packet(&room.id, old, from, false).unwrap();
            from = u64::from_le_bytes(packet[1..9].try_into().unwrap());
            output.extend_from_slice(&packet[9..]);
            if packet[0] & 1 != 0 {
                break;
            }
            assert!(Instant::now() < limit, "the descendant kept the PTY open");
            thread::sleep(Duration::from_millis(5));
        }
        let output = String::from_utf8(output).unwrap();
        assert!(output.contains("codex-final") && output.contains("descendant-final"));
        assert_eq!(output.contains("old-stream"), flood);
        let limit = Instant::now() + Duration::from_millis(300);
        while reader.strong_count() > 1 {
            assert!(Instant::now() < limit, "the old reader is still running");
            thread::sleep(Duration::from_millis(5));
        }

        // The old PTY is closed while the final screen is still available for a new attach.
        fs::write(path.join("descendant-late"), b"").unwrap();
        let limit = Instant::now() + Duration::from_secs(1);
        let outcome = loop {
            if let Ok(value) = fs::read_to_string(path.join("descendant-alive")) {
                if !value.is_empty() {
                    break value;
                }
            }
            assert!(
                Instant::now() < limit,
                "the descendant did not survive the cutoff"
            );
            thread::sleep(Duration::from_millis(5));
        };
        assert_ne!(outcome, "open", "the old PTY still has a master descriptor");
        let next = restart(&mut terminals);
        assert_ne!(next, old);
        let reaped = Instant::now() + Duration::from_secs(1);
        while reader.strong_count() != 0 {
            assert!(
                Instant::now() < reaped,
                "the old reader resources were not released"
            );
            thread::sleep(Duration::from_millis(5));
        }
        fs::write(path.join("descendant-restarted"), b"").unwrap();
        let limit = Instant::now() + Duration::from_secs(1);
        while !path.join("descendant-survived-restart").exists() {
            assert!(Instant::now() < limit, "restart ended the old descendant");
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            terminals.packet(&room.id, old, 0, false).unwrap_err().code,
            Code::SessionGone
        );
        assert_eq!(
            wait_for_packet(&mut terminals, &room.id, next, None),
            "new-session"
        );
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn unregister_releases_ended_sessions_of_that_project() {
        use crate::{workspace::tests::Fixture, Office};
        use std::mem::{size_of, size_of_val, MaybeUninit};

        fn resources() -> (usize, i32) {
            let pid = std::process::id() as libc::pid_t;
            let mut fds = [MaybeUninit::<libc::proc_fdinfo>::uninit(); 4096];
            let mut task = MaybeUninit::<libc::proc_taskinfo>::uninit();
            // SAFETY: each buffer is writable and large enough for the size passed to libproc.
            unsafe {
                let bytes = libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDLISTFDS,
                    0,
                    fds.as_mut_ptr().cast(),
                    size_of_val(&fds) as i32,
                );
                assert!(bytes >= 0 && (bytes as usize) < size_of_val(&fds));
                let size = size_of::<libc::proc_taskinfo>();
                assert_eq!(
                    libc::proc_pidinfo(
                        pid,
                        libc::PROC_PIDTASKINFO,
                        0,
                        task.as_mut_ptr().cast(),
                        size as i32
                    ),
                    size as i32
                );
                (
                    bytes as usize / size_of::<libc::proc_fdinfo>(),
                    task.assume_init().pti_threadnum,
                )
            }
        }

        let f = Fixture::new(true);
        let room = f.register();
        let workspace = f.workspace();
        let next = workspace.create(&room.id, "second").unwrap();
        let last = workspace.create(&room.id, "third").unwrap();
        let office = Office::default();
        let other = Fixture::new(true);
        let other_project = workspace.register(&other.repo).unwrap();
        let other_room = workspace
            .snapshot(true)
            .unwrap()
            .rooms
            .into_iter()
            .find(|room| room.project_id == other_project)
            .unwrap()
            .id;
        let start_ended = |id: &str| {
            let tree = workspace.resolve(id).unwrap();
            let mut terminals = office.terminal().unwrap();
            let opened = terminals
                .start_with(tree, None, 80, 24, |_| {
                    let mut command = CommandBuilder::new("/bin/sh");
                    command.args(["-c", "printf done"]);
                    Ok(command)
                })
                .unwrap();
            wait_for_packet(&mut terminals, id, opened.id, None);
            terminals.sessions[id].pty.output.watch()
        };
        let other_reader = start_ended(&other_room);
        let base = resources();
        let readers = [&room.id, &next.id, &last.id].map(|id| start_ended(id));
        let ended = resources();
        office
            .unregister(&workspace, &room.project_id, false)
            .unwrap();
        // The socket thread releases its descriptor after its receive timeout.
        thread::sleep(Duration::from_millis(800));
        eprintln!("Mossband test process (FDs, threads): base {base:?}, ended {ended:?}, unregistered {:?}", resources());
        assert!(readers.iter().all(|reader| reader.strong_count() == 0));
        assert!(other_reader.strong_count() > 0);
        let terminals = office.terminal().unwrap();
        assert_eq!(terminals.sessions.len(), 1);
        assert!(terminals.sessions.contains_key(&other_room));
    }

    #[test]
    fn codex_pty_lifecycle_is_local_interactive_and_isolated_by_worktree() {
        use crate::{
            activity::tests::{deliver, event},
            workspace::tests::Fixture,
        };
        use std::fs;

        let f = Fixture::new(true);
        let room = f.register();
        let workspace = f.workspace();
        let second = workspace.create(&room.id, "second").unwrap();
        let bin = f.dir.path().join("test bin");
        fs::create_dir(&bin).unwrap();
        let mut terminals = Terminals::default();
        let launch = |cwd: &Path| codex::command(cwd, std::slice::from_ref(&bin), None, None);
        let resolve = |id: &str| workspace.resolve(id).unwrap();
        assert!(terminals.attach(&resolve(&room.id)).unwrap().is_none());
        assert!(terminals
            .start_with(resolve(&room.id), None, 80, 24, launch)
            .is_err());
        assert!(matches!(terminals.status(&room.id), Status::Idle));

        let codex = bin.join("codex");
        fs::write(
            &codex,
            r#"#!/bin/sh
test -t 0 && test -t 1 && test "$1" = --cd && test "$2" = "$(pwd -P)" || exit 42
test "$#" = 12 && test "$3" = -c && test -S "$MOSSBAND_ACTIVITY" || exit 44
test -z "$ORCA_CLI_COMMAND" || exit 43
printf 'waiting done cwd=%s
' "$(pwd -P)"
while IFS= read -r line; do
  case "$line" in
    exit) printf 'last-output
'; exit 0 ;;
    size) /bin/stty size ;;
    socket) printf 'socket=%s;\n' "$MOSSBAND_ACTIVITY" ;;
    ask) printf 'hunter2?\033]7501;state=blo'; /bin/sleep 0.1; printf 'cked:app=codex:kind=permission\033\\asked\n' ;;
    choose) printf '\033]7501;state=blocked:app=codex:kind=question\033\\asked\n' ;;
    go) printf '\033]7501;state=working:app=codex\033\\going\n' ;;
    die) kill -9 $$ ;;
    title) printf '\033]0;Unrelated title\007titled\n' ;;
    *) printf 'answer=%s
' "$line" ;;
  esac
done
"#,
        )
        .unwrap();
        assert!(terminals
            .start_with(resolve(&room.id), None, 80, 24, launch)
            .is_err());
        fs::set_permissions(&codex, fs::Permissions::from_mode(0o700)).unwrap();

        let start = |terminals: &mut Terminals, room: &str, previous| {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                match terminals.start_in(
                    Some(workspace.data()),
                    resolve(room),
                    previous,
                    false,
                    80,
                    24,
                    |cwd, _| launch(cwd),
                ) {
                    Err(error) if error.code == Code::ConversationChecking => {
                        assert!(Instant::now() < deadline);
                        thread::sleep(Duration::from_millis(5));
                    }
                    result => break result.unwrap(),
                }
            }
        };
        let one = start(&mut terminals, &room.id, None);
        let two = start(&mut terminals, &second.id, None);
        assert_ne!(one.id, two.id);
        wait_for_packet(
            &mut terminals,
            &room.id,
            one.id,
            Some(room.path.to_str().unwrap()),
        );
        wait_for_packet(
            &mut terminals,
            &second.id,
            two.id,
            Some(second.path.to_str().unwrap()),
        );
        assert!(matches!(terminals.status(&room.id), Status::Running));
        let attached = terminals.attach(&resolve(&room.id)).unwrap().unwrap();
        assert_eq!(one.id, attached.id);
        assert_eq!(
            one.id,
            terminals
                .start_with(resolve(&room.id), None, 80, 24, |_| panic!(
                    "duplicate spawn"
                ))
                .unwrap()
                .id
        );
        assert!(terminals.write(&second.id, one.id, b"exit\r").is_err());

        terminals.resize(&room.id, one.id, 73, 19).unwrap();
        terminals.write(&room.id, one.id, b"size\r").unwrap();
        wait_for_packet(&mut terminals, &room.id, one.id, Some("19 73"));
        terminals.write(&second.id, two.id, b"parallel\r").unwrap();
        wait_for_packet(&mut terminals, &second.id, two.id, Some("answer=parallel"));

        let socket = |terminals: &mut Terminals, room: &str, id: u32| {
            terminals.write(room, id, b"socket\r").unwrap();
            let output = wait_for_packet(terminals, room, id, Some(";"));
            let path = output.split("socket=").nth(1).unwrap();
            PathBuf::from(path.split(';').next().unwrap())
        };
        let first = socket(&mut terminals, &room.id, one.id);
        let other = socket(&mut terminals, &second.id, two.id);
        assert_ne!(first, other);
        assert_eq!(shown(&mut terminals, &room.id), "none");
        for socket in [&first, &other] {
            deliver(socket, event("UserPromptSubmit", "1", "", "hunter2"));
        }
        deliver(&first, event("PreToolUse", "1", "a", "npm test"));
        deliver(&other, event("PreToolUse", "1", "a", "rg login"));
        wait_until(&mut terminals, &room.id, "test");
        wait_until(&mut terminals, &second.id, "read");
        terminals.write(&room.id, one.id, b"title\r").unwrap();
        wait_for_packet(&mut terminals, &room.id, one.id, Some("titled"));
        assert_eq!(shown(&mut terminals, &room.id), "test");
        deliver(&first, event("UserPromptSubmit", "2", "", "hunter2"));
        deliver(&first, event("PreToolUse", "2", "b", "npm run build"));
        wait_until(&mut terminals, &room.id, "build");
        terminals.attach(&resolve(&room.id)).unwrap().unwrap();
        assert_eq!(shown(&mut terminals, &room.id), "build");
        deliver(&first, event("Stop", "2", "", ""));
        wait_until(&mut terminals, &room.id, "done");
        assert_eq!(shown(&mut terminals, &second.id), "read");
        // The answer ended, not the process: the same PTY takes the next request.
        assert!(matches!(terminals.status(&room.id), Status::Running));
        deliver(&first, event("UserPromptSubmit", "4", "", "hunter2"));
        deliver(&first, event("Stop", "2", "", ""));
        wait_until(&mut terminals, &room.id, "request");
        assert_eq!(
            one.id,
            terminals.attach(&resolve(&room.id)).unwrap().unwrap().id
        );
        deliver(&first, event("Stop", "4", "", ""));
        wait_until(&mut terminals, &room.id, "done");

        // Each PTY has its own wait, and only output that was read can start or end one.
        assert!(waiting(&mut terminals, &room.id).is_null());
        terminals.write(&room.id, one.id, b"ask\r").unwrap();
        wait_for_packet(&mut terminals, &room.id, one.id, Some("asked"));
        assert_eq!(waiting(&mut terminals, &room.id), "permission");
        assert!(waiting(&mut terminals, &second.id).is_null());
        assert_eq!(shown(&mut terminals, &room.id), "done");
        terminals.write(&second.id, two.id, b"choose\r").unwrap();
        wait_for_packet(&mut terminals, &second.id, two.id, Some("asked"));
        terminals.write(&room.id, one.id, b"go\r").unwrap();
        wait_for_packet(&mut terminals, &room.id, one.id, Some("going"));
        assert!(waiting(&mut terminals, &room.id).is_null());
        assert_eq!(waiting(&mut terminals, &second.id), "question");
        terminals.write(&room.id, one.id, b"ask\r").unwrap();
        wait_for_packet(&mut terminals, &room.id, one.id, Some("asked"));

        terminals.write(&room.id, one.id, b"exit\r").unwrap();
        assert!(wait_for_packet(&mut terminals, &room.id, one.id, None).contains("last-output"));
        assert!(matches!(terminals.status(&room.id), Status::Exited));
        assert!(waiting(&mut terminals, &room.id).is_null());
        assert_eq!(waiting(&mut terminals, &second.id), "question");
        assert!(matches!(terminals.status(&second.id), Status::Running));
        assert_eq!(
            one.id,
            terminals
                .start_with(resolve(&room.id), None, 80, 24, |_| panic!("stale start"))
                .unwrap()
                .id
        );
        let restarted = start(&mut terminals, &room.id, Some(one.id));
        assert_ne!(restarted.id, one.id);
        let mut snapshot_room = resolve(&room.id).room();
        terminals.check_room(&mut snapshot_room);
        assert_eq!(snapshot_room.session_id, Some(restarted.id));
        assert_eq!(terminals.activity()[&room.id].session_id, restarted.id);
        deliver(&first, event("UserPromptSubmit", "3", "", ""));
        assert_eq!(shown(&mut terminals, &room.id), "none");
        assert!(waiting(&mut terminals, &room.id).is_null());
        assert!(terminals.write(&room.id, one.id, b"stale\r").is_err());

        // Killed while it asks: the last status stays unanswered, but nobody waits any more.
        terminals.write(&room.id, restarted.id, b"ask\r").unwrap();
        wait_for_packet(&mut terminals, &room.id, restarted.id, Some("asked"));
        assert_eq!(waiting(&mut terminals, &room.id), "permission");
        terminals.write(&room.id, restarted.id, b"die\r").unwrap();
        let deadline = Instant::now() + Duration::from_secs(4);
        while matches!(terminals.status(&room.id), Status::Running) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        assert!(waiting(&mut terminals, &room.id).is_null());

        let renamed = second.path.with_file_name("unavailable");
        fs::rename(&second.path, renamed).unwrap();
        assert!(terminals.packet(&second.id, two.id, 0, false).is_err());
        assert!(terminals.write(&second.id, two.id, b"exit\r").is_err());
        assert!(terminals.resize(&second.id, two.id, 70, 20).is_err());
        // Its output is followed all the same, so quitting still knows that it waits.
        assert_eq!(waiting(&mut terminals, &second.id), "question");
        assert!(terminals.ending().iter().any(|one| one.waiting));
        terminals.shutdown();
        assert!(terminals
            .start_with(resolve(&room.id), None, 80, 24, |_| panic!("shutdown"))
            .is_err());
    }

    #[test]
    fn a_conversation_goes_on_only_in_the_folder_it_belongs_to() {
        use crate::{
            activity::tests::{deliver, event},
            workspace::tests::{fixture_git, Fixture},
        };
        use std::{cell::Cell, fs};

        // An id says when its conversation began.
        let begun = || {
            let now = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap();
            let digits = format!("{:012x}", now.as_millis() + 1);
            format!("{}-{}-7a92-a615-7a479eff6fb1", &digits[..8], &digits[8..])
        };
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        let data = workspace.data().to_owned();
        let made = workspace.create(&main.id, "made").unwrap();
        let neighbor = workspace.create(&main.id, "neighbor").unwrap();
        // An id lost from the old worktree's record, but newer than both folders.
        let old = begun();
        let bin = f.dir.path().join("test bin");
        fs::create_dir(&bin).unwrap();
        let codex = bin.join("codex");
        // Says how it was started and where its hooks report, and does as it is told.
        let script = r#"#!/bin/sh
case "$1" in resume) echo "resumed $2 $3"; shift 2 ;; --cd) echo "new $1" ;; esac
test "$1" = --cd && test "$2" = "$(pwd -P)" && test "$3" = -c || exit 9
echo "socket=$MOSSBAND_ACTIVITY;"
while IFS= read -r line; do
  case "$line" in
    ready) printf '\033]7501;state=idle:app=codex\033\\is ready\n' ;;
    startup) printf '\033]7501;state=blocked:app=codex:kind=permission:id=startup/hooks\033\\is asking\n' ;;
    work) printf '\033]7501;state=working:app=codex\033\\at work\n' ;;
    *) exit "$line" ;;
  esac
done
"#;
        fs::write(&codex, script).unwrap();
        fs::set_permissions(&codex, fs::Permissions::from_mode(0o700)).unwrap();
        let mut terminals = Terminals::default();
        let resolve = |id: &str| workspace.resolve(id).unwrap();
        let ran = Cell::new(0);
        let start = |terminals: &mut Terminals, room: &str, previous, resume| {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                let result = terminals.start_in(
                    Some(&data),
                    resolve(room),
                    previous,
                    resume,
                    80,
                    24,
                    |cwd, thread| {
                        ran.set(ran.get() + 1);
                        codex::command(cwd, std::slice::from_ref(&bin), None, thread)
                    },
                );
                if !matches!(&result, Err(error) if error.code == Code::ConversationChecking) {
                    break result;
                }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(5));
            }
        };
        let offer = |terminals: &mut Terminals, room: &str| {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                let offer = terminals.offer(&workspace, &resolve(room)).unwrap();
                if offer != Offer::Checking {
                    break offer;
                }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(5));
            }
        };
        let remembered = |terminals: &Terminals, room: &str, expected| {
            let key = resolve(room).checkout().unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                let got = terminals.conversations.of(&data, &key);
                if got == expected {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "expected {expected:?}, got {got:?}"
                );
                thread::sleep(Duration::from_millis(5));
            }
        };
        let socket = |said: &str| {
            let path = said.split("socket=").nth(1).unwrap();
            PathBuf::from(path.split(';').next().unwrap())
        };
        let say = |terminals: &mut Terminals, room: &str, id, line: &str, answer: Option<&str>| {
            let line = format!("{line}\r");
            terminals.write(room, id, line.as_bytes()).unwrap();
            if let Some(answer) = answer {
                wait_for_packet(terminals, room, id, Some(answer));
            }
        };
        // The answer to the last question for output, which says how the session ended.
        let end = |terminals: &mut Terminals, room: &str, id, code: &str| {
            say(terminals, room, id, code, None);
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let from = terminals.sessions[room].pty.output.sent();
                let packet = terminals.packet(room, id, from, false).unwrap();
                if packet[0] & 1 == 1 {
                    let opened = terminals.attach(&resolve(room)).unwrap().unwrap();
                    assert_eq!(opened.failed, packet[0] & 8 == 8);
                    return opened.failed;
                }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(5));
            }
        };
        let record = f.dir.path().join("record.jsonl");
        let hook = |socket: &Path, thread: &str, turn: &str, now: &Path, born: &Path| {
            let line = serde_json::json!({ "type": "session_meta", "payload": { "id": thread, "cwd": born } });
            fs::write(&record, format!("{line}\n")).unwrap();
            let mut event = event("UserPromptSubmit", turn, "", "hunter2");
            event["session_id"] = thread.into();
            event["cwd"] = now.to_str().unwrap().into();
            event["transcript_path"] = record.to_str().unwrap().into();
            deliver(socket, event);
        };

        // Nothing is known, so nothing goes on and nothing is started.
        assert_eq!(offer(&mut terminals, &made.id), Offer::None);
        let refused = start(&mut terminals, &made.id, None, true);
        assert_eq!(refused.err().unwrap().code, Code::ConversationUnsure);
        assert_eq!(ran.get(), 0);

        let one = start(&mut terminals, &made.id, None, false).unwrap().id;
        let said = wait_for_packet(&mut terminals, &made.id, one, Some(";"));
        let first = begun();
        assert!(said.contains("new --cd"), "{said}");
        hook(&socket(&said), &first, "1", &made.path, &made.path);
        remembered(&terminals, &made.id, Ok(Thread::parse(&first)));
        // A session is there, so the question does not arise.
        assert_eq!(offer(&mut terminals, &made.id), Offer::None);
        say(&mut terminals, &made.id, one, "work", Some("at work"));
        assert!(!end(&mut terminals, &made.id, one, "1"), "it was a new one");
        assert_eq!(offer(&mut terminals, &made.id), Offer::Ready);
        assert_eq!(offer(&mut terminals, &main.id), Offer::None);
        let kept = fs::read_to_string(data.join("conversations.json")).unwrap();
        assert!(kept.contains(&first) && !kept.contains("hunter2") && !kept.contains("made"));

        // Another run of the app. Two presses start one Codex, with the id and the folder.
        terminals = Terminals::default();
        assert_eq!(offer(&mut terminals, &made.id), Offer::Ready);
        let before = ran.get();
        let two = start(&mut terminals, &made.id, None, true).unwrap().id;
        for resume in [true, false] {
            let again = start(&mut terminals, &made.id, None, resume).unwrap();
            assert_eq!((again.id, ran.get()), (two, before + 1));
        }
        let said = wait_for_packet(&mut terminals, &made.id, two, Some(";"));
        assert!(said.contains(&format!("resumed {first} --cd")), "{said}");
        // It ends before the conversation is open. A question of the start is not the session.
        say(&mut terminals, &made.id, two, "startup", Some("is asking"));
        assert!(end(&mut terminals, &made.id, two, "1"));
        assert_eq!(offer(&mut terminals, &made.id), Offer::Ready);
        for (first, code) in [(Some("ready"), "1"), (None, "0")] {
            let previous = terminals.sessions[&made.id].id;
            let id = start(&mut terminals, &made.id, Some(previous), true)
                .unwrap()
                .id;
            if let Some(first) = first {
                say(&mut terminals, &made.id, id, first, Some("is ready"));
            }
            assert!(!end(&mut terminals, &made.id, id, code), "{first:?} {code}");
        }
        // A new one that fails as early had nothing to open.
        let previous = terminals.sessions[&made.id].id;
        let id = start(&mut terminals, &made.id, Some(previous), false)
            .unwrap()
            .id;
        assert!(!end(&mut terminals, &made.id, id, "1"));
        assert_eq!(offer(&mut terminals, &made.id), Offer::Ready);

        // The same folder at another path keeps its conversation.
        let away = made.path.with_file_name("away");
        let [from, to] = [&made.path, &away].map(|path| path.to_str().unwrap());
        fixture_git(&f.repo, &["worktree", "move", from, to]);
        let find = |path: &Path| {
            let rooms = workspace.snapshot(true).unwrap().rooms;
            rooms.into_iter().find(|room| room.path == path).unwrap().id
        };
        let moved = find(&away);
        assert_ne!(moved, made.id);
        assert_eq!(offer(&mut terminals, &moved), Offer::Ready);
        // Another folder at the path it had does not get it, whatever Codex would open there.
        fixture_git(&f.repo, &["worktree", "add", "-q", "-b", "again", from]);
        let again = find(&made.path);
        assert_eq!(offer(&mut terminals, &again), Offer::None);
        assert!(start(&mut terminals, &again, None, true).is_err());
        // Not even when the user opened it there inside Codex.
        let id = start(&mut terminals, &again, None, false).unwrap().id;
        let said = wait_for_packet(&mut terminals, &again, id, Some(";"));
        hook(&socket(&said), &first, "1", &made.path, &made.path);
        remembered(&terminals, &again, Err(()));
        end(&mut terminals, &again, id, "0");
        assert_eq!(offer(&mut terminals, &again), Offer::Unsure);
        assert!(start(&mut terminals, &again, Some(id), true).is_err());
        // The folders already existed when this id began, before the session here started.
        fixture_git(&f.repo, &["worktree", "remove", from]);
        let neighbor = neighbor.path.to_str().unwrap();
        fixture_git(&f.repo, &["worktree", "move", neighbor, from]);
        let swapped = find(&made.path);
        let id = start(&mut terminals, &swapped, None, false).unwrap().id;
        let said = wait_for_packet(&mut terminals, &swapped, id, Some(";"));
        hook(&socket(&said), &old, "1", &made.path, &made.path);
        remembered(&terminals, &swapped, Err(()));
        end(&mut terminals, &swapped, id, "0");
        assert_eq!(offer(&mut terminals, &swapped), Offer::Unsure);
        assert_eq!(offer(&mut terminals, &moved), Offer::Ready);

        // Work that no hook tells about: the last conversation is not the one that is known. That
        // stays so when the app ends with the session.
        let id = start(&mut terminals, &moved, None, false).unwrap().id;
        wait_for_packet(&mut terminals, &moved, id, Some(";"));
        say(&mut terminals, &moved, id, "work", Some("at work"));
        terminals.activity();
        let key = resolve(&moved).checkout().unwrap();
        assert!(terminals.conversations.of(&data, &key).is_ok(), "too early");
        terminals.shutdown();
        terminals = Terminals::default();
        assert_eq!(offer(&mut terminals, &moved), Offer::Unsure);
        // A new one that is told about is certain again.
        let id = start(&mut terminals, &moved, None, false).unwrap().id;
        let said = wait_for_packet(&mut terminals, &moved, id, Some(";"));
        let later = begun();
        hook(&socket(&said), &later, "1", &away, &away);
        remembered(&terminals, &moved, Ok(Thread::parse(&later)));
        end(&mut terminals, &moved, id, "0");
        assert_eq!(offer(&mut terminals, &moved), Offer::Ready);

        // A matching marker from an older build still cannot verify the latest conversation.
        let mark = data.join("conversations-in-progress").join(&key);
        fs::write(&mark, &later).unwrap();
        terminals = Terminals::default();
        assert_eq!(
            offer(&mut terminals, &moved),
            Offer::Unfinished {
                began: Thread::parse(&later).and_then(Thread::began)
            }
        );
        let failed = start(&mut terminals, &moved, None, true).err().unwrap();
        assert!(matches!(failed.code, Code::ConversationUnsure));
        fs::remove_file(mark).unwrap();

        // If this tree moves while Codex runs, a hook at its old path cannot claim a new id.
        let id = start(&mut terminals, &moved, None, true).unwrap().id;
        let said = wait_for_packet(&mut terminals, &moved, id, Some(";"));
        assert!(said.contains(&format!("resumed {later} --cd")), "{said}");
        let off = away.with_file_name("off");
        let off_path = off.to_str().unwrap();
        fixture_git(&f.repo, &["worktree", "move", to, off_path]);
        fixture_git(&f.repo, &["worktree", "move", from, to]);
        hook(&socket(&said), &begun(), "2", &away, &away);
        remembered(&terminals, &find(&off), Err(()));
    }
}

#[cfg(test)]
mod assignment_args {
    use super::*;

    #[test]
    fn assignment_is_one_exact_positional_argument_after_all_options() {
        let mut command = CommandBuilder::new("codex");
        command.args([
            "resume",
            "test-thread",
            "--cd",
            "/a folder",
            "-c",
            "hooks=[]",
        ]);
        let task = "- 한글 🌿 'quotes' \"double\" $(literal) && |\nsecond\tline\n  ";
        crate::task::initial_argument(&mut command, task);
        let expected = [
            "codex",
            "resume",
            "test-thread",
            "--cd",
            "/a folder",
            "-c",
            "hooks=[]",
            "--",
            task,
        ]
        .map(std::ffi::OsString::from);
        assert_eq!(command.get_argv().as_slice(), expected.as_slice());
    }
}
