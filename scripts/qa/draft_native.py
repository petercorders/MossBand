"""Drive the editor in a disposable macOS build and kill only its own processes.

Run these commands under heavy.sh. Build from the prepared copy with the shared QA target.

    python3 scripts/qa/draft_native.py prepare <new copy directory>
    npm run build
    TAURI_CONFIG="$(cat draft-qa-config.json)" cargo build --locked --features tauri/custom-protocol --manifest-path src-tauri/Cargo.toml
    python3 scripts/qa/draft_native.py test <built executable> <new results directory>
    python3 scripts/qa/draft_native.py recovery <built executable> <new results directory>
    python3 scripts/qa/draft_native.py tabs <built executable> <new results directory>
    python3 scripts/qa/draft_native.py lines <built executable> <new results directory>
    python3 scripts/qa/draft_native.py finder <built executable> <new results directory> <test volume>
    python3 scripts/qa/draft_native.py races <built executable> <new results directory>
    python3 scripts/qa/draft_native.py volumes <built executable> <new results directory> <checkout volume> <app-data volume>

The copy gets a different bundle identifier, a WebView driver, and pause points for
the kill cases. The editor and its Tauri commands still do the real work. Every app
runs with an isolated home and a fake Codex executable.
"""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import plistlib
import random
import re
import shutil
import signal
import statistics
import subprocess
import time


ROOT = Path(__file__).resolve().parents[2]
IDENTIFIER = "local.agentoffice.draftqa"
BRIDGE = '''
fn draft_qa_pause(point: &str) {
    let Some(home) = std::env::var_os("MOSSBAND_DRAFT_QA") else { return };
    let home = std::path::PathBuf::from(home);
    let gate = home.join("gate");
    if std::fs::read_to_string(&gate).as_deref().ok() != Some(point) { return; }
    let _ = std::fs::write(home.join("paused"), point);
    while std::fs::read_to_string(&gate).as_deref().ok() == Some(point) {
        std::thread::sleep(std::time::Duration::from_millis(4));
    }
}

fn draft_qa_driver(app: &tauri::App) {
    let Some(home) = std::env::var_os("MOSSBAND_DRAFT_QA") else { return };
    let home = std::path::PathBuf::from(home);
    let window = app.get_webview_window("office").expect("QA window");
    let handle = app.handle().clone();
    std::thread::spawn(move || loop {
        if std::fs::remove_file(home.join("terminate")).is_ok() {
            let _ = handle.run_on_main_thread(crate::quit::draft_qa_terminate);
        }
        let command = home.join("command.json");
        if let Ok(json) = std::fs::read_to_string(&command) {
            let _ = std::fs::remove_file(command);
            if let Ok((id, script)) = serde_json::from_str::<(usize, String)>(&json) {
                let home = home.clone();
                let js = format!("(() => {{try {{ return {{ value: ({script}) }}; }} catch (error) {{ return {{ error: String(error) }}; }} }})()");
                let _ = window.eval_with_callback(js, move |value| {
                    let value = serde_json::from_str::<serde_json::Value>(&value).unwrap_or(serde_json::Value::Null);
                    let _ = std::fs::write(home.join("answer-pending"), serde_json::to_vec(&(id, value)).unwrap());
                    let _ = std::fs::rename(home.join("answer-pending"), home.join("answer.json"));
                });
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    });
}
'''
TERMINATE = '''
pub(crate) fn draft_qa_terminate() {
    use crate::appkit::{Object, Selector};
    extern "C" {
        fn objc_msgSend();
    }
    unsafe {
        let shared: extern "C" fn(Object, Selector) -> Object =
            std::mem::transmute(objc_msgSend as *const ());
        let terminate: extern "C" fn(Object, Selector, Object) =
            std::mem::transmute(objc_msgSend as *const ());
        let class = objc_getClass(c"NSApplication".as_ptr());
        let app = shared(class, sel_registerName(c"sharedApplication".as_ptr()));
        terminate(app, sel_registerName(c"terminate:".as_ptr()), std::ptr::null_mut());
    }
}
'''


