<h1 align="center">
  <img src="../../src-tauri/icons/icon.png" alt="" width="72" valign="middle" /> Mossband
</h1>

<h2 align="center">Codex와 Claude Code 세션이 모여 사는 숲</h2>

<p align="center">
  한 워크스페이스에서 Codex, Claude Code, 터미널을 함께 실행하세요. 세션마다 주민이 한 명씩 살며, 일하거나 쉬거나 답을 기다립니다.
</p>

<p align="center">
  <a href="https://mossband.petercoders.com/ko/">웹사이트</a> · <a href="#소스에서-빌드하기">소스에서 빌드하기</a> · <a href="../guide.md">사용 안내</a> · <a href="../guide.en.md">English guide</a> · <a href="../../README.md">English</a>
</p>

<p align="center">
  <img src="../assets/readme/hero.webp" alt="개울가 여러 일터에 주민이 보이고 세션 하나가 승인을 기다리는 Mossband의 숲." width="960" />
</p>

Mossband는 한국어와 영어를 지원하는 오픈소스 데스크톱 앱입니다. 화면 사진은 예시 프로젝트를 열어 찍었습니다.

## 0.3.0에서 새로워진 점

- **이름으로 만드는 워크스페이스:** 이름만 적으면 브랜치와 폴더는 Mossband가 알아서 정합니다.
- **한 워크스페이스에 세션 여러 개:** Codex, Claude Code, 터미널을 탭으로 열고, 세션마다 숲에 주민이 하나씩 있습니다.
- **Git이 없어도 어떤 폴더든:** 폴더에 저장소가 있으면 Git 기능이 나타납니다.
- **Mossband 밖의 에이전트:** 다른 터미널이나 앱에서 실행 중인 Codex와 Claude Code 세션도 숲에 나옵니다.
- **더 안전한 제거:** 제거한 워크트리는 휴지통으로 가고, 마지막 순간에 파일이 바뀐 폴더는 남겨 둡니다.

