"""Measures the forest with many residents in the real macOS window, and what its trips out of sight and
back cost: another app in front, covered, minimized, hidden, on another Space.

  sh scripts/qa/forest_native.sh <new empty folder>          builds the app and the other app
  python3 scripts/qa/forest_native.py <that folder> <new empty folder> [--loads 100,200] [--steps front,...]

Residents are made up: one in ten waits, three in ten rest, the others work (4 and 12 are L4 and L12).
There is no PTY and no Codex. Windows come to the front again and again, so it waits until nobody has
used the Mac for a minute, and stops when somebody does. It records values and judges nothing; the targets
of section 7 count only on R1. Every picture of every trip is in L<count>-<step>.json.
"""
import argparse, json, os, pathlib, signal, subprocess, sys, time

sys.dont_write_bytecode = True
from perf_native import app_processes, every_pid, machine, percentiles, program, usage

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("build", type=pathlib.Path)
parser.add_argument("out", type=pathlib.Path)
parser.add_argument("--loads", default="100,200")
parser.add_argument("--steps", default="front,choose,look,other,cover,minimize,hide,space")
parser.add_argument("--seconds", type=float, default=60, help="of the forest in front")
parser.add_argument("--times", type=int, default=50, help="of every transition")
parser.add_argument("--warmup", type=float, default=60)
parser.add_argument("--idle", type=float, default=60, help="seconds without input before it starts")
parser.add_argument("--rest", action="store_true", help="everybody rests; only for front and look")
options = parser.parse_args()
build, out = options.build.resolve(), options.out.resolve()
out.mkdir(parents=True, exist_ok=True)
assert not any(out.iterdir()), f"{out} is not empty"
app = build / "target/release/bundle/macos/Mossband.app"


def unused():
    """Seconds since the last key, click or move."""
    text = subprocess.check_output(["ioreg", "-c", "IOHIDSystem", "-r", "-d", "1"], text=True)
    return int(text.split('"HIDIdleTime" = ')[1].split()[0]) / 1e9


class InUse(Exception):
    """Somebody uses the Mac. Nothing comes to the front any more."""


def leave_alone():
    if unused() < 5:
        raise InUse("somebody uses the Mac")


