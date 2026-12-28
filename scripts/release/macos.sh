#!/bin/bash
set -euo pipefail

mode=${1:-adhoc}
arch=${2:-arm64}
if [ "$#" -gt 2 ] || [[ "$mode" != adhoc && "$mode" != release ]]; then
  echo "Usage: $0 [adhoc|release] [arm64|x86_64|universal]" >&2
  exit 2
fi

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
for slice in "${slices[@]}"; do
  libdir=$(rustc --print target-libdir --target "$slice")
  if ! compgen -G "$libdir/libstd-*.rlib" >/dev/null; then
    echo "Rust standard library for $slice is missing. Use a Rust toolchain with that target installed." >&2
    exit 1
  fi
done
if [ "$mode" = release ]; then
  : "${MOSSBAND_PLAYWRIGHT:?Set MOSSBAND_PLAYWRIGHT to a folder containing playwright-core and install its Chromium}"
  MOSSBAND_PLAYWRIGHT=$(cd "$MOSSBAND_PLAYWRIGHT" && pwd -P)
  export MOSSBAND_PLAYWRIGHT
  : "${MOSSBAND_SIGN_IDENTITY:?Set MOSSBAND_SIGN_IDENTITY to a Developer ID Application identity}"
  : "${MOSSBAND_NOTARY_PROFILE:?Set MOSSBAND_NOTARY_PROFILE to the notarization profile name}"
  [[ "$MOSSBAND_SIGN_IDENTITY" == 'Developer ID Application: '* ]]
  if [ -n "$(git -C "$root" status --porcelain)" ]; then
    echo "Commit release changes before building public artifacts." >&2
    exit 1
  fi
fi
scratch=${MOSSBAND_RELEASE_DIR:-${TMPDIR:-/tmp}}
scratch=$(cd "$scratch" && pwd -P)
build=$(mktemp -d "$scratch/mossband-build.XXXXXXXX")
out=$(mktemp -d "$scratch/mossband-$mode.XXXXXXXX")
done_step

begin build
mkdir "$build/source" "$build/tmp"
export TMPDIR="$build/tmp"
if [ "$mode" = release ]; then
  git -C "$root" archive HEAD | tar -xf - -C "$build/source"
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
npm ci
node scripts/notices.mjs --check
npm run tauri -- build --ci --bundles app --no-sign --target "$target" -- --locked
app="$build/target/$target/release/bundle/macos/Mossband.app"
test -d "$app"
binary="$app/Contents/MacOS/agent-office"
for slice in "${slices[@]}"; do
  mach=${slice%%-*}
  [ "$mach" != aarch64 ] || mach=arm64
  xcrun lipo "$binary" -verify_arch "$mach"
  xcrun vtool -arch "$mach" -show-build "$binary" | awk '
    $1 == "minos" && ($2 == "14.0" || $2 == "14.0.0") { valid = 1 }
    END { exit !valid }
  '
done
install -m 644 LICENSE "$app/Contents/Resources/LICENSE"
done_step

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
version=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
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

begin 'save verified artifacts'
mv "$build/artifacts/$archive" "$build/artifacts/$archive.sha256" "$out/"
done_step
echo "Release files: $out"
