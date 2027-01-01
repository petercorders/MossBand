<h1 align="center">
  <img src="src-tauri/icons/icon.png" alt="" width="72" valign="middle" /> Mossband
</h1>

<h2 align="center">A forest for Codex and Claude Code sessions</h2>

<p align="center">
  Run Codex, Claude Code, and terminals together in one workspace. Each session has a resident that works, rests, or waits for you.
</p>

<p align="center">
  <a href="https://mossband.petercoders.com/">Website</a> · <a href="#build-from-source">Build from source</a> · <a href="docs/guide.en.md">User guide</a> · <a href="docs/guide.md">한국어 사용 안내</a> · <a href="docs/readme/README.ko.md">한국어</a>
</p>

<p align="center">
  <img src="docs/assets/readme/en/hero.webp" alt="Mossband’s forest with residents at several worksites by a creek and one session waiting for approval." width="960" />
</p>

Mossband is an open-source desktop app available in English and Korean. The screenshots use sample projects.

## New in 0.3.0

- **Workspaces by name.** Type a name and start. Mossband takes care of the branch and folder.
- **Several sessions in one workspace.** Open Codex, Claude Code and terminals as tabs, each with its own resident in the forest.
- **Any folder, with or without Git.** Git features appear when the folder has a repository.
- **Agents outside Mossband.** Codex and Claude Code sessions in other terminals and apps show up in the forest too.
- **Safer removal.** Removed worktrees go to the Trash, and a folder whose files change at the last moment is kept.