class Forest:
    def __init__(self, count, home):
        self.home, self.n, self.wait = home, 0, 0
        home.mkdir()
        self.ids = [f"w{i}" for i in range(count)]
        role = lambda i: "wait" if i % 10 == 0 else "rest" if i % 10 in (1, 4, 7) else "work"
        roles = {4: ["work", "wait", "work", "work"], 12: ["work", "rest", "wait", "work"] * 3}
        roles = ["rest"] * count if options.rest else roles.get(count) or [role(i) for i in range(count)]
        self.rests = [id for id, one in zip(self.ids, roles) if one == "rest"]
        self.waits = [id for id, one in zip(self.ids, roles) if one == "wait"]
        # Who waits after a change: as many others, all of them at work until then.
        works = [id for id, one in zip(self.ids, roles) if one == "work"]
        self.others = works[::max(1, len(works) // max(1, len(self.waits)))][:len(self.waits)]
        projects = 1 if count == 4 else 3
        rooms = [{"id": id, "projectId": f"p{i % projects}", "name": f"숲{i + 1}", "project": f"숲 {i % projects + 1}",
                  "branch": f"b{i + 1}", "path": f"/x/{id}", "state": "running", "sessionId": i + 1} for i, id in enumerate(self.ids)]
        self.write("snapshot.json", {"rooms": rooms, "projects": [], "projectCount": projects, "warnings": []})
        self.change()

    def write(self, name, value):
        (self.home / "part").write_text(json.dumps(value))
        (self.home / "part").rename(self.home / name)

    def change(self):
        """The waits end, and others begin."""
        self.wait += 1
        self.waits, self.others = self.others, self.waits
        self.began = time.time()
        self.tell()

    def tell(self):
        since = int(time.time() - self.began)
        self.write("activity.json", {id: {
            "sessionId": i + 1, "report": "done" if id in self.rests else "test",
            "waiting": {"number": self.wait, "kind": "permission", "seconds": since} if id in self.waits else None,
        } for i, id in enumerate(self.ids)})

    def do(self, what, seconds=20):
        """The time in milliseconds at which the app did it, and what a script gave."""
        self.n += 1
        (self.home / "done.json").unlink(missing_ok=True)
        self.write("do.json", {"n": self.n, "do": what})
        end = time.time() + seconds
        while time.time() < end:
            if (self.home / "done.json").exists():
                done = json.loads((self.home / "done.json").read_text())
                if done["n"] == self.n:
                    return done["at"], done["result"]
            time.sleep(.005)
        raise AssertionError(f"no answer to {what[:80]}")

    def read(self):
        return self.do("window.mossbandWindow()")[1]

    def wait_for_page(self):
        end = time.monotonic() + 20
        while not (self.home / "page-ready").exists():
            leave_alone()
            assert time.monotonic() < end, "the forest webview did not finish loading"
            time.sleep(.05)

    def wait_for_residents(self):
        end = time.monotonic() + 20
        ready = (f"document.querySelectorAll('.resident').length === {len(self.ids)}"
                 " && !!document.querySelector('.resident:not([hidden])')")
        while not self.do(ready, seconds=max(.05, end - time.monotonic()))[1]:
            leave_alone()
            assert time.monotonic() < end, "the forest did not show its first residents"
            time.sleep(.05)


def launch(home):
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "ko_KR.UTF-8", "TMPDIR": os.environ["TMPDIR"]}
    before = set(every_pid())
    subprocess.run(["open", "-n", "--stdout", str(home / "app.log"), "--stderr", str(home / "app.log"),
                    *[part for key, value in env.items() for part in ("--env", f"{key}={value}")], str(app),
                    "--args", "-ApplePersistenceIgnoreState", "YES"], env=env, check=True)
    end = time.time() + 15
    while True:
        for pid in set(every_pid()) - before:
            if program(pid) == str(app / "Contents/MacOS/agent-office"):
                return pid
        assert time.time() < end, "the app did not start"
        time.sleep(.2)


class Load:
    """CPU of the app with its WebKit processes, and their footprint, over a stretch."""
    def __init__(self, pid):
        self.pid, self.began = pid, time.monotonic()
        self.first = {one: usage(one) for one in app_processes(pid)}

    def end(self):
        now = {one: usage(one) for one in app_processes(self.pid)}
        spent = sum(one[0] - (self.first.get(pid) or (0, 0))[0] for pid, one in now.items() if one)
        return {"cpu_percent": round(100 * spent / (time.monotonic() - self.began), 1),
                "footprint_mib": round(sum(one[1] for one in now.values() if one) / 2**20)}


WALK = 2.2  # units a second: the fastest of returnSpeeds in src/motion.ts


def caught_up(before, after, fastest):
    """How much further than they can walk the residents came in the pictures after the return, and how
    many walkers were gone from the first ones: at their desk at once."""
    if not before or not after:
        return {"walkers": 0, "caught_up_px": None, "walkers_gone": 0}
    last, first = before[-1], after[0]["at"]
    extra, gone = [], set()
    for one in after:
        if one["at"] - first > 700:
            break
        for id, (x, y) in last["walkers"].items():
            if id not in one["walkers"]:
                if one["at"] - first < 200:
                    gone.add(id)
                continue
            moved = ((one["walkers"][id][0] - x) ** 2 + (one["walkers"][id][1] - y) ** 2) ** .5
            extra.append(moved - fastest * (one["at"] - first) / 1000)
    return {"walkers": len(last["walkers"]), "caught_up_px": round(max(extra), 1) if extra else None, "walkers_gone": len(gone)}


def step(forest, name, other, times):
    """Away, a change of who waits, and back, `times` over. Every time counts, also one that failed."""
    turns = []
    # Pixels a second. Nobody walks faster, so whoever moved more than that caught up on missed time.
    fastest = WALK * forest.do("""(() => { const { clientWidth: w, clientHeight: h } = document.querySelector("#floor");
        const s = Math.min(1, Math.max(0, (h - 135) / 150)), least = 3.3 + 3.45 * s * s * (3 - 2 * s);
        return h / 2 / Math.max(least, 10.4 * h / w); })()""")[1]
    say = lambda text: (other.stdin.write(text + "\n"), other.stdin.flush(), other.stdout.readline())
    if name == "space":
        say("space")
        time.sleep(2)
        forest.do("front")
        time.sleep(2)
    for one in range(times):
        leave_alone()
        forest.do("window.mossbandReset()")
        time.sleep(.15)
        left = time.time() * 1000
        if name in ("minimize", "hide"):
            forest.do(name)
        else:
            say({"other": "small"}.get(name, name))
        # Long enough for the animation to end and for a page that still asks to hear of the change.
        time.sleep(1.2 if name in ("space", "minimize") else .5)
        old = set(forest.waits)
        forest.change()
        changed = time.time() * 1000
        time.sleep(1.4 if name == "other" else .4)
        back, _ = forest.do("front")
        time.sleep(1.4 if name == "space" else .8)
        seen = forest.read()
        pictures, told = seen["pictures"], seen["told"]
        after = [one for one in pictures if one["at"] >= back]
        # What macOS said, not when the script asked for it.
        goes, comes = ("blur", "focus") if name == "other" else ("hidden", "visible")
        gone = next((one["at"] for one in told if one["event"] == goes and one["at"] >= left), None)
        shown = next((one["at"] for one in told if one["event"] == comes and one["at"] >= back - 50), None)
        away = [one["at"] for one in pictures if gone is not None and gone < one["at"] < (shown or back)]
        # The camera did not move: whoever raises a hand at the end is in view. That may be nobody.
        waiting = set(after[-1]["hands"]) - old if after else set()
        right = next((one for one in after if waiting <= set(one["hands"]) and not old & set(one["hands"])), None)
        turns.append({
            "told": [(one["event"], round(one["at"] - back)) for one in told],
            "new_wait_in_view": bool(waiting), "told_away": gone is not None, "told_back": shown is not None,
            "away_ms": (shown or back) - gone if gone is not None else None,
            "draws_before_change": sum(at < changed for at in away),
            "draws_after_change": sum(at >= changed for at in away),
            "first_ms": after[0]["at"] - back if after else None,
            "right_ms": right["at"] - back if right else None,
            "right_after_shown_ms": right["at"] - shown if right and shown else None,
            "stale_pictures": sum(bool(old & set(one["hands"])) for one in after),
            **caught_up([one for one in pictures if one["at"] < back], after, fastest),
            "pictures": [{**one, "at": round(one["at"] - back)} for one in pictures],
        })
    return turns


def look_around(forest):
    """Along the whole forest: who is seen, and with a raised hand. Nobody who waits may be missing."""
    wide = forest.do("document.querySelector('#map').scrollWidth")[1]
    seen, raised = set(), set()
    for left in range(0, wide, 300):
        leave_alone()
        forest.do(f"document.querySelector('#map').scrollLeft = {left}")
        time.sleep(.12)
        shown = forest.do("[...document.querySelectorAll('.resident:not([hidden])')].map((one) => [one.dataset.desk, !!one.dataset.waiting])")[1]
        seen |= {id for id, _ in shown}
        raised |= {id for id, up in shown if up}
    forest.do("document.querySelector('#map').scrollLeft = 0")
    return {"seen": len(seen), "not_seen": sorted(set(forest.ids) - seen), "raised": len(raised),
            "waits_without_hand": sorted(set(forest.waits) - raised), "hands_without_wait": sorted(raised - set(forest.waits)),
            "button": forest.do("document.querySelector('#attention-toggle').textContent")[1]}


def sum_up(turns):
    some = lambda key: percentiles([one[key] for one in turns if one[key] is not None])
    return {"times": len(turns), "not_told_away": sum(not one["told_away"] for one in turns),
            "not_told_back": sum(not one["told_back"] for one in turns),
            "new_wait_in_view": sum(one["new_wait_in_view"] for one in turns),
            "never_right": sum(one["right_ms"] is None for one in turns),
            "away_seconds": round(sum(one["away_ms"] or 0 for one in turns) / 1000),
            "draws_before_change": sum(one["draws_before_change"] for one in turns),
            "draws_after_change": some("draws_after_change"),
            "with_walkers": sum(one["walkers"] > 0 for one in turns),
            "walkers_gone": sum(one["walkers_gone"] for one in turns),
            "stale_first": sum(one["stale_pictures"] > 0 for one in turns),
            **{key: some(key) for key in ("first_ms", "right_ms", "right_after_shown_ms", "caught_up_px")}}


def busiest():
    lines = subprocess.check_output(["ps", "-Ao", "pcpu=,comm=", "-r"], text=True).splitlines()[:4]
    return [f"{line.split(None, 1)[0]}% {pathlib.Path(line.split(None, 1)[1]).name}" for line in lines]


def measure(count):
    result = {"residents": count, "load_average_before": os.getloadavg(), "busiest_before": busiest(), "steps": {}}
    forest = Forest(count, out / f"L{count}")
    other = subprocess.Popen([build / "other"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    pid = None
    try:
        pid = launch(forest.home)
        # Wry can queue a script sent during navigation without carrying its callback.
        forest.wait_for_page()
        forest.do("front")
        forest.wait_for_residents()
        for _ in range(round(options.warmup)):
            leave_alone()
            time.sleep(1)
        for name in options.steps.split(","):
            print(time.strftime("%H:%M:%S"), f"L{count}", name, flush=True)
            forest.do("front")
            time.sleep(.5)
            forest.do("window.mossbandReset()")
            load = Load(pid)
            if name == "front":
                end = time.time() + options.seconds
                while time.time() < end:
                    leave_alone()
                    forest.tell()
                    time.sleep(1)
                seen = forest.do("window.mossbandPerf()")[1]
                seen["draws_per_second"] = round(1000 * seen["draws"] / seen["measuredMs"], 1)
                assert forest.read()["focus"], "the window was not in front"
            elif name == "choose":
                forest.do(f"window.mossbandChoose({options.times})")
                end = time.time() + 60
                while not (chosen := forest.read().get("chosen")):
                    leave_alone()
                    assert time.time() < end, "the choices did not end"
                    time.sleep(1)
                seen = {"ms": percentiles(chosen), **forest.do("window.mossbandPerf()")[1]}
            elif name == "look":
                seen = look_around(forest)
            else:
                turns = step(forest, name, other, options.times)
                (out / f"L{count}-{name}.json").write_text(json.dumps(turns))
                seen = sum_up(turns)
                if name == "other":
                    # Nothing changes now but how long they have waited.
                    other.stdin.write("small\n"); other.stdin.flush(); other.stdout.readline()
                    time.sleep(3)
                    forest.do("window.mossbandReset()")
                    for _ in range(10):
                        forest.tell()
                        time.sleep(1)
                    still = forest.read()
                    seen["draws_in_10s_without_change"] = len(still["pictures"])
                    seen["in_front_meanwhile"] = still["focus"]
            result["steps"][name] = {**seen, **load.end()}
            print("  ", json.dumps(result["steps"][name], ensure_ascii=False), flush=True)
    except InUse as error:
        result["failed"] = result["in_use"] = str(error)
        print("STOPPED", error, flush=True)
    except Exception as error:
        result["failed"] = repr(error)
        print("FAILED", error, flush=True)
    finally:
        other.kill()
        try:
            os.kill(pid, signal.SIGKILL) if pid else None
        except ProcessLookupError:
            result.setdefault("failed", "the app was gone")
    result.update(load_average_after=os.getloadavg(), busiest_after=busiest())
    return result


awake = subprocess.Popen(["caffeinate", "-dimsu", "-w", str(os.getpid())])
while unused() < options.idle:
    print("waiting until nobody uses the Mac", flush=True)
    time.sleep(15)
results = {"build": json.loads((build / "build.json").read_text()), "machine": machine(), "loads": []}
for count in map(int, options.loads.split(",")):
    results["loads"].append(measure(count))
    (out / "summary.json").write_text(json.dumps(results, indent=1, ensure_ascii=False))
    if "in_use" in results["loads"][-1]:
        break
awake.terminate()
sys.exit(any("failed" in one for one in results["loads"]))
