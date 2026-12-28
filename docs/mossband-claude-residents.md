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
- **알 수 없는 상태.** Claude PTY가 살아 있지만 신호가 없거나 유실·충돌하면 패널과 주민에 ‘세션 실행 중 · 활동 상태를 확인할 수 없음’을 보여 주고 터미널 열기를 제공한다. 주민은 중립 상태로 표시한다. 활동 상태를 잃으면 이전 대기·완료 표식과 그에 따른 알림을 해제한다. PTY 종료 확인은 ‘세션 종료’만 뜻한다. 대기와 완료는 아래 3단계 상태 규칙을 따르고, 오류와 중단은 해당 훅이 왔을 때 표시한다. 터미널 출력의 문구·제목은 상태 판단에 쓰지 않는다.
- **CLI에서 확인할 항목.** 최소 지원 버전과 GUI에서의 실행 파일 해석, `--settings`의 훅 병합·관리 정책·신뢰 동작, 훅 순서와 누락, 대화 전환 및 재개 ID를 격리한 설정에서 확인한다. 특히 승인 허용·거절·취소, 다른 훅의 자동 응답, `AskUserQuestion` 표시·해소, 다른 Stop 훅에 의한 계속 진행의 양쪽을 확인한다. 문서는 이 이벤트들이 실시간 대기 상태 전체를 재구성할 수 있다고 보장하지 않는다. 외부 CLI와의 동시 재개 방지도 미확인이다. 안전한 재개를 확인하기 전에는 새 세션만 제공한다.

## PR 순서

1. **Codex 경계.** 실행 인자·탐색·환경 필터와 OSC·훅 해석을 `codex` 모듈로 옮긴다. 기존 PTY, 대화·할 일 저장, 화면 계약으로 연결한다. 확인 대상은 OSC 분할·다른 앱·보조 창 신호, 훅 전달·작업 분류, 새 시작과 재개, 첫 할 일 인자·수신, 최종 출력, 준비 화면과 진단이다.
2. **Claude 새 세션과 저장.** 워크트리에서 종류를 선택하고 직접 터미널을 열 수 있게 한다. 준비·오류·진단과 한·영 화면에 CLI 이름을 반영한다. 대역 CLI로 두 종류의 시작과 구버전으로 등록 읽기·수정·복구 후 재업그레이드, 동시 두 번 시작, 동일 경로의 교체를 확인한다. Claude 첫 할 일과 메모는 복사해 터미널에서 보낼 수 있다.
3. **Claude 활동.** 세션 전용 훅과 소켓을 연결하고 확인된 작업 분류만 말풍선과 숲 소식에 전달한다. 승인·질문·응답 완료는 위 검증에서 표시와 해소를 확인한 경우에만 추가한다. 훅 미사용·누락·섞인 순서·다른 세션·하위 에이전트·취소·탈출·프로세스 종료를 대역으로 시험한다.
4. **Claude 이어가기.** 앱이 시작하고 확인한 대화 ID를 같은 체크아웃에서만 제안한다. 시작·전환·종료의 이벤트를 대조하고 경로가 교체되거나 대화 귀속·사용 여부가 불확실하면 제안을 거둔다. 재개 실패에는 터미널 출력을 남기고 명시적으로 다시 시작할 수 있게 한다.
5. **Claude 첫 할 일.** 승인한 문구의 전달을 해당 세션의 첫 턴에서 확인할 수 있을 때 연결한다. 회신을 잃은 시도는 텍스트를 복구할 수 있게 두고 자동 재전송하지 않는다. 변경 메모 직접 전송은 별도의 수신 경로가 확인될 때 별도 PR로 다룬다.

## 2단계 코드의 범위

종류를 바꾸면 즉시 저장하고, 다음 시작 요청은 화면이 선택한 종류가 저장값과 같은지 다시 확인한다. 설치된 Claude 실행 파일이 없고 선택이 Codex인 경우 기존 패널에 선택기가 생기지 않는다. 파일을 손상으로 읽을 수 없으면 시작을 보류하고, 읽을 수 있는 파일의 낯선 종류는 사용자가 직접 고를 때까지 보류한다. Rust 시험은 `src-tauri/tests/fixtures/claude` 대역을 사용하고, 화면 시험은 Claude만 준비된 시작 화면과 워크트리별 선택·시작을 다룬다.

