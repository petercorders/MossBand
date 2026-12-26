#!/bin/sh
# Builds the measurement app from a copy of this working tree; the tree itself is not changed.
#   sh scripts/qa/perf_build.sh <new empty folder> [warmup seconds, default 60]
# The app is <folder>/target/release/bundle/macos/Mossband.app, and build.json says what it was built from.
# It stays behind other windows (background-window.patch) and, built with VITE_MOSSBAND_PERF=1,
# starts its own sessions. Run `npm ci` first: node_modules is linked, not copied.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
warmup=${2:-60}
[ -z "$(ls -A "$out")" ] || { echo "$out is not empty" >&2; exit 2; }
# Read before copying: the tree may be edited while the app builds.
printf '{"commit": "%s", "uncommitted_files": %s, "warmup_seconds": %s}\n' \
  "$(git -C "$here" rev-parse HEAD)" "$(git -C "$here" status --porcelain | wc -l | tr -d ' ')" "$warmup" > "$out/build.json.part"
rsync -a --exclude node_modules --exclude src-tauri/target --exclude dist --exclude .git "$here/" "$out/source/"
ln -s "$here/node_modules" "$out/source/node_modules"
cd "$out/source"
patch -s -p1 < scripts/qa/background-window.patch
# The patch changes an input of the notices.
node scripts/notices.mjs > /dev/null
VITE_MOSSBAND_PERF=1 VITE_MOSSBAND_PERF_WARMUP=$warmup CARGO_TARGET_DIR="$out/target" npx tauri build --bundles app
mv "$out/build.json.part" "$out/build.json"
