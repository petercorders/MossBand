# Codex `-c` 대체 조사 (S1-04, M-05)

Mossband는 Codex를 열 때 hook 7개를 `-c`로 넣는다([activity.rs](../src-tauri/src/activity.rs#L298)). Codex CLI 0.180.0의 도움말은 `-c`를 `Deprecated`로 표시한다. 이 문서는 무엇으로 바꿀 수 있는지 잰 결과다. 근거 ID는 [기획서 17절](mossband-product-and-release-plan.md#17-설계-근거와-적용)의 E-15다.

- 날짜와 버전: 2026-12-25, Codex CLI 0.180.0, 제품 코드 `2148097`
- 시험 환경: 임시 홈과 임시 Git 저장소, 이 기기 안의 가짜 모델 서버. 시험 스크립트가 Codex를 직접 열었다.
- 포함하지 않은 것: 실제 모델, 실제 로그인, 사용자의 `~/.codex`, Mossband 앱 안에서의 실행

## 결과

1. `-c`는 0.180.0에서 아직 동작한다. 언제 없어지는지는 모른다.
2. hook과 옵션이 없어도 Codex는 OSC 7501로 휴식, 작업, 완료, 오류, 승인 대기, 질문 대기를 알린다.
3. `-c`와 `--profile`을 쓰면 Codex가 백그라운드 서버(daemon) 없이 돈다. 옵션 없이 열면 여러 세션이 daemon 하나를 나눠 쓴다.
4. 그래서 `-c`만 빼고 hook을 `config.toml`로 옮기면 **다른 워크트리의 hook 신호가 먼저 연 세션으로 간다.** `--no-daemon`을 함께 쓰면 섞이지 않는다.
5. daemon 방식으로 연 Codex는 세션을 모두 끝낸 뒤에도 daemon과 업데이트 프로세스가 남는다. Mossband의 종료 방식을 흉내 냈을 때와 `/quit`로 끝냈을 때 모두 60초 뒤까지 남아 있었다. `--no-daemon`에서는 남지 않았다.

## 신호 표

| 상황 | OSC 7501 | hook |
|---|---|---|
| 시작 뒤 휴식 | `idle` | 첫 요청 때 `SessionStart` |
| 완료 | `working` → `done` | `UserPromptSubmit`, `Stop` |
| 승인 대기 | `blocked`, `kind=permission` | `PreToolUse`, `PermissionRequest` |
| 질문 대기(Plan 모드) | `blocked`, `kind=question` | `PreToolUse`. 질문만의 이벤트는 없음 |
| 중단(Esc) | `working` → `idle` | `Interrupt` |
| 오류(HTTP 400) | `working` → `error` | 오류 이벤트 없음 |
| 폴더 신뢰·hook 검토 화면 | `blocked`, `id=startup/…` | 없음 |

`id=startup/…`는 지금도 [attention.rs](../src-tauri/src/attention.rs)가 무시한다.

## hook을 넣는 방법 비교

모든 방법에서 신뢰하기 전에는 hook이 돌지 않았고, 정의가 바뀌면 다시 신뢰해야 했다. 신뢰한 뒤에는 다시 시작해도 묻지 않았다.

| 방법 | daemon | Mossband가 쓰게 되는 곳 | 워크트리 둘을 함께 열 때 |
|---|---|---|---|
| `-c`(지금) | 안 씀 | 없음 | 섞이지 않음 |
| `config.toml` | 씀 | 사용자의 `~/.codex/config.toml` | **섞임**. `--no-daemon`이면 섞이지 않음 |
| `hooks.json` | 씀 | 사용자의 `~/.codex/hooks.json` | **섞임**. 정의를 바꾸고 다른 세션을 열면 먼저 연 세션도 새 정의를 쓴다. `--no-daemon`이면 섞이지 않음 |
| `--profile` | 안 씀 | 사용자의 `~/.codex/<이름>.config.toml` | 미확인 |
| 저장소의 `.codex/hooks.json` | 씀 | 사용자의 저장소 | 추가 워크트리는 자기 파일이 아니라 주 체크아웃의 파일을 읽음 |

OSC 7501은 daemon을 쓸 때와 쓰지 않을 때 모두 자기 터미널에만 나왔다.

## 추천

**hook을 넣지 않고 OSC 7501만 쓰며, 시작할 때 `--no-daemon`을 준다.** 사용자 파일이나 저장소에 쓰는 것이 없고 hook 신뢰 화면도 사라진다. `-c`를 빼는 것과 `--no-daemon`을 넣는 것은 한 변경에 묶어야 한다.

M-16부터는 [이전 대화를 잇는 데](mossband-codex-resume.md) 필요한 대화 id도 hook에서 얻는다. OSC 7501에는 id가 없으므로, hook을 없애면 재개를 막거나 id를 얻을 다른 방법을 찾아야 한다.

소유자가 정할 것이 있다. OSC에는 도구 종류가 없어서 주민이 시험, 빌드, 편집 중 무엇을 하는지 보여 줄 수 없게 된다. 이 표시를 지키려면 `-c`를 두고 없어질 위험을 안아야 한다. 결정 전에는 지금 방식을 유지한다.

app-server는 문서만 비교했다. 구조화된 신호가 있지만 PTY와 OSC를 유지한다는 전제를 바꾸므로 새 결정이 필요하다.

## 미확인

- `-c`가 없어지는 버전, 다른 Codex 버전의 동작
- 실제 모델과 로그인 상태, Mossband 앱 안에서의 동작, 사용자의 `tui` 설정이 OSC에 주는 영향
- HTTP 5xx, 응답이 중간에 끊김, 사용량 한도, MCP의 질문, 하위 에이전트
- 남은 daemon이 60초보다 뒤에 스스로 끝나는지, daemon의 업데이트와 분석 전송을 설정으로 끌 수 있는지
- 외부 접속은 시험 중 막아 두었고, 0.3초 간격 관찰에서 이 기기 밖 연결은 없었다. 표본 사이의 짧은 연결은 놓쳤을 수 있다

원시 로그와 스크립트는 `/private/tmp/mossband-s104.vbpohc`에 있다. 운영체제가 정리하면 사라진다.
