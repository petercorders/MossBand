#!/bin/bash
set +x
set -euo pipefail

mode=${1:-adhoc}
arch=${2:-arm64}
usage() {
  echo "Usage: $0 [adhoc|release] [arm64|x86_64|universal]" >&2
  echo "       $0 prebuild x86_64" >&2
  echo "       $0 release x86_64 --prebuilt PATH_TO_UNSIGNED_TAR_GZ" >&2
  exit 2
}
prebuilt=
case "$mode" in
  adhoc) [ "$#" -le 2 ] || usage ;;
  prebuild) [[ "$#" == 2 && "$arch" == x86_64 ]] || usage ;;
  release)
    if [ "$#" -gt 2 ]; then
      [[ "$#" == 4 && "$arch" == x86_64 && "$3" == --prebuilt && -n "$4" ]] || usage
      prebuilt="$(cd "$(dirname "$4")" && pwd -P)/$(basename "$4")"
    fi
    ;;
  *) usage ;;
esac

case "$arch" in
  arm64) target=aarch64-apple-darwin; slices=(aarch64-apple-darwin) ;;
  x86_64) target=x86_64-apple-darwin; slices=(x86_64-apple-darwin) ;;
  universal) target=universal-apple-darwin; slices=(aarch64-apple-darwin x86_64-apple-darwin) ;;
  *) echo "Unknown macOS architecture: $arch" >&2; exit 2 ;;
esac

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
step=preflight
last=none
build=
out=
finish() {
  status=$?
  trap - EXIT
  if [ -n "$build" ]; then
    /bin/rm -rf -- "$build"
  fi
  if [ "$status" -ne 0 ]; then
    echo "Release stopped at $step. Last completed stage: $last." >&2
    if [ -n "$out" ]; then
      echo "Local evidence is in $out. Each retry uses a new output directory." >&2
    fi
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
begin() { step=$1; echo "==> $step"; }
done_step() { last=$step; }

begin preflight
test "$(uname -s)" = Darwin
for command in git node npm cargo rustc xcrun codesign ditto shasum; do
  command -v "$command" >/dev/null
done
if [ -z "$prebuilt" ]; then
  for slice in "${slices[@]}"; do
    libdir=$(rustc --print target-libdir --target "$slice")
    if ! compgen -G "$libdir/libstd-*.rlib" >/dev/null; then
      echo "Rust standard library for $slice is missing. Use a Rust toolchain with that target installed." >&2
      exit 1
    fi
  done
fi
revision=$(git -C "$root" rev-parse HEAD)
if [ "$mode" != adhoc ] && [ -n "$(git -C "$root" status --porcelain)" ]; then
  echo "Commit release changes before building public artifacts." >&2
  exit 1
fi
if [ "$mode" = release ]; then
  : "${MOSSBAND_PLAYWRIGHT:?Set MOSSBAND_PLAYWRIGHT to a folder containing playwright-core and install its Chromium}"
  MOSSBAND_PLAYWRIGHT=$(cd "$MOSSBAND_PLAYWRIGHT" && pwd -P)
  export MOSSBAND_PLAYWRIGHT
  : "${MOSSBAND_SIGN_IDENTITY:?Set MOSSBAND_SIGN_IDENTITY to a Developer ID Application identity}"
  : "${MOSSBAND_NOTARY_PROFILE:?Set MOSSBAND_NOTARY_PROFILE to the notarization profile name}"
  : "${TAURI_SIGNING_PRIVATE_KEY:?Provide the updater signing key in the environment}"
  : "${MOSSBAND_RELEASE_NOTES_EN:?Set the path to the English release notes}"
  : "${MOSSBAND_RELEASE_NOTES_KO:?Set the path to the Korean release notes}"
  MOSSBAND_RELEASE_NOTES_EN="$(cd "$(dirname "$MOSSBAND_RELEASE_NOTES_EN")" && pwd -P)/$(basename "$MOSSBAND_RELEASE_NOTES_EN")"
  MOSSBAND_RELEASE_NOTES_KO="$(cd "$(dirname "$MOSSBAND_RELEASE_NOTES_KO")" && pwd -P)/$(basename "$MOSSBAND_RELEASE_NOTES_KO")"
  test -s "$MOSSBAND_RELEASE_NOTES_EN"
  test -s "$MOSSBAND_RELEASE_NOTES_KO"
  node -e 'if (!require(process.argv[1]).plugins.updater.pubkey.trim()) {
    console.error("Commit the production updater public key in src-tauri/tauri.conf.json before releasing.");
    process.exit(1);
  }' "$root/src-tauri/tauri.conf.json"
  [[ "$MOSSBAND_SIGN_IDENTITY" == 'Developer ID Application: '* ]]
