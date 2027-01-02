use super::*;
use serde_json::{json, Value};

#[test]
fn a_missed_first_submit_cannot_be_replaced_by_a_later_submit() {
    let directory = tempfile::tempdir().unwrap();
    let marker = directory.path().join("first-prompt");
    assert!(claim_first_prompt(&marker));
    assert!(!claim_first_prompt(&marker));
}

#[test]
fn windows_hook_preserves_spaces_and_apostrophes_as_arguments() {
    let helper = Path::new(r"C:\O'Brien Tools\Mossband.exe");
    let address = Path::new(r"\\.\pipe\mossband-signal-123");
    let marker = Path::new(r"C:\Users\O'Brien Team\first-prompt");
    let submit = windows_hook(helper, address, marker, Some("digest"), true).unwrap();
    assert_eq!(submit["command"], helper.to_str().unwrap());
    assert_eq!(
        submit["args"],
        json!([HOOK_FLAG, address, "digest", "submit", marker])
    );
    let observe = windows_hook(helper, address, marker, Some("digest"), false).unwrap();
    assert_eq!(observe["args"][3], "observe");
    let unassigned = windows_hook(helper, address, marker, None, true).unwrap();
    assert_eq!(unassigned["args"], json!([HOOK_FLAG, address]));
}

#[test]
fn windows_hook_does_not_expand_a_placeholder_in_the_executable_path() {
    assert!(windows_hook(
        Path::new(r"C:\${CLAUDE_PROJECT_DIR}\Mossband.exe"),
        Path::new(r"\\.\pipe\mossband-signal-123"),
        Path::new(r"C:\private\first-prompt"),
        None,
        false,
    )
    .is_err());
}

#[test]
fn a_hook_stops_waiting_for_stdin_that_stays_open() {
    let (_open, blocked) = std::sync::mpsc::channel::<()>();
    let input = move || {
        let _ = blocked.recv_timeout(Duration::from_secs(1));
        io::Cursor::new(b"event")
    };
    assert!(read_with_timeout(input, POLL).is_none());
}

#[test]
fn a_hook_refuses_stdin_above_its_input_limit() {
    assert_eq!(
        read_with_timeout(
            || io::repeat(b'x').take(INPUT_LIMIT),
            Duration::from_secs(1)
        )
        .unwrap()
        .len() as u64,
        INPUT_LIMIT
    );
    assert!(read_with_timeout(
        || io::repeat(b'x').take(INPUT_LIMIT + 1),
        Duration::from_secs(1)
    )
    .is_none());
}

#[test]
fn assignment_receipt_requires_the_exact_first_prompt_and_its_own_response() {
    const PROMPT: &str = "c1711500-bafd-40fc-a200-1269707f5294";
    const OTHER_PROMPT: &str = "d07380cb-fdc6-4d23-9806-8406a42439a9";
    let text = "-- fixture receipt\nsecond line";
    let fingerprint = task_fingerprint(text);
    for (submit, display, extra_submit, expected) in [
        (Some(text), PROMPT, false, true),
        (Some(text), OTHER_PROMPT, false, false),
        (Some("different"), PROMPT, false, false),
        (None, PROMPT, false, false),
        (Some(text), PROMPT, true, false),
    ] {
        let mut replay = Replay::new();
        replay.tracker.receipt = Some(Receipt::FirstPrompt);
        replay
            .event(json!({"hook_event_name":"SessionStart","source":"startup","session_id":"s1"}));
        let mut send = |row: Value| {
            let hook: Hook = serde_json::from_value(row).unwrap();
            replay.at += 1;
            let signal = hook.signal_for(Some(&fingerprint)).unwrap();
            let wire = serde_json::to_string(&signal).unwrap();
            assert!(!wire.contains("fixture receipt"));
            assert!(!wire.contains(&fingerprint));
            replay.tracker.apply(
                Packet {
                    stamp: replay.at + 1,
                    signal: Some(signal),
                },
                replay.base + Duration::from_millis(replay.at),
            );
        };
        if let Some(prompt) = submit {
            send(
                json!({"hook_event_name":"UserPromptSubmit","session_id":"s1","prompt":prompt,"prompt_id":PROMPT}),
            );
        }
        if extra_submit {
            send(
                json!({"hook_event_name":"UserPromptSubmit","session_id":"s1","prompt":text,"prompt_id":OTHER_PROMPT}),
            );
        }
        send(
            json!({"hook_event_name":"MessageDisplay","session_id":"foreign","final":true,"prompt_id":display}),
        );
        assert!(!replay.tracker.task_received);
        let row = json!({"hook_event_name":"MessageDisplay","session_id":"s1","final":true,"prompt_id":display});
        replay.event(row);
        assert_eq!(replay.tracker.task_received, expected);
    }
}

const TASK_PROMPT: &str = "c1711500-bafd-40fc-a200-1269707f5294";

fn task_replay() -> Replay {
    let mut replay = Replay::new();
    replay.tracker.task_started = Some(replay.base);
    replay.tracker.receipt = Some(Receipt::FirstPrompt);
    replay
}

fn begin_task(replay: &mut Replay) {
    replay.event(json!({"hook_event_name":"SessionStart","source":"startup","session_id":"s1"}));
    replay.at += 1;
    let hook: Hook = serde_json::from_value(json!({"hook_event_name":"UserPromptSubmit","session_id":"s1","prompt":"fixture","prompt_id":TASK_PROMPT})).unwrap();
    let signal = hook.signal_for(Some(&task_fingerprint("fixture"))).unwrap();
    replay.tracker.apply(
        Packet {
            stamp: replay.at + 1,
            signal: Some(signal),
        },
        replay.now(),
    );
}

