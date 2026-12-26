"""Puts old or broken behaviour of activity, waiting and movement back, one line of mutants.tsv
at a time, in a copy of the sources, and expects a named test to fail.

  MOSSBAND_PLAYWRIGHT=... python3 scripts/qa/mutants.py <new empty folder> [check ...]

A line is: check, file, old text, new text, name. In the texts \\n and \\t stand for a newline and a
tab. Lines that share a check and a name are one change made in several places. The checks are activity, bubble, commons, ground, text and wanderer (node), rust, nudge-rust, locks, crash, records and removal (cargo, offline) and each module of tests/e2e
by its name.
"""
import os, pathlib, sys

sys.dont_write_bytecode = True
from mutation import copy, empty_folder, failures, replace, root, screens, web

out = empty_folder(sys.argv[1])
target = os.environ.get("CARGO_TARGET_DIR", str(out / "cargo-target"))
rows = [line.split("\t") for line in (pathlib.Path(__file__).parent / "mutants.tsv").read_text().splitlines()
        if line and not line.startswith("#")]
checks = sys.argv[2:] or list(dict.fromkeys(row[0] for row in rows))
assert set(checks) <= {row[0] for row in rows}, checks
rows = [row for row in rows if row[0] in checks]
# Which tests of the app a check runs. An empty list is all of them.
rust = {"rust": [], "nudge-rust": ["nudge::tests"],
        "locks": ["starts_a_process", "a_read_misses"],
        "crash": ["a_killed_app", "goes_on_only_in_the_folder"],
        "records": ["record_file::", "public_version", "newer", "damaged", "change_of_format", "backup", "cannot_be_written", "unsaved_hook"],
        "removal": ["removal::", "is_not_removed", "while_it_is_removed", "removed_worktree", "is_forgotten"]}


def test(check, folder):
    if (root / f"tests/e2e/{check}.mjs").exists():
        return screens(folder, check)
    if check in rust:
        scope = rust[check]
        return failures(["cargo", "test", "--offline", "--locked", "--manifest-path", str(folder / "src-tauri/Cargo.toml"), "--", *scope],
                        r"^test (\S+) \.\.\. FAILED", env={**os.environ, "CARGO_TARGET_DIR": target})
    return failures(["node", "--test", "--test-timeout=30000", "--test-reporter=tap", f"tests/{check}.test.mjs"], r"^ *not ok \d+ - (.*)$", cwd=folder)


def prepare(check, folder):
    copy(folder, web + {**dict.fromkeys(rust, ["src-tauri"]), "text": ["src-tauri", "tests"]}.get(check, ["tests"]))
    # The app's build script needs a built window to exist, not a current one.
    if check in rust:
        (folder / "dist").mkdir()
        (folder / "dist/index.html").write_text("")


wrong = 0
for check in checks:
    folder = out / check
    prepare(check, folder)
    changes = {"unchanged": []}
    for row in rows:
        if row[0] == check:
            changes.setdefault(row[4], []).append(row[1:4])
    for name, places in changes.items():
        before = {}
        try:
            for path, old, new in places:
                if old not in (folder / path).read_text():
                    old, new = (text.replace("\\n", "\n").replace("\\t", "\t") for text in (old, new))
                text = replace(folder, path, old, new, name)
                before.setdefault(path, text)
            found = test(check, folder)
            verdict = "ok      " if bool(found) == bool(places) else "SURVIVED" if places else "WRONG   "
            detail = ", ".join(found) or "all passed"
        except Exception as error:  # a change that does not apply or compile is not a catch
            verdict, detail = "UNKNOWN ", str(error)[-600:]
        finally:
            for path, text in before.items():
                (folder / path).write_text(text)
        wrong += verdict != "ok      "
        print(verdict, check, name, "->", detail, flush=True)
print(f"{len({(row[0], row[4]) for row in rows})} mutants, {wrong} not as expected")
sys.exit(bool(wrong))
