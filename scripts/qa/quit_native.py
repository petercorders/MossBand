"""Checks on a real macOS build that quitting never ends a session or drops an edit unasked, that a page
that loads again finds its session, that taking a project off the list leaves its files alone, that a
damaged list goes back to its backup, that only a finished worktree is removed, that the list of waiting residents closes on Tab, that another language, chosen in the menu bar, changes nothing but the words, and that a second start of the
app shows the window of the first one instead of its own.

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


def entry(repo):
    """A project as the versions before formats had numbers wrote it."""
    git_dir = repo / ".git"
    seconds, nanos = subprocess.check_output(["stat", "-f", "%FB", str(git_dir)], text=True).strip().split(".")
    info = git_dir.stat()
    return {"id": hashlib.sha256(str(git_dir).encode()).hexdigest(), "name": repo.name, "git_dir": str(git_dir),
            "identity": {"device": info.st_dev, "inode": info.st_ino, "created": int(seconds) * 10**9 + int(nanos)},
            "separate_primary": None}


data = home / "Library/Application Support/local.agentoffice.qa"
data.mkdir(parents=True)
(data / "projects.json").write_text(json.dumps([entry(repo)]))
running = None
FOLLOWS = ("    *Follow macOS", "    *macOS 언어 따르기")


def spawn(language="ko", bundle=app, house=home):
    env = {"HOME": str(house), "CODEX_HOME": str(house / "codex"), "PATH": f"{tools}:/usr/bin:/bin", "LANG": "ko_KR.UTF-8", "TMPDIR": os.environ["TMPDIR"]}
    env["MOSSBAND_QA_TRASH"] = str(root / "trash")
    with open(root / "app.log", "a") as log:
        # The scenarios kill the app, and macOS would ask at the next start whether to reopen its windows.
        return subprocess.Popen([bundle / "Contents/MacOS/agent-office", "-ApplePersistenceIgnoreState", "YES",
                                 "-AppleLanguages", f"({language})"], env=env, stdout=log, stderr=log)


def launch(language="ko", first="이끼", keep=False):
    """Follows the language given as that of macOS, unless `keep` leaves what an earlier start has chosen.
    WebKit keeps that choice outside the home folder, for every run of this build on this Mac."""
    global running
    (home / "menu.txt").unlink(missing_ok=True)
    (home / "quit-steps.txt").unlink(missing_ok=True)
    # The stand-in names no conversation, so an earlier session here leaves one that cannot go on, and the
    # button to start has another name. That is what resume_native.py looks at.
    (data / "conversations.json").unlink(missing_ok=True)
    shutil.rmtree(data / "conversations-in-progress", ignore_errors=True)
    running = spawn(language)
    chosen = next(line for line in menu(seconds=20, chosen=True).splitlines() if "*" in line)
    if not keep and chosen not in FOLLOWS:
        choose_language(0)
        menu(any_of=FOLLOWS)
    wait_for(first)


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


def click(*words):
    end = time.time() + 12
    # The words may be there before the control is: starting waits until the last conversation is looked up.
    while not (index := element(tree := wait_for(*words), *words)):
        assert time.time() < end, (words, tree)
        time.sleep(.3)
    call("click", "--element-index", index)


def agree(*words):
    """The click that ends the app. The tool looks at the window afterwards and fails when that is gone. It
    also fails when the app takes too long to answer, and then the app may never have got the click."""
    for _ in range(3):
        try:
            return click(*words)
        except (RuntimeError, AssertionError) as error:
            failed = error
            end = time.time() + 3
            while time.time() < end:
                if running.poll() is not None or "approved" in steps(running):
                    return
                time.sleep(.05)
    raise failed


def check_backup():
    """The tool clicks no button whose name ends in an ellipsis: it may bring the app to the front."""
    wait_for("백업 확인")
    (home / "open-restore").touch()


def dock_quit():
    """What the Dock, a logout and AppleScript send."""
    sent = subprocess.run(["osascript", "-l", "JavaScript", "-e",
                           "ObjC.import('AppKit'); $.NSRunningApplication"
                           f".runningApplicationWithProcessIdentifier({running.pid}).terminate"],
                          check=True, capture_output=True, text=True).stdout.strip()
    assert sent == "true", f"macOS did not ask the app to quit: {sent}"


def menu_quit():
    """The item that Command-Q triggers."""
    (home / "press-quit").touch()


def close_button():
    index = element(call("get-app-state"), "close button")
    assert index, call("get-app-state")
    call("click", "--element-index", index)


def exited(seconds):
    try:
        running.wait(seconds)
        return True
    except subprocess.TimeoutExpired:
        return False


def steps(process):
    """How far this app got with quitting, and each start of its page: WebKit loads it again after a crash,
    and an open question is gone then. background-window.patch has the app write this down."""
    path = home / "quit-steps.txt"
    lines = [line.split(" ", 1) for line in path.read_text().splitlines()] if path.exists() else []
    return [name for pid, name in lines if pid == str(process.pid)]


def ends(process=None, seconds=8, expected=0):
    """Every step of quitting may take this long, so a slow app that goes on is not taken for one that has
    stopped. What fails says after which step, and whether the app went on later."""
    process = process or running
    begun, seen, told = time.time(), None, []
    while process.poll() is None:
        now = steps(process)
        if now != seen:
            told += [f"{name} at {time.time() - begun:.1f}s" for name in now[len(seen or []):]]
            seen, end = now, time.time() + seconds
        if time.time() > end:
            subprocess.run(["sample", str(process.pid), "1", "-file", str(shots / f"stopped-{process.pid}.txt")], capture_output=True)
            try:
                process.wait(20)
                how = f"slow, it ended after {time.time() - begun:.1f}s"
            except subprocess.TimeoutExpired:
                how = f"stopped, it still runs after {time.time() - begun:.1f}s"
            raise AssertionError(f"{how}. No step for {seconds}s after: {', '.join(told)}")
        time.sleep(.02)
    assert process.returncode == expected, (process.returncode, expected, steps(process))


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
    ends()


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
    tree = wait_for("터미널 입력")
    call("type-text", "--element-index", element(tree, "터미널 입력"), "--text", "ask permission")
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
    tree = wait_for("터미널 입력")
    call("type-text", "--element-index", element(tree, "터미널 입력"), "--text", "ask permission")
    call("press-key", "--key", "Return")
    wait_for("승인")
    dock_quit()
    wait_for("주민 1명이 답을 기다립니다")
    call("get-app-state", shot="quit-waiting")
    agree("button", "세션 끝내고 종료")
    ends()
    assert not sessions(), "a session outlived the app"


def reloaded_page():
    """The page starts over: the session, what it wrote and its wait are still there, and it takes keys."""
    launch()
    before = start_session()

    def type_line(text):
        tree = wait_for("터미널 입력")
        call("type-text", "--element-index", element(tree, "터미널 입력"), "--text", text)
        call("press-key", "--key", "Return")

    type_line("written before")
    type_line("ask permission")
    wait_for("승인")
    call("get-app-state", shot="reload-before")
    (home / "reload-page").touch()
    wait_for("이끼", "승인", gone=("터미널 입력",))
    open_panel()
    wait_for("터미널 입력", "프로세스 실행 중")
    time.sleep(1)
    call("get-app-state", shot="reload-after")
    type_line("done")
    wait_for("터미널 입력", gone=("승인",))
    call("get-app-state", shot="reload-typed")
    assert sessions() == before, "the session was not kept"
    dock_quit()
    wait_for("세션 1개가 모두 끝납니다")
    agree("button", "세션 끝내고 종료")
    ends()
    assert not sessions()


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
    agree("button", "변경 버리기")
    ends()
    assert (repo / "readme.txt").read_text() == "fixture\n"


def menu(*lines, seconds=8, chosen=False, any_of=()):
    """The names in the menu bar, once these are among them, or one of `any_of`, or any chosen language."""
    end = time.time() + seconds
    while True:
        names = (home / "menu.txt").read_text() if (home / "menu.txt").exists() else ""
        found = names.splitlines()
        if (all(line in found for line in lines) and (not any_of or any(line in found for line in any_of))
                and (not chosen or "*" in names)):
            return names
        assert time.time() < end, (lines, names)
        time.sleep(.2)


def choose_language(place):
    """0 follows macOS, 2 is Korean and 3 is English. 1 is the line between them."""
    (home / "press-language").write_text(str(place))


def language():
    """Follows macOS, changes from the menu bar with a session and an unsaved edit, and is kept."""
    for system, word in (("ja", "Forest village"), ("en-GB", "Forest village"), ("ko", "숲 마을")):
        launch(system, word)
        menu("  Quit Mossband" if system != "ko" else "  Mossband 종료", "    *Follow macOS" if system != "ko" else "    *macOS 언어 따르기")
        dock_quit()
        ends()
    launch("en")
    call("get-app-state", shot="language-en")
    click("button", "이끼,", "select")
    click("button", "Open session")
    click("button", "Start Codex")
    end = time.time() + 8
    while not sessions():
        assert time.time() < end, call("get-app-state")
        time.sleep(.2)
    before = sessions()
    wait_for("Terminal input", "Codex process running")
    choose_language(2)
    tree = wait_for("터미널 입력", "Codex 프로세스 실행 중", gone=("Open session", "Codex process running"))
    names = menu("    *한국어", "    English", "  Mossband 종료", "편집", "  붙여넣기")
    assert "Paste" not in names and names.count("*") == 1, names
    call("get-app-state", shot="language-ko")
    call("type-text", "--element-index", element(tree, "터미널 입력"), "--text", "ask permission")
    call("press-key", "--key", "Return")
    wait_for("승인 필요")
    assert sessions() == before, "the session was not kept"
    click("button", "파일 편집")
    click("button", "readme.txt")
    tree = wait_for("코드 편집기")
    index = element(tree, "코드 편집기")
    call("click", "--element-index", index)
    call("type-text", "--element-index", index, "--text", "draft ")
    wait_for("수정됨")
    choose_language(3)
    wait_for("Code editor", "Edited", "You have unsaved changes.", gone=("수정됨",))
    menu("    *English", "  Paste")
    call("get-app-state", shot="language-editor")
    assert (repo / "readme.txt").read_text() == "fixture\n"
    dock_quit()
    click("button", "Discard changes")
    wait_for("Quit Mossband?", "Quitting ends this session.")
    call("get-app-state", shot="language-quit")
    agree("button", "End sessions and quit")
    ends()
    assert not sessions()
    # Kept over the next start, whatever macOS speaks.
    launch("ko", "Forest village", keep=True)
    menu("    *English", "  Quit Mossband")
    choose_language(0)
    wait_for("숲 마을")
    menu("    *macOS 언어 따르기")
    choose_language(0)
    time.sleep(1)
    menu("    *macOS 언어 따르기")
    menu_quit()
    ends()


def window(state, house=home, seconds=8):
    """Waits until the app says this of its window."""
    end = time.time() + seconds
    while True:
        told = (house / "window.txt").read_text() if (house / "window.txt").exists() else ""
        if told == state:
            return
        assert time.time() < end, (state, told)
        time.sleep(.1)


SHOWN = "visible=True minimized=False".lower()


def start_again(**how):
    """A second start: it ends by itself, without a window, and the first app is still there."""
    second = spawn(**how)
    try:
        assert second.wait(10) == 0, second.returncode
    finally:
        second.kill()
    assert running.poll() is None, "the first app ended"
    window(SHOWN)


def second_start():
    """The window comes back from wherever it was, and session, edit and question stay."""
    launch()
    before = start_session()
    start_again()
    for away, state in (("hide-window", "visible=false minimized=false"), ("minimize-window", "minimized=true"),
                        ("hide-app", "visible=false")):
        (home / away).touch()
        end = time.time() + 8
        while state not in (home / "window.txt").read_text():
            assert time.time() < end, (away, (home / "window.txt").read_text())
            time.sleep(.1)
        time.sleep(1)
        start_again()
    copied = root / "copy/Mossband.app"
    subprocess.run(["ditto", app, copied], check=True)
    start_again(bundle=copied)
    click("button", "파일 편집")
    click("button", "readme.txt")
    tree = wait_for("코드 편집기")
    index = element(tree, "코드 편집기")
    call("click", "--element-index", index)
    call("type-text", "--element-index", index, "--text", "draft ")
    wait_for("수정됨")
    start_again()
    wait_for("수정됨", "draft")
    dock_quit()
    wait_for("앱 종료")
    tap = spawn()
    try:
        click("button", "취소")
        assert tap.wait(8) == 0, tap.returncode
    finally:
        tap.kill()
        tap.wait()
    wait_for("수정됨", "draft")
    dock_quit()
    wait_for("앱 종료")
    click("button", "변경 버리기")
    wait_for("Mossband를 종료할까요?")
    assert sessions() == before and (repo / "readme.txt").read_text() == "fixture\n"
    # Another data folder is another app. Neither stops the other.
    other = root / "other home"
    other.mkdir()
    apart = spawn(house=other)
    try:
        window(SHOWN, house=other)
        assert apart.poll() is None and running.poll() is None
    finally:
        apart.kill()
        apart.wait()
    agree("button", "세션 끝내고 종료")
    ends()
    assert not sessions()


def only_one(starts, seconds=8):
    """One of these stays, the others end well. Gives the one that stays."""
    global running
    end = time.time() + seconds
    while sum(one.poll() is None for one in starts) > 1:
        assert time.time() < end, "more than one app runs"
        time.sleep(.05)
    time.sleep(1)
    left = [one for one in starts if one.poll() is None]
    assert len(left) == 1 and all(one.returncode == 0 for one in starts if one is not left[0]), [one.returncode for one in starts]
    running = left[0]
    window(SHOWN)


def starts_together():
    global running
    for _ in range(5):
        (home / "window.txt").unlink(missing_ok=True)
        starts = [spawn() for _ in range(3)]
        try:
            only_one(starts)
        finally:
            for one in starts:
                one.kill()
                one.wait()


def start_after_kill():
    """The lock of an app that was killed holds nobody up, and neither does what its session left."""
    for _ in range(3):
        launch()
        start_session()
        running.kill()
        ends(expected=-signal.SIGKILL)
        (home / "window.txt").unlink()
        begun = time.time()
        launch()
        window(SHOWN)
        assert time.time() - begun < 8
        running.kill()
        running.wait()


def start_while_quitting():
    """Whenever the second start comes, one app is there in the end."""
    for with_session in (False, True):
        for pause in (0, .02, .05, .1, .2, .4):
            launch()
            first = running
            if with_session:
                start_session()
                dock_quit()
                agree("button", "세션 끝내고 종료")
            else:
                dock_quit()
            time.sleep(pause)
            follows(first, f"{with_session} {pause}")


def follows(first, when, seconds=8, requested=None):
    """A later start, while the first app quits, is the app there is in the end."""
    second = spawn()
    try:
        ends(first, seconds)
        elapsed = time.monotonic() - requested if requested is not None else None
        time.sleep(1)
        assert second.poll() is None, f"nothing runs, {when}"
        only_one([second])
        return elapsed
    finally:
        second.kill()
        second.wait()


def start_at_each_step():
    """Hold the first app at each step while the second app starts."""
    for name in ("page", "asked", "approved", "destroy", "hidden", "destroyed", "exit"):
        launch()
        hold = home / f"hold-{name}"
        hold.write_text("2000")
        try:
            if name == "page":
                wait_step(running, "page-hold")
            dock_quit()
            end = time.time() + 8
            while ("close" if name == "page" else name) not in steps(running):
                assert time.time() < end, (name, steps(running))
                time.sleep(.02)
            follows(running, f"held at {name}")
        finally:
            hold.unlink(missing_ok=True)


def wait_step(process, name, seconds=8):
    end = time.monotonic() + seconds
    while name not in steps(process):
        assert time.monotonic() < end, (name, steps(process))
        time.sleep(.02)


def delayed_page():
    """The native window answers the reopening while WebKit takes its time to answer Quit."""
    for delay, handover in ((7600, True), (14500, True), (16800, False), (30000, False)):
        launch()
        first = running
        (home / "hold-page").write_text(str(delay))
        if delay == 14500:
            # Approval just before the deadline is still a handover if destruction takes longer.
            (home / "hold-destroy").write_text("3600")
        wait_step(first, "page-hold")
        requested = time.monotonic()
        dock_quit()
        wait_step(first, "close")
        if handover:
            try:
                elapsed = follows(first, f"page held {delay}ms", seconds=19, requested=requested)
                if delay == 7600:
                    assert elapsed > 7, (elapsed, steps(first))
                print(f"     page held {delay}ms, first app exited normally after {elapsed:.1f}s", flush=True)
            finally:
                (home / "hold-destroy").unlink(missing_ok=True)
            assert "approved" in steps(first) and "expired" not in steps(first), steps(first)
        else:
            second = spawn()
            try:
                assert second.wait(19) == 0, second.returncode
                assert first.poll() is None, steps(first)
                assert "expired" in steps(first), steps(first)
                if delay < 20000:
                    wait_step(first, "cancelled", seconds=8)
                    assert first.poll() is None and "approved" not in steps(first), steps(first)
                    dock_quit()
                    ends(first)
            finally:
                second.kill()
                second.wait()


def expired_question():
    """A live quit question expires, and a fresh request can still quit normally."""
    launch()
    start_session()
    dock_quit()
    wait_for("Mossband를 종료할까요?")
    second = spawn()
    try:
        assert second.wait(19) == 0, second.returncode
        wait_step(running, "cancelled")
        wait_for("종료 요청이 취소됐습니다", gone=("Mossband를 종료할까요?",))
        dock_quit()
        wait_for("Mossband를 종료할까요?")
        agree("button", "세션 끝내고 종료")
        ends()
    finally:
        second.kill()
        second.wait()


def alert(process, *words, press=False):
    """What macOS shows for a process without a window, or nothing. The words are looked for in it."""
    tool = ["orca", "computer", "--app", "com.apple.UserNotificationCenter", "--json", "--no-screenshot"]
    done = subprocess.run([*tool[:2], "get-app-state", *tool[2:]], capture_output=True, text=True)
    tree = done.stdout if done.returncode else json.loads(done.stdout)["result"]["snapshot"]["treeText"]
    if process.poll() is not None or not all(word in tree for word in words):
        return None
    if press:
        # The tool looks for the window afterwards and reports that it is gone.
        subprocess.run([*tool[:2], "click", "--element-index", element(tree, "button"), *tool[2:]], capture_output=True)
    return tree


def stuck_first():
    """A first app that does not answer: the second one says why and ends, and starts nothing."""
    launch()
    before = start_session()
    for language, *words in ((None, "Mossband가 응답하지 않습니다", "button 확인"), (3, "Mossband is not responding", "button OK")):
        if language:
            choose_language(language)
            # The menu marks its item at once, but the words to show come from the page.
            end = time.time() + 8
            while words[0] not in (data / "instance.json").read_text():
                assert time.time() < end, "the words did not change"
                time.sleep(.1)
        running.send_signal(signal.SIGSTOP)
        second = spawn()
        try:
            end = time.time() + 25
            while not alert(second, *words):
                assert second.poll() is None, "it ended without a word"
                assert time.time() < end, "nothing was shown"
                time.sleep(.5)
            assert sessions() == before, "the second app started or ended a session"
            alert(second, *words, press=True)
            assert second.wait(8) == 0, second.returncode
        finally:
            running.send_signal(signal.SIGCONT)
            second.kill()
            second.wait()
        assert running.poll() is None and sessions() == before
        # It answers again, so the next start shows its window as ever.
        start_again()
    choose_language(0)
    menu(any_of=FOLLOWS)


def on_disk():
    return {str(path): (path.lstat().st_mtime_ns, path.lstat().st_ino, path.is_file() and path.read_bytes())
            for path in [repo, *repo.rglob("*")]}


def damaged_list():
    """A list that broke after a project was added, while the app was closed and again while it is open:
    it is told, nothing is replaced unasked, and the last list comes back without another start."""
    registry = data / "projects.json"
    kept = lambda: sorted(path.read_bytes() for path in data.glob("projects-damaged-*/projects.json"))
    second = root / "고사리"
    shutil.copytree(repo, second)
    names = lambda path: [one["name"] for one in json.loads(path.read_text())]
    before = registry.read_bytes()
    launch()
    # A list from before this version has its backup as soon as the app is there.
    until = time.time() + 5
    while not (data / "projects-saved-1.json").exists():
        assert time.time() < until, "no backup after the start"
        time.sleep(.1)
    assert names(data / "projects-saved-1.json") == ["이끼"] and registry.read_bytes() == before
    (home / "pick-folder").write_text(str(second))
    click("button", "폴더 추가")
    wait_for("이끼,", "고사리,")
    (home / "pick-folder").unlink()
    dock_quit()
    ends()
    assert names(data / "projects-saved-2.json") == ["이끼", "고사리"]
    assert (data / "projects-backup-1.json").read_bytes() == before
    shutil.rmtree(second)
    registry.write_bytes(b"[damaged")

    launch(first="백업 확인")
    wait_for("projects.json이 손상되어", "백업한 목록으로 되돌릴 수 있습니다")
    call("get-app-state", shot="damaged-notice")
    check_backup()
    wait_for("백업한 목록으로 되돌릴까요?", "프로젝트 2개", str(repo), str(second))
    call("get-app-state", shot="damaged-question")
    # Enter on what has the focus gives up.
    call("press-key", "--key", "Return")
    wait_for("백업 확인", gone=("백업한 목록으로 되돌릴까요?",))
    assert registry.read_bytes() == b"[damaged" and not kept()
    # The focus is back on the button, so the keyboard alone goes on.
    call("press-key", "--key", "Return")
    wait_for("백업한 목록으로 되돌릴까요?")
    call("hotkey", "--key", "Shift+Tab")
    call("press-key", "--key", "Return")
    wait_for("손상된 원본을 보관한 곳", "이끼,", "저장소가 등록한 경로에 없습니다", gone=("백업 확인",))
    call("get-app-state", shot="damaged-restored")
    assert kept() == [b"[damaged"], kept()
    restored = json.loads(registry.read_text())
    assert [(one["name"], one["format"]) for one in restored] == [("이끼", 1), ("고사리", 1)], restored
    assert (data / "projects-backup-1.json").read_bytes() == before
    assert sorted(path.name for path in data.glob("projects-saved-*")) == ["projects-saved-1.json", "projects-saved-2.json"]
    dock_quit()
    ends()
    launch(first="이끼,")
    wait_for("저장소가 등록한 경로에 없습니다", gone=("백업 확인", "손상된 원본"))
    call("get-app-state", shot="damaged-again")

    # Not damage: it cannot be read for a moment.
    healthy = registry.read_bytes()
    registry.chmod(0)
    wait_for("지금은 projects.json을 읽을 수 없습니다", gone=("백업 확인",))
    registry.chmod(0o600)
    wait_for(gone=("지금은 projects.json을 읽을 수 없습니다",))
    # The question is open while somebody mends the file.
    registry.write_bytes(b"")
    check_backup()
    wait_for("백업한 목록으로 되돌릴까요?")
    registry.write_bytes(healthy)
    click("button 되돌리기")
    wait_for("그사이 projects.json이나 백업이 바뀌어")
    assert registry.read_bytes() == healthy and kept() == [b"[damaged"]
    click("button", "취소")
    wait_for("이끼,", gone=("백업 확인",))
    registry.write_text(json.dumps([entry(repo)]))


def callers_close_on_tab():
    """The list of waiting residents stays open on its own rows and closes when Tab leaves it."""
    launch()
    start_session()
    tree = wait_for("터미널 입력")
    call("type-text", "--element-index", element(tree, "터미널 입력"), "--text", "ask permission")
    call("press-key", "--key", "Return")
    click("button", "세션 패널 닫기")
    click("button", "확인 필요 1")
    wait_for("승인을 기다리는 중")
    call("press-key", "--key", "Tab")
    time.sleep(.5)
    wait_for("승인을 기다리는 중")
    call("get-app-state", shot="callers-open")
    call("press-key", "--key", "Tab")
    wait_for("확인 필요 1", gone=("승인을 기다리는 중",))
    call("get-app-state", shot="callers-closed")


def remove_worktree():
    """A worktree with something to lose stays as it is, and a finished one goes without its branch."""
    assert b"MOSSBAND_QA_TRASH" in (app / "Contents/MacOS/agent-office").read_bytes(), "Build with the current background-window.patch for scratch Trash support"
    trash = root / "trash"
    trash.mkdir()
    git = lambda folder, *args: subprocess.run(["git", "-C", str(folder), "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", *args],
                                               check=True, capture_output=True, text=True).stdout.strip()
    done, origin = root / "끝난 일", root / "origin.git"
    old_copies = set(root.glob(".mossband-kept-*"))
    (repo / ".gitignore").write_text(".env\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "Ignore")
    git(root, "init", "-q", "--bare", str(origin))
    git(repo, "remote", "add", "origin", str(origin))
    git(repo, "push", "-q", "origin", "main")
    git(repo, "worktree", "add", "-q", "-b", "finished", str(done))
    (done / "work.txt").write_text("work\n")
    git(done, "add", ".")
    git(done, "commit", "-qm", "Work")
    commit = git(done, "rev-parse", "HEAD")
    (done / ".env").write_text("KEY=1\n")
    (done / "memo.txt").write_text("only here\n")
    files = lambda folder: {str(path): path.is_file() and path.read_bytes() for path in folder.rglob("*")}
    before, main = files(done), on_disk()
    launch()
    click("button", "끝난 일,", "선택")
    click("button", "창에서 보기")
    click("button", "Codex 시작")
    until = time.time() + 8
    while not sessions():
        assert time.time() < until, call("get-app-state")
        time.sleep(.2)
    click("button", "워크스페이스 제거")
    wait_for("아래 이유로 제거하지 않습니다", "세션이 실행 중이거나", "추적하지 않는 파일이 1개", "memo.txt", "어느 원격에도 없는 커밋이 1개")
    call("get-app-state", shot="remove-blocked")
    assert files(done) == before and sessions()
    click("button", "취소")
    for pid in sessions():
        os.kill(pid, signal.SIGKILL)
    (done / "memo.txt").unlink()
    git(done, "push", "-q", "origin", "finished")
    wait_for("Codex 다시 시작")
    click("button", "워크스페이스 제거")
    # What Git ignores needs an agreement of its own.
    wait_for("이끼 · finished", "Git이 무시하는 항목 1개도 폴더와 함께 휴지통으로 옮깁니다.", "text .env", "button (disabled) 제거", gone=("아래 이유로",))
    click("이 항목들도 함께 휴지통으로 옮겨도 됩니다")
    call("get-app-state", shot="remove-question")
    click("button 제거")
    wait_for("끝난 일 워크스페이스 폴더를 휴지통으로 옮겼습니다", gone=("끝난 일,", "워크스페이스를 제거할까요?", "여기에 보관했습니다"))
    call("get-app-state", shot="remove-done")
    assert not done.exists() and git(repo, "rev-parse", "finished") == commit
    assert set(root.glob(".mossband-kept-*")) == old_copies
    trashed = trash / done.name
    assert (trashed / ".env").read_text() == "KEY=1\n"
    assert (trashed / "work.txt").read_text() == "work\n"
    assert "끝난 일" not in git(repo, "-c", "core.quotePath=false", "worktree", "list")
    changed = {path for path, was in main.items() if "/.git" not in path and on_disk().get(path) != was}
    assert not changed, changed


def tabs():
    """Several sessions in one workspace: started, added, one closed, and as left after a quit. A command the
    window may not invoke reads "not allowed by ACL" in the tree. In English, so that typing can pick a tool:
    the check tool opens no <select>."""
    elsewhere = root / "밖에서 시작"
    subprocess.run(["git", "init", "-q", "-b", "main", str(elsewhere)], check=True)
    # Named codex, and nothing else: the list of outside agents reads names and folders only.
    outsider = tools.parent / "outside"
    outsider.mkdir()
    subprocess.run(["cc", "-x", "c", "-o", str(outsider / "codex"), "-"], check=True, text=True,
                   input="#include <unistd.h>\nint main(void) { sleep(600); return 0; }\n")
    other = subprocess.Popen([outsider / "codex"], cwd=elsewhere, start_new_session=True)

    def look(shot, *words, gone=()):
        tree = wait_for(*words, gone=gone)
        assert "not allowed" not in tree, tree
        call("get-app-state", shot=shot)
        print("     ", shot, [line.strip() for line in tree.splitlines() if re.search(r"\btab\b", line)], flush=True)
        return tree

    def turn_to(*words):
        """Agents this Mac runs elsewhere have places too, so what is looked for may be pages away."""
        tree = wait_for("Previous workspace")
        for way in ("Previous workspace", "Next workspace"):
            while not element(tree, *words) and f"(disabled) {way}" not in tree:
                call("click", "--element-index", element(tree, f"button {way}"))
                tree = wait_for(way)
        assert element(tree, *words), (words, tree)

    def count(number):
        end = time.time() + 8
        while len(sessions()) != number:
            assert time.time() < end, (number, sessions(), call("get-app-state"))
            time.sleep(.2)

    def add(tool):
        click("button", "Add session")
        wait_for("Tool for new session")
        # The tool opens no <select>. The picker gives it the focus, and typing picks an option by its name.
        # WebKit joins keys typed within a second into one name to look for.
        time.sleep(1.5)
        call("type-text", "--text", tool)

    try:
        launch("en")
        wait_for("running elsewhere")
        turn_to("button", elsewhere.name, "Running elsewhere")
        look("tabs-outside", elsewhere.name)
        turn_to("button", "이끼", "select workspace")
        click("button", "이끼", "select workspace")
        click("button", "Open session")
        click("button", "Start Codex")
        count(1)
        look("tabs-first", "Codex · 이끼")
        add("Codex")
        count(2)
        look("tabs-second", "Codex · 이끼")
        add("Terminal")
        look("tabs-terminal", "Terminal · 3")
        click("tab ", "Codex · 2")
        # "Close session panel" begins with the same words.
        lines = wait_for("Close session").splitlines()
        call("click", "--element-index", next(line.split()[0] for line in lines if line.endswith("button Close session")))
        click("button", "End session")
        count(1)
        look("tabs-closed", "Terminal · 3", gone=("End this session", "Codex · 2"))
        # Gone before the next start, so the forest opens on the workspace again.
        other.kill()
        other.wait()
        dock_quit()
        wait_for("Quit Mossband?")
        agree("button", "End sessions and quit")
        ends()
        count(0)
        launch("en", first="Forest village", keep=True)
        # Its residents are named "이끼 · …" now that it has more than one.
        turn_to("button", "이끼", "select workspace")
        click("button", "이끼", "select workspace")
        click("button", "Open session")
        # Numbers follow the places in the row, so the terminal is now the second.
        tree = look("tabs-reopened", "Codex · 이끼", "Terminal · 2", gone=("Codex · 2",))
        assert len([line for line in tree.splitlines() if re.search(r"^\s*\d+ tab (?!group)", line)]) == 2, tree
        click("button", "New workspace")
        tree = wait_for("Workspace name")
        field = next(line.split()[0] for line in tree.splitlines() if re.search(r"^\s*\d+ text (field|entry area)\b.*Workspace name", line))
        call("set-value", "--element-index", field, "--value", "named-here")
        click("button", "Create")
        end = time.time() + 12
        while "named-here" not in subprocess.check_output(["git", "-C", str(repo), "worktree", "list"], text=True):
            assert time.time() < end, call("get-app-state")
            time.sleep(.2)
        look("tabs-created", "Workspace named-here added")
        dock_quit()
        ends()
    finally:
        other.kill()
        other.wait()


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
    wait_for("작업할 폴더를 고르세요", gone=("프로젝트 확인",))
    call("get-app-state", shot="unregister-done")
    assert json.loads((data / "projects.json").read_text()) == []
    assert on_disk() == files, "a file of the repository changed"
    dock_quit()
    ends()


failed = 0
every = {one.__name__: one for one in (nothing_running, live_session, reloaded_page, unsaved_file, language, second_start,
                                          starts_together, start_after_kill, start_while_quitting, start_at_each_step,
                                          delayed_page, expired_question, stuck_first, damaged_list, callers_close_on_tab, remove_worktree, tabs, unregister)}
for scenario in [every[name] for name in sys.argv[3:]] or every.values():
    try:
        scenario()
        print("ok  ", scenario.__name__, flush=True)
    except Exception as error:
        failed = 1
        print("FAIL", scenario.__name__, repr(error)[:3000], flush=True)
        if running:
            print("     steps:", ", ".join(steps(running)), flush=True)
        try:
            if running and running.poll() is None:
                call("get-app-state", shot=f"failed-{scenario.__name__}")
        except RuntimeError as error:
            print("     no picture:", repr(error)[:300], flush=True)
    finally:
        if running and running.poll() is None:
            running.kill()
            running.wait()
        for pid in sessions():
            os.kill(pid, signal.SIGKILL)
sys.exit(failed)
