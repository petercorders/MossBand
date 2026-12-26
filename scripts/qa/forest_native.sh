#!/bin/sh
# Builds what forest_native.py drives, from a copy of this working tree; the tree itself is not changed.
#   sh scripts/qa/forest_native.sh <new empty folder>
# Its app is no background app: it comes to the front as Mossband does.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
[ -z "$(ls -A "$out")" ] || { echo "$out is not empty" >&2; exit 2; }
printf '{"commit": "%s", "uncommitted_files": %s}\n' \
  "$(git -C "$here" rev-parse HEAD)" "$(git -C "$here" status --porcelain | wc -l | tr -d ' ')" > "$out/build.json"
rsync -a --exclude node_modules --exclude src-tauri/target --exclude dist --exclude .git "$here/" "$out/source/"
ln -s "$here/node_modules" "$out/source/node_modules"
cd "$out/source"
patch -s -p1 < scripts/qa/forest-window.patch
# The shipped configuration is part of the notices fingerprint.
VITE_MOSSBAND_PERF=1 VITE_MOSSBAND_PERF_WINDOW=1 VITE_MOSSBAND_PERF_WARMUP=0 \
  CARGO_TARGET_DIR="${MOSSBAND_TARGET:-$out/target}" npx tauri build --bundles app --no-sign --no-binary-patching \
  --config '{"identifier":"local.agentoffice.qa"}'
swiftc -O -o "$out/other" scripts/qa/other_window.swift
if [ -n "${MOSSBAND_TARGET:-}" ]; then
  mkdir -p "$out/target/release/bundle/macos"
  ditto "$MOSSBAND_TARGET/release/bundle/macos/Mossband.app" "$out/target/release/bundle/macos/Mossband.app"
fi
