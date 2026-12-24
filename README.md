# Mossband

Mossband(모스밴드)는 macOS에서 로컬 Git 워크트리와 Codex CLI 세션을 관리하는 3D 숲입니다. Tauri, Three.js, xterm.js, CodeMirror를 사용합니다.

## 시작하기

1. Git과 Codex CLI를 설치하고 터미널에서 `git --version`, `codex --version`을 확인합니다. Finder에서 실행할 때도 Mossband는 실행 환경의 절대 PATH 디렉터리와 Homebrew, `~/.local/bin`, `~/.codex/bin`, `~/.volta/bin`, `/usr/local/bin`에서 `codex` 실행 파일을 찾습니다. [Codex CLI 설치와 로그인](https://developers.openai.com/codex/cli)
2. **프로젝트 등록**을 누르고 Git 워크트리의 최상위 폴더를 고릅니다. 공용 공터의 정원과 쉼터 주변에 워크트리별 열린 작업 구역이 있습니다. 작업 구역의 간판과 움직이는 주민의 이름표에서 소속을 확인할 수 있습니다. 지도를 스크롤하거나 상단의 워크트리 목록에서 이동할 수 있습니다. 폴더가 이동했으면 현재 폴더를 다시 등록하거나 **새로고침**을 눌러 변경을 확인합니다.
3. 주민을 클릭하거나 Tab과 Enter로 선택합니다. 말풍선에서 **창에서 보기**를 누르면 숲 오른쪽에 세션 패널이 열립니다. 좁은 창에서는 패널이 숲 아래에 놓입니다. **Codex 시작**을 누르면 앱은 검증된 워크트리를 현재 디렉터리로 사용해 `codex --cd <워크트리 경로>`를 대화형 PTY로 실행합니다. 초기 프롬프트 없이 시작하고 Codex의 일반 로그인, 샌드박스, 승인 설정을 사용합니다. [Codex CLI 명령과 옵션](https://developers.openai.com/codex/cli/reference)
4. 패널을 연 채 숲을 탐색하고, 다른 주민의 **창에서 보기**로 해당 세션에 들어갈 수 있습니다. **세션 패널 닫기**를 누르면 숲으로 포커스가 돌아갑니다. **창에서 보기**를 다시 누르면 실행 중이던 PTY와 터미널 화면이 이어집니다. Codex에서 `/exit`을 입력하면 해당 세션을 종료할 수 있으며, 종료 상태는 프로세스에서 직접 확인합니다.
5. 세션 패널의 **새 워크트리**에서 새 브랜치 이름을 입력합니다. 선택한 워크트리의 현재 HEAD로 앱 데이터 디렉터리 아래에 Git 체크아웃을 만듭니다. 먼저 공터 주변 작업 구역을 채우고, 이후 같은 숲길 끝에 작업 자리를 연결합니다. 새 워크트리를 만들면 해당 주민으로 이동합니다. **파일 편집**은 Codex 시작 전에도 사용할 수 있습니다.

주민은 세션 시작 전에는 산책하고, 프로세스가 실행 중이면 꽃에 물을 주며, 프로세스가 종료되면 앉아서 쉽니다. 공터에 면한 작업 구역의 주민은 산책 동선과 정원, 쉼터를 공유합니다. 숲길에 이어진 구역에서는 자기 작업 자리에 둔 화분과 의자를 사용합니다. 주민의 동작은 각 워크트리의 프로세스 상태를 반영합니다. macOS에서 동작 줄이기를 켜면 주민은 해당 상태의 고정 자세로 표시됩니다.

앱을 종료하면 앱이 만든 PTY 프로세스를 정리합니다. 다시 실행하면 등록된 프로젝트를 복원하고 각 주민에게서 새 세션을 시작할 수 있습니다.

편집기는 검증된 워크트리 안에서 텍스트 파일을 엽니다. 외부 변경이 감지되면 저장 충돌을 알리고 열린 버퍼를 복사할 수 있게 유지합니다.

## 개발과 macOS 빌드

Node.js, Rust 및 macOS Command Line Tools가 필요합니다.

```sh
npm ci
npm run tauri dev
npm run tauri build -- --bundles app
```

빌드 결과는 `src-tauri/target/release/bundle/macos/Mossband.app`에 있습니다.

```sh
npm run typecheck
node --test tests/commons.test.mjs
npm run build
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

Rust 테스트는 임시 Git 저장소와 가짜 Codex 실행 파일을 사용합니다. 등록 복원, 워크트리 생성 충돌·재시도, 경로 교체, PTY 입출력·크기 조절 및 동시 실행을 검증합니다.
