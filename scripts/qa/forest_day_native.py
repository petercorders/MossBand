"""Capture the four local light periods and check drawing after a real app hide. With --occluder it also
counts pictures in front, behind another app and covered, which takes about 100 seconds more.

  python3 scripts/qa/forest_day_native.py <forest-window fixture Mossband.app> <new output folder>

The fixture uses an isolated home and synthetic worktrees. It launches no Codex processes.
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
parser.add_argument("--occluder", type=Path, help="optional test window built from other_window.swift")
parser.add_argument("--information", action="store_true", help="also check the integrated Information dialog")
args = parser.parse_args()
out = args.out.resolve()
out.mkdir()
home = out / "home"
home.mkdir()
(home / ".codex").mkdir()
sequence = 0
orca = os.environ.get("ORCA_CLI_COMMAND", "orca")


def write(name, value):
    path = home / name
    part = path.with_suffix(".part")
    part.write_text(json.dumps(value))
    part.replace(path)


def until(read, message):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if value := read():
            return value
        time.sleep(.05)
    raise AssertionError(message)


def order(script, **options):
    global sequence
    sequence += 1
    write("do.json", {"n": sequence, "do": script, **options})

    def received():
        path = home / "done.json"
        if path.exists():
            reply = json.loads(path.read_text())
            if reply["n"] == sequence:
                return reply

    return until(received, f"window did not answer {script[:100]}")["result"]


def resize(width, height):
    requested = [width, height]
    for _ in range(3):
        assert order("size", width=requested[0], height=requested[1]), "native resize was rejected"
        order("document.documentElement.clientWidth > 0")
        got = order("[innerWidth, innerHeight]")
        if got == [width, height]:
            return
        requested = [requested[0] + width - got[0], requested[1] + height - got[1]]
    raise AssertionError(f"wanted a {width}×{height} webview, got {got}")


def shot(pid, name):
    cli = [orca, "computer", "get-app-state", "--app", f"pid:{pid}", "--json", "--screenshot-scale", "1"]
    captured = subprocess.run(cli, text=True, capture_output=True, check=True)
    capture = json.loads(captured.stdout)["result"]["screenshot"]
    destination = out / f"{name}.png"
    if capture.get("path"):
        shutil.copyfile(capture["path"], destination)
    else:
        destination.write_bytes(base64.b64decode(capture["data"].split(",")[-1]))


def check_hidden(action):
    order("mossbandReset(); true")
    until(lambda: order("mossbandPerf().draws > 1"), "the normal forest did not move")
    action()
    until(lambda: order("document.hidden"), "AppKit did not report the window hidden")
    before = order("mossbandPerf().draws")
    time.sleep(1)
    after = order("mossbandPerf().draws")
    assert before == after, f"drew {after - before} times while hidden"
    order("front")
    until(lambda: order("!document.hidden && mossbandPerf().draws > " + str(after)), "the forest did not resume")
    return after - before


def set_clock(hour):
    """The page's clock goes on from this hour at its usual speed."""
    order(f"""{{
        const RealDate = window.realClock ??= Date;
        const ahead = new RealDate(2026, 11, 26, 0, {round(hour * 60)}).getTime() - RealDate.now();
        window.Date = class extends RealDate {{
          constructor(...args) {{ super(...(args.length ? args : [RealDate.now() + ahead])); }}
        }};
        true;
    }}""")


def check_beside(pid, tell):
    """The window stays in sight while another app is in front."""
    draws = lambda: order("mossbandPerf().draws")
    lit = "document.querySelector('#placards').hasAttribute('data-lanterns')"
    places = """[...document.querySelectorAll('.resident:not([hidden])')]
      .map(one => [one.dataset.desk, one.style.transform, one.dataset.waiting, one.textContent])"""
    order("front")
    until(lambda: order("document.hasFocus() && !document.hidden"), "the window did not come to the front")
    set_clock(12)
    order("dispatchEvent(new Event('focus')); true")
    time.sleep(3)
    before = draws()
    time.sleep(5)
    result = {"frontDrawsIn5s": draws() - before}
    assert result["frontDrawsIn5s"] > 5, "the forest did not move in front"
    tell("small")
    until(lambda: order("!document.hasFocus() && !document.hidden"), "the window was not in sight behind the other app")
    time.sleep(1)
    before, people = draws(), order(places)
    set_clock(0)
    began = time.monotonic()
    while not order(lit) and time.monotonic() - began < 35:
        time.sleep(.25)
    result["besideNightAfterSeconds"] = round(time.monotonic() - began, 1)
    assert order(lit), "night did not come behind the other app"
    time.sleep(2)
    result["besideNightDraws"] = draws() - before
    assert result["besideNightDraws"] == 1, result
    shot(pid, "beside-night")
    # Dusk, when every look at the clock finds another light.
    set_clock(17)
    before = draws()
    time.sleep(61)
    result["besideDuskDrawsIn61s"] = draws() - before
    assert 1 <= result["besideDuskDrawsIn61s"] <= 3, result
    assert order(places) == people, "someone moved behind the other app"
    assert order("!document.hasFocus() && !document.hidden"), "the window did not stay behind the other app"
    return result


