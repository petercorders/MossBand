use crate::{
    activity::{Activity, Report},
    attention::Waiting,
    output::Output,
    setup,
    workspace::{Workspace, Worktree},
};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::HashMap,
    io,
    os::{fd::RawFd, unix::fs::PermissionsExt},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};
use tauri::ipc::Response;

#[derive(Default)]
pub struct Terminals {
    next_id: u32,
    sessions: HashMap<String, Session>,
    shutting_down: bool,
}

struct Session {
    id: u32,
    tree: Worktree,
    pty: Pty,
    // Absent when its socket could not be opened. The session runs all the same.
    activity: Option<Activity>,
}

#[derive(Serialize)]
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
    state: Status,
    /// The size its output was written for.
    cols: u16,
    rows: u16,
    /// The output before this was in a window already, which answered what it asked the terminal.
    sent: u64,
}

/// What the window may know about a session: fixed names and a number of seconds.
#[derive(Serialize)]
pub struct Condition {
    /// Absent where no signal can arrive.
    report: Option<Report>,
    waiting: Option<Waiting>,
}

/// A session that quitting would end. One whose process could not be checked counts too.
#[derive(Serialize)]
pub struct Ending {
    id: u32,
    state: Status,
    waiting: bool,
}

impl Session {
    fn opened(&mut self) -> Opened {
        let state = match self.pty.child.try_wait() {
            Ok(Some(_)) => Status::Exited,
            Ok(None) => Status::Running,
            Err(_) => Status::Unknown,
        };
        let master = self.pty.master.as_ref().unwrap();
        let size = master.get_size().unwrap_or_default();
        Opened {
            id: self.id,
            state,
            cols: size.cols,
            rows: size.rows,
            sent: self.pty.output.sent(),
        }
    }
}

impl Terminals {
    pub fn status(&mut self, worktree_id: &str) -> Status {
        self.sessions
            .get_mut(worktree_id)
            .map_or(Status::Idle, |session| session.opened().state)
    }

    pub fn has_unavailable_session(&mut self, rooms: &[crate::workspace::Room]) -> bool {
        self.sessions.iter_mut().any(|(id, session)| {
            !rooms.iter().any(|room| &room.id == id)
                && matches!(session.opened().state, Status::Running | Status::Unknown)
        })
    }

    /// Sessions of a project that may be running, wherever its worktrees are by now.
    pub fn live_in(&mut self, project_id: &str) -> usize {
        self.sessions
            .values_mut()
            .filter(|session| session.tree.project_id() == project_id)
            .filter_map(|session| (!matches!(session.opened().state, Status::Exited)).then_some(()))
            .count()
    }

    pub fn attach(&mut self, tree: &Worktree) -> Result<Option<Opened>, String> {
        tree.verify()?;
        Ok(self.sessions.get_mut(&tree.id).map(Session::opened))
    }

    pub fn start(
        &mut self,
        workspace: &Workspace,
        tree: Worktree,
        previous_id: Option<u32>,
        cols: u16,
        rows: u16,
    ) -> Result<Opened, String> {
        // Unregistering holds these terminals too, so the answer stays true until the session is counted.
        workspace.check_registered(&tree)?;
        self.start_with(tree, previous_id, cols, rows, codex_command)
    }

    fn start_with(
        &mut self,
        tree: Worktree,
        previous_id: Option<u32>,
        cols: u16,
        rows: u16,
        command: impl FnOnce(&Path) -> Result<CommandBuilder, String>,
    ) -> Result<Opened, String> {
        if self.shutting_down {
            return Err("앱을 종료하는 중입니다.".into());
        }
        tree.verify()?;
        if let Some(session) = self.sessions.get_mut(&tree.id) {
            let opened = session.opened();
            if previous_id != Some(opened.id) || !matches!(opened.state, Status::Exited) {
                return Ok(opened);
            }
        }
        if self.sessions.iter_mut().any(|(id, session)| {
            id != &tree.id
                && tree.same_checkout(&session.tree)
                && !matches!(session.opened().state, Status::Exited)
        }) {
            return Err("이 워크트리의 기존 Codex 세션이 이전 경로에 남아 있습니다. 경로를 복원하거나 앱을 종료해 세션을 정리해 주세요.".into());
        }
        let next_id = self
            .next_id
            .checked_add(1)
            .ok_or("새 터미널 식별자를 만들 수 없습니다.")?;
        let size = grid(cols, rows)?;
        let mut command = command(&tree.path)?;
        let activity = Activity::listen().ok();
        if let (Some(activity), Ok(program)) = (&activity, std::env::current_exe()) {
            activity.attach(&mut command, &program);
        }
        tree.verify()?;
        let pty = Pty::spawn(command, &tree.path, size)?;
        tree.verify()?;
        self.next_id = next_id;
        let mut session = Session {
            id: next_id,
            pty,
            tree,
            activity,
        };
        let opened = session.opened();
        self.sessions.insert(session.tree.id.clone(), session);
        Ok(opened)
    }

