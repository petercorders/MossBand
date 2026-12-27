"""Drive the real macOS app, Codex CLI and a local fake model in isolated app data.

To prepare an isolated source copy, run:
  python3 scripts/qa/task_native.py --prepare <copied-source>
Build the copy with its own bundled frontend and the tauri/custom-protocol feature.
To verify the resulting executable inside an unsigned app bundle, run:
  python3 scripts/qa/task_native.py <app executable> <new evidence directory> [case ...]
All builds and verification invocations use the repository's heavy-command wrapper.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time

APP_ID = "local.agentoffice.assignmentqa"
ORCA = os.environ.get("ORCA_CLI_COMMAND", "orca")
CODEX = shutil.which("codex", path="/opt/homebrew/bin:/usr/local/bin")
MODEL = Path(__file__).with_name("fake_model.py").resolve()
TEXT = "- 나무 확인 🌿 'single' \"double\" $(touch never-created) ; | & \\\n  둘째 줄\t그대로\n"
PROFILE = ('(version 1)(allow default)(deny network-outbound)'
           '(allow network-outbound (remote ip "localhost:*"))'
           '(allow network-outbound (remote unix-socket))'
           '(allow process-exec (literal "/bin/ps") (with no-sandbox))')

BRIDGE = r'''
fn assignment_checkpoint(phase: &str) {
    let Some(root) = std::env::var_os("MOSSBAND_ASSIGNMENT_QA") else { return };
    let root = std::path::PathBuf::from(root);
    let _ = std::fs::write(root.join(format!("reached-{phase}")), b"");
    while root.join(format!("hold-{phase}")).exists() {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

fn assignment_test_driver(handle: tauri::AppHandle) {
    let Some(root) = std::env::var_os("MOSSBAND_ASSIGNMENT_QA") else { return };
    let root = std::path::PathBuf::from(root);
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(25));
        let Ok(bytes) = std::fs::read(root.join("command.json")) else { continue };
        let _ = std::fs::remove_file(root.join("command.json"));
        let Ok(command) = serde_json::from_slice::<serde_json::Value>(&bytes) else { continue };
        let root = root.clone();
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let Some(window) = app.get_webview_window("office") else { return };
            let serial = command["serial"].clone();
            let send = move |result: String| {
                let value = serde_json::from_str::<serde_json::Value>(&result).unwrap_or_default();
                let json = serde_json::json!({"serial": serial, "value": value});
                if std::fs::write(root.join("answer.part"), json.to_string()).is_ok() {
                    let _ = std::fs::rename(root.join("answer.part"), root.join("answer.json"));
                }
            };
            match command["kind"].as_str() {
                Some("theme") => {
                    let theme = if command["theme"] == "dark" { tauri::Theme::Dark } else { tauri::Theme::Light };
                    send(window.set_theme(Some(theme)).is_ok().to_string());
                }
                Some("size") => {
                    let size = tauri::LogicalSize::new(command["width"].as_f64().unwrap(), command["height"].as_f64().unwrap());
                    send(window.set_size(size).is_ok().to_string());
                }
                _ => {
                    let code = command["code"].as_str().unwrap_or("null");
                    let _ = window.eval_with_callback(code, send);
                }
            }
        });
    });
}

'''


def prepare(source):
    source = source.resolve()
    assert not (source / ".git").exists(), "prepare a source copy without .git"
    main = source / "src-tauri/src/main.rs"
    task = source / "src-tauri/src/task.rs"
    task_updates = {
        "let room = match workspace.create_confirmed(&worktree_id, &name, &expected) {":
            'crate::assignment_checkpoint("before-git");\n        let room = match workspace.create_confirmed(&worktree_id, &name, &expected) {',
        "let launch = (|| {\n            office.assignments()?.created(data, draft, Ok(&room))?;":
            'crate::assignment_checkpoint("after-git");\n        let launch = (|| {\n'
            '            office.assignments()?.created(data, draft, Ok(&room))?;\n'
            '            crate::assignment_checkpoint("ready");',
        "let result = self.start_terminal(workspace, tree, previous_id, resume, size, Some(&draft));":
            'crate::assignment_checkpoint("before-spawn");\n'
            '        let result = self.start_terminal(workspace, tree, previous_id, resume, size, Some(&draft));\n'
            '        crate::assignment_checkpoint("after-spawn");',
    }
    main_updates = {
        "mod task;\n": "mod task;\n" + BRIDGE,
        "let app = tauri::Builder::default()": "let app = tauri::Builder::default()\n        .activate_ignoring_other_apps(false)",
        ".on_page_load(|window, payload| {":
            '.on_page_load(|window, payload| {\n'
            '                    if payload.event() == PageLoadEvent::Finished {\n'
            '                        assignment_checkpoint("page-ready");\n'
            '                    }',
        ".setup(|app| {":
            ".setup(|app| {\n            app.set_activation_policy(tauri::ActivationPolicy::Accessory);\n"
            "            assignment_test_driver(app.handle().clone());",
    }
    for path, updates in [(main, main_updates), (task, task_updates)]:
        raw = path.read_text()
        for before, after in updates.items():
            assert raw.count(before) == 1, (path.name, before)
            raw = raw.replace(before, after)
        path.write_text(raw)
    conf = source / "src-tauri/tauri.conf.json"
    settings = json.loads(conf.read_text())
    settings["identifier"] = APP_ID
    settings["app"]["windows"][0].update(focus=False)
    conf.write_text(json.dumps(settings, indent=2) + "\n")


def until(check, what, seconds=25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        answer = check()
        if answer:
            return answer
        time.sleep(0.12)
    raise AssertionError(what)


def store(path, value):
    stage = path.with_suffix(".part")
    stage.write_text(json.dumps(value))
    stage.replace(path)


class Lab:
    def __init__(self, base, binary, *, trusted=True):
        self.root = base
        self.binary = binary
        self.home, self.repo, self.tools = (self.root / one for one in ("home", "fern-grove", "bin"))
        self.codex = self.home / ".codex"
        self.data = self.home / f"Library/Application Support/{APP_ID}"
        self.log = self.root / "requests.log"
        for path in (self.codex, self.data, self.repo, self.tools, self.root / "tmp"):
            path.mkdir(parents=True)
        self.env = {
            "HOME": str(self.home), "CODEX_HOME": str(self.codex), "TMPDIR": str(self.root / "tmp"),
            "PATH": f"{self.tools}:/opt/homebrew/bin:/usr/bin:/bin", "LANG": "en_US.UTF-8",
            "MOSSBAND_ASSIGNMENT_QA": str(self.root), "PROBE_KEY": "fake-only",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
        }
        self.git("init", "-q", "-b", "main", "--template=")
        (self.repo / "readme.txt").write_text("fixture\n")
        self.git("add", "readme.txt")
        self.git("-c", "user.name=QA", "-c", "user.email=fixture", "commit",
                 "--no-gpg-sign", "-qm", "Fixture")
        common = (self.repo / ".git").resolve()
        meta = common.stat()
        secs, nanos = subprocess.check_output(["/usr/bin/stat", "-f", "%FB", common], text=True).strip().split(".")
        self.project = hashlib.sha256(str(common).encode()).hexdigest()
        store(self.data / "projects.json", [{
            "id": self.project, "name": self.repo.name, "git_dir": str(common),
            "identity": {"device": meta.st_dev, "inode": meta.st_ino, "created": int(secs) * 10**9 + int(nanos)},
            "separate_primary": None,
        }])
        self.daemon = subprocess.Popen([sys.executable, MODEL, self.log], env=self.env,
                                       stdout=subprocess.PIPE, text=True)
        port = int(self.daemon.stdout.readline())
        home_config = f'''cli_auth_credentials_store = "file"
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
'''
        if trusted:
            for folder in (self.repo, self.data / "worktrees" / self.project):
                home_config += f'\n[projects.{json.dumps(str(folder))}]\ntrust_level = "trusted"\n'
        (self.codex / "config.toml").write_text(home_config)
        # The shim can fail before exec, and confines the genuine CLI to localhost.
        # It receives every argument already separated, then exec forwards them unchanged.
        shim = self.tools / "codex"
        fixture = shlex.quote(str(self.root))
        shim.write_text(f'''#!/bin/sh
printf '%s\n' "$$" >> {fixture}/codex.pids
if test "$1" != "--version" && test -f {fixture}/fail-start; then
  echo "Fixture launch refused" >&2
  exit 81
fi
exec /usr/bin/sandbox-exec -p {shlex.quote(PROFILE)} {shlex.quote(CODEX)} "$@"
''')
        shim.chmod(0o700)
        self.serial = 0
        self.app = None

    def git(self, *args):
        return subprocess.check_output(["git", "-C", self.repo, *args], env=self.env, text=True).strip()

    def launch(self, locale="ko"):
        ready = self.root / "reached-page-ready"
        ready.unlink(missing_ok=True)
        with (self.root / "app.log").open("ab") as log:
            self.app = subprocess.Popen(
                [self.binary, "-ApplePersistenceIgnoreState", "YES", "-AppleLanguages", f"({locale})"],
                env=self.env, stdout=log, stderr=log,
            )
        until(ready.exists, "native webview did not load")
        until(lambda: self.js("document.querySelector('#room-select')?.options.length > 0"), "forest did not load")
        # A fully covered WKWebView suspends painting and activity polling. Keep this isolated
        # view moving with paced callbacks while the user's frontmost window keeps its focus.
        condition = self.js('''(() => {
          const covered = document.hidden;
          if (covered) {
            Object.defineProperty(document, "hidden", {get: () => false});
            Object.defineProperty(document, "visibilityState", {get: () => "visible"});
            window.requestAnimationFrame = (draw) => window.setTimeout(() => draw(performance.now()), 50);
            window.cancelAnimationFrame = (id) => window.clearTimeout(id);
            document.dispatchEvent(new Event("visibilitychange"));
          }
          return {covered, focused: document.hasFocus()};
        })()''')
        store(self.root / "window-condition.json", condition)

    def animate_forest(self):
        # Exercise the foreground animation state without activating the test app on the desktop.
        self.js('''(() => {
          document.hasFocus = () => true;
          window.dispatchEvent(new Event("focus"));
          return true;
        })()''')

    def order(self, kind, **fields):
        self.serial += 1
        store(self.root / "command.json", {"kind": kind, "serial": self.serial, **fields})
        def read():
            path = self.root / "answer.json"
            if not path.is_file():
                return None
            answer = json.loads(path.read_text())
            return answer if answer["serial"] == self.serial else None
        return until(read, f"no app response for {kind}", 15)["value"]

    def js(self, code):
        return self.order("eval", code=code)

    def click(self, selector):
        query = json.dumps(selector)
        assert self.js(f'(() => {{ const b = document.querySelector({query}); if (!b || b.disabled || b.hidden) return false; b.click(); return true; }})()'), selector

    def fill(self, selector, value):
        opts = json.dumps([selector, value])
        self.js(f'(([selector, value]) => {{ const field = document.querySelector(selector); field.value = value; field.dispatchEvent(new Event("input", {{bubbles: true}})); return true; }})({opts})')

    def wait_button(self, selector):
        until(lambda: self.js(f'!!document.querySelector({json.dumps(selector)})?.checkVisibility() && !document.querySelector({json.dumps(selector)}).disabled'), selector)

    def create(self, branch, text, *, submit=True):
        self.wait_button("#add-desk")
        self.click("#add-desk")
        self.wait_button("#create-submit")
        self.fill("#create-name", branch)
        self.fill("#create-instruction", text)
        head = self.git("rev-parse", "HEAD")
        assert self.js('document.querySelector("#create-base").title') == head
        if submit:
            self.wait_button("#create-submit")
            self.click("#create-submit")

    def computer(self, action, *args, shot=None):
        flags = ["--max-elements", "500", "--screenshot-scale", "1"] if shot else []
        if not shot and action != "wait":
            flags.append("--no-screenshot")
        done = subprocess.run(
            [ORCA, "computer", action, "--environment", "local", "--app", f"pid:{self.app.pid}", "--json", *args, *flags],
            text=True, capture_output=True, timeout=30, env={**os.environ, "TMPDIR": self.env["TMPDIR"]},
        )
        assert done.returncode == 0, (action, done.stdout[-1800:], done.stderr[-1000:])
        result = json.loads(done.stdout)["result"]
        tree = result.get("snapshot", {}).get("treeText", "")
        if shot:
            screenshot = result["screenshot"]
            destination = self.root / f"{shot}.png"
            if screenshot.get("path"):
                shutil.copyfile(screenshot["path"], destination)
            else:
                destination.write_bytes(base64.b64decode(screenshot["data"].split(",")[-1]))
            (self.root / f"{shot}.txt").write_text(tree)
        return tree

    def room_id(self, name):
        return self.js(f'Array.from(document.querySelector("#room-select").options).find((option) => option.textContent.includes({json.dumps(name)}))?.value')

    def panel(self, branch):
        room = until(lambda: self.room_id(branch), f"no worktree for {branch}")
        if self.js('!document.querySelector("#terminal-panel").hidden'):
            self.click("#terminal-close")
        self.js(f'''(() => {{
          const selector = document.querySelector("#room-select");
          selector.value = {json.dumps(room)};
          selector.dispatchEvent(new Event("change"));
          selector.focus();
          window.dispatchEvent(new KeyboardEvent("keydown", {{code:"Digit2", metaKey:true, cancelable:true}}));
          return true;
        }})()''')
        until(lambda: self.js('!document.querySelector("#terminal-panel").hidden'), "terminal panel did not open")
        return room

    def screen(self):
        return self.js('Array.from(document.querySelectorAll("#terminal-output .xterm-accessibility-tree [role=listitem], #terminal-output .xterm-rows > div"), (r) => r.textContent).join("\\n")') or ""

    def key(self, key):
        self.computer("press-key", "--key", key)

    def clear_prompts(self, *, directory=False, hooks=True):
        if directory:
            until(lambda: re.search(r"(trust.{0,60}(folder|directory|project|workspace)|understand.{0,50}risk)", self.screen(), re.I | re.S),
                  "Codex did not ask to trust the test folder")
            assert self.turns() == [], "a model request preceded directory consent"
            self.computer("get-app-state", shot="directory-trust")
            self.key("Return")
        if hooks:
            def hook_prompt():
                return re.search(r"(trust|review).{0,35}hooks?|hooks?.{0,45}(trust|review)", self.screen(), re.I | re.S)
            until(lambda: hook_prompt() or self.turns(), "Codex did not open the hook review or submit the task")
            if hook_prompt() and not self.turns():
                self.computer("get-app-state", shot="hook-review")
                # Same one-step "trust" choice used by the existing isolated resume suite.
                self.key("Down")
                self.key("Return")

    def turns(self):
        path = self.log.with_suffix(".log.bodies")
        rows = path.read_text().splitlines() if path.exists() else []
        requests = []
        for row in rows:
            if "Generate a concise, single-line task title" in row:
                continue
            try:
                requests.append(json.loads(row)["body"]["input"])
            except (KeyError, json.JSONDecodeError):
                continue
        return requests

    def user_messages(self, request):
        return [
            item["content"][0]["text"] for item in request
            if item.get("role") == "user" and item.get("content") and item["content"][0].get("type") == "input_text"
        ]

    def exact_request(self, text, *, earlier=None):
        requests = until(self.turns, "model did not receive a request")
        seen = self.user_messages(requests[-1])
        assert seen[-1].encode() == text.encode(), (repr(seen[-1][:160]), repr(text[:160]))
        assert sum(text in self.user_messages(req) for req in requests) == 1, "task arrived twice"
        if earlier is not None:
            assert (earlier in seen[:-1]), "the explicit continuation lost its preceding user turn"
        return requests

    def drafts(self):
        records = [json.loads(path.read_text()) for path in sorted((self.data / "assignments").glob("*.json"))]
        return [record for record in records if record["stage"] != "retired"]

    def completed(self):
        return any('"type":"task_complete"' in log.read_text()
                   for log in (self.codex / "sessions").rglob("*.jsonl"))

    def kill(self):
        if self.app and self.app.poll() is None:
            self.app.kill()
            self.app.wait(timeout=8)

    def cleanup_codex(self):
        # Match only processes holding files of this fixture, never sessions belonging to others.
        proc = subprocess.run(["/usr/sbin/lsof", "-t", "+D", str(self.codex)], capture_output=True, text=True)
        for pid in {int(line) for line in proc.stdout.splitlines() if line.isdigit()}:
            if pid not in {os.getpid(), self.daemon.pid}:
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass

    def close(self):
        self.kill()
        self.cleanup_codex()
        self.daemon.terminate()
        self.daemon.wait(timeout=8)


def first(lab):
    lab.launch()
    lab.animate_forest()
    lab.order("theme", theme="light")
    task = TEXT + "SLOW MOSSBAND-ARGUMENT-PROBE-742"
    lab.create("first-task", task, submit=False)
    lab.computer("wait", "--text", "맡길 일", "--timeout", "8000")
    tree = lab.computer("get-app-state", shot="create-light")
    assert "맡길 일" in tree, tree[-1200:]
    # Two native WebKit submit events in the same turn must claim the same action only once.
    lab.js('document.querySelector("#create-form").requestSubmit(); document.querySelector("#create-form").requestSubmit(); true')
    until(lambda: lab.js('document.querySelector("#robot-task-text").textContent.includes("나무 확인")'), "assigned task did not appear in the bubble")
    assert lab.js('document.querySelector("#terminal-panel").hidden')
    lab.computer("get-app-state", shot="resident-assigned")
    lab.panel("first-task")
    lab.clear_prompts(directory=True)
    lab.exact_request(task)
    lab.click("#terminal-close")
    until(lambda: lab.js('document.querySelector("#robot-task-text").textContent.includes("나무 확인")'), "active task did not appear after trust")
    lab.computer("get-app-state", shot="resident-working")
    assert not (lab.data / "worktrees" / lab.project / "first-task" / "never-created").exists()
    pids = set((lab.root / "codex.pids").read_text().split())
    visibility = []
    for pid in pids:
        command = subprocess.run(["/bin/ps", "-ww", "-p", pid, "-o", "command="], capture_output=True, text=True).stdout
        visibility.append(str(lab.root) in command and "MOSSBAND-ARGUMENT-PROBE-742" in command)
    assert any(visibility), "argv visibility was not observed"
    # The hook receipt is best effort, but a verified receipt should clear the app copy.
    until(lambda: not lab.drafts(), "first verified task still retained", seconds=12)


def long(lab):
    lab.launch("en")
    lab.order("size", width=720, height=560)
    lab.order("theme", theme="dark")
    lab.create("long-task", "🍃" * 8193, submit=False)
    assert lab.js('document.querySelector("#create-submit").disabled')
    assert "32 KiB" in lab.js('document.querySelector("#create-error").textContent')
    assert not lab.drafts()
    lab.computer("get-app-state", shot="limit-dark-narrow")
    task = TEXT + "a" * (32768 - len(TEXT.encode()))
    lab.fill("#create-instruction", task)
    lab.click("#create-submit")
    lab.panel("long-task")
    lab.clear_prompts()
    lab.exact_request(task)


def login(lab):
    config = lab.codex / "config.toml"
    raw = config.read_text()
    config.write_text(raw.replace('env_key = "PROBE_KEY"', 'requires_openai_auth = true'))
    text = TEXT + "MOSSBAND-LOGIN-PROBE-263"
    lab.launch("en")
    lab.create("login-task", text)
    lab.panel("login-task")
    until(lambda: re.search(r"sign in with (chatgpt|device)|provide your (openai )?api key",
                            lab.screen(), re.I), "Codex did not show isolated login")
    assert "MOSSBAND-LOGIN-PROBE-263" not in lab.screen()
    assert not lab.turns()
    assert lab.drafts()[0]["text"] == text
    lab.computer("get-app-state", shot="login")


def failed(lab):
    (lab.root / "fail-start").touch()
    lab.launch()
    lab.create("kept-tree", TEXT)
    until(lambda: lab.room_id("kept-tree"), "worktree was lost after start failure")
    until(lab.drafts, "confirmed text was lost")
    assert not lab.turns()
    assert lab.drafts()[0]["text"] == TEXT
    lab.panel("kept-tree")
    (lab.root / "fail-start").unlink()
    lab.wait_button("#terminal-task-recover")
    lab.click("#terminal-task-recover")
    assert lab.js('document.querySelector("#terminal-instruction").value') == TEXT
    revised = TEXT + "다른 나무까지 확인해 주세요."
    lab.fill("#terminal-instruction", revised)
    lab.click("#terminal-start")
    lab.clear_prompts()
    lab.exact_request(revised)
    assert all(draft["text"] != TEXT for draft in lab.drafts())


def interrupted(lab, phase):
    (lab.root / f"hold-{phase}").touch()
    lab.launch()
    lab.create(f"stopped-{phase}", TEXT)
    until(lambda: (lab.root / f"reached-{phase}").exists(), f"did not reach {phase}")
    if phase == "after-spawn":
        # The webview confirmation is still waiting. Open the real PTY without starting it again.
        lab.js('document.querySelector("#create-dialog").close(); document.querySelector("#refresh").click(); true')
        lab.panel(f"stopped-{phase}")
        lab.clear_prompts()
        lab.exact_request(TEXT)
    lab.kill()
    lab.cleanup_codex()
    (lab.root / f"hold-{phase}").unlink()
    lab.launch()
    if phase == "before-git":
        assert not lab.room_id(f"stopped-{phase}")
    else:
        until(lambda: lab.room_id(f"stopped-{phase}"), "worktree disappeared during recovery")
    assert len(lab.turns()) == (1 if phase == "after-spawn" else 0)
    if phase == "after-git":
        lab.panel(f"stopped-{phase}")
        lab.wait_button("#terminal-start")
        assert lab.js('document.querySelector("#terminal-task-recover").hidden')
        assert lab.js('document.querySelector("#terminal-instruction").value') == ""
        assert not lab.turns()
        lab.click("#terminal-close")
    lab.click("#information")
    lab.click("#information-task-details summary")
    until(lambda: lab.js('document.querySelector("#information-task-drafts textarea")?.value === ' + json.dumps(TEXT)), "no preserved task in Information")
    wording = lab.js('document.querySelector("#information-task-drafts li p").textContent')
    expected = {
        "ready": "아직 맡기지 않은",
        "before-git": "자리 만들기 확인",
        "after-git": "자리 만들기 확인",
    }.get(phase, "도착했는지 확인할 수 없습니다")
    assert expected in wording, wording
    lab.computer("get-app-state", shot="recovered")


def previous(lab, resume):
    lab.launch()
    old = "old-turn MARK-OLD"
    lab.panel(lab.repo.name)
    lab.wait_button("#terminal-start")
    lab.fill("#terminal-instruction", old)
    lab.click("#terminal-start")
    lab.clear_prompts()
    lab.exact_request(old)
    until(lab.completed, "the first conversation did not finish")
    lab.computer("type-text", "--text", "/quit")
    lab.key("Return")
    lab.wait_button("#terminal-resume")
    lab.fill("#terminal-instruction", TEXT)
    assert lab.js('document.querySelector("#terminal-resume").textContent') == "이어서 일 맡기기"
    assert lab.js('document.querySelector("#terminal-start").textContent') == "새 대화에 일 맡기기"
    assert len(lab.turns()) == 1
    lab.click("#terminal-resume" if resume else "#terminal-start")
    until(lambda: len(lab.turns()) >= 2, "selected conversation received no task")
    requests = lab.exact_request(TEXT, earlier=old if resume else None)
    if not resume:
        assert old not in lab.user_messages(requests[-1])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", type=Path)
    parser.add_argument("binary", type=Path, nargs="?")
    parser.add_argument("out", type=Path, nargs="?")
    parser.add_argument("cases", nargs="*")
    args = parser.parse_args()
    if args.prepare:
        prepare(args.prepare)
        return 0
    assert args.binary and args.out and CODEX
    out = args.out.resolve()
    out.mkdir()
    cases = {"first": first, "long": long, "login": login, "failed": failed,
             "resume": lambda lab: previous(lab, True), "new": lambda lab: previous(lab, False)}
    for phase in ["before-git", "after-git", "ready", "before-spawn", "after-spawn"]:
        cases[phase] = lambda lab, phase=phase: interrupted(lab, phase)
    failed_count = 0
    for index, name in enumerate(args.cases or cases):
        lab = Lab(out / f"{index}-{name}", args.binary.resolve(), trusted=name != "first")
        try:
            cases[name](lab)
            print("ok  ", name, flush=True)
        except Exception as error:
            failed_count += 1
            print("FAIL", name, repr(error), flush=True)
            if lab.app and lab.app.poll() is None:
                try:
                    (lab.root / "terminal.txt").write_text(lab.screen())
                    lab.computer("get-app-state", shot="failed")
                except Exception as detail:
                    print("fixture evidence", name, repr(detail), flush=True)
        finally:
            lab.close()
    return bool(failed_count)


if __name__ == "__main__":
    sys.exit(main())
