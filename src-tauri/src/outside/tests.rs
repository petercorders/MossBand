use super::*;
use std::{
    cell::RefCell,
    fs,
    io::Write,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

const CHAIN: &str = "MOSSBAND_STAND_IN";

/// This program under another name. It starts the rest of its chain, says so and waits until the
/// test ends.
#[test]
#[ignore = "started by the other tests under the name of a tool"]
fn stand_in() {
    let Ok(chain) = std::env::var(CHAIN) else {
        return;
    };
    // A bar, because a path of Windows holds a colon.
    if let Some((next, rest)) = chain.split_once('|') {
        spawn(&mut command(Path::new(next), rest));
    }
    // Each line names a folder to move to, and an empty one or the end of the input ends it.
    for line in io::stdin().lines() {
        let line = line.unwrap();
        if line.is_empty() {
            break;
        }
        std::env::set_current_dir(line).unwrap();
    }
}

fn command(program: &Path, chain: &str) -> Command {
    let mut command = Command::new(program);
    command
        .args(["--exact", "outside::tests::stand_in", "--ignored"])
        .env(CHAIN, chain)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

/// Linux does not run a program while another test, about to start its own, still has the copy open.
fn spawn(command: &mut Command) -> Child {
    loop {
        match command.spawn() {
            Err(error) if error.kind() == io::ErrorKind::ExecutableFileBusy => {
                std::thread::sleep(Duration::from_millis(5));
            }
            started => return started.unwrap(),
        }
    }
}

struct Scratch {
    dir: tempfile::TempDir,
    children: RefCell<Vec<Child>>,
    /// Only stand-ins are looked at. Real agents run on this machine, and one may run the tests.
    known: RefCell<HashSet<Key>>,
    state: RefCell<State>,
}

impl Scratch {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            children: RefCell::default(),
            known: RefCell::default(),
            state: RefCell::default(),
        }
    }

    fn root(&self) -> PathBuf {
        let root = self.dir.path().canonicalize().unwrap();
        // The system names the folder of a process without the prefix Windows adds here.
        #[cfg(windows)]
        let root = PathBuf::from(root.to_str().unwrap().strip_prefix(r"\\?\").unwrap());
        root
    }

    fn folder(&self, name: &str) -> PathBuf {
        let folder = self.root().join(name);
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    fn program(&self, name: &str) -> PathBuf {
        let program = self
            .folder("bin")
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        fs::create_dir_all(program.parent().unwrap()).unwrap();
        // A copy, because the system can name a hard link after the original.
        if !program.exists() {
            fs::copy(std::env::current_exe().unwrap(), &program).unwrap();
        }
        program
    }

    /// Starts the first program, which starts the next one, and so on.
    fn start(&self, folder: &Path, chain: &[&str]) -> Pid {
        let programs: Vec<_> = chain.iter().map(|name| self.program(name)).collect();
        let rest: String = programs[1..]
            .iter()
            .map(|program| format!("{}|", program.display()))
            .collect();
        let child = spawn(
            command(&programs[0], &rest)
                .current_dir(folder)
                .stdin(Stdio::piped()),
        );
        let pid = child.id() as Pid;
        let before = self.known.borrow().len();
        self.children.borrow_mut().push(child);
        wait(|| {
            self.processes();
            self.known.borrow().len() == before + chain.len()
        });
        pid
    }

    fn stop(&self, pid: Pid) {
        let mut children = self.children.borrow_mut();
        let at = children.iter().position(|one| one.id() == pid as u32);
        let mut child = children.remove(at.unwrap());
        child.kill().unwrap();
        child.wait().unwrap();
    }

    fn processes(&self) -> Vec<Process> {
        let programs = self.root().join("bin");
        let mut known = self.known.borrow_mut();
        let mut processes = system::processes().unwrap();
        processes.retain(|one| {
            // Between fork and exec it still has the name and folder of the test itself.
            if system::program(one.key.pid).is_some_and(|program| program.starts_with(&programs)) {
                known.insert(one.key);
            }
            known.contains(&one.key)
        });
        processes
    }

    fn list(&self, own: Pid) -> Vec<(Agent, PathBuf)> {
        self.outside(own)
            .into_iter()
            .map(|one| (one.agent, one.folder.into()))
            .collect()
    }

    fn outside(&self, own: Pid) -> Vec<Outside> {
        self.state.borrow_mut().find(own, &self.processes(), folder)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // Closing the input ends every stand-in of a chain.
        for mut child in self.children.take() {
            drop(child.stdin.take());
            let _ = child.wait();
        }
    }
}

fn wait(mut done: impl FnMut() -> bool) {
    let limit = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < limit, "a stand-in did not get there");
        std::thread::sleep(Duration::from_millis(5));
    }
}

const NOBODY: Pid = Pid::MAX;

/// Letters by their numbers, because no source file outside the texts may hold Korean ones.
fn korean(letters: &[u16], rest: &str) -> String {
    String::from_utf16(letters).unwrap() + rest
}

#[test]
fn both_tools_are_found_with_their_folder_and_start() {
    let scratch = Scratch::new();
    let (first, second) = (scratch.folder("first café"), scratch.folder("second"));
    let began = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let codex = scratch.start(&first, &["codex"]);
    scratch.start(&second, &["claude"]);
    // The native build of Claude Code is named after its version.
    scratch.start(&first, &["native/claude/versions/2.1.0"]);
    scratch.start(&first, &["codex-helper"]);
    let listed = scratch.outside(NOBODY);
    let seen: Vec<_> = listed
        .iter()
        .map(|one| (one.agent, Path::new(&one.folder)))
        .collect();
    assert_eq!(
        seen,
        [
            (Agent::Codex, &*first),
            (Agent::ClaudeCode, &*second),
            (Agent::ClaudeCode, &*first)
        ]
    );
    // Linux counts in hundredths from a boot time in whole seconds.
    assert!(listed[0].started.abs_diff(began) < 5000);
    assert!(listed[0].id.starts_with(&format!("{codex}-")));
    let state = scratch.state.borrow();
    assert_eq!(state.folders[&listed[1].id], second);
    assert_eq!(state.folders.len(), 3);
}

#[test]
fn an_agent_that_moves_on_is_read_again() {
    let scratch = Scratch::new();
    // Korean letters and spaces, as folders of real people have.
    let (first, next) = (
        scratch.folder(&korean(&[0xc774, 0xb07c], " first folder")),
        scratch.folder(&korean(&[0xc232], " next folder")),
    );
    scratch.start(&first, &["claude"]);
    let before = scratch.outside(NOBODY);
    assert_eq!(Path::new(&before[0].folder), first);
    let mut input = scratch.children.borrow_mut()[0].stdin.take().unwrap();
    writeln!(input, "{}", next.display()).unwrap();
    wait(|| scratch.list(NOBODY) == [(Agent::ClaudeCode, next.clone())]);
    assert_eq!(scratch.outside(NOBODY)[0].id, before[0].id);
    assert_eq!(scratch.state.borrow().folders[&before[0].id], next);
    scratch.children.borrow_mut()[0].stdin = Some(input);
}

#[test]
fn a_wrapper_and_its_helpers_are_one_agent() {
    let scratch = Scratch::new();
    let folder = scratch.folder("project");
    scratch.start(&folder, &["codex", "codex"]);
    scratch.start(&folder, &["claude", "shell", "claude"]);
    scratch.start(&folder, &["launcher", "codex"]);
    assert_eq!(
        scratch.list(NOBODY),
        [
            (Agent::Codex, folder.clone()),
            (Agent::ClaudeCode, folder.clone()),
            (Agent::Codex, folder)
        ]
    );
}

#[test]
fn what_our_sessions_started_is_left_out() {
    let scratch = Scratch::new();
    let folder = scratch.folder("project");
    let own = scratch.start(&folder, &["mossband", "shell", "codex", "claude"]);
    scratch.start(&folder, &["claude"]);
    assert_eq!(scratch.list(NOBODY).len(), 3);
    assert_eq!(scratch.list(own), [(Agent::ClaudeCode, folder)]);
}

#[test]
fn our_agents_stay_ours_when_the_process_in_between_ends() {
    let one = |pid, parent, terminal, agent| Process {
        key: Key { pid, start: 1 },
        parent,
        terminal,
        started: 1,
        agent,
    };
    let codex = Some(Agent::Codex);
    let place = |_: &Process| Some(PathBuf::from("/work"));
    let mut state = State::default();
    let before = [
        one(10, 1, 7, None),
        one(11, 10, 0, None),
        one(12, 11, 0, codex),
    ];
    assert!(state.find(10, &before, place).is_empty());
    let orphan = [one(10, 1, 7, None), one(12, 1, 0, codex)];
    assert!(state.find(10, &orphan, place).is_empty());
    // Not seen before, but on the terminal of one of our sessions.
    let terminal = [
        one(10, 1, 7, None),
        one(11, 10, 8, None),
        one(13, 1, 8, codex),
        one(14, 1, 7, codex),
    ];
    let listed = state.find(10, &terminal, place);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "14-1", "Mossband shares its own terminal");
}