def replace(path, original, replacement):
    source = path.read_text()
    assert source.count(original) == 1, (path.name, original)
    path.write_text(source.replace(original, replacement))


def prepare(copy):
    copy.mkdir()
    names = subprocess.check_output(
        ["git", "ls-files", "-coz", "--exclude-standard", "--", ".", ":(exclude).tmp"], cwd=ROOT)
    for name in filter(None, names.decode().split("\0")):
        source = ROOT / name
        if source.is_file():
            dest = copy / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, dest)
    config = json.loads((copy / "src-tauri/tauri.conf.json").read_text())
    windows = config["app"]["windows"]
    windows[0]["focus"] = False
    # Keep tauri.conf.json intact so the frontend can verify the shipped notices.
    (copy / "draft-qa-config.json").write_text(json.dumps({"identifier": IDENTIFIER, "app": {"windows": windows}}))
    rust = copy / "src-tauri/src"
    replace(rust / "main.rs", "fn main() {", BRIDGE + "\nfn main() {")
    quit = rust / "quit.rs"
    replace(quit, "    match APP.get() {", "    let decision = match APP.get() {")
    replace(quit, "        _ => NOW,\n    }", '''        _ => NOW,
    };
    if let Some(home) = std::env::var_os("MOSSBAND_DRAFT_QA") {
        let _ = std::fs::write(std::path::PathBuf::from(home).join("appkit-decision"), decision.to_string());
    }
    decision''')
    quit.write_text(quit.read_text() + TERMINATE)
    replace(rust / "main.rs", "let app = tauri::Builder::default()", "let app = tauri::Builder::default().activate_ignoring_other_apps(false)")
    replace(rust / "main.rs", "let window = &app.config().app.windows[0];", "app.set_activation_policy(tauri::ActivationPolicy::Accessory);\n            let window = &app.config().app.windows[0];")
    replace(rust / "main.rs", "                    if payload.event() == PageLoadEvent::Started {", '''                    if payload.event() == PageLoadEvent::Finished {
                        if let Some(home) = std::env::var_os("MOSSBAND_DRAFT_QA") {
                            let _ = std::fs::write(std::path::PathBuf::from(home).join("page-ready"), b"ready");
                        }
                    }
                    if payload.event() == PageLoadEvent::Started {''')
    replace(rust / "main.rs", "quit::guard_termination(app.handle());", "quit::guard_termination(app.handle());\n            draft_qa_driver(app);")
    replace(rust / "main.rs", "office.drafts.open(&data, root, &path, discard)", 'if path == "next.txt" { draft_qa_pause("switch"); }\n        office.drafts.open(&data, root, &path, discard)')
    replace(rust / "editor.rs", "    before_swap();", '    before_swap();\n    crate::draft_qa_pause("save");')
    replace(rust / "editor.rs", "    after_swap();", '    after_swap();\n    crate::draft_qa_pause("finder");')
    rollback = rust / "editor/recovery.rs"
    if "before_swap(attempt);" in rollback.read_text():
        replace(rollback, "            before_swap(attempt);", '''            before_swap(attempt);
            crate::draft_qa_pause(["rollback", "compensation", "last-exchange"][attempt]);''')
    elif "pub fn rollback(" in rollback.read_text():
        replace(rollback, "        before_swap();", '        before_swap();\n        crate::draft_qa_pause("rollback");')
    else:
        replace(rust / "editor.rs", "        before_rollback();", '        before_rollback();\n        crate::draft_qa_pause("rollback");')
    replace(rust / "editor/draft.rs", "            write(&mut file, bytes).map_err(disk_fault)?;", '            write(&mut file, bytes).map_err(disk_fault)?;\n            crate::draft_qa_pause("checkpoint");')
    main = copy / "src/main.ts"
    replace(main, 'watchDisplay(element<HTMLButtonElement>("large-text")', '''Object.assign(window, { async draftQAOpenEditor() {
  const room = snapshot?.rooms[0];
  if (!room) return;
  const editor = await getEditor();
  editor.open(room);
} });
watchDisplay(element<HTMLButtonElement>("large-text")''')
    ts = copy / "src/editor.ts"
    replace(ts, '    void invoke("quit_unsaved",', '    if (!Reflect.get(window, "draftQAHoldUnsaved")) void invoke("quit_unsaved",')
    replace(ts, '    if (buffer.writingDraft) return buffer.writingDraft;', '''    if (Reflect.get(window, "draftQAHoldUnsaved") || Reflect.get(window, "draftQASkip")) return Promise.resolve(false);
    if (buffer.writingDraft) return buffer.writingDraft;''')
    replace(ts, '      view.contentDOM.addEventListener("compositionstart",', '''      const qaView = view;
      Object.assign(window, { draftQAContents: () => this.view?.state.sliceDoc(),
      draftQADrained: () => [...this.tabs.values()].every((tab) => !tab.writingDraft),
      draftQARoom: () => this.room,
      draftQAType(text: string) {
      if (qaView.state.readOnly) throw new Error("QA buffer is read-only");
      const start = performance.now();
      qaView.dispatch({ changes: { from: qaView.state.doc.length, insert: text } });
      return performance.now() - start;
    } });
      view.contentDOM.addEventListener("compositionstart",''')


