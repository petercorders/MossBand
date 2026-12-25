"""Records CPU, memory and frame values of the measurement app under the loads L0, L4 and L12.

  python3 scripts/qa/perf_native.py <folder made by perf_build.sh> <new empty folder> [options]

Loads are those of docs/mossband-product-and-release-plan.md section 7. The loads take turns
(L0, L4, L12, L0, ...). Every run gets its own home folder, throwaway repositories and
scripts/qa/perf-codex, so no real project, setting or account is touched. It only records values:
nothing here says that a target was met.

CPU is in percent of one core and memory is the physical footprint, both summed over the app process
and its WebKit processes. Codex stand-ins, hook processes and git are left out, and so is what
WindowServer spends on drawing the window.
"""
import argparse, ctypes, hashlib, json, math, os, pathlib, plistlib, signal, subprocess, sys, time

# name: (projects, what the sessions of each project do)
LOADS = {
    "L0": (1, []),
    "L4": (1, ["work", "work", "work", "wait"]),
    "L12": (3, ["work", "work", "rest", "wait"]),
}
NAMES = ["이끼", "고사리", "버섯"]

system = ctypes.CDLL("/usr/lib/libSystem.B.dylib")


class Usage(ctypes.Structure):
    """rusage_info_v2"""
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(name, ctypes.c_uint64) for name in (
        "user_time", "system_time", "idle_wakeups", "interrupt_wakeups", "pageins", "wired", "resident",
        "footprint", "start", "exit", "child_user", "child_system", "child_idle", "child_interrupt",
        "child_pageins", "child_elapsed", "read_bytes", "written_bytes")]


timebase = (ctypes.c_uint32 * 2)()
system.mach_timebase_info(timebase)


def usage(pid):
    """(CPU seconds so far, footprint bytes), or None when the process is gone."""
    found = Usage()
    if system.proc_pid_rusage(pid, 2, ctypes.byref(found)):
        return None
    return (found.user_time + found.system_time) * timebase[0] / timebase[1] / 1e9, found.footprint


def program(pid):
    path = ctypes.create_string_buffer(4096)
    system.proc_pidpath(pid, path, len(path))
    return path.value.decode(errors="replace")


def every_pid():
    return [int(pid) for pid in subprocess.check_output(["ps", "-axo", "pid="], text=True).split()]


def app_processes(app_pid):
    """The app and the WebKit processes macOS holds it responsible for. Its own children (Codex,
    hooks, git) have it as responsible process too, so only WebKit's programs are taken."""
    found = {app_pid: "app"}
    for pid in every_pid():
        path = program(pid)
        if "/com.apple.WebKit." in path and system.responsibility_get_pid_responsible_for_pid(pid) == app_pid:
            found[pid] = path.rsplit("/", 1)[1]
    return found


def percentiles(values):
    ordered = sorted(values)
    if not ordered:
        return None
    rank = lambda share: ordered[max(0, math.ceil(share * len(ordered)) - 1)]
    return {"n": len(ordered), "mean": round(sum(ordered) / len(ordered), 2),
            **{name: round(rank(share), 2) for name, share in (("p50", .5), ("p95", .95), ("p99", .99))},
            "max": round(ordered[-1], 2)}


def git(folder, *args):
    subprocess.run(["git", "-C", str(folder), "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", *args],
                   check=True, stdout=subprocess.DEVNULL)


def fixture(root, load):
    """Repositories, worktrees and the app's list of projects. Returns the session folders' names."""
    projects, kinds = LOADS[load]
    records, sessions = [], []
    for number, name in enumerate(NAMES[:projects]):
        repo = root / name
        repo.mkdir()
        (repo / "readme.txt").write_text("fixture\n")
        git(repo, "init", "-q", "-b", "main")
        git(repo, "add", ".")
        git(repo, "commit", "-qm", "Fixture")
        for index, kind in enumerate(kinds):
            branch = f"load-{kind}-{number * len(kinds) + index + 1}"
            git(repo, "worktree", "add", "-q", "-b", branch, str(root / "trees" / branch))
            sessions.append(branch)
        # The app writes its summary into the first worktree that has this file. It is left out of the
        # commit so that only this one has it.
        if number == 0:
            (repo / "perf.json").write_text("{}\n")
        git_dir = repo / ".git"
        born = subprocess.check_output(["stat", "-f", "%FB", str(git_dir)], text=True).strip().split(".")
        info = git_dir.stat()
        records.append({
            "id": hashlib.sha256(str(git_dir).encode()).hexdigest(), "name": name, "git_dir": str(git_dir),
            "identity": {"device": info.st_dev, "inode": info.st_ino,
                         "created": int(born[0]) * 10**9 + int(born[1])},
            "separate_primary": None,
        })
    data = root / "home/Library/Application Support/local.agentoffice.qa"
    data.mkdir(parents=True)
    (data / "projects.json").write_text(json.dumps(records))
    return sessions


