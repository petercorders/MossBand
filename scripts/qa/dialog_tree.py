"""Counts on the real macOS app how often a dialog that opened is missing from the accessibility tree.

  python3 scripts/qa/dialog_tree.py <Mossband.app built with background-window.patch> <new empty folder> [starts, default 40]

Every start is a new app with its own home folder and a throwaway repository, four at a time. It opens the
project list and reads the tree through `orca computer` four times within three seconds. The first reading
may come before the dialog is in the tree. A tree that is still empty after that is the defect: it stays so.
Before src/modal.ts about one start in four failed. Leave the build following the language of macOS: it reads Korean.
"""
import collections, json, os, pathlib, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

sys.dont_write_bytecode = True
from perf_native import fixture

app, root = (pathlib.Path(arg).resolve() for arg in sys.argv[1:3])
starts = int(sys.argv[3]) if len(sys.argv) > 3 else 40
root.mkdir(parents=True, exist_ok=True)
assert not any(root.iterdir()), f"{root} is not empty"


def look(pid):
    done = subprocess.run(["orca", "computer", "get-app-state", "--app", f"pid:{pid}", "--json", "--no-screenshot"],
                          capture_output=True, text=True)
    if done.returncode:
        return "unread"
    tree = json.loads(done.stdout)["result"]["snapshot"]["treeText"]
    if "등록 해제" in tree:
        return "dialog"
    # The page without a dialog has this button: then the dialog did not open.
    return "closed" if "프로젝트 등록" in tree else "empty" if "HTML content" in tree else "no page"


def start(number):
    folder = root / str(number)
    folder.mkdir()
    fixture(folder, "L0")
    env = {"HOME": str(folder / "home"), "PATH": "/usr/bin:/bin", "LANG": "ko_KR.UTF-8", "TMPDIR": os.environ["TMPDIR"]}
    # Every start ends in a kill, and macOS would ask at the next one whether to reopen the windows.
    running = subprocess.Popen([app / "Contents/MacOS/agent-office", "-ApplePersistenceIgnoreState", "YES",
                                "-AppleLanguages", "(ko)"], env=env,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        # Read while the page still loads, as VoiceOver does when it is on. Read later, the tree is empty less often.
        end = time.time() + 15
        while look(running.pid) != "closed":
            assert time.time() < end, "the page did not come up"
        (folder / "home/open-projects").touch()
        seen = []
        for wait in (1, .7, .7, .7):
            time.sleep(wait)
            seen.append(look(running.pid))
        return " ".join(seen)
    finally:
        running.kill()
        running.wait()


with ThreadPoolExecutor(4) as pool:
    found = collections.Counter(pool.map(start, range(starts)))
for seen, count in found.most_common():
    print(count, seen)
missing = sum(count for seen, count in found.items() if "empty" in seen.split()[1:])
unclear = sum(count for seen, count in found.items() if not {"dialog", "empty"} & set(seen.split()[1:]))
print(f"{missing} of {starts} dialogs were missing from the tree, {unclear} could not be judged")
sys.exit(bool(missing or unclear))