def eventually(action, seconds=12):
    end = time.monotonic() + seconds
    while True:
        result = action()
        if result:
            return result
        assert time.monotonic() < end, "timed out waiting for the test app"
        time.sleep(.02)


def make_app(binary, out):
    app = out / "Mossband Draft QA.app" / "Contents"
    (app / "MacOS").mkdir(parents=True)
    exe = app / "MacOS/agent-office"
    shutil.copy2(binary, exe)
    with (app / "Info.plist").open("wb") as file:
        plistlib.dump({"CFBundleExecutable": "agent-office", "CFBundleName": "Mossband Draft QA",
                       "CFBundleIdentifier": IDENTIFIER, "CFBundlePackageType": "APPL"}, file)
    return exe


class Lab:
    def __init__(self, app, folder, checkout=None, large=False, home=None):
        self.app, self.folder = app, folder
        folder.mkdir(parents=True)
        self.home = home or folder / "home"
        self.repo = checkout or folder / "checkout"
        self.data = self.home / "Library/Application Support" / IDENTIFIER
        self.data.mkdir(parents=True)
        tools = self.home / "bin"
        tools.mkdir()
        shutil.copy2(ROOT / "scripts/qa/codex", tools / "codex")
        codex_home = self.home / "codex-home"
        codex_home.mkdir()
        self.env = {"HOME": str(self.home), "CFFIXED_USER_HOME": str(self.home),
                    "CODEX_HOME": str(codex_home), "PATH": f"{tools}:/usr/bin:/bin",
                    "LANG": "en_US.UTF-8", "TMPDIR": os.environ["TMPDIR"], "MOSSBAND_DRAFT_QA": str(self.home)}
        self.repo.mkdir()
        self.file = self.repo / "edit.txt"
        self.initial = ("line of text " * 7 + "\n") * 9700 if large else "Original\n"
        self.file.write_text(self.initial)
        self.file.chmod(0o640)
        (self.repo / "next.txt").write_text("Next file\n")
        self.git("init", "-q", "-b", "main", "--template=")
        self.git("add", ".")
        self.git("-c", "user.name=QA", "-c", "user.email=qa", "commit", "-qm", "Fixture", "--no-gpg-sign")
        git = self.repo / ".git"
        seconds, nanos = subprocess.check_output(["stat", "-f", "%FB", str(git)], text=True).strip().split(".")
        info = git.stat()
        (self.data / "projects.json").write_text(json.dumps([{
            "id": hashlib.sha256(os.fsencode(git)).hexdigest(), "name": "Draft fixture", "git_dir": str(git),
            "identity": {"device": info.st_dev, "inode": info.st_ino, "created": int(seconds) * 10**9 + int(nanos)},
            "separate_primary": None,
        }]))
        self.proc, self.command = None, 0

    def git(self, *args):
        return subprocess.run(["/usr/bin/git", "-C", self.repo, *args], env=self.env, check=True, capture_output=True).stdout

    def release(self):
        (self.home / "gate").unlink()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=10)

    def launch(self):
        (self.home / "gate").unlink(missing_ok=True)
        (self.home / "paused").unlink(missing_ok=True)
        page = self.home / "page-ready"
        page.unlink(missing_ok=True)
        with (self.folder / "app.log").open("ab") as log:
            self.proc = subprocess.Popen([self.app, "-NSQuitAlwaysKeepsWindows", "NO", "-AppleLanguages", "(en)"],
                                         env=self.env, stdout=log, stderr=log)
        eventually(page.exists)
        eventually(lambda: self.do('Boolean(document.querySelector("#room-select").options[0]?.value)'))

    def do(self, javascript):
        self.command += 1
        command = self.home / "command.json"
        answer = self.home / "answer.json"
        pending = self.home / "command-pending"
        pending.write_text(json.dumps([self.command, javascript]))
        pending.rename(command)

        def read():
            assert self.proc.poll() is None, f"QA app exited: {self.proc.returncode}"
            if answer.exists():
                number, value = json.loads(answer.read_bytes())
                if number == self.command:
                    assert value is not None and "error" not in value, value
                    return value
        return eventually(read).get("value")

    def click(self, selector):
        return self.do(f'document.querySelector({json.dumps(selector)})?.click() ?? true')

    def showing(self, selector):
        return self.do(f'Boolean(document.querySelector({json.dumps(selector)})?.getClientRects().length)')

    def edit(self):
        self.do("Boolean(window.draftQAOpenEditor())")
        eventually(lambda: self.showing(".editor-entry.file"))
        self.click('.editor-entry.file[aria-label="edit.txt"]')
        eventually(lambda: self.showing(".cm-content"))

    def type(self, text):
        return self.do(f'window.draftQAType({json.dumps(text)})')

    def pause(self, name):
        (self.home / "gate").write_text(name)

    def paused(self, name):
        path = self.home / "paused"
        eventually(lambda: path.exists() and path.read_text() == name)

    def kill(self):
        assert self.proc.poll() is None
        killed = time.monotonic()
        self.proc.kill()
        assert self.proc.wait(timeout=10) == -signal.SIGKILL
        return killed

    def checkpointed(self, marker):
        for path in (self.data / "editor-drafts").glob("[0-9a-f]" * 64):
            if path.exists() and marker in json.loads(path.read_bytes())["record"]["text"]:
                return True
        return False

    def restored(self):
        if not self.showing("#notice-drafts"):
            return self.file.read_text()
        self.click("#notice-drafts")
        eventually(lambda: self.showing(".editor-draft-list button"))
        self.click(".editor-draft-list button")
        compare = ".editor-draft-review .editor-draft-compare"
        eventually(lambda: self.showing(compare))
        assert self.do(f'document.querySelector("{compare} textarea").value') == self.file.read_text()
        draft = self.do(f'document.querySelectorAll("{compare} textarea")[1].value')
        self.click("#editor-draft-resume")
        eventually(lambda: self.showing(".cm-content"))
        assert self.do("window.draftQAContents()") == draft
        return draft

    def recovery_path(self):
        selector = ".editor-recovery-history button[data-id^='copy:']"
        eventually(lambda: self.showing(selector))
        return Path(self.do(f'document.querySelector({json.dumps(selector)}).dataset.id.slice(5)'))