#[test]
fn tool_first_proves_receipt_through_long_work_and_clears_when_resting() {
    let mut replay = task_replay();
    begin_task(&mut replay);
    assert!(!replay.task().unconfirmed);
    for (session, prompt, child) in [
        ("foreign", TASK_PROMPT, false),
        ("s1", ORIGINAL, false),
        ("s1", TASK_PROMPT, true),
    ] {
        let mut row = json!({"hook_event_name":"PreToolUse","session_id":session,"tool_name":"Bash","tool_use_id":"wrong","prompt_id":prompt});
        if child {
            row["agent_transcript_path"] = json!("fixture");
        }
        replay.event(row);
        assert!(!replay.task().received);
    }
    replay.event(json!({"hook_event_name":"PreToolUse","session_id":"s1","tool_name":"Bash","tool_use_id":"right","prompt_id":TASK_PROMPT}));
    assert!(replay.task().received && replay.task().active);
    replay.tick(HOURS);
    assert!(!replay.task().unconfirmed);
    assert!(replay.task().active);
    replay.event(json!({"hook_event_name":"PostToolUse","session_id":"s1","tool_name":"Bash","tool_use_id":"right","prompt_id":TASK_PROMPT}));
    replay.event(json!({"hook_event_name":"MessageDisplay","session_id":"s1","final":true,"prompt_id":TASK_PROMPT}));
    replay.event(json!({"hook_event_name":"Stop","session_id":"s1","background_tasks":[],"prompt_id":TASK_PROMPT}));
    replay.tick(2_999);
    assert_eq!(replay.state(), Some(Report::Working));
    assert!(replay.task().active);
    assert_finished(&replay, 0);
    replay.tick(1);
    assert_eq!(replay.state(), Some(Report::Done));
    assert!(replay.task().received && !replay.task().active);
    assert_finished(&replay, 1);
    replay.event(root("MessageDisplay"));
    assert_eq!(replay.state(), Some(Report::Working));
    assert!(!replay.task().active);
}

#[test]
fn task_is_only_unconfirmed_after_a_decision() {
    for event in [
        "idle_prompt",
        "StopFailure",
        "Interrupt",
        "loss",
        "SessionEnd",
    ] {
        let mut replay = task_replay();
        begin_task(&mut replay);
        assert!(!replay.task().unconfirmed, "{event}");
        match event {
            "idle_prompt" => {
                replay.tick(60_000);
                assert!(!replay.task().unconfirmed);
                replay.event(json!({"hook_event_name":"Notification","session_id":"s1","notification_type":"idle_prompt","prompt_id":TASK_PROMPT}));
            }
            "loss" => {
                replay.tracker.apply(
                    Packet {
                        stamp: replay.at + 2,
                        signal: None,
                    },
                    replay.now(),
                );
                assert_eq!(replay.state(), None);
            }
            _ => replay.event(root(event)),
        }
        assert!(
            !replay.task().received && replay.task().unconfirmed,
            "{event}"
        );
    }
}

#[test]
fn missing_hooks_time_out_but_a_late_first_response_still_confirms() {
    let mut replay = task_replay();
    replay.tick(29_999);
    assert!(!replay.task().unconfirmed);
    replay.tick(1);
    assert!(replay.task().unconfirmed);
    begin_task(&mut replay);
    assert!(!replay.task().unconfirmed);
    replay.tick(179_999);
    assert!(!replay.task().unconfirmed);
    replay.tick(1);
    assert!(replay.task().unconfirmed);
    replay.event(json!({"hook_event_name":"MessageDisplay","session_id":"s1","final":true,"prompt_id":TASK_PROMPT}));
    assert!(replay.task().received && !replay.task().unconfirmed);
}

#[test]
fn a_late_matching_response_can_confirm_after_stop_without_redisplaying_the_task() {
    let mut replay = task_replay();
    begin_task(&mut replay);
    replay.event(json!({"hook_event_name":"Stop","session_id":"s1","background_tasks":[],"prompt_id":TASK_PROMPT}));
    replay.tick(3_000);
    assert!(replay.task().unconfirmed);
    assert_eq!(replay.state(), Some(Report::Done));
    replay.event(json!({"hook_event_name":"MessageDisplay","session_id":"s1","final":true,"prompt_id":TASK_PROMPT}));
    assert!(replay.task().received && !replay.task().unconfirmed && !replay.task().active);
    assert_eq!(replay.state(), Some(Report::Done));
}

#[test]
fn the_first_final_display_and_stop_can_arrive_in_either_order() {
    for (display_first, older_stamp) in [(true, false), (false, false), (false, true)] {
        let mut replay = task_replay();
        begin_task(&mut replay);
        replay.event(json!({"hook_event_name":"PreToolUse","session_id":"s1","tool_name":"Bash","tool_use_id":"tool","prompt_id":TASK_PROMPT}));
        replay.event(json!({"hook_event_name":"PostToolUse","session_id":"s1","tool_name":"Bash","tool_use_id":"tool","prompt_id":TASK_PROMPT}));
        let stop = json!({"hook_event_name":"Stop","session_id":"s1","background_tasks":[],"prompt_id":TASK_PROMPT});
        let display = json!({"hook_event_name":"MessageDisplay","session_id":"s1","final":true,"prompt_id":TASK_PROMPT});
        if display_first {
            replay.event(display);
            replay.at += 1;
            replay.packet(stop, replay.tracker.display_stamp - 1);
            replay.tick(2_999);
        } else {
            replay.event(stop);
            if older_stamp {
                replay.at += 1;
                replay.packet(display, replay.tracker.stamp - 1);
            } else {
                replay.event(display);
            }
            replay.tick(2_998);
        }
        assert_ne!(replay.tracker.display_stamp, 0);
        assert!(replay.tracker.stopped_prompt.is_none());
        assert_eq!(replay.state(), Some(Report::Working));
        assert!(replay.task().active);
        assert_finished(&replay, 0);
        replay.tick(1);
        assert_eq!(replay.state(), Some(Report::Done));
        assert!(!replay.task().active);
        assert_finished(&replay, 1);
    }
}

struct Replay {
    tracker: Tracker,
    base: Instant,
    at: u64,
    news: Vec<forest_news::Kind>,
}

impl Replay {
    fn new() -> Self {
        Self {
            tracker: Tracker::default(),
            base: Instant::now(),
            at: 0,
            news: Vec::new(),
        }
    }