#[test]
fn an_ended_agent_is_gone() {
    let scratch = Scratch::new();
    let folder = scratch.folder("project");
    let codex = scratch.start(&folder, &["codex"]);
    scratch.start(&folder, &["claude"]);
    let id = scratch.outside(NOBODY)[0].id.clone();
    assert!(scratch.state.borrow().folders.contains_key(&id));
    scratch.stop(codex);
    assert_eq!(scratch.list(NOBODY), [(Agent::ClaudeCode, folder)]);
    assert!(!scratch.state.borrow().folders.contains_key(&id));
}

#[test]
fn a_reused_process_number_is_another_agent() {
    let one = |start| {
        [Process {
            key: Key { pid: 20, start },
            parent: 1,
            terminal: 3,
            started: start,
            agent: Some(Agent::Codex),
        }]
    };
    let mut state = State::default();
    let first = state.find(NOBODY, &one(5), |_| Some("/first".into()));
    let second = state.find(NOBODY, &one(6), |_| Some("/second".into()));
    assert_ne!(first[0].id, second[0].id);
    assert!(!state.folders.contains_key(&first[0].id));
    assert_eq!(state.folders[&second[0].id], Path::new("/second"));
    // One of ours ended, and somebody else has its number now.
    assert!(state.find(20, &one(7), |_| Some("/ours".into())).is_empty());
    assert!(state
        .find(NOBODY, &one(7), |_| Some("/ours".into()))
        .is_empty());
    assert_eq!(
        state
            .find(NOBODY, &one(8), |_| Some("/theirs".into()))
            .len(),
        1
    );
}

