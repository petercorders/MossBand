"""Puts old or broken behaviour of activity, waiting and movement back, one line of mutants.tsv
at a time, in a copy of the sources, and expects a named test to fail.

  MOSSBAND_PLAYWRIGHT=... python3 scripts/qa/mutants.py <new empty folder> [check ...]

A line is: check, file, old text, new text, name. In the texts \\n and \\t stand for a newline and a
tab. The checks are activity and commons (node), attention, sessions, editor and terminal
(tests/e2e) and rust (cargo, offline).
"""
import os, pathlib, sys

sys.dont_write_bytecode = True
from mutation import copy, empty_folder, failures, replace, root, screens, web

out = empty_folder(sys.argv[1])
target = str(out / "cargo-target")
rows = [line.split("\t") for line in (pathlib.Path(__file__).parent / "mutants.tsv").read_text().splitlines()
        if line and not line.startswith("#")]
checks = sys.argv[2:] or list(dict.fromkeys(row[0] for row in rows))
assert set(checks) <= {row[0] for row in rows}, checks
rows = [row for row in rows if row[0] in checks]


def test(check, folder):
    if check in ("attention", "sessions", "editor", "terminal"):
        return screens(folder, check)
    if check == "rust":
        return failures(["cargo", "test", "--offline", "--locked", "--manifest-path", str(folder / "src-tauri/Cargo.toml")],
                        r"^test (\S+) \.\.\. FAILED", env={**os.environ, "CARGO_TARGET_DIR": target})
    return failures(["node", "--test", "--test-timeout=30000", "--test-reporter=tap", f"tests/{check}.test.mjs"], r"^ *not ok \d+ - (.*)$", cwd=folder)


def prepare(check, folder):
    copy(folder, web + (["src-tauri"] if check == "rust" else ["tests"]))
    # The app's build script needs a built window to exist, not a current one.
    if check == "rust":
        (folder / "dist").mkdir()
        (folder / "dist/index.html").write_text("")


wrong = 0
for check in checks:
    folder = out / check
    prepare(check, folder)
    for number, row in enumerate([None, *(row for row in rows if row[0] == check)]):
        name = row[4] if row else "unchanged"
        before = None
        try:
            if row:
                path, old, new = row[1:4]
                if old not in (folder / path).read_text():
                    old, new = (text.replace("\\n", "\n").replace("\\t", "\t") for text in (old, new))
                before = replace(folder, path, old, new, name)
            found = test(check, folder)
            verdict = "ok      " if bool(found) == bool(row) else "SURVIVED" if row else "WRONG   "
            detail = ", ".join(found) or "all passed"
        except Exception as error:  # a change that does not apply or compile is not a catch
            verdict, detail = "UNKNOWN ", str(error)[-600:]
        finally:
            if before is not None:
                (folder / row[1]).write_text(before)
        wrong += verdict != "ok      "
        print(verdict, check, name, "->", detail, flush=True)
print(f"{len(rows)} mutants, {wrong} not as expected")
sys.exit(bool(wrong))