    fn event(&mut self, row: Value) {
        let ms = row["ms"].as_u64().unwrap_or(self.at + 1);
        self.at = ms;
        self.packet(row, ms + 1);
    }

    fn packet(&mut self, mut row: Value, stamp: u64) {
        assert!(self.at > 0 || row["ms"] == 0);
        if let Some(count) = row["background_count"].as_u64() {
            row["background_tasks"] = json!(vec![Value::Null; count as usize]);
        }
        if row["has_agent_transcript"] == true {
            row["agent_transcript_path"] = json!("redacted");
        }
        let Ok(hook) = serde_json::from_value::<Hook>(row) else {
            // PermissionRequest is deliberately absent from the product hook list.
            return;
        };
        if let Some(news) = self.tracker.apply(
            Packet {
                stamp,
                signal: hook.signal_for(None),
            },
            self.base + Duration::from_millis(self.at),
        ) {
            self.news.push(news);
        }
    }

    fn tick(&mut self, ms: u64) {
        self.at += ms;
        if let Some(news) = self
            .tracker
            .tick(self.base + Duration::from_millis(self.at))
        {
            self.news.push(news);
        }
    }

    fn state(&self) -> Option<Report> {
        self.tracker
            .snapshot(self.base + Duration::from_millis(self.at))
            .0
    }

    fn now(&self) -> Instant {
        self.base + Duration::from_millis(self.at)
    }

    fn task(&self) -> TaskStatus {
        self.tracker.view().task_status(self.now())
    }

    fn wait(&self) -> Option<Kind> {
        self.tracker.waiting.map(|wait| wait.kind)
    }
}

fn fixture(case: &str) -> Vec<Value> {
    let raw: Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/claude-activity-2.1.358.json"
    ))
    .unwrap();
    assert_eq!(raw["cli_version"], "2.1.358");
    raw["traces"][case].as_array().unwrap().clone()
}

const ORIGINAL: &str = "12341234-1234-4234-8234-123412341234";
const FORKED: &str = "23452345-2345-4345-8345-234523452345";
const OTHER: &str = "34563456-3456-4456-8456-345634563456";

struct ConversationReplay {
    _fixture: crate::workspace::tests::Fixture,
    record: Record,
    replay: Replay,
    path: std::path::PathBuf,
}

impl ConversationReplay {
    fn new(resume: bool) -> Self {
        let fixture = crate::workspace::tests::Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let record = Record::new(workspace.data(), &tree).unwrap();
        record.remember(Thread::parse(ORIGINAL).unwrap()).unwrap();
        let mut replay = Replay::new();
        let mut claims = crate::claude_conversation::Claims::default().for_terminal();
        let id = Thread::parse(FORKED).unwrap();
        claims.take(id).unwrap();
        replay.tracker.observation = Some(Observation::new(
            Record::new(workspace.data(), &tree).unwrap(),
            claims,
            &tree.path,
            id,
            resume,
        ));
        Self {
            _fixture: fixture,
            record,
            path: tree.path,
            replay,
        }
    }

    fn event(&mut self, event: &str, id: &str, fields: Value) {
        let mut row = json!({"hook_event_name":event, "session_id":id, "cwd":self.path});
        if let Value::Object(fields) = fields {
            row.as_object_mut().unwrap().extend(fields);
        }
        self.replay.event(row);
    }

    fn saved(&self) -> Option<String> {
        self.record.last().unwrap().map(|value| value.to_string())
    }
}

#[test]
fn a_shell_cd_does_not_lose_the_admitted_checkout() {
    let trace: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/claude-cwd-2.1.358.json")).unwrap();
    assert_eq!(trace["cli_version"], "2.1.358");
    let mut case = ConversationReplay::new(false);
    for incoming in trace["trace"].as_array().unwrap() {
        let mut row = incoming.clone();
        let id = if row["generation"] == "first" {
            FORKED
        } else {
            OTHER
        };
        row["session_id"] = json!(id);
        row["cwd"] = if row["folder"] == "src" {
            json!(case.path.join("src"))
        } else {
            json!(case.path)
        };
        let event = row["hook_event_name"].as_str().unwrap().to_owned();
        case.replay.event(row);
        if event == "Stop" {
            assert_eq!(case.saved().as_deref(), Some(id));
        }
        if event == "SessionStart" {
            assert_eq!(case.replay.tracker.session.as_deref(), Some(id));
        }
    }
    for name in ["before-clear", "after-clear"] {
        let observed = &trace["fork_starts"][name];
        assert_eq!(observed["folder"], "root");
        assert_eq!(observed["response_marker"], true);
        let mut case = ConversationReplay::new(true);
        case.event(
            observed["hook_event_name"].as_str().unwrap(),
            FORKED,
            json!({"source":observed["source"], "seconds_since_last_response":1}),
        );
        assert_eq!(case.replay.tracker.session.as_deref(), Some(FORKED));
        assert_eq!(case.saved().as_deref(), Some(ORIGINAL));
    }
}

#[test]
fn fork_accepts_only_its_pinned_generation_and_follows_a_paired_clear() {
    let mut case = ConversationReplay::new(true);
    case.event(
        "SessionStart",
        ORIGINAL,
        json!({"source":"fork", "seconds_since_last_response":1}),
    );
    case.event("SessionStart", FORKED, json!({"source":"startup"}));
    case.event(
        "SessionStart",
        FORKED,
        json!({"source":"fork", "cwd":"/foreign", "seconds_since_last_response":1}),
    );
    assert!(!case.replay.tracker.started);
    case.event(
        "SessionStart",
        FORKED,
        json!({"source":"fork", "seconds_since_last_response":1}),
    );
    case.event("UserPromptSubmit", FORKED, json!({}));
    assert_eq!(case.replay.state(), Some(Report::Working));
    case.event("SessionEnd", FORKED, json!({"reason":"clear"}));
    case.event("SessionStart", OTHER, json!({"source":"clear"}));
    case.event("MessageDisplay", FORKED, json!({"final":true}));
    case.event("Stop", FORKED, json!({"background_count":0}));
    assert_eq!(case.saved().as_deref(), Some(ORIGINAL));
    case.event("UserPromptSubmit", OTHER, json!({}));
    case.event("MessageDisplay", OTHER, json!({"final":true}));
    case.event("Stop", OTHER, json!({"background_count":0}));
    assert_eq!(case.saved().as_deref(), Some(OTHER));
}

