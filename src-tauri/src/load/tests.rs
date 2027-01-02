use super::*;
use crate::pty::{OutputReceiver, Pty};
use portable_pty::{CommandBuilder, PtySize};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
    thread::sleep,
    time::Duration,
};

const FOLDER: &str = "MOSSBAND_LOAD_FOLDER";
const BURN: &str = "MOSSBAND_LOAD_BURN";
/// Milliseconds of processor time the busy child uses.
const BURNED: u64 = 600;

/// Processor time of this process in milliseconds, asked another way than the code under test does.
fn own_time() -> u64 {
    #[cfg(unix)]
    {
        // SAFETY: the structure is what the call fills.
        let usage = unsafe {
            let mut usage = std::mem::zeroed::<libc::rusage>();
            assert_eq!(libc::getrusage(libc::RUSAGE_SELF, &mut usage), 0);
            usage
        };
        [usage.ru_utime, usage.ru_stime]
            .iter()
            .map(|time| time.tv_sec as u64 * 1000 + time.tv_usec as u64 / 1000)
            .sum()
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::FILETIME,
            System::Threading::{GetCurrentProcess, GetProcessTimes},
        };
        let [mut created, mut ended, mut kernel, mut user] = [FILETIME::default(); 4];
        // SAFETY: the four times are what the call fills.
        let read = unsafe {
            GetProcessTimes(
                GetCurrentProcess(),
                &mut created,
                &mut ended,
                &mut kernel,
                &mut user,
            )
        };
        assert_ne!(read, 0);
        [kernel, user]
            .iter()
            .map(|time| u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime))
            .sum::<u64>()
            / 10_000
    }
}

fn burn() {
    let mut number = 0u64;
    while own_time() < BURNED {
        for step in 0..100_000 {
            number = std::hint::black_box(number.wrapping_add(step));
        }
    }
}

#[test]
#[ignore = "a process the other tests start"]
fn burner() {
    burn();
}

/// Stands for the program of a session: runs a busy child to its end if asked, then only waits.
#[test]
#[ignore = "a process the other tests start"]
fn shell() {
    let folder = std::env::var_os(FOLDER).unwrap();
    if std::env::var_os(BURN).is_some() {
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "load::tests::burner", "--ignored"])
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    }
    fs::write(Path::new(&folder).join("ready"), "").unwrap();
    sleep(Duration::from_secs(60));
}

fn wait_for(file: &Path) {
    let began = Instant::now();
    while !file.exists() {
        assert!(began.elapsed() < Duration::from_secs(60), "nothing came");
        sleep(Duration::from_millis(10));
    }
}

/// A terminal whose program is `shell`, once that has done its work. Dropping it ends it.
fn session(busy: bool) -> (tempfile::TempDir, Pty, OutputReceiver) {
    let folder = tempfile::tempdir().unwrap();
    let mut command = CommandBuilder::new(std::env::current_exe().unwrap());
    command.args(["--exact", "load::tests::shell", "--ignored"]);
    command.cwd(folder.path());
    command.env(FOLDER, folder.path());
    if busy {
        command.env(BURN, "1");
    }
    let size = PtySize {
        cols: 80,
        rows: 24,
        pixel_width: 0,
        pixel_height: 0,
    };
    let (pty, output) = Pty::spawn(command, size).unwrap();
    wait_for(&folder.path().join("ready"));
    (folder, pty, output)
}

fn session_time(pty: &Pty) -> u64 {
    let one = Session {
        key: "session".into(),
        pid: pty.id().unwrap(),
        used: pty.processor_time(),
    };
    let load = read::<io::Error>(|| Ok(vec![one]), Vec::new()).unwrap();
    load.sessions["session"]
}

#[test]
fn the_time_of_a_child_that_has_ended_still_counts() {
    let (_folder, pty, _output) = session(true);
    let time = session_time(&pty);
    // The upper bound catches a wrong unit.
    assert!((BURNED..BURNED + 5_000).contains(&time), "{time} ms");
}

#[test]
fn an_idle_session_stays_near_zero() {
    let (_folder, pty, _output) = session(false);
    let before = session_time(&pty);
    sleep(Duration::from_secs(1));
    let after = session_time(&pty);
    assert!(after.saturating_sub(before) < 100, "{before} then {after}");
}

#[test]
fn an_agent_outside_is_read_by_its_number_and_start() {
    let folder = tempfile::tempdir().unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "load::tests::busy_then_waiting", "--ignored"])
        .env(FOLDER, folder.path())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    wait_for(&folder.path().join("ready"));
    let key = family()
        .unwrap()
        .into_iter()
        .find(|one| one.key.pid == child.id() as Pid)
        .unwrap()
        .key;
    let reused = Key {
        start: key.start + 1,
        ..key
    };
    let listed = vec![("agent".into(), key), ("another".into(), reused)];
    let load = read::<io::Error>(|| Ok(Vec::new()), listed);
    child.kill().unwrap();
    child.wait().unwrap();
    let outside = load.unwrap().outside;
    assert!((BURNED..BURNED + 5_000).contains(&outside["agent"]));
    assert!(!outside.contains_key("another"));
}

#[test]
#[ignore = "a process the other tests start"]
fn busy_then_waiting() {
    burn();
    fs::write(
        Path::new(&std::env::var_os(FOLDER).unwrap()).join("ready"),
        "",
    )
    .unwrap();
    sleep(Duration::from_secs(60));
}

#[test]
fn each_process_counts_once_under_its_nearest_root() {
    let key = |pid| Key { pid, start: 1 };
    // 10 is Mossband, 2 an agent that started it, 11 a session, 13 an agent inside that session,
    // 30 one that cannot be read, 40 an agent that another agent started.
    let members: Vec<_> = [
        (2, 0),
        (10, 2),
        (11, 10),
        (12, 11),
        (13, 12),
        (14, 13),
        (20, 2),
        (30, 2),
        (31, 30),
        (40, 20),
        (41, 40),
    ]
    .into_iter()
    .map(|(pid, parent)| Member {
        key: key(pid),
        parent,
    })
    .collect();
    let roots = [2, 11, 13, 30, 40].map(key).into_iter().collect();
    let found = totals(&members, &roots, 10, |one| {
        (one.pid != 30).then_some(1 << one.pid.min(60))
    });
    let sum = |pids: &[u32]| pids.iter().map(|pid| 1u64 << pid).sum::<u64>();
    assert_eq!(
        found,
        HashMap::from([
            (key(2), sum(&[2, 20])),
            (key(11), sum(&[11, 12])),
            (key(13), sum(&[13, 14])),
            (key(40), sum(&[40, 41])),
        ])
    );
}