def crash(app, out, number, phase):
    with Lab(app, out / f"{number:02d}-{phase}") as lab:
        lab.launch()
        lab.edit()
        changes = []
        for index in range(7):
            marker = f"trial-{number:02d}-{index}\n"
            lab.type(marker)
            changes.append((marker, time.monotonic()))
            if index < 6:
                time.sleep(.38)
        if phase == "typing":
            lab.type("input at shutdown\n")
        elif phase == "checkpoint":
            lab.pause(phase)
            lab.type("checkpoint underway\n")
            lab.paused(phase)
        elif phase == "save":
            lab.pause(phase)
            lab.click("#editor-save")
            lab.paused(phase)
        elif phase == "switch":
            lab.pause(phase)
            lab.click('.editor-entry.file[aria-label="next.txt"]')
            lab.paused(phase)
        when = lab.kill()
        stable = [marker for marker, at in changes if when - at >= 2]
        assert stable, "the test needs an edit outside the two-second window"
        lab.launch()
        text = lab.restored()
        assert text.startswith(lab.initial + "".join(stable)), (number, phase, len(stable))
        assert not any(path.name.startswith(".agent-office-recovery-") for path in lab.repo.iterdir())
        return {"trial": number, "phase": phase, "protectedEdits": len(stable), "lostProtectedEdits": 0}


