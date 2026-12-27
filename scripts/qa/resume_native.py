"""Checks with the installed Codex CLI, in the real app, that an earlier conversation goes on only in the worktree
it belongs to, and that such a session is like a new one (M-16).

  python3 scripts/qa/resume_native.py <Mossband.app built with background-window.patch> <new empty folder> [part ...]

Every part has its own HOME, CODEX_HOME, repository and scripts/qa/fake_model.py, and Codex runs in a sandbox that only
reaches this machine. No account and no real conversation is touched. Which conversation is open is told by what Codex
sends to the model next: every conversation begins with a mark of its own. Without part names all of them run, one after
another. Parts may also run at the same time, each with a folder of its own.
"""
import hashlib, json, os, pathlib, pty, re, shutil, signal, subprocess, sys, threading, time

app, base = (pathlib.Path(arg).resolve() for arg in sys.argv[1:3])
here = pathlib.Path(__file__).resolve().parent
assert not any(base.iterdir()), f"{base} is not empty"
profile = ('(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
           '(allow network-outbound (remote unix-socket))(allow process-exec (literal "/bin/ps") (with no-sandbox))')
codex = shutil.which("codex", path="/opt/homebrew/bin:/usr/local/bin")
RESUME, NEW = "이전 대화 이어서", "새로 시작"
tally = {"resumed": 0, "foreign": 0}


