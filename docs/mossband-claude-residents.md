# Claude Code 세션을 숲에 들이기

## 1단계 기준 Codex에 연결된 곳

| 영역 | 현재 경로 |
| --- | --- |
| 실행 파일과 준비 확인 | `codex.rs`의 PATH 검색과 실행 권한 확인을 시작, `setup.rs`의 버전 검사, 변경 메모의 보조 프로세스가 공유한다. Git push·commit·서명 도구도 같은 PATH 목록을 쓴다. |
| 시작과 이어가기 | `main.rs`의 `terminal_start`·`conversation_offer`에서 `terminal.rs`의 워크트리 검증과 PTY 시작으로 이어진다. `codex.rs`는 새 세션과 `resume <id> --cd <path>`를 만들고 writer lock을 확인한다. `conversation.rs`와 `conversation/transcript.rs`는 Codex 홈의 세션 메타데이터, UUIDv7 시각, 포크·곁 대화, 중단 마커를 대조한다. |
| 작업, 승인, 질문, 종료 | `codex/hook.rs`가 훅 JSON을 읽고 `activity.rs`가 턴 순서, 도구, 응답 완료·중단·신호 끊김을 추적한다. `output.rs`와 `attention.rs`가 PTY를 읽고 `codex.rs`에서 OSC 7501을 해석한다. 대기 번호는 숲 소식과 macOS 알림에도 쓰인다. 프로세스 종료와 마지막 출력은 `terminal.rs`와 `output.rs`가 처리한다. |
| 말풍선과 첫 할 일 | `src/activity.ts`와 `src/main.ts`가 대기 사유, 배정 문구, 작업 분류 순으로 말풍선을 고른다. `task.rs`는 확인한 문구를 `assignments/`에 보관하고, 시작 시 `codex.rs`에서 `--` 뒤의 인자 하나로 넘긴다. `terminal/assignment.rs`가 훅과 대화의 첫 턴을 확인해야 수신을 확정한다. 변경 메모 전송은 `src/terminal-review.ts`가 Codex 입력 칸을 확인하고 `terminal/review.rs`가 로컬 `app-server` inbox로 전달하는 별도 경로다. |
| 저장과 복구 | `workspace.rs`의 `projects.json`에는 Git 프로젝트와 폴더 식별 정보가 들어 있다. 대화는 `conversations.json`과 `conversations-in-progress/`에 체크아웃별로 저장한다. 실행 중인 PTY 번호와 상태는 메모리와 IPC의 `Room`·`Condition`에 있다. `record_file.rs`는 레코드 버전, 원자적 저장과 복구를 맡고 `migration.rs`는 옛 앱 데이터에서 가져올 파일을 고른다. |
| 화면과 진단 | `index.html`과 `src/setup.ts`의 준비 카드, `src/terminal.ts`의 패널, `src/main.ts`의 주민 접근성 이름, `src/text.ts`의 한·영 문자열과 `fault.rs`의 오류 코드가 Codex를 전제로 한다. `src/activity.ts`의 주민 상태는 실행 중이며 응답 완료·대기 신호가 없으면 작업 중으로 표시된다. `diagnostics.rs`는 `codex-cli` 버전과 고정 오류 코드를, `src/information.ts`는 미리보기를 다룬다. README 두 언어, 사용자·개발자 가이드, 패키지·권한 설명, 이슈 템플릿, QA 대역과 화면 시험에도 Codex 이름과 계약이 들어 있다. |

## Claude Code 공식 문서에서 확인

