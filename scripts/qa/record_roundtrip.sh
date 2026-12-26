#!/bin/sh
# The public version and this one take turns with the same app data, each running its own code:
# public, this, public, this, public, this. Every turn has to find all projects, conversations and
# notification settings of the turns before it. Then this version meets a full and a read-only disk.
#   sh scripts/qa/record_roundtrip.sh <new empty folder> [commit of the public version]
set -eu
out=$(cd "$1" && pwd -P)
public=${2:-9363521}
[ -z "$(ls -A "$out")" ] || { echo "$out is not empty" >&2; exit 1; }
root=$(cd "$(dirname "$0")/../.." && pwd -P)
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$out/cargo-target}"
export REPOS="$out/repos"

mkdir "$out/public" "$out/this" "$out/data" "$REPOS"
git -C "$root" archive "$public" src-tauri | tar -x -C "$out/public"
(cd "$root" && tar -c --exclude src-tauri/target src-tauri) | tar -x -C "$out/this"
for version in public this; do
  mkdir "$out/$version/dist" && : > "$out/$version/dist/index.html"
  cp "$root/scripts/qa/record_roundtrip.rs" "$out/$version/src-tauri/src/nudge/roundtrip.rs"
  printf '\n#[cfg(test)]\nmod roundtrip;\n' >> "$out/$version/src-tauri/src/nudge.rs"
done
for number in 0 1 2 3 4 5 9; do
  git init -q -b main --template= "$REPOS/repo-$number"
  git -C "$REPOS/repo-$number" -c user.name=QA -c user.email=qa@example.test -c core.hooksPath=/dev/null \
    commit -q --allow-empty --no-gpg-sign -m start
done

step() { # <version> <step>
  echo "== $1 $2 ${VISIT:-}"
  cargo test --locked --manifest-path "$out/$1/src-tauri/Cargo.toml" --bin agent-office -- \
    --ignored --exact "nudge::roundtrip::$2" --nocapture > "$out/log" 2>&1 || { tail -40 "$out/log" >&2; exit 1; }
  grep -q "^test result: ok. 1 passed" "$out/log" || { echo "the step did not run" >&2; exit 1; }
  grep '^{' "$out/log" || true
}

export DATA="$out/data"
export VISIT=0
for version in public this public this public this; do
  step $version visit
  [ $version = this ] || cp "$DATA/projects.json" "$out/public.json"
  VISIT=$((VISIT + 1))
done
ls "$DATA"
unset VISIT
# The last list of this version is there twice, and its copies stay few.
[ "$(ls "$DATA" | grep -c '^projects-saved-')" -le 3 ]
cmp "$DATA/projects.json" "$(ls "$DATA"/projects-saved-*.json | tail -1)"

# A small volume with the list of the public version on it.
disk="$out/disk"
hdiutil create -quiet -size 4m -fs HFS+ -volname mossband-records "$disk.dmg"
trap 'hdiutil detach -quiet -force "$disk" 2>/dev/null || true' EXIT
hdiutil attach -quiet -nobrowse -mountpoint "$disk" "$disk.dmg"
mkdir "$disk/data"
cp "$out/public.json" "$disk/data/projects.json"
: > "$disk/data/projects.lock"
export DATA="$disk/data"
dd if=/dev/zero of="$disk/filler" bs=1k 2>/dev/null || true
step this refused
rm "$disk/filler"
hdiutil detach -quiet "$disk"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$disk" "$disk.dmg"
step this refused
echo "all passed"
