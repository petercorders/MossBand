use super::*;
use serde_json::{json, Value};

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
                signal: hook.signal(),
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
    assert_ne!(replay.state(), Some(Report::Done));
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

    let mut replay = start();
    replay.event(wait_signal());
    replay.tick(LEASE.as_millis() as u64);
    assert_eq!(replay.wait(), None);
    assert_eq!(replay.state(), None);
}

#[test]
fn wire_payload_keeps_only_event_metadata() {
    let hook: Hook = serde_json::from_value(json!({
        "hook_event_name":"PreToolUse", "session_id":"s1", "tool_use_id":"t1",
        "tool_name":"AskUserQuestion", "tool_input":{"command":"private-command"},
        "prompt":"private-prompt", "response":"private-response", "cwd":"/private-path",
        "transcript_path":"/private-transcript"
    }))
    .unwrap();
    let bytes = serde_json::to_string(&hook.signal().unwrap()).unwrap();
    assert!(!bytes.contains("private"));
    assert!(!bytes.contains("AskUserQuestion"));
    assert!(bytes.contains("\"question\":true"));
    assert!(bytes.contains("\"tool\":\"t1\""));
}

#[test]
fn launch_settings_are_private_and_observe_without_overriding_user_settings() {
    let mut command = CommandBuilder::new("/bin/false");
    let activity = Activity::attach(&mut command, None).unwrap();
    let folder = activity._folder.path();
    assert_eq!(
        folder.metadata().unwrap().permissions().mode() & 0o777,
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
