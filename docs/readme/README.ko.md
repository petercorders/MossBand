<h1 align="center">
  <img src="../../src-tauri/icons/icon.png" alt="" width="72" valign="middle" /> Mossband
</h1>

<p align="center">
  <img src="https://img.shields.io/badge/%EC%83%81%ED%83%9C-%EA%B0%9C%EB%B0%9C%20%EC%A4%91-C98A3A?style=flat" alt="상태: 개발 중" />
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-254B3C?style=flat" alt="Apple Silicon Mac에서 실행" />
  <img src="https://img.shields.io/badge/Codex%20CLI-0.180.0-4E8A7F?style=flat" alt="Codex CLI 0.180.0에서 확인" />
  <img src="https://img.shields.io/badge/Tauri-2-657296?style=flat" alt="Tauri 2로 제작" />
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · 한국어</sub>
</p>

<h2 align="center">Codex 세션들이 모여 사는 작은 숲</h2>

<p align="center">
  여러 Git 워크트리에서 Codex를 함께 돌리고, 다들 잘하고 있는지 한눈에 살펴보세요.<br />
  세션마다 숲에 주민이 한 명씩 살고, 도움이 필요하면 손을 흔듭니다.
</p>

<h3 align="center"><a href="#소스에서-빌드하기">소스에서 빌드하기</a> &nbsp;·&nbsp; <a href="../guide.md">사용 안내</a></h3>

<p align="center">
  <img src="../assets/readme/hero.webp" alt="Mossband 창. 개울가 일터에서 주민들이 장작을 패고 나르며, 저마다 워크트리 이름이 적힌 간판 아래에 있다. 한 명은 앞을 보고 손을 들었고 옆에 승인 필요 표식이 붙어 있다." width="960" />
</p>

> [!NOTE]
> 아직 개발 중인 초기 버전입니다. 내려받을 수 있는 앱이 없어 소스에서 직접 빌드해야 합니다. 앱 화면은 한국어와 영어를 지원합니다. 아래 이미지는 실제 앱 화면에 예시 프로젝트를 넣어 찍었습니다.

## 숲에서 벌어지는 일

<table>
<tr>
<td width="50%" valign="middle">

### 세션마다 주민 한 명

워크트리에서 Codex를 시작하면 이름 간판과 함께 주민이 나타납니다. 한 일터에 네 명까지 모여 장작을 패거나 나르고, 꽃에 물을 주거나 개울가에서 낚시합니다. 자리가 차면 가까운 곳에 새 일터가 열립니다. 앱을 다시 열어도 워크트리의 자리와 일은 그대로입니다.

숲에서 하는 일은 분위기를 위한 연출이고, 간판과 표식, 말풍선은 세션의 실제 상태를 보여 줍니다.

</td>
<td width="50%">
  <img src="../assets/readme/worksite.webp" alt="둥근 꽃밭에 물을 주는 주민 네 명. 저마다 워크트리 이름이 적힌 간판 아래에 있다" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 필요할 때만 손 흔들기

Codex가 승인이나 답을 기다리며 멈추면 그 주민이 돌아서서 손을 흔듭니다. 세션에서 답하면 다시 일하러 갑니다.

Mossband가 뒤에 있으면 Dock 배지에 기다리는 주민 수가 나옵니다. 서명 없이 빌드한 앱에서도 Dock 배지는 동작합니다. 이 빌드에서는 macOS 알림을 쓸 수 없습니다. **정보 → 알림 설정**에서 배지를 관리하거나 앱 밖 알림을 잠시 끌 수 있습니다.

지금 답하기 어렵다면 말풍선에서 10분 동안 손을 내려 둘 수 있습니다. Mossband가 대신 답하는 일은 없습니다.

