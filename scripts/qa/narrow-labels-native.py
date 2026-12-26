"""Use the isolated forest fixture in the built macOS app and record two native window sizes.

  python3 scripts/qa/narrow-labels-native.py <Mossband.app> <new evidence folder>

Build with forest_native.sh. The fixture answers the app itself and no Codex is launched.
"""
import argparse
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("app", type=Path)
parser.add_argument("out", type=Path)
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
out = args.out.resolve()
out.mkdir()
home = out / "home"
home.mkdir()
(home / ".codex").mkdir()


def wait_for(test, message):
    end = time.monotonic() + 20
    while not (result := test()):
        if time.monotonic() >= end:
            raise AssertionError(message)
        time.sleep(.05)
    return result


def write(path, value):
    part = path.with_suffix(".part")
    part.write_text(json.dumps(value))
    part.replace(path)


def order(script, **options):
    global sequence
    sequence += 1
    done = home / "done.json"
    write(home / "do.json", {"n": sequence, "do": script, **options})

    def received():
        value = json.loads(done.read_text()) if done.exists() else {}
        return value if value.get("n") == sequence else None

    return wait_for(received, f"app did not answer {script[:75]}")["result"]


def resize(width, height):
    requested = [width, height]
    for _ in range(3):
        assert order("size", width=requested[0], height=requested[1]), "native resize was rejected"
        time.sleep(.4)
        got = order("[innerWidth, innerHeight, devicePixelRatio]")
        if got[:2] == [width, height]:
            return got
        # AppKit may include window decorations in a resize even though CSS starts below them.
        requested = [requested[0] + width - got[0], requested[1] + height - got[1]]
    raise AssertionError(f"wanted a {width}×{height} webview, got {got}")


def shot(pid, name):
    answer = subprocess.run(["orca", "computer", "get-app-state", "--app", f"pid:{pid}", "--json",
                             "--screenshot-scale", "1"], text=True, capture_output=True, check=True)
    capture = json.loads(answer.stdout)["result"]["screenshot"]
    target = out / f"{name}.png"
    if capture.get("path"):
        shutil.copyfile(capture["path"], target)
    else:
        target.write_bytes(base64.b64decode(capture["data"].split(",")[-1]))


fixture, geometry = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", """
import { fishingFixture, forestGeometry } from './tests/e2e/geometry.mjs';
console.log(JSON.stringify([fishingFixture(24, 'en-US', true), forestGeometry.toString()]));
"""], cwd=root, text=True))
rooms = [{"id": f"w{i}", "projectId": "p0", "name": name, "project": fixture["project"], "branch": f"test/{i}",
          "path": str(home / f"w{i}"), "state": "running", "sessionId": i + 1} for i, name in enumerate(fixture["names"])]
project = {"id": "p0", "name": fixture["project"], "path": str(home), "problem": None, "blocked": None}
write(home / "snapshot.json", {"rooms": rooms, "projects": [project], "projectCount": 1, "warnings": []})
write(home / "opened.json", {"w3": {"id": 4, "state": "running", "cols": 80, "rows": 24, "sent": 0, "failed": False}})
write(home / "activity.json", {room["id"]: {"sessionId": room["sessionId"], "report": "test", "waiting": {
    "number": i + 1, "kind": "permission", "seconds": 65 - i,
} if i % 3 == 0 else None} for i, room in enumerate(rooms)})
sequence = 0
binary = args.app.resolve() / "Contents/MacOS/agent-office"
env = {"HOME": str(home), "CODEX_HOME": str(home / ".codex"), "PATH": "/usr/bin:/bin", "TMPDIR": os.environ["TMPDIR"]}
with (out / "app.log").open("w") as log:
    app = subprocess.Popen([binary, "-ApplePersistenceIgnoreState", "YES", "-AppleLanguages", "(en)"],
                           env=env, stdout=log, stderr=log)
    try:
        wait_for(lambda: (home / "page-ready").exists(), "app webview did not finish loading")
        order("front")
        order(f"localStorage.setItem('agent-office.resident-seats', {json.dumps(json.dumps(fixture['seats']))})")
        # Let the reply reach the native driver before the page navigates.
        (home / "page-ready").unlink()
        order("setTimeout(() => location.reload(), 100); true")
        wait_for(lambda: (home / "page-ready").exists(), "fixture did not reload")
        wait_for(lambda: order("!document.querySelector('#attention').hidden"), "fixture has no callers")
        order("if (!document.documentElement.hasAttribute('data-large-text')) document.querySelector('#large-text').click(); true")
        order("if (document.querySelector('#still').ariaPressed !== 'true') document.querySelector('#still').click(); true")
        order("{const select = document.querySelector('#room-select'); select.value = 'w3'; select.dispatchEvent(new Event('change')); true;}")
        results = []
        for width, height in ((720, 560), (1280, 840)):
            dimensions = resize(width, height)
            for state, action, ready in (
                ("forest", "", "document.querySelector('.worksite[data-desk=w3]:not([hidden])') !== null"),
                ("bubble", ".worksite[data-desk=w3]", "!document.querySelector('#robot-bubble').hidden"),
                ("panel-bubble", "#robot-open", "document.querySelector('#terminal-output').textContent.includes('Fixture session')"),
                ("panel-list", "#attention-toggle", "!document.querySelector('#attention-list').hidden"),
            ):
                if action:
                    order(f"document.querySelector({json.dumps(action)}).click(); true")
                wait_for(lambda: order(ready), f"{state} was not visible at {width}×{height}")
                time.sleep(.25)
                shot(app.pid, f"{width}-{state}")
                results.append({"width": width, "height": height, "scale": dimensions[2],
                                "state": state, **order(f"({geometry})()")})
            order("document.querySelector('#terminal-close').click(); true")
            order("if (!document.querySelector('#attention-list').hidden) document.querySelector('#attention-toggle').click(); true")
            order("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })); true")
        write(out / "geometry.json", results)
        print(f"{len(results)} native measurements and screenshots")
    finally:
        if app.poll() is None:
            app.terminate()
            app.wait(timeout=10)
