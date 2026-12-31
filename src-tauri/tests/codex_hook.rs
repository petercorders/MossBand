//! Runs the real executable the way Codex runs a hook, and reads every byte it sends.
#![cfg(unix)]

use serde_json::{json, Value};
use std::{
    io::Write,
    os::unix::{fs::PermissionsExt, net::UnixDatagram},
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
    let folder = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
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
        let mut message: Value = serde_json::from_slice(&buffer[..length]).unwrap();
        // The secret is no id of a conversation, so nothing is said about one.
        assert!(message["talk"].is_null() && message["start_ms"].is_null());
        assert_eq!(message.as_object().unwrap().len(), 3);
        let mut signal = message["signal"].take();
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

    // The conversation is a number, and so are the folders it is in and began in.
    let record = folder.path().join("record.jsonl");
    let mut talk = |id: &str, cwd: &str, lines: &str| {
        std::fs::write(&record, lines).unwrap();
        let event = json!({
            "hook_event_name": "UserPromptSubmit", "session_id": id, "turn_id": SECRET, "prompt": SECRET,
            "cwd": cwd, "transcript_path": record,
        });
        hook(Some(&path), event.to_string().as_bytes());
        let length = socket.recv(&mut buffer).unwrap();
        assert!(!String::from_utf8_lossy(&buffer[..length]).contains(SECRET));
        serde_json::from_slice::<Value>(&buffer[..length]).unwrap()["talk"].take()
    };
    let id = "01a2af88-0bf3-7a92-a615-7a479eff6fb1";
    let first = |kind: &str, cwd: &str| {
        let line = json!({ "type": kind, "payload": { "id": id, "cwd": cwd, "base_instructions": SECRET } });
        format!(
            "{line}\n{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"/later\"}}}}\n{SECRET}\n"
        )
    };
    let here = talk(id, SECRET, &first("session_meta", SECRET));
    assert_eq!(
        here["thread"],
        json!([0x01a2af880bf37a92_u64, 0xa6157a479eff6fb1_u64])
    );
    assert!(here["folder"].is_u64() && here["folder"] == here["born"]);
    assert_eq!(here["side"], false);
    let moved = talk(id, "/new", &first("session_meta", SECRET));
    assert!(moved["born"] == here["born"] && moved["folder"] != here["folder"]);
    assert!(moved["parent"].is_null());
    // One that was split off from another names it, or at least says so.
    let forked = |from: &str| {
        let payload = json!({ "id": id, "cwd": SECRET, "forked_from_id": from });
        json!({ "type": "session_meta", "payload": payload }).to_string() + "\n"
    };
    let other = "01a2af88-0bf3-7a92-a615-7a479eff6fb2";
    assert_eq!(
        talk(id, SECRET, &forked(other))["parent"][1],
        json!(0xa6157a479eff6fb2_u64)
    );
    assert_eq!(talk(id, SECRET, &forked(SECRET))["parent"], here["thread"]);
    let side = json!({ "type": "session_meta", "payload": {
        "id": id, "cwd": SECRET, "forked_from_id": other, "thread_source": "tui_side_chat",
    }})
    .to_string()
        + "\n";
    let side = talk(id, SECRET, &side);
    assert_eq!(side["side"], true);
    assert_eq!(side["parent"], talk(id, SECRET, &forked(other))["parent"]);
    assert!(talk(other, SECRET, &first("session_meta", SECRET))["born"].is_null());
    for unreadable in ["", SECRET, &first("response_item", SECRET)] {
        assert!(talk(id, SECRET, unreadable)["born"].is_null());
    }
    assert!(talk("--last", SECRET, &first("session_meta", SECRET)).is_null());

    let event = json!({ "hook_event_name": "Stop", "turn_id": "t" }).to_string();
    hook(Some(&path), SECRET.as_bytes());
    hook(Some(&path), &vec![b'x'; 5 * 1024 * 1024]);
    hook(Some(&folder.path().join("missing")), event.as_bytes());
    hook(None, event.as_bytes());
    socket.set_nonblocking(true).unwrap();
    assert!(socket.recv(&mut buffer).is_err());
}
