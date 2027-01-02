use super::*;
use serde_json::{json, Value};
use std::{fs, io::Write};

const ID: &str = "01980f8f-9670-7baf-833a-e0f4ee9a79ef";
const OTHER: &str = "01980f8f-9670-7baf-833a-e0f4ee9a79ee";

fn text(lines: &[Value]) -> String {
    lines.iter().map(|line| format!("{line}\n")).collect()
}

fn append(path: &Path, text: &str) {
    let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
    file.write_all(text.as_bytes()).unwrap();
}

fn meta(id: &str) -> Value {
    json!({"type":"session_meta","payload":{"id":id,"cwd":"/fixture"}})
}

fn total(input: u64, cached: u64, output: u64) -> Value {
    json!({"timestamp":"t","type":"event_msg","payload":{"type":"token_count","info":{
        "total_token_usage":{"input_tokens":input,"cached_input_tokens":cached,
            "cache_write_input_tokens":7,"output_tokens":output,
            "reasoning_output_tokens":3,"total_tokens":input + output},
        "last_token_usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}},
        "rate_limits":null}})
}

fn said(id: &str, [input, written, read, output]: [u64; 4]) -> Value {
    json!({"type":"assistant","isSidechain":false,"sessionId":ID,"message":{
        "id":id,"role":"assistant","content":[{"type":"text","text":"fixture"}],
        "usage":{"input_tokens":input,"cache_creation_input_tokens":written,
            "cache_read_input_tokens":read,"output_tokens":output}}})
}

fn meter(tool: Tool, path: &Path) -> Meter {
    let meter = Meter::new(tool);
    meter.follow(ID, path.to_str());
    meter
}

#[test]
fn codex_takes_the_last_running_total() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("rollout.jsonl");
    fs::write(&path, text(&[meta(ID), total(100, 50, 10)])).unwrap();
    let meter = meter(Tool::Codex, &path);
    assert_eq!(meter.used(), Some(50 + 10 + 5));
    append(
        &path,
        &text(&[
            total(1000, 600, 40),
            json!({"type":"event_msg","payload":{"type":"token_count","info":null}}),
            json!({"type":"response_item","payload":{"type":"message","content":[]}}),
        ]),
    );
    assert_eq!(meter.used(), Some(400 + 40 + 60));
}

#[test]
fn claude_counts_each_message_once_by_its_last_line() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join(format!("{ID}.jsonl"));
    let mut side = said("side", [9000, 0, 0, 0]);
    side["isSidechain"] = json!(true);
    fs::write(
        &path,
        text(&[
            json!({"type":"user","message":{"role":"user","content":"fixture"}}),
            said("one", [10, 20, 100, 1]),
            said("one", [10, 20, 100, 1]),
            json!({"type":"user","message":{"role":"user","content":[]}}),
            said("one", [10, 20, 100, 5]),
            side,
            said("two", [1, 2, 55, 3]),
        ]),
    )
    .unwrap();
    let meter = meter(Tool::ClaudeCode, &path);
    assert_eq!(meter.used(), Some(35 + 6 + 15));
    // The same message again in a later reading.
    append(&path, &text(&[said("two", [1, 2, 55, 3])]));
    assert_eq!(meter.used(), Some(35 + 6 + 15));
}

#[test]
fn an_unfinished_line_waits_and_a_grown_file_is_read_onward() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join(format!("{ID}.jsonl"));
    let second = said("two", [200, 0, 0, 0]).to_string();
    let (start, rest) = second.split_at(30);
    fs::write(&path, text(&[said("one", [100, 0, 0, 0])]) + start).unwrap();
    let meter = meter(Tool::ClaudeCode, &path);
    assert_eq!(meter.used(), Some(100));
    append(&path, rest);
    assert_eq!(meter.used(), Some(100));
    append(&path, "\n");
    assert_eq!(meter.used(), Some(300));

    // What was read is not read again: a changed byte in the middle goes unseen.
    let filler = json!({"type":"user","message":{"content":"x".repeat(9000)}});
    append(
        &path,
        &text(&[filler.clone(), said("three", [1, 0, 0, 0]), filler]),
    );
    assert_eq!(meter.used(), Some(301));
    let changed = fs::read_to_string(&path)
        .unwrap()
        .replace("\"input_tokens\":1,", "\"input_tokens\":9,");
    fs::write(&path, changed).unwrap();
    assert_eq!(meter.used(), Some(301));
}

