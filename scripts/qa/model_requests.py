"""Counts the model requests Codex makes for the same actions in a plain terminal and in Mossband (M-27).

  python3 scripts/qa/model_requests.py plain <new empty folder> [reps] [idle seconds]
  python3 scripts/qa/model_requests.py mossband <new empty folder> [reps] [idle seconds] <Mossband.app> [trust|no-trust]
  python3 scripts/qa/model_requests.py compare <plain folder> <mossband folder>

"compare" reads both runs and sets their request bodies side by side, in order and by kind, with the
run's folder, ids and times taken out. It exits with 1 when they differ or a run did not finish.

Both run the installed Codex CLI with its own temporary HOME, a throwaway repository and
scripts/qa/fake_model.py, inside a sandbox that only reaches this machine. No account is used.
CONTROL=1 with "plain" adds hooks of our own that the count has to catch: one puts a marked line into
the conversation and one asks for one more turn.
RESUME=1 with both arms also ends the session, goes on with its conversation (`codex resume <id>` in the
terminal, the button in Mossband) and sends more requests, as often as the other steps (M-16).
"plain" drives `codex --cd <repository>` in a pseudo terminal; "mossband" drives the real app, built
with background-window.patch, through `orca computer`. result.json has the requests of every step.
"""
import fcntl, hashlib, json, os, pathlib, pty, re, select, shutil, signal, struct, subprocess, sys, termios, threading, time


def bodies(folder):
    """Every request of a run, by kind, without what differs from one run to the next."""
    found = {}
    for line in (folder / "requests.log.bodies").read_text().splitlines():
        one = json.loads(line)
        body = {key: value for key, value in one["body"].items() if key not in ("client_metadata", "prompt_cache_key")}
        text = json.dumps(body, ensure_ascii=False, sort_keys=True).replace(str(folder), "<run>")
        for pattern, name in ((r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "<id>"),
                              (r'"(id|call_id)": "[^"]*"', r'"\1": "<id>"'),
                              (r"Chunk ID: \w+", "Chunk ID: <id>"),
                              (r"Wall time: [0-9.]+ seconds", "Wall time: <time>"),
                              (r"Worked for [0-9a-z ]+", "Worked for <time>")):
            text = re.sub(pattern, name, text)
        kind = f"{one['path']} {'title' if 'Generate a concise, single-line task title' in line else 'turn'}"
        found.setdefault(kind, []).append(text)
    return found


def compare(plain, mossband):
    wrong = False
    for folder in (plain, mossband):
        result = json.loads((folder / "result.json").read_text())
        made = sum(one["made"] for one in result["steps"])
        short = [one for one in result["steps"] if one["made"] < one["expected"]]
        # The idle wait is the last step, and a step is written down only when it got through.
        complete = result["steps"][-1]["step"].startswith("idle")
        print(f"{folder.name}: complete={complete} requests={result['requests']} in steps={made}")
        wrong |= not complete or made != result["requests"] or bool(short)
    a, b = bodies(plain), bodies(mossband)
    for kind in sorted(a.keys() | b.keys()):
        left, right = a.get(kind, []), b.get(kind, [])
        differing = [number for number, (one, other) in enumerate(zip(left, right)) if one != other]
        print(f"{kind}: plain {len(left)}, mossband {len(right)}, differing {len(differing)}")
        if differing:
            one, other = left[differing[0]], right[differing[0]]
            at = next((i for i, (x, y) in enumerate(zip(one, other)) if x != y), min(len(one), len(other)))
            print("  first:", differing[0], "\n  plain   ", one[at - 120:at + 200], "\n  mossband", other[at - 120:at + 200])
        wrong |= len(left) != len(right) or bool(differing)
    outputs = {}
    for text in b.get("/v1/responses turn", []):
        last = json.loads(text)["input"][-1]
        if last.get("type", "").endswith("_output"):
            key = json.dumps(last.get("output"), ensure_ascii=False)[:160]
            outputs[key] = outputs.get(key, 0) + 1
    # What the tools, approvals and questions came to, so that a refused one is seen.
    print("tool results:", json.dumps(outputs, ensure_ascii=False, indent=1))
    return int(wrong)


arm = sys.argv[1]
if arm == "compare":
    sys.exit(compare(*(pathlib.Path(folder).resolve() for folder in sys.argv[2:4])))
