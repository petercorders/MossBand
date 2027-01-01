# Development on macOS · 개발과 시험

[English guide](guide.en.md) · [한국어 사용 안내](guide.md) · [Contributing](../.github/CONTRIBUTING.md)

## Build from source

Use macOS 14 or later, Xcode Command Line Tools (`xcode-select --install`), Node.js 24 with npm, and stable Rust with Cargo and rustfmt. CI uses Node.js 24. Run commands from the repository root. You do not need an agent CLI or a model account to build.

macOS 14 이상에서 Xcode 명령어 라인 도구, npm이 포함된 Node.js 24, Cargo와 rustfmt가 포함된 안정판 Rust를 준비합니다. 저장소 최상위 폴더에서 실행합니다. 빌드에 에이전트 CLI나 모델 계정은 필요 없습니다.

```sh
npm ci
npm run tauri -- build --bundles app --no-sign
```

Tauri runs `npm run build` before packaging. By itself, that command type-checks the frontend and puts the web files in `dist/`. The app is at `src-tauri/target/release/bundle/macos/Mossband.app`. If you set `CARGO_TARGET_DIR`, look under that directory in place of `src-tauri/target`.

Tauri는 앱을 묶기 전에 `npm run build`를 실행합니다. 이 명령만 실행하면 타입을 확인하고 웹 파일을 `dist/`에 만듭니다. 앱은 기본적으로 `src-tauri/target/release/bundle/macos/Mossband.app`에 생깁니다. `CARGO_TARGET_DIR`을 지정했다면 `src-tauri/target` 대신 그 폴더를 확인합니다.

### Run the app while editing