/// Windows lets nobody remove the folder a process works in.
#[cfg(unix)]
#[test]
fn an_agent_whose_folder_disappears_has_no_place() {
    let scratch = Scratch::new();
    let (gone, kept) = (scratch.folder("gone"), scratch.folder("kept"));
    scratch.start(&gone, &["codex"]);
    scratch.start(&kept, &["claude"]);
    assert_eq!(scratch.list(NOBODY).len(), 2);
    fs::remove_dir(&gone).unwrap();
    let left = [(Agent::ClaudeCode, kept)];
    assert_eq!(scratch.list(NOBODY), left);
    // Another folder at the same path is not where the agent works.
    fs::create_dir(&gone).unwrap();
    assert_eq!(scratch.list(NOBODY), left);
}

#[test]
fn a_background_server_without_a_folder_of_its_own_is_left_out() {
    let one = |pid, parent, terminal| Process {
        key: Key { pid, start: 1 },
        parent,
        terminal,
        started: pid as u64,
        agent: Some(Agent::Codex),
    };
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = PathBuf::from(std::env::var_os(home).unwrap()).join(".codex");
    let listed = State::default().find(
        NOBODY,
        &[one(1, 0, 0), one(2, 1, 0), one(3, 0, 5), one(4, 0, 0)],
        |process| {
            Some(match process.key.pid {
                2 => "/work".into(),
                4 => home.clone(),
                _ => "/".into(),
            })
        },
    );
    let ids: Vec<_> = listed.iter().map(|one| &*one.id).collect();
    assert_eq!(ids, ["2-1", "3-1"], "its agent and one in a terminal count");
}