- macOS 네이티브 설치의 실행 파일은 `~/.local/bin/claude`에서 찾을 수 있다. `claude`는 대화형 세션을 열고 위치 인자로 첫 요청을 받는다. `--resume <id>`는 지정한 대화를, `--continue`는 현재 디렉터리에서 가장 최근 대화를 연다. 새 세션 ID는 `--session-id <UUID>`로 지정할 수 있다. [설치](https://code.claude.com/docs/en/setup#custom-launchers) · [CLI 레퍼런스](https://code.claude.com/docs/en/cli-reference)
- `--settings`에는 세션 전용 JSON을 파일이나 인자로 전달할 수 있다. 훅은 설정 계층 간 합쳐지며, 관리 설정이 CLI 설정보다 우선한다. 명령 훅은 표준 입력으로 JSON을 받고 이벤트에 따라 응답으로 동작을 바꿀 수 있다. [설정 우선순위](https://code.claude.com/docs/en/settings#settings-precedence) · [훅 레퍼런스](https://code.claude.com/docs/en/hooks#configuration)
- `SessionStart`에서 시작·재개와 세션 ID 및 작업 디렉터리를 관찰할 수 있다. `UserPromptSubmit`은 처리 전, `PreToolUse`는 도구 실행 전, `PostToolUse`와 `PostToolUseFailure`는 도구 결과 뒤에 온다. `Stop`은 주 에이전트 응답 후에 오지만 다른 훅이 턴을 이어갈 수 있고 백그라운드 작업도 남을 수 있다. API 오류에는 `StopFailure`, 지원 버전의 중단에는 `Interrupt`가 있다. `SessionEnd`는 `/clear`나 터미널 안에서 대화를 바꿀 때도 온다. [훅 생명주기](https://code.claude.com/docs/en/hooks#hook-lifecycle) · [Stop](https://code.claude.com/docs/en/hooks#stop) · [SessionEnd](https://code.claude.com/docs/en/hooks#sessionend)
- `PermissionRequest`는 도구 승인 요청 직전의 신호다. 다른 훅이 승인 요청을 해소할 수 있고, 샌드박스 네트워크 요청은 지연된 `Notification: permission_prompt` 쪽에 나타날 수 있다. `AskUserQuestion`의 `PreToolUse`는 질문 도구 호출만 알려준다. `idle_prompt`는 입력과 백그라운드 작업 여부에 따라 응답 종료 뒤 약 60초가 지나야 온다. [승인 훅](https://code.claude.com/docs/en/hooks#permissionrequest) · [질문 도구](https://code.claude.com/docs/en/hooks#askuserquestion) · [알림 훅](https://code.claude.com/docs/en/hooks#notification)

## 설계 결정과 검증할 가정

- **호출과 관측.** Mossband가 검증한 워크트리를 자식의 작업 디렉터리로 지정하고 대화형 CLI를 직접 실행한다. Mossband 전용 임시 디렉터리와 세션별 소켓을 만들고, 관찰용 명령 훅만 담은 JSON을 `--settings`로 전달한다. 앱은 사용자·프로젝트 설정 파일에 쓰지 않는다. 훅은 성공 코드와 빈 출력으로 끝내고, 크기를 제한한 입력에서 필요한 종류와 식별자만 소켓으로 보낸다. 프롬프트, 명령, 응답 원문, 권한 결정과 transcript 경로는 전달하지 않는다. 임시 파일은 PTY와 마지막 훅 정리 뒤 제거한다. 로그인과 권한 선택은 Claude Code에서 처리한다.
- **저장과 다운그레이드.** `projects.json`과 기존 Codex 대화 기록의 스키마를 유지한다. 같은 앱 데이터 안에 `worktree-agents.json`을 별도 레코드로 두고 검증된 `checkoutKey`별 종류를 `codex` 또는 `claude-code`로 저장한다. 레코드나 항목이 없는 옛 데이터는 Codex로 읽는다. 파일을 읽을 수 없거나 종류가 낯설면 선택을 확인할 때까지 시작을 보류한다. 구버전은 기존 프로젝트·워크트리와 Codex 대화를 계속 읽고, 업그레이드하면 별도 파일에서 선택을 복원한다. 새로 만든 동일 경로의 워크트리는 이전 선택을 물려받지 않는다. 시작·저장 직전에 체크아웃을 재검증하고 같은 체크아웃에서 동시에 두 번 시작하는 것을 막는다. 4단계에서 Claude 대화 ID를 별도 `claude-conversations.json`에 기록하고 같은 ID의 앱 내 이중 재개를 막는다.
- **알 수 없는 상태.** Claude PTY가 살아 있지만 신호가 없거나 유실·충돌하면 패널과 주민에 ‘세션 실행 중 · 활동 상태를 확인할 수 없음’을 보여 주고 터미널 열기를 제공한다. 주민은 중립 상태로 표시한다. 활동 상태를 잃으면 이전 대기·완료 표식과 그에 따른 알림을 해제한다. 승인과 질문 대기는 표시와 해소를 검증한 신호가 있을 때만 올린다. `Stop`이나 지연된 알림만 받은 경우 완료 여부를 확정하지 않는다. PTY 종료 확인은 ‘세션 종료’만 뜻한다. 오류와 중단을 확인한 경우에만 각각 별도 상태로 표시한다. 출력의 문구·제목, 입력 여부, 침묵으로 대기·완료를 유추하지 않는다.
- **CLI에서 확인할 항목.** 최소 지원 버전과 GUI에서의 실행 파일 해석, `--settings`의 훅 병합·관리 정책·신뢰 동작, 훅 순서와 누락, 대화 전환 및 재개 ID를 격리한 설정에서 확인한다. 특히 승인 허용·거절·취소, 다른 훅의 자동 응답, `AskUserQuestion` 표시·해소, 다른 Stop 훅에 의한 계속 진행의 양쪽을 확인한다. 문서는 이 이벤트들이 실시간 대기 상태 전체를 재구성할 수 있다고 보장하지 않는다. 외부 CLI와의 동시 재개 방지도 미확인이다. 안전한 재개를 확인하기 전에는 새 세션만 제공한다.

## PR 순서

1. **Codex 경계.** 실행 인자·탐색·환경 필터와 OSC·훅 해석을 `codex` 모듈로 옮긴다. 기존 PTY, 대화·할 일 저장, 화면 계약으로 연결한다. 확인 대상은 OSC 분할·다른 앱·보조 창 신호, 훅 전달·작업 분류, 새 시작과 재개, 첫 할 일 인자·수신, 최종 출력, 준비 화면과 진단이다.
2. **Claude 새 세션과 저장.** 워크트리에서 종류를 선택하고 직접 터미널을 열 수 있게 한다. 준비·오류·진단과 한·영 화면에 CLI 이름을 반영한다. 대역 CLI로 두 종류의 시작과 구버전으로 등록 읽기·수정·복구 후 재업그레이드, 동시 두 번 시작, 동일 경로의 교체를 확인한다. Claude 첫 할 일과 메모는 복사해 터미널에서 보낼 수 있다.
3. **Claude 활동.** 세션 전용 훅과 소켓을 연결하고 확인된 작업 분류만 말풍선과 숲 소식에 전달한다. 승인·질문·응답 완료는 위 검증에서 표시와 해소를 확인한 경우에만 추가한다. 훅 미사용·누락·섞인 순서·다른 세션·하위 에이전트·취소·탈출·프로세스 종료를 대역으로 시험한다.
4. **Claude 이어가기.** 앱이 시작하고 확인한 대화 ID를 같은 체크아웃에서만 제안한다. 시작·전환·종료의 이벤트를 대조하고 경로가 교체되거나 대화 귀속·사용 여부가 불확실하면 제안을 거둔다. 재개 실패에는 터미널 출력을 남기고 명시적으로 다시 시작할 수 있게 한다.
5. **Claude 첫 할 일.** 승인한 문구의 전달을 해당 세션의 첫 턴에서 확인할 수 있을 때 연결한다. 회신을 잃은 시도는 텍스트를 복구할 수 있게 두고 자동 재전송하지 않는다. 변경 메모 직접 전송은 별도의 수신 경로가 확인될 때 별도 PR로 다룬다.

## 2단계 코드의 범위

종류를 바꾸면 즉시 저장하고, 다음 시작 요청은 화면이 선택한 종류가 저장값과 같은지 다시 확인한다. 설치된 Claude 실행 파일이 없고 선택이 Codex인 경우 기존 패널에 선택기가 생기지 않는다. 파일을 손상으로 읽을 수 없으면 시작을 보류하고, 읽을 수 있는 파일의 낯선 종류는 사용자가 직접 고를 때까지 보류한다. Claude PTY에는 훅을 붙이지 않으며 활동·승인·질문 신호를 소비하지 않는다. Rust 시험은 `src-tauri/tests/fixtures/claude` 대역을 사용하고, 화면 시험은 Claude만 준비된 시작 화면과 워크트리별 선택·시작을 다룬다.

## 실제 Claude Code로 남은 확인

새 세션과 PTY 연결의 자동 시험에는 대역 CLI를 쓴다. 설치된 Claude Code는 `--version`과 `--help`로만 확인했다. 실제 계정에서의 로그인, 모델 응답, 권한 프롬프트와 훅 동작은 확인 대상에 남아 있다.