fi
# Only the signing command receives the updater secret.
unset updater_key updater_password
updater_key=${TAURI_SIGNING_PRIVATE_KEY:-}
updater_password=${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}
unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD TAURI_SIGNING_PRIVATE_KEY_PATH
scratch=${MOSSBAND_RELEASE_DIR:-${TMPDIR:-/tmp}}
scratch=$(cd "$scratch" && pwd -P)
build=$(mktemp -d "$scratch/mossband-build.XXXXXXXX")
out=$(mktemp -d "$scratch/mossband-$mode.XXXXXXXX")
done_step

begin build
mkdir "$build/source" "$build/tmp"
export TMPDIR="$build/tmp"
if [ "$mode" != adhoc ]; then
  git -C "$root" archive "$revision" | tar -xf - -C "$build/source"
else
  # Smoke-test the current code, including new files, in a disposable copy.
  git -C "$root" ls-files --cached --others --exclude-standard -z |
    tar -cf - -C "$root" --null -T - | tar -xf - -C "$build/source"
fi
cd "$build/source"
export CARGO_TARGET_DIR="$build/target"
export npm_config_cache="$build/npm-cache"
export MACOSX_DEPLOYMENT_TARGET=14.0
unset RUSTFLAGS APPLE_SIGNING_IDENTITY APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD
unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID APPLE_API_ISSUER APPLE_API_KEY APPLE_API_KEY_PATH
# Unit separators preserve spaces in the physical build and home paths.
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$build=/mossband-build"
CARGO_ENCODED_RUSTFLAGS+=$'\x1f'"--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
CARGO_ENCODED_RUSTFLAGS+=$'\x1f'"--remap-path-prefix=$HOME=/build-home"
CARGO_ENCODED_RUSTFLAGS+=$'\x1f'"--remap-path-prefix=$(rustc --print sysroot)=/rust"
version=$(node -p 'require("./src-tauri/tauri.conf.json").version')
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
unsigned="Mossband-$version-macos-x86_64-unsigned.tar.gz"
if [ -n "$prebuilt" ]; then
  begin 'prebuilt Intel provenance'
  test "$(basename "$prebuilt")" = "$unsigned"
  # Compare the actual digest and filename, without using the sidecar to select which file to read.
  actual=$(cd "$(dirname "$prebuilt")" && shasum -a 256 "$unsigned")
  if [ "$actual" != "$(cat "$prebuilt.sha256")" ]; then
    echo "The unsigned Intel archive does not match its SHA-256 file." >&2
    exit 1
  fi
  mkdir "$build/prebuilt"
  /usr/bin/tar -xzf "$prebuilt" -C "$build/prebuilt"
  if [ "$(cat "$build/prebuilt/source-commit")" != "$revision" ]; then
    echo "The unsigned Intel archive was built from a different commit." >&2
    exit 1
  fi
  app="$build/prebuilt/Mossband.app"
  done_step
else
  app="$build/target/$target/release/bundle/macos/Mossband.app"
