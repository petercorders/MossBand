"""Checks on a real macOS build that quitting never ends a session or drops an edit unasked, that a page
that loads again finds its session, and that taking a project off the list leaves its files alone.

  python3 scripts/qa/quit_native.py <Mossband.app built with background-window.patch> <new empty folder> [scenario ...]

It drives the window through `orca computer`, behind other windows. The app gets its own home folder,
a throwaway repository and scripts/qa/codex, so no real project, setting or account is touched.
"""
import hashlib, json, os, pathlib, re, shutil, signal, subprocess, sys, time

app, root = (pathlib.Path(arg).resolve() for arg in sys.argv[1:3])
here = pathlib.Path(__file__).resolve().parent
assert not any(root.iterdir()), f"{root} is not empty"
repo, home, tools, shots = (root / name for name in ("이끼", "home", "bin", "shots"))
for folder in (repo, home, tools, shots):
    folder.mkdir()
shutil.copy(here / "codex", tools / "codex")
(repo / "readme.txt").write_text("fixture\n")
for args in (["init", "-q", "-b", "main"], ["add", "."],
             ["-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "Fixture"]):
    subprocess.run(["git", "-C", str(repo), *args], check=True)
git_dir = repo / ".git"
seconds, nanos = subprocess.check_output(["stat", "-f", "%FB", str(git_dir)], text=True).strip().split(".")
info = git_dir.stat()
data = home / "Library/Application Support/local.agentoffice.qa"
data.mkdir(parents=True)
(data / "projects.json").write_text(json.dumps([{
    "id": hashlib.sha256(str(git_dir).encode()).hexdigest(), "name": "이끼", "git_dir": str(git_dir),
    "identity": {"device": info.st_dev, "inode": info.st_ino, "created": int(seconds) * 10**9 + int(nanos)},
    "separate_primary": None,
}]))
running = None


def launch():
    global running
    env = {"HOME": str(home), "PATH": f"{tools}:/usr/bin:/bin", "LANG": "ko_KR.UTF-8", "TMPDIR": os.environ["TMPDIR"]}
    with open(root / "app.log", "a") as log:
        # The scenarios kill the app, and macOS would ask at the next start whether to reopen its windows.
        running = subprocess.Popen([app / "Contents/MacOS/agent-office", "-ApplePersistenceIgnoreState", "YES"], env=env, stdout=log, stderr=log)
    wait_for("이끼")


def call(*args, shot=None):
    extra = [] if shot else ["--no-screenshot"]
    done = subprocess.run(["orca", "computer", *args, "--app", f"pid:{running.pid}", "--json", *extra],
                          capture_output=True, text=True)
    if done.returncode:
        raise RuntimeError((args, done.stdout[-600:], done.stderr[-300:]))
    result = json.loads(done.stdout)["result"]
    if shot:
        shutil.copy(result["screenshot"]["path"], shots / f"{shot}.png")
    return result.get("snapshot", {}).get("treeText", "")


def wait_for(*words, gone=(), seconds=12):
    end = time.time() + seconds
    while True:
        try:
            tree = call("get-app-state")
        except RuntimeError as error:
            tree = str(error)
        if all(word in tree for word in words) and not any(word in tree for word in gone):
            return tree
        assert time.time() < end, (words, gone, tree)
        time.sleep(.3)


def element(tree, *words):
    return next((re.match(r"\s*(\d+)", line)[1] for line in tree.splitlines()
                 if re.match(r"\s*\d+ ", line) and all(word in line for word in words)), None)


def click(*words, last=False):
    """The last click closes the app, and with it the window that the tool looks at afterwards."""
    tree = wait_for(*words)
    index = element(tree, *words)
    assert index, (words, tree)
    try:
        call("click", "--element-index", index)
    except RuntimeError:
        if not last:
            raise


def dock_quit():
    """What the Dock, a logout and AppleScript send."""
    subprocess.run(["osascript", "-l", "JavaScript", "-e",
                    "ObjC.import('AppKit'); $.NSRunningApplication"
                    f".runningApplicationWithProcessIdentifier({running.pid}).terminate"], check=True, capture_output=True)


def menu_quit():
    """The item that Command-Q triggers."""
    (home / "press-quit").touch()


def close_button():
    index = element(call("get-app-state"), "close button")
    assert index, call("get-app-state")
    call("click", "--element-index", index)


def exited(seconds=8):
    try:
        running.wait(seconds)
        return True
    except subprocess.TimeoutExpired:
        return False


def sessions():
    found = subprocess.run(["pgrep", "-f", f"{tools}/codex"], capture_output=True, text=True).stdout.split()
    return [int(pid) for pid in found]


def open_panel():
    click("button", "이끼,", "선택")
    click("button", "창에서 보기")


def start_session():
    open_panel()
    click("button", "Codex 시작")
    wait_for("세션")
    end = time.time() + 8
    while not sessions():
        assert time.time() < end, call("get-app-state")
        time.sleep(.2)
    return sessions()


def nothing_running():
    launch()
    dock_quit()
    assert exited(), "it stayed open with nothing to lose"


def live_session():
    launch()
    before = start_session()
    for name, ask in (("dock", dock_quit), ("menu", menu_quit), ("close", close_button)):
        ask()
        tree = wait_for("Mossband를 종료할까요?", "세션 1개가 모두 끝납니다")
        assert not exited(.5) and sessions() == before, f"{name} ended the session unasked"
        call("get-app-state", shot=f"quit-{name}")
        call("click", "--element-index", element(tree, "button", "계속 두기"))
        wait_for(gone=("Mossband를 종료할까요?",))
        assert not exited(1) and sessions() == before, f"{name} ended the session after staying"
    # A real Escape must not reach the terminal: the line typed below would start with it, and the
    # stand-in would not take it for "ask".
    dock_quit()
    wait_for("Mossband를 종료할까요?")
    call("press-key", "--key", "Escape")
    wait_for(gone=("Mossband를 종료할까요?",))
    tree = wait_for("Terminal input")
    call("type-text", "--element-index", element(tree, "Terminal input"), "--text", "ask permission")
    call("press-key", "--key", "Return")
    wait_for("승인")
    dock_quit()
    wait_for("세션 1개가 모두 끝납니다")
    for pid in before:
        os.kill(pid, signal.SIGKILL)
    wait_for("실행 중이던 세션이 모두 끝났습니다")
    click("button", "계속 두기")
    wait_for(gone=("Mossband를 종료할까요?",))
    click("button", "시작")
    end = time.time() + 8
    while not sessions():
        assert time.time() < end, call("get-app-state")
        time.sleep(.2)
    tree = wait_for("Terminal input")
    call("type-text", "--element-index", element(tree, "Terminal input"), "--text", "ask permission")
    call("press-key", "--key", "Return")
    wait_for("승인")
    dock_quit()
    wait_for("주민 1명이 답을 기다립니다")
    call("get-app-state", shot="quit-waiting")
    click("button", "세션 끝내고 종료", last=True)
    assert exited(), "it stayed open after agreeing"
    assert not sessions(), "a session outlived the app"


def reloaded_page():
    """The page starts over: the session, what it wrote and its wait are still there, and it takes keys."""
    launch()
    before = start_session()

    def type_line(text):
        tree = wait_for("Terminal input")
        call("type-text", "--element-index", element(tree, "Terminal input"), "--text", text)
        call("press-key", "--key", "Return")

    type_line("written before")
    type_line("ask permission")
    wait_for("승인")
    call("get-app-state", shot="reload-before")
    (home / "reload-page").touch()
    wait_for("이끼", "승인", gone=("Terminal input",))
    open_panel()
    wait_for("Terminal input", "프로세스 실행 중")
    time.sleep(1)
    call("get-app-state", shot="reload-after")
    type_line("done")
    wait_for("Terminal input", gone=("승인",))
    call("get-app-state", shot="reload-typed")
    assert sessions() == before, "the session was not kept"
    dock_quit()
    wait_for("세션 1개가 모두 끝납니다")
    click("button", "세션 끝내고 종료", last=True)
    assert exited() and not sessions()


def unsaved_file():
    launch()
    open_panel()
    click("button", "파일")
    click("button", "readme.txt")
    tree = wait_for("코드 편집기")
    index = element(tree, "코드 편집기")
    call("click", "--element-index", index)
    call("type-text", "--element-index", index, "--text", "draft ")
    wait_for("수정됨")
    dock_quit()
    assert not exited(2), "the edit was dropped unasked"
    wait_for("앱 종료")
    call("get-app-state", shot="quit-unsaved")
    click("button", "취소")
    wait_for("수정됨")
    dock_quit()
    wait_for("앱 종료")
    click("button", "변경 버리기", last=True)
    assert exited(), "it stayed open after discarding"
    assert (repo / "readme.txt").read_text() == "fixture\n"


def on_disk():
    return {str(path): (path.lstat().st_mtime_ns, path.lstat().st_ino, path.is_file() and path.read_bytes())
            for path in [repo, *repo.rglob("*")]}


def unregister():
    """Last: the project is off the list afterwards."""
    launch()
    before = start_session()
    click("button", "프로젝트 관리")
    click("button", "이끼 등록 해제")
    wait_for("실행 중인 세션이 1개 있어")
    call("get-app-state", shot="unregister-blocked")
    click("button", "취소")
    for pid in before:
        os.kill(pid, signal.SIGKILL)
    click("button", "이끼 등록 해제")
    wait_for("Mossband 목록에서만 뺍니다", gone=("실행 중인 세션이 1개",))
    click("button", "취소")
    click("button", "닫기")
    # Moved away: the warning says so and leads to the same place.
    away = repo.with_name("옮긴 이끼")
    files = on_disk()
    repo.rename(away)
    click("button", "프로젝트 확인")
    wait_for("이끼 다시 등록", "저장소가 등록한 경로에 없습니다")
    call("get-app-state", shot="unregister-moved")
    away.rename(repo)
    click("button", "이끼 등록 해제")
    wait_for("Mossband 목록에서만 뺍니다")
    tree = wait_for("취소")
    lines = [line for line in tree.splitlines() if "button" in line and "등록 해제" in line and "이끼" not in line]
    call("click", "--element-index", re.match(r"\s*(\d+)", lines[-1])[1])
    wait_for("시작 전 준비", gone=("프로젝트 확인",))
    call("get-app-state", shot="unregister-done")
    assert json.loads((data / "projects.json").read_text()) == []
    assert on_disk() == files, "a file of the repository changed"
    dock_quit()
    assert exited()


failed = 0
every = {one.__name__: one for one in (nothing_running, live_session, reloaded_page, unsaved_file, unregister)}
for scenario in [every[name] for name in sys.argv[3:]] or every.values():
    try:
        scenario()
        print("ok  ", scenario.__name__, flush=True)
    except Exception as error:
        failed = 1
        print("FAIL", scenario.__name__, repr(error)[:3000], flush=True)
        if running.poll() is None:
            call("get-app-state", shot=f"failed-{scenario.__name__}")
    finally:
        if running.poll() is None:
            running.kill()
            running.wait()
        for pid in sessions():
            os.kill(pid, signal.SIGKILL)
sys.exit(failed)
