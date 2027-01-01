//! Submits a message through the local Codex inbox addressed to the resident's verified conversation.

use super::{Session, Terminals};
use crate::{
    activity::{Activity, Report},
    attention::Composer,
    codex,
    conversation::{self, Thread},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime},
};

#[cfg(unix)]
use std::{
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::net::UnixStream,
    },
    process::Child,
};
#[cfg(any(windows, test))]
use std::{sync::mpsc, thread};

const MAX_BYTES: usize = 32 * 1024;
const MAX_REPLY: usize = 512 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(2);
const WRITE_TIMEOUT: Duration = Duration::from_millis(150);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ReviewAction {
    Status {
        position: u64,
    },
    Send {
        position: u64,
        message: String,
        attempt: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ReviewReply {
    Ended,
    Waiting,
    Working,
    Checking,
    Unavailable,
    Unverified,
    InvalidText,
    Ready,
    Sent,
    Rejected,
    Uncertain,
}

#[derive(Default)]
pub(super) struct Review {
    last_input: Option<(Instant, Option<u64>)>,
    attempts: HashMap<Thread, ReviewReply>,
    in_flight: Option<Thread>,
}

pub enum ReviewStart {
    Reply(ReviewReply),
    Send(ReviewRequest),
}

pub struct ReviewRequest {
    worktree: String,
    session: u32,
    thread: String,
    position: u64,
    attempt: Thread,
    message: String,
    cwd: PathBuf,
}

impl Terminals {
    pub fn begin_review(
        &mut self,
        worktree_id: String,
        id: u32,
        action: ReviewAction,
    ) -> ReviewStart {
        use ReviewReply::*;
        if self.shutting_down {
            return ReviewStart::Reply(Unavailable);
        }
        let Ok(session) = self.get(&worktree_id, id) else {
            return ReviewStart::Reply(Ended);
        };
        match session.pty.poll_child() {
            Ok(None) => {}
            Ok(Some(_)) => return ReviewStart::Reply(Ended),
            Err(_) => return ReviewStart::Reply(Unavailable),
        }
        let (position, send) = match action {
            ReviewAction::Status { position } => (position, None),
            ReviewAction::Send {
                position,
                message,
                attempt,
            } => {
                let Some(attempt) = Thread::parse(&attempt).filter(|_| valid_message(&message))
                else {
                    return ReviewStart::Reply(InvalidText);
                };
                if let Some(reply) = session.review.attempts.get(&attempt) {
                    return ReviewStart::Reply(*reply);
                }
                (position, Some((attempt, message)))
            }
        };
        let check = session.review_check(position);
        if check != Ready {
            return ReviewStart::Reply(check);
        }
        let Some(thread) = session.review_thread() else {
            return ReviewStart::Reply(Unverified);
        };
        let Some((attempt, message)) = send else {
            return ReviewStart::Reply(Ready);
        };
        if session.review.in_flight.is_some() {
            return ReviewStart::Reply(Checking);
        }
        session.review.in_flight = Some(attempt);
        ReviewStart::Send(ReviewRequest {
            worktree: worktree_id,
            session: id,
            thread,
            position,
            attempt,
            message,
            cwd: session.tree.path.clone(),
        })
    }

    pub fn commit_review(
        &mut self,
        request: &ReviewRequest,
        write: &mut dyn FnMut() -> io::Result<()>,
    ) -> Result<(), ReviewReply> {
        use ReviewReply::*;
        if self.shutting_down {
            return Err(Unavailable);
        }
        let session = self
            .get(&request.worktree, request.session)
            .map_err(|_| Ended)?;
        if session.review.in_flight != Some(request.attempt)
            || !matches!(session.pty.poll_child(), Ok(None))
        {
            return Err(Ended);
        }
        let gate = session.review_check(request.position);
        if gate != Ready {
            return Err(gate);
        }
        if session.review_thread().as_ref() != Some(&request.thread) {
            return Err(Unverified);
        }

        // Only the write itself holds the session lock, so quitting and keyboard input cannot
        // intervene between the final check and dispatch. Waiting for Codex does not hold it.
        write().map_err(|_| Uncertain)
    }

    pub fn finish_review(&mut self, request: &ReviewRequest, outcome: ReviewReply) {
        if let Some(session) = self.sessions.get_mut(&request.worktree).filter(|session| {
            session.id == request.session && session.review.in_flight == Some(request.attempt)
        }) {
            session.review.in_flight = None;
            if matches!(
                outcome,
                ReviewReply::Sent | ReviewReply::Rejected | ReviewReply::Uncertain
            ) {
                session.review.attempts.insert(request.attempt, outcome);
            }
        }
    }
}

impl ReviewRequest {
    pub fn deliver(
        &self,
        commit: impl FnOnce(&mut dyn FnMut() -> io::Result<()>) -> Result<(), ReviewReply>,
    ) -> ReviewReply {
        use ReviewReply::*;
        let Ok(mut rpc) = connect() else {
            return Unavailable;
        };
        let Ok(reply) = rpc.request(
            2,
            "thread/read",
            json!({"threadId": self.thread, "includeTurns": false}),
        ) else {
            return Unavailable;
        };
        let status = thread_status(&reply, &self.thread, &self.cwd);
        if status != Ready {
            return status;
        }
        let event = json!({"id": 3, "method": "thread/queue/add", "params": {
            "threadId": self.thread,
            "clientUserMessageId": self.attempt.to_string(),
            "input": [{"type": "text", "text": self.message, "textElements": []}]
        }});
        if let Err(refused) = commit(&mut || rpc.write(&event)) {
            return refused;
        }
        // Once the write is attempted, a missing acknowledgement is never retried here.
        queue_reply(rpc.receive_reply(3))
    }
}

/// A receipt reads only the verified launcher thread through the same private transport
/// as change notes. A missing or oversized reply leaves the assignment in recovery.
pub(super) fn assignment_received(
    thread: Thread,
    cwd: &Path,
    launched: u64,
    observed: u64,
    text: &str,
) -> Option<bool> {
    let mut rpc = connect().ok()?;
    let id = thread.to_string();
    let reply = rpc
        .request(
            2,
            "thread/read",
            json!({"threadId": id, "includeTurns": true}),
        )
        .ok()?;
    matching_assignment(&reply, &id, cwd, launched, observed, text)
}

fn matching_assignment(
    reply: &Value,
    id: &str,
    cwd: &Path,
    launched: u64,
    observed: u64,
    text: &str,
) -> Option<bool> {
    let session = &reply["thread"];
    if session["id"].as_str() != Some(id) || session["cwd"].as_str().map(Path::new) != Some(cwd) {
        return None;
    }
    let turn = session["turns"]
        .as_array()?
        .iter()
        .filter_map(|turn| {
            let started = Thread::parse(turn["id"].as_str()?)?.began()?;
            (started >= launched).then_some((started, turn))
        })
        .min_by_key(|(started, _)| *started)?;
    if turn.0 != observed {
        return Some(false);
    }
    let item = turn.1["items"]
        .as_array()?
        .iter()
        .find(|item| item["type"] == "userMessage")?;
    let content = item["content"].as_array()?;
    Some(
        content.len() == 1
            && content[0]["type"] == "text"
            && content[0]["text"].as_str() == Some(text),
    )
}

impl Session {
    fn review_check(&self, position: u64) -> ReviewReply {
        use ReviewReply::*;
        let report = self.activity.as_ref().and_then(Activity::report);
        self.pty
            .output
            .with_composer(|composer, usable, end| match composer {
                Composer::Waiting => Waiting,
                Composer::Working => Working,
                Composer::Idle if !usable => Checking,
                Composer::Idle
                    if matches!(
                        report,
                        Some(Report::Request | Report::Working | Report::Using(_))
                    ) =>
                {
                    Working
                }
                Composer::Idle if matches!(report, Some(Report::Quiet)) => Unavailable,
                Composer::Idle if position == end && !self.pty.output_pending() => Ready,
                Composer::Idle => Checking,
                Composer::Unknown => Unavailable,
            })
    }

    fn review_thread(&self) -> Option<String> {
        let (talk, received, started) = self.activity.as_ref()?.review_target()?;
        let folder = conversation::number(self.tree.path.to_str()?);
        if talk.side
            || talk.folder != folder
            || talk.born != Some(folder)
            || self.review.last_input.is_some_and(|(input, sent)| {
                input > received
                    || !started
                        .zip(sent)
                        .is_some_and(|(started, sent)| started >= sent)
            })
        {
            return None;
        }
        Some(talk.thread.to_string())
    }
}

/// The resident can use an embedded server. A local stdio app-server can write to the same
/// persistent inbox without starting or resuming the conversation.
fn connect() -> io::Result<Rpc> {
    let paths = codex::paths();
    let program = codex::executable(&paths).ok_or(io::ErrorKind::NotFound)?;
    let mut command = program.command();
    command
        .args(["app-server", "--listen", "stdio://"])
        .env(
            "PATH",
            std::env::join_paths(paths).map_err(|_| io::ErrorKind::InvalidInput)?,
        )
        .stderr(Stdio::null());
    let transport = Transport::spawn(&mut command)?;
    drop(command);
    Rpc::initialize(transport)
}

impl Review {
    pub(super) fn manual_input(&mut self) {
        let sent = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .ok()
            .and_then(|time| u64::try_from(time.as_millis()).ok());
        self.last_input = Some((Instant::now(), sent));
    }
}

fn valid_message(message: &str) -> bool {
    !message.trim().is_empty()
        && message.len() <= MAX_BYTES
        && !message.chars().any(|ch| {
            ch != '\n'
                && (ch.is_control()
                    || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        })
}

fn thread_status(result: &Value, expected: &str, tree: &Path) -> ReviewReply {
    use ReviewReply::*;
    let thread = &result["thread"];
    if thread["id"].as_str() != Some(expected)
        || thread["cwd"].as_str().map(Path::new) != Some(tree)
    {
        return Unverified;
    }
    let status = &thread["status"];
    match status["type"].as_str() {
        Some("idle" | "notLoaded") => Ready,
        Some("active")
            if status["activeFlags"].as_array().is_some_and(|flags| {
                flags.iter().any(|flag| {
                    matches!(
                        flag.as_str(),
                        Some("waitingOnApproval" | "waitingOnUserInput")
                    )
                })
            }) =>
        {
            Waiting
        }
        Some("active") => Working,
        _ => Unavailable,
    }
}

struct Rpc {
    transport: Transport,
}

enum RpcReply {
    Result(Value),
    Error(i64),
}

fn queue_reply(reply: io::Result<RpcReply>) -> ReviewReply {
    match reply {
        Ok(RpcReply::Result(result)) if result["queuedSubmission"]["id"].is_string() => {
            ReviewReply::Sent
        }
        // A request the protocol rejected cannot reach the queue. A server-side failure can
        // follow a queue write, so keep those outcomes uncertain.
        Ok(RpcReply::Error(-32602..=-32600)) => ReviewReply::Rejected,
        _ => ReviewReply::Uncertain,
    }
}

impl Rpc {
    fn initialize(transport: Transport) -> io::Result<Self> {
        let mut rpc = Self { transport };
        rpc.request(
            1,
            "initialize",
            json!({
                "clientInfo": {"name": "mossband", "version": env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true}
            }),
        )?;
        rpc.write(&json!({"method": "initialized"}))?;
        Ok(rpc)
    }

    fn write(&mut self, event: &Value) -> io::Result<()> {
        let mut line = serde_json::to_vec(event)?;
        line.push(b'\n');
        self.transport.write(line)
    }

    fn request(&mut self, id: u32, method: &str, params: Value) -> io::Result<Value> {
        self.write(&json!({"id": id, "method": method, "params": params}))?;
        self.receive(id)
    }

    fn receive(&mut self, id: u32) -> io::Result<Value> {
        match self.receive_reply(id)? {
            RpcReply::Result(value) => Ok(value),
            RpcReply::Error(_) => Err(io::ErrorKind::Unsupported.into()),
        }
    }

    fn receive_reply(&mut self, id: u32) -> io::Result<RpcReply> {
        let deadline = Instant::now() + RPC_TIMEOUT;
        let mut line = Vec::new();
        loop {
            self.transport.read_line(deadline, &mut line)?;
            let reply: Value = serde_json::from_slice(&line)?;
            if reply["id"].as_u64() == Some(u64::from(id)) {
                return match (reply.get("result"), reply.get("error")) {
                    (Some(result), None) => Ok(RpcReply::Result(result.clone())),
                    (None, Some(error)) if error["message"].is_string() => error["code"]
                        .as_i64()
                        .map(RpcReply::Error)
                        .ok_or_else(|| io::ErrorKind::InvalidData.into()),
                    _ => Err(io::ErrorKind::InvalidData.into()),
                };
            }
            line.clear();
        }
    }
}

/// Append one available chunk and bound the allocation even when a newline never arrives.
fn append_reply(reader: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    let bytes = reader.fill_buf()?;
    let newline = bytes.iter().position(|&byte| byte == b'\n');
    let count = newline.map_or(bytes.len(), |offset| offset + 1);
    if count == 0 || line.len() + count > MAX_REPLY {
        return Err(io::ErrorKind::InvalidData.into());
    }
    line.extend_from_slice(&bytes[..count]);
    reader.consume(count);
    Ok(newline.is_some())
}

fn time_left(deadline: Instant) -> io::Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(left)
}

#[cfg(unix)]
struct Transport {
    stream: BufReader<UnixStream>,
    _helper: Option<InboxServer>,
}

#[cfg(unix)]
impl Transport {
    fn spawn(command: &mut Command) -> io::Result<Self> {
        let (client, server) = UnixStream::pair()?;
        let stdin: OwnedFd = server.try_clone()?.into();
        let stdout: OwnedFd = server.into();
        let helper = InboxServer(
            command
                .stdin(Stdio::from(stdin))
                .stdout(Stdio::from(stdout))
                .spawn()?,
        );
        client.set_write_timeout(Some(WRITE_TIMEOUT))?;
        Ok(Self {
            stream: BufReader::new(client),
            _helper: Some(helper),
        })
    }

    fn write(&mut self, line: Vec<u8>) -> io::Result<()> {
        self.stream.get_mut().write_all(&line)
    }

    fn read_line(&mut self, deadline: Instant, line: &mut Vec<u8>) -> io::Result<()> {
        loop {
            let left = time_left(deadline)?;
            if self.stream.buffer().is_empty() {
                let mut fd = libc::pollfd {
                    fd: self.stream.get_ref().as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                let millis = left.as_millis().clamp(1, i32::MAX as u128) as i32;
                // SAFETY: the stream owns this descriptor and the initialized pollfd lives
                // through the call. Poll also lets us drain a reply whose sender just closed.
                match unsafe { libc::poll(&mut fd, 1, millis) } {
                    0 => return Err(io::ErrorKind::TimedOut.into()),
                    -1 => {
                        let error = io::Error::last_os_error();
                        if error.kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        return Err(error);
                    }
                    _ => {}
                }
            }
            if append_reply(&mut self.stream, line)? {
                return Ok(());
            }
        }
    }
}

#[cfg(unix)]
struct InboxServer(Child);

#[cfg(unix)]
impl Drop for InboxServer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(windows)]
struct Transport {
    helper: Option<crate::child::Child>,
    writer: Option<io::PipeWriter>,
    replies: PipeReplies,
}

#[cfg(windows)]
impl Transport {
    fn spawn(command: &mut Command) -> io::Result<Self> {
        let (stdin, writer) = io::pipe()?;
        let (reader, stdout) = io::pipe()?;
        let replies = PipeReplies::start(reader)?;
        let helper = crate::child::spawn(command.stdin(stdin).stdout(stdout))?;
        Ok(Self {
            helper: Some(helper),
            writer: Some(writer),
            replies,
        })
    }

    fn write(&mut self, line: Vec<u8>) -> io::Result<()> {
        let mut writer = self.writer.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let (sent, outcome) = mpsc::sync_channel(1);
        thread::Builder::new().spawn(move || {
            let result = writer.write_all(&line);
            let _ = sent.send((result, writer));
        })?;
        match outcome.recv_timeout(WRITE_TIMEOUT) {
            Ok((result, writer)) => {
                self.writer = Some(writer);
                result
            }
            Err(error) => {
                // End the job while the caller still holds its dispatch lock. A blocked write
                // must not finish later, after the caller lets keyboard input or shutdown through.
                if let Some(helper) = self.helper.take() {
                    helper.stop();
                }
                Err(pipe_error(error))
            }
        }
    }

    fn read_line(&mut self, deadline: Instant, line: &mut Vec<u8>) -> io::Result<()> {
        *line = self.replies.receive(deadline)?;
        Ok(())
    }
}

#[cfg(any(windows, test))]
struct PipeReplies(mpsc::Receiver<io::Result<Vec<u8>>>);

#[cfg(any(windows, test))]
impl PipeReplies {
    fn start(reader: io::PipeReader) -> io::Result<Self> {
        let (send, receive) = mpsc::sync_channel(1);
        thread::Builder::new().spawn(move || {
            let mut reader = BufReader::new(reader);
            loop {
                let mut line = Vec::new();
                let result = loop {
                    match append_reply(&mut reader, &mut line) {
                        Ok(false) => (),
                        Ok(true) => break Ok(line),
                        Err(error) => break Err(error),
                    }
                };
                let failed = result.is_err();
                if send.send(result).is_err() || failed {
                    break;
                }
            }
        })?;
        Ok(Self(receive))
    }

    fn receive(&self, deadline: Instant) -> io::Result<Vec<u8>> {
        self.0
            .recv_timeout(time_left(deadline)?)
            .map_err(pipe_error)?
    }
}

#[cfg(any(windows, test))]
fn pipe_error(error: mpsc::RecvTimeoutError) -> io::Error {
    match error {
        mpsc::RecvTimeoutError::Timeout => io::ErrorKind::TimedOut,
        mpsc::RecvTimeoutError::Disconnected => io::ErrorKind::BrokenPipe,
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn socket_rpc(stream: BufReader<UnixStream>) -> Rpc {
        Rpc {
            transport: Transport {
                stream,
                _helper: None,
            },
        }
    }

    #[cfg(unix)]
    #[test]
    fn rpc_reads_split_lines_until_the_matching_response() {
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut rpc = socket_rpc(BufReader::with_capacity(8, client));
        server
            .write_all(b"{\"method\":\"event\"}\n{\"id\":7,\"result\":{\"ok\":true}}\n")
            .unwrap();
        assert_eq!(rpc.receive(7).unwrap(), json!({ "ok": true }));
    }

    #[cfg(unix)]
    #[test]
    fn queue_error_means_nothing_was_sent_and_a_missing_reply_is_uncertain() {
        for (wire, expected) in [
            (
                "{\"id\":3,\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}\n",
                ReviewReply::Rejected,
            ),
            (
                "{\"id\":3,\"error\":{\"code\":-32603,\"message\":\"Internal error\"}}\n",
                ReviewReply::Uncertain,
            ),
            (
                "{\"id\":3,\"result\":{\"queuedSubmission\":{\"id\":\"queued\"}}}\n",
                ReviewReply::Sent,
            ),
            ("{\"id\":3,\"result\":{}}\n", ReviewReply::Uncertain),
            ("", ReviewReply::Uncertain),
        ] {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut rpc = socket_rpc(BufReader::new(client));
            server.write_all(wire.as_bytes()).unwrap();
            drop(server);
            assert_eq!(queue_reply(rpc.receive_reply(3)), expected, "{wire:?}");
        }
    }

    #[test]
    fn review_pipe_preserves_complete_lines_and_bounds_partial_output() {
        let (reader, mut writer) = io::pipe().unwrap();
        let replies = PipeReplies::start(reader).unwrap();
        let received = || replies.receive(Instant::now() + RPC_TIMEOUT);
        writer.write_all(b"first\nsecond\n").unwrap();
        assert_eq!(received().unwrap(), b"first\n");
        assert_eq!(received().unwrap(), b"second\n");
        writer.write_all(&vec![b'x'; MAX_REPLY]).unwrap();
        writer.write_all(b"\n").unwrap();
        assert_eq!(received().unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn review_pipe_times_out_with_an_incomplete_reply() {
        let (reader, mut writer) = io::pipe().unwrap();
        let replies = PipeReplies::start(reader).unwrap();
        writer.write_all(b"unfinished").unwrap();
        let deadline = Instant::now() + Duration::from_millis(50);
        assert_eq!(
            replies.receive(deadline).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        writer.write_all(b"\n").unwrap();
        assert_eq!(
            replies.receive(Instant::now() + RPC_TIMEOUT).unwrap(),
            b"unfinished\n"
        );
    }

    #[test]
    fn a_receipt_can_only_match_the_exact_first_turn_since_start() {
        let id = "8942016d-018c-430e-a7f9-47baf45974bf";
        let here = Path::new("/fern");
        let first = "00000000-0002-7123-8123-123456789abc";
        let later = "00000000-0003-7123-8123-123456789abc";
        let old = "00000000-0001-7123-8123-123456789abc";
        let turn = |id, text| {
            json!({
                "id": id,
                "items": [{"type": "userMessage", "content": [{"type": "text", "text": text}]}]
            })
        };
        let task = "- 한글 🌿\n";
        let reply = json!({"thread": {"id": id, "cwd": "/fern", "turns": [
            turn(old, "older"), turn(first, task), turn(later, task)
        ]}});
        assert_eq!(
            matching_assignment(&reply, id, here, 2, 2, task),
            Some(true)
        );
        assert_eq!(
            matching_assignment(&reply, id, here, 2, 2, task.trim()),
            Some(false)
        );
        assert_eq!(
            matching_assignment(&reply, id, here, 2, 3, task),
            Some(false)
        );
        assert_eq!(
            matching_assignment(&reply, id, Path::new("/other"), 2, 2, task),
            None
        );
    }

    #[test]
    fn review_accepts_newlines_but_no_control_characters() {
        assert!(valid_message("파일: a.txt\n새 줄 4\n고쳐 주세요."));
        for message in ["x\x1b[201~\r", "x\u{009b}201~", "x\u{202e}", "x\t", "  "] {
            assert!(!valid_message(message), "{message:?}");
        }
        assert!(!valid_message(&"가".repeat(MAX_BYTES / 3 + 1)));
    }

    #[test]
    fn the_inbox_must_name_the_same_idle_thread_at_the_same_checkout() {
        let result = |id, cwd, status| json!({"thread": {"id": id, "cwd": cwd, "status": status}});
        let idle = || json!({"type": "idle"});
        let picked = Path::new("/work/a");
        assert_eq!(
            thread_status(&result("abc", "/work/a", idle()), "abc", picked),
            ReviewReply::Ready
        );
        assert_eq!(
            thread_status(&result("def", "/work/a", idle()), "abc", picked),
            ReviewReply::Unverified
        );
        assert_eq!(
            thread_status(&result("abc", "/work/b", idle()), "abc", picked),
            ReviewReply::Unverified
        );
        let waiting = json!({"type":"active","activeFlags":["waitingOnApproval"]});
        assert_eq!(
            thread_status(&result("abc", "/work/a", waiting), "abc", picked),
            ReviewReply::Waiting
        );
        assert_eq!(
            thread_status(
                &result("abc", "/work/a", json!({"type":"active"})),
                "abc",
                picked
            ),
            ReviewReply::Working
        );
    }
}
