//! Encodes hook options and reduces Codex hook input to local activity messages.

use crate::{
    activity::{Message, Signal, Step, MAX_SIGNAL},
    conversation::{beginning, number, Talk, Thread},
    signal_pipe,
};
use portable_pty::CommandBuilder;
use serde::Deserialize;
use std::{
    io::{self, Read},
    path::{Path, PathBuf},
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn windows_hook_passes_the_executable_path_without_shell_interpolation() {
        let mut command = CommandBuilder::new("codex");
        let program = Path::new(r"C:\Tools\O'Brien & Team\100% $ Mossband.exe");
        let address = Path::new(r"\\.\pipe\mossband-signal-123");
        let shell = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
        attach_windows(&mut command, program, address, shell);
        assert_eq!(command.get_env(WINDOWS_HELPER), Some(program.as_os_str()));
        assert_eq!(command.get_env(SOCKET), Some(address.as_os_str()));
        let line = format!(
            "{shell} -NoProfile -NonInteractive -Command \"& ([Environment]::GetEnvironmentVariable('MOSSBAND_CODEX_HELPER')) --codex-hook\""
        );
        let encoded = serde_json::to_string(&line).unwrap();
        let (configs, extra) = command.get_argv()[1..].as_chunks::<2>();
        assert!(extra.is_empty());
        assert_eq!(configs.len(), EVENTS.len());
        for (event, [flag, config]) in EVENTS.iter().zip(configs) {
            assert_eq!(flag, "-c");
            assert_eq!(
                config,
                format!(
                    "hooks.{event}=[{{hooks=[{{type=\"command\",command={encoded},timeout=2}}]}}]"
                )
                .as_str()
            );
        }
    }

    #[test]
    fn windows_hook_does_not_use_an_ambiguous_shell_path() {
        let mut command = CommandBuilder::new("codex");
        attach_windows(
            &mut command,
            Path::new(r"C:\Mossband.exe"),
            Path::new(r"\\.\pipe\mossband-signal-123"),
            r"C:\With Space\powershell.exe",
        );
        assert_eq!(command.get_argv().len(), 1);
        assert_eq!(command.get_env(SOCKET), None);
    }

    #[test]
    fn the_session_learns_the_record_of_its_main_conversation() {
        let folder = tempfile::tempdir().unwrap();
        let (send, heard) = std::sync::mpsc::channel();
        let activity =
            crate::activity::Activity::listen(move |_, _| send.send(()).unwrap(), || {}).unwrap();
        let id = "01980f8f-9670-7baf-833a-e0f4ee9a79ef";
        let other = "01980f8f-9670-7baf-833a-e0f4ee9a79ee";
        // Returns once the app has dealt with the hook.
        let hook = |turn: u8, id: &str, file: &str, place: serde_json::Value| {
            let path = folder.path().join(file);
            let line = json!({"type":"session_meta","payload":place});
            fs::write(&path, line.to_string()).unwrap();
            let turn = format!("01980f8f-967{turn}-7000-8000-000000000000");
            let event = json!({"hook_event_name":"UserPromptSubmit", "session_id":id,
                "cwd":"/fixture", "turn_id":turn, "transcript_path":path});
            forward(&mut event.to_string().as_bytes(), &activity.socket_path());
            heard
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            activity.meter.record()
        };
        let main = folder.path().join("main");
        let place = json!({"id":id,"cwd":"/fixture"});
        assert_eq!(hook(1, id, "main", place.clone()).as_ref(), Some(&main));
        // Neither a side chat nor a file of another conversation takes its place.
        let side = json!({"id":other,"cwd":"/fixture","thread_source":"tui_side_chat"});
        assert_eq!(hook(2, other, "side", side).as_ref(), Some(&main));
        assert_eq!(hook(3, other, "wrong", place).as_ref(), Some(&main));
        let next = json!({"id":other,"cwd":"/fixture"});
        assert_eq!(
            hook(4, other, "next", next),
            Some(folder.path().join("next"))
        );
    }

    #[test]
    fn transcript_metadata_must_belong_to_the_hook_session() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("rollout.jsonl");
        let id = "01980f8f-9670-7baf-833a-e0f4ee9a79ef";
        let other = "01980f8f-9670-7baf-833a-e0f4ee9a79ee";
        let event: Event = serde_json::from_value(json!({
            "hook_event_name": "UserPromptSubmit",
            "session_id": id,
            "cwd": "/fixture/current",
            "transcript_path": path,
        }))
        .unwrap();
        for (recorded, matches) in [(id, true), (other, false)] {
            let metadata = json!({
                "type": "session_meta",
                "payload": {
                    "id": recorded,
                    "cwd": "/fixture/origin",
                    "thread_source": "tui_side_chat",
                    "forked_from_id": other,
                }
            });
            fs::write(&path, metadata.to_string()).unwrap();
            let talk = event.talk().unwrap();
            assert_eq!(talk.side, matches);
            assert_eq!(talk.born, matches.then(|| number("/fixture/origin")));
            assert_eq!(talk.parent, matches.then(|| Thread::parse(other).unwrap()));
        }
    }
}

