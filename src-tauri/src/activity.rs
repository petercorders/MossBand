//! What a resident is working on, taken from the hooks of the Codex session in its PTY.
//!
//! Codex runs this executable with `--codex-hook` for a few documented events. That short-lived
//! process reduces the event to a small signal and sends it to the PTY's own socket, so prompts,
//! commands and tool output never reach the app and are never stored.

use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read},
    os::unix::net::UnixDatagram,
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

pub const HOOK_FLAG: &str = "--codex-hook";
const SOCKET: &str = "MOSSBAND_ACTIVITY";
const EVENTS: [&str; 5] = [
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "Interrupt",
];
const MAX_EVENT: u64 = 4 * 1024 * 1024;
const MAX_SIGNAL: usize = 1536;
const MAX_SUMMARY: usize = 48;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "kind", content = "text")]
pub enum Task {
    /// A short excerpt of what the user asked for.
    Text(String),
    /// "Go on": the task before this one continues.
    Continue,
    /// The request mentions a credential, so none of it is quoted.
    Private,
    /// Nothing readable, such as only an image or a code block.
    Unclear,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    Test,
    Build,
    Install,
    Git,
    Read,
    Edit,
    Command,
    Plan,
    Delegate,
    External,
    Tool,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "event")]
enum Signal {
    Prompt {
        session: String,
        turn: String,
        task: Task,
    },
    Tool {
        turn: String,
        id: String,
        step: Step,
    },
    ToolDone {
        turn: String,
        id: String,
    },
    Stop {
        turn: String,
    },
    Interrupt {
        turn: String,
    },
}

#[derive(Deserialize)]
struct Event {
    hook_event_name: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    turn_id: String,
    agent_id: Option<String>,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    tool_name: String,
    #[serde(default)]
    tool_use_id: String,
    #[serde(default)]
    tool_input: serde_json::Value,
}

impl Event {
    fn signal(self) -> Option<Signal> {
        // Helpers work inside the resident's task and must not replace it.
        if self.agent_id.is_some() || self.turn_id.is_empty() {
            return None;
        }
        let turn = self.turn_id;
        Some(match self.hook_event_name.as_str() {
            "UserPromptSubmit" => Signal::Prompt {
                session: self.session_id,
                turn,
                task: summarize(&self.prompt),
            },
            "PreToolUse" => Signal::Tool {
                turn,
                id: self.tool_use_id,
                step: step(&self.tool_name, &self.tool_input),
            },
            "PostToolUse" => Signal::ToolDone {
                turn,
                id: self.tool_use_id,
            },
            "Stop" => Signal::Stop { turn },
            "Interrupt" => Signal::Interrupt { turn },
            _ => return None,
        })
    }
}

/// The hook process. It prints nothing and always succeeds, so it cannot steer the session.
pub fn run_hook() {
    let mut input = io::stdin().lock();
    if let Some(socket) = std::env::var_os(SOCKET) {
        forward(&mut input, Path::new(&socket));
    }
    // Codex may still be writing an event that was too large or not wanted.
    let _ = io::copy(&mut input, &mut io::sink());
}

