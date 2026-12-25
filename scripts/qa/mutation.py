"""Shared by the mutation runners: a throwaway copy of the sources, one change, one check."""
import os, pathlib, re, shutil, subprocess

root = pathlib.Path(__file__).resolve().parents[2]
web = ["src", "index.html", "package.json", "tsconfig.json", "vite.config.ts"]


def empty_folder(path):
    out = pathlib.Path(path).resolve()
    assert not any(out.iterdir()), f"{out} is not empty"
    return out


def copy(folder, entries):
    folder.mkdir(exist_ok=True)
    for entry in entries:
        if (root / entry).is_dir():
            shutil.copytree(root / entry, folder / entry, ignore=shutil.ignore_patterns("target"))
        else:
            shutil.copy(root / entry, folder / entry)
    os.symlink(root / "node_modules", folder / "node_modules")


def replace(folder, path, old, new, name):
    """Changes exactly one place and returns the text as it was."""
    text = (folder / path).read_text()
    assert text.count(old) == 1, (name, text.count(old))
    (folder / path).write_text(text.replace(old, new))
    return text


def scenarios(module):
    return [line.split("function ")[1].split("(")[0] for line in (root / f"tests/e2e/{module}.mjs").read_text().splitlines()
            if line.startswith("export async function")]


def screens(folder, module):
    """Builds the copy's window and returns the scenarios of one e2e module that fail on it."""
    subprocess.run(["node_modules/.bin/vite", "build"], cwd=folder, capture_output=True, check=True)
    names = scenarios(module)
    done = subprocess.run(["node", "tests/e2e/run.mjs", *names], cwd=root, capture_output=True, text=True, timeout=170,
                          env={**os.environ, "MOSSBAND_DIST": str(folder / "dist"), "MOSSBAND_SHOTS": str(folder / "shots")})
    results = [line.split() for line in done.stdout.splitlines() if line.startswith(("ok ", "FAIL "))]
    assert len(results) == len(names), (done.stdout, done.stderr)
    return [words[1] for words in results if words[0] == "FAIL"]


def failures(command, pattern, **options):
    """The names of the tests that failed. A run that fails without naming one proves nothing."""
    done = subprocess.run(command, capture_output=True, text=True, timeout=900, **options)
    names = re.findall(pattern, done.stdout, re.MULTILINE)
    assert names or not done.returncode, ("no test was named", done.stdout[-1500:], done.stderr[-1500:])
    return names