def launch(app, root, stand_in="perf-codex"):
    """Through LaunchServices, so that macOS makes the app responsible for its own WebKit processes.
    Started as a child of this script, they would be counted to the terminal instead."""
    tools, logs = root / "bin", root / "sessions"
    tools.mkdir()
    logs.mkdir()
    codex = tools / "codex"
    codex.write_bytes((pathlib.Path(__file__).resolve().parent / stand_in).read_bytes())
    codex.chmod(0o755)
    binary = app / "Contents/MacOS/agent-office"
    env = {"HOME": str(root / "home"), "PATH": f"{tools}:/usr/bin:/bin", "LANG": "ko_KR.UTF-8",
           "TMPDIR": os.environ["TMPDIR"], "PERF_APP": str(binary), "PERF_LOG": str(logs)}
    before = set(every_pid())
    # `open` hands its own environment on, so it gets only this one.
    subprocess.run(["open", "-n", "-g", "--stdout", str(root / "app.log"), "--stderr", str(root / "app.log"),
                    *[part for key, value in env.items() for part in ("--env", f"{key}={value}")], str(app)],
                   env=env, check=True)
    end = time.time() + 15
    while True:
        for pid in set(every_pid()) - before:
            if program(pid) == str(binary.resolve()):
                return pid
        assert time.time() < end, "the app did not start"
        time.sleep(.2)


def stand_ins(root):
    found = subprocess.run(["pgrep", "-f", f"{root}/bin/codex"], capture_output=True, text=True).stdout.split()
    return [int(pid) for pid in found]


def session_state(root, expected):
    """What each stand-in has written: when it started and how far a working one has got."""
    state = {}
    for name in expected:
        log = root / "sessions" / name
        lines = log.read_text().split("\n") if log.exists() else []
        started = next((int(line.split()[1]) for line in lines if line.startswith("start ")), None)
        ticks = [int(line) for line in lines if line.isdigit()]
        state[name] = {"started": started, "ticks": ticks[-1] if ticks else 0}
    return state


def measure(app, root, load, options):
    sessions = fixture(root, load)
    result = {"load": load, "expected_sessions": len(sessions), "failures": []}
    fail = result["failures"].append
    app_pid = None
    try:
        launched = time.time()
        app_pid = launch(app, root)
        result["load_average_before"] = os.getloadavg()
        # The app starts its sessions, waits out the warmup it was built with and only then writes
        # its first frame summary. Sampling starts there, so both cover the same stretch.
        report = root / NAMES[0] / "perf.json"
        while not json.loads(report.read_text() or "{}"):
            assert time.time() < launched + options.warmup + 90, "the app wrote no frame summary to perf.json"
            assert program(app_pid), "the app exited before the sample window"
            time.sleep(1)
        result["seconds_to_first_summary"] = round(time.time() - launched, 1)
        first = session_state(root, sessions)
        late = [name for name, one in first.items() if one["started"] is None]
        if late:
            fail(f"not started when sampling began: {late}")
        processes = app_processes(app_pid)
        if not any("WebContent" in name for name in processes.values()):
            fail("no WebKit content process was found")
        previous, then = {pid: usage(pid) for pid in processes}, time.monotonic()
        began, cpu, memory, changes = then, [], [], 0
        by_process = {}
        while time.monotonic() - began < options.duration:
            time.sleep(min(options.interval, max(0, began + options.duration - time.monotonic())))
            current = app_processes(app_pid)
            now, moment = {pid: usage(pid) for pid in current}, time.monotonic()
            if now.get(app_pid) is None:
                fail("the app exited during the sample window")
                break
            changes += current.keys() != processes.keys()
            used = 0
            for pid, name in current.items():
                if now[pid] is None:
                    continue
                # A process that appeared since the last sample has spent all of its time in it.
                spent = now[pid][0] - (previous[pid][0] if previous.get(pid) else 0)
                used += spent
                by_process[name] = by_process.get(name, 0) + spent
            cpu.append(100 * used / (moment - then))
            memory.append(sum(one[1] for one in now.values() if one) / 2**20)
            processes, previous, then = current, now, moment
        window = then - began
        result.update(
            window_seconds=round(window, 1),
            cpu_percent_of_one_core=percentiles(cpu),
            cpu_percent_by_process={name: round(100 * spent / window, 2) for name, spent in by_process.items()}
            if window else {},
            footprint_mib=percentiles(memory),
            process_set_changes=changes,
            load_average_after=os.getloadavg(),
        )
        last = session_state(root, sessions)
        result["sessions"] = {name: {**one, "started": one["started"] and round(one["started"] - launched)}
                              for name, one in last.items()}
        running = len(stand_ins(root))
        result["running_sessions_at_end"] = running
        # A working stand-in also has a child for each hook and pause, which pgrep may see as well.
        if running < len(sessions):
            fail(f"{running} of {len(sessions)} stand-ins still run")
        for name, one in last.items():
            # One line a second. Much fewer means its output was not read or its hooks hung.
            if "-work-" in name and one["ticks"] - first[name]["ticks"] < .8 * window:
                fail(f"{name} stalled: {one['ticks'] - first[name]['ticks']} lines in {window:.0f}s")
        # As the app last wrote it: at most 5 s old.
        frames = result["frames"] = json.loads(report.read_text())
        if frames["running"] != len(sessions) or frames["failedStarts"]:
            fail(f"the app shows {frames['running']} running sessions, failed starts: {frames['failedStarts']}")
        if len(sessions) and not frames["draws"]:
            fail("the forest was never drawn")
    except Exception as error:
        fail(repr(error)[:2000])
    finally:
        if app_pid and program(app_pid).startswith(str(app)):
            os.kill(app_pid, signal.SIGKILL)
        time.sleep(1)
        for pid in stand_ins(root):
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    result["failed"] = bool(result["failures"])
    return result