**Mac에서 0.2.0을 쓰고 있다면** Mossband 메뉴의 **업데이트 확인**을 고르세요. 0.1.0은 한 번 직접 새로 설치해야 합니다. 버전별 변경 내용은 [릴리스 목록](https://github.com/petercorders/MossBand/releases)에 있습니다.

## 시작 전 준비

[다운로드 페이지](https://mossband.petercoders.com/ko/download/)나 [GitHub 릴리스](https://github.com/petercorders/MossBand/releases)에서 배포 파일을 확인하세요. 아래에서 환경에 맞는 파일을 고르거나 [소스에서 직접 빌드](#소스에서-빌드하기)하세요.

Mac에서는 [Homebrew](https://brew.sh)로도 설치할 수 있습니다. 다음 명령을 복사해 실행하세요.

```sh
brew tap petercorders/mossband https://github.com/petercorders/MossBand && brew install --cask petercorders/mossband/mossband
```

| 릴리스 파일 | 지원 환경과 설치 방법 |
| --- | --- |
| `Mossband-X.Y.Z-macos-arm64.zip` | macOS 14 이상 Apple Silicon Mac. 압축을 풀고 **Mossband.app**을 **응용 프로그램** 폴더로 옮깁니다. |
| `Mossband-X.Y.Z-macos-x86_64.zip` | macOS 14 이상 Intel Mac. 압축을 풀고 **Mossband.app**을 **응용 프로그램** 폴더로 옮깁니다. |
| `Mossband-X.Y.Z-windows-x64-setup.exe` | Windows 10 또는 11, x64. 설치 파일을 실행합니다. |
| `Mossband-X.Y.Z-windows-arm64-setup.exe` | Windows 10 또는 11, ARM64. 설치 파일을 실행합니다. |
| `Mossband-X.Y.Z-linux-x86_64.AppImage` | Ubuntu 24.04 x86-64. `chmod +x`로 실행 권한을 준 뒤 실행합니다. |
| `Mossband-X.Y.Z-linux-x86_64.deb` | Ubuntu 24.04 x86-64. `sudo apt install ./Mossband-X.Y.Z-linux-x86_64.deb`로 설치합니다. |

각 파일의 체크섬은 같은 이름에 `.sha256`을 붙인 파일에서 확인할 수 있습니다. Ubuntu에서 FUSE로 AppImage를 마운트할 수 없으면 `APPIMAGE_EXTRACT_AND_RUN=1`을 붙여 실행하세요.

**Windows에서는** 설치 파일이 관리자 권한 없이 내 계정에 Mossband를 설치하고, PC에 Microsoft WebView2 런타임이 없으면 내려받습니다. 아직 Windows 코드 서명 인증서가 없어 **Windows의 PC 보호** 창이 뜰 수 있습니다. **추가 정보**를 누른 뒤 **실행**을 선택하세요. 먼저 파일을 확인하려면 PowerShell에서 `Get-FileHash .\Mossband-X.Y.Z-windows-x64-setup.exe`를 실행해 `.sha256` 파일의 값과 비교합니다. Git 기능을 쓰려면 [Git for Windows](https://gitforwindows.org/)를 설치하세요(원격 확인, 받아오기, 푸시에는 2.46 이상). 이 글의 ⌘ 대신 Ctrl을, ⇧⌘V 대신 Ctrl+Shift+V를 누릅니다. 터미널에 포커스가 있으면 Ctrl 키 조합은 세션에 전달됩니다.

Windows에는 아직 제한이 있습니다. 서명 커밋을 만들지 않고, 네트워크 폴더, 드라이브 전체, `core.filemode=true`인 저장소는 거절하며, Mossband 밖에서 시작한 에이전트는 보여 주지 않습니다. Windows 11과 Windows Server에서 대역 에이전트로 시험했고, 실제 Codex나 Claude Code 세션으로는 아직 시험하지 않았습니다.

macOS 14 이상 Apple Silicon 및 Intel Mac, x64 및 ARM64의 Windows 10과 11, Ubuntu 24.04 x64를 대상으로 합니다. Git 없이도 폴더에서 작업할 수 있습니다. Git을 쓰려면 macOS에서는 Apple 명령어 라인 도구(`xcode-select --install`)를, Ubuntu에서는 패키지 관리자로 Git을 설치합니다. 세션을 열려면 [Codex CLI](https://developers.openai.com/codex/cli) 또는 [Claude Code](https://code.claude.com/docs/en/setup)를 설치하고 사용할 도구에서 로그인합니다. 앱에서 원격을 확인하거나 커밋을 주고받으려면 `/usr/bin/git` 2.46 이상을 사용하세요. Ubuntu 24.04에 들어 있는 Git은 그보다 오래된 버전이라, 이 기능을 쓰려면 새 버전을 설치해야 합니다.

Ubuntu 빌드 절차는 [영문 README](../../README.md#build-from-source)에 있습니다. Ubuntu에서는 Ctrl+F로 검색합니다. 터미널에 포커스가 있으면 Ctrl 키 조합을 세션에 보냅니다. 앱 데이터는 `$XDG_DATA_HOME/io.github.petercorders.mossband`에 저장하며, 기본 경로는 `~/.local/share/io.github.petercorders.mossband`입니다.

이전 macOS 앱(`local.agentoffice.desktop`)을 썼다면 보관한 할 일을 따로 복사하고 앱을 종료하세요. 릴리스 빌드를 처음 열 때 새 데이터 폴더에 기록이 없으면 지원하는 기록을 복사합니다. WebKit 저장소의 대상 폴더가 없으면 해당 설정도 복사합니다. 보관한 할 일과 Claude Code 대화 ID는 옮기지 않습니다. 이전 앱에서 만든 워크트리는 원래 위치를 그대로 사용하므로 그 폴더를 남겨 두세요. macOS 알림 권한은 새 앱의 알림 설정에서 다시 허용할 수 있습니다.

macOS에서 제거할 때는 앱을 종료하고 응용 프로그램의 **Mossband.app**을 휴지통으로 옮깁니다. 기록과 설정까지 지우려면 `~/Library/Application Support/io.github.petercorders.mossband`와 `~/Library/WebKit/io.github.petercorders.mossband`를 확인합니다. 기록 폴더를 지우기 전에 작업 중인 Git 워크트리와 초안을 보관합니다. 이전 앱의 기록은 `local.agentoffice.desktop` 이름으로 남아 있을 수 있습니다. 대화 기록은 각 도구가 관리합니다.

Windows에서 제거할 때는 앱을 종료하고 **설정 → 앱 → 설치된 앱**에서 제거합니다. 기록은 `%APPDATA%\io.github.petercorders.mossband`와 `%LOCALAPPDATA%\io.github.petercorders.mossband`에 있습니다. 이 폴더를 지우기 전에 작업 중인 Git 워크트리와 초안을 보관합니다.

macOS에서는 0.2.0부터 앱 안에서 업데이트합니다. 0.1.0에는 이 기능이 없으니 0.2.0 이상을 한 번 직접 설치하세요. 이후에는 Mossband 메뉴나 **정보**에서 **업데이트 확인**을 선택합니다. Mossband는 확인을 받고 다운로드하며, 설치하고 다시 시작하기 전에 평소와 같은 종료 질문을 합니다. Windows에서도 같은 방식으로 업데이트하며, 커밋, 받아오기, 푸시를 하는 동안에는 기다립니다.

## 개인정보

macOS와 Windows에서 Mossband는 앱을 연 뒤 GitHub의 공개 릴리스 목록을 확인하고, 앱이 계속 열려 있으면 하루에 한 번만 자동으로 확인합니다. 사용자 식별자나 프로젝트 정보는 보내지 않습니다. **숲 설정**에서 자동 확인을 끌 수 있습니다. **업데이트**를 선택하면 GitHub에서 컴퓨터에 맞는 서명된 파일을 받습니다. Ubuntu에서는 **정보 → 릴리스 보기**에서 새 AppImage 또는 deb를 내려받아 직접 업데이트합니다.

프로젝트 이름과 경로, 저장소와 대화 식별자, 편집 초안과 복구본, 숲 소식과 설정은 이 컴퓨터에 저장됩니다. 커밋·받아오기·푸시 복구 기록에는 메시지, 패치, 훅 출력, 대상과 커밋 ID가 들어갈 수 있습니다. 받아오기에서 만든 파일과 index 복구본은 저장소의 Git 관리 폴더에 남을 수 있습니다. WebKit에는 선택한 코드가 들어갈 수 있는 변경 메모, 커밋 메시지 초안, Git 작업 상태도 남습니다. Mossband는 이용 통계나 진단을 자동으로 보내지 않습니다. 진단은 미리 본 뒤 선택한 파일에 저장할 수 있습니다.

Mossband는 확인한 할 일 글을 이 컴퓨터의 앱 데이터(`assignments`)에 보관하고, 선택한 도구의 수신을 확인하면 해당 시도의 글을 지웁니다. 이 글이 Mac의 프로세스 목록에 보일 수 있으니 비밀은 넣지 마세요. 도구 선택은 `worktree-agents.json`에, Claude Code 대화 ID는 `claude-conversations.json`에 남습니다.

각 도구는 설정에 따라 요청과 코드를 모델 제공자에게 보낼 수 있습니다. 신뢰한 Codex 훅과 Claude Code 세션 훅은 활동과 대화 식별자를 로컬 소켓으로 Mossband에 보냅니다. 원격 확인, 받아오기, 푸시는 설정한 Git 원격에 연결합니다. 받아오기는 원격 커밋을 내려받고, 푸시는 선택한 커밋을 전송합니다. Git은 설정된 인증 수단과 훅을 사용할 수 있습니다. PR 페이지는 브라우저에서 열립니다. 선택 알림은 답을 기다리는 주민 수를 macOS에 표시합니다.

## 숲에서 벌어지는 일

### 세션마다 주민 한 명

워크스페이스에서 세션을 시작하면 이름표 아래 주민이 나타납니다. 한 일터에 네 명까지 모여 장작을 패거나 나르고, 꽃에 물을 주고, 낚시하고, 베리를 따고 요리합니다. 버섯을 가꾸거나 바구니를 엮고, 꽃나무 아래 벌통을 돌보거나 장작 가마에서 도자기를 굽기도 합니다. 앱이 응답 완료를 확인하면 자리에 앉거나 산책합니다.

앱 밖에서 실행 중인 Codex와 Claude Code도 macOS와 Linux에서는 **밖에서 실행 중** 표시와 함께 숲에 나타납니다. Mossband는 도구, 폴더, 시작한 시각만 확인하고 대화, 실행 인자, 하는 일은 읽지 않으며, 보기만 할 수 있습니다.

### 시각에 따라 달라지는 숲

Mac의 시계에 맞춰 아침, 낮, 저녁, 밤의 빛이 바뀝니다. 어두워지면 등불이 켜지고, 맑은 저녁에는 근처에서 쉬는 주민들이 모닥불에 둘러앉기도 합니다. 숲 아래 **숲 설정 → 늘 낮으로 보기**를 켜면 낮빛을 유지합니다. 다음에 앱을 열어도 선택이 이어집니다.

<table>
<tr>
<td width="50%" align="center"><img src="../assets/readme/morning.webp" alt="일터에 아침 그림자가 길게 드리워져 있다." /><br />아침</td>
<td width="50%" align="center"><img src="../assets/readme/day.webp" alt="밝은 낮빛이 비치는 일터와 개울" /><br />낮</td>
</tr>
<tr>
<td width="50%" align="center"><img src="../assets/readme/evening.webp" alt="노을빛이 개울가에 닿은 일터" /><br />저녁</td>
<td width="50%" align="center"><img src="../assets/readme/night.webp" alt="푸른 밤빛 속에 등불이 켜진 일터" /><br />밤</td>
</tr>
</table>

<table>
<tr>
<td valign="middle">

### 필요할 때만 손 흔들기

도구가 승인이나 답을 기다린다고 알리면 주민이 돌아서서 손을 흔듭니다. 세션에서 답하면 대기 표시가 사라집니다.

지금 답하기 어렵다면 말풍선에서 10분 동안 손을 내려 둘 수 있습니다. Mossband가 대신 답하는 일은 없습니다.

Mossband가 뒤에 있으면 Dock 배지에 손을 든 주민 수가 표시됩니다. 손을 내린 주민은 제외하고, 알림을 잠시 끄면 배지도 사라집니다. macOS 알림은 서명된 빌드에서 사용할 수 있고 기본으로 꺼져 있습니다. **정보 → 알림 설정**에서 관리할 수 있습니다.

</td>
</tr>
<tr>
<td align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="../assets/readme/raise-hand-still.webp" />
    <img src="../assets/readme/raise-hand.webp" alt="일하던 주민이 돌아서서 승인 필요 이름표 아래에서 손을 든다." width="560" />
  </picture>
</td>
</tr>
</table>

### 오래 기다린 순서대로

**확인 필요**에 기다리는 주민 수가 표시됩니다. 누르면 누가, 왜, 얼마나 기다렸는지 오래된 순서로 나오고, 이름을 고르면 그 주민에게 바로 갑니다. 좁은 창에서 세션을 열어 두면 목록은 숲 옆에 펼쳐집니다.

### 숲을 직접 걷기

발밑에 **나**라고 적힌 주민이 내 주민입니다. 땅을 클릭하거나 방향키를 누르면 걷고 화면이 따라갑니다. 다른 주민 옆에서 <kbd>↵</kbd>를 누르면 그 주민이 나를 보고 고개를 끄덕이고 말풍선이 열립니다. 통나무 의자, 개울가, 길가의 꽃 앞에서 <kbd>↵</kbd>를 누르거나 그곳을 클릭하면 앉아서 쉬고, 낚시하고, 꽃에 물을 줍니다. 내 주민은 일터 자리를 차지하지 않고, 일하러 가는 주민이 오면 비켜섭니다.

**숲 설정 → 내 주민 꾸미기**에서 옷과 머리, 등에 멜 물건을 고르고 **입기**를 눌러 저장합니다. 숲 아래 **숲 수첩**이나 **⌘4**를 누르면 낚은 물고기와 가까이에서 만난 동물을 다시 볼 수 있습니다. 첫 물고기를 낚으면 망토에 물고기 무늬를 넣을 수 있습니다.

### 작은 꽃밭 가꾸기

길가에 돌로 두른 꽃밭이 세 곳 있습니다. 꽃밭을 클릭하거나 옆에서 <kbd>↵</kbd>를 누르면 씨앗을 심고, 마른 흙에 물을 주고, 꽃을 땁니다. 꽃은 이틀쯤에 걸쳐 피고, Mossband를 꺼 둔 동안에도 자랍니다. 한동안 돌보지 않아도 시들지 않고 기다리며, 비가 오면 흙이 젖습니다. 종류마다 처음 핀 날이 숲 수첩에 남고, 첫 꽃이 피면 내 주민에게 꽃잎 핀을 달 수 있습니다.

## 숲 옆에서 작업하기

### 세션 열기

세션 패널에서 Codex CLI를 평소 로그인, 샌드박스, 승인 설정으로 사용합니다. 패널을 닫아도 세션은 계속 실행됩니다. 세션이 끝나면 마지막 출력을 보여 줍니다.

Claude Code가 설치되어 있으면 세션 패널의 **세션 도구**에서 선택할 수 있습니다. Mossband가 세션별로 도구 선택을 저장합니다. Mossband가 완료된 응답을 확인하면 **이전 대화 이어서**가 해당 워크스페이스의 대화 사본을 엽니다. **새로 시작**도 고를 수 있습니다. 세션 훅은 주민의 작업, 입력 대기, 응답 완료를 표시합니다. 훅을 쓸 수 없거나 신호를 확인하지 못하면 활동 상태를 알 수 없다고 표시합니다. Claude Code는 격리된 환경에서 2.1.358 버전만 확인했습니다. 실제 계정으로 세션을 실행해 보지는 않았습니다.

세션 패널에서 첫 할 일을 확인하세요. 새 대화는 **Claude Code에 일 맡기기**, 저장한 대화의 사본은 **Claude Code에서 이어서 일 맡기기**를 누릅니다. 수신을 확인할 때까지 글은 보관한 할 일에 남습니다. 같은 사용자 권한의 다른 프로세스가 실행 인자를 볼 수 있습니다. 이후 요청과 변경 메모는 터미널에서 직접 보냅니다.

Codex에서 Mossband가 그 워크스페이스의 이전 대화를 확인할 수 있으면 **이전 대화 이어서**나 **새로 시작**을 고를 수 있습니다. 긴 대화를 이으면 사용량이 들 수 있습니다.

<p align="center">
  <img src="../assets/readme/resume.webp" alt="Codex가 종료된 세션 패널에 이전 대화 이어서와 새로 시작 버튼이 보인다." width="560" />
</p>

### 한 워크스페이스에서 여러 세션 실행하기

워크스페이스는 작업할 폴더이며 Git은 선택 사항입니다. 세션 패널에서 **세션 추가**를 누르면 같은 폴더에서 다른 에이전트나 터미널을 열 수 있습니다. 세션 탭을 전환하거나 숲에서 주민을 고르세요. 세션마다 주민이 한 명씩 있습니다.

<p align="center">
  <img src="../assets/readme/multi-session.webp" alt="Codex, Claude Code, 터미널 탭이 열린 과수원 지도 워크스페이스. 주민 세 명의 간판은 과수원 지도, Claude Code 2, 터미널 3입니다." width="960" />
</p>

### 워크스페이스 찾기와 만들기

<kbd>⌘F</kbd>나 돋보기로 이름이나 프로젝트를 검색합니다. 세션을 시작하지 않은 워크스페이스도 찾을 수 있습니다. 숲이나 세션 패널에서 **새 워크스페이스**를 누르세요. Git 프로젝트에서는 이름을 입력하고 **만들기**를 누르면 Mossband가 겹치지 않는 브랜치와 폴더 이름을 정합니다. **자세히**를 열면 브랜치 이름을 바꾸거나 시작 커밋을 확인할 수 있습니다. 일반 폴더에서는 새 워크스페이스로 쓸 다른 폴더를 선택합니다.

Codex와 Claude Code가 모두 준비되면 **세션 도구**에서 고를 수 있습니다. 기본값은 Codex이고, 한 도구만 준비되면 그 도구를 사용합니다. **맡길 일**을 비워도 새 워크스페이스에 이 선택을 저장합니다.

첫 할 일을 적으면 워크스페이스와 도구 선택을 저장한 뒤 해당 도구를 엽니다. 시작에 실패하면 새 워크스페이스의 세션 패널에서 그 도구의 보관한 글을 불러올 수 있습니다. 생성이나 수신을 확인할 수 없으면 다시 시도하기 전에 워크스페이스 목록과 **정보**의 **보관한 할 일**을 확인하세요.

숲이 붐비거나 창이 좁으면 선택했거나 키보드 포커스가 있거나 확인이 필요한 주민의 이름표가 먼저 자리를 잡습니다. 마우스를 올리거나 키보드 포커스를 두면 줄인 이름을 끝까지 읽을 수 있습니다. 돋보기 옆 숫자는 가려진 이름표 수입니다. 검색하면 가려진 주민도 전체 이름으로 찾을 수 있습니다.

<p align="center">
  <img src="../assets/readme/search.webp" alt="좁은 창의 검색 결과에 세션을 시작하지 않은 워크스페이스가 포함되어 있다." width="640" />
</p>

### 변경 확인, 파일 수정과 편집 초안 복구

주민의 세션에서 **변경 내용**을 열면 바뀐 파일, 추가·삭제 줄 수, 바뀐 줄 앞뒤를 볼 수 있습니다. 브랜치를 만든 커밋을 확인할 수 있으면 **미커밋**에서 **전체 변경**으로 바꿔 커밋한 내용도 함께 볼 수 있습니다. **나란히 보기**로 변경 전과 후를 비교하고 **읽음 표시**로 검토한 파일을 접을 수 있습니다. 편집할 수 있는 파일은 **편집기로 열기**에서 엽니다.

바뀐 줄을 고르고 Shift로 같은 묶음의 여러 줄을 선택하세요. **선택한 줄에 메모**나 **파일 메모**로 적고, **메모 검토 및 보내기**에서 모은 글을 편집할 수 있습니다. 주민의 비어 있는 Codex 입력창을 확인하면 글을 보내고, 필요하면 복사할 수 있습니다. 메모는 이 기기에 남고, 위치가 달라진 메모에는 작성 당시 코드가 남습니다.

**미커밋 → 커밋 준비…**에서 파일 단위로 변경을 골라 메시지를 적고 패치와 브랜치를 확인한 뒤 커밋합니다. **원격 확인**에서 대상과 커밋을 검토한 뒤 올릴 수 있습니다. 원격이 앞서면 바뀔 파일을 확인하고 빨리 감기로 받아올 수 있습니다. GitHub.com이나 GitLab.com에 올린 뒤에는 주소를 확인하고 PR 작성 화면을 브라우저에서 엽니다.

워크스페이스에서 **파일 편집**을 열어 간단히 고칠 수 있습니다. 편집하는 동안 디스크의 파일이 바뀌면 알려 줍니다.

JavaScript, TypeScript, Rust, Python, Go, Java, Kotlin, Swift, C/C++, HTML, CSS, JSON, Markdown, YAML, TOML, `setup.sh` 같은 셸 스크립트, SQL과 `Dockerfile`을 알아봅니다. 문법 색, 들여쓰기, 괄호 짝은 인터넷 없이 동작합니다. 알아보지 못한 이름의 텍스트 파일은 일반 텍스트로 엽니다.

⇧⌘V를 누르면 저장하지 않은 Markdown도 미리 볼 수 있습니다. PNG, JPEG, GIF, WebP는 최대 8 MiB, 단순한 정적 SVG는 최대 256 KiB까지 미리 볼 수 있습니다. 그림은 한 변 최대 8,192픽셀, 전체 최대 16,777,216픽셀입니다. SVG 그림을 표시할 수 없으면 **원문 보기**로 글을 볼 수 있습니다. Markdown 안의 이미지와 움직이는 이미지의 한도는 [사용 안내](../guide.md#markdown과-이미지-미리-보기)에서 확인하세요.

앱이 갑자기 종료됐다면 **편집 초안**을 열어 복구된 초안과 디스크의 파일을 비교하세요. **이어서 편집**을 누르면 초안이 열리고, 저장하면 파일에 반영됩니다. 저장을 확인할 수 없으면 초안을 남기려고 시도하고 그 결과를 알립니다. 저장 전 파일은 **복구 이력**에서 확인합니다.

<p align="center">
  <img src="../assets/readme/draft.webp" alt="디스크의 파일과 복구된 편집 초안을 나란히 보여 주는 비교 화면. 아래에 이어서 편집 버튼이 있다." width="960" />
</p>

### 진단 미리보기와 저장

**정보**(ⓘ)에서 Mossband가 Mac에 저장하는 항목과 오픈소스 고지를 볼 수 있습니다. **진단 저장**을 누르면 버전, 횟수, 지연 시간, 오류 코드가 담긴 JSON을 먼저 보여 줍니다. 확인한 뒤 저장 위치를 고릅니다.

<p align="center">
  <img src="../assets/readme/diagnostics.webp" alt="버전과 지연 시간 정보가 담긴 진단 미리보기. 아래에 저장 위치 선택 버튼이 있다." width="640" />
</p>

## 소스에서 빌드하기

macOS 14 이상, Apple 명령어 라인 도구(`xcode-select --install`), [Node.js](https://nodejs.org/) 24와 [Rust](https://www.rust-lang.org/tools/install)가 필요합니다.

```sh
git clone https://github.com/petercorders/MossBand.git
cd MossBand
npm ci
npm run tauri -- build --bundles app --no-sign
open "${CARGO_TARGET_DIR:-src-tauri/target}/release/bundle/macos/Mossband.app"
```

## 첫 주민 맞이하기

1. 첫 화면의 **폴더 선택…**이나 창 위의 **폴더 추가**를 눌러 작업할 폴더를 고릅니다. Git은 선택 사항입니다.
2. 세션 패널에서 맡길 일이 있으면 적고 도구를 골라 시작합니다. 숲에서는 **시작 전** 줄의 워크스페이스를 골라 **창에서 보기**를 누르면 세션 패널이 열립니다.
3. Codex에 **Hooks need review**가 표시되면 Mossband의 hook 5개를 확인합니다. 앱에 활동 종류와 어느 대화인지만 알리고 요청, 명령, 파일 이름은 보내지 않습니다. 신뢰하지 않아도 Codex를 실행할 수 있습니다. 말풍선의 작업 상태, 응답을 마친 주민의 휴식, 이전 대화 이어가기는 hook이 있어야 동작합니다.

<kbd>⌘1</kbd>로 숲에 돌아가고 <kbd>⌘2</kbd>로 선택한 주민의 세션을 엽니다. **글자 크게**(Aa)로 글자를 키우고 **움직임 멈추기**(❚❚)로 숲의 움직임을 멈출 수 있습니다. 메뉴 막대의 **Mossband › 언어**에서 한국어와 영어를 고릅니다.

끝난 워크스페이스를 제거하기 전에 해당 워크트리의 참조나 reflog에만 남은 커밋을 확인할 수 있습니다. 남길 커밋에는 브랜치를 만드세요. 목록이 바뀌면 다시 동의해야 합니다. `projects.json`이 사라졌고 가장 최근의 쓸 수 있는 백업에 프로젝트가 있으면 **백업 확인…**에서 되돌릴 수 있습니다. 종료 요청 중 두 번째 실행이 시작되면 결정을 기다립니다. 15초 뒤에도 결정이 나지 않으면 종료 요청을 취소하고 기존 창을 앞으로 가져옵니다.

## 개발하기

```sh
npm ci
npm run tauri dev
```

개발용 실행과 설치한 앱은 데이터를 공유합니다. 풀 리퀘스트를 열기 전에 [기여 안내](../../.github/CONTRIBUTING.md)를 읽고 저장소 최상위 폴더에서 아래 검사를 실행하세요.

```sh
npm run build
node --test tests/*.test.mjs
node tests/e2e/run.mjs --check-shards
(
  export CODEX_HOME="$(mktemp -d)" GIT_CONFIG_GLOBAL=/dev/null
  cargo test --locked --manifest-path src-tauri/Cargo.toml
)
```

화면 시험과 성능 측정은 [개발과 시험 안내](../development.md)에서 볼 수 있습니다. 보안 문제는 [비공개로 신고](../../.github/SECURITY.md)하세요. 버그나 제안은 [GitHub 이슈](https://github.com/petercorders/MossBand/issues)로 알려 주세요.

Mossband는 [Tauri](https://tauri.app/), [Three.js](https://threejs.org/), [xterm.js](https://xtermjs.org/), [CodeMirror](https://codemirror.net/)로 만들었습니다.

## 라이선스

Mossband의 라이선스는 [MIT](../../LICENSE)입니다. 의존성 고지는 앱의 **정보 → 오픈소스 고지**에서 읽을 수 있습니다.
