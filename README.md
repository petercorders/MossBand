<h1 align="center">
  <img src="src-tauri/icons/icon.png" alt="" width="72" valign="middle" /> Mossband
</h1>

<h2 align="center">A little forest where your Codex sessions live</h2>

<p align="center">
  Run Codex across Git worktrees. Each session has a resident that works, rests, or waits for you.
</p>

<p align="center">
  <a href="#download-and-install">Download and install</a> · <a href="docs/guide.md">User guide (Korean)</a> · <a href="docs/readme/README.ko.md">한국어</a>
</p>

<p align="center">
  <img src="docs/assets/readme/en/hero.webp" alt="Codex residents at several worksites by a creek in daylight. One raises a hand beneath a Needs approval nameplate. Your own resident, in a straw hat, rests on a log bench." width="960" />
</p>

Mossband is free and open source. You can build it from source today and use it in English or Korean. These screenshots show Mossband running with sample projects.

## Download and install

The first downloadable build is pending. When it ships, look for the macOS ZIP and its SHA-256 checksum on [GitHub Releases](https://github.com/petercorders/MossBand/releases). Unzip it, move **Mossband.app** into **Applications**, then open it. Run `shasum -a 256 -c <checksum-file>` alongside the ZIP to verify the download.

The release targets macOS 14 or newer on Apple Silicon. Intel build and runtime verification are pending. Install Apple’s Command Line Tools (`xcode-select --install`) for Git. To start sessions, install [Codex CLI](https://developers.openai.com/codex/cli) or [Claude Code](https://code.claude.com/docs/en/setup). Sign in through the CLI you use.

If you used the earlier development app, quit it before opening the release. Mossband copies supported records and WebKit storage when the corresponding new store has no data. Keep the old data folder while you still use any worktree it contains. macOS manages notification permission separately for the release.

To remove Mossband, quit it and move **Mossband.app** to the Trash. To remove settings and local records, check `~/Library/Application Support/io.github.petercorders.mossband` and `~/Library/WebKit/io.github.petercorders.mossband`. Move or finish any Git worktrees and save drafts before removing the data folder. Earlier copies may live under `local.agentoffice.desktop`. Codex history is managed separately by Codex.

## Life in the forest

Open the **Forest notebook** below the forest or press **⌘4** to revisit fish you caught and wildlife you met. The notebook keeps your first discoveries on this Mac.

### One resident per session

Start Codex in a worktree and a resident moves in under its nameplate. Up to four residents share a worksite. They might chop wood, carry logs, water flowers, fish, pick berries, or stir the pot over the campfire. When Codex finishes a reply, the resident can sit or take a walk.

### A forest that follows your clock

The light changes through morning, day, evening, and night. Lanterns come on as it gets dark. Choose **Always show daylight** (☀) below the forest to keep the daytime light. Mossband remembers your choice.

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

When Codex signals that it’s waiting for approval or an answer, its resident turns to you and waves. Answer in the session to clear the wait.

Not now? Lower the hand for ten minutes from the speech bubble. Mossband never answers for you.

When Mossband is in the background, its Dock badge counts residents waiting for you. Optional macOS notifications are off by default. Open **About → Notification settings** to manage them. The Dock badge works in unsigned builds. macOS notifications require a signed build.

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

You live in the forest too: look for the straw hat, the backpack, and the word **You**. Click the ground or use the arrow keys to walk, and the view follows. Next to a resident, press <kbd>↵</kbd> to open their speech bubble: they look at you, nod, and go on with their work. At a log bench, on the bank of the creek, or by the flowers along the path, <kbd>↵</kbd> or a click lets you sit down, fish, or water them. You never take a place at a worksite, and you step aside for anyone on their way to work.

## Work alongside the forest

### Open a session

Open the worktree's session panel to start Codex. If Claude Code is installed, choose it under **Session tool**. Mossband remembers the choice per worktree. After Mossband sees a completed Claude Code response, **Resume conversation** opens a copy of that worktree's conversation. You can also choose **Start new**. Session-only hooks let the resident work, raise a hand for input, and rest after a response. If the hooks are disabled or their signals cannot be confirmed, activity is shown as unavailable. Use **Assign to Claude Code** in the session panel to send a reviewed first task to a new or resumed conversation. Mossband keeps the task available for recovery until it confirms receipt. Process arguments can be visible to other processes of the same user. Send later requests and change notes through the terminal. The session continues when you close the panel, and Mossband keeps its final output when it ends.

For Codex, if Mossband can identify the previous conversation for that worktree, choose **Resume conversation** or **Start new**. Resuming a long conversation can use more of your Codex plan.

<p align="center">
  <img src="docs/assets/readme/en/resume.webp" alt="The session panel offers Resume conversation and Start new after Codex exits" width="560" />
</p>

### Find or create a worktree

Press <kbd>⌘F</kbd> or click the magnifying glass to search by name, branch, or project. The results include worktrees where Codex hasn’t started. To create one, choose **Add a spot** in the forest or **New worktree** in a session. Enter a branch name and confirm its starting branch and commit.

When both Codex and Claude Code are ready, **Session tool** defaults to Codex and lets you choose Claude Code. With one ready tool, Mossband selects it for you. Mossband saves the choice for the new worktree even when you leave **Task** empty.

Add a first task to open the selected tool as soon as the worktree and its choice are saved. If startup fails, open the new spot’s session panel to load the saved text for that tool. If Mossband cannot confirm creation or delivery, check the spots and **Saved tasks** in **Information** before trying again.

In a crowded or narrow window, selected, focused, and waiting residents get priority for nameplates. Hover or use the keyboard to read a shortened name in full. The number beside the magnifying glass shows how many nameplates are hidden. Search still finds them by their full names.

<p align="center">
  <img src="docs/assets/readme/en/search.webp" alt="The worktree search in a narrow window includes a worktree marked Not started" width="640" />
</p>

### Review changes, edit files, and recover drafts

Open **Changes** in a resident’s session to see changed files, line counts, and the surrounding lines. Switch from **Uncommitted** to **All changes** when Mossband can verify where the branch was created. Select **Open in editor** to edit an available file.

Select a changed line, or hold Shift to select a range in the same block. Choose **Note on selected lines** or **Note on file**. **Review and send notes** lets you edit the combined message and send it to that resident when Codex has a verified empty composer. You can also copy the message. Notes stay on this device, and a changed location keeps its original code.

Use **Prepare commit…** under **Uncommitted** to choose whole files, write a message, and review the branch and patches before committing locally. Mossband checks that the chosen files still match the review and preserves staged changes in other files. Reopen the commit panel to check the result if the window closed during a commit.

Choose **Check remote** in Changes or **Push…** after a commit to see which commits would go to the remote branch. Review the destination and confirm the push. Git runs the repository’s pre-push hook and uses your credential helper or SSH agent. After pushing to GitHub, open the comparison and pull request page in your browser.

Open **Edit files** for quick edits in a worktree. Mossband warns you if the file changes on disk while you’re editing.

The editor recognizes JavaScript, TypeScript, Rust, Python, Go, Java, Kotlin, Swift, C/C++, HTML, CSS, JSON, Markdown, YAML, TOML, shell scripts such as `setup.sh`, SQL, and files such as `Dockerfile`. Syntax colors, indentation, and bracket matching work offline. Files with unrecognized names open as plain text.

After an unexpected quit, open **Editing drafts** to compare a recovered draft with the file on disk. Choose **Continue editing** to reopen the draft, then save to apply it. If Mossband cannot confirm the save, it tries to keep the draft and tells you what happened.

<p align="center">
  <img src="docs/assets/readme/en/draft.webp" alt="The draft comparison shows the file on disk and the recovered edit side by side, with a Continue editing button" width="960" />
</p>

### Preview and save diagnostics

Open **About** (ⓘ) to see what Mossband stores on your Mac and to read its open-source notices. **Save diagnostics** previews the JSON before you choose where to save it. It includes versions, counts, elapsed times, and error codes.

<p align="center">
  <img src="docs/assets/readme/en/diagnostics.webp" alt="The diagnostics preview shows versions and timing data above a button for choosing where to save the JSON" width="640" />
</p>

## Privacy

Mossband keeps project names and paths, repository and conversation identifiers, editing drafts and recovery copies, forest news, and preferences on your Mac. Records for recovering commits, pulls, and pushes can include commit messages, patches, hook output, destinations, and commit IDs. Pull recovery can leave copies of files and the index inside the repository’s Git administration directory. WebKit stores your appearance and sound preferences, change notes that can include selected code, commit message drafts, and Git operation status. **About** lists the records. Mossband has no automatic usage reporting or diagnostics upload.

Mossband keeps confirmed task text in its app data on this Mac (`assignments`) and deletes its copy once it confirms that Codex received the task. The text may appear in the Mac’s process list while Codex runs.

Codex handles its own requests and conversation history. Depending on your Codex setup, prompts and code may be sent to its model provider. Trusted Codex hooks pass activity information and conversation identifiers to Mossband through a local socket. Checking, pulling, or pushing contacts the configured Git remote. Pulling downloads remote commits and pushing sends the selected commits. Git can use configured credentials and hooks. Opening the pull request page hands the URL to your browser. Optional notifications go to macOS and show the number of waiting residents.

## Build from source

You’ll need macOS 14 or newer, Apple’s Command Line Tools (`xcode-select --install`), [Node.js](https://nodejs.org/) 22.12 or later, and [Rust](https://www.rust-lang.org/tools/install).

```sh
git clone https://github.com/petercorders/MossBand.git
cd MossBand
npm ci
npm run tauri build -- --bundles app --no-sign
open src-tauri/target/release/bundle/macos/Mossband.app
```

## Your first resident

1. Click **Add a Git project** on the setup card or **Add project** at the top. Choose the top folder of a Git repository.
2. Select a worktree under **Not started**, then choose **Open session** and **Start Codex**.
3. If Codex shows **Hooks need review**, review the five Mossband hooks. They tell Mossband the kind of activity and which conversation is active without sending prompts, commands, or file names. You can run Codex without trusting the hooks. Work updates, resting between replies, and resuming that conversation rely on them.

Press <kbd>⌘1</kbd> to go back to the forest or <kbd>⌘2</kbd> to open the selected resident’s session. The **Larger text** button (Aa) enlarges the interface, and **Pause motion** (❚❚) stops forest movement. Choose English or Korean from **Mossband › Language** in the menu bar.

Before removing a finished worktree, review any commits found only in that worktree’s HEAD reflog. Create branches at the commits you want to keep. Removal requires a fresh confirmation if the list changes. If `projects.json` is missing and the latest usable backup contains projects, **Check backup…** offers to restore it. When a second Mossband process starts during a quit request, it waits for the decision. If the decision is still pending after 15 seconds, Mossband cancels that quit request and brings the existing window forward.

## Development

```sh
npm ci
npm run tauri dev
```

Run the quick checks before sending a change.

```sh
npm run build
node --test tests/*.test.mjs
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

See the [development guide (Korean)](docs/development.md) for screen tests and performance measurements. Report bugs or ideas on [GitHub Issues](https://github.com/petercorders/MossBand/issues).

Mossband is built with [Tauri](https://tauri.app/), [Three.js](https://threejs.org/), [xterm.js](https://xtermjs.org/), and [CodeMirror](https://codemirror.net/).

## License

Mossband is licensed under the [MIT License](LICENSE). Read third-party notices in **About → Open-source notices**.