pub const HOOK_FLAG: &str = "--codex-hook";
const SOCKET: &str = "MOSSBAND_ACTIVITY";
#[cfg(any(windows, test))]
const WINDOWS_HELPER: &str = "MOSSBAND_CODEX_HELPER";
const EVENTS: [&str; 5] = [
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "Interrupt",
];
const MAX_EVENT: u64 = 4 * 1024 * 1024;

/// Adds the hooks to this one session. Codex asks the user to trust them before running any,
/// and keeps running the hooks from the user's own configuration beside them.
pub fn attach(command: &mut CommandBuilder, program: &Path, socket: &Path) {
    #[cfg(unix)]
    {
        let Some(program) = program.to_str() else {
            return;
        };
        let line = format!("'{}' {HOOK_FLAG}", program.replace('\'', r"'\''"));
        attach_command(command, socket, &line);
    }
    #[cfg(windows)]
    if let Some(powershell) = system_powershell() {
        attach_windows(command, program, socket, &powershell);
    }
}

#[cfg(windows)]
fn system_powershell() -> Option<String> {
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut directory = [0; 260];
    // SAFETY: the buffer has room for the specified number of UTF-16 units.
    let len = unsafe { GetSystemDirectoryW(directory.as_mut_ptr(), directory.len() as u32) };
    if len == 0 || len as usize >= directory.len() {
        return None;
    }
    let root = String::from_utf16(&directory[..len as usize]).ok()?;
    Some(format!(r"{root}\WindowsPowerShell\v1.0\powershell.exe"))
}

#[cfg(any(windows, test))]
fn attach_windows(command: &mut CommandBuilder, program: &Path, socket: &Path, powershell: &str) {
    // Codex normally runs hooks in PowerShell on Windows, with cmd.exe as a fallback.
    // This fixed invocation works in either shell. Neither shell re-parses the helper path.
    let absolute = powershell.as_bytes().get(1..3) == Some(b":\\");
    if !absolute
        || !powershell
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b":\\-._".contains(&byte))
    {
        return;
    }
    let line = format!(
        "{powershell} -NoProfile -NonInteractive -Command \"& ([Environment]::GetEnvironmentVariable('{WINDOWS_HELPER}')) {HOOK_FLAG}\""
    );
    attach_command(command, socket, &line);
    command.env(WINDOWS_HELPER, program);
}

fn attach_command(command: &mut CommandBuilder, socket: &Path, line: &str) {
    // A JSON string is also a TOML basic string.
    let Ok(line) = serde_json::to_string(line) else {
        return;
    };
    for event in EVENTS {
        command.arg("-c");
        command.arg(format!(
            "hooks.{event}=[{{hooks=[{{type=\"command\",command={line},timeout=2}}]}}]"
        ));
    }
    command.env(SOCKET, socket);
}