fi
if [ -z "$prebuilt" ]; then
  npm ci
  node scripts/notices.mjs --check
  npm run tauri -- build --ci --bundles app --no-sign --target "$target" -- --locked -j 4
fi
begin 'bundle identity'
test -d "$app"
test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$version"
test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")" = "$(node -p 'require("./src-tauri/tauri.conf.json").identifier')"
binary="$app/Contents/MacOS/agent-office"
if [ -n "$prebuilt" ] || [ "$mode" = prebuild ]; then
  test "$(xcrun lipo -archs "$binary")" = x86_64
fi
for slice in "${slices[@]}"; do
  mach=${slice%%-*}
  [ "$mach" != aarch64 ] || mach=arm64
  xcrun lipo "$binary" -verify_arch "$mach"
  xcrun vtool -arch "$mach" -show-build "$binary" | awk '
    $1 == "minos" && ($2 == "14.0" || $2 == "14.0.0") { valid = 1 }
    END { exit !valid }
  '
done
if [ -n "$prebuilt" ]; then
  node scripts/release/audit-artifact.mjs "$app"
fi
install -m 644 LICENSE "$app/Contents/Resources/LICENSE"
done_step

if [ "$mode" = prebuild ]; then
  begin 'unsigned Intel archive'
  printf '%s\n' "$revision" >"$build/source-commit"
  node scripts/release/audit-artifact.mjs dist "$app" "$build/source-commit"
  # The release signs this app later. Sign a copy here to find a bundle that cannot be signed.
  ditto "$app" "$build/sign-check/Mossband.app"
  codesign --force --options runtime --timestamp=none --sign - "$build/sign-check/Mossband.app"
  codesign --verify --strict --deep "$build/sign-check/Mossband.app"
  codesign -d --verbose=4 "$build/sign-check/Mossband.app" 2>&1 | grep -E '^CodeDirectory .*flags=.*[(,]runtime[),]' >/dev/null
  /usr/bin/tar --no-mac-metadata --uid 0 --gid 0 --uname root --gname wheel -czf "$out/$unsigned" \
    -C "$build" source-commit -C "$(dirname "$app")" Mossband.app
  (cd "$out" && shasum -a 256 "$unsigned" >"$unsigned.sha256" && shasum -a 256 -c "$unsigned.sha256")
  done_step
  echo "Unsigned Intel files: $out"
  exit 0
fi

if [ -n "$prebuilt" ]; then
  begin 'build frontend for screen checks'
  npm ci
  node scripts/notices.mjs --check
  npm run build
  done_step
fi

if [ "$mode" = release ]; then
  begin 'screen performance'
  MOSSBAND_DIST="$build/source/dist" MOSSBAND_E2E_JOBS=1 MOSSBAND_E2E_CPU_RATE=1 \
    MOSSBAND_E2E_SOFTWARE_GPU=0 MOSSBAND_E2E_REPORT_GPU=1 MOSSBAND_SHOTS="$out/screen-performance" \
    node tests/e2e/run.mjs --performance
  done_step
fi

begin 'hardened runtime signing'
if [ "$mode" = adhoc ]; then
  codesign --force --options runtime --timestamp=none --sign - "$app"
else
  codesign --force --options runtime --timestamp --sign "$MOSSBAND_SIGN_IDENTITY" "$app"
fi
codesign --verify --strict --deep "$app"
codesign -d --verbose=4 "$app" 2>&1 | grep -E '^CodeDirectory .*flags=.*[(,]runtime[),]' >/dev/null
done_step

begin 'artifact privacy audit'
node scripts/release/audit-artifact.mjs dist "$app"
done_step

if [ "$mode" = adhoc ]; then
  begin 'local smoke-test app'
  ditto "$app" "$out/Mossband.app"
  done_step
  echo "Ad-hoc app: $out/Mossband.app"
  exit 0
fi