</td>
<td width="50%">
  <picture><source media="(prefers-reduced-motion: reduce)" srcset="../assets/readme/raise-hand-still.webp" /><img src="../assets/readme/raise-hand.webp" alt="장작을 패던 주민이 돌아서서 승인 필요 표식과 함께 손을 흔들다가 다시 일을 시작한다" width="100%" /></picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 오래 기다린 순서대로

**확인 필요**에 기다리는 주민 수가 표시됩니다. 누르면 누가, 왜, 얼마나 기다렸는지 오래된 순서로 나오고, 이름을 고르면 그 주민에게 바로 갑니다. 좁은 창에서 세션을 열어 두면 목록은 숲 옆에 펼쳐집니다.

</td>
<td width="50%">
  <img src="../assets/readme/waiting-list.webp" alt="기다리는 주민 세 명의 이름, 이유, 기다린 시간이 적힌 목록과 숲" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 숲 옆에서 쓰는 진짜 Codex

세션을 열면 오른쪽 터미널에서 Codex CLI가 그대로 돌아갑니다. 로그인, 샌드박스, 승인 설정도 쓰던 그대로입니다. 패널을 닫아도 세션은 계속됩니다.

</td>
<td width="50%">
  <img src="../assets/readme/terminal.webp" alt="왼쪽 숲에서는 주민이 손을 들고 있고, 오른쪽 Codex 터미널은 npm install을 실행할지 묻고 있다" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 일을 마치면 쉬는 시간

Codex가 응답을 마치면 주민은 일터 앞이나 나무 아래 통나무 의자에 앉거나, 산책하다 잠깐 멈춰 꽃이나 개울을 바라봅니다. 가까운 곳에 멈춘 주민 둘은 잠깐 서로를 바라보기도 합니다. 새 요청을 보내면 걸어서 일터로 돌아옵니다.

가끔 꽃 근처에 나비가 찾아오거나 개울에 물고기 물결이 번집니다. 화면에 확인이 필요한 주민이 보이면 이 움직임은 멈춥니다.

</td>
<td width="50%">
  <img src="../assets/readme/resting.webp" alt="통나무 의자에 앉은 주민, 막 일어선 주민, 개울가 길을 걷는 주민" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 이름만 적으면 새 워크트리

브랜치 이름을 적고 시작할 브랜치와 커밋을 확인합니다. 시작점이 바뀌면 다시 확인할 수 있습니다. 새 Git 워크트리는 Codex를 시작하기 전까지 **시작 전** 줄에서 기다립니다.

</td>
<td width="50%">
  <img src="../assets/readme/new-worktree.webp" alt="브랜치 이름에 daily-note를 적은 새 워크트리 창과 그 아래 시작 전 줄" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 간단한 수정은 바로 여기서

워크트리의 파일을 열어 직접 고칠 수 있습니다. 그사이 디스크의 파일이 바뀌었다면 알려 줍니다. 원자적 파일 교환을 지원하는 다른 볼륨에서도 저장할 수 있습니다. 다른 볼륨에서 저장할 때는 Git이 추적할 수 없는 위치에서 파일을 준비합니다. 교체한 파일은 비공개 복구 이력에 남습니다. 추가 변경, 기록이 손상된 복구 파일, 최근 보관 한도에 따라 삭제된 파일도 확인할 수 있습니다. 프로젝트 등록 정보가 손상되어도 초안과 복구 이력을 열 수 있고, 프로젝트를 다시 등록하면 이전 기록을 보관합니다. 최신 대화 ID를 쓰지 못하면 워크트리를 다시 열 때 저장을 재시도하고, 그동안 이전 대화는 권하지 않습니다. 파일 교체가 디스크에 남은 것을 확인한 뒤 초안을 정리하고, 남은 초안은 다시 열 수 있게 합니다.

앱이 갑자기 종료됐다면 **편집 초안**을 열어 저장하지 않은 변경을 디스크의 파일과 비교하세요. 초안을 이어서 편집하거나 버릴 수 있습니다. 파일에는 저장할 때 반영됩니다.

