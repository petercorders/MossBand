"""Puts old or broken quit behaviour back, one at a time, and expects tests/e2e/quit.mjs to fail.

  MOSSBAND_PLAYWRIGHT=... python3 scripts/qa/quit_mutants.py <new empty folder>
"""
import subprocess, sys
from concurrent.futures import ThreadPoolExecutor

sys.dont_write_bytecode = True
from mutation import copy, empty_folder, replace, root, screens, web

out = empty_folder(sys.argv[1])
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
    if isinstance(change, str):
        folder.mkdir()
        archive = subprocess.run(["git", "archive", change, *web], cwd=root, capture_output=True, check=True).stdout
        subprocess.run(["tar", "-x", "-C", folder], input=archive, check=True)
        (folder / "node_modules").symlink_to(root / "node_modules")
    else:
        copy(folder, web)
    if isinstance(change, tuple):
        replace(folder, *change, name)
    return name, screens(folder, "quit")


wrong = 0
with ThreadPoolExecutor(3) as pool:
    for name, failures in pool.map(run, mutants.items()):
        right = bool(failures) != (name == "unchanged")
        wrong += not right
        print("ok  " if right else "WRONG", name, "->", ", ".join(failures) or "all passed", flush=True)
sys.exit(bool(wrong))