/// The request itself is not among the fields, so it is skipped while reading.
#[derive(Deserialize)]
pub(crate) struct Event {
    hook_event_name: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    cwd: String,
    transcript_path: Option<PathBuf>,
    #[serde(default)]
    turn_id: String,
    agent_id: Option<String>,
    #[serde(default)]
    tool_name: String,
    #[serde(default)]
    tool_use_id: String,
    #[serde(default)]
    tool_input: serde_json::Value,
}

impl Event {
    pub(crate) fn signal(&self) -> Option<Signal> {
        // Helpers work inside the resident's turn and must not replace what it is doing.
        if self.agent_id.is_some() {
            return None;
        }
        if self.turn_id.is_empty() {
            return (self.hook_event_name == "UserPromptSubmit"
                && Thread::parse(&self.session_id).is_some())
            .then(|| Signal::Prompt {
                turn: number(&format!("session:{}", self.session_id)),
            });
        }
        let turn = number(&self.turn_id);
        let id = number(&self.tool_use_id);
        Some(match self.hook_event_name.as_str() {
            "UserPromptSubmit" => Signal::Prompt { turn },
            "PreToolUse" => Signal::Tool {
                turn,
                id,
                step: step(&self.tool_name, &self.tool_input),
            },
            "PostToolUse" => Signal::ToolDone { turn, id },
            "Stop" => Signal::Stop { turn },
            "Interrupt" => Signal::Interrupt { turn },
            _ => return None,
        })
    }

    #[cfg(test)]
    fn talk(&self) -> Option<Talk> {
        self.heard().map(|(talk, _)| talk)
    }

    /// The talk, and the record file if it is that of this main conversation.
    fn heard(&self) -> Option<(Talk, Option<&str>)> {
        let thread = Thread::parse(&self.session_id)?;
        let beginning = self
            .transcript_path
            .as_deref()
            .and_then(beginning)
            .filter(|one| Thread::parse(&one.id) == Some(thread));
        let parent = beginning
            .as_ref()
            .and_then(|one| one.forked_from_id.as_deref());
        let talk = Talk {
            thread,
            folder: number(&self.cwd),
            born: beginning.as_ref().map(|one| number(&one.cwd)),
            // One that cannot be named still counts: nothing is split off from itself.
            parent: parent.map(|id| Thread::parse(id).unwrap_or(thread)),
            side: beginning
                .as_ref()
                .and_then(|one| one.thread_source.as_deref())
                == Some("tui_side_chat"),
        };
        let record = beginning
            .filter(|one| !talk.side && !one.from_subagent())
            .and(self.transcript_path.as_deref())
            .and_then(Path::to_str);
        Some((talk, record))
    }
}

/// The hook process. It prints nothing and always succeeds, so it cannot steer the session or
/// answer an approval.
pub fn run_hook() {
    let mut input = io::stdin().lock();
    if let Some(socket) = std::env::var_os(SOCKET) {
        forward(&mut input, Path::new(&socket));
    }
    // Codex may still be writing an event that was too large or not wanted.
    let _ = io::copy(&mut input, &mut io::sink());
}

pub(crate) fn forward(input: &mut impl Read, socket: &Path) {
    let mut bytes = Vec::new();
    if input.take(MAX_EVENT).read_to_end(&mut bytes).is_err() {
        return;
    }
    let message = serde_json::from_slice::<Event>(&bytes)
        .ok()
        .and_then(|event| {
            let signal = event.signal()?;
            let (talk, record) = event.heard().unzip();
            let mut message = Message {
                signal,
                // Codex uses the turn's submission UUIDv7, even when an old conversation resumes.
                start_ms: Thread::parse(&event.turn_id).and_then(Thread::began),
                talk,
                record: record.flatten().map(str::to_owned),
            };
            let bytes = serde_json::to_vec(&message).ok()?;
            if bytes.len() <= MAX_SIGNAL {
                return Some(bytes);
            }
            // A path too long for one message must not cost the signal.
            message.record = None;
            serde_json::to_vec(&message).ok()
        });
    if let Some(message) = message {
        let _ = signal_pipe::send(socket, &message);
    }
}

