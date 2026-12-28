# 개발과 macOS 빌드

[README](readme/README.ko.md) · [사용 안내](guide.md)

명령은 모두 저장소의 최상위 폴더에서 실행합니다.

Node.js, Rust 및 macOS Command Line Tools가 필요합니다.

```sh
npm ci
npm run tauri dev
npm run tauri build -- --bundles app --no-sign
```

빌드 결과는 `src-tauri/target/release/bundle/macos/Mossband.app`에 있습니다.

두 잠금 파일이나 포함 자산이 바뀌면 `npm ci` 뒤 `node scripts/notices.mjs`를 실행합니다. 고지 준비는 Cargo 캐시에 필요한 패키지가 없을 때만 잠금 파일에 맞춰 내려받습니다. 앱에 들어갈 전문은 설치된 패키지와 해당 버전의 공식 저장소에서 확인한 원문에서 가져옵니다. 원문의 주소와 해시는 `scripts/notice-sources/index.json`에, 확인하지 못한 전문은 `scripts/notices-index.json`에 기록됩니다. `node scripts/notices.mjs --check`로 다시 대조할 수 있습니다.

```sh
npm run typecheck
node --test tests/*.test.mjs
npm run build
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

화면 시험은 빌드한 화면을 가짜 백엔드와 함께 Chromium에서 돌립니다. `playwright-core`는 의존성에 넣지 않았으므로 설치된 폴더를 알려 줍니다. `node "$MOSSBAND_PLAYWRIGHT/node_modules/playwright-core/cli.js" install --no-shell chromium`으로 전체 Chromium을 설치합니다. 다른 Chromium을 쓰려면 `MOSSBAND_CHROMIUM`에 실행 파일을 지정합니다.

```sh
npm run build
MOSSBAND_PLAYWRIGHT=<node_modules/playwright-core가 있는 폴더> node tests/e2e/run.mjs
MOSSBAND_PLAYWRIGHT=<같은 폴더> python3 scripts/qa/quit_mutants.py "$(mktemp -d)"
MOSSBAND_PLAYWRIGHT=<같은 폴더> python3 scripts/qa/mutants.py "$(mktemp -d)"
```

화면 시험은 따로 정하지 않으면 한국어 화면을 엽니다. 영어 흐름과 두 언어의 배치는 `language` 시나리오가 봅니다.

GitHub Actions의 화면 시험은 ANGLE Metal을 요청하고 워커별 렌더러와 빈 숲을 다시 그릴 때의 FPS를 기록합니다. 실제 프레임 속도를 재는 두 성능 시험은 전체 로컬 실행과 `scripts/release/macos.sh release`에서 실행합니다. 성능 시험만 확인하려면 같은 Chromium 설정으로 `node tests/e2e/run.mjs --performance`를 실행합니다.

시나리오가 실패하면 그때의 화면과 상태가 `src-tauri/target/qa/e2e`(또는 `MOSSBAND_SHOTS`)에 `failed-<이름>.png`와 `failed-<이름>.json`으로 남습니다. 가끔만 실패하는 시험은 다시 돌리기 전에 이것부터 봅니다.

화면과 메뉴의 문장은 모두 `src/text.ts`에 한국어와 영어로 있습니다. Rust는 문장 대신 `src-tauri/src/fault.rs`의 코드와 값을 보냅니다. `tests/text.test.mjs`는 한쪽에만 있거나 쓰지 않는 문장, 다른 파일에 적은 한국어, 문장이 없는 Rust 코드를 찾으면 실패합니다.

`scripts/qa`의 패치는 실제 앱 시험용 복사본에 적용합니다. `src-tauri`를 고쳐 패치가 맞지 않게 되면 `tests/patches.test.mjs`가 실패하므로, 그때 패치를 지금 소스에 맞춰 다시 만듭니다.

뒤의 두 명령은 옛 동작이나 고장 난 동작을 복사본에 되살리고, 시험이 실패하는지 확인합니다. `mutants.py`에 넣는 변경은 `scripts/qa/mutants.tsv`에 있습니다. Rust 시험도 돌리므로 의존성을 미리 받아 두어야 합니다.

`sh scripts/qa/record_roundtrip.sh <빈 폴더>`는 공개된 버전(`9363521`)과 지금의 소스를 각각 빌드해 같은 임시 앱 데이터를 번갈아 쓰게 하고, 등록·대화·알림 설정이 빠짐없이 남는지 봅니다. 이어서 작은 디스크 이미지로 공간 부족과 읽기 전용 볼륨을 확인합니다. 다른 커밋과 비교하려면 폴더 뒤에 적습니다.

`python3 scripts/qa/model_requests.py`는 같은 조작에서 일반 터미널의 Codex와 Mossband의 Codex가 보낸 모델 요청 수를 가짜 모델로 셉니다. 설치된 Codex CLI를 임시 홈에서 실행합니다. 쓰는 법은 파일 첫머리에 있고, 잰 값은 [mossband-model-requests.md](mossband-model-requests.md)에 있습니다. `RESUME=1`을 주면 대화를 끝내고 잇는 조작도 셉니다.

실제 Codex CLI를 모델과 계정 없이 시험할 때는 `python3 scripts/qa/fake_model.py <로그 파일>`이 이 기기 안에서만 응답하는 가짜 모델을 엽니다. 쓰는 법은 파일 첫머리에 있습니다.

종료 확인은 실제 macOS 앱에서도 시험합니다. 저장소를 다른 폴더에 복사해 `scripts/qa/background-window.patch`를 적용하고 빌드하면, 앞으로 나오지 않는 시험용 앱(`local.agentoffice.qa`)이 됩니다. 패치가 바꾸는 `tauri.conf.json`도 고지의 입력이므로 복사본에서 고지를 다시 만듭니다. 이 시험은 `orca computer`를 쓰고, 별도 홈 폴더와 가짜 Codex(`scripts/qa/codex`)로만 돕니다. 시험용 앱은 종료가 어디까지 갔는지 홈 폴더의 `quit-steps.txt`에 적고, `hold-<단계>`에 밀리초를 적어 두면 그 단계에서 멈춥니다.

```sh
patch -p1 < scripts/qa/background-window.patch && node scripts/notices.mjs
npx tauri build --bundles app --no-sign
python3 scripts/qa/quit_native.py <시험용 Mossband.app> "$(mktemp -d)"
python3 scripts/qa/dialog_tree.py <시험용 Mossband.app> "$(mktemp -d)"
python3 scripts/qa/resume_native.py <시험용 Mossband.app> "$(mktemp -d)"
```

`resume_native.py`는 설치된 Codex CLI와 가짜 모델로 이전 대화가 자기 워크트리에서만 열리는지 봅니다. 각 부분은 별도 `HOME`과 `CODEX_HOME`을 씁니다. 일부만 돌리려면 빈 폴더 뒤에 `swapped side spoiled2`처럼 부분 이름을 적습니다. 고른 까닭과 잰 표는 [mossband-codex-resume.md](mossband-codex-resume.md)에 있습니다.

앱은 데이터 폴더마다 하나만 실행됩니다(`src-tauri/src/single.rs`). `npm run tauri dev`는 설치한 앱과 같은 데이터 폴더를 쓰므로, 앱이 실행 중이면 그 창을 앞으로 가져오고 끝납니다. 이전 식별자의 데이터 복사는 배포 빌드에서 시작합니다. 시험용 앱은 식별자가 달라 서로 막지 않습니다. 먼저 연 앱이 답하지 않으면 다음 실행은 창 없이 macOS의 알림만 띄우고 끝납니다(`src-tauri/src/stuck.rs`). 시험용 앱은 앞으로 나오지 않으므로 `quit_native.py`는 창이 다시 보이는지까지만 봅니다.

`dialog_tree.py`는 대화상자를 연 뒤 접근성 트리가 비는 횟수를 셉니다. 앱을 40번 새로 열며 약 1분 걸립니다. 하나라도 비면 실패합니다. `quit_native.py`의 `language`는 실제 메뉴에서 언어를 바꿉니다. 그 선택은 시험용 앱의 WebKit 저장소에 남으므로, 두 스크립트를 동시에 돌리지 않습니다.

성능 기준값은 실제 macOS 앱에서 잽니다. `scripts/qa/perf_build.sh <빈 폴더>`가 작업 트리를 복사해 뒤에 머무는 측정용 앱을 만들고, `python3 scripts/qa/perf_native.py <빌드 폴더> <빈 결과 폴더>`가 L0·L4·L12를 번갈아 3회씩(약 30분) 재서 회차별 JSON과 `table.txt`를 남깁니다. 별도 홈 폴더와 가짜 Codex(`scripts/qa/perf-codex`)만 쓰며, 값을 기록할 뿐 목표 통과를 판정하지 않습니다. CPU·메모리는 앱과 WebKit 프로세스 합계이고 WindowServer는 빠집니다. PTY의 막힘·손실·키 응답은 `python3 scripts/qa/pty_native.py <빌드 폴더> <빈 결과 폴더>`(약 2분, 가짜 Codex는 `scripts/qa/pty-codex`)로 재고, 숨김 10분은 `--hidden 600`을 더합니다. 이때 빌드는 `perf_build.sh <빈 폴더> 1`로 만듭니다. 지금까지의 값과 조건은 [mossband-performance-baseline.md](mossband-performance-baseline.md)에 있습니다.

주민 100명·200명의 전경과 창 전환은 `sh scripts/qa/forest_native.sh <빈 폴더>`로 만든 앱에서 `python3 scripts/qa/forest_native.py <빌드 폴더> <빈 결과 폴더>`(약 26분)로 잽니다. 주민의 상태만 합성하고 PTY와 Codex는 띄우지 않습니다. 이 앱은 실제로 앞에 나오고, 가려지고, 최소화되고, 다른 Space로 갑니다. 그래서 60초 동안 키보드와 마우스를 쓰지 않아야 시작합니다. `--loads 4,12 --steps front,choose`로 적은 주민도 잽니다. `--rest --loads 1,6 --steps front`는 모두 쉬는 숲을 잽니다. 측정하는 동안 다른 검사를 함께 돌리지 않습니다.

Rust 테스트는 임시 Git 저장소와 가짜 Codex 실행 파일을 사용합니다. 등록 복원, 워크트리 생성 충돌·재시도, 경로 교체, PTY 입출력·크기 조절 및 동시 실행을 검증합니다.
