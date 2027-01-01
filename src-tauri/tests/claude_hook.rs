//! Exercise the shipped helper with the same pipe and datagram boundaries used by Claude Code.
#![cfg(unix)]

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    os::unix::{fs::PermissionsExt, net::UnixDatagram},
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};
use wait_timeout::ChildExt;

fn private_folder() -> tempfile::TempDir {
    tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

fn hook(path: &Path, input: &[u8]) {
    run_hook(path, input, &[]);
}

fn run_hook(path: &Path, input: &[u8], args: &[&str]) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_agent-office"))
        .arg("--mossband-claude-hook")
        .arg(path)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    if child
        .wait_timeout(Duration::from_secs(1))
        .unwrap()
        .is_none()
    {
        child.kill().unwrap();
        child.wait().unwrap();
        panic!("observation hook blocked");
    }
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success() && result.stdout.is_empty() && result.stderr.is_empty());
}

#[test]
fn a_dropped_first_submit_does_not_confirm_a_second_identical_prompt() {
    let folder = private_folder();
    let path = folder.path().join("s");
    let task = "private first task text";
    let expected: String = Sha256::digest(task.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let input = json!({
        "hook_event_name":"UserPromptSubmit",
        "session_id":"test-session",
        "prompt_id":"12341234-1234-4234-8234-123412341234",
        "prompt":task,
    })
    .to_string();
    // First invocation has no listening socket.
    run_hook(&path, input.as_bytes(), &[&expected, "submit"]);
    let socket = UnixDatagram::bind(&path).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    run_hook(&path, input.as_bytes(), &[&expected, "submit"]);
    let mut buffer = [0; 1024];
    let size = socket.recv(&mut buffer).unwrap();
    let wire = std::str::from_utf8(&buffer[..size]).unwrap();
    let value: Value = serde_json::from_str(wire).unwrap();
    assert!(!wire.contains(task) && !wire.contains(&expected));
    assert_eq!(value["signal"]["assignment_matches"], false);
}

#[test]
fn the_helper_sends_only_filtered_metadata_and_never_blocks_on_a_socket() {
    let folder = private_folder();
    let path = folder.path().join("s");
    let socket = UnixDatagram::bind(&path).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    let event = json!({
        "hook_event_name":"PreToolUse", "session_id":"test-session", "tool_use_id":"test-tool",
        "tool_name":"AskUserQuestion", "tool_input":{"command":"secret-command"},
        "prompt":"secret-prompt", "response":"secret-response", "cwd":"secret-path",
        "transcript_path":"secret-transcript"
    });
    let input = event.to_string();
    hook(&path, input.as_bytes());
    let mut buffer = [0; 1024];
    let size = socket.recv(&mut buffer).unwrap();
    let wire = std::str::from_utf8(&buffer[..size]).unwrap();
    let value: Value = serde_json::from_str(wire).unwrap();
    assert!(!wire.contains("secret") && !wire.contains("AskUserQuestion"));
    assert_eq!(value["signal"]["question"], true);
    assert_eq!(value["signal"]["session"], "test-session");

    let sender = UnixDatagram::unbound().unwrap();
    sender.set_nonblocking(true).unwrap();
    assert!((0..10_000).any(|_| sender.send_to(&buffer, &path).is_err()));
    hook(&path, input.as_bytes());
    drop(socket);
    std::fs::remove_file(&path).unwrap();
    hook(&path, input.as_bytes());
}