#[test]
fn startup_and_an_interrupted_turn_leave_the_previous_conversation_after_a_crash() {
    for resume in [false, true] {
        let mut case = ConversationReplay::new(resume);
        let start = if resume {
            json!({"source":"fork", "seconds_since_last_response":1})
        } else {
            json!({"source":"startup"})
        };
        case.event("SessionStart", FORKED, start);
        assert_eq!(case.saved().as_deref(), Some(ORIGINAL));
        case.event("UserPromptSubmit", FORKED, json!({}));
        case.event("MessageDisplay", FORKED, json!({"final":true}));
        case.event("Interrupt", FORKED, json!({}));
        case.event("Stop", FORKED, json!({"background_count":0}));
        assert_eq!(case.saved().as_deref(), Some(ORIGINAL));
        case.event("UserPromptSubmit", FORKED, json!({}));
        case.event(
            "MessageDisplay",
            FORKED,
            json!({"final":true, "agent_id":"child"}),
        );
        case.event("Stop", FORKED, json!({"background_count":0}));
        assert_eq!(case.saved().as_deref(), Some(ORIGINAL));
        case.event("UserPromptSubmit", FORKED, json!({}));
        case.event("MessageDisplay", FORKED, json!({"final":true}));
        case.event("Stop", FORKED, json!({"background_count":0}));
        assert_eq!(case.saved().as_deref(), Some(FORKED));
    }
}

#[test]
fn native_resume_can_follow_a_known_id_and_withholds_an_uncertain_owner() {
    for target in [ORIGINAL, OTHER] {
        let mut case = ConversationReplay::new(false);
        case.event("SessionStart", FORKED, json!({"source":"startup"}));
        case.event("SessionEnd", FORKED, json!({"reason":"resume"}));
        case.event(
            "SessionStart",
            target,
            json!({"source":"resume", "seconds_since_last_response":10}),
        );
        if target == ORIGINAL {
            assert_eq!(case.replay.tracker.session.as_deref(), Some(ORIGINAL));
            assert_eq!(case.saved().as_deref(), Some(ORIGINAL));
        } else {
            assert!(case.replay.tracker.session.is_none());
            assert!(matches!(
                case.record.offer(),
                crate::conversation::Offer::Unsure
            ));
        }
    }
}

#[test]
fn an_old_display_cannot_save_a_conversation_reopened_in_the_same_pty() {
    let mut case = ConversationReplay::new(false);
    case.event("SessionStart", FORKED, json!({"source":"startup"}));
    case.event("UserPromptSubmit", FORKED, json!({}));
    case.event("MessageDisplay", FORKED, json!({"final":true}));
    case.event("Stop", FORKED, json!({"background_count":0}));
    let old_display = case.replay.at;
    case.event("SessionEnd", FORKED, json!({"reason":"resume"}));
    case.event(
        "SessionStart",
        ORIGINAL,
        json!({"source":"resume", "seconds_since_last_response":1}),
    );
    case.event("SessionEnd", ORIGINAL, json!({"reason":"resume"}));
    case.event(
        "SessionStart",
        FORKED,
        json!({"source":"resume", "seconds_since_last_response":1}),
    );
    case.event("UserPromptSubmit", FORKED, json!({}));
    case.record
        .remember(Thread::parse(ORIGINAL).unwrap())
        .unwrap();
    case.replay.packet(
        json!({"hook_event_name":"MessageDisplay", "session_id":FORKED, "cwd":case.path, "final":true}),
        old_display,
    );
    case.replay.packet(
        json!({"hook_event_name":"Stop", "session_id":FORKED, "cwd":case.path, "background_count":0}),
        old_display + 1,
    );
    assert_eq!(case.replay.state(), Some(Report::Working));
    case.event("Stop", FORKED, json!({"background_count":0}));
    assert_eq!(case.saved().as_deref(), Some(ORIGINAL));
}

fn root(event: &str) -> Value {
    json!({ "hook_event_name":event, "session_id":"s1" })
}

fn wait_signal() -> Value {
    let mut row = root("Notification");
    row["notification_type"] = json!("permission_prompt");
    row
}

fn start() -> Replay {
    let mut replay = Replay::new();
    let mut row = root("SessionStart");
    row["source"] = json!("startup");
    replay.event(row);
    replay.event(root("UserPromptSubmit"));
    replay
}

fn assert_finished(replay: &Replay, count: usize) {
    assert_eq!(
        replay
            .news
            .iter()
            .filter(|kind| matches!(kind, forest_news::Kind::Finished))
            .count(),
        count
    );
}

#[test]
fn real_stop_settles_at_three_seconds_without_idle_and_new_processing_works() {
    let mut replay = Replay::new();
    for row in fixture("normal")
        .into_iter()
        .take_while(|row| row["hook_event_name"] != "Notification")
    {
        replay.event(row);
    }
    replay.tick(2_999);
    assert_eq!(replay.state(), Some(Report::Working));
    assert_finished(&replay, 0);
    replay.tick(1);
    assert_eq!(replay.state(), Some(Report::Done));
    assert_finished(&replay, 1);
    replay.event(root("UserPromptSubmit"));
    assert_eq!(replay.state(), Some(Report::Working));
}