def machine():
    def read(*command):
        return subprocess.run(command, capture_output=True, text=True).stdout.strip()

    screens = plistlib.loads(subprocess.check_output(["system_profiler", "-xml", "SPDisplaysDataType"]))
    return {
        "model": read("sysctl", "-n", "hw.model"), "cpu": read("sysctl", "-n", "machdep.cpu.brand_string"),
        "memory_bytes": int(read("sysctl", "-n", "hw.memsize")), "macos": read("sw_vers", "-productVersion"),
        "power": read("pmset", "-g", "batt").split("\n")[0],
        # A point is pixels/resolution wide, so this shows each display's scale.
        "displays": [{key: screen.get(key) for key in ("_spdisplays_pixels", "_spdisplays_resolution")}
                     for card in screens[0]["_items"] for screen in card.get("spdisplays_ndrvs", [])],
    }


def table(results):
    rows = ["load  run  result  cpu mean/p50/p95/p99/max (%)        footprint p50/max (MiB)  samples"]
    for one in results:
        cpu, memory = one.get("cpu_percent_of_one_core"), one.get("footprint_mib")
        values = "  ".join((
            "/".join(f"{cpu[key]:g}" for key in ("mean", "p50", "p95", "p99", "max")) if cpu else "-",
            f"{memory['p50']:g}/{memory['max']:g}" if memory else "-",
            str(cpu["n"]) if cpu else "0"))
        rows.append(f"{one['load']:<5} {one['run']:<4} {'FAILED' if one['failed'] else 'ran':<7} {values}")
    return "\n".join(rows) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("build", type=pathlib.Path)
    parser.add_argument("out", type=pathlib.Path)
    parser.add_argument("--duration", type=float, default=120, help="seconds sampled")
    parser.add_argument("--interval", type=float, default=3, help="seconds between samples")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--loads", default="L0,L4,L12")
    options = parser.parse_args()
    build, out = options.build.resolve(), options.out.resolve()
    built = json.loads((build / "build.json").read_text())
    app = build / "target/release/bundle/macos/Mossband.app"
    options.warmup = built["warmup_seconds"]
    out.mkdir(parents=True, exist_ok=True)
    assert not any(out.iterdir()), f"{out} is not empty"
    environment = {"build": built, "machine": machine(), "warmup_seconds": options.warmup,
                   "duration_seconds": options.duration, "interval_seconds": options.interval}

    def progress(line):
        line = f"{time.strftime('%H:%M:%S')} {line}"
        print(line, flush=True)
        with open(out / "progress.log", "a") as log:
            log.write(line + "\n")

    # Keeps the display awake while this script lives; a sleeping display draws no frames.
    awake = subprocess.Popen(["caffeinate", "-dims", "-w", str(os.getpid())])
    loads, results = options.loads.split(","), []
    total = options.runs * len(loads)
    try:
        for run in range(1, options.runs + 1):
            for load in loads:
                progress(f"start {len(results) + 1}/{total} {load} run {run}")
                root = out / f"{load}-run{run}"
                root.mkdir()
                result = {"run": run, **measure(app, root, load, options), **environment}
                results.append(result)
                (out / f"{load}-run{run}.json").write_text(json.dumps(result, indent=2, ensure_ascii=False))
                cpu = result.get("cpu_percent_of_one_core") or {}
                memory = result.get("footprint_mib") or {}
                progress(f"done  {len(results)}/{total} {load} run {run}: cpu mean {cpu.get('mean')}% "
                         f"footprint max {memory.get('max')} MiB "
                         + (f"FAILED {result['failures']}" if result["failed"] else "ran"))
                (out / "table.txt").write_text(table(results))
    finally:
        awake.terminate()
    (out / "summary.json").write_text(json.dumps(results, indent=2, ensure_ascii=False))
    print(table(results), end="")
    sys.exit(any(one["failed"] for one in results))


if __name__ == "__main__":
    main()