#[test]
fn programs_are_known_by_name_version_and_platform() {
    let at = |name, program| agent(name, Some(Path::new(program)));
    assert_eq!(at("codex", "/bin/codex"), Some(Agent::Codex));
    assert_eq!(
        at("codex-aarch64-a", "/x/codex-aarch64-apple-darwin"),
        Some(Agent::Codex)
    );
    assert_eq!(
        at("2.1.3", "/h/.local/share/claude/versions/2.1.3"),
        Some(Agent::ClaudeCode)
    );
    assert_eq!(agent("claude", None), Some(Agent::ClaudeCode));
    for (name, program) in [
        ("Codex", "/Applications/Codex.app/Contents/MacOS/Codex"),
        ("Claude", "/Applications/Claude.app/Contents/MacOS/Claude"),
        ("codex-code-mode", "/x/codex-code-mode-host"),
        ("node", "/bin/node"),
        ("2.1.3", "/x/other/versions/2.1.3"),
    ] {
        assert_eq!(at(name, program), None);
    }
}

#[cfg(unix)]
#[test]
fn linux_process_files_are_read() {
    let dir = tempfile::tempdir().unwrap();
    let proc = dir.path();
    let folder = proc.join("work");
    fs::create_dir(&folder).unwrap();
    fs::write(proc.join("stat"), "cpu  1 2\nbtime 1000\nprocesses 3\n").unwrap();
    let add = |pid: i32, stat: &str, program: &str| {
        let own = proc.join(pid.to_string());
        fs::create_dir(&own).unwrap();
        fs::write(own.join("stat"), stat).unwrap();
        std::os::unix::fs::symlink(program, own.join("exe")).unwrap();
        std::os::unix::fs::symlink(&folder, own.join("cwd")).unwrap();
    };
    let rest = "0 0 0 0 0 0 0 0 0 20 0 1 0 500 99 1";
    add(
        7,
        &format!("7 (claude) S 3 7 7 34816 7 {}", rest),
        "/n/node",
    );
    add(
        8,
        &format!("8 (a) b (c)) R 7 7 7 0 -1 {}", rest),
        "/x/codex",
    );
    add(9, &format!("9 (codex) Z 7 7 7 0 -1 {}", rest), "/x/codex");
    let mut found = linux::processes_in(proc).unwrap();
    found.sort_by_key(|one| one.key.pid);
    let ticks = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as u64;
    let facts: Vec<_> = found
        .iter()
        .map(|one| (one.key.pid, one.parent, one.terminal, one.agent))
        .collect();
    assert_eq!(
        facts,
        [
            (7, 3, 34816, Some(Agent::ClaudeCode)),
            (8, 7, 0, Some(Agent::Codex))
        ]
    );
    assert_eq!(found[0].key.start, 500);
    assert_eq!(found[0].started, 1_000_000 + 500_000 / ticks);
    assert_eq!(linux::start_in(proc, 7), Some(500));
    let (path, inode) = linux::folder_in(proc, 7).unwrap();
    assert!(path == folder && still_there(&path, inode));
}

#[cfg(unix)]
#[test]
fn linux_processor_times_are_read() {
    let dir = tempfile::tempdir().unwrap();
    let proc = dir.path();
    fs::create_dir(proc.join("7")).unwrap();
    // utime 100, stime 20, cutime 3000, cstime 400, then the start.
    let stat = "7 (a) b) S 3 7 7 0 -1 0 0 0 0 0 100 20 3000 400 20 0 1 0 500 99 1";
    fs::write(proc.join("7/stat"), stat).unwrap();
    let members = linux::family_in(proc).unwrap();
    assert_eq!(members.len(), 1);
    assert_eq!(
        (members[0].key, members[0].parent),
        (Key { pid: 7, start: 500 }, 3)
    );
    let ticks = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as u64;
    assert_eq!(
        linux::used_in(proc, members[0].key),
        Some(3520 * 1_000_000_000 / ticks)
    );
    let reused = Key { pid: 7, start: 501 };
    assert_eq!(linux::used_in(proc, reused), None);
}