#[test]
fn real_stop_continuation_restarts_the_clock_and_background_stays_working() {
    let mut replay = Replay::new();
    let mut stops = 0;
    for row in fixture("continued_by_stop_hook") {
        if row["hook_event_name"] == "SessionEnd" {
            break;
        }
        let stop = row["hook_event_name"] == "Stop";
        if stops == 1 && row["hook_event_name"] == "MessageDisplay" {
            // The next display arrived before the first deadline.
            replay.tick(1);
            assert_finished(&replay, 0);
        }
        replay.event(row);
        if stop {
            stops += 1;
        }
    }
    assert_eq!(stops, 2);
    replay.tick(3_000);
    assert_finished(&replay, 1);

    for case in ["background_shell", "subagent"] {
        let mut replay = Replay::new();
        for row in fixture(case) {
            let stop = row["hook_event_name"] == "Stop" && row["background_count"] == 1;
            replay.event(row);
            if stop {
                break;
            }
        }
        replay.tick(3_000);
        assert_eq!(replay.state(), Some(Report::Working), "{case}");
        assert_finished(&replay, 0);
    }
}

#[test]
fn actual_waits_appear_on_notification_and_clear_on_result_or_interrupt() {
    for (case, expected) in [
        ("approval_allowed", Kind::Permission),
        ("approval_denied", Kind::Permission),
        ("approval_cancelled", Kind::Permission),
        ("question_answered", Kind::Question),
        ("background_during_dialog", Kind::Permission),
    ] {
        let mut replay = Replay::new();
        let mut saw_wait = false;
        for row in fixture(case) {
            let event = row["hook_event_name"].as_str().unwrap().to_owned();
            replay.event(row);
            match event.as_str() {
                "PermissionRequest" => assert_eq!(replay.wait(), None, "{case}"),
                "Notification" => {
                    assert_eq!(replay.wait(), Some(expected), "{case}");
                    saw_wait = true;
                }
                "PostToolUse" | "Interrupt" => assert_eq!(replay.wait(), None, "{case}"),
                _ => {}
            }
        }
        assert!(saw_wait, "{case}");
    }
    let mut replay = Replay::new();
    for row in fixture("question_cancelled") {
        replay.event(row);
        assert_eq!(replay.wait(), None);
    }
}

#[test]
fn a_fast_allow_and_late_notice_cannot_raise_a_new_wait() {
    for case in ["approval_allowed_quickly", "approval_resolved_by_hook"] {
        let mut replay = Replay::new();
        for row in fixture(case) {
            let completed = row["hook_event_name"] == "PostToolUse";
            replay.event(row);
            assert_eq!(replay.wait(), None);
            if completed {
                replay.event(wait_signal());
                assert_eq!(replay.wait(), None);
                replay.event(root("UserPromptSubmit"));
                replay.event(wait_signal());
                assert_eq!(replay.wait(), None);
                replay.at += 1;
                replay.packet(wait_signal(), replay.at - 2);
                assert_eq!(replay.wait(), None);
                break;
            }
        }
        assert!(replay.news.is_empty());
    }
}

#[test]
fn concurrent_displays_do_not_erase_a_tool_or_hide_a_continuation() {
    for display_first in [false, true] {
        let mut replay = start();
        let mut pre = root("PreToolUse");
        pre["tool_use_id"] = json!("tool");
        let display = root("MessageDisplay");
        replay.at = 30;
        if display_first {
            replay.packet(display, 20);
            replay.packet(pre, 10);
        } else {
            replay.packet(pre, 20);
            replay.packet(display, 10);
        }
        replay.event(wait_signal());
        assert_eq!(replay.wait(), Some(Kind::Permission));
    }

    let mut replay = start();
    replay.at = 30;
    replay.packet(root("MessageDisplay"), 20);
    let mut stop = root("Stop");
    stop["background_count"] = json!(0);
    replay.packet(stop, 10);
    replay.tick(3_000);
    assert_eq!(replay.state(), Some(Report::Working));
    assert_finished(&replay, 0);
}

#[test]
fn overlapping_candidates_and_subagents_show_generic_attention() {
    let mut unclassified = Replay::new();
    let mut opened = root("SessionStart");
    opened["source"] = json!("startup");
    unclassified.event(opened);
    unclassified.event(wait_signal());
    assert_eq!(unclassified.wait(), Some(Kind::Confirmation));

    let mut replay = Replay::new();
    for row in fixture("parallel_approvals") {
        let notified = row["hook_event_name"] == "Notification";
        replay.event(row);
        if notified {
            break;
        }
    }
    assert_eq!(replay.wait(), Some(Kind::Confirmation));
    let mut done = root("PostToolUse");
    done["tool_use_id"] = json!("t1");
    replay.event(done);
    assert_eq!(replay.wait(), None);
    assert_eq!(replay.state(), None);

    let mut replay = start();
    let mut child = root("SubagentStart");
    child["agent_id"] = json!("a1");
    replay.event(child);
    replay.event(wait_signal());
    assert_eq!(replay.wait(), Some(Kind::Confirmation));
    let mut ended = root("SubagentStop");
    ended["agent_id"] = json!("a1");
    replay.event(ended);
    // A child stop does not tell us that the parent dialog closed.
    assert_eq!(replay.wait(), Some(Kind::Confirmation));
    let mut child_result = root("PostToolUse");
    child_result["agent_id"] = json!("a1");
    replay.event(child_result);
    assert_eq!(replay.wait(), None);
    assert_eq!(replay.state(), None);
}

#[test]
fn only_the_matching_result_clears_a_classified_wait() {
    let mut replay = Replay::new();
    for row in fixture("question_answered") {
        let notified = row["hook_event_name"] == "Notification";
        replay.event(row);
        if notified {
            break;
        }
    }
    let mut result = root("PostToolUseFailure");
    result["tool_use_id"] = json!("another-tool");
    replay.event(result.clone());
    assert_eq!(replay.wait(), Some(Kind::Question));
    result["tool_use_id"] = json!("t1");
    replay.event(result);
    assert_eq!(replay.wait(), None);
    assert!(replay.tracker.ended_wait.is_some());
}