**On a Mac with 0.2.0,** choose **Check for updates** in the Mossband menu. Version 0.1.0 has to be replaced by hand once. See the [release notes](https://github.com/petercorders/MossBand/releases) for every version.

## Before you start

Find Mossband on the [download page](https://mossband.petercoders.com/download/) or [GitHub Releases](https://github.com/petercorders/MossBand/releases). Pick the file for your system, or [build from source](#build-from-source).

On a Mac you can install with [Homebrew](https://brew.sh) instead. Copy this command:

```sh
brew tap petercorders/mossband https://github.com/petercorders/MossBand && brew install --cask petercorders/mossband/mossband
```

| Release file | System and installation |
| --- | --- |
| `Mossband-X.Y.Z-macos-arm64.zip` | Apple Silicon, macOS 14 or later. Unzip and move **Mossband.app** to **Applications**. |
| `Mossband-X.Y.Z-macos-x86_64.zip` | Intel, macOS 14 or later. Unzip and move **Mossband.app** to **Applications**. |
| `Mossband-X.Y.Z-windows-x64-setup.exe` | Windows 10 or 11, x64. Run the installer. |
| `Mossband-X.Y.Z-windows-arm64-setup.exe` | Windows 10 or 11, ARM64. Run the installer. |
| `Mossband-X.Y.Z-linux-x86_64.AppImage` | Ubuntu 24.04 x86-64. Make the file executable with `chmod +x` and run it. |
| `Mossband-X.Y.Z-linux-x86_64.deb` | Ubuntu 24.04 x86-64. Install with `sudo apt install ./Mossband-X.Y.Z-linux-x86_64.deb`. |

Each of these files has a corresponding `.sha256` checksum. If Ubuntu cannot mount the AppImage with FUSE, run it with `APPIMAGE_EXTRACT_AND_RUN=1`.

**On Windows,** the installer puts Mossband in your account, without administrator rights, and downloads Microsoft’s WebView2 runtime if the PC lacks it. It has no Windows code-signing certificate yet, so Windows may show **Windows protected your PC**. Choose **More info**, then **Run anyway**. To check the file first, run `Get-FileHash .\Mossband-X.Y.Z-windows-x64-setup.exe` in PowerShell and compare the result with the `.sha256` file. For Git features, install [Git for Windows](https://gitforwindows.org/) (2.46 or later for remote checks, pulls and pushes). Use Ctrl where this page writes ⌘, and Ctrl+Shift+V for ⇧⌘V. While the terminal has focus, Ctrl keys go to the session.

Windows has limits for now. Mossband does not make signed commits, refuses network folders, whole drives and repositories with `core.filemode=true`, and does not show agents started outside Mossband. It was tested on Windows 11 and Windows Server with a stand-in agent, not yet with real Codex or Claude Code sessions.

Mossband targets macOS 14 or newer on Apple Silicon and Intel, Windows 10 and 11 on x64 and ARM64, and Ubuntu 24.04 x64. The PR checks include separate Intel and Ubuntu packaging jobs. You can work in a folder without Git. To use Git on macOS, install Apple’s Command Line Tools (`xcode-select --install`). To start sessions, install [Codex CLI](https://developers.openai.com/codex/cli) or [Claude Code](https://code.claude.com/docs/en/setup). Sign in through the CLI you use. Use `/usr/bin/git` 2.46 or later for remote checks, pulls and pushes in Mossband.

On Ubuntu, install the CLI you want to use. For Git features, install Git from your package manager. Mossband requires the URL reset behavior from Git 2.46 for remote checks, pulls and pushes. Ubuntu 24.04 comes with an older Git, so those three need a newer one there. The forest uses Ctrl+F for search and Ctrl+1 through Ctrl+4 for navigation. The PTY keeps Ctrl keys while terminal input has focus. Linux keeps local records in `${XDG_DATA_HOME:-~/.local/share}/io.github.petercorders.mossband` and shows waits in the forest. Folder registration requires filesystem birth times. Editor replacement requires an atomic exchange on a local ext4 or XFS volume and refuses files with extended attributes or special inode policies. Mossband keeps old pull archives when it cannot verify that every file is closed.

If you used the earlier app with the identifier `local.agentoffice.desktop`, copy any outstanding task text and quit it first. On first launch, the release build imports supported records if the new data folder has no records and copies WebKit storage if its destination is absent. This skips saved tasks and Claude Code conversation IDs. Old worktrees stay in their original folder. Keep it while those worktrees are in use. macOS manages notification permission separately for the new app.

To remove Mossband, quit it and move **Mossband.app** to the Trash. To remove settings and local records, check `~/Library/Application Support/io.github.petercorders.mossband` and `~/Library/WebKit/io.github.petercorders.mossband`. Move or finish any Git worktrees and save drafts before removing the data folder. Earlier copies may live under `local.agentoffice.desktop`. Each CLI manages its own conversation history.

To remove Mossband from Windows, quit it and uninstall it under **Settings → Apps → Installed apps**. Local records are in `%APPDATA%\io.github.petercorders.mossband` and `%LOCALAPPDATA%\io.github.petercorders.mossband`. Move or finish any Git worktrees and save drafts before removing those folders.

On macOS, Mossband updates itself from 0.2.0 on. Version 0.1.0 cannot, so install 0.2.0 or later by hand once. After that, choose **Check for updates** from the Mossband menu or **About**. Mossband selects the signed update for your Mac’s architecture, asks before downloading, and uses its normal quit questions before installing and restarting. Mossband on Windows updates itself the same way, and waits while it is committing, pushing or pulling. On Ubuntu, open **About → See releases** to download the new AppImage or deb and update manually.

## Life in the forest

### One resident per session

Start a session in a workspace and a resident moves in under its nameplate. Up to four residents share a worksite. They might chop wood, carry logs, water flowers, fish, pick berries, cook, tend mushroom logs, weave baskets, keep bees at the blossom hives or make pottery at the wood-fired kiln. When Mossband detects the end of a reply, the resident can sit or take a walk.

Codex and Claude Code sessions you started in other apps also appear in the forest on macOS and Linux, marked **Running elsewhere**. Mossband reads their tool, folder, and start time, but not their conversations, arguments, or activity, and it cannot control them.

### A forest that follows your clock

The light changes through morning, day, evening, and night. Lanterns come on as it gets dark, and nearby resting residents can gather around the campfire on clear evenings. Open **Forest settings** below the forest and choose **Always show daylight** to keep the daytime light. Mossband remembers your choice.

<table>
<tr>
<td width="50%" align="center"><img src="docs/assets/readme/en/morning.webp" alt="Long morning shadows stretch across the worksite" /><br />Morning</td>
<td width="50%" align="center"><img src="docs/assets/readme/en/day.webp" alt="The worksite and creek in bright daylight" /><br />Day</td>
</tr>
<tr>
<td width="50%" align="center"><img src="docs/assets/readme/en/evening.webp" alt="The worksite at dusk, with warm light by the creek" /><br />Evening</td>
<td width="50%" align="center"><img src="docs/assets/readme/en/night.webp" alt="The worksite in blue night light, with lit lanterns" /><br />Night</td>
</tr>
</table>

<table>
<tr>
<td valign="middle">

### A raised hand when you are needed

When the CLI signals that it’s waiting for approval or an answer, its resident turns to you and waves. Answer in the session to clear the wait.

Not now? Lower the hand for ten minutes from the speech bubble. Mossband never answers for you.

When Mossband is in the background, its Dock badge counts waits with raised hands unless you pause alerts or turn off the badge. Optional macOS notifications require a signed build and are off by default. Open **About → Notification settings** to manage them.

</td>
</tr>
<tr>
<td align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/en/raise-hand-still.webp" />
    <img src="docs/assets/readme/en/raise-hand.webp" alt="A resident turns from work and raises a hand beneath a Needs approval nameplate." width="560" />
  </picture>
</td>
</tr>
</table>

### See who has waited longest

**Needs you** counts everyone who is waiting. Open it for their names, reasons and waiting times, longest first, then pick one to go straight to that resident. In a narrow window with a session open, the list has its own space beside the forest.

### Walk through the forest yourself

Look for the resident with the label **You**. Click the ground or use the arrow keys to walk, and the view follows. Next to a resident, press <kbd>↵</kbd> to open their speech bubble. A nearby resident can nod and return to work. At a log bench, on the bank of the creek, or by the flowers along the path, <kbd>↵</kbd> or a click lets you sit down, fish, or water them. You never take a place at a worksite, and you step aside for anyone on their way to work.

Open **Forest settings → Dress your resident** to try different clothes, hair and accessories. Choose **Wear** to save your choices. Open the **Forest notebook** below the forest or press **⌘4** to revisit fish you caught and wildlife you met. Your first fish unlocks a cloak pattern.

### Tend a small garden

Three stone-edged beds lie beside the path. Click one, or press <kbd>↵</kbd> next to it, to plant a seed, water dry soil or pick a flower. Flowers open over about two days, also while Mossband is closed. Nothing dies if you stay away: a dry plant waits, and rain waters the beds. The notebook dates the first bloom of each flower, and the very first one unlocks a petal pin for your resident.

## Work alongside the forest

### Open a session

Open a workspace’s session panel to start Codex. If Claude Code is installed, choose it under **Session tool**. Mossband remembers the choice for that session.

After Mossband sees a completed Claude Code response, **Resume conversation** opens a copy of that workspace's conversation. You can also choose **Start new**. Session hooks let the resident work, raise a hand for input, and rest after a response. If the hooks are disabled or their signals cannot be confirmed, activity is shown as unavailable. Claude Code was checked only with version 2.1.358 in an isolated setup, without a real account session.

Review the first task in the session panel. Use **Assign to Claude Code** for a new conversation or **Resume and assign to Claude Code** for a copy of the saved one. Mossband keeps the task available for recovery until it confirms receipt. Process arguments can be visible to other processes of the same user. Send later requests and change notes through the terminal. Closing the panel leaves the session running.

For Codex, if Mossband can identify the previous conversation for that workspace, choose **Resume conversation** or **Start new**. Resuming a long conversation can use more of your Codex plan.

<p align="center">
  <img src="docs/assets/readme/en/resume.webp" alt="The session panel offers Resume conversation and Start new after Codex exits" width="560" />
</p>

### Run several sessions in one workspace

A workspace is a folder. Git is optional. Choose **Add session** in the session panel to open another agent or terminal in the same folder. Switch between session tabs or select a resident in the forest. Each session has its own resident.

<p align="center">
  <img src="docs/assets/readme/en/multi-session.webp" alt="The Orchard map workspace shows Codex, Claude Code, and terminal tabs and three residents with signs Orchard map, Claude Code 2, and Terminal 3" width="960" />
</p>

### Find or create a workspace

Press <kbd>⌘F</kbd> or click the magnifying glass to find a workspace by name or project. The results include workspaces where no session has started. Choose **New workspace** in the forest or in a session panel. In a Git project, enter a name and choose **Create**. Mossband picks a unique branch and folder name. Open **Details** to change the branch name or review the starting commit. From a plain folder, choose another folder for the new workspace.

When both Codex and Claude Code are ready, **Session tool** defaults to Codex and lets you choose Claude Code. With one ready tool, Mossband selects it for you. Mossband saves the choice for the new workspace even when you leave **Task** empty.

Add a first task to open the selected tool as soon as the workspace and its choice are saved. If startup fails, open the new workspace’s session panel to load the saved text for that tool. If Mossband cannot confirm creation or delivery, check the workspaces and **Saved tasks** in **About** before trying again.

In a crowded or narrow window, selected, focused, and waiting residents get priority for nameplates. Hover or use the keyboard to read a shortened name in full. The number beside the magnifying glass shows how many nameplates are hidden. Search still finds them by their full names.

<p align="center">
  <img src="docs/assets/readme/en/search.webp" alt="Workspace search in a narrow window includes a workspace marked Not started" width="640" />
</p>

### Review changes, edit files, and recover drafts

Open **Changes** in a resident’s session to see changed files, line counts, and the surrounding lines. Switch from **Uncommitted** to **All changes** when Mossband can verify where the branch was created. Use **Side by side** to compare before and after, or **Mark as read** to fold a file you have reviewed. Select **Open in editor** to edit an available file.

Select a changed line, or hold Shift to select a range in the same block. Choose **Note on selected lines** or **Note on file**. **Review and send notes** lets you edit the combined message and send it to that resident when Codex has a verified empty composer. You can also copy the message. Notes stay on this device, and a changed location keeps its original code.

Use **Prepare commit…** under **Uncommitted** to choose whole files, write a message, and review the branch and patches before committing locally. Mossband checks that the chosen files still match the review and preserves staged changes in other files. Reopen the commit panel to check the result if the window closed during a commit.

Choose **Check remote** in Changes or **Push…** after a commit to see which commits would go to the remote branch. Review the destination and confirm the push. Git runs the repository’s pre-push hook and uses your credential helper or SSH agent. After pushing to GitHub.com or GitLab.com, review the displayed address and open the pull request page in your browser.

When the remote is ahead, review the incoming commits and files. **Pull reviewed commits** supports fast-forward updates. If the branches have diverged, review both histories before deciding how to reconcile them.

Open **Edit files** for quick edits in a workspace. Mossband warns you if the file changes on disk while you’re editing.

The editor recognizes JavaScript, TypeScript, Rust, Python, Go, Java, Kotlin, Swift, C/C++, HTML, CSS, JSON, Markdown, YAML, TOML, shell scripts such as `setup.sh`, SQL, and files such as `Dockerfile`. Syntax colors, indentation, and bracket matching work offline. Text files with unrecognized names open as plain text.

Press ⇧⌘V to preview unsaved Markdown. Open PNG, JPEG, GIF and WebP up to 8 MiB or preview simple static SVG up to 256 KiB. Pictures are limited to 8,192 pixels per side and 16,777,216 pixels per image. If an SVG cannot be drawn, choose **Source** to see its text. The [user guide](docs/guide.en.md#preview-markdown-and-images) covers embedded images and animation limits.

After an unexpected quit, open **Editing drafts** to compare a recovered draft with the file on disk. Choose **Continue editing** to reopen the draft, then save to apply it. If Mossband cannot confirm the save, it tries to keep the draft and tells you what happened. **Recovery history** holds earlier file versions. Read the [recovery steps](docs/guide.en.md#edit-files-and-recover-work) before discarding a draft or replacing a file.

<p align="center">
  <img src="docs/assets/readme/en/draft.webp" alt="The draft comparison shows the file on disk and the recovered edit side by side, with a Continue editing button" width="960" />
</p>

### Preview and save diagnostics

Open **About** (ⓘ) to see what Mossband stores on your Mac and to read its open-source notices. **Save diagnostics** previews the JSON before you choose where to save it. It includes versions, counts, elapsed times, and error codes.

<p align="center">
  <img src="docs/assets/readme/en/diagnostics.webp" alt="The diagnostics preview shows versions and timing data above a button for choosing where to save the JSON" width="640" />
</p>

## Privacy

On macOS and Windows, Mossband checks the public GitHub release listing shortly after startup and at most once a day while it stays open. The request sends no user identifier or project information. Turn automatic checks off in **Forest settings**. Mossband contacts GitHub for the signed archive when you choose **Update**.

Mossband keeps project names and paths, repository and conversation identifiers, editing drafts and recovery copies, forest news, and preferences on your computer. Records for recovering commits, pulls, and pushes can include commit messages, patches, hook output, destinations, and commit IDs. Pull recovery can leave copies of files and the index inside the repository’s Git administration directory. WebKit stores your appearance and sound preferences, change notes that can include selected code, commit message drafts, and Git operation status. **About** describes local storage. Mossband has no automatic usage reporting or diagnostics upload.

Mossband saves first tasks locally in `assignments`. It removes the saved text for an attempt after confirming receipt by the selected tool. Task text may appear in the process list. Leave out secrets. The app also records tool choices in `worktree-agents.json` and Claude Code conversation IDs in `claude-conversations.json`.

Each CLI handles its own requests and history. Depending on its settings, it may send prompts and code to its provider. Trusted Codex hooks and Claude Code session hooks pass activity and conversation identifiers to Mossband through local sockets. Checking, pulling, or pushing contacts the configured Git remote. Pulling downloads remote commits and pushing sends the selected commits. Git can use configured credentials and hooks. Opening a pull request page or choosing **See releases** hands the URL to your browser. Optional notifications go to macOS and show the number of waiting residents.

## Build from source

You’ll need macOS 14 or newer, Apple’s Command Line Tools (`xcode-select --install`), [Node.js](https://nodejs.org/) 24, and [Rust](https://www.rust-lang.org/tools/install).

```sh
git clone https://github.com/petercorders/MossBand.git
cd MossBand
npm ci
npm run tauri -- build --bundles app --no-sign
open "${CARGO_TARGET_DIR:-src-tauri/target}/release/bundle/macos/Mossband.app"
```

On Ubuntu 24.04, use Node.js 24, Rust, and the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux). Build the AppImage and deb with:

```sh
npm ci
npm run tauri -- build --bundles appimage,deb -- --locked
```

Run the executable AppImage from `src-tauri/target/release/bundle/appimage`, or install the deb from the neighboring `deb` folder with Apt. For Intel macOS, use `bash scripts/release/macos.sh adhoc x86_64` with an installed Intel Rust target.

## Your first resident

1. Click **Choose folder…** on the setup card or **Add folder** at the top. Choose a folder you work in. Git is optional.
2. In the session panel, enter a task if you have one, choose your tool and start. To open the panel from the forest, select a workspace under **Not started**, then choose **Open session**.
3. If Codex shows **Hooks need review**, review the five Mossband hooks. They tell Mossband the kind of activity and which conversation is active without sending prompts, commands, or file names. You can run Codex without trusting the hooks. Work updates, resting between replies, and resuming that conversation rely on them.

Press <kbd>⌘1</kbd> to go back to the forest or <kbd>⌘2</kbd> to open the selected resident’s session. The **Larger text** button (Aa) enlarges the interface, and **Pause motion** (❚❚) stops forest movement. Choose English or Korean from **Mossband › Language** in the menu bar.

Before removing a finished workspace, review any commits found only in that worktree’s refs or reflogs. Create branches at the commits you want to keep. Removal requires a fresh confirmation if the list changes. If `projects.json` is missing and the latest usable backup contains projects, **Check backup…** offers to restore it. When a second Mossband process starts during a quit request, it waits for the decision. If the decision is still pending after 15 seconds, Mossband cancels that quit request and brings the existing window forward.

## Development

```sh
npm ci
npm run tauri dev
```

Development and installed builds share app data. Read the [contribution guide](.github/CONTRIBUTING.md) before opening a pull request. Run these checks from the repository root.

```sh
npm run build
node --test tests/*.test.mjs
node tests/e2e/run.mjs --check-shards
(
  export CODEX_HOME="$(mktemp -d)" GIT_CONFIG_GLOBAL=/dev/null
  cargo test --locked --manifest-path src-tauri/Cargo.toml
)
```

See the [development guide](docs/development.md) for screen tests and performance measurements. Report [security concerns privately](.github/SECURITY.md). Share bugs or ideas on [GitHub Issues](https://github.com/petercorders/MossBand/issues).

Mossband is built with [Tauri](https://tauri.app/), [Three.js](https://threejs.org/), [xterm.js](https://xtermjs.org/), and [CodeMirror](https://codemirror.net/).

## License

Mossband is licensed under the [MIT License](LICENSE). Read third-party notices in **About → Open-source notices**.
