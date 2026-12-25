"""Puts old or broken quit behaviour back, one at a time, and expects tests/e2e/quit.mjs to fail.

  MOSSBAND_PLAYWRIGHT=... python3 scripts/qa/quit_mutants.py <new empty folder>
"""
import os, pathlib, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

root = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1]).resolve()
assert not any(out.iterdir()), f"{out} is not empty"
web = ["src", "index.html", "package.json", "tsconfig.json", "vite.config.ts"]
close = 'this.dialog.addEventListener("close", () => { if (!this.dialog.open) finish(false); }, { signal });'
mutants = {
    "unchanged": None,
    "release 336238c": "336238c",
    "asks about files only": ("src/main.ts", "editor ? editor.beforeQuit(() => quit.confirm()) : quit.confirm()",
                              "editor ? editor.beforeQuit(async () => true) : Promise.resolve(true)"),
    "sessions before the file": ("src/editor.ts", """if (this.dirty && !(await this.confirmLeave("앱 종료"))) return false;
      return await proceed();""", """if (!(await proceed())) return false;
      return !this.dirty || await this.confirmLeave("앱 종료");"""),
    "ignores a new session": ("src/quit.ts", "if (!shown || await this.approve(shown.map(({ id }) => id)).catch(() => false)) finish(true);",
                              "await this.approve(shown?.map(({ id }) => id) ?? []).catch(() => false); if (shown || !shown) finish(true);"),
    "text does not follow": ("src/quit.ts", "          await this.follow();\n          if (!signal", "          if (!signal"),
    "stacks questions": ("src/quit.ts", "if (this.asking) return false;", ""),
    "answers on the close event": ("src/quit.ts", 'this.stay.addEventListener("click", () => finish(false), { signal });', ""),
    "late close event ends the next question": ("src/quit.ts", close, 'this.dialog.addEventListener("close", () => finish(false), { signal });'),
    "app never hears of unsaved text": ("src/editor.ts", 'void invoke("quit_unsaved"', 'void (async (..._: unknown[]) => {})("quit_unsaved"'),
}


def run(item):
    name, change = item
    folder = out / name.replace(" ", "-")
    folder.mkdir()
    if isinstance(change, str):
        archive = subprocess.run(["git", "archive", change, *web], cwd=root, capture_output=True, check=True).stdout
        subprocess.run(["tar", "-x", "-C", folder], input=archive, check=True)
    else:
        for entry in web:
            (shutil.copytree if (root / entry).is_dir() else shutil.copy)(root / entry, folder / entry)
    if isinstance(change, tuple):
        path, old, new = change
        text = (folder / path).read_text()
        assert text.count(old) == 1, (name, text.count(old))
        (folder / path).write_text(text.replace(old, new))
    os.symlink(root / "node_modules", folder / "node_modules")
    subprocess.run(["node_modules/.bin/vite", "build"], cwd=folder, capture_output=True, check=True)
    names = [line.split("function ")[1].split("(")[0] for line in (root / "tests/e2e/quit.mjs").read_text().splitlines()
             if line.startswith("export async function")]
    done = subprocess.run(["node", "tests/e2e/run.mjs", *names], cwd=root, capture_output=True, text=True, timeout=170,
                          env={**os.environ, "MOSSBAND_DIST": str(folder / "dist"), "MOSSBAND_SHOTS": str(folder / "shots")})
    results = [line.split() for line in done.stdout.splitlines() if line.startswith(("ok ", "FAIL "))]
    assert len(results) == len(names), (name, done.stdout, done.stderr)
    return name, [words[1] for words in results if words[0] == "FAIL"]


wrong = 0
with ThreadPoolExecutor(3) as pool:
    for name, failures in pool.map(run, mutants.items()):
        right = bool(failures) != (name == "unchanged")
        wrong += not right
        print("ok  " if right else "WRONG", name, "->", ", ".join(failures) or "all passed", flush=True)
sys.exit(bool(wrong))