#[test]
fn missing_signals_foreign_generations_reordering_and_exit_withdraw_claims() {
    let mut replay = Replay::new();
    for row in fixture("hooks_disabled") {
        replay.event(row);
    }
    assert_eq!(replay.state(), None);
    assert_eq!(replay.wait(), None);

    let mut replay = start();
    replay.event(wait_signal());
    let mut foreign = root("Interrupt");
    foreign["session_id"] = json!("other");
    replay.event(foreign);
    assert!(replay.wait().is_some());
    replay.at += 1;
    replay.packet(root("UserPromptSubmit"), 1);
    assert_eq!(replay.state(), None);
    assert_eq!(replay.wait(), None);

    let mut replay = Replay::new();
    for row in fixture("clear") {
        let new = row["hook_event_name"] == "SessionStart" && row["session_id"] == "s2";
        replay.event(row);
        if new {
            break;
        }
    }
    replay.event(wait_signal());
    assert_eq!(replay.wait(), None);
    assert_eq!(replay.state(), None);
    assert_finished(&replay, 0);

    for event in [
        "UserPromptSubmit",
        "Interrupt",
        "StopFailure",
        "Stop",
        "SessionEnd",
    ] {
        let mut replay = start();
        replay.event(wait_signal());
        replay.event(root(event));
        assert_eq!(replay.wait(), None, "{event}");
        assert!(replay.tracker.ended_wait.is_some(), "{event}");
    }
}

const HOURS: u64 = 4 * 60 * 60 * 1_000;

#[test]
fn open_dialogs_keep_the_same_wait_for_hours() {
    for (case, kind) in [
        ("approval_allowed", Kind::Permission),
        ("question_answered", Kind::Question),
        ("parallel_approvals", Kind::Confirmation),
    ] {
        let mut replay = Replay::new();
        for row in fixture(case) {
            replay.event(row);
            if replay.wait().is_some() {
                break;
            }
        }
        assert_eq!(replay.wait(), Some(kind));
        let before = replay.tracker.waiting.unwrap().number;
        assert_eq!(replay.tracker.ended_wait, None);
        replay.tick(HOURS);
        let (_, wait, ended) = replay
            .tracker
            .snapshot(replay.base + Duration::from_millis(replay.at));
        assert_eq!(replay.wait(), Some(kind));
        let wait = wait.unwrap();
        assert_eq!(wait.number(), before);
        assert_eq!(
            serde_json::to_value(wait).unwrap()["seconds"],
            HOURS / 1_000
        );
        assert_eq!(ended, None);
        replay.event(root("Interrupt"));
        assert_eq!(replay.wait(), None);
        assert_eq!(replay.tracker.ended_wait, Some(before));
    }
}

#[test]
fn a_settled_answer_stays_resting_for_hours_until_new_work() {
    let mut replay = Replay::new();
    for row in fixture("normal")
        .into_iter()
        .take_while(|row| row["hook_event_name"] != "Notification")
    {
        replay.event(row);
    }
    replay.tick(3_000);
    assert_eq!(replay.state(), Some(Report::Done));
    replay.tick(HOURS);
    assert_eq!(replay.state(), Some(Report::Done));
    assert_finished(&replay, 1);
    replay.event(root("UserPromptSubmit"));
    assert_eq!(replay.state(), Some(Report::Working));
}

#[test]
fn interrupt_and_api_error_remain_visible_for_hours() {
    for (case, stop, report) in [
        ("interrupt", "Interrupt", Report::Interrupted),
        ("api_error", "StopFailure", Report::Error),
    ] {
        let mut replay = Replay::new();
        for row in fixture(case) {
            let ended = row["hook_event_name"] == stop;
            replay.event(row);
            if ended {
                break;
            }
        }
        replay.tick(HOURS);
        assert_eq!(replay.state(), Some(report));
        replay.event(root("UserPromptSubmit"));
        assert_eq!(replay.state(), Some(Report::Working));
    }
}

#[test]
fn a_known_open_tool_or_subagent_stays_working_for_hours() {
    for (case, event, tools, children) in [
        ("approval_allowed", "PreToolUse", 1, 0),
        ("subagent", "PostToolUse", 0, 1),
    ] {
        let mut replay = Replay::new();
        for row in fixture(case) {
            let opened = row["hook_event_name"] == event;
            replay.event(row);
            if opened {
                break;
            }
        }
        assert_eq!(replay.tracker.tools.len(), tools, "{case}");
        assert_eq!(replay.tracker.children.len(), children, "{case}");
        replay.tick(HOURS);
        assert_eq!(replay.state(), Some(Report::Working), "{case}");
    }
}

#[test]
fn silent_work_without_a_tool_or_subagent_is_quiet_until_processing_resumes() {
    let mut replay = start();
    replay.tick(QUIET.as_millis() as u64 - 1);
    assert_eq!(replay.state(), Some(Report::Working));
    replay.tick(1);
    assert_eq!(replay.state(), Some(Report::Quiet));
    replay.tick(HOURS);
    assert_eq!(replay.state(), Some(Report::Quiet));
    assert_finished(&replay, 0);
    replay.event(root("MessageDisplay"));
    assert_eq!(replay.state(), Some(Report::Working));
}

#[test]
fn real_background_shell_reaches_idle_then_completion_starts_a_new_turn() {
    let mut replay = Replay::new();
    let mut heard_idle = false;
    let mut resumed = false;
    for row in fixture("background_shell_idle") {
        let event = row["hook_event_name"].as_str().unwrap().to_owned();
        if event == "SessionEnd" {
            break;
        }
        let background = row["background_count"].as_u64();
        replay.event(row.clone());
        match event.as_str() {
            "Stop" if background == Some(1) => {
                replay.tick(59_000);
                assert_eq!(replay.state(), Some(Report::Working));
                assert_finished(&replay, 0);
            }
            "Notification" => {
                assert_eq!(row["notification_type"], "idle_prompt");
                assert_eq!(replay.state(), Some(Report::Done));
                assert_finished(&replay, 1);
                replay.at += 1;
                replay.packet(row, replay.at + 1);
                assert_finished(&replay, 1);
                heard_idle = true;
            }
            "UserPromptSubmit" if heard_idle => {
                assert_eq!(replay.state(), Some(Report::Working));
                assert_finished(&replay, 1);
                resumed = true;
            }
            "Stop" if background == Some(0) => {
                replay.tick(3_000);
                assert_eq!(replay.state(), Some(Report::Done));
                assert_finished(&replay, 2);
            }
            _ => {}
        }
    }
    assert!(heard_idle && resumed);
    assert_finished(&replay, 2);
    replay.tick(HOURS);
    assert_eq!(replay.state(), Some(Report::Done));
    assert_finished(&replay, 2);
}