def measure(app, out):
    with Lab(app, out / "large", large=True) as lab:
        lab.launch()
        lab.edit()
        times = {"bypassed": [], "enabled": []}
        for key in ("bypassed", "enabled", "enabled", "bypassed"):
            lab.do(f'window.draftQASkip = {str(key == "bypassed").lower()}')
            for index in range(30):
                times[key].append(lab.type(f"x{index}"))
                time.sleep(.025)
            eventually(lambda: lab.do("window.draftQADrained()"))
        eventually(lambda: lab.checkpointed("x29"))
        return {"bytes": len(lab.initial), "samples": {key: len(samples) for key, samples in times.items()},
                "medianMs": {key: statistics.median(samples) for key, samples in times.items()},
                "p95Ms": {key: statistics.quantiles(samples, n=20)[18] for key, samples in times.items()}}


def recover_interrupted_save(app, out):
    with Lab(app, out / "interrupted") as lab:
        lab.launch()
        lab.edit()
        lab.do("window.draftQASkip = true")
        rebuilt = lab.initial + "A save interrupted before the exchange.\n"
        lab.type(rebuilt[len(lab.initial):])
        lab.pause("save")
        lab.click("#editor-save")
        lab.paused("save")
        lab.kill()
        assert lab.file.read_text() == lab.initial
        lab.launch()
        eventually(lambda: lab.showing("#notice-recovery"))
        lab.click("#notice-recovery")
        assert lab.recovery_path().read_text() == rebuilt
        lab.click(".editor-history-list button[data-preview]")
        eventually(lambda: lab.do('document.querySelector("#editor-recovery-text").textContent') == rebuilt)
        assert lab.do('document.querySelector("#editor-recovery-disk").textContent') == lab.initial
        lab.click("#editor-recovery-load")
        eventually(lambda: lab.showing(".cm-content"))
        assert lab.do("window.draftQAContents()") == rebuilt
        assert lab.file.read_text() == lab.initial
        lab.click("#editor-save")
        eventually(lambda: lab.file.read_text() == rebuilt)
        assert lab.do("window.draftQAContents()") == rebuilt
        print("Interrupted save compared, loaded in the editor, and written only on Save.", flush=True)


def computer(action, app, *args, screenshot=None, allow_unavailable=False):
    flags = [] if screenshot else ["--no-screenshot"]
    if action in {"list-windows", "wait"}:
        flags = []
    done = subprocess.run(["orca", "computer", action, "--app", app, *args, *flags, "--json"],
                          text=True, capture_output=True)
    response = json.loads(done.stdout)
    if allow_unavailable and (response.get("error") or {}).get("code") in {
        "action_not_supported", "background_unavailable", "element_not_found", "element_not_enabled",
    }:
        return None
    assert response.get("ok"), (action, response.get("error"))
    result = response["result"]
    if screenshot:
        shutil.copy2(result["screenshot"]["path"], screenshot)
    return result