#[test]
fn a_shorter_or_replaced_file_is_read_anew() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join(format!("{ID}.jsonl"));
    fs::write(
        &path,
        text(&[said("one", [100, 0, 0, 0]), said("two", [50, 0, 0, 0])]),
    )
    .unwrap();
    let meter = meter(Tool::ClaudeCode, &path);
    assert_eq!(meter.used(), Some(150));
    fs::write(&path, text(&[said("one", [7, 0, 0, 0])])).unwrap();
    assert_eq!(meter.used(), Some(7));
    // Longer than before, and put in the old one's place.
    let next = folder.path().join("next");
    fs::write(
        &next,
        text(&[said("six", [8, 0, 0, 0]), said("ten", [9, 0, 0, 0])]),
    )
    .unwrap();
    fs::rename(next, &path).unwrap();
    assert_eq!(meter.used(), Some(17));
}

#[test]
fn a_record_of_another_conversation_is_refused() {
    let folder = tempfile::tempdir().unwrap();
    let rollout = folder.path().join("rollout.jsonl");
    fs::write(&rollout, text(&[meta(OTHER), total(100, 0, 1)])).unwrap();
    assert_eq!(meter(Tool::Codex, &rollout).used(), None);

    let path = folder.path().join(format!("{OTHER}.jsonl"));
    fs::write(&path, text(&[said("one", [100, 0, 0, 0])])).unwrap();
    assert_eq!(meter(Tool::ClaudeCode, &path).used(), None);

    // A new conversation forgets the record of the one before.
    let meter = Meter::new(Tool::ClaudeCode);
    meter.follow(OTHER, path.to_str());
    assert_eq!(meter.used(), Some(100));
    meter.follow(OTHER, None);
    assert_eq!(meter.used(), Some(100));
    meter.follow(ID, None);
    assert_eq!(meter.used(), None);
}

#[test]
fn a_very_long_line_still_says_its_usage() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join(format!("{ID}.jsonl"));
    let mut long = said("one", [100, 0, 0, 0]);
    long["message"]["content"] = json!("x".repeat(3 * LINE as usize));
    let long = long.to_string();
    fs::write(&path, &long).unwrap();
    let meter = meter(Tool::ClaudeCode, &path);
    assert_eq!(meter.used(), Some(0));
    append(&path, &format!("\n{}", text(&[said("two", [1, 0, 0, 0])])));
    assert_eq!(meter.used(), Some(101));
}

/// `cargo test --release -- --ignored --nocapture tokens::` prints the two times.
#[test]
#[ignore = "a measurement"]
fn time_of_a_first_and_a_later_reading_of_50_mb() {
    let folder = tempfile::tempdir().unwrap();
    for tool in [Tool::ClaudeCode, Tool::Codex] {
        let path = folder.path().join(format!("{ID}.jsonl"));
        let mut record = text(&[meta(ID)]);
        let mut number = 0;
        while record.len() < 50 * 1024 * 1024 {
            number += 1;
            let mut line = said(&number.to_string(), [10, 20, 100, 5]);
            line["message"]["content"] = json!("x".repeat(2000));
            record += &text(&[line, total(number, 0, number)]);
        }
        fs::write(&path, record).unwrap();
        let meter = meter(tool, &path);
        let began = std::time::Instant::now();
        assert!(meter.used().is_some());
        let first = began.elapsed();
        append(&path, &text(&[said("more", [1, 1, 1, 1]), total(1, 0, 1)]));
        let began = std::time::Instant::now();
        assert!(meter.used().is_some());
        println!("{tool:?}: first {first:?}, later {:?}", began.elapsed());
    }
}