줄 끝 형식이 섞인 파일은 열람만 할 수 있습니다. 폴더의 일부만 읽었을 때는 파일 이름 검색에도 그 범위를 표시합니다.

</td>
<td width="50%">
  <img src="../assets/readme/editor.webp" alt="왼쪽에 파일 목록, 오른쪽에 저장하지 않은 변경이 있는 TypeScript 코드가 보이는 편집기" width="100%" />
</td>
</tr>
</table>

## 소스에서 빌드하기

준비물은 다음과 같습니다.

- Apple Silicon Mac. Intel Mac에서는 시험하지 않았고, Windows와 Linux에서는 실행되지 않습니다.
- Git이 들어 있는 Apple 명령어 라인 도구: `xcode-select --install`
- [Node.js](https://nodejs.org/) 22.12 이상, [Rust](https://www.rust-lang.org/tools/install)
- 로그인을 마친 [Codex CLI](https://developers.openai.com/codex/cli): `npm install -g @openai/codex`

```sh
git clone https://github.com/petercorders/MossBand.git
cd MossBand
npm ci
npm run tauri build -- --bundles app --no-sign
open src-tauri/target/release/bundle/macos/Mossband.app
```

## 첫 주민 맞이하기

1. Git과 Codex가 준비됐는지 Mossband가 확인합니다. **Git 프로젝트 등록**을 누르고 저장소의 최상위 폴더를 고릅니다.
2. **시작 전** 줄에서 워크트리를 고른 뒤 **창에서 보기**, **Codex 시작**을 차례로 누릅니다.
3. 처음에는 Codex가 **Hooks need review**를 표시합니다. 말풍선에 "파일 수정 중", "테스트 실행 중" 같은 상태를 보여 주려고 Mossband가 시작한 세션에만 넣는 hook 5개입니다. 활동의 종류와 어느 대화인지만 전달하고 요청, 명령, 파일 이름은 전달하지 않습니다. 신뢰하지 않아도 세션과 손 흔들기는 그대로 동작합니다. 다만 말풍선에 하는 일이 나오지 않고, 주민은 세션이 끝난 뒤에만 쉬러 가며, 나중에 그 대화를 이어갈 수 없습니다.

알아 두면 좋은 점도 있습니다.

- 워크트리마다 Codex 세션은 한 번에 하나만 실행합니다. Mossband도 하나만 실행되며, 다시 열면 이미 있는 창이 앞으로 나옵니다.
- Dock에서도 실행 중인 세션이 있으면 Mossband를 종료하기 전에 묻습니다. 종료가 승인되면 새 세션은 시작되지 않습니다. 파일과 브랜치는 그대로 둡니다.
- Codex가 종료되면 터미널에 마지막 출력을 보여 준 뒤 다시 시작할 수 있습니다. 다른 프로세스가 터미널을 계속 열어 두면 종료를 확인한 뒤 최대 0.5초까지 출력을 받습니다.
- 화면 낭독기로 터미널 출력과 Codex 승인 요청의 앞뒤 내용을 읽을 수 있습니다.
- 같은 워크트리가 목록에 다시 나타나면 Mossband가 터미널을 다시 연결합니다.
- 다음에 열 때 Mossband가 마지막 대화를 기억하면 **이전 대화 이어서**와 **새로 시작** 중에 고를 수 있습니다. 긴 대화를 이으면 사용량이 들 수 있습니다. Mossband는 워크트리마다 대화의 id를 기억하고, `/side`로 곁 질문을 한 뒤에도 본 대화를 잇습니다. Codex가 끝나면 마지막 대화 기록을 확인한 뒤 선택지를 보여 줍니다.
- 프로젝트를 등록 해제하면 종료된 터미널 화면을 닫습니다. 저장소와 이어갈 수 있는 Codex 대화는 그대로 둡니다.
- 분리된 Git 데이터 폴더 때문에 연결 워크트리에서 기본 체크아웃을 찾을 수 없다는 안내가 나오면 기본 체크아웃의 최상위 폴더를 등록합니다.
- Codex 설정 파일을 고치지 않습니다.
- macOS 언어가 한국어면 한국어로, 그 밖의 언어면 영어로 표시합니다. 메뉴 막대의 **Mossband › 언어**에서 바꿀 수 있고, 바꿔도 세션과 저장하지 않은 수정은 그대로입니다.

자세한 동작은 [사용 안내](../guide.md)에 있습니다.

### 키보드

| 키 | 하는 일 |
| --- | --- |
| <kbd>Tab</kbd>, <kbd>Enter</kbd> | 간판과 주민 사이를 옮겨 다니고 선택하기 |
| <kbd>⌘1</kbd> | 세션에서 그 주민에게 돌아가기 |
| <kbd>⌘2</kbd> | 선택한 주민의 세션으로 가기 |
| <kbd>⌘F</kbd> | 이름, 브랜치, 프로젝트로 찾기. 방향키와 Enter로 선택 |
| <kbd>Esc</kbd> | 검색, 말풍선이나 목록 닫기. 터미널 안에서는 Codex로 전달 |
| <kbd>⌘S</kbd> | 편집기에서 연 파일 저장하기 |

숲 아래의 **움직임 멈추기** 버튼을 누르면 모든 움직임이 멈춥니다. macOS의 동작 줄이기 설정도 따릅니다.
숲의 빛은 Mac의 시계를 따릅니다. 저녁에는 개울 곳곳에 노을이 비치고 쉼터, 다리, 산책길, 일터에 등불이 차례로 켜집니다. 조용한 밤에는 가끔 반딧불이 보입니다. 숲 아래에서 **늘 낮으로 보기**(☀)를 켜면 낮의 빛을 유지합니다. 다음 실행에도 선택이 이어집니다.
워크트리 선택 옆의 돋보기로도 검색을 열 수 있습니다. 시작 전 워크트리도 찾을 수 있습니다.

### 화면 표시

창 위의 **글자 크게** 버튼(Aa)을 누르면 숲, 터미널, 편집기의 글자가 커집니다. 선택은 다음 실행에도 유지되며 macOS의 대비 증가와 투명도 줄이기 설정도 따릅니다.

숲이 붐비면 선택한 주민, 키보드 포커스가 있는 주민, 확인이 필요한 주민의 이름표부터 자리를 잡습니다. 이름표가 위로 올라가면 짧은 선이 원래 자리를 가리킵니다. 비슷한 이름은 서로 구분되는 부분을 남깁니다. 이름표를 선택하거나 키보드 포커스나 마우스를 올리면 전체 이름을 읽을 수 있습니다. 검색 버튼에는 가려진 이름표 수가 표시됩니다.

### 정보와 진단 저장

**정보**(ⓘ)에서 이 Mac에 저장하는 항목과 오픈소스 고지를 볼 수 있습니다. **진단 저장**을 누르면 버전, 횟수, 지연 시간, 오류 코드가 들어 있는 JSON을 먼저 보여 줍니다. 저장 위치를 고르면 그대로 저장하며, Mossband가 전송하는 일은 없습니다. Codex는 OpenAI의 제품이며 통신도 별개입니다.

## 개발하기

```sh
npm ci
npm run tauri dev
```

변경을 보내기 전에 빠른 검사를 돌려 주세요.

```sh
npm run build
node --test tests/*.test.mjs
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

화면 시험과 성능 측정 등 나머지는 [개발과 시험 안내](../development.md)에 있습니다. 버그나 제안은 [이슈](https://github.com/petercorders/MossBand/issues)로 알려 주세요.

Mossband는 [Tauri](https://tauri.app/), [Three.js](https://threejs.org/), [xterm.js](https://xtermjs.org/), [CodeMirror](https://codemirror.net/)로 만들었습니다.

## 라이선스

아직 정하지 않았습니다.