**The development app shares data with the installed app.** Use `npm run tauri dev` in a separate terminal only if you intend to use that data. A second launch normally shows the existing window. For an isolated UI check, use the [screen tests](#screen-tests). To try a live session, install Codex CLI or Claude Code and use a throwaway Git repository. Live sessions use your CLI settings and can send requests to your provider.

**개발 앱은 설치한 앱과 데이터를 공유합니다.** 이 데이터를 써도 될 때 별도 터미널에서 `npm run tauri dev`를 실행합니다. 이미 실행 중이면 보통 기존 창이 앞으로 나옵니다. 화면만 따로 보려면 아래 화면 시험을 사용합니다. 실제 세션은 Codex CLI나 Claude Code를 설치하고 임시 Git 저장소에서 엽니다. CLI 설정에 따라 모델 제공자에게 요청을 보낼 수 있습니다.

### Refresh third-party notices

The dev, typecheck and build scripts prepare notices automatically. Cargo may need network access on the first run. After changing manifests, lockfiles, bundled assets or other inputs listed by `noticeInputs()` in `scripts/notices.mjs`, run the following and review the tracked changes.

개발, 타입 확인, 빌드 전에 고지를 자동으로 준비합니다. Cargo 캐시에 필요한 패키지가 없으면 처음에 네트워크 연결이 필요할 수 있습니다. 의존성, 잠금 파일, 포함 자산 등 고지 입력이 바뀌면 아래 명령을 실행하고 변경 내역을 검토합니다.

```sh
npm ci
node scripts/notices.mjs
node scripts/notices.mjs --check
```

Review the changes in `scripts/notices-index.json`. The input `scripts/notice-sources/index.json` lists pinned sources and hashes. Generated `src/third-party-notices.json` stays local.

배포 패키지 외에 확인한 원문의 주소와 해시는 `scripts/notice-sources/index.json`에 있습니다. 고지 목록과 확인하지 못한 항목은 `scripts/notices-index.json`에 남습니다. 앱에 들어가는 `src/third-party-notices.json`은 커밋하지 않습니다.

## Run the checks

After `npm ci`, build the frontend before running Rust tests. The subshell gives tests a temporary Codex home and ignores your global Git config. The shard count command does not launch Chromium.

`npm ci` 뒤 Rust 시험보다 먼저 화면을 빌드합니다. 괄호 안에서만 임시 Codex 홈을 쓰고 전역 Git 설정을 무시합니다. `--check-shards`는 브라우저를 열지 않고 화면 시험의 분배 결과를 출력합니다.

```sh
npm run typecheck
npm run build
node --test tests/*.test.mjs
node tests/e2e/run.mjs --check-shards
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo check --locked --manifest-path src-tauri/Cargo.toml
(
  export CODEX_HOME="$(mktemp -d)" GIT_CONFIG_GLOBAL=/dev/null
  cargo test --locked --manifest-path src-tauri/Cargo.toml -- --show-output
)
```

The app uses Apple Git (`/usr/bin/git`). Some remote tests skip on older versions. To repeat the CI remote checks, use a Git with URL reset support (2.46 or later) on your PATH. The override below applies only to tests.

앱은 Apple Git(`/usr/bin/git`)을 사용합니다. 버전이 낮으면 일부 원격 시험을 건너뜁니다. CI의 추가 원격 시험을 실행하려면 URL 초기화를 지원하는 Git 2.46 이상을 PATH에 준비합니다. 아래 실행 파일 지정은 시험에만 적용됩니다.

```sh
git --version
(
  export CODEX_HOME="$(mktemp -d)" GIT_CONFIG_GLOBAL=/dev/null
  export MOSSBAND_TEST_REMOTE_GIT="$(command -v git)"
  cargo test --locked --manifest-path src-tauri/Cargo.toml workspace::push::tests:: -- --show-output
)
```

## Checks on GitHub

The owner decides whether to approve a pull request. Each pull request runs one short check on Ubuntu 24.04 for types, Node tests, screen shard coverage and the build. It appears as **PR checks passed**. [Pull request workflow](../.github/workflows/pr.yml)

Before the daily release, maintainers push the commit to a `check/*` branch and review the full checks there. The workflow runs all Chromium shards and the Ubuntu package with Rust tests and a packaged-app smoke test. A Windows job tests only the code listed in `src-tauri/src/layers.rs`, with `cargo test --locked --manifest-path src-tauri/layers/Cargo.toml`. A push to a `check/windows-*` branch runs only that job. A run by hand from the Actions tab always runs everything. No pull request runs it. Maintainers also run the Rust tests and `cargo fmt --check` on a Mac, and the [release files workflow](../.github/workflows/release-files.yml) builds and checks the Intel macOS app. [Release checks workflow](../.github/workflows/full-checks.yml)

PR 승인 여부는 소유자가 결정합니다. 각 PR에서 Ubuntu 24.04로 타입, Node 시험, 화면 시험 분배와 빌드를 확인하는 짧은 검사 하나를 실행합니다. GitHub에는 **PR checks passed**로 표시됩니다.

하루 한 번 릴리스하기 전에 관리자가 커밋을 `check/*` 브랜치에 올리고 그 전체 검사 결과를 확인합니다. 전체 Chromium 화면 시험, Ubuntu 패키지와 Rust 시험 및 패키지 실행을 확인합니다. Windows 작업은 `src-tauri/src/layers.rs`에 적힌 코드만 `cargo test --locked --manifest-path src-tauri/layers/Cargo.toml`로 시험합니다. `check/windows-*` 브랜치에 올리면 이 작업만 실행합니다. Actions 탭에서 직접 실행하면 항상 전부 실행합니다. PR에서는 실행하지 않습니다. macOS의 Rust 시험과 `cargo fmt --check`는 관리자가 Mac에서 실행하고, Intel macOS 패키지는 릴리스 파일 워크플로에서 만들고 확인합니다.

## Screen tests

Chromium runs the built UI with a fake backend. Rebuild after editing the frontend. Use the same terminal for setup and test runs. The commands install the [CI version of Playwright](../.github/workflows/screen-shard.yml) outside the project. To use an existing Chromium, set `MOSSBAND_CHROMIUM` to the executable path and skip the browser install line.

빌드한 화면을 가짜 백엔드와 함께 Chromium에서 엽니다. 화면을 고친 뒤 다시 빌드합니다. 아래 명령은 같은 터미널에서 실행합니다. Playwright는 프로젝트 밖에 설치합니다. 이미 설치한 Chromium은 실행 파일 경로를 `MOSSBAND_CHROMIUM`에 지정하고 브라우저 설치 줄을 건너뜁니다.

```sh
npm run build
export MOSSBAND_PLAYWRIGHT="$(mktemp -d)"
export PLAYWRIGHT_BROWSERS_PATH="$MOSSBAND_PLAYWRIGHT/browsers"
npm install --prefix "$MOSSBAND_PLAYWRIGHT" --no-save --no-package-lock playwright-core@1.66.1
node "$MOSSBAND_PLAYWRIGHT/node_modules/playwright-core/cli.js" install --no-shell chromium
export MOSSBAND_E2E_JOBS=1
node tests/e2e/run.mjs languageEnglishFirstRun createWithClaudeFromForest
```

Pass exported function names from `tests/e2e/*.mjs` to select scenarios. The default locale is Korean. With no arguments, `node tests/e2e/run.mjs` runs all scenarios. GitHub Actions splits the scenarios across jobs. To run just the two timing measurements, use `node tests/e2e/run.mjs --performance`.

`tests/e2e/*.mjs`에서 내보내는 함수 이름으로 시나리오를 고릅니다. 기본 언어는 한국어입니다. 예를 들어 두 언어의 배치는 `languageFitsKorean`과 `languageFitsEnglish`로 봅니다. `node tests/e2e/run.mjs`는 전체를 실행합니다. GitHub Actions에서는 여러 작업으로 나눠 실행합니다. 실제 프레임 속도를 재는 두 시험만 실행하려면 `node tests/e2e/run.mjs --performance`를 사용합니다.

On failure, look for `failed-<scenario>.png` and `failed-<scenario>.json` in `src-tauri/target/qa/e2e` or `MOSSBAND_SHOTS`. Capture requires a page that is still available. Review these files before sharing them.

실패하면 페이지가 남아 있을 때 `src-tauri/target/qa/e2e` 또는 `MOSSBAND_SHOTS`에 화면과 상태를 저장하려고 합니다. 다시 실행하거나 파일을 공유하기 전에 내용을 확인합니다.

## Workspace session records · 워크스페이스 세션 기록

The first session still reads the checkout's existing tool preference, task drafts and conversation records. Additional sessions use stable UUIDs recorded by checkout in `workspace-sessions-v1/slots/`. Their conversation links and task drafts are kept in that versioned directory, keyed by the checkout and session UUID. Each slot records whether its tab is closed. An empty slot ID stores the original tab’s visibility. Closed terminal slots are removed immediately. Closed agent slots are pruned once their conversation and task drafts are known to be empty. Older Mossband versions read and update the original files and leave the additional sessions' directory alone. Process IDs and terminal output belong to the running app and are not saved across restarts.

첫 번째 세션은 기존 폴더의 도구 설정, 작업 초안, 대화 기록을 읽습니다. 추가 세션의 UUID는 `workspace-sessions-v1/slots/` 아래 폴더별로 기록됩니다. 추가 세션의 대화 링크와 작업 초안도 이 버전 디렉터리에 폴더와 UUID로 구분해 저장합니다. 이전 버전은 원래 파일을 계속 사용하며 추가 세션 디렉터리는 건드리지 않습니다. 실행 중인 프로세스 ID와 터미널 출력은 앱을 다시 시작하면 이어지지 않습니다.

## Further checks · 추가 시험

These are optional. The Python scripts below use Python 3. Native UI scripts that use `orca computer` require Orca. Build patched apps in a disposable copy. Never run the patches in your working checkout. For live CLI compatibility notes, see the [Claude Code observations](mossband-claude-residents.md) in Korean. Only Claude Code 2.1.358 was checked, without a real account session.

아래는 선택 사항입니다. Python 스크립트는 Python 3을 씁니다. `orca computer`를 쓰는 화면 시험에는 Orca가 필요합니다. [Claude Code 실측](mossband-claude-residents.md)은 2.1.358만 대상으로 했으며 실제 계정으로 세션을 열지는 않았습니다.

### 문구와 고장 재현

화면과 메뉴 문구는 `src/text.ts`의 한국어와 영어를 함께 고칩니다. Rust가 보내는 오류 코드는 `src-tauri/src/fault.rs`에 있습니다. 관련 시험은 `tests/text.test.mjs`입니다. 실제 앱 시험용 패치는 `scripts/qa`에 있습니다. `tests/patches.test.mjs`에서 패치 적용 오류가 나면 현재 소스와 패치를 대조합니다.

아래 명령은 별도 복사본에 이름표 관련 변경을 하나씩 넣고 Node 시험 결과를 비교합니다. `scripts/qa/mutants.tsv`의 첫 열에서 다른 그룹을 고를 수 있습니다. 화면 그룹에는 위의 Chromium 환경이 필요합니다. Rust 그룹은 오프라인으로 실행하므로 패키지를 미리 받아 둡니다.

```sh
python3 scripts/qa/mutants.py "$(mktemp -d)" signs
```

일부 편집기, 종료, 첫 작업 관련 변경은 이전 소스에 맞춰져 있습니다. `mutants.tsv`, `quit_mutants.py`, `task_mutants.py`에서 바꾸려는 코드가 현재 소스와 일치하는지 먼저 확인합니다. 변경이 적용되지 않은 경우는 시험이 고장을 발견한 것으로 세지 않습니다.

`sh scripts/qa/record_roundtrip.sh "$(mktemp -d)"`는 과거 커밋 `9363521`과 현재 소스를 빌드해 같은 임시 앱 데이터를 번갈아 읽고 씁니다. 등록, 대화와 알림 설정을 비교합니다. 이어서 작은 디스크 이미지로 공간 부족과 읽기 전용 볼륨을 확인합니다. 다른 커밋과 비교하려면 폴더 뒤에 적습니다.

### 별도 앱에서 종료와 대화 재개 확인

작업 중인 폴더와 분리된 **일회용 복사본**에서만 아래 명령을 실행합니다. 패치가 앱 식별자를 `local.agentoffice.qa`로 바꾸므로 고지를 다시 만듭니다. 빌드까지 성공한 뒤에만 Python 명령을 실행합니다.

```sh
npm ci &&
git apply scripts/qa/background-window.patch &&
node scripts/notices.mjs &&
npm run tauri -- build --bundles app --no-sign
```

```sh
app="${CARGO_TARGET_DIR:-src-tauri/target}/release/bundle/macos/Mossband.app"
python3 scripts/qa/quit_native.py "$app" "$(mktemp -d)"
python3 scripts/qa/dialog_tree.py "$app" "$(mktemp -d)"
```

`quit_native.py`는 임시 홈과 가짜 Codex(`scripts/qa/codex`)를 사용합니다. 앱이 종료 단계를 홈의 `quit-steps.txt`에 적습니다. `hold-<단계>`에 밀리초를 적어 두면 그 단계에서 잠시 멈춥니다. 시험용 앱은 앞으로 나오지 않으므로 창이 다시 보이는지까지만 확인합니다.

`dialog_tree.py`는 기본 40회 앱을 열어 대화상자의 접근성 트리를 읽습니다. 언어는 macOS를 따르도록 둡니다. `quit_native.py`의 `language`는 실제 메뉴에서 언어를 바꿉니다. 선택이 시험용 앱의 WebKit 저장소에 남으므로 두 스크립트를 동시에 실행하지 않습니다.

`resume_native.py`는 설치된 Codex CLI를 `/opt/homebrew/bin`과 `/usr/local/bin`에서 찾습니다. 앞의 시험용 앱과 가짜 모델을 사용합니다. 각 부분은 별도 `HOME`과 `CODEX_HOME`을 씁니다. 일부만 돌리려면 빈 폴더 뒤에 `swapped side spoiled2`처럼 부분 이름을 적습니다. [Codex 대화 재개 측정](mossband-codex-resume.md)에 조건과 결과가 있습니다.

```sh
python3 scripts/qa/resume_native.py "$app" "$(mktemp -d)"
```

`scripts/qa/model_requests.py`는 같은 조작에서 일반 터미널의 Codex와 시험용 앱의 Codex가 보낸 모델 요청 수를 가짜 모델로 셉니다. 파일 첫머리의 `plain`, `mossband`, `compare` 사용법과 [요청 수 측정](mossband-model-requests.md)을 참고합니다. 양쪽에 `RESUME=1`을 주면 대화를 끝내고 잇는 조작도 셉니다.

`scripts/qa/fake_model.py`는 이 기기에서만 응답하는 가짜 모델을 엽니다. 요청 본문을 파일에 남기므로 예시 데이터만 사용합니다.

앱은 데이터 폴더마다 하나만 실행됩니다(`src-tauri/src/single.rs`). 이전 식별자의 데이터 복사는 정식 식별자를 쓰는 릴리스 빌드에서 시작합니다. 먼저 연 앱이 답하지 않으면 다음 실행은 창 없이 macOS 알림을 표시하고 끝납니다(`src-tauri/src/stuck.rs`).

### 성능 기록

패치를 적용하지 않은 원래 저장소에서 `npm ci` 후 진행합니다. 아래에서 폴더 자리에는 실제 경로를 넣습니다.

- `sh scripts/qa/perf_build.sh <빈 폴더>`가 작업 트리를 복사해 뒤에 머무는 앱을 만듭니다. `python3 scripts/qa/perf_native.py <빌드 폴더> <빈 결과 폴더>`가 L0·L4·L12를 번갈아 측정해 회차별 JSON과 `table.txt`를 남깁니다. 임시 홈과 가짜 Codex(`scripts/qa/perf-codex`)를 사용합니다. CPU와 메모리는 앱과 WebKit 프로세스 합계이며 WindowServer는 빠집니다.
- PTY 측정용 앱은 `sh scripts/qa/perf_build.sh <빈 폴더> 1`로 만듭니다. `python3 scripts/qa/pty_native.py <빌드 폴더> <빈 결과 폴더>`로 가짜 Codex(`scripts/qa/pty-codex`)의 출력과 키 응답을 잽니다. 10분 동안 숨기려면 `--hidden 600`을 더합니다. [성능 기준값](mossband-performance-baseline.md)에 조건과 측정값이 있습니다.
- `sh scripts/qa/forest_native.sh <빈 폴더>`로 앱을 만듭니다. `python3 scripts/qa/forest_native.py <빌드 폴더> <빈 결과 폴더>`는 주민 100명과 200명의 상태를 합성합니다. PTY와 Codex는 띄우지 않습니다. 앱이 앞으로 나오고, 가려지고, 최소화되고, 다른 Space로 갑니다. 기본값으로 60초 동안 입력이 없어야 시작합니다. 측정 중에는 다른 검사를 함께 돌리지 않습니다. `--loads 4,12 --steps front,choose`로 적은 주민도 잽니다. `--rest --loads 1,6 --steps front`는 모두 쉬는 숲을 잽니다.
## Release files

The updater reads `latest.json` from the latest stable release of `petercorders/MossBand`. Use the `vX.Y.Z` tag for version `X.Y.Z`. Checks use the public asset without an account or project metadata. The app verifies the signed platform entry before showing the release notes. Each entry binds the notes, version, platform, archive address and archive signature. The app then verifies the downloaded archive. On macOS it checks the new bundle against the installed app’s Apple signing requirement before exchanging the bundles. On Windows the download is the installer itself, which has no Windows certificate: the app saves it to a new folder, verifies that file while nobody can change it, ends the sessions, starts it with `/P /UPDATE` (and `/R` to start the app again) and quits. Only an app in the folder of the installer’s uninstall record is updated. The update leaves the application data folders in place.

Generate the production updater key with `npm run tauri -- signer generate --write-keys <path-outside-the-repository>`. Choose a strong password. Keep the private key and password in the release secret store and retain a protected backup. Commit the contents of the generated public key file as `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`. An empty key disables updates in local builds and blocks the public release script. Preserve that key across releases so existing apps can verify future updates.

From the Actions tab on `main`, run **Build release files** with a `vX.Y.Z` tag or the full commit SHA on `main`. A tag must match the app version. The workflow resolves the revision once and uses that SHA on both builders. Use the artifacts from a successful run. Ubuntu runs the AppImage smoke test and installs the audited deb with Apt on a fresh runner before checking that its window opens. The workflow stages files as Actions artifacts.

For a public build set the usual Apple signing and notarization environment. Supply `TAURI_SIGNING_PRIVATE_KEY` and, if set, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` through the release environment. Set `MOSSBAND_RELEASE_NOTES_EN` and `MOSSBAND_RELEASE_NOTES_KO` to UTF-8 plain-text files. Check out the same release commit locally. Run `scripts/release/macos.sh release arm64` for Apple Silicon. For Intel, download the unsigned app archive and its checksum together from that run and run:

```sh
scripts/release/macos.sh release x86_64 --prebuilt /path/to/Mossband-X.Y.Z-macos-x86_64-unsigned.tar.gz
```

Use the original artifact filename. The signing script uses the workflow artifact as the source of the Intel bundle. It checks the archive’s checksum, the recorded commit against local HEAD, the app version and identifier, and the Intel slice and minimum macOS version. It runs the frontend performance checks on the release source and uses the local Rust target for signature verification. Intel builds can also use `release x86_64` directly with an Intel Rust target installed. For a single bundle containing both slices use `release universal` with both Rust targets. The script signs the update archive after Apple notarization and stapling. It signs the manifest entries with the same key, verifies both signatures against the app’s public key for each included architecture and assesses the extracted bundle with Gatekeeper.

Upload the signed installer ZIPs, AppImage and deb and their `.sha256` files. Add the macOS `.app.tar.gz` updater archives and their `.sig` files, and one `latest.json`. Ubuntu users update through the releases link. If building the architectures separately, combine their manifests with `node scripts/release/update-manifest.mjs merge <new-latest.json> <arm64-latest.json> <x86_64-latest.json>`. Use the merged result as `latest.json`. The merge preserves both signed platform entries and requires matching release notes and versions. Add the files to a draft before making the release latest, so people see a complete set. The first release that includes the updater must still be installed manually by 0.1.0 users.

Windows installers come from the `windows-installer` jobs, named `Mossband-X.Y.Z-windows-x64-setup.exe` and `-arm64-setup.exe`. Add them to `latest.json` on the Mac that signs, with the same updater key, notes files and release commit as above. From the folder that holds both installers and the macOS `latest.json`, with `TAURI_SIGNING_PRIVATE_KEY` (and its password) set:

```sh
for arch in x64 arm64; do
  setup=Mossband-X.Y.Z-windows-$arch-setup.exe
  npm --prefix <repository> run --silent tauri -- signer sign --app-version X.Y.Z "$PWD/$setup"
  node <repository>/scripts/release/update-manifest.mjs prepare windows-$arch "$setup" X.Y.Z windows-$arch "$MOSSBAND_RELEASE_NOTES_EN" "$MOSSBAND_RELEASE_NOTES_KO"
  for entry in windows-$arch/windows-*.json; do
    npm --prefix <repository> run --silent tauri -- signer sign --app-version X.Y.Z "$PWD/$entry"
  done
  node <repository>/scripts/release/update-manifest.mjs create windows-$arch.json windows-$arch
done
node <repository>/scripts/release/update-manifest.mjs merge latest-all.json latest.json windows-x64.json windows-arm64.json
<app> --verify-update latest-all.json Mossband-X.Y.Z-windows-x64-setup.exe windows-x86_64
<app> --verify-update latest-all.json Mossband-X.Y.Z-windows-arm64-setup.exe windows-aarch64
```

`<app>` is the program inside the released macOS bundle of the same version (`Mossband.app/Contents/MacOS/agent-office`). It exits with 0 when the entry and the installer match the app’s public key. Upload `latest-all.json` as `latest.json`, and the two installers with their `.sha256` files.

After the release is public, download its two macOS ZIP `.sha256` files and run `node scripts/release/cask.mjs X.Y.Z <path-to-arm64.zip.sha256> <path-to-x86_64.zip.sha256>`. Commit the changed `Casks/mossband.rb` to `main`, which is what `brew tap` reads.

Use throwaway updater keys and a separate app identifier for ad-hoc tests. Only the `update-test` Cargo feature with `io.github.petercorders.mossband.updatetest` permits an explicit localhost address, set at build time through `MOSSBAND_UPDATE_TEST_ENDPOINT`. The release script builds without that feature.