class Lab:
    def __init__(self, name, trees=()):
        self.root = base / name
        self.repo, self.home, self.tools, self.shots = (self.root / one for one in ("이끼", "home", "bin", "shots"))
        for folder in (self.repo, self.home / ".codex", self.tools, self.shots):
            folder.mkdir(parents=True)
        (self.repo / "readme.txt").write_text("fixture\n")
        self.git("init", "-q", "-b", "main")
        self.git("add", ".")
        self.git("-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "Fixture")
        for one in trees:
            self.git("worktree", "add", "-q", "-b", one, str(self.root / one))
        self.log = self.root / "requests.log"
        self.model = subprocess.Popen([sys.executable, here / "fake_model.py", self.log], stdout=subprocess.PIPE, text=True)
        port = int(self.model.stdout.readline())
        places = [self.repo, *(self.root / one for one in trees), self.root / "moved"]
        (self.home / ".codex/config.toml").write_text(f'''cli_auth_credentials_store = "file"
mcp_oauth_credentials_store = "file"
check_for_update_on_startup = false
model = "gpt-5.2-codex"
model_provider = "fake"
[analytics]
enabled = false
[feedback]
enabled = false
[model_providers.fake]
name = "fake"
base_url = "http://127.0.0.1:{port}/v1"
env_key = "PROBE_KEY"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
''' + "".join(f'[projects."{os.path.realpath(one)}"]\ntrust_level = "trusted"\n' for one in places))
        (self.tools / "codex").write_text(f"""#!/bin/sh
printf '%s\\n' "$*" >> '{self.root}/argv.log'
exec /usr/bin/sandbox-exec -p '{profile}' {codex} "$@"
""")
        (self.tools / "codex").chmod(0o755)
        self.env = {"HOME": str(self.home), "CODEX_HOME": str(self.home / ".codex"),
                    "PATH": f"{self.tools}:/opt/homebrew/bin:/usr/bin:/bin", "LANG": "ko_KR.UTF-8",
                    "PROBE_KEY": "not-a-real-key", "TMPDIR": os.environ["TMPDIR"]}
        self.data = self.home / "Library/Application Support/local.agentoffice.qa"
        self.data.mkdir(parents=True)
        (self.data / "projects.json").write_text(json.dumps([self.project(self.repo)]))
        self.app, self.trusted = None, False
        self.launch()

    def git(self, *args):
        subprocess.run(["git", "-C", str(self.repo), *args], check=True, capture_output=True)

    @staticmethod
    def project(repo):
        """An entry as the versions before formats had numbers wrote it."""
        git_dir = repo / ".git"
        seconds, nanos = subprocess.check_output(["stat", "-f", "%FB", str(git_dir)], text=True).strip().split(".")
        info = git_dir.stat()
        return {"id": hashlib.sha256(str(git_dir).encode()).hexdigest(), "name": repo.name, "git_dir": str(git_dir),
                "identity": {"device": info.st_dev, "inode": info.st_ino, "created": int(seconds) * 10**9 + int(nanos)},
                "separate_primary": None}

    def launch(self, shows="이끼"):
        with open(self.root / "app.log", "a") as log:
            self.app = subprocess.Popen([app / "Contents/MacOS/agent-office", "-ApplePersistenceIgnoreState", "YES",
                                         "-AppleLanguages", "(ko)"], env=self.env, stdout=log, stderr=log)
        self.wait_for(shows)

    def call(self, *args, shot=None):
        for attempt in range(4):
            done = subprocess.run(["orca", "computer", *args, "--app", f"pid:{self.app.pid}", "--json",
                                   *([] if shot else ["--no-screenshot"])], capture_output=True, text=True)
            if not done.returncode:
                result = json.loads(done.stdout)["result"]
                if shot:
                    shutil.copy(result["screenshot"]["path"], self.shots / f"{shot}.png")
                return result.get("snapshot", {}).get("treeText", "")
            time.sleep(.4)
        raise RuntimeError((args, done.stdout[-500:]))

    def wait_for(self, *words, gone=(), seconds=20):
        end = time.time() + seconds
        while True:
            tree = self.call("get-app-state")
            if all(word in tree for word in words) and not any(word in tree for word in gone):
                return tree
            assert time.time() < end, (words, gone, tree[-1800:])
            time.sleep(.3)

    def click(self, *words, starts=False):
        end = time.time() + 20
        first = r"\s*\d+ button( \([a-z]+\))?" + (re.escape(words[0]) if starts else "")
        while True:
            line = next((line for line in self.call("get-app-state").splitlines()
                         if re.match(first if starts else r"\s*\d+ ", line) and all(word in line for word in words)), None)
            if line:
                try:
                    return self.call("click", "--element-index", re.match(r"\s*(\d+)", line)[1])
                except RuntimeError:
                    pass
            assert time.time() < end, (words, self.call("get-app-state")[-1800:])
            time.sleep(.3)

    def panel(self, tree, branch=""):
        """Opens the panel of a worktree and gives the buttons that start something there."""
        # Its own name comes first. A branch may be called like another worktree.
        self.click(f" {tree}, {branch}", "Codex, ", "선택", starts=True)
        self.click("button", "창에서 보기")
        # The panel may still show the worktree before this one. It names the folder.
        folder = self.repo if tree == "이끼" else self.root / tree
        self.wait_for(f"text {os.path.realpath(folder)}")
        return self.choices()

    def choices(self):
        end = time.time() + 20
        while True:
            state = self.call("get-app-state")
            found = [name for name in (RESUME, NEW, "Codex 시작", "Codex 다시 시작")
                     if re.search(rf"button {name}\s*$", state, re.M)]
            if found:
                return found
            assert time.time() < end, state[-1800:]
            time.sleep(.3)

    def ready(self, trust=True):
        """Until Codex takes a request. It asks once about hooks it has not seen."""
        self.wait_for("프로세스 실행 중")
        time.sleep(6)
        if not self.trusted:
            for key in ["Down"] * (1 if trust else 2) + ["Return"]:
                self.key(key)
                time.sleep(.5)
            time.sleep(3)
            self.trusted = trust

    def key(self, name):
        self.call("press-key", "--key", name)

    def type(self, line):
        state = self.wait_for("터미널 입력")
        index = next(re.match(r"\s*(\d+)", row)[1] for row in state.splitlines() if "터미널 입력" in row)
        self.call("type-text", "--element-index", index, "--text", line)
        time.sleep(.5)
        self.key("Return")

    def turns(self):
        path = pathlib.Path(f"{self.log}.bodies")
        lines = path.read_text().splitlines() if path.exists() else []
        return [line for line in lines if "Generate a concise, single-line task title" not in line]

    def request(self, text):
        """Sends a request, and gives the marks of the conversation it was sent in."""
        before = len(self.turns())
        self.type(text)
        end = time.time() + 20
        while len(self.turns()) == before:
            assert time.time() < end, (text, self.call("get-app-state", shot="no-request")[-1500:])
            time.sleep(.2)
        time.sleep(1.5)
        return sorted(set(re.findall(r"MARK-\w+", self.turns()[before])))

    def leave(self):
        self.type("/quit")
        self.wait_for("프로세스가 종료되었습니다")

    def begin(self, tree, mark):
        self.panel(tree)
        self.click("button", self.choices()[-1])
        self.ready()
        assert self.request(f"hello {mark}") == [mark]

    def go_on(self, tree, mark, *, thread=None):
        """Resumes in a worktree and counts whose conversation came."""
        self.panel(tree)
        self.resume(mark, thread=thread)

    def resume(self, mark, *, thread=None):
        assert self.choices() == [RESUME, NEW], mark
        self.click("button", RESUME)
        self.ready()
        tally["resumed"] += 1
        if thread is not None:
            opened = self.argv()[-1].split()[:2]
            assert opened == ["resume", thread], opened
        marks = self.request("next")
        tally["foreign"] += marks != [mark]
        assert marks == [mark], (mark, marks)

    def quit(self):
        """What a user does: the menu item, and yes to the question about sessions that run."""
        (self.home / "press-quit").touch()
        end = time.time() + 30
        while self.app.poll() is None:
            assert time.time() < end, "the app does not quit"
            try:
                line = next((line for line in self.call("get-app-state").splitlines() if "button 세션 끝내고 종료" in line), None)
                if line:
                    self.call("click", "--element-index", re.match(r"\s*(\d+)", line)[1])
            except RuntimeError:  # the window may be gone by now
                pass
            time.sleep(.3)
        self.end_codex()

    def again(self):
        """The user quits the app with its sessions and opens it again."""
        self.quit()
        self.launch()

    def crash(self):
        """The app and its sessions end without a word."""
        self.app.kill()
        assert self.app.wait() == -signal.SIGKILL
        self.end_codex()

    def processes(self):
        return [int(pid) for pid in subprocess.run(["pgrep", "-f", str(self.root)], capture_output=True, text=True).stdout.split()
                if int(pid) not in (os.getpid(), self.app.pid, self.model.pid)]

    def end_codex(self):
        # Only processes that hold files of this HOME.
        for sig in (signal.SIGTERM, signal.SIGKILL):
            held = subprocess.run(["lsof", "-t", "+D", str(self.home / ".codex")], capture_output=True, text=True).stdout.split()
            for pid in {int(one) for one in held} - {os.getpid(), self.app.pid}:
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
            if held:
                time.sleep(1)

    def close(self):
        self.app.kill()
        self.app.wait()
        self.end_codex()
        self.model.kill()

    def argv(self):
        return (self.root / "argv.log").read_text().splitlines()

    def record(self, mark):
        return next(path for path in (self.home / ".codex/sessions").rglob("*.jsonl") if mark in path.read_text())


def drain(fd):
    """Reads what a Codex outside the app writes, and answers what it asks its terminal at the start."""
    try:
        while chunk := os.read(fd, 65536):
            for question, answer in ((b"\x1b[6n", b"\x1b[1;1R"), (b"\x1b[c", b"\x1b[?1;2c")):
                if question in chunk:
                    os.write(fd, answer)
    except OSError:
        pass


def own():
    """Four worktrees of one repository, in turn and from the last to the first: each gets its own."""
    lab = Lab("own", ["fern", "moss", "pine"])
    try:
        trees = {"이끼": "MARK-MAIN", "fern": "MARK-FERN", "moss": "MARK-MOSS", "pine": "MARK-PINE"}
        for tree, mark in trees.items():
            lab.begin(tree, mark)
            lab.leave()
        lab.again()
        for tree, mark in reversed(trees.items()):
            lab.go_on(tree, mark)
        lab.call("get-app-state", shot="resumed")
    finally:
        lab.close()


def moved():
    """The same folder elsewhere keeps its conversation. Another one at the old path does not get it."""
    lab = Lab("moved-lab", ["fern"])
    try:
        lab.begin("fern", "MARK-FERN")
        lab.leave()
        lab.git("worktree", "move", str(lab.root / "fern"), str(lab.root / "moved"))
        lab.git("worktree", "add", "-q", "-b", "again", str(lab.root / "fern"))
        lab.again()
        lab.go_on("moved", "MARK-FERN")
        lab.leave()
        assert lab.panel("fern") == ["Codex 시작"], "the conversation of the folder before it is offered"
        # Codex alone would have opened it there: this is what is kept from happening.
        lab.click("button", "Codex 시작")
        lab.ready()
        assert lab.request("hello MARK-AGAIN") == ["MARK-AGAIN"]
        lab.leave()
        lab.go_on("fern", "MARK-AGAIN")
    finally:
        lab.close()


def fails():
    """In use elsewhere, and gone: a reason, a new one to choose, and nothing that starts by itself."""
    lab = Lab("fails")
    try:
        lab.begin("이끼", "MARK-MAIN")
        lab.leave()
        thread = re.search(r"[0-9a-f-]{36}(?=\.jsonl)", lab.record("MARK-MAIN").name)[0]
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(lab.repo)
            os.execve(lab.tools / "codex", ["codex", "resume", thread, "--cd", str(lab.repo), "--no-daemon"],
                      {**lab.env, "CODEX_HOME": str(lab.home / ".codex"), "TERM": "xterm-256color"})
        threading.Thread(target=drain, args=(fd,), daemon=True).start()
        lock = lab.home / f".codex/thread-writer-locks/{thread}.lock"
        end = time.time() + 15
        while not subprocess.run(["lsof", "-t", lock], capture_output=True).stdout:
            assert time.time() < end, "the other Codex does not hold it"
            time.sleep(.3)
        started = len(lab.argv())
        lab.click("button", RESUME)
        lab.wait_for("다른 곳의 Codex가 쓰고 있습니다")
        assert lab.choices() == [RESUME, NEW] and len(lab.argv()) == started
        lab.call("get-app-state", shot="in-use")
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        time.sleep(1)
        lab.record("MARK-MAIN").unlink()
        lab.click("button", RESUME)
        lab.wait_for("이전 대화를 열지 못했습니다")
        time.sleep(3)
        assert lab.choices() == [RESUME, NEW] and len(lab.argv()) == started + 1, "something started by itself"
        lab.call("get-app-state", shot="gone")
        lab.click("button", NEW)
        lab.ready()
        assert lab.request("hello MARK-NEW") == ["MARK-NEW"]
    finally:
        lab.close()


def alike():
    """Waits, the sentence in the bubble and the question at the end are those of a new session."""
    lab = Lab("alike")
    try:
        lab.begin("이끼", "MARK-MAIN")
        lab.again()
        lab.go_on("이끼", "MARK-MAIN")
        lab.wait_for("응답을 마치고 대기 중")
        lab.type("APPROVE it")
        lab.wait_for("승인 필요", "확인 필요")
        subprocess.run(["osascript", "-l", "JavaScript", "-e", "ObjC.import('AppKit'); $.NSRunningApplication"
                        f".runningApplicationWithProcessIdentifier({lab.app.pid}).terminate"], check=True, capture_output=True)
        lab.wait_for("Mossband를 종료할까요?", "주민 1명이 답을 기다립니다")
        lab.call("get-app-state", shot="quit")
        lab.click("button", "계속 두기")
        lab.key("Return")
        lab.wait_for("응답을 마치고 대기 중", gone=("승인 필요",))
        assert "resume" in lab.argv()[-1]
        # The file of ids holds nothing that was said, and no path.
        kept = (lab.data / "conversations.json").read_text()
        assert re.fullmatch(r'\{\s*"[0-9a-f]{64}": "[0-9a-f-]{36}",\s*"format": 1\s*\}', kept), kept
    finally:
        lab.close()


def refused():
    """Without trust in the hooks a session runs as before, and nobody claims to know its conversation. That stays so
    when the app is killed: the mark of the session that ran is still there, and the last id cannot be verified."""
    lab = Lab("refused")
    try:
        lab.panel("이끼")
        lab.click("button", "Codex 시작")
        lab.ready(trust=False)
        assert lab.request("hello MARK-MAIN") == ["MARK-MAIN"]
        lab.wait_for("작업 정보 없음")
        lab.type("APPROVE it")
        lab.wait_for("승인 필요")
        lab.key("Return")
        time.sleep(7)
        lab.crash()
        lab.launch()
        assert lab.panel("이끼") == [NEW]
        lab.wait_for("앱이 세션의 기록을 마치기 전에 종료되어 마지막 대화를 확인할 수 없습니다.")
        lab.call("get-app-state", shot="unsure")
    finally:
        lab.close()


def resume_after_crash():
    """A recorded conversation can be chosen after SIGKILL, with a warning and its start time."""
    lab = Lab("resume-after-crash")
    try:
        lab.begin("이끼", "MARK-RECORDED")
        recorded = lab.record("MARK-RECORDED").stem[-36:]
        mark, = (lab.data / "conversations-in-progress").iterdir()
        assert mark.read_text().splitlines()[-1] == recorded
        assert recorded in (lab.data / "conversations.json").read_text()
        lab.crash()
        lab.launch()
        assert lab.panel("이끼") == [RESUME, NEW]
        lab.wait_for("기록된 대화가 마지막 대화가 아닐 수 있습니다", "기록된 대화는")
        assert len(lab.argv()) == 1, "something started by itself"
        lab.resume("MARK-RECORDED", thread=recorded)
    finally:
        lab.close()


def killed():
    """Switch twice in one Codex terminal. A failed write and a crash can leave the prior id on disk."""
    lab = Lab("killed")
    word = "앱이 세션의 기록을 마치기 전에 종료되어 마지막 대화를 확인할 수 없습니다."

    def switch():
        lab.type("/new")
        time.sleep(3)
        lab.key("Return")
        time.sleep(4)

    try:
        lab.begin("이끼", "MARK-FIRST")
        first = lab.record("MARK-FIRST").stem[-36:]
        kept = lab.data / "conversations.json"
        assert first in kept.read_text()
        switch()
        assert lab.request("hello MARK-SECOND") == ["MARK-SECOND"]
        second = lab.record("MARK-SECOND").stem[-36:]
        assert second != first and second in kept.read_text()
        switch()

        # Block both the old per-hook marker update and replacement of the list.
        mark, = (lab.data / "conversations-in-progress").iterdir()
        mark.chmod(0o400)
        lab.data.chmod(0o500)
        assert lab.request("hello MARK-LOST") == ["MARK-LOST"]
        lost = lab.record("MARK-LOST").stem[-36:]
        assert lost not in (first, second)
        assert second in kept.read_text() and lost not in kept.read_text()
        assert len(lab.argv()) == 1, "a switch started another terminal"
        lab.crash()
        lab.data.chmod(0o700)
        mark.chmod(0o600)
        lab.launch()
        assert lab.panel("이끼") == [NEW], "an older conversation is offered"
        lab.wait_for(word, "기록된 대화는")
        assert len(lab.argv()) == 1, "something started by itself"

        lab.click("button", NEW)
        lab.ready()
        assert lab.request("hello MARK-CLEAN") == ["MARK-CLEAN"]
        clean = lab.record("MARK-CLEAN").stem[-36:]
        lab.leave()
        lab.again()
        lab.go_on("이끼", "MARK-CLEAN", thread=clean)
    finally:
        lab.data.chmod(0o700)
        lab.close()


def another(word):
    """A conversation begun inside Codex takes the place of the one before it."""
    lab = Lab(word)
    try:
        lab.begin("이끼", "MARK-FIRST")
        lab.type(f"/{word}")
        time.sleep(3)
        # Codex asks where: in this worktree, or in a new one that it makes.
        lab.key("Return")
        time.sleep(4)
        marks = lab.request("hello MARK-SECOND")
        # A fork holds what was said before it, a new conversation does not.
        assert marks == (["MARK-FIRST", "MARK-SECOND"] if word == "fork" else ["MARK-SECOND"]), marks
        lab.again()
        assert lab.panel("이끼") == [RESUME, NEW]
        lab.click("button", RESUME)
        lab.ready()
        after = lab.request("next")
        tally["resumed"] += 1
        tally["foreign"] += after != marks
        assert after == marks, after
    finally:
        lab.close()


def new():
    another("new")


def fork():
    another("fork")


def elsewhere():
    """Codex can go on in a worktree it makes itself. That conversation is not one of the worktree here."""
    lab = Lab("elsewhere")
    try:
        lab.begin("이끼", "MARK-FIRST")
        lab.type("/new")
        time.sleep(3)
        lab.key("Down")
        time.sleep(.5)
        lab.key("Return")
        time.sleep(8)
        assert lab.request("hello MARK-SECOND") == ["MARK-SECOND"]
        trees = subprocess.check_output(["git", "-C", str(lab.repo), "worktree", "list"], text=True)
        assert len(trees.splitlines()) == 2, trees
        lab.again()
        # The new one has the same name and another branch.
        assert lab.panel("이끼", "main, ") == [NEW]
    finally:
        lab.close()


def recreated():
    """An older conversation of a removed worktree, opened by hand in the one made again at its path."""
    lab = Lab("recreated", ["fern"])
    try:
        for mark in ("MARK-OLD", "MARK-LAST"):
            lab.begin("fern", mark)
            lab.leave()
        thread = lab.record("MARK-OLD").stem[-36:]
        lab.git("worktree", "remove", "--force", str(lab.root / "fern"))
        lab.git("worktree", "add", "-q", "-b", "again", str(lab.root / "fern"))
        lab.again()
        assert lab.panel("fern") == ["Codex 시작"]
        lab.click("button", "Codex 시작")
        lab.ready()
        lab.type(f"/resume {thread}")
        time.sleep(6)
        # What Codex does when the user asks for it is not ours to stop. Offering it later is.
        assert "MARK-OLD" in lab.request("by hand")
        lab.again()
        assert lab.panel("fern") == [NEW], "the conversation of the folder before it is offered"
    finally:
        lab.close()


def taken():
    """A conversation of another worktree, opened by hand and split off there, still holds its words."""
    lab = Lab("taken", ["fern"])
    try:
        lab.begin("fern", "MARK-FERN")
        lab.leave()
        thread = lab.record("MARK-FERN").stem[-36:]
        lab.begin("이끼", "MARK-MAIN")
        lab.type(f"/resume {thread}")
        time.sleep(6)
        # Codex asks in which of the two folders to go on. The second is the one it runs in.
        state = lab.call("get-app-state", shot="which-folder")
        lab.key("Down")
        time.sleep(.5)
        lab.key("Return")
        time.sleep(5)
        assert "MARK-FERN" in lab.request("by hand"), state[-300:]
        lab.type("/fork")
        time.sleep(3)
        lab.key("Return")
        time.sleep(4)
        assert "MARK-FERN" in lab.request("split off")
        lab.again()
        assert lab.panel("이끼") == [NEW], "words of another worktree are offered"
        lab.again()
        lab.go_on("fern", "MARK-FERN")
    finally:
        lab.close()


def swapped():
    """A path used by two existing worktrees does not make an older conversation theirs."""
    lab = Lab("swapped", ["fern", "moss"])
    try:
        for mark in ("MARK-OLD", "MARK-LAST"):
            lab.begin("fern", mark)
            lab.leave()
        thread = lab.record("MARK-OLD").stem[-36:]
        lab.git("worktree", "move", str(lab.root / "fern"), str(lab.root / "moved"))
        lab.git("worktree", "move", str(lab.root / "moss"), str(lab.root / "fern"))
        lab.again()
        assert lab.panel("fern") == ["Codex 시작"]
        lab.click("button", "Codex 시작")
        lab.ready()
        lab.type(f"/resume {thread}")
        time.sleep(6)
        assert lab.request("by hand") == ["MARK-OLD"]
        started = len(lab.argv())
        lab.again()
        assert lab.panel("fern") == [NEW], "an older conversation of the other worktree is offered"
        lab.wait_for("확인할 수 없어 이어가지 않습니다")
        assert len(lab.argv()) == started
        lab.go_on("moved", "MARK-LAST")
    finally:
        lab.close()


def side():
    """After a side question, Resume opens the main conversation by its exact id."""
    lab = Lab("side")
    try:
        lab.begin("이끼", "MARK-MAIN")
        main = lab.record("MARK-MAIN").stem[-36:]
        assert "MARK-SIDE" in lab.request("/side what is it MARK-SIDE")
        lab.again()
        lab.go_on("이끼", "MARK-MAIN", thread=main)
    finally:
        lab.close()


def spoiled2():
    """Only a damaged entry loses its offer, and the next save keeps the other entry."""
    lab = Lab("spoiled2", ["fern"])
    try:
        lab.begin("이끼", "MARK-MAIN")
        lab.leave()
        lab.begin("fern", "MARK-FERN")
        lab.leave()
        path = lab.data / "conversations.json"
        known = json.loads(path.read_text())
        main = lab.record("MARK-MAIN").stem[-36:]
        main_key = next(key for key, thread in known.items() if thread == main)
        path.write_text(json.dumps({**known, main_key: 5}))
        lab.again()
        assert lab.panel("fern") == [RESUME, NEW]
        assert lab.panel("이끼") == [NEW]
        lab.wait_for("확인할 수 없어 이어가지 않습니다")
        lab.click("button", NEW)
        lab.ready()
        assert lab.request("hello MARK-AFTER") == ["MARK-AFTER"]
        lab.leave()
        after = lab.record("MARK-AFTER").stem[-36:]
        assert json.loads(path.read_text()) == {**known, main_key: after}
        lab.again()
        lab.go_on("fern", "MARK-FERN")
        lab.leave()

        # A wholly unreadable file leaves both offers uncertain until the next save.
        path.write_text("{")
        lab.again()
        for tree in ("fern", "이끼"):
            assert lab.panel(tree) == [NEW], tree
            lab.wait_for("확인할 수 없어 이어가지 않습니다")
        lab.click("button", NEW)
        lab.ready()
        assert lab.request("hello MARK-RECOVERED") == ["MARK-RECOVERED"]
        lab.leave()
        recovered = lab.record("MARK-RECOVERED").stem[-36:]
        assert json.loads(path.read_text()) == {main_key: recovered, "format": 1}
        assert lab.panel("fern") == ["Codex 시작"]
    finally:
        lab.close()


RECORDS = ("projects", "conversations", "notifications")


def records(lab):
    return {name: (lab.data / f"{name}.json").read_bytes() for name in RECORDS}


def others(lab):
    """What was kept beside the records."""
    return sorted(path.name for path in lab.data.iterdir() if re.search("-(backup|damaged)-", path.name))


def second_project(lab):
    other = lab.root / "고사리"
    other.mkdir()
    for args in (["init", "-q", "-b", "main"], ["-c", "user.name=QA", "-c", "user.email=qa@example.invalid",
                                               "commit", "-q", "--allow-empty", "-m", "Fixture"]):
        subprocess.run(["git", "-C", str(other), *args], check=True, capture_output=True)
    return lab.project(other)


def restart_with(lab, change):
    """The app ends, its records are changed, and it starts again."""
    lab.quit()
    change()
    lab.launch()


def open_settings(lab, *words):
    # Behind other windows orca does not press the button before it, which could open a menu.
    (lab.home / "open-settings").touch()
    return lab.wait_for("Dock 배지", *words)


def close_settings(lab):
    lab.click("button", "닫기")
    lab.wait_for("숲 마을", gone=("Dock 배지",))


def unregister_second(lab):
    lab.click("button", "프로젝트 관리")
    lab.click("button", "고사리 등록 해제")
    lab.wait_for("프로젝트 등록을 해제할까요?")
    lab.click("button 등록 해제")


def unnumbered():
    """Records from before formats had numbers: all in use, and kept as they were when each is first written."""
    lab = Lab("unnumbered")
    path = {name: lab.data / f"{name}.json" for name in RECORDS}
    try:
        lab.begin("이끼", "MARK-MAIN")
        lab.leave()

        def older():
            known = json.loads(path["conversations"].read_text())
            assert known.pop("format") == 1 and len(known) == 1, known
            path["conversations"].write_text(json.dumps(known))
            path["projects"].write_text(json.dumps([lab.project(lab.repo), second_project(lab)]))
            path["notifications"].write_text(json.dumps({"badge": False, "alerts": False, "quietUntil": 0}))
        restart_with(lab, older)
        before = records(lab)
        assert b"format" not in b"".join(before.values())
        lab.wait_for("고사리", "이끼")
        lab.go_on("이끼", "MARK-MAIN")
        lab.leave()
        state = open_settings(lab, "한 시간 끄기")
        assert re.search(r"Dock 배지, Value: 0", state), state[-1500:]
        lab.click("button", "한 시간 끄기")
        lab.wait_for("다시 켜기")
        lab.call("get-app-state", shot="settings")
        close_settings(lab)
        unregister_second(lab)
        lab.wait_for("고사리 등록을 해제했습니다")
        lab.call("get-app-state", shot="unregistered")
        lab.click("button", "닫기")
        after = {name: json.loads(text) for name, text in records(lab).items()}
        assert [(one["name"], one["format"]) for one in after["projects"]] == [("이끼", 1)], after["projects"]
        assert after["notifications"]["format"] == 1 and after["notifications"]["badge"] is False
        assert after["notifications"]["quietUntil"] > time.time(), after["notifications"]
        kept = {name: lab.data / f"{name}-backup-1.json" for name in RECORDS}
        for name in ("projects", "notifications"):
            assert kept[name].read_bytes() == before[name], name
        # Going on with a conversation does not have to write it down again. A new one does.
        lab.panel("이끼")
        lab.click("button", NEW)
        lab.ready()
        assert lab.request("hello MARK-NEW") == ["MARK-NEW"]
        lab.leave()
        assert kept["conversations"].read_bytes() == before["conversations"]
        assert json.loads(path["conversations"].read_text())["format"] == 1
        assert others(lab) == sorted(one.name for one in kept.values()), others(lab)
        lab.again()
        open_settings(lab, "다시 켜기")
        close_settings(lab)
        lab.go_on("이끼", "MARK-NEW")
        assert others(lab) == sorted(one.name for one in kept.values()), others(lab)
    finally:
        lab.close()


def later():
    """Records of a later version: used, a word on why nothing changes, and every byte stays."""
    lab = Lab("later")
    path = {name: lab.data / f"{name}.json" for name in RECORDS}
    try:
        lab.begin("이끼", "MARK-MAIN")
        lab.leave()

        def newer():
            entries = [lab.project(lab.repo), second_project(lab)]
            path["projects"].write_text(json.dumps([{**one, "format": 2, "later": "unknown here"} for one in entries]))
            known = json.loads(path["conversations"].read_text())
            path["conversations"].write_text(json.dumps({**known, "format": 2}))
            path["notifications"].write_text(json.dumps({"badge": False, "alerts": False, "quietUntil": 0, "format": 2}))
        restart_with(lab, newer)
        before = records(lab)
        lab.wait_for("고사리", "projects.json은 더 새로운 버전의 Mossband가 저장했으므로")
        lab.call("get-app-state", shot="projects")
        state = open_settings(lab, "한 시간 끄기")
        assert re.search(r"Dock 배지, Value: 0", state), state[-1500:]
        lab.click("button", "한 시간 끄기")
        lab.wait_for("notifications.json은 더 새로운 버전의 Mossband가 저장했으므로")
        lab.call("get-app-state", shot="settings")
        close_settings(lab)
        unregister_second(lab)
        lab.wait_for("프로젝트를 등록하거나 해제하려면 Mossband를 업데이트하세요")
        lab.call("get-app-state", shot="unregister")
        lab.click("button", "취소")
        lab.click("button", "닫기")
        lab.go_on("이끼", "MARK-MAIN")
        lab.leave()
        lab.panel("이끼")
        lab.click("button", NEW)
        lab.ready()
        assert lab.request("hello MARK-NEW") == ["MARK-NEW"]
        lab.leave()
        lab.wait_for("conversations.json은 더 새로운 버전의 Mossband가 저장했으므로")
        lab.call("get-app-state", shot="conversations")
        assert records(lab) == before
        assert not others(lab), others(lab)

        # A list this version cannot read at all is no damage either.
        restart = json.dumps({"format": 2, "projects": {}})
        lab.quit()
        path["projects"].write_text(restart)
        lab.launch("projects.json은 더 새로운 버전의 Mossband가 저장했으므로")
        lab.call("get-app-state", shot="unreadable")
        assert path["projects"].read_text() == restart
        assert not others(lab), others(lab)
    finally:
        lab.close()


def search_and_resume():
    """Search finds the worktree and its previous conversation with larger text on."""
    lab = Lab("search-and-resume", ["fern"])
    try:
        lab.begin("fern", "MARK-FERN")
        lab.leave()
        thread = lab.record("MARK-FERN").stem[-36:]
        lab.again()
        if "글자 크게, Value: 1" not in lab.wait_for("글자 크게"):
            lab.click("button", "글자 크게")
        lab.wait_for("글자 크게, Value: 1")
        lab.call("hotkey", "--key", "CmdOrCtrl+F")
        label = "이름, 브랜치, 프로젝트"
        state = lab.wait_for(label, "검색 닫기")
        index = next(re.match(r"\s*(\d+)", row)[1] for row in state.splitlines() if label in row)
        lab.call("type-text", "--element-index", index, "--text", "fern")
        lab.wait_for("검색 결과 1개")
        lab.key("Return")
        lab.wait_for("창에서 보기", gone=("검색 닫기",))
        lab.click("button", "창에서 보기")
        lab.wait_for(f"text {os.path.realpath(lab.root / 'fern')}")
        lab.resume("MARK-FERN", thread=thread)
    finally:
        lab.close()


failed = 0
every = {one.__name__: one for one in (own, moved, fails, alike, refused, resume_after_crash, killed, new, fork, elsewhere, recreated, taken,
                                    swapped, side, spoiled2, unnumbered, later, search_and_resume)}
for part in [every[name] for name in sys.argv[3:]] or every.values():
    begun = time.time()
    try:
        part()
        print("ok  ", part.__name__, f"{time.time() - begun:.0f}s", flush=True)
    except Exception as error:
        failed = 1
        print("FAIL", part.__name__, f"{time.time() - begun:.0f}s", repr(error)[:3000], flush=True)
print(json.dumps(tally), flush=True)
sys.exit(failed)