/// The kind of tool in use. Its arguments are read here and go no further.
pub(crate) fn step(tool: &str, input: &serde_json::Value) -> Step {
    match tool {
        "Bash" => input["command"]
            .as_str()
            .map_or(Step::Command, command_step),
        "apply_patch" => Step::Edit,
        "update_plan" => Step::Plan,
        "spawn_agent" => Step::Delegate,
        "view_image" => Step::Read,
        tool if tool.starts_with("mcp__") => Step::External,
        _ => Step::Tool,
    }
}

fn command_step(command: &str) -> Step {
    let steps: Vec<Step> = shell_commands(command)
        .iter()
        .filter_map(|words| program_step(words))
        .collect();
    for step in [Step::Test, Step::Build, Step::Install, Step::Git] {
        if steps.contains(&step) {
            return step;
        }
    }
    if !steps.is_empty() && steps.iter().all(|step| *step == Step::Read) {
        Step::Read
    } else {
        Step::Command
    }
}

/// Words of each simple command. Quoted text stays inside its word, and a here-document ends it.
fn shell_commands(command: &str) -> Vec<Vec<String>> {
    let mut commands = vec![vec![]];
    let mut word = String::new();
    let mut quote = None;
    let mut chars = command.chars().peekable();
    let end_word = |word: &mut String, commands: &mut Vec<Vec<String>>| {
        if !word.is_empty() {
            commands.last_mut().unwrap().push(std::mem::take(word));
        }
    };
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(open), c) if open == c => quote = None,
            (Some(_), c) => word.push(c),
            (None, '\'' | '"') => quote = Some(c),
            (None, '\\') => word.extend(chars.next()),
            (None, '<') if chars.peek() == Some(&'<') => break,
            (None, ';' | '|' | '&' | '\n' | '(' | ')') => {
                end_word(&mut word, &mut commands);
                commands.push(vec![]);
            }
            (None, c) if c.is_whitespace() => end_word(&mut word, &mut commands),
            (None, c) => word.push(c),
        }
    }
    end_word(&mut word, &mut commands);
    commands
}

fn program_step(words: &[String]) -> Option<Step> {
    let mut words = words
        .iter()
        .map(String::as_str)
        .skip_while(|word| word.contains('=') || matches!(*word, "sudo" | "env" | "time" | "npx"));
    let program = words.next()?.rsplit('/').next()?;
    let rest: Vec<&str> = words.collect();
    let action = rest.iter().find(|word| !word.starts_with('-')).copied();
    let named = |name: &str| rest.iter().any(|word| word.split(':').next() == Some(name));
    Some(match program {
        "cd" | "export" | "set" | "source" | "." | "echo" | "true" => return None,
        "bash" | "sh" | "zsh" if rest.first().is_some_and(|flag| flag.ends_with('c')) => {
            command_step(rest.get(1)?)
        }
        "pytest" | "vitest" | "jest" | "playwright" | "ctest" => Step::Test,
        "tsc" | "vite" | "xcodebuild" | "cmake" => Step::Build,
        "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "go" | "make" | "swift" | "flutter"
        | "dart" | "gradlew" | "gradle" | "mvn" | "node" | "python" | "python3" | "pip"
        | "pip3" | "brew" | "uv" => {
            if named("test") || rest.contains(&"--test") || named("pytest") {
                Step::Test
            } else if named("build") || (program == "cargo" && named("check")) || program == "make"
            {
                Step::Build
            } else if matches!(action, Some("install" | "ci" | "add" | "sync")) {
                Step::Install
            } else {
                Step::Command
            }
        }
        "git" | "gh" => Step::Git,
        "sed" if rest.iter().any(|flag| flag.starts_with("-i")) => Step::Command,
        "cat" if rest.iter().any(|word| word.starts_with('>')) => Step::Command,
        "rg" | "grep" | "ls" | "cat" | "sed" | "head" | "tail" | "find" | "fd" | "wc" | "nl"
        | "tree" | "pwd" | "sort" | "uniq" | "cut" | "stat" | "file" | "jq" => Step::Read,
        _ => Step::Command,
    })
}
