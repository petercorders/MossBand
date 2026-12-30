#!/usr/bin/python3
"""Register a disposable Git checkout and read a fake agent in a packaged WebKitGTK window."""

import argparse
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

from gi.repository import GLib
import pyatspi

# A node that is redrawn while it is read raises either of these. A closed app is found by its process.
GONE = (LookupError, GLib.GError)


def walk(root):
    stack = [root]
    while stack:
        node = stack.pop()
        if node is None:
            continue
        yield node
        try:
            stack.extend(reversed(list(node)))
        except GONE:
            pass  # A window or accessibility object disappeared during navigation.


def showing(node):
    return node.getState().contains(pyatspi.STATE_SHOWING)


def accessible_text(node):
    try:
        text = node.queryText()
        return text.getText(0, text.characterCount)
    except (*GONE, NotImplementedError):
        return ""


def key(*args):
    subprocess.run(["xdotool", *args], check=True, timeout=10)


def run(package, lab, startup_only):
    data = lab / "data"
    env = dict(os.environ, HOME=str(lab / "home"), XDG_DATA_HOME=str(data),
               XDG_CONFIG_HOME=str(lab / "config"), XDG_CACHE_HOME=str(lab / "cache"),
               XDG_STATE_HOME=str(lab / "state"), XDG_RUNTIME_DIR=str(lab / "runtime"),
               CODEX_HOME=str(lab / "codex"), CLAUDE_CONFIG_DIR=str(lab / "claude"),
               GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1",
               NO_AT_BRIDGE="0", GTK_USE_PORTAL="0", GDK_BACKEND="x11",
               LANG="C.UTF-8", LANGUAGE="en", LC_ALL="C.UTF-8",
               APPIMAGE_EXTRACT_AND_RUN="1", LIBGL_ALWAYS_SOFTWARE="1",
               WEBKIT_DISABLE_DMABUF_RENDERER="1")
    for name in ("HOME", "XDG_RUNTIME_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR"):
        Path(env[name]).mkdir(mode=0o700)
    repo = Path(env["HOME"]) / "Sample Checkout"
    subprocess.run(["git", "init", "--quiet", "--initial-branch=main", str(repo)],
                   check=True, env=env)
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=Fixture",
                    "-c", "user.email=fixture", "commit", "--allow-empty",
                    "--quiet", "-m", "Sample repository"], check=True, env=env)
    tools = lab / "bin"
    tools.mkdir()
    codex = tools / "codex"
    codex.write_text("""#!/bin/bash
if [[ ${1:-} == --version ]]; then
  printf 'codex-cli 0.180.0\\n'
  exit
fi
[[ -t 0 && -t 1 && $PWD == */'Sample Checkout' ]] || exit 1
stty raw -echo
printf 'MOSSBAND PTY READY\\r\\n'
IFS= read -r -t 35 -N 1 first && [[ $first == $'\\x06' ]] || exit 2
IFS= read -r -t 35 -N 1 second && [[ $second == $'\\x11' ]] || exit 3
printf 'MOSSBAND PTY KEYS RECEIVED\\r\\n'
""")
    codex.chmod(0o700)
    env["PATH"] = f"{tools}:/usr/bin:/bin"
    log_path = lab / "app.log"
    with log_path.open("w") as log:
        app = subprocess.Popen([package], env=env, stdout=log, stderr=log, start_new_session=True)

        def wait(label, match):
            deadline = time.monotonic() + 35
            while time.monotonic() < deadline:
                if app.poll() is not None:
                    raise RuntimeError(f"Packaged app exited with status {app.returncode} while waiting for {label}")
                for node in walk(pyatspi.Registry.getDesktop(0)):
                    try:
                        if showing(node) and match(node):
                            return node
                    except GONE:
                        pass
                time.sleep(0.1)
            raise TimeoutError(label)

        def press(name):
            node = wait(name, lambda n: n.name == name and n.getRole() == pyatspi.ROLE_PUSH_BUTTON
                        and n.getState().contains(pyatspi.STATE_SENSITIVE))
            if not node.queryAction().doAction(0):
                raise RuntimeError(f"Could not activate {name}")

        try:
            if startup_only:
                wait("Mossband desktop", lambda n: n.name == "Add a Git project"
                     and n.getRole() == pyatspi.ROLE_PUSH_BUTTON)
                return
            press("Add a Git project")
            wait("GTK folder picker", lambda n: n.getRole() == pyatspi.ROLE_FILE_CHOOSER
                 or n.name == "Choose a local Git folder")
            # GTK keeps Open disabled for a typed path while the picker shows recent files.
            key("key", "alt+Home")
            wait("home folder listing", lambda n: n.name == repo.name and n.getRole() == pyatspi.ROLE_TABLE_CELL)
            key("key", "ctrl+l")
            wait("folder location input", lambda n: n.getRole() in (pyatspi.ROLE_TEXT, pyatspi.ROLE_ENTRY)
                 and n.getState().contains(pyatspi.STATE_FOCUSED))
            key("type", str(repo))
            wait("typed folder", lambda n: accessible_text(n).rstrip("/") == str(repo))
            press("Open")
            wait("registered sample", lambda n: n.name == "Find a resident or worktree"
                 and n.getState().contains(pyatspi.STATE_SENSITIVE))
            record = data / "io.github.petercorders.mossband" / "projects.json"
            if not record.is_file() or str(repo) not in record.read_text():
                raise RuntimeError("Registration did not write the sample repository to XDG app data")
            key("key", "ctrl+f")
            # WebKitGTK gives the focused state to the active option instead of the search field.
            wait("worktree search", lambda n: n.getRole() == pyatspi.ROLE_COMBO_BOX
                 and n.name == "Name, branch, or project")
            wait("search option", lambda n: n.getRole() == pyatspi.ROLE_LIST_ITEM and "Sample Checkout" in n.name)
            key("type", "Sample Checkout")
            wait("typed search", lambda n: n.getRole() == pyatspi.ROLE_COMBO_BOX
                 and accessible_text(n) == "Sample Checkout")
            key("key", "Return")
            press("Open session")
            press("Start Codex")
            def output(marker):
                wait(marker, lambda n: marker in (n.name or "") or marker in accessible_text(n))
                print(marker, flush=True)

            output("MOSSBAND PTY READY")
            wait("terminal input focus", lambda n: n.name == "Terminal input"
                 and n.getState().contains(pyatspi.STATE_FOCUSED))
            key("key", "ctrl+f", "ctrl+q")
            output("MOSSBAND PTY KEYS RECEIVED")
        except Exception:
            print(log_path.read_text(), file=sys.stderr)
            for node in walk(pyatspi.Registry.getDesktop(0)):
                try:
                    text = accessible_text(node)[:200]
                    if showing(node) and (node.name or text):
                        print(f"{node.getRoleName()} {node.name} {text!r}", file=sys.stderr)
                except GONE:
                    pass
            raise
        finally:
            if app.poll() is None:
                os.killpg(app.pid, signal.SIGTERM)
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(app.pid, signal.SIGKILL)
                    app.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("program", type=Path)
    parser.add_argument("--startup-only", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="mossband-linux-smoke-") as folder:
        run(args.program.resolve(strict=True), Path(folder), args.startup_only)