fn forward(input: &mut impl Read, socket: &Path) {
    let mut bytes = Vec::new();
    if input.take(MAX_EVENT).read_to_end(&mut bytes).is_err() {
        return;
    }
    let signal = serde_json::from_slice::<Event>(&bytes)
        .ok()
        .and_then(Event::signal);
    if let Some(message) = signal.and_then(|signal| serde_json::to_vec(&signal).ok()) {
        if message.len() <= MAX_SIGNAL {
            if let Ok(sender) = UnixDatagram::unbound() {
                let _ = sender.set_nonblocking(true);
                let _ = sender.send_to(&message, socket);
            }
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    #[default]
    None,
    Working,
    Done,
    Interrupted,
}

#[derive(Default)]
struct Tracker {
    session: String,
    turn: String,
    phase: Phase,
    task: Option<Task>,
    step: Option<(String, Step)>,
    seen: Option<Instant>,
}

impl Tracker {
    fn apply(&mut self, signal: Signal) {
        match signal {
            Signal::Prompt {
                session,
                turn,
                task,
            } => {
                let task = match task {
                    // Only the hook's own reduction is trusted, whoever wrote to the socket.
                    Task::Text(text) => summarize(&text),
                    task => task,
                };
                if task != Task::Continue || self.session != session || self.task.is_none() {
                    self.task = Some(task);
                }
                self.session = session;
                self.turn = turn;
                self.phase = Phase::Working;
                self.step = None;
            }
            // A late event of an earlier turn says nothing about the current one.
            Signal::Tool { ref turn, .. }
            | Signal::ToolDone { ref turn, .. }
            | Signal::Stop { ref turn }
            | Signal::Interrupt { ref turn }
                if *turn != self.turn || self.phase == Phase::None =>
            {
                return;
            }
            Signal::Tool { id, step, .. } => {
                self.phase = Phase::Working;
                self.step = Some((id, step));
            }
            Signal::ToolDone { id, .. } => {
                if self
                    .step
                    .as_ref()
                    .is_some_and(|(current, _)| *current == id)
                {
                    self.step = None;
                }
            }
            Signal::Stop { .. } => {
                self.phase = Phase::Done;
                self.step = None;
            }
            Signal::Interrupt { .. } => {
                self.phase = Phase::Interrupted;
                self.step = None;
            }
        }
        self.seen = Some(Instant::now());
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    phase: Phase,
    task: Option<Task>,
    step: Option<Step>,
    /// Seconds since the last signal.
    age: u64,
}

/// Listens for one PTY. Another PTY has another socket, so signals cannot mix.
pub struct Activity {
    tracker: Arc<Mutex<Tracker>>,
    folder: TempDir,
}

impl Activity {
    pub fn listen() -> io::Result<Self> {
        let folder = tempfile::Builder::new().prefix("mossband-").tempdir()?;
        let socket = UnixDatagram::bind(folder.path().join("s"))?;
        socket.set_read_timeout(Some(Duration::from_millis(500)))?;
        let tracker = Arc::new(Mutex::new(Tracker::default()));
        let shared = Arc::downgrade(&tracker);
        thread::Builder::new()
            .name("codex-activity".into())
            .spawn(move || {
                let mut buffer = [0; MAX_SIGNAL];
                while shared.strong_count() > 0 {
                    let Ok(length) = socket.recv(&mut buffer) else {
                        continue;
                    };
                    let Some(tracker) = shared.upgrade() else {
                        return;
                    };
                    if let Ok(signal) = serde_json::from_slice(&buffer[..length]) {
                        if let Ok(mut tracker) = tracker.lock() {
                            tracker.apply(signal);
                        }
                    };
                }
            })?;
        Ok(Self { tracker, folder })
    }

    /// Adds the hooks to this one session. Codex asks the user to trust them before running any,
    /// and keeps running the hooks from the user's own configuration beside them.
    pub fn attach(&self, command: &mut CommandBuilder, program: &Path) {
        let Some(program) = program.to_str() else {
            return;
        };
        let line = format!("'{}' {HOOK_FLAG}", program.replace('\'', r"'\''"));
        // A JSON string is also a TOML basic string.
        let Ok(line) = serde_json::to_string(&line) else {
            return;
        };
        for event in EVENTS {
            command.arg("-c");
            command.arg(format!(
                "hooks.{event}=[{{hooks=[{{type=\"command\",command={line},timeout=2}}]}}]"
            ));
        }
        command.env(SOCKET, self.folder.path().join("s"));
    }

    pub fn report(&self) -> Option<Report> {
        let tracker = self.tracker.lock().ok()?;
        Some(Report {
            phase: tracker.phase,
            task: tracker.task.clone(),
            step: tracker.step.as_ref().map(|(_, step)| *step),
            age: tracker.seen.map_or(0, |seen| seen.elapsed().as_secs()),
        })
    }
}

/// A one-line excerpt of a request. It is cut from the first sentence that says something, never
/// from a whole prompt, and withheld when a credential may be near it.
fn summarize(prompt: &str) -> Task {
    let text = plain(prompt);
    let whole = normalized(&text);
    if CONTINUE.contains(&whole.as_str())
        || (!whole.is_empty() && whole.chars().all(|c| c.is_ascii_digit()))
    {
        return Task::Continue;
    }

    let mut fenced = false;
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| {
            if line.starts_with("```") || line.starts_with("~~~") {
                fenced = !fenced;
                return false;
            }
            !fenced && !line.is_empty() && !line.starts_with('<')
        })
        .collect();
    for (index, line) in lines.iter().enumerate() {
        let near = &lines[index..lines.len().min(index + 2)];
        if near.iter().any(|line| is_private(line)) {
            return Task::Private;
        }
        // Links go before the line is cut, so that no part of one can be left over.
        for sentence in sentences(&without_references(line)) {
            let sentence = readable(sentence);
            if sentence.chars().any(char::is_alphabetic)
                && !GREETINGS.contains(&normalized(&sentence).as_str())
                && sentence != "링크"
            {
                return Task::Text(shorten(&sentence));
            }
        }
    }
    Task::Unclear
}

const CONTINUE: [&str; 34] = [
    "응",
    "네",
    "예",
    "넵",
    "ㅇㅇ",
    "ㅇㅋ",
    "좋아",
    "좋아요",
    "그래",
    "오케이",
    "계속",
    "계속해",
    "계속해줘",
    "계속해주세요",
    "계속진행해줘",
    "진행",
    "진행해",
    "진행해줘",
    "진행해주세요",
    "이어서해줘",
    "이어서진행해줘",
    "해줘",
    "y",
    "yes",
    "ok",
    "okay",
    "sure",
    "continue",
    "go",
    "goahead",
    "goon",
    "proceed",
    "keepgoing",
    "doit",
];
const GREETINGS: [&str; 6] = ["안녕", "안녕하세요", "hi", "hello", "hey", "hithere"];

fn normalized(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Drops terminal escape sequences and invisible characters, and keeps line breaks.
fn plain(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => while chars.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
                Some(']' | 'P' | '_' | '^' | 'X') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' {
                            chars.next_if_eq(&'\\');
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\n' | '\r' | '\u{2028}' | '\u{2029}' => output.push('\n'),
            '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' => {}
            '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}' => {}
            c if c.is_control() || c.is_whitespace() => output.push(' '),
            c => output.push(c),
        }
    }
    output
}

fn is_private(line: &str) -> bool {
    const PARTS: [&str; 20] = [
        "password",
        "passwd",
        "passphrase",
        "passcode",
        "secret",
        "token",
        "credential",
        "apikey",
        "bearer",
        "authorization",
        "비밀번호",
        "비번",
        "암호",
        "패스워드",
        "토큰",
        "시크릿",
        "인증번호",
        "인증코드",
        "비밀키",
        "api키",
    ];
    const WORDS: [&str; 5] = ["otp", "pin", "pw", "pwd", "cookie"];
    let line: Vec<&str> = line
        .split_whitespace()
        .filter(|token| !is_link(token))
        .collect();
    // Compare without separators too, so that "API key" and "api_key" read the same.
    let joined = normalized(&line.concat());
    PARTS.iter().any(|part| joined.contains(part))
        || joined.contains("privatekey")
        || joined.contains("개인키")
        || line
            .iter()
            .flat_map(|token| token.split(|c: char| !c.is_ascii_alphanumeric()))
            .any(|word| WORDS.contains(&word.to_ascii_lowercase().as_str()))
        || line.iter().any(|token| looks_secret(token))
}

fn looks_secret(token: &str) -> bool {
    const PREFIXES: [&str; 19] = [
        "sk-",
        "sk_",
        "pk_",
        "rk_",
        "ghp_",
        "gho_",
        "ghs_",
        "ghu_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "xox",
        "akia",
        "asia",
        "aiza",
        "eyj",
        "npm_",
        "hf_",
        "-----begin",
    ];
    let token = token.trim_matches(|c: char| "\"'`()[]{}<>,.;:".contains(c));
    let mixed = |text: &str| {
        text.chars().any(|c| c.is_ascii_digit()) && text.chars().any(|c| c.is_ascii_alphabetic())
    };
    let lower = token.to_ascii_lowercase();
    // "asian" is a word, an access key is longer and has digits.
    PREFIXES.iter().any(|prefix| {
        lower.starts_with(prefix)
            && token.len() >= 12
            && (prefix.ends_with(['-', '_']) || mixed(token) || *prefix == "-----begin")
    }) || lower
        .split('@')
        .next()
        .is_some_and(|user| user.len() < lower.len() && user.contains(':'))
        || token
            .split(['/', '=', '+', '.', ':'])
            .any(|part| part.len() >= 20 && mixed(part))
        || (token.len() >= 24 && token.contains(['+', '=']) && mixed(token))
        || (token.len() >= 6 && mixed(token) && token.contains(['!', '$', '%', '^', '&', '*']))
}

fn is_link(token: &str) -> bool {
    token.contains("://")
        || token.to_ascii_lowercase().contains("www.")
        || token
            .split_once('?')
            .is_some_and(|(_, query)| query.contains('='))
}

/// Ends a sentence at punctuation that is followed by a space.
fn sentences(line: &str) -> Vec<&str> {
    let mut start = 0;
    let mut parts = Vec::new();
    for (index, _) in line.match_indices(' ') {
        if line[..index].ends_with(['.', '!', '?', '。']) {
            parts.push(&line[start..index]);
            start = index;
        }
    }
    parts.push(&line[start..]);
    parts
}

/// Names a link, an address or a folder without quoting it.
fn without_references(line: &str) -> String {
    let words: Vec<String> = drop_images(line)
        .split_whitespace()
        .map(|word| {
            if is_link(word) {
                "링크".into()
            } else if word.trim_matches('@').contains('@') && word.contains('.') {
                "이메일".into()
            } else if word.starts_with(['/', '~']) && word.matches('/').count() >= 2 {
                let path = word.trim_end_matches('/');
                path.rsplit('/').next().unwrap_or("").into()
            } else {
                word.replace(['`', '*'], "")
            }
        })
        .collect();
    words.join(" ")
}

fn readable(sentence: &str) -> String {
    let sentence = sentence.trim_start_matches(|c: char| "#>*-•=|~ ".contains(c));
    let sentence = sentence
        .trim_start_matches(|c: char| c.is_ascii_digit())
        .strip_prefix(") ")
        .unwrap_or(sentence);
    let mut text = sentence.to_owned();
    for polite in ["please ", "can you ", "could you ", "would you ", "let's "] {
        if text
            .get(..polite.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(polite))
        {
            text.drain(..polite.len());
        }
    }
    let text = text.trim_end_matches(['.', '!', '?', '。', ':', ',', ' ']);
    let text = [
        " 부탁드립니다",
        " 부탁해요",
        " 부탁해",
        "해 주세요",
        "해주세요",
        "해 줘",
        "해줘",
    ]
    .iter()
    .find_map(|ending| text.strip_suffix(ending))
    .filter(|text| text.chars().count() >= 4)
    .unwrap_or(text);
    text.trim().into()
}

fn drop_images(sentence: &str) -> String {
    let mut output = String::new();
    let mut rest = sentence;
    while let Some(start) = rest.find("[Image #") {
        output.push_str(&rest[..start]);
        rest = rest[start..]
            .find(']')
            .map_or("", |end| &rest[start + end + 1..]);
    }
    output + rest
}

fn shorten(text: &str) -> String {
    if text.chars().count() <= MAX_SUMMARY {
        return text.into();
    }
    let cut: String = text.chars().take(MAX_SUMMARY - 1).collect();
    let end = cut
        .rfind(' ')
        .filter(|end| cut[..*end].chars().count() >= MAX_SUMMARY / 2)
        .unwrap_or(cut.len());
    format!("{}…", cut[..end].trim_end_matches([' ', ',', '…']))
}

/// The kind of tool in use. Its arguments are read here and go no further.
fn step(tool: &str, input: &serde_json::Value) -> Step {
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

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

    fn text(prompt: &str) -> String {
        match summarize(prompt) {
            Task::Text(text) => text,
            other => panic!("{prompt:?} gave {other:?}"),
        }
    }

    #[test]
    fn a_request_becomes_one_short_readable_line() {
        for (prompt, summary) in [
            (
                "로그인 리다이렉트 버그 수정해줘",
                "로그인 리다이렉트 버그 수정",
            ),
            (
                "Please fix the login redirect. Then run the tests.",
                "fix the login redirect",
            ),
            (
                "안녕하세요! 결제 화면 정렬을 맞춰줘.\n자세한 내용은 아래",
                "결제 화면 정렬을 맞춰줘",
            ),
            ("## 1. 목록 필터 추가\n- 조건", "목록 필터 추가"),
            ("[Image #1] 버튼 색이 다릅니다", "버튼 색이 다릅니다"),
            (
                "```\nlet a = 1;\n```\n위 코드 설명해 주세요",
                "위 코드 설명",
            ),
            ("<context>\n숲 지도 스크롤 개선", "숲 지도 스크롤 개선"),
            (
                "open /Users/someone/work/app/main.ts and tidy it",
                "open main.ts and tidy it",
            ),
            ("v1.2.3 배포 노트 정리", "v1.2.3 배포 노트 정리"),
            ("2) 3 tests fail on main", "3 tests fail on main"),
        ] {
            assert_eq!(text(prompt), summary);
        }
        let long = text(&"긴 요청 문장 ".repeat(4000));
        assert!(long.chars().count() <= MAX_SUMMARY && long.ends_with('…'));
        assert_eq!(text(&"가".repeat(500)).chars().count(), MAX_SUMMARY);
        assert_eq!(summarize("```\ncode\n```"), Task::Unclear);
        assert_eq!(summarize(" \n[Image #1]"), Task::Unclear);
        for go_on in ["계속 진행해줘.", "Yes", "go ahead", "2"] {
            assert_eq!(summarize(go_on), Task::Continue);
        }
    }

    #[test]
    fn credentials_links_and_terminal_controls_are_not_quoted() {
        for prompt in [
            "비밀번호는 hunter2 야 로그인해줘",
            "login with password hunter2",
            "use API key abc for the deploy",
            "set api_key first",
            "MY_ACCESS_TOKEN=abc npm run deploy",
            "hunter2\nis my password",
            "deploy with ghp_abcdefghijklmnop",
            "sk-proj-abcdefghijkl 로 호출해줘",
            "connect to postgres:hunter2@localhost",
            "check 3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c",
            "admin / Tr0ub4dor!3 로 접속해줘",
            "pass\u{200b}word hunter2",
            "\u{1b}[31mpass\u{1b}[0mword hunter2",
            "OTP 123456 입력해줘",
        ] {
            assert_eq!(summarize(prompt), Task::Private, "{prompt:?}");
        }
        assert_eq!(
            text("https://a.example/cb?code=abc123&token=zzz 이 화면 고쳐줘"),
            "링크 이 화면 고쳐줘"
        );
        assert_eq!(text("https://a.example/?k=1\n화면 정리"), "화면 정리");
        assert_eq!(text("a.example/cb?code=abc 확인. 다음"), "링크 확인");
        assert_eq!(
            text("a.b@example.com 주소로 보내기"),
            "이메일 주소로 보내기"
        );
        assert_eq!(
            text("\u{1b}]0;title\u{7}\u{1b}[2J숲\u{7} \u{202e}지도\u{0}  고치기"),
            "숲 지도 고치기"
        );
    }

    #[test]
    fn tools_are_named_by_kind_only() {
        for (command, expected) in [
            ("npm test", Step::Test),
            (
                "cd app && CI=1 npm run test:unit -- --watch=false",
                Step::Test,
            ),
            ("bash -lc 'cargo test --locked'", Step::Test),
            ("node --test tests/*.mjs", Step::Test),
            ("npm run build", Step::Build),
            ("npx tsc --noEmit", Step::Build),
            ("npm ci", Step::Install),
            ("git diff --stat", Step::Git),
            ("rg -n 'a; cargo test' src | head -5", Step::Read),
            ("sed -n 1,20p a.ts", Step::Read),
            ("sed -i '' s/a/b/ a.ts", Step::Command),
            ("cat > a <<EOF\ncargo test\nEOF", Step::Command),
            (
                "curl -H 'Authorization: x' https://a.example",
                Step::Command,
            ),
            ("", Step::Command),
        ] {
            assert_eq!(
                step("Bash", &json!({ "command": command })),
                expected,
                "{command}"
            );
        }
        assert_eq!(step("apply_patch", &json!({})), Step::Edit);
        assert_eq!(step("mcp__secret__name", &json!({})), Step::External);
        assert_eq!(step("something_new", &json!(null)), Step::Tool);
    }

    /// Delivers a hook event the way the hook process does.
    pub fn deliver(socket: &Path, event: serde_json::Value) {
        forward(&mut event.to_string().as_bytes(), socket);
    }

    pub fn wait_for(activity: &Activity, check: impl Fn(&Report) -> bool) -> Report {
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let report = activity.report().unwrap();
            if check(&report) {
                return report;
            }
            assert!(Instant::now() < deadline, "last report: {report:?}");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn event(name: &str, turn: &str, extra: serde_json::Value) -> serde_json::Value {
        let mut event = json!({ "hook_event_name": name, "session_id": "s", "turn_id": turn });
        event
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        event
    }

    fn follow(tracker: &mut Tracker, event: serde_json::Value) {
        if let Some(signal) = serde_json::from_value::<Event>(event).unwrap().signal() {
            tracker.apply(signal);
        }
    }

    #[test]
    fn a_task_follows_its_turn_until_it_ends_or_another_begins() {
        let mut tracker = Tracker::default();
        let t = &mut tracker;
        let shell = |id: &str| json!({ "tool_name": "Bash", "tool_use_id": id, "tool_input": { "command": "npm test" } });
        follow(t, event("PreToolUse", "1", shell("a")));
        assert_eq!((t.phase, &t.task), (Phase::None, &None));

        follow(
            t,
            event("UserPromptSubmit", "1", json!({ "prompt": "첫 화면 정리" })),
        );
        follow(t, event("PreToolUse", "1", shell("a")));
        follow(t, event("PreToolUse", "1", shell("b")));
        follow(t, event("PostToolUse", "1", shell("a")));
        assert_eq!(t.step, Some(("b".into(), Step::Test)));
        follow(t, event("PostToolUse", "1", shell("b")));
        assert_eq!((t.phase, &t.step), (Phase::Working, &None));
        follow(t, event("Stop", "1", json!({})));
        assert_eq!(t.phase, Phase::Done);

        follow(
            t,
            event("UserPromptSubmit", "2", json!({ "prompt": "계속" })),
        );
        assert_eq!(t.task, Some(Task::Text("첫 화면 정리".into())));
        follow(
            t,
            event(
                "UserPromptSubmit",
                "3",
                json!({ "prompt": "검색 속도 개선" }),
            ),
        );
        follow(t, event("PreToolUse", "2", shell("late")));
        follow(t, event("Stop", "2", json!({})));
        let helper = json!({ "agent_id": "x", "prompt": "보조 작업" });
        follow(t, event("UserPromptSubmit", "3", helper));
        assert_eq!((t.phase, &t.step), (Phase::Working, &None));
        assert_eq!(t.task, Some(Task::Text("검색 속도 개선".into())));
        follow(t, event("Interrupt", "3", json!({})));
        assert_eq!(t.phase, Phase::Interrupted);

        // A cleared conversation has no earlier task to go on with.
        let mut fresh = event("UserPromptSubmit", "4", json!({ "prompt": "계속" }));
        fresh["session_id"] = json!("other");
        follow(t, fresh);
        assert_eq!(t.task, Some(Task::Continue));
    }

    #[test]
    fn a_socket_hears_only_its_own_session_and_reduces_again() {
        let one = Activity::listen().unwrap();
        let two = Activity::listen().unwrap();
        let path = |activity: &Activity| activity.folder.path().join("s");
        let prompt = |text: &str| event("UserPromptSubmit", "1", json!({ "prompt": text }));
        deliver(&path(&one), prompt("첫 작업"));
        deliver(&path(&two), prompt("둘째 작업"));
        let task = |report: &Report, text: &str| report.task == Some(Task::Text(text.into()));
        wait_for(&one, |report| task(report, "첫 작업"));
        wait_for(&two, |report| task(report, "둘째 작업"));

        let sender = UnixDatagram::unbound().unwrap();
        for forged in [
            "garbage",
            r#"{"event":"prompt","session":"s","turn":"9","task":{"kind":"text","text":"password hunter2"}}"#,
        ] {
            sender.send_to(forged.as_bytes(), path(&one)).unwrap();
        }
        wait_for(&one, |report| report.task == Some(Task::Private));
        assert!(task(&two.report().unwrap(), "둘째 작업"));

        let gone = path(&two);
        drop(two);
        assert!(!gone.exists());
        deliver(&gone, prompt("늦은 신호"));
    }
}