## 3단계 실측 · Claude Code 2.1.358 (macOS)

설치된 CLI를 빈 워크트리의 PTY에서 실행했다. 시험마다 새 HOME과 `CLAUDE_CONFIG_DIR`을 만들고 가짜 Bearer 토큰, `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`, 응답을 정해 둔 로컬 서버를 썼다. 시작 전 샌드박스에서 가짜 서버 포트 연결만 성공하고 나머지 시험 주소와 보호 파일 접근은 거부되는 것을 확인했다. 실제 HOME과 키체인 경로 접근, Mach 서비스 조회를 금지했고 빈 작업 폴더의 신뢰 확인과 도구 권한 확인은 일반 UI로 처리했다. [LLM 게이트웨이](https://code.claude.com/docs/en/llm-gateway-connect)

| PTY에서 한 일 | 관찰한 훅과 의미 |
| --- | --- |
| 새 요청과 정상 응답 | `SessionStart(startup) → UserPromptSubmit → MessageDisplay(final=true) → Stop(false, 백그라운드 0)`. `Notification(idle_prompt)`는 Stop 약 60초 뒤 도착했다. |
| Bash 실행 허용 | `PreToolUse(Bash, 도구 ID) → PermissionRequest(Bash, ID 없음) → Notification(permission_prompt) → PostToolUse(같은 도구 ID) → PostToolBatch → Stop`. 알림은 실제 프롬프트를 열린 채 두었을 때 도착했다. 빠르게 허용한 실행에서는 생략됐다. |
| Bash 실행 거절 또는 Esc | 두 동작 모두 `Interrupt(source=user, reason=permission_denied)`로 돌아왔다. 이 경로에서 `PermissionDenied`, `PostToolUseFailure`, `Stop`은 관찰되지 않았다. |
| 질문에 답변 또는 Esc | 실제 `AskUserQuestion` 선택지가 열렸다. 열린 채 두면 Bash 승인과 같은 `Notification(permission_prompt)`가 왔다. 답변은 같은 ID의 `PostToolUse → PostToolBatch → Stop`으로, Esc는 `Interrupt(user, permission_denied)`로 이어졌다. 빠른 Esc에서는 알림이 오지 않았다. |
| 겹치는 승인과 다른 훅의 자동 허용 | 병렬 Bash 요청에서 도구 ID가 있는 `PreToolUse` 두 건 뒤 ID가 없는 `PermissionRequest` 두 건과 `permission_prompt` 두 건이 왔다. 별도 시험용 권한 훅이 로컬 시험 명령을 허용했을 때 `PermissionRequest`는 왔고 PTY 프롬프트와 알림은 없었다. |
| 다른 Stop 훅이 계속시킴 | 시험용 정책 훅이 첫 응답 뒤 한 번 계속시켰다. `MessageDisplay(final=true) → Stop(false) → MessageDisplay(final=true) → Stop(true)` 순서였다. `MessageDisplay(final=true)`는 승인 대화상자 전에도 관찰됐다. |
| 응답 중 Esc와 API 오류 | Esc는 `Interrupt(user, stop)`을 보냈다. 가짜 서버의 400 오류는 PTY에 표시됐고 훅은 `StopFailure(error=unknown)`를 보냈다. 두 경로에서 성공한 Stop은 관찰되지 않았다. |
| 하위 에이전트와 백그라운드 셸 | `SubagentStart/Stop`은 부모와 같은 세션 ID와 별도 에이전트 ID를 썼다. 두 종류의 백그라운드 작업 모두 첫 루트 Stop에서 실행 중 작업 1개, 뒤이어 사람이 입력하지 않은 `UserPromptSubmit`, 마지막 루트 Stop에서 0개가 기록됐다. |
| 백그라운드 셸이 실행 중일 때 다음 입력 대기 | 100초짜리 백그라운드 셸을 켠 뒤 작업이 1개 남은 `Stop`을 받았다. 같은 세션의 `idle_prompt`는 약 60.1초 뒤 셸이 살아 있을 때 왔다. 셸이 끝나자 내부 `UserPromptSubmit`과 새 응답이 왔고, 다음 `Stop`은 작업 0개를 보고했다. |
| 백그라운드 완료와 열린 승인 창 | 12초짜리 백그라운드 셸이 끝나는 동안 두 번째 Bash 승인을 15초 동안 열어 두었다. 내부 완료의 `UserPromptSubmit`은 열린 승인 창을 해소하고 `PostToolUse`와 `PostToolBatch`를 받은 뒤에 관찰됐다. |
| `/clear`와 종료 | `SessionEnd(reason=clear)` 뒤 새 ID로 `SessionStart(source=clear)`가 왔다. 일반 `/exit`는 `SessionEnd(reason=prompt_input_exit)`로 끝났다. |
| `disableAllHooks` | 격리한 사용자 설정에 `disableAllHooks: true`를 두니 `--settings`에 등록한 관찰 훅의 로그는 비어 있었고 가짜 API의 응답은 PTY에 표시됐다. |

재생용 순서는 [Claude Code 2.1.358 시험 데이터](../src-tauri/tests/fixtures/claude-activity-2.1.358.json)에 보관했다. 파일은 로그에 기록된 순서를 유지하며 식별자는 사례별 별칭, 시각은 첫 이벤트 기준 밀리초로 바꿨다.

격리된 로컬 서버에서 작은 파일을 읽는 도구 호출의 응답 스트림 종료부터 도구 결과 요청 수신까지 쟀다. 시작 직후 첫 호출을 제외한 20회씩의 중앙값은 관찰 훅 없이 12.7ms, 관찰 훅을 켠 상태에서 42.6ms였다. 관찰 훅 켜기 전후 차이는 이 시험에서 약 30ms였다.

### 실측을 반영한 상태 규칙

- PTY마다 소유자 전용 디렉터리와 별도 소켓을 쓴다. `--settings`로 관찰용 훅만 더하고 등록한 PTY·세션 세대의 신호만 수락한다. 헬퍼는 크기를 제한한 입력에서 이벤트 종류, 식별자, 분류에 필요한 소수의 열거값과 개수만 읽어 제한 시간 내에 논블로킹으로 한 번 전송한다. 훅은 최선 노력으로 동작하고 전송 실패에도 성공 코드와 빈 출력을 반환한다. 프롬프트, 도구 인자, 명령, 응답, transcript 경로는 전송하지 않는다.
- `SessionStart`만 있으면 활동을 알 수 없다. 현재 루트 세션의 `UserPromptSubmit`에서 작업을 시작할 수 있다. 이 이벤트는 내부 작업에도 오므로 사용자가 메시지를 보냈다는 표현은 피한다. 도구 시작과 병렬로 오는 `MessageDisplay`는 진행 확인에만 쓰고 도구·해소 신호의 순서와 따로 처리한다. 하위 에이전트 신호를 분리하고 같은 세션 ID의 이벤트라도 루트 귀속을 확인할 수 없으면 완료의 근거로 쓰지 않는다.
- 현재 세대에서 해소되지 않은 요청의 `permission_prompt`를 받으면 손을 흔들고 Dock과 숲의 대기 목록에 표시한다. 루트 도구 후보가 하나면 `AskUserQuestion`은 답변 필요, 다른 도구는 승인 필요로 표시한다. 도구 귀속이 불확실하면 확인 필요를 표시한다. 확인 필요는 실시간 목록으로 제공하므로 옛 숲 소식 파일의 형식은 그대로다. `PermissionRequest`만으로 기다림을 올리지 않는다.
- 후보 하나의 일치하는 도구 결과, 루트 중단·오류·Stop·새 요청, 세션 전환·종료로 기다림을 내린다. 여러 후보 중 한 결과만 확인하면 활동을 알 수 없음으로 전환하고 다음 신호를 본다. 이미 해소된 요청의 늦은 알림은 대기를 되살리지 않는다. 실측에서 백그라운드 완료로 생긴 요청 신호는 열린 승인 창이 해소된 뒤 도착했다.
- 현재 세대의 루트 `Stop`에서 백그라운드 작업이 0개이고 3초 동안 새 루트 처리 신호가 없으면 쉬는 상태로 바꾸고 숲 소식에 완료를 남긴다. 그동안 직전 활동 표시를 유지한다. 다른 Stop 훅이 응답을 이어 가는 데 3초보다 오래 걸리면 주민이 잠깐 쉬었다 다시 일할 수 있다. 백그라운드 작업이 남은 Stop은 일함을 유지한다. 이후 같은 세대의 루트 `idle_prompt`가 오고 그사이 새 루트 작업, 열린 도구나 대기가 없으면 쉬는 상태로 바꾸고 완료를 한 번 기록한다. 백그라운드 작업 완료로 새 요청 신호가 오면 일함으로 돌아간다.
- 신호가 없는 동안에도 대기, 쉼, 중단, 오류와 열린 도구·하위 에이전트의 작업 표시는 유지한다. 열린 도구나 하위 에이전트가 없는 작업만 Codex와 같은 3분을 기준으로 `Quiet`로 보고한다. 새 작업 신호가 오면 일함을 다시 보고한다. 훅의 유실이나 순서 충돌을 감지하거나 PTY가 종료되면 기존 표식을 거둔다. `/clear`는 세대를 새로 열고 이전 세대의 신호를 버린다. 재생 시험은 Rust에서 시각을 주입한다.

이 관찰은 2.1.358의 격리된 설정에서 얻었다. 기업 관리 설정, 다른 CLI 버전, 실제 계정, 외부 CLI와의 동시 재개는 확인하지 않았다. [훅 순서와 이벤트](https://code.claude.com/docs/en/hooks) · [설정 우선순위](https://code.claude.com/docs/en/settings#settings-precedence)

## 4단계 실측 · Claude Code 2.1.358 (macOS)

3단계와 같은 PTY 격리 방식을 썼다. PTY 간 비교에만 시험 전용 설정 폴더를 공유했다. `--resume`은 세션 ID로 대화를 선택하며, 훅의 `source`로 시작 형태를 확인할 수 있다. [CLI 참조](https://code.claude.com/docs/en/cli-reference#cli-flags) · [SessionStart 입력](https://code.claude.com/docs/en/hooks#sessionstart-input)

| 시험 | 관찰 |
| --- | --- |
| 기존 대화 ID로 실행 | `--resume <id>`가 원본과 같은 ID로 `SessionStart(source=resume)`를 보냈다. |
| 열린 PTY에서 대화 전환과 비우기 | `/resume <다른 ID>`는 이전 ID의 `SessionEnd(reason=resume)` 뒤 대상 ID의 `SessionStart(source=resume)`을 보냈다. `/clear`는 이전 ID의 `SessionEnd(reason=clear)` 뒤 새 ID로 `SessionStart(source=clear)`를 보냈다. |
| 시작 후 입력 없이 종료, 없는 ID, 시험 기록 삭제 | 세 경우 모두 `No conversation found with session ID`를 PTY에 표시하고 코드 1로 종료했다. `SessionStart`는 없었고 `SessionEnd(reason=other)`만 관찰됐다. |
| 앱 밖의 다른 PTY에서도 같은 ID로 실행 | 두 PTY가 동시에 같은 ID를 `source=resume`으로 열었다. 일반 `--resume`은 외부 세션의 동시 열기를 막아 주지 않는다. |
| 다른 체크아웃에서 같은 ID로 실행 | CLI가 다른 폴더에서도 같은 ID를 열었다. 훅의 `cwd`는 실제로 실행한 다른 폴더였다. |
| 첫 응답 전에 중단한 대화 | 입력 없이 끝낸 대화와 달리, 중단한 요청의 ID는 CLI로 열 수 있었다. 재개 훅에 `seconds_since_last_response`는 없었다. |
| ID를 지정해 사본으로 이어가기 | `--resume <원본> --fork-session --session-id <새 ID>`는 새 ID로 `SessionStart(source=fork)`를 보냈다. 새 응답 없이 닫으면 그 ID로 다시 열 수 없었다. 원본이 없으면 코드 1로 끝났고 새 세션이 열리지 않았다. |
| 사본에서 터미널 명령으로 다시 전환 | 시작할 때 `--fork-session`을 줘도 대화형 `/resume <대상>`은 그 ID를 그대로 열었다. |
| Bash에서 `cd src && pwd`, 비우기, 루트에서 사본 재개 | 도구 시작 때는 루트였고 `PostToolUse`, 최종 응답 표시, `Stop`은 하위 폴더에서 왔다. `/clear`의 종료 훅도 하위 폴더였지만 새 `SessionStart(source=clear)`는 루트로 돌아왔다. 비우기 전후 대화 모두 루트에서 새 ID와 `source=fork`로 재개했다. [실측 재생 데이터](../src-tauri/tests/fixtures/claude-cwd-2.1.358.json) |

구현 전에 네 경계를 정한다. 이전 세대의 늦은 신호와 다른 PTY의 신호는 저장과 활동에 반영하지 않는다. 두 시작이 겹치면 PTY를 열기 전에 앱 안에서 같은 ID를 예약한다. 사용자가 이어갈 때 읽은 ID는 해당 시작 시도에 고정한다. 새 대화를 시작하고 저장하기 전에 앱이 종료되면 기존에 확인된 대화가 남는다. 신규 대화는 이어갈 수 있는 응답이 확인된 뒤에 저장하고, 파일의 교체는 기존 레코드 저장을 통해 원자적으로 처리한다.

- Mossband의 이어가기 단추는 원본 대화의 사본을 연다. 외부 터미널에서 원본을 사용하는지 확인할 방법은 확인되지 않았다. 사본은 원본 기록과 별도의 ID에 쓴다. 앱에서 시작할 때는 원본 ID와 새 ID를 예약하므로 두 시작 요청이 같은 원본을 쓰지 않는다. 사용자가 터미널 안에서 직접 실행하는 `/resume`의 열기는 CLI가 제어하며, Mossband의 시작 예약을 거치지 않는다.
- `claude-conversations.json`에 체크아웃 식별자, 교체 안내에 필요한 경로 해시, 마지막으로 확인한 ID와 같은 체크아웃에서 확인한 ID 목록을 저장한다. 원본 transcript를 탐색하거나 읽지 않는다. CLI가 저장소에서 원본을 열 수 없으면 PTY의 오류를 그대로 남기고 원본 ID를 유지한다. 사용자가 결정할 때만 새 세션을 연다.
- PTY마다 먼저 예상한 ID와 시작 유형을 대조한다. 다른 세대의 신호는 무시한다. 이어가기는 지정한 새 ID와 `source=fork`를 요구한다. 대화형 전환은 이전 세대의 종료와 같은 체크아웃에서 확인한 ID가 있어야 저장한다. 소유가 확인되지 않은 대화형 전환은 이어가기 안내와 활동 표식을 거둔다.
- 새 ID는 현재 세대의 루트 에이전트에서 최종 응답 표시와 이어진 `Stop`을 확인한 뒤 저장한다. 시작 훅으로 확인한 체크아웃은 도구가 하위 폴더로 이동해도 같은 세대에 적용한다. 사본을 열기만 했거나, 첫 응답 전에 끊겼거나, 비우기 후에 아직 답이 없으면 전에 저장한 ID를 유지한다. 세대 확인과 저장은 PTY별 훅 수신기에서 같은 순서로 진행한다. 훅을 사용할 수 없으면 새 관찰로 ID를 저장할 수 없다.
- 저장에 실패한 동안에는 이전 ID를 제안하지 않는다. 패널을 다시 열면 앱이 보관한 마지막 관찰을 저장할 수 있는지 다시 확인한다. 안내는 Mossband가 마지막으로 저장한 대화를 기준으로 한다. 훅이 비활성화되었거나 마지막 세션에 완료된 응답이 없어도 이 안내는 맞다.
- 체크아웃마다 최근에 저장한 ID를 32개까지 보관한다. 현재 제안할 ID가 목록에 남는 순서로 갱신한다. Mossband에서 워크트리를 제거하면 Codex와 마찬가지로 해당 체크아웃의 대화 기록도 지운다. 프로젝트 등록 해제는 기록을 보관한다.
- PTY별 수신기가 세대와 저장 순서를 관리하고 화면에는 별도 상태 사본을 전달한다. 파일 잠금을 얻지 못하면 기다리지 않고 저장을 보류한다. 체크아웃 검증이나 기록 쓰기 동안 숲과 Dock이 상태를 읽을 수 있다.

## 5단계 구현 전 경계

- 늦은 훅, 다른 PTY, 전환한 세대와 두 번째 요청은 첫 할 일의 수신을 증명하지 못한다. 같은 시작에서 고정한 새 ID와 첫 요청의 응답을 대조하는 시험을 둔다.
- 두 시작이 겹치면 기존 체크아웃 시작 예약과 할 일 시도 번호를 사용한다. 실수로 같은 요청을 두 번 제출해도 새 PTY가 두 개 열리면 안 된다.
- 패널에서 승인한 도구와 글은 한 번 캡처한다. 시작 예약 안에서 저장된 도구를 다시 확인하고, 승인한 도구와 다르면 전달하지 않는다.
- 승인 전에 앱이 종료되면 아직 전송한 글이 없다. 초안을 기록한 뒤 PTY가 열리기 전에 종료하거나, PTY가 열린 뒤 수신 근거를 얻기 전에 종료하면 기존 시작 중/수신 불명 복구 경로를 사용한다. 수신 확인을 얻어도 초안 삭제를 완료하기 전에 종료하면 복구 가능한 상태가 남을 수 있다. 복구한 글은 새 승인 없이는 전송하지 않는다.

### 5단계 실측 · Claude Code 2.1.358 (macOS)

단계 3과 같이 임시 HOME, 설정 폴더, 샌드박스, 로컬 가짜 API를 썼다. 관찰한 글은 전부 시험 문구였다. `--` 뒤에 인자 하나로 준 일반 글, `--help`, `!`, `#`, `@`, 한국어와 따옴표가 있는 여러 줄 글, UTF-8 32 KiB 글은 첫 요청 훅과 API의 사용자 메시지에 그대로 도착했다. `/help`는 터미널 명령으로 처리되어 사용자 요청으로 전송되지 않았다. Claude에 맡길 글은 첫 공백을 제외한 문자가 `/`인 경우 거절한다. 대시와 다른 문자는 셸 없이 인자 하나로 전달한다.

일반 시작과 대화 사본 모두 `SessionStart → UserPromptSubmit → MessageDisplay(final) → Stop`을 보냈다. 제출, 표시, Stop의 `prompt_id`가 같았다. 폴더 신뢰를 승인하기 전에는 첫 요청 처리가 진행되지 않았다. 인증 정보를 비운 실행은 샌드박스가 막은 연결 단계에서 끝나 로그인 선택 화면까지 진행하지 않았고 관찰 훅도 없었다. 시험 API가 오류를 반환하자 제출 후 `StopFailure`만 왔다. 다른 제출 훅이 거절했을 때 관찰 훅 자체는 같은 글을 봤지만 API 요청과 응답 표시가 없었다. 추가 문맥을 제공한 훅은 원래 글을 교체하지 않았다. [Claude Code 훅 참조](https://code.claude.com/docs/en/hooks#userpromptsubmit)

### 5단계 구현

Mossband가 고정한 새 ID의 첫 제출에서 승인한 글과 정확히 일치하고 같은 `prompt_id`의 루트 `PreToolUse` 또는 최종 응답 표시를 확인하면 수신을 기록한다. 맡긴 글은 수신을 확인한 첫 턴 중에 말풍선에 나타나고 쉬는 상태가 되면 사라진다. 훅 헬퍼가 비교를 수행하며 소켓에는 일치 여부와 식별자만 통과한다. 글은 프로세스 위치 인자로만 전달한다. 현재 사용자 권한의 다른 프로세스가 인자를 볼 수 있으므로 비밀을 입력하지 않는다. 로그인, 신뢰 질문, 훅 비활성화, 거절, 오류, 중단이나 종료로 수신 근거가 없으면 기존 보관한 할 일에 글이 남는다. 사본으로 이어가기에서도 첫 할 일을 사용할 수 있다. 실행 중인 Claude에 변경 메모를 자동 전송하는 기능은 제공하지 않는다.


Claude Code 2.1.358에 텍스트 블록 없이 도구만 요청한 첫 응답을 보내자 제출 뒤 약 0.09초에 루트 `PreToolUse`가 왔다. 제출과 같은 `prompt_id`는 이어진 승인 요청, 도구 결과, 최종 응답 표시와 `Stop`에도 있었다. 신뢰한 폴더에서는 시작 훅이 약 0.08초에 왔다. 신뢰 대화상자를 16초간 열어 두는 동안 훅이 없었고, 확인한 뒤 시작 훅이 왔으며, 실행부터 약 18초가 지났다. 제출 훅이 글을 거절한 경우에는 제출 약 60초 뒤 같은 `prompt_id`의 `idle_prompt`가 왔다. 그사이 API 요청이나 응답·도구 신호는 없었다.

수신을 기다리는 동안에는 별도 문구를 띄우지 않는다. 제출 신호가 30초 동안 없으면 확인을 기다리고 있음을 알리고 터미널을 보도록 안내한다. 앱은 이 시점에 신뢰 질문과 훅 비활성화를 구별하지 못한다. 정확한 제출을 본 뒤에는 같은 요청의 유휴 알림, 명시적인 실패·중단·종료 또는 실제 신호 유실을 기다린다. 열린 도구나 대기 없이 3분간 아무 신호가 없어도 터미널 확인을 안내한다. 시간 경과는 수신 근거를 폐기하지 않으므로 같은 첫 턴의 근거가 늦게 도착하면 안내를 지운다. 세션이 열린 동안에는 재전송을 권하지 않는다.

도구만 먼저 호출하는 첫 턴을 추가로 세 번 측정하니 최종 표시와 `Stop`의 순서가 두 가지로 나왔다. 같은 첫 요청의 첫 최종 표시는 `Stop`과 한 응답에 속하므로 나중에 수신하더라도 수신을 확인하되 휴식 타이머를 취소하지 않는다. 이후 응답이나 새 도구·요청 신호는 기존대로 휴식 타이머를 취소한다.

### 숲 자리 추가에서 세션 도구 선택

자리 추가 창을 열 때 실행 파일의 준비 상태를 확인한다. 두 도구가 준비되면 Codex를 기본값으로 표시해 기존 Codex 사용자가 같은 순서로 맡길 수 있게 한다. 한 도구만 준비되면 그 도구를 사용한다. 승인한 이름, 시작점, 글, 도구는 같은 요청으로 전달한다.

Git 생성 전에 `worktree-agents.json`에 경로를 해시한 예약을 기록한다. 생성한 체크아웃의 신원이 확인되면 그 식별자에 도구를 저장하고 예약을 함께 지운다. 저장 전에 종료되면 경로 예약 옆에 도구를 표시하고 세션 패널에서 확인을 받는다. 경로만으로 새 체크아웃에 도구를 물려주지 않는다. 초안에도 승인한 도구를 저장하며, 생성 요청의 수신을 확인하지 못한 경우 보관한 글을 자동으로 다시 보내지 않는다.
