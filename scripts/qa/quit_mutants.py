"""Puts old or broken quit behaviour back, one at a time, and expects tests/e2e/quit.mjs to fail.

  MOSSBAND_PLAYWRIGHT=... python3 scripts/qa/quit_mutants.py <new empty folder>
"""
import subprocess, sys
from concurrent.futures import ThreadPoolExecutor

sys.dont_write_bytecode = True
from mutation import copy, empty_folder, replace, root, screens, web

out = empty_folder(sys.argv[1])
close = """      this.dialog.addEventListener("close", () => {
        if (this.dialog.open) return;"""
mutants = {
    "unchanged": None,
    "release 336238c": "336238c",
    "asks about files only": ("src/main.ts", "editor ? editor.beforeQuit(() => quit.confirm()) : quit.confirm()",
                              "editor ? editor.beforeQuit(async () => true) : Promise.resolve(true)"),
    "sessions before the file": ("src/editor.ts", """if (this.dirty && !(await this.confirmLeave((path) => t.leaveQuit(path)))) return false;
      return await proceed();""", """if (!(await proceed())) return false;
      return !this.dirty || await this.confirmLeave((path) => t.leaveQuit(path));"""),
    "ignores a new session": ("src/quit.ts", "if (await this.approve(shown.map(({ id }) => id)).catch(() => false)) return finish(true);",
                              "await this.approve(shown.map(({ id }) => id)).catch(() => false); if (shown) return finish(true);"),
    "text does not follow": ("src/quit.ts", "          if (!sending) await this.follow();\n", ""),
    "stacks questions": ("src/quit.ts", "if (this.asking) return false;", ""),
    "answers on the close event": ("src/quit.ts", 'this.stay.addEventListener("click", () => finish(false), { signal });', ""),
    "late close event ends the next question": ("src/quit.ts", close, close.replace("\n        if (this.dialog.open) return;", "")),
    "buttons stay live": ("src/quit.ts", "sending = this.agree.disabled = this.stay.disabled = value;", "sending = value;"),
    "Escape closes while agreeing": ("src/quit.ts", "if (!sending) finish(false);", "finish(false);"),
    "a cancel closes while agreeing": ("src/quit.ts", "if (sending) event.preventDefault(); else finish(false);", "if (!sending) finish(false);"),
    "the editor leaves Escape to the browser": ("src/editor.ts", 'event.key === "Escape" && !event.isComposing', 'event.key === "" && !event.isComposing'),
    "a save drops the focus out of the editor": ("src/editor.ts", "if (held instanceof HTMLButtonElement && held.disabled && this.dialog.contains(held)) this.dialog.focus();", ""),
    "refusal leaves it closed": ("src/quit.ts", "if (!this.dialog.open) openModal(this.dialog, \"alertdialog\");", ""),
    "forced close stays closed": ("src/quit.ts", "if (sending) openModal(this.dialog, \"alertdialog\"); else finish(false);", "finish(false);"),
    "keeps the approval": ("src/main.ts", 'await invoke("quit_cancel");', ""),
    "the window library closes": ("src/main.ts", """      await getCurrentWindow().destroy();
    } catch {""", """      await Promise.resolve();
    } catch {"""),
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