#[test]
fn background_idle_requires_the_same_root_and_no_new_processing_or_open_tool() {
    let mut stop = root("Stop");
    stop["background_count"] = json!(1);
    let mut idle = root("Notification");
    idle["notification_type"] = json!("idle_prompt");
    let mut pre = root("PreToolUse");
    pre["tool_use_id"] = json!("open-tool");
    for before in [false, true] {
        let mut replay = start();
        if before {
            replay.event(pre.clone());
        }
        replay.event(stop.clone());
        if !before {
            replay.event(pre.clone());
        }
        replay.event(idle.clone());
        assert_eq!(replay.state(), Some(Report::Working));
        assert_finished(&replay, 0);
    }

    let mut replay = start();
    replay.event(stop.clone());
    let mut foreign = idle.clone();
    foreign["session_id"] = json!("other");
    replay.event(foreign);
    let mut child = idle.clone();
    child["agent_id"] = json!("child");
    replay.event(child);
    assert_eq!(replay.state(), Some(Report::Working));
    assert_finished(&replay, 0);
    replay.event(root("MessageDisplay"));
    replay.event(idle.clone());
    assert_eq!(replay.state(), Some(Report::Working));
    assert_finished(&replay, 0);

    let mut replay = start();
    replay.event(stop);
    replay.event(root("SessionEnd"));
    replay.event(idle);
    assert_eq!(replay.state(), None);
    assert_finished(&replay, 0);
}

#[test]
fn wire_payload_keeps_only_event_metadata() {
    let record = std::env::temp_dir().join("s1.jsonl");
    let hook: Hook = serde_json::from_value(json!({
        "hook_event_name":"PreToolUse", "session_id":"s1", "tool_use_id":"t1",
        "tool_name":"AskUserQuestion", "tool_input":{"command":"private-command"},
        "prompt":"private-prompt", "response":"private-response", "cwd":"/private-path",
        "transcript_path":record
    }))
    .unwrap();
    let bytes = serde_json::to_string(&hook.signal().unwrap()).unwrap();
    // The one path that goes to the app, over its own socket, to read usage numbers.
    assert!(bytes.contains(&format!("\"record\":{}", json!(record))));
    assert!(!bytes.contains("private"));
    assert!(!bytes.contains("AskUserQuestion"));
    assert!(bytes.contains("\"question\":true"));
    assert!(bytes.contains("\"tool\":\"t1\""));
}

#[test]
fn launch_settings_are_private_and_observe_without_overriding_user_settings() {
    let mut command = CommandBuilder::new("/bin/false");
    let mut case = ConversationReplay::new(false);
    let mut activity = Activity::attach(
        &mut command,
        None,
        case.replay.tracker.observation.take().unwrap(),
    )
    .unwrap();
    let settings_path = std::path::Path::new(&command.get_argv()[2]);
    let folder = settings_path.parent().unwrap();
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&folder.metadata().unwrap().permissions()) & 0o777,
        0o700
    );
    let settings: Value =
        serde_json::from_slice(&std::fs::read(folder.join("settings.json")).unwrap()).unwrap();
    assert_eq!(settings.as_object().unwrap().len(), 1);
    assert_eq!(
        settings["hooks"].as_object().unwrap().len(),
        Event::HOOKS.len()
    );
    assert!(settings["hooks"]["PermissionRequest"].is_null());
    assert_eq!(
        settings["hooks"]["Notification"][0]["hooks"][0]["timeout"],
        1
    );
    activity.finish().unwrap().join().unwrap();
}

#[test]
fn an_api_failure_and_an_interrupt_clear_completion_with_distinct_reports() {
    for (case, report) in [
        ("api_error", Report::Error),
        ("interrupt", Report::Interrupted),
    ] {
        let mut replay = Replay::new();
        for row in fixture(case) {
            let failure =
                row["hook_event_name"] == "StopFailure" || row["hook_event_name"] == "Interrupt";
            replay.event(row);
            if failure {
                break;
            }
        }
        replay.tick(3_000);
        assert_eq!(replay.state(), Some(report));
        assert_finished(&replay, 0);
    }
}

#[test]
fn a_child_exit_does_not_hide_an_open_root_permission() {
    let mut replay = start();
    replay.event(json!({"hook_event_name":"SubagentStart","session_id":"s1","agent_id":"child"}));
    replay.event(json!({"hook_event_name":"PreToolUse","session_id":"s1","tool_use_id":"root"}));
    replay.event(json!({"hook_event_name":"SubagentStop","session_id":"s1","agent_id":"child"}));
    replay.event(wait_signal());
    assert_eq!(replay.wait(), Some(Kind::Permission));
}

#[test]
fn a_rejected_idle_task_is_no_longer_working() {
    let mut replay = task_replay();
    begin_task(&mut replay);
    replay.tick(60_000);
    replay.event(json!({"hook_event_name":"Notification","session_id":"s1","notification_type":"idle_prompt","prompt_id":TASK_PROMPT}));
    assert_eq!(replay.state(), None);
    assert!(replay.task().unconfirmed);
    assert_finished(&replay, 0);
}

