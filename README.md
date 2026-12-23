# Agent Office

로컬 Orca 세션을 3D 마을 작업실에서 확인하는 macOS 앱입니다. 나무 울타리로 나뉜 작업실은 각각 워크트리를, 로봇과 책상은 세션을 나타냅니다. 로봇은 작업 중에 타자를 치고, 입력 대기나 막힘 상태에는 손을 들고, 보이는 세션이 완료되면 잠깐 기지개를 켭니다.

## 실행

Orca를 `/Applications` 또는 `~/Applications`에 설치하고 실행해 둡니다. 개발에는 macOS Xcode 도구, Node.js 22.12 이상, Rust 1.92 이상이 필요합니다.

```sh
npm ci
npm run tauri dev
```

로컬 앱 번들을 만들고 실행할 수도 있습니다.

```sh
npm run tauri build
open "src-tauri/target/release/bundle/macos/Agent Office.app"
```

워크트리 선택 메뉴나 구역 이동 버튼으로 책상을 찾습니다. 책상을 클릭하거나 `Tab`으로 포커스한 뒤 `Enter`를 누르면 해당 디렉터리에서 새 대화형 zsh가 열립니다. `pwd`로 위치를 확인하고 `exit` 또는 닫기 버튼으로 종료할 수 있습니다. 셸은 사용자 시작 파일을 건너뛰고 Orca에서 조회한 디렉터리에서 시작합니다.

터미널의 **파일 편집**에서 선택한 작업실의 폴더와 파일을 엽니다. `⌘S` 또는 `Ctrl+S`로 저장하고 `Esc`로 터미널에 돌아갈 수 있습니다. 파일을 바꾸거나 편집기를 닫을 때 저장하지 않은 변경은 저장, 버리기, 취소 중에서 선택합니다. 디스크에서 파일이 바뀌거나 삭제되면 열린 버퍼를 유지하고 복사하거나 디스크 버전을 열 수 있습니다. 편집기는 1 MiB 이하의 UTF-8 텍스트를 지원하며 심볼릭 링크, 하드 링크, 저장소 내부 데이터와 알려진 자격 증명 파일을 제한합니다.

앱은 실행 중인 Orca에서 로컬 세션을 주기적으로 읽습니다. 조회에 실패하면 마지막 결과를 표시하고 새로고침으로 복구할 수 있습니다. 연결이 복구되기 전에는 새 책상 터미널을 열 수 없습니다.

## 검사

```sh
npm run typecheck
npm run build
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
```
