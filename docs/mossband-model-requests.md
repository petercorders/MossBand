# Mossband 때문에 늘어나는 모델 요청 (M-27)

같은 조작을 일반 터미널의 Codex와 Mossband의 Codex에 하고, 가짜 모델이 받은 요청을 셌다. 2026-12-25.

## 결과

**Mossband 때문에 늘어난 모델 요청은 0회다.** 양쪽 모두 141회였고, 요청 본문도 순서대로 141건이 같았다.

| 조작 (각 20회) | 일반 Codex | Mossband |
|---|---|---|
| 시작만 하고 7초 | 0 | 0 |
| 요청 → 완료 | 21 | 21 |
| 도구 실행 | 40 | 40 |
| 승인 → 완료 | 40 | 40 |
| 질문(Plan 모드) → 답 | 40 | 40 |
| 패널 닫고 열기 | 해당 없음 | 0 |
| 앱 숨김 → 복귀 | 해당 없음 | 0 |
| 아무것도 하지 않고 10분 (한 번) | 0 | 0 |
| 합계 | **141** | **141** |

- "요청 → 완료"의 1회 초과는 Codex가 첫 요청 뒤 스스로 만드는 **작업 제목 요청**이다. 양쪽에 똑같이 1회였다.
- Mossband가 넣은 글(`--codex-hook`, `MOSSBAND`, `Mossband`, 실행 파일 이름)은 본문에 없었다.

## 조건

- 제품 코드 `da5dd78`, Codex CLI 0.180.0, macOS 27.3.1, M4 Pro.
- 양쪽 모두 새 임시 `HOME`·`CODEX_HOME`, 임시 Git 저장소, `scripts/qa/fake_model.py`. 실제 모델·로그인·사용자의 `~/.codex`는 쓰지 않았다. Codex 프로세스는 이 기기 밖 연결을 막은 샌드박스에서 돌았다.
- 일반: 의사 터미널에서 `codex --cd <저장소>`.
- Mossband: `background-window.patch`를 적용한 release 앱을 `orca computer`로 조작. Codex에는 hook 5개가 `-c`로 들어갔고, 첫 시작에 모두 신뢰했다. 20번 모두 hook만 만들 수 있는 "응답을 마치고 대기 중"이 보였다.
- 다시 시작은 `/quit`로 했다.
- 본문 비교에서 뺀 것: `client_metadata`, `prompt_cache_key`, 실행 폴더 경로, 식별자, 도구의 걸린 시간.

### M-06 뒤의 빌드 (짧은 확인)

M-06이 들어간 작업 트리로 빌드해 조작마다 2회씩 다시 대조했다. hook을 **신뢰한 경우와 신뢰하지 않은 경우** 모두 15회 대 15회, 본문 차이 0건이었다. 신뢰하지 않았을 때는 활동 문장이 한 번도 나오지 않았다.

## 대조가 차이를 잡는지

일반 Codex의 설정에 일부러 hook 두 개(대화에 글을 더함, 한 번 더 답하게 함)를 넣은 실행을 Mossband 실행과 대조했다. 추가 턴 1건과 더해진 글을 잡아 실패로 끝났다.

```sh
CONTROL=1 python3 scripts/qa/model_requests.py plain <빈 폴더> 1 3
```

## 한계

- 가짜 모델이 정한 응답만 봤다. 실제 모델의 긴 대화, 자동 압축, 사용량 한도, HTTP 5xx, MCP, 하위 에이전트는 확인하지 않았다.
- ChatGPT 로그인 상태에서만 생기는 요청은 볼 수 없다. 여기서 센 것은 설정한 모델 공급자로 간 `/v1/responses`다.
- 바깥 샌드박스 때문에 승인 없이 실행하는 도구 명령은 Codex의 안쪽 샌드박스를 걸지 못해 실패했다(종료 코드 71). 양쪽이 똑같았고, 승인한 명령과 질문 답변은 성공했다.
- "Terminal.app의 Codex"(기획서 7절)는 Terminal.app 대신 의사 터미널로 대신했다. 터미널 앱마다 다른 동작은 보지 않았다.
- 10분 무동작은 쪽마다 한 번이다. 주민이 걷는 모습은 따로 확인하지 않았다.
- 숨김은 시험용 앱에서 가림 감지를 끈 상태였다. 실제 앱이 가려졌을 때의 화면 동작은 이 시험의 대상이 아니다. 앱이 PTY에 쓰는 것은 터미널(xterm)이 내는 입력뿐이다(코드 확인, `terminal.ts`의 `onData`·`onBinary`).
- 화면 조작은 자동 입력이다. 사람의 키 입력, 한글 조합은 확인하지 않았다.

## 다시 재는 법

```sh
python3 scripts/qa/model_requests.py plain <빈 폴더 A>
python3 scripts/qa/model_requests.py mossband <빈 폴더 B> 20 600 <시험용 Mossband.app>
python3 scripts/qa/model_requests.py compare <A> <B>
```

쪽마다 20~35분 걸린다.