    pub fn activity(&mut self) -> HashMap<String, Condition> {
        self.sessions
            .iter_mut()
            .map(|(id, session)| {
                // Codex cannot take back its last status when it is killed.
                let running = matches!(session.opened().state, Status::Running);
                let condition = Condition {
                    report: session.activity.as_ref().and_then(Activity::report),
                    waiting: session.pty.output.waiting().filter(|_| running),
                };
                (id.clone(), condition)
            })
            .collect()
    }

    pub fn ending(&mut self) -> Vec<Ending> {
        if self.shutting_down {
            return Vec::new();
        }
        self.sessions
            .values_mut()
            .filter_map(|session| {
                let Opened { id, state, .. } = session.opened();
                let waiting =
                    matches!(state, Status::Running) && session.pty.output.waiting().is_some();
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

    /// Takes an approval back. Not for an app that is already exiting.
    pub fn cancel_quit(&mut self) {
        self.shutting_down = false;
    }

    /// What the window needs next: flags, the position to ask from after this, and the output.
    /// Flag 1 says the session ended and this was all, flag 2 that no window ever had some output
    /// before this, and flag 4 that some is missing here.
    pub fn read(
        &mut self,
        worktree_id: &str,
        id: u32,
        from: u64,
        hidden: bool,
    ) -> Result<Response, String> {
        self.packet(worktree_id, id, from, hidden)
            .map(Response::new)
    }

    fn packet(
        &mut self,
        worktree_id: &str,
        id: u32,
        from: u64,
        hidden: bool,
    ) -> Result<Vec<u8>, String> {
        let session = self.get(worktree_id, id)?;
        let taken = session
            .pty
            .output
            .take(from, hidden)
            .map_err(terminal_error)?;
        let ended = taken.finished
            && session
                .pty
                .child
                .try_wait()
                .map_err(terminal_error)?
                .is_some();
        let mut packet = Vec::with_capacity(9 + taken.bytes.len());
        packet.push(u8::from(ended) | u8::from(taken.skipped) << 1 | u8::from(taken.cut) << 2);
        packet.extend(taken.next.to_le_bytes());
        packet.extend(taken.bytes);
        Ok(packet)
    }

    pub fn write(&mut self, worktree_id: &str, id: u32, bytes: &[u8]) -> Result<usize, String> {
        if bytes.len() > 8192 {
            return Err("터미널 입력이 너무 큽니다.".into());
        }
        self.get(worktree_id, id)?
            .pty
            .write(bytes)
            .map_err(terminal_error)
    }

    pub fn resize(
        &mut self,
        worktree_id: &str,
        id: u32,
        cols: u16,
        rows: u16,
    ) -> Result<(), String> {
        self.get(worktree_id, id)?
            .pty
            .master
            .as_ref()
            .unwrap()
            .resize(grid(cols, rows)?)
            .map_err(terminal_error)
    }

    pub fn shutdown(&mut self) {
        self.shutting_down = true;
        self.sessions.clear();
    }

    fn get(&mut self, worktree_id: &str, id: u32) -> Result<&mut Session, String> {
        let session = self
            .sessions
            .get_mut(worktree_id)
            .filter(|session| session.id == id)
            .ok_or("이 워크트리에 해당 터미널이 열려 있지 않습니다.")?;
        session.tree.verify()?;
        Ok(session)
    }
}

/// What the first screen says about Codex, found the way a session would find it.
pub fn codex_readiness() -> setup::Tool {
    let paths = codex_paths();
    setup::codex(find_codex(&paths), &paths)
}

fn codex_command(cwd: &Path) -> Result<CommandBuilder, String> {
    command_from_paths(cwd, &codex_paths())
}

fn codex_paths() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut paths: Vec<_> = std::env::var_os("PATH")
        .iter()
        .flat_map(std::env::split_paths)
        .filter(|path| path.is_absolute())
        .collect();
    paths.extend(home.iter().flat_map(|home| {
        [
            home.join(".local/bin"),
            home.join(".codex/bin"),
            home.join(".volta/bin"),
        ]
    }));
    paths.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    paths
}

fn command_from_paths(cwd: &Path, paths: &[PathBuf]) -> Result<CommandBuilder, String> {
    let executable = find_codex(paths).ok_or(
        "Codex CLI를 찾을 수 없습니다. Codex CLI를 설치한 뒤 다시 시작 버튼을 눌러 주세요.",
    )?;
    let mut command = CommandBuilder::new(executable);
    command.arg("--cd");
    command.arg(cwd);
    command.env("PATH", std::env::join_paths(paths).map_err(terminal_error)?);
    Ok(command)
}

fn find_codex(paths: &[PathBuf]) -> Option<PathBuf> {
    paths
        .iter()
        .filter(|path| path.is_absolute())
        .find_map(|path| {
            let executable = path.join("codex");
            let metadata = executable.metadata().ok()?;
            (metadata.is_file() && metadata.permissions().mode() & 0o111 != 0).then_some(executable)
        })
}

fn grid(cols: u16, rows: u16) -> Result<PtySize, String> {
    if !(2..=500).contains(&cols) || !(2..=300).contains(&rows) {
        return Err("터미널 크기가 지원 범위를 벗어났습니다.".into());
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn terminal_error(error: impl std::fmt::Display) -> String {
    format!("터미널 오류 · {error}")
}

struct Pty {
    output: Output,
    master: Option<Box<dyn MasterPty + Send>>,
    child: Box<dyn Child + Send + Sync>,
    fd: RawFd,
}

impl Pty {
    fn spawn(mut command: CommandBuilder, cwd: &Path, size: PtySize) -> Result<Self, String> {
        let pair = native_pty_system().openpty(size).map_err(terminal_error)?;
        let fd = pair
            .master
            .as_raw_fd()
            .ok_or("PTY 핸들을 열 수 없습니다.")?;
        // SAFETY: the owned master keeps fd open. fcntl only changes its I/O mode.
        let result = unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags < 0 {
                flags
            } else {
                libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK)
            }
        };
        if result < 0 {
            return Err(terminal_error(io::Error::last_os_error()));
        }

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
        for (key, _) in std::env::vars_os().filter(|(key, _)| {
            let key = key.to_string_lossy();
            key.starts_with("ORCA_")
                || matches!(
                    key.as_ref(),
                    "CODEX_CI" | "CODEX_SESSION_ID" | "CODEX_THREAD_ID" | "CODEX_TOOL_CALL_ID"
                )
        }) {
            command.env_remove(key);
        }
        // Before the program, so that nothing runs that nobody reads. Our own end of the PTY is
        // open until this returns, so the reader does not take the empty PTY for one that ended.
        let output = Output::follow(fd).map_err(terminal_error)?;
        let child = pair.slave.spawn_command(command).map_err(terminal_error)?;
        Ok(Self {
            output,
            master: Some(pair.master),
            child,
            fd,
        })
    }

    fn write(&self, bytes: &[u8]) -> io::Result<usize> {
        // SAFETY: master owns fd and bytes is readable for its full length.
        let length = unsafe { libc::write(self.fd, bytes.as_ptr().cast(), bytes.len()) };
        if length >= 0 {
            return Ok(length as usize);
        }
        let error = io::Error::last_os_error();
        match error.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => Ok(0),
            _ => Err(error),
        }
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            if let Some(group) = self
                .master
                .as_ref()
                .and_then(|master| master.process_group_leader())
            {
                // SAFETY: portable-pty reports the foreground group on this controlling tty.
                unsafe {
                    libc::kill(-group, libc::SIGHUP);
                    libc::kill(-group, libc::SIGCONT);
                }
            }
            let _ = self.child.kill();
        }
        // The reader uses the descriptor that closes with the master.
        self.output.stop();
        debug_assert!(self.output.stopped());
        // Closing the master also hangs up the tty and releases pending I/O.
        self.master.take();
        for _ in 0..10 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
        if let Some(pid) = self.child.process_id() {
            // SAFETY: the child has not been reaped and still owns this PID.
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        }
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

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
    fn shell_is_interactive_respects_cwd_and_is_reaped_on_close() {
        let mut shell = CommandBuilder::new("/bin/zsh");
        shell.args(["-f", "-i"]);
        let pty = Pty::spawn(shell, Path::new("/private/tmp"), grid(80, 24).unwrap()).unwrap();
        let pid = pty.child.process_id().unwrap() as libc::pid_t;
        pty.master
            .as_ref()
            .unwrap()
            .resize(grid(73, 19).unwrap())
            .unwrap();
        pty.write(b"test -t 0 && printf '\\nPWD=%s size=%s\\n' \"$(pwd)\" \"$(stty size)\"\r")
            .unwrap();
        read_until(&pty, "PWD=/private/tmp size=19 73");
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
        let pty = Pty::spawn(endless, Path::new("/private/tmp"), grid(80, 24).unwrap()).unwrap();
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
        let mut child = std::mem::replace(&mut session.pty.child, Box::new(Unreadable));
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
        let refused = |reason: &str| {
            let error = office
                .unregister(&workspace, &first.project_id, false)
                .unwrap_err();
            assert!(error.contains(reason), "{error}");
            assert_eq!(workspace.snapshot(false).unwrap().project_count, 1);
        };
        let one = start(&first.id);
        let two = start(&second.id);
        refused("세션이 2개");
        let end = |room: &str, id| {
            let mut terminals = office.terminal().unwrap();
            terminals.write(room, id, b"\r").unwrap();
            wait_for_packet(&mut terminals, room, id, None);
        };
        end(&second.id, two);
        refused("세션이 1개");

        // Not knowing whether it runs is no permission.
        let mut child = {
            let mut terminals = office.terminal().unwrap();
            let session = terminals.sessions.get_mut(&first.id).unwrap();
            std::mem::replace(&mut session.pty.child, Box::new(Unreadable))
        };
        refused("세션이 1개");
        let mut terminals = office.terminal().unwrap();
        std::mem::swap(
            &mut terminals.sessions.get_mut(&first.id).unwrap().pty.child,
            &mut child,
        );
        drop(terminals);

        // The session outlives the path its repository had.
        let moved = f.repo.with_file_name("moved");
        std::fs::rename(&f.repo, &moved).unwrap();
        refused("세션이 1개");
        std::fs::rename(&moved, &f.repo).unwrap();
        end(&first.id, one);

        *office.unsaved.lock().unwrap() = Some(first.project_id.clone());
        refused("저장하지 않은 파일");
        // Another project's file is no reason.
        *office.unsaved.lock().unwrap() = Some("another".into());
        let tree = workspace.resolve(&first.id).unwrap();
        office
            .unregister(&workspace, &first.project_id, false)
            .unwrap();
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 0);

        // A start that found its worktree before that. The empty size starts nothing by itself.
        let late = office
            .terminal()
            .unwrap()
            .start(&workspace, tree, None, 0, 0);
        assert!(late.err().unwrap().contains("등록을 해제한"));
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
        let launch = |cwd: &Path| command_from_paths(cwd, std::slice::from_ref(&bin));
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

        let one = terminals
            .start_with(resolve(&room.id), None, 80, 24, launch)
            .unwrap();
        let two = terminals
            .start_with(resolve(&second.id), None, 80, 24, launch)
            .unwrap();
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
        let restarted = terminals
            .start_with(resolve(&room.id), Some(one.id), 80, 24, launch)
            .unwrap();
        assert_ne!(restarted.id, one.id);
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
}