def finder(app, out, volume):
    with Lab(app, out / "finder", checkout=volume / f"m17-{out.name}-checkout") as lab:
        lab.launch()
        lab.edit()
        lab.type("a replacement from the test app\n")
        eventually(lambda: lab.checkpointed("a replacement"))
        lab.pause("finder")
        lab.click("#editor-save")
        lab.paused("finder")
        computer("get-app-state", f"pid:{lab.proc.pid}", screenshot=out / "app-before-kill.png")
        lab.kill()
        lab.launch()
        before = next((lab.repo / ".git").glob("mossband-editor-recovery-*/save-*/previous")).parent
        assert lab.file.read_text() == "Original\na replacement from the test app\n"
        assert (before / "previous").read_text() == "Original\n"
        finder_app = "com.apple.finder"

        def window_for(name):
            computer("wait", finder_app, "--window-title", name)
            windows = computer("list-windows", finder_app)["windows"]
            index, window = next((n, window) for n, window in enumerate(windows) if window.get("title") == name)
            window_id = window.get("id") or window.get("windowId")
            return ["--window-id", str(window_id)] if window_id else ["--window-index", str(window.get("index", index))]

        subprocess.run(["/usr/bin/open", "-a", "Finder", lab.repo], check=True)
        select = window_for(lab.repo.name)
        visible = computer("get-app-state", finder_app, *select, screenshot=out / "finder-before.png")
        row = re.search(r"^\s*(\d+) [^\n]*Value: " + re.escape(before.name) + r", Secondary Actions: [^\n]*\bopen\b",
                        visible["snapshot"]["treeText"], re.M)
        # Finder can open a hidden folder by its location even when the parent does not show it.
        opened = row and computer("perform-secondary-action", finder_app, *select,
                                  "--element-index", row[1], "--action", "open", allow_unavailable=True)
        if not opened:
            subprocess.run(["/usr/bin/open", "-a", "Finder", before], check=True)
        result = computer("get-app-state", finder_app, *window_for(before.name), screenshot=out / "finder-after.png")
        assert "previous" in result["snapshot"]["treeText"]
        print(json.dumps({"finderParent": str(lab.repo), "finderRecovery": str(before),
                          "navigation": "Finder item" if opened else "Finder location",
                          "images": [str(path) for path in sorted(out.glob("*.png"))]}), flush=True)


def rollback_race(app, out):
    with Lab(app, out / "rollback-race") as lab:
        lab.launch()
        lab.edit()
        lab.type("Mossband draft")
        with lab.file.open("r+b") as previous:
            lab.pause("finder")
            lab.click("#editor-save")
            lab.paused("finder")
            previous.write(b"First outside write\n")
            previous.flush()
            os.fsync(previous.fileno())
            lab.pause("rollback")
            lab.paused("rollback")
            latest = lab.repo / "outside.tmp"
            latest.write_text("Second outside save\n")
            latest.replace(lab.file)
            lab.release()
        eventually(lambda: lab.showing("#editor-alert-text"))
        assert lab.file.read_text() == "Second outside save\n"
        alert = lab.do('document.querySelector("#editor-alert-text").textContent')
        recovery = re.search(r"(/[^\n]*?/previous)", alert)
        assert recovery, alert
        assert Path(recovery[1]).read_text() == "First outside write\n"
    print("ok rollback preserves both outside versions", flush=True)


def quit_race(app, out):
    with Lab(app, out / "quit-race") as lab:
        lab.launch()
        lab.edit()
        lab.do("window.draftQAHoldUnsaved = true")
        lab.type("first edit")
        assert not lab.checkpointed("first edit")
        (lab.home / "terminate").touch()
        decision = lab.home / "appkit-decision"
        eventually(decision.exists)
        assert decision.read_text() == "0", "AppKit approved termination before asking the window"
        eventually(lambda: lab.showing("#editor-prompt-text"))
        assert lab.proc.poll() is None
        assert "first edit" in lab.do("window.draftQAContents()")
        lab.click("#editor-prompt-save")
        assert lab.proc.wait(timeout=10) == 0
        assert lab.file.read_text() == "Original\nfirst edit"
    print("ok AppKit termination prompts before the first unsaved IPC", flush=True)


def volume_race(app, out, volume, app_volume):
    with Lab(app, out / "volume-race", checkout=volume / f"{out.name}-checkout",
             home=app_volume / f"{out.name}-home") as lab:
        assert lab.repo.stat().st_dev != lab.data.stat().st_dev
        lab.launch()
        lab.edit()
        lab.type("work in progress")
        lab.pause("save")
        lab.click("#editor-save")
        lab.paused("save")
        lab.git("add", "-A")
        assert lab.git("ls-files").splitlines() == [b"edit.txt", b"next.txt"]
        lab.kill()
        assert lab.git("status", "--porcelain") == b""
        lab.launch()
        eventually(lambda: lab.showing("#notice-recovery"))
        lab.click("#notice-recovery")
        staged = lab.recovery_path()
        assert staged.read_text() == "Original\nwork in progress"
        assert staged.is_relative_to(lab.repo / ".git")
    print("ok staged and interrupted saves keep Git clean across the two test volumes", flush=True)