begin notarization
submit="$build/Mossband-submit.zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$submit"
# Read the status even if notarytool exits successfully with a rejected submission.
reply="$build/notary-result.json"
if ! xcrun notarytool submit "$submit" --keychain-profile "$MOSSBAND_NOTARY_PROFILE" --wait --timeout 30m --output-format json >"$reply"; then
  echo "Notarization submission or wait failed. Check the status of any printed submission ID." >&2
  node -e 'try { const r=require(process.argv[1]); if (r.id) console.error("Submission ID:", r.id); } catch {}' "$reply"
  exit 1
fi
node -e 'const r=require(process.argv[1]); console.log(r.id, r.status); if(r.status !== "Accepted") process.exit(1);' "$reply"
done_step

begin stapling
xcrun stapler staple "$app"
xcrun stapler validate "$app"
done_step

begin 'ZIP and SHA-256'
archive="Mossband-$version-macos-$arch.zip"
mkdir "$build/artifacts"
ditto -c -k --sequesterRsrc --keepParent "$app" "$build/artifacts/$archive"
(cd "$build/artifacts" && shasum -a 256 "$archive" >"$archive.sha256" && shasum -a 256 -c "$archive.sha256")
done_step

begin 'Gatekeeper on the extracted ZIP'
ditto -x -k "$build/artifacts/$archive" "$build/extracted"
packed="$build/extracted/Mossband.app"
node scripts/release/audit-artifact.mjs "$packed"
codesign --verify --deep --strict "$packed"
xcrun stapler validate "$packed"
spctl --assess --type execute --verbose=4 "$packed"
done_step

begin 'signed updater archive'
update_archive="Mossband-$version-macos-$arch.app.tar.gz"
/usr/bin/tar --no-mac-metadata --uid 0 --gid 0 --uname root --gname wheel -czf "$build/artifacts/$update_archive" \
  -C "$(dirname "$app")" Mossband.app
sign_update() (
  export TAURI_SIGNING_PRIVATE_KEY="$updater_key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$updater_password"
  if ! npm run --silent tauri -- signer sign --app-version "$version" "$1" >/dev/null 2>&1; then
    echo "Updater signing failed. Check the signing key and its password." >&2
    exit 1
  fi
)
sign_update "$build/artifacts/$update_archive"
manifest_source="$build/update-metadata"
node scripts/release/update-manifest.mjs prepare "$manifest_source" "$build/artifacts/$update_archive" \
  "$version" "$arch" "$MOSSBAND_RELEASE_NOTES_EN" "$MOSSBAND_RELEASE_NOTES_KO"
for slice in "${slices[@]}"; do
  sign_update "$manifest_source/darwin-${slice%%-*}.json"
done
unset updater_key updater_password
node scripts/release/update-manifest.mjs create "$build/artifacts/latest.json" "$manifest_source"
host=$(rustc -vV | awk '$1 == "host:" { print $2 }')
verifier="$binary"
if [ "$arch" != universal ] && [ "$target" != "$host" ]; then
  cargo build --locked --release -j 4 --target "$host" --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol
  verifier="$build/target/$host/release/agent-office"
fi
for slice in "${slices[@]}"; do
  "$verifier" --verify-update "$build/artifacts/latest.json" "$build/artifacts/$update_archive" "darwin-${slice%%-*}"
done
mkdir "$build/extracted-update"
/usr/bin/tar -xzf "$build/artifacts/$update_archive" -C "$build/extracted-update"
packed_update="$build/extracted-update/Mossband.app"
node scripts/release/audit-artifact.mjs "$packed_update"
codesign --verify --deep --strict "$packed_update"
xcrun stapler validate "$packed_update"
spctl --assess --type execute --verbose=4 "$packed_update"
done_step

begin 'save verified artifacts'
mv "$build/artifacts/$archive" "$build/artifacts/$archive.sha256" \
  "$build/artifacts/$update_archive" "$build/artifacts/$update_archive.sig" "$build/artifacts/latest.json" "$out/"
done_step
echo "Release files: $out"
