//! Runs the real executable the way Codex runs a hook.

use std::{
    io::Write,
    os::unix::net::UnixDatagram,
    process::{Command, Stdio},
    time::Duration,
};

fn hook(socket: Option<&std::path::Path>, input: &[u8]) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_agent-office"));
    command
        .arg("--codex-hook")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_remove("MOSSBAND_ACTIVITY");
    if let Some(socket) = socket {
        command.env("MOSSBAND_ACTIVITY", socket);
    }
    let mut child = command.spawn().unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    // Any output would be read by Codex as an instruction.
    assert!(output.status.success() && output.stdout.is_empty() && output.stderr.is_empty());
}

#[test]
fn the_hook_sends_a_reduced_signal_and_stays_silent() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("s");
    let socket = UnixDatagram::bind(&path).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(4)))
        .unwrap();
    let mut buffer = [0; 4096];

    let secret = "OPENING-LINE-ONLY";
    let prompt = format!("로그인 화면 수정해줘\n\n{}", secret.repeat(20_000));
    let event = serde_json::json!({
        "hook_event_name": "UserPromptSubmit", "session_id": "s", "turn_id": "t",
        "cwd": "/private/tmp", "transcript_path": "/private/tmp/x", "prompt": prompt,
    });
    hook(Some(&path), event.to_string().as_bytes());
    let length = socket.recv(&mut buffer).unwrap();
    let sent = std::str::from_utf8(&buffer[..length]).unwrap();
    assert!(sent.contains("로그인 화면 수정") && length < 300, "{sent}");
    assert!(!sent.contains(secret) && !sent.contains("/private/tmp"));

    socket
        .set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    hook(Some(&path), b"not json");
    hook(Some(&path), &vec![b'x'; 5 * 1024 * 1024]);
    hook(
        Some(&folder.path().join("missing")),
        event.to_string().as_bytes(),
    );
    hook(None, event.to_string().as_bytes());
    assert!(socket.recv(&mut buffer).is_err());
}