/// Prints how long one refresh takes with at least 1,000 processes of this user:
/// cargo test --release outside::tests::a_thousand -- --ignored --nocapture
#[cfg(unix)]
#[test]
#[ignore = "starts hundreds of processes"]
fn a_thousand_processes_are_listed_in_time() {
    let scratch = Scratch::new();
    for index in 0..10 {
        scratch.start(&scratch.folder(&format!("project {index}")), &["codex"]);
    }
    let missing = 1000usize.saturating_sub(system::processes().unwrap().len());
    let mut idle: Vec<_> = (0..missing)
        .map(|_| Command::new("/bin/sleep").arg("120").spawn().unwrap())
        .collect();
    let count = system::processes().unwrap().len();
    let mut state = State::default();
    let mut times: Vec<_> = (0..20)
        .map(|_| {
            let began = Instant::now();
            // The stand-ins count as outside here, so their folders are read as well.
            let listed = state.find(NOBODY, &system::processes().unwrap(), folder);
            assert!(listed.len() >= 10);
            began.elapsed()
        })
        .collect();
    for child in &mut idle {
        child.kill().unwrap();
        child.wait().unwrap();
    }
    times.sort();
    println!(
        "{count} processes: median {:?}, slowest {:?}",
        times[10], times[19]
    );
    assert!(count >= 1000);
    assert!(times[19] < Duration::from_millis(50));
}

#[cfg(windows)]
#[test]
fn desktop_apps_and_what_they_carry_are_not_sessions() {
    let scratch = Scratch::new();
    let folder = scratch.folder("project");
    let app = |name: &str| {
        fs::create_dir_all(scratch.folder(&format!("bin/{name}/resources"))).unwrap();
        fs::write(
            scratch
                .root()
                .join(format!("bin/{name}/resources/app.asar")),
            "",
        )
        .unwrap();
    };
    app("desk");
    app("codex-app");
    scratch.start(&folder, &["desk/claude"]);
    scratch.start(&folder, &["desk/resources/codex"]);
    scratch.start(&folder, &["WindowsApps/Claude_1/claude"]);
    // The copy of its server that the Codex app keeps outside its own folder.
    scratch.start(&folder, &["codex-app/Codex", "copied/codex"]);
    assert_eq!(scratch.list(NOBODY), []);
    // The same names elsewhere, and a session a desktop app started, are sessions.
    scratch.start(&folder, &["desk/claude", "claude-code/2.1.0/claude"]);
    assert_eq!(scratch.list(NOBODY), [(Agent::ClaudeCode, folder)]);
}

/// A drive, the files of the system and the tool's own folder are where helpers run, not sessions.
#[cfg(windows)]
#[test]
fn windows_helper_folders_are_background() {
    let system = std::env::var("SystemRoot").unwrap();
    let home = std::env::var("USERPROFILE").unwrap();
    for folder in [
        r"C:\".to_owned(),
        format!("{}\\System32", system.to_uppercase()),
        format!("{}\\.claude", home.to_lowercase()),
    ] {
        assert!(
            is_background(Agent::ClaudeCode, Path::new(&folder)),
            "{folder}"
        );
    }
    assert!(!is_background(Agent::Codex, Path::new(&home)));
}

/// One refresh with the processes the computer has anyway, for the record.
#[cfg(windows)]
#[test]
fn one_scan_is_timed() {
    let mut state = State::default();
    let count = system::snapshot().unwrap().len();
    let mut times: Vec<_> = (0..10)
        .map(|_| {
            let began = Instant::now();
            state.find(NOBODY, &system::processes().unwrap(), folder);
            began.elapsed()
        })
        .collect();
    times.sort();
    // Past the capture of the test harness, so that the log of a passing run keeps it.
    writeln!(
        io::stdout(),
        "SCAN {count} processes: median {:?}, slowest {:?}",
        times[5],
        times[9]
    )
    .unwrap();
    assert!(times[5] < Duration::from_secs(2));
}