def visit(index):
    before = order("mossbandPerf().draws")
    order(f"""(() => {{
      const room = document.querySelector('#room-select');
      room.value = 'w{index}';
      room.dispatchEvent(new Event('change'));
      return true;
    }})()""")
    until(lambda: order(f"mossbandPerf().draws > {before}"), "the night tour did not draw the new view")
    until(lambda: order(f"!!document.querySelector('.resident[data-desk=w{index}]:not([hidden])')"),
          f"resident {index + 1} was missing on the night tour")
    return order("[...document.querySelectorAll('.resident:not([hidden])')].map(room => room.dataset.desk)")


def input_idle():
    tree = subprocess.check_output(["ioreg", "-c", "IOHIDSystem", "-r", "-d", "1"], text=True)
    return int(tree.split('"HIDIdleTime" = ')[1].split()[0]) >= 5_000_000_000


rooms = [
    {"id": f"w{i}", "projectId": "p0", "name": f"Grove {i + 1}", "project": "Grove",
     "branch": f"grove-{i + 1}", "path": f"/fixture/w{i}", "state": "running", "sessionId": i + 1}
    for i in range(24)
]
project = {"id": "p0", "name": "Grove", "path": str(home), "blocked": None, "problem": None}
write("snapshot.json", {"rooms": rooms, "projects": [project], "projectCount": 1, "warnings": []})
write("activity.json", {room["id"]: {
    "sessionId": i + 1, "report": "done" if i % 5 == 2 else "test",
    "waiting": {"number": 1, "kind": "permission", "seconds": 30} if i == 0 else None,
} for i, room in enumerate(rooms)})

env = {"HOME": str(home), "CODEX_HOME": str(home / ".codex"), "PATH": "/usr/bin:/bin", "TMPDIR": os.environ["TMPDIR"]}
binary = args.app.resolve() / "Contents/MacOS/agent-office"
with (out / "app.log").open("w") as log:
    app = subprocess.Popen([binary, "-ApplePersistenceIgnoreState", "YES", "-AppleLanguages", "(en)"],
                           env=env, stdout=log, stderr=log)
    try:
        until(lambda: (home / "page-ready").exists(), "WKWebView did not finish loading")
        order("front")
        until(lambda: order("!!document.querySelector('.resident[data-desk=w0][data-waiting]:not([hidden])')"),
              "waiting resident was missing")
        order("if (document.querySelector('#always-day').checked) document.querySelector('#always-day').click(); true")
        order("if (document.querySelector('#still').ariaPressed !== 'true') document.querySelector('#still').click(); true")
        for width, height in ((1280, 840), (720, 560)):
            resize(width, height)
            for hour, name in ((6, "morning"), (12, "day"), (18, "evening"), (0, "night")):
                order(f"""{{
                    const RealDate = window.realClock ??= Date;
                    const fixed = new RealDate(2026, 11, 26, {hour}).getTime();
                    window.Date = class extends RealDate {{
                      constructor(...args) {{ super(...(args.length ? args : [fixed])); }}
                    }};
                    dispatchEvent(new Event("focus"));
                    true;
                }}""")
                # The same fade used for a real clock correction.
                time.sleep(2.1)
                shot(app.pid, f"{name}-{width}")
        visible = set()
        visits = 0
        for index in (0, 8, 16, 23, *range(1, len(rooms))):
            if f"w{index}" in visible:
                continue
            visible.update(visit(index))
            if index:
                shot(app.pid, f"night-720-grove-{index + 1}")
                visits += 1
        assert len(visible) == len(rooms), f"only {len(visible)} residents appeared on the night tour"
        visit(0)
        order("document.querySelector('#still').click(); true")
        result = {"pictures": 8, "nightTourPictures": visits, "hiddenDraws": check_hidden(lambda: order("hide")),
                  "residents": 24, "nightTourResidents": len(visible)}
        if args.information:
            order("document.querySelector('#forest-settings').click(); true")
            assert order("""(() => {
              const sun = document.querySelector('#always-day');
              const help = document.getElementById(sun.getAttribute('aria-describedby'));
              return document.querySelector('#forest-settings-dialog').open &&
                sun.labels[0].textContent === 'Always show daylight' &&
                help.textContent === 'Keep the forest in daylight at any local time.';
            })()"""), "the daylight setting's name or help was missing"
            order("document.querySelector('#forest-settings-dialog').close(); true")
            order("document.querySelector('#information').click(); true")
            assert order("""document.querySelector('#information-dialog').open &&
              document.querySelector('#information-about [data-t=informationWebkit]').textContent.includes('Always show daylight')"""), "Information did not list the daylight setting"
            shot(app.pid, "information-720")
            order("document.querySelector('#information-diagnostics').click(); true")
            until(lambda: order("document.querySelector('#diagnostics-contents').textContent.includes('mossband')"),
                  "the real backend's diagnostics preview was missing")
            shot(app.pid, "diagnostics-720")
            order("document.querySelector('#information-close').click(); true")
            result["information"] = True
        if args.occluder:
            until(input_idle, "the Mac is in use")
            with subprocess.Popen([args.occluder.resolve()], stdin=subprocess.PIPE, text=True) as other:
                def tell(place):
                    other.stdin.write(f"{place}\n")
                    other.stdin.flush()
                try:
                    result.update(check_beside(app.pid, tell))
                    order("front")
                    result["coveredDraws"] = check_hidden(lambda: tell("cover"))
                finally:
                    other.stdin.write("quit\n")
                    other.stdin.flush()
        (out / "result.json").write_text(json.dumps(result) + "\n")
        print(json.dumps(result))
    finally:
        if app.poll() is None:
            app.terminate()
            app.wait(timeout=10)
