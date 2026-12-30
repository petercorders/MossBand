"""Revert dispatch, persistence, receipt and screen guards in a throwaway copy.

Run this batch under heavy.sh in a new directory, after the unchanged app passes.
"""
import os
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from mutation import copy, empty_folder, failures, replace, screens, web

out = empty_folder(sys.argv[1])
source = out / "copy"
copy(source, web + ["src-tauri", "tests"])
(source / "dist").mkdir(exist_ok=True)
(source / "dist/index.html").touch()
target = os.environ.get("CARGO_TARGET_DIR", str(out / "target"))


def rust(scope):
    return failures([
        "cargo", "test", "--locked", "--offline",
        "--manifest-path", str(source / "src-tauri/Cargo.toml"), scope,
    ], r"^test (\S+) \.\.\. FAILED", env={**os.environ, "CARGO_TARGET_DIR": target})


def screen():
    return screens(source, "assignment")


cases = [
    ("trim the initial text", "src-tauri/src/codex.rs",
     '    command.arg(text);', '    command.arg(text.trim());', "assignment_is_one_exact_positional_argument"),
    ("omit the option separator", "src-tauri/src/codex.rs",
     '    command.arg("--");\n    command.arg(text);', '    command.arg(text);', "assignment_is_one_exact_positional_argument"),
    ("forget durable starting state", "src-tauri/src/task.rs",
     "                draft.stage = Stage::Starting;\n                write(data, &draft)?;",
     "                draft.stage = Stage::Starting;", "created_draft_starts_only_its_own_checkout"),
    ("allow a retired attempt to run again", "src-tauri/src/task.rs",
     "if read(data, attempt)?.is_some() {", "if read(data, attempt)?.is_some_and(|draft| draft.stage != Stage::Retired) {",
     "retrying_an_already_received_draft"),
    ("bind interrupted creation without a checkout identity", "src-tauri/src/task.rs",
     "Ok(self.checkout.as_deref() == Some(tree.checkout()?.as_str()))",
     "Ok(self.checkout.is_none() || self.checkout.as_deref() == Some(tree.checkout()?.as_str()))",
     "a_crash_after_git_keeps_the_text_without_claiming_a_checkout_identity"),
    ("accept a different turn as a receipt", "src-tauri/src/terminal/review.rs",
     "    if turn.0 != observed {", "    if observed < turn.0 {", "a_receipt_can_only_match_the_exact_first_turn"),
    ("allow a second create submission", "src/main.ts",
     "if (!base?.start || !agent || creating || createUnknown || composingCreateField || composingCreateTask() || taskIssue(text, agent))",
     "if (!base?.start || !agent || createUnknown || composingCreateField || composingCreateTask() || taskIssue(text, agent))", None),
    ("ignore composition state", "src/main.ts",
     "if (!base?.start || !agent || creating || createUnknown || composingCreateField || composingCreateTask() || taskIssue(text, agent))",
     "if (!base?.start || !agent || creating || createUnknown || composingCreateField || taskIssue(text, agent))", None),
    ("leave the retired task as the retry source", "src/terminal.ts",
     "      selection.recoveredTask = tasks.find(({ id }) => id === attempted) ?? tasks.find(({ id }) => id === source?.id);",
     "      selection.recoveredTask = source;", None),
    ("keep the recovery source after clearing the task", "src/terminal.ts",
     "    if (this.selection && !this.taskInput.value.trim()) this.selection.recoveredTask = undefined;\n",
     "", None),
    ("hide the task summary", "src/main.ts",
     "waiting ? describeWait(waiting.kind).reason : assigned ?? work.text",
     "waiting ? describeWait(waiting.kind).reason : work.text", None),
]
for scope in dict.fromkeys(scope for _, _, _, _, scope in cases):
    assert not (rust(scope) if scope else screen()), f"unchanged {scope or 'window'} failed"
failed = 0
for label, path, old, new, scope in cases:
    saved = replace(source, path, old, new, label)
    try:
        caught = rust(scope) if scope else screen()
        failed += not bool(caught)
        print("caught" if caught else "survived", label, ", ".join(caught), flush=True)
    except Exception as error:
        failed += 1
        print("unverified", label, repr(error), flush=True)
    finally:
        (source / path).write_text(saved)
sys.exit(bool(failed))