root = pathlib.Path(sys.argv[2]).resolve()
reps = int(sys.argv[3]) if len(sys.argv) > 3 else 20
idle = int(sys.argv[4]) if len(sys.argv) > 4 else 600
app = pathlib.Path(sys.argv[5]).resolve() if arm == "mossband" else None
trust = sys.argv[6] if len(sys.argv) > 6 else "trust"
here = pathlib.Path(__file__).resolve().parent
root.mkdir(parents=True, exist_ok=True)
assert not any(root.iterdir()), f"{root} is not empty"
repo, home, tools, shots = (root / name for name in ("이끼", "home", "bin", "shots"))
for folder in (repo, home / ".codex", tools, shots):
    folder.mkdir(parents=True)
(repo / "readme.txt").write_text("fixture\n")
for args in (["init", "-q", "-b", "main"], ["add", "."],
             ["-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "Fixture"]):
    subprocess.run(["git", "-C", str(repo), *args], check=True)

log = root / "requests.log"
model = subprocess.Popen([sys.executable, here / "fake_model.py", log], stdout=subprocess.PIPE, text=True)
port = int(model.stdout.readline())
(home / ".codex/config.toml").write_text(f'''cli_auth_credentials_store = "file"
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
[projects."{os.path.realpath(repo)}"]
trust_level = "trusted"
''')
control = os.environ.get("CONTROL") == "1"
if control:
    (root / "add.sh").write_text("cat >/dev/null; echo MOSSBAND-control\n")
    # Blocks the first stop only, so exactly one more turn follows.
    (root / "again.sh").write_text(
        f"cat >/dev/null; [ -e '{root}/blocked' ] && exit 0; touch '{root}/blocked'\n"
        """echo '{"decision":"block","reason":"once more"}'\n""")
    with open(home / ".codex/config.toml", "a") as config:
        for event, script in (("UserPromptSubmit", "add.sh"), ("Stop", "again.sh")):
            config.write(f"[[hooks.{event}]]\n[[hooks.{event}.hooks]]\ntype = \"command\"\n"
                         f"command = \"/bin/sh '{root / script}'\"\n")
profile = ('(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
           '(allow network-outbound (remote unix-socket))(allow process-exec (literal "/bin/ps") (with no-sandbox))')
codex = shutil.which("codex", path="/opt/homebrew/bin:/usr/local/bin")
# The wrapper records the arguments each arm really passed, then adds only the sandbox.
(tools / "codex").write_text(f"""#!/bin/sh
printf '%s\\n' "$*" >> '{root}/argv.log'
exec /usr/bin/sandbox-exec -p '{profile}' {codex} "$@"
""")
(tools / "codex").chmod(0o755)
env = {"HOME": str(home), "CODEX_HOME": str(home / ".codex"), "PATH": f"{tools}:/opt/homebrew/bin:/usr/bin:/bin", "LANG": "ko_KR.UTF-8",
       "PROBE_KEY": "not-a-real-key", "TMPDIR": os.environ["TMPDIR"]}
steps = []
activity = {}


def count():
    return sum(1 for line in log.read_text().splitlines() if line[:1].isdigit()) if log.exists() else 0


def kinds():
    """Turn requests and the ones Codex makes about a session by itself, and any text of Mossband's."""
    found, marked = {}, []
    path = pathlib.Path(f"{log}.bodies")
    for line in path.read_text().splitlines() if path.exists() else []:
        one = json.loads(line)
        title = "Generate a concise, single-line task title" in line
        kind = f"{one['path']} {'title' if title else 'turn'}"
        found[kind] = found.get(kind, 0) + 1
        # The hooks' command names the app and this flag; none of it may reach the model.
        if any(mark in line for mark in ("--codex-hook", "MOSSBAND", "agent-office", "Mossband")):
            marked.append(one["number"])
    return found, marked


def step(name, action, expected, settle=4):
    """Runs one action, waits for the requests it must cause, then watches for any more."""
    before = count()
    action()
    end = time.time() + 30
    while count() - before < expected:
        assert time.time() < end, f"{name}: {count() - before} of {expected} requests\n{screen()}"
        time.sleep(.2)
    time.sleep(settle)
    made = count() - before
    steps.append({"step": name, "expected": expected, "made": made})
    print(f"{name}: {made} (expected {expected})", flush=True)


class Plain:
    """`codex --cd <repository>`, as typed in a terminal."""

    def start(self, *going_on):
        self.output = b""
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(repo)
            os.execve(tools / "codex", ["codex", *going_on, "--cd", str(repo)],
                      {**env, "CODEX_HOME": str(home / ".codex"), "TERM": "xterm-256color", "COLORTERM": "truecolor"})
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
        self.reading = True
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        answers = ((b"\x1b[6n", b"\x1b[1;1R"), (b"\x1b[c", b"\x1b[?1;2c"),
                   (b"\x1b]10;?", b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\"), (b"\x1b]11;?", b"\x1b]11;rgb:0000/0000/0000\x1b\\"))
        while self.reading:
            try:
                if not select.select([self.fd], [], [], .1)[0]:
                    continue
                chunk = os.read(self.fd, 65536)
            except (OSError, ValueError):
                return
            if not chunk:
                return
            self.output += chunk
            for question, answer in answers:
                for _ in range(chunk.count(question)):
                    os.write(self.fd, answer)

    def text(self):
        return re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b.", " ",
                      self.output.decode(errors="replace"))[-1500:]

    def type(self, line):
        os.write(self.fd, line.encode())
        time.sleep(.6)
        os.write(self.fd, b"\r")

    def key(self, name):
        os.write(self.fd, {"Return": b"\r", "Down": b"\x1b[B", "y": b"y", "Escape": b"\x1b"}[name])

    def stop(self):
        self.reading = False
        for sig in (signal.SIGHUP, signal.SIGKILL):
            try:
                os.kill(self.pid, sig)
            except ProcessLookupError:
                pass
            time.sleep(.5)
        self.reader.join()
        os.waitpid(self.pid, 0)
        os.close(self.fd)

    def restart(self, *going_on):
        # The same way out as in the app, so both arms give Codex the same chance to say goodbye.
        self.type("/quit")
        end = time.time() + 20
        while not os.waitpid(self.pid, os.WNOHANG)[0]:
            assert time.time() < end, self.text()
            time.sleep(.2)
        self.reading = False
        self.reader.join()
        os.close(self.fd)
        self.start(*going_on)

    def resume(self):
        # The record of the conversation is named after its id.
        record = max((home / ".codex/sessions").rglob("*.jsonl"), key=lambda path: path.stat().st_mtime)
        self.restart("resume", record.stem[-36:])

    def screen(self):
        return self.text()


class Mossband:
    """The same Codex, started by the app's own button and typed into through its terminal."""

    def __init__(self):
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
        self.shot = 0

    def call(self, *args):
        for attempt in range(4):
            done = subprocess.run(["orca", "computer", *args, "--app", f"pid:{self.app.pid}", "--json", "--no-screenshot"],
                                  capture_output=True, text=True)
            if not done.returncode:
                return json.loads(done.stdout)["result"].get("snapshot", {}).get("treeText", "")
            # A stale element number is the usual failure; reading again gives new ones.
            time.sleep(.5)
        raise RuntimeError((args, done.stdout[-600:]))

    def screen(self):
        done = subprocess.run(["orca", "computer", "get-app-state", "--app", f"pid:{self.app.pid}", "--json"],
                              capture_output=True, text=True)
        if done.returncode:
            return done.stdout[-600:]
        result = json.loads(done.stdout)["result"]
        self.shot += 1
        shot = shots / f"{self.shot}.png"
        shutil.copy(result["screenshot"]["path"], shot)
        return f"{shot}\n{result['snapshot']['treeText'][-1500:]}"

    def element(self, *words, seconds=12):
        end = time.time() + seconds
        while True:
            tree = self.call("get-app-state")
            found = next((re.match(r"\s*(\d+)", line)[1] for line in tree.splitlines()
                          if re.match(r"\s*\d+ ", line) and all(word in line for word in words)), None)
            if found:
                return found
            assert time.time() < end, (words, tree)
            time.sleep(.3)

    def click(self, *words):
        for attempt in range(3):
            try:
                return self.call("click", "--element-index", self.element(*words))
            except RuntimeError:
                if attempt == 2:
                    raise

    def start(self):
        with open(root / "app.log", "a") as app_log:
            self.app = subprocess.Popen([app / "Contents/MacOS/agent-office", "-AppleLanguages", "(ko)"], env=env, stdout=app_log, stderr=app_log)
        self.click("button", "이끼,", "선택")
        self.click("button", "창에서 보기")
        self.click("button", "Codex 시작")

    def type(self, line):
        self.call("type-text", "--element-index", self.element("터미널 입력"), "--text", line)
        time.sleep(.4)
        self.key("Return")

    def key(self, name):
        self.call("press-key", "--key", name)

    def restart(self):
        self.type("/quit")
        self.click("button", "Codex 다시 시작")

    def resume(self):
        self.type("/quit")
        self.click("button", "이전 대화 이어서")

    def panel(self):
        self.click("button", "세션 패널 닫기")
        time.sleep(.5)
        # The seat is still selected, so its bubble offers the session again.
        self.click("button", "창에서 보기")

    def hide(self):
        for action in ("hide", "unhide"):
            subprocess.run(["osascript", "-l", "JavaScript", "-e",
                            "ObjC.import('AppKit'); $.NSRunningApplication"
                            f".runningApplicationWithProcessIdentifier({self.app.pid}).{action}"],
                           check=True, capture_output=True)
            time.sleep(1.5)

    def stop(self):
        self.app.kill()
        self.app.wait()


session = Plain() if arm == "plain" else Mossband()
screen = session.screen


def ready():
    time.sleep(7)


def review():
    """Codex asks once about hooks it has not seen: only Mossband's session brings any."""
    if arm != "mossband" and not control:
        return
    # The second choice trusts them all, the third goes on without.
    for key in ["Down"] * (1 if trust == "trust" else 2) + ["Return"]:
        session.key(key)
        time.sleep(.5)
    time.sleep(4)


try:
    def first():
        session.start()
        ready()
        review()

    step("start", first, 0)
    for number in range(2, reps + 1):
        # Without trust, Codex asks again at every start.
        step("start", lambda: (session.restart(), ready(), trust == "no-trust" and review()), 0, settle=1)
    for number in range(reps):
        step("request", lambda: session.type(f"hello {number}"), 1)
    seen = []
    for number in range(reps):
        def use_tool():
            before = count()
            session.type(f"TOOL {number}")
            end = time.time() + 30
            while count() - before < 2:
                assert time.time() < end, screen()
                time.sleep(.2)
            if arm == "mossband":
                # Only a trusted hook that ran can put this sentence there; without one it reads "작업 정보 없음".
                time.sleep(2)
                seen.append("응답을 마치고 대기 중" in session.call("get-app-state"))

        step("tool", use_tool, 2)
    if arm == "mossband":
        activity.update(answered_shown=sum(seen), of=len(seen))
    for number in range(reps):
        def approve():
            before = count()
            session.type(f"APPROVE {number}")
            end = time.time() + 30
            while count() == before:
                assert time.time() < end, screen()
                time.sleep(.2)
            time.sleep(2.5)
            session.key("Return")

        step("approval", approve, 2)
    session.type("/plan")
    time.sleep(3)
    for number in range(reps):
        def ask():
            before = count()
            session.type(f"ASK {number}")
            end = time.time() + 30
            while count() == before:
                assert time.time() < end, screen()
                time.sleep(.2)
            time.sleep(2.5)
            session.key("Return")

        step("question", ask, 2)
    if arm == "mossband":
        for number in range(reps):
            step("panel close and open", session.panel, 0, settle=1)
        for number in range(reps):
            step("hide and show", session.hide, 0, settle=1)
    if os.environ.get("RESUME") == "1":
        for number in range(reps):
            step("resume", lambda: (session.resume(), ready()), 0)
            step("request after resume", lambda: session.type(f"again {number}"), 1)
    print(screen().splitlines()[0] if arm == "mossband" else "", flush=True)
    step(f"idle {idle}s", lambda: time.sleep(idle), 0)
finally:
    totals = {}
    for one in steps:
        name = totals.setdefault(one["step"], {"runs": 0, "expected": 0, "made": 0})
        name["runs"] += 1
        name["expected"] += one["expected"]
        name["made"] += one["made"]
    found, marked = kinds()
    summary = {"arm": arm, "trust": trust if arm == "mossband" else None, "reps": reps, "idle": idle,
               "requests": count(), "kinds": found, "bodies_with_mossband_text": marked,
               "activity_from_hooks": activity, "totals": totals}
    (root / "result.json").write_text(json.dumps({**summary, "steps": steps}, indent=1))
    print(json.dumps(summary), flush=True)
    if hasattr(session, "app" if arm == "mossband" else "pid"):
        session.stop()
    model.kill()
    # A plain Codex leaves a background server behind. Only processes holding files of this run's HOME end.
    for sig in (signal.SIGTERM, signal.SIGKILL):
        held = subprocess.run(["lsof", "-t", "+D", str(home)], capture_output=True, text=True).stdout.split()
        for pid in {int(one) for one in held} - {os.getpid()}:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
        time.sleep(1.5)