def recover_tabs(app, out):
    with Lab(app, out / "force-quit-tabs") as lab:
        third = lab.repo / "notes"
        third.mkdir()
        (third / "edit.txt").write_text("Other edit file\n")
        lab.git("add", "notes")
        lab.git("-c", "user.name=QA", "-c", "user.email=qa", "commit", "-qm", "Add notes", "--no-gpg-sign")
        lab.launch()
        lab.edit()
        changes = {"edit.txt": "First tab kept", "next.txt": "Second tab kept", "notes/edit.txt": "Third tab kept"}
        lab.type(changes["edit.txt"])
        lab.click('.editor-entry.file[aria-label="next.txt"]')
        eventually(lambda: lab.do('document.querySelector("#editor-path").textContent') == "next.txt")
        lab.type(changes["next.txt"])
        lab.click(".editor-entry.folder")
        eventually(lambda: lab.do('document.querySelector("#editor-folder").textContent') == "notes")
        lab.click('.editor-entry.file[aria-label="edit.txt"]')
        eventually(lambda: lab.do('document.querySelector("#editor-path").textContent') == "notes/edit.txt")
        lab.type(changes["notes/edit.txt"])
        eventually(lambda: lab.do("window.draftQADrained()"))
        assert all(lab.checkpointed(text) for text in changes.values())
        assert lab.do('document.querySelectorAll("[role=tab][aria-selected]").length') == 3
        assert lab.do('document.querySelectorAll(\'[role=tab][aria-selected="true"]\').length') == 1
        assert lab.do('''[...document.querySelectorAll(".editor-tab-name, .editor-tab-folder:not([hidden])")].every((label) => {
          const button = label.closest("button");
          const right = button.getBoundingClientRect().right - parseFloat(getComputedStyle(button).paddingRight);
          return label.getBoundingClientRect().right <= right + 1;
        })'''), "The labels of the three short file names should fit without truncation"

        # A commit is blocked even when the selected tab has no outstanding change.
        lab.click("#editor-save")
        eventually(lambda: "Third tab kept" in (third / "edit.txt").read_text())
        eventually(lambda: lab.do("window.draftQADrained()"))
        eventually(lambda: lab.do('!document.querySelector(\'[role="tab"][aria-selected="true"]\').parentElement.hasAttribute("data-dirty")'))
        lab.do('''(window.__TAURI_INTERNALS__.invoke("worktree_commit", {
          worktreeId: window.draftQARoom().id, action: { kind: "status" },
        }).then((receipt) => { window.commitStatus = receipt; }, (error) => { window.commitStatus = error; }), true)''')
        eventually(lambda: lab.do("Boolean(window.commitStatus)"))
        status = lab.do("window.commitStatus")
        assert status.get("problem", {}).get("code") == "worktreeUnsaved", status

        # Return the third file to its unsaved state before the real process kill.
        suffix = " before force quit"
        lab.type(suffix)
        changes["notes/edit.txt"] += suffix
        eventually(lambda: lab.do("window.draftQADrained()"))
        assert all(lab.checkpointed(text) for text in changes.values())
        try:
            screenshot = subprocess.run(
                [os.environ.get("ORCA_CLI_COMMAND", "orca"), "computer", "get-app-state",
                 "--app", f"pid:{lab.proc.pid}", "--json", "--screenshot-scale", "1", "--max-elements", "120"],
                text=True, capture_output=True, check=True, timeout=30,
            )
            captured = json.loads(screenshot.stdout)["result"]
            (out / "editor-tabs.ax.txt").write_text(captured["snapshot"]["treeText"])
            picture = captured["screenshot"]
            if picture.get("data"):
                (out / "editor-tabs.png").write_bytes(base64.b64decode(picture["data"].partition(",")[2]))
            else:
                shutil.copy2(picture["path"], out / "editor-tabs.png")
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
            print(f"Could not capture a screenshot: {error}", flush=True)

        lab.kill()
        lab.launch()
        eventually(lambda: lab.showing("#notice-drafts"))
        lab.click("#notice-drafts")
        eventually(lambda: lab.do('document.querySelectorAll(".editor-draft-list button").length') == 3)
        for path, text in changes.items():
            selector = f'.editor-draft-list button[aria-label$="{lab.repo / path}"]'
            assert lab.do(f'Boolean(document.querySelector({json.dumps(selector)}))'), path
            lab.click(selector)
            compare = ".editor-draft-review .editor-draft-compare"
            eventually(lambda: lab.showing(compare))
            assert text in lab.do(f'document.querySelectorAll("{compare} textarea")[1].value')
            lab.click('.editor-draft-review button[data-t="editorDraftLater"]')
            eventually(lambda: not lab.showing(".editor-draft-review"))
        assert lab.file.read_text() == lab.initial
    print("ok three draft reviews after SIGKILL, and another tab blocked Commit", flush=True)