#[test]
fn matching_final_after_stop_saves_the_conversation_and_settles() {
    for resume in [false, true] {
        for order in ["stop-first", "display-first", "older-display"] {
            let mut case = ConversationReplay::new(resume);
            let source = if resume {
                json!({"source":"fork","seconds_since_last_response":1})
            } else {
                json!({"source":"startup"})
            };
            case.event("SessionStart", FORKED, source);
            case.event("UserPromptSubmit", FORKED, json!({"prompt_id":TASK_PROMPT}));
            let stop = json!({"hook_event_name":"Stop","session_id":FORKED,"background_tasks":[],"prompt_id":TASK_PROMPT});
            let display = json!({"hook_event_name":"MessageDisplay","session_id":FORKED,"final":true,"prompt_id":TASK_PROMPT});
            case.replay.at = 20;
            match order {
                "display-first" => {
                    case.replay.packet(display, 12);
                    case.replay.packet(stop, 11);
                }
                _ => {
                    case.replay.packet(stop, 11);
                    case.replay
                        .packet(display, if order == "older-display" { 10 } else { 12 });
                }
            }
            case.replay.tick(3_000);
            assert_eq!(case.saved().as_deref(), Some(FORKED), "{order}");
            assert_eq!(case.replay.state(), Some(Report::Done), "{order}");
            assert_finished(&case.replay, 1);
        }
    }
}

#[cfg(unix)]
#[test]
fn a_confirmed_task_survives_quit_before_any_frontend_poll() {
    use crate::{agent, task, workspace::tests::Fixture, Office};
    use std::{fs, os::unix::fs::PermissionsExt};
    let fixture = Fixture::new(true);
    let room = fixture.register();
    let workspace = fixture.workspace();
    let tree = workspace.resolve(&room.id).unwrap();
    agent::select(&workspace, &tree, agent::Agent::ClaudeCode).unwrap();
    let bin = fixture.dir.path().join("test-bin");
    fs::create_dir(&bin).unwrap();
    let cli = bin.join("claude");
    fs::write(
        &cli,
        b"#!/bin/sh\nprintf '%s\\n' \"$2\" \"$4\" > launch.tmp && /bin/mv launch.tmp launch\nread -r line\n",
    )
    .unwrap();
    fs::set_permissions(cli, fs::Permissions::from_mode(0o700)).unwrap();
    agent::TEST_PATHS.set(Some(vec![bin]));
    let office = Office::default();
    let assignment =
        serde_json::from_value(json!({"kind":"new","id":ORIGINAL,"text":"fixture"})).unwrap();
    office
        .start_assignment(
            &workspace,
            tree.clone(),
            assignment,
            None,
            false,
            (80, 24),
            Some(agent::Agent::ClaudeCode),
        )
        .unwrap();
    let setup_deadline = Instant::now() + Duration::from_secs(30);
    let launch = loop {
        if let Ok(data) = fs::read_to_string(tree.path.join("launch")) {
            break data;
        }
        assert!(Instant::now() < setup_deadline, "fake Claude did not start");
        thread::sleep(Duration::from_millis(10));
    };
    let (session, settings) = launch.trim().split_once('\n').unwrap();
    let socket = Path::new(settings).with_file_name("s");
    for (index, fields) in [
        json!({"hook_event_name":"SessionStart","source":"startup","cwd":tree.path}),
        json!({"hook_event_name":"UserPromptSubmit","prompt":"fixture"}),
        json!({"hook_event_name":"MessageDisplay","final":true}),
    ]
    .into_iter()
    .enumerate()
    {
        let mut row = fields;
        row["session_id"] = json!(session);
        row["prompt_id"] = json!(TASK_PROMPT);
        let hook: Hook = serde_json::from_value(row).unwrap();
        let packet = Packet {
            stamp: index as u64 + 1,
            signal: hook.signal_for(Some(&task_fingerprint("fixture"))),
        };
        assert!(signal_pipe::send(
            &socket,
            &serde_json::to_vec(&packet).unwrap()
        ));
    }
    office.stop_terminals();
    let saved = task::Assignments::default().list(workspace.data()).unwrap();
    assert!(
        saved.is_empty(),
        "confirmed task remained after clean shutdown"
    );
}

#[test]
fn only_the_main_conversations_own_record_is_learned() {
    let folder = tempfile::tempdir().unwrap();
    let named = |id: &str| folder.path().join(format!("{id}.jsonl"));
    let mut case = ConversationReplay::new(false);
    let meter = case.replay.tracker.meter.clone();
    case.event(
        "SessionStart",
        FORKED,
        json!({"source":"startup", "transcript_path":named(ORIGINAL)}),
    );
    assert_eq!(meter.record(), None);
    case.event(
        "UserPromptSubmit",
        FORKED,
        json!({"transcript_path":named(FORKED)}),
    );
    assert_eq!(meter.record(), Some(named(FORKED)));
    for (id, fields) in [
        (OTHER, json!({"transcript_path":named(OTHER)})),
        (
            FORKED,
            json!({"agent_id":"helper", "transcript_path":folder.path().join("x").join(format!("{FORKED}.jsonl"))}),
        ),
    ] {
        case.event("PreToolUse", id, fields);
        assert_eq!(meter.record(), Some(named(FORKED)));
    }
    case.event("SessionEnd", FORKED, json!({"reason":"clear"}));
    assert_eq!(meter.record(), None);
    case.event(
        "SessionStart",
        OTHER,
        json!({"source":"clear", "transcript_path":named(OTHER)}),
    );
    assert_eq!(meter.record(), Some(named(OTHER)));
}

#[test]
fn a_path_too_long_for_a_message_is_left_out_of_it() {
    let hook = json!({"hook_event_name":"Stop", "session_id":ORIGINAL,
        "transcript_path":std::env::temp_dir()
            .join("x".repeat(PACKET_LIMIT))
            .join(format!("{ORIGINAL}.jsonl"))});
    let mut packet = Packet {
        stamp: 1,
        signal: serde_json::from_value::<Hook>(hook).unwrap().signal(),
    };
    assert!(packet.signal.as_ref().unwrap().record.is_some());
    let bytes = packet.bytes().unwrap();
    assert!(bytes.len() < PACKET_LIMIT);
    let sent: Packet = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(sent.signal.unwrap().record, None);
}
