"""Measures on the real macOS app whether a program is ever held up by a window that does not read, whether
the window gets every byte, how fast a key comes back, and what a page that loads again finds.

  python3 scripts/qa/pty_native.py <folder made by perf_build.sh with warmup 1> <new empty folder> [options]

It starts 12 sessions of scripts/qa/pty-codex in 3 throwaway projects (6 write all the time, 3 wait for the
user, 3 are quiet) with a home folder of their own, so no real project, setting or account is touched. The steps:
  keys    keys typed into a quiet session
  bulk    keys typed into a session while it writes 10 MB over and over
  hidden  the window is hidden for --hidden seconds. A quiet session writes 10 MB meanwhile, and the waiting ones
          go from one question to the next
  reload  the page loads again and opens the session that wrote 10 MB in sight
It prints one JSON object and writes it to result.json. It only records; what must hold is for the reader.
"""
import argparse, json, os, pathlib, signal, sys, time

sys.dont_write_bytecode = True
import perf_native as native

native.LOADS["PTY"] = (3, ["flow", "flow", "ask", "pty"])
SIGHT, QUIET, UNSEEN = "load-pty-4", "load-pty-8", "load-pty-12"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("build", type=pathlib.Path)
    parser.add_argument("out", type=pathlib.Path)
    parser.add_argument("--hidden", type=float, default=30, help="seconds out of sight")
    parser.add_argument("--keys", type=int, default=200)
    parser.add_argument("--steps", default="keys,bulk,hidden,reload")
    options = parser.parse_args()
    root = options.out.resolve()
    root.mkdir(parents=True, exist_ok=True)
    assert not any(root.iterdir()), f"{root} is not empty"
    app = options.build.resolve() / "target/release/bundle/macos/Mossband.app"
    names = native.fixture(root, "PTY")
    repo, home, logs = root / native.NAMES[0], root / "home", root / "sessions"
    control, report = repo / "control.json", repo / "terminals.json"
    control.write_text('{"n": 0}\n')
    report.write_text("{}\n")
    result = {"build": json.loads((options.build / "build.json").read_text()), "load_average": os.getloadavg()}
    steps, number = options.steps.split(","), 0

    def seen():
        while True:
            try:
                return json.loads(report.read_text())
            except json.JSONDecodeError:
                time.sleep(.05)

    def written(name):
        return json.loads((logs / f"{name}.json").read_text())

    def until(what, test, seconds=30):
        end = time.time() + seconds
        while not (found := test()):
            assert time.time() < end, (what, seen(), {name: written(name) for name in names})
            time.sleep(.2)
        return found

    def ask(**step):
        nonlocal number
        number += 1
        part = root / "control.part"
        part.write_text(json.dumps({"n": number, **step}) + "\n")
        part.rename(control)
        until(step, lambda: seen().get("done") == number, 60)

    def got(name):
        """What the window has of what a session wrote."""
        wrote, has = written(name), seen()["terminals"].get(name, {"bytes": 0, "crc": 0})
        return {"wrote": wrote["bytes"], "got": has["bytes"], "same": (wrote["bytes"], wrote["crc"]) == (has["bytes"], has["crc"])}

    def held_up(since, name):
        """The writes that ended or still last after a moment. One of 20 ms or less counts as none."""
        now = written(name)
        slow = [took for ended, took in now["slow"] if ended >= since] + [now["writing_ms"]] * (now["writing_ms"] > 20)
        return {"longest_ms": round(max(slow, default=0)), "over_1s": sum(took > 1000 for took in slow), "blocked_ms": round(sum(slow))}

    def press(what):
        (home / what).touch()

    pid = None
    try:
        pid = native.launch(app, root, "pty-codex")
        until("every session", lambda: len(list(logs.glob("*.json"))) == len(names), 60)
        ask(open=QUIET)
        result["started"] = {"failed": seen()["failedStarts"], "waits": seen()["waits"]}
        if "keys" in steps:
            ask(keys=options.keys)
            result["keys"] = until("keys", lambda: seen().get("keys"), 120)
        ask(open=SIGHT)
        if "bulk" in steps:
            began, before = time.time(), written(SIGHT)["bytes"]
            (logs / f"go-{SIGHT}").write_text("repeat")
            until("the output", lambda: written(SIGHT)["bytes"] > before)
            ask(keys=options.keys)
            during = until("keys", lambda: seen().get("keys"), 200)
            assert not written(SIGHT)["bulk_over"]
            (logs / "enough").touch()
            until("the end of it", lambda: written(SIGHT)["bulk_over"], 60)
            time.sleep(2)
            result["bulk"] = {"seconds_for_10_mb": round(written(SIGHT)["bulk_s"], 2), "rounds": written(SIGHT)["rounds"], "keys": during,
                              **held_up(began, SIGHT), **got(SIGHT)}
        if "hidden" in steps:
            before = {name: written(name)["bytes"] for name in names}
            press("hide-window")
            time.sleep(1)
            began = time.time()
            time.sleep(options.hidden / 2)
            (logs / "turn").touch()
            (logs / f"go-{UNSEEN}").write_text("once")
            time.sleep(max(0, began + options.hidden - time.time()))
            state = seen()
            result["hidden"] = {
                "seconds": round(time.time() - began, 1), "page_hidden": state["hidden"], "report_age_s": round(time.time() - state.get("at", 0) / 1000, 1),
                "waits": {name: kind for name, kind in state["waits"].items() if kind},
                "bulk_seconds": written(UNSEEN)["bulk_s"], "sessions": {name: held_up(began, name) for name in names},
                "bytes_written": {name: written(name)["bytes"] - before[name] for name in names},
            }
            (logs / "stop").touch()
            press("show-window")
            shown = time.time()
            try:
                until("everything", lambda: not seen()["hidden"] and all(got(name)["same"] for name in names if name != SIGHT), 40)
                result["hidden"]["caught_up_after_s"] = round(time.time() - shown, 1)
            except AssertionError:
                result["hidden"]["caught_up_after_s"] = None
            result["hidden"]["window"] = {name: got(name) for name in names}
        if "reload" in steps:
            (logs / "stop").touch()
            boot = seen()["boot"]
            press("reload-page")
            until("the page again", lambda: seen()["boot"] != boot)
            number = -1
            for name in (SIGHT, QUIET, "load-ask-3"):
                ask(open=name)
                time.sleep(1.5)
            state = seen()
            result["reload"] = {"waits": {name: kind for name, kind in state["waits"].items() if kind},
                                "terminals": {name: got(name) for name in (SIGHT, QUIET, "load-ask-3")}}
            ask(open=QUIET, keys=options.keys)
            result["reload"]["keys"] = until("keys", lambda: seen().get("keys"), 60)
        result["alive"] = len(native.stand_ins(root))
    except AssertionError as error:
        result["failure"] = repr(error)[:6000]
    finally:
        if pid and native.program(pid).startswith(str(app)):
            os.kill(pid, signal.SIGKILL)
        time.sleep(1)
        for one in native.stand_ins(root):
            try:
                os.kill(one, signal.SIGKILL)
            except ProcessLookupError:
                pass
    text = json.dumps(result, indent=1, ensure_ascii=False)
    (root / "result.json").write_text(text)
    print(text)
    sys.exit("failure" in result)


if __name__ == "__main__":
    main()
