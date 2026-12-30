#!/bin/bash
set -euo pipefail
shopt -s failglob

version=$1
out=$2
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
appimages=(src-tauri/target/release/bundle/appimage/*.AppImage)
debs=(src-tauri/target/release/bundle/deb/*.deb)
test "${#appimages[@]}" -eq 1
test "${#debs[@]}" -eq 1
test "$(dpkg-deb -f "${debs[0]}" Version)" = "$version"
test "$(dpkg-deb -f "${debs[0]}" Architecture)" = amd64

mkdir "$out"
out=$(cd "$out" && pwd -P)
base="Mossband-$version-linux-x86_64"
install -m 755 "${appimages[0]}" "$out/$base.AppImage"
install -m 644 "${debs[0]}" "$out/$base.deb"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

# Inspect the AppImage runtime and unpacked files. Compressed bytes can resemble addresses.
appimage="$out/$base.AppImage"
offset=$("$appimage" --appimage-offset)
[[ "$offset" =~ ^[1-9][0-9]*$ ]]
test "$offset" -lt "$(stat -c %s "$appimage")"
head -c "$offset" "$appimage" >"$scratch/appimage-runtime"
(cd "$scratch" && "$appimage" --appimage-extract >/dev/null)
dpkg-deb -x "$out/$base.deb" "$scratch/deb"
dpkg-deb -e "$out/$base.deb" "$scratch/control"
# Scan dist separately because Tauri compresses the frontend inside its executable.
node scripts/release/audit-artifact.mjs --linux dist "$scratch/appimage-runtime" \
  "$scratch/squashfs-root" "$scratch/deb" "$scratch/control"

xvfb-run -a -s "-screen 0 1440x1000x24" dbus-run-session -- bash -c '
  openbox &
  exec /usr/bin/python3 scripts/qa/linux-smoke.py "$1"
' bash "$appimage"

cd "$out"
for file in "$base.AppImage" "$base.deb"; do
  sha256sum "$file" >"$file.sha256"
  sha256sum --check --strict "$file.sha256"
done
