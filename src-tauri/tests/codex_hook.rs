//! Runs the real executable the way Codex runs a hook, and reads every byte it sends.

use serde_json::{json, Value};
use std::{
    io::Write,
    os::unix::net::UnixDatagram,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

const SECRET: &str = "hunter2-correct-horse";

fn hook(socket: Option<&Path>, input: &[u8]) {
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
    // Any output would be read by Codex as an instruction or an approval.
    assert!(output.status.success() && output.stdout.is_empty() && output.stderr.is_empty());
}

#[test]
fn only_fixed_names_and_numbers_leave_the_hook() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("s");
    let socket = UnixDatagram::bind(&path).unwrap();
    let mut buffer = [0; 4096];
    let mut sent = |name: &str, tool: &str, input: Value| {
        let event = json!({
            "hook_event_name": name, "session_id": SECRET, "turn_id": SECRET, "tool_use_id": SECRET,
            "cwd": SECRET, "transcript_path": SECRET, "model": SECRET, "permission_mode": SECRET,
            "prompt": SECRET, "last_assistant_message": SECRET, "tool_response": SECRET,
            "tool_name": tool, "tool_input": input,
        });
        hook(Some(&path), event.to_string().as_bytes());
        socket
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        let length = socket.recv(&mut buffer).unwrap();
        let mut signal: Value = serde_json::from_slice(&buffer[..length]).unwrap();
        for id in ["turn", "id"] {
            if let Some(value) = signal.as_object_mut().unwrap().remove(id) {
                assert!(value.is_u64());
            }
        }
        signal
    };
    let shell = |command: String| json!({ "command": command });
    assert_eq!(
        sent("UserPromptSubmit", "", json!(null)),
        json!({ "event": "prompt" })
    );
    for (tool, input, step) in [
        (
            "Bash",
            shell(format!("API_TOKEN={SECRET} npm test -- {SECRET}")),
            "test",
        ),
        (
            "Bash",
            shell(format!("curl -u admin:{SECRET} https://a.example/{SECRET}")),
            "command",
        ),
        ("Bash", shell(SECRET.into()), "command"),
        (
            "apply_patch",
            shell(format!("*** Add File: {SECRET}")),
            "edit",
        ),
        (
            "mcp__hunter2__correct",
            json!({ "query": SECRET }),
            "external",
        ),
        (SECRET, json!([SECRET]), "tool"),
    ] {
        assert_eq!(
            sent("PreToolUse", tool, input),
            json!({ "event": "tool", "step": step })
        );
    }
    assert_eq!(
        sent("PostToolUse", "Bash", shell(SECRET.into())),
        json!({ "event": "tooldone" })
    );
    assert_eq!(sent("Stop", "", json!(null)), json!({ "event": "stop" }));
    assert_eq!(
        sent("Interrupt", "", json!(null)),
        json!({ "event": "interrupt" })
    );

    let event = json!({ "hook_event_name": "Stop", "turn_id": "t" }).to_string();
    hook(Some(&path), SECRET.as_bytes());
    hook(Some(&path), &vec![b'x'; 5 * 1024 * 1024]);
    hook(Some(&folder.path().join("missing")), event.as_bytes());
    hook(None, event.as_bytes());
    socket.set_nonblocking(true).unwrap();
    assert!(socket.recv(&mut buffer).is_err());
}