def editor_lines(app, out):
    with Lab(app, out / "line-numbers") as lab:
        lab.file.write_text("\n".join(f"Line {number}" for number in range(1, 181)))
        lab.launch()
        lab.edit()
        # Capture positions without asking CodeMirror to measure them first.
        result = lab.do(r'''(() => {
          const content = document.querySelector(".cm-content");
          const lines = new Map([...content.querySelectorAll(".cm-line")].map((line) =>
            [Number(line.textContent.match(/^Line (\d+)$/)?.[1]), line.getBoundingClientRect().top]));
          const [, ...numbers] = document.querySelectorAll(".cm-lineNumbers .cm-gutterElement");
          return { hidden: document.hidden, rows: numbers.flatMap((node) => {
            const number = Number(node.textContent);
            return lines.has(number) ? [{ number, body: lines.get(number), gutter: node.getBoundingClientRect().top }] : [];
          }) };
        })()''')
        (out / "line-numbers.json").write_text(json.dumps(result, indent=2))
        assert len(result["rows"]) >= 10, result
        assert all(abs(row["body"] - row["gutter"]) <= 1 for row in result["rows"]), result
        print(f"ok {len(result['rows'])} aligned line numbers (hidden={result['hidden']})", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("prepare", "test", "recovery", "tabs", "lines", "finder", "races", "volumes"))
    parser.add_argument("first", type=Path)
    parser.add_argument("out", type=Path, nargs="?")
    parser.add_argument("volume", type=Path, nargs="?")
    parser.add_argument("app_volume", type=Path, nargs="?")
    args = parser.parse_args()
    if args.action == "prepare":
        return prepare(args.first.resolve())

    out = args.out.resolve()
    out.mkdir()
    app = make_app(args.first.resolve(), out)
    if args.action == "recovery":
        return recover_interrupted_save(app, out)
    if args.action == "tabs":
        return recover_tabs(app, out)
    if args.action == "lines":
        return editor_lines(app, out)
    if args.action == "finder":
        return finder(app, out, args.volume.resolve())
    if args.action == "volumes":
        return volume_race(app, out, args.volume.resolve(), args.app_volume.resolve())
    if args.action == "races":
        errors = []
        for scenario in (rollback_race, quit_race):
            try:
                scenario(app, out)
            except Exception as error:
                errors.append(error)
        if errors:
            raise ExceptionGroup("native races", errors)
        return

    phases = ["typing"] * 13 + ["save"] * 13 + ["checkpoint"] * 12 + ["switch"] * 12
    random.Random(17).shuffle(phases)
    with (out / "trials.jsonl").open("w") as report:
        for number, phase in enumerate(phases, 1):
            result = json.dumps(crash(app, out, number, phase))
            print(result, flush=True)
            report.write(result + "\n")
            report.flush()
    result = json.dumps(measure(app, out))
    print(result, flush=True)
    (out / "typing-performance.json").write_text(result + "\n")


if __name__ == "__main__":
    main()
