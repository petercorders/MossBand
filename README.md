<h1 align="center">
  <img src="src-tauri/icons/icon.png" alt="" width="72" valign="middle" /> Mossband
</h1>

<p align="center">
  <img src="https://img.shields.io/badge/status-early%20development-C98A3A?style=flat" alt="Status: early development" />
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-254B3C?style=flat" alt="Runs on macOS with Apple Silicon" />
  <img src="https://img.shields.io/badge/Codex%20CLI-0.180.0-4E8A7F?style=flat" alt="Checked with Codex CLI 0.180.0" />
  <img src="https://img.shields.io/badge/Tauri-2-657296?style=flat" alt="Built with Tauri 2" />
</p>

<p align="center">
  <sub>English · <a href="docs/readme/README.ko.md">한국어</a></sub>
</p>

<h2 align="center">A little forest where your Codex sessions live</h2>

<p align="center">
  Run Codex in several Git worktrees at once and see how they are all doing at a glance.<br />
  Every session is a resident of the forest. When one needs you, it raises a hand.
</p>

<h3 align="center"><a href="#build-from-source">Build from source</a> &nbsp;·&nbsp; <a href="docs/guide.md">User guide (Korean)</a></h3>

<p align="center">
  <img src="docs/assets/readme/en/hero.webp" alt="The Mossband window: residents chopping and carrying wood beside a creek, each under a sign with the name of its worktree. One faces the viewer with a raised hand and a mark that says approval needed." width="960" />
</p>

> [!NOTE]
> Mossband is an early version in active development. There is no download yet, so you build it from source. The app speaks English and Korean. The screenshots show the real interface with sample projects.

## Life in the forest

<table>
<tr>
<td width="50%" valign="middle">

### One resident per session

Start Codex in a worktree and a resident moves in, with a sign that carries the worktree's name. Up to four share a worksite, where they chop wood, carry it, water the flowers, or fish along the creek. When a site is full, the next one opens nearby. A worktree keeps its place and activity when you reopen the app.

The chores are just for charm. The signs, marks and speech bubbles show what the session is really doing.

</td>
<td width="50%">
  <img src="docs/assets/readme/en/worksite.webp" alt="Four residents watering a round flower bed, each under a sign with a worktree name" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### A raised hand when you are needed

When Codex stops for an approval or a question, its resident turns to you and waves. Answer in the session and they go back to work.

Not now? Lower the hand for ten minutes from the speech bubble. Mossband never answers for you.

The Dock badge counts residents who need you while Mossband is in the background. The Dock badge works in unsigned builds. macOS notifications are unavailable in those builds. Open **About → Notification settings** to manage the badge and pause alerts outside the forest.

</td>
<td width="50%">
  <picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/en/raise-hand-still.webp" /><img src="docs/assets/readme/en/raise-hand.webp" alt="A resident stops chopping wood, turns around and waves under a mark that says approval needed, then goes back to work" width="100%" /></picture>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### See who has waited longest

**Needs you** counts everyone who is waiting. Open it for their names, reasons and waiting times, longest first, then pick one to go straight to that resident. In a narrow window with a session open, the list has its own space beside the forest.

</td>
<td width="50%">
  <img src="docs/assets/readme/en/waiting-list.webp" alt="A list of three waiting residents with the reason and waiting time of each, next to the forest" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### The real Codex, beside the forest

Open a session and the Codex CLI runs in a terminal on the right, with your own sign-in, sandbox and approval settings. Close the panel and the session keeps going.

</td>
<td width="50%">
  <img src="docs/assets/readme/en/terminal.webp" alt="The forest on the left with a waiting resident, and on the right a Codex terminal asking whether to run npm install" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### A well-earned rest

When Codex finishes its answer, the resident takes a seat on a log bench by the worksite or under a tree, or goes for a stroll and pauses to look at the flowers or the creek. Neighbors who stop nearby may turn to face each other for a moment. Send the next request and they walk back to work.

Sometimes a butterfly visits the flowers or a fish makes a small ring in the creek. These movements pause when a resident in view needs you.

</td>
<td width="50%">
  <img src="docs/assets/readme/en/resting.webp" alt="Two residents sitting on a log bench and one walking past it, along the path by the creek" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### A new worktree in one step

Type a branch name and confirm the starting branch and commit. If the starting point changes, Mossband asks you to confirm it again. The new Git worktree waits in the **Not started** row until you start Codex there.

</td>
<td width="50%">
  <img src="docs/assets/readme/en/new-worktree.webp" alt="The dialog for a new worktree with the branch name daily-note, above a row of worktrees that have not started" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Small edits without leaving

Browse a worktree's files and fix a line yourself. If the file changed on disk in the meantime, Mossband tells you. Recovery history keeps replaced versions privately, including when you save on another volume that supports atomic file exchange. Mossband stages cross-volume saves outside the files Git can track. Recovery history shows additional changes, copies with damaged records, and recent copies removed by the retention limits. If the project list is damaged, you can still open drafts and recovery history. Registering a project again preserves the old list. If Mossband cannot save the latest conversation ID, it retries when you reopen the worktree and leaves the previous conversation unavailable in the meantime. When a save cannot be confirmed on disk, Mossband keeps the edit as a draft and reports any draft cleanup that needs attention.

After an unexpected quit, open **Editing drafts** to compare unsaved changes with the file on disk. You can continue editing the draft or discard it. The file changes when you save.

Files with mixed line endings open read-only. The file list tells you when a folder search covers only part of the folder.

</td>
<td width="50%">
  <img src="docs/assets/readme/en/editor.webp" alt="The file editor with a list of files on the left and TypeScript code with an unsaved change on the right" width="100%" />
</td>
</tr>
</table>

## Build from source

You need:

- A Mac with Apple Silicon. Mossband has not been tested on Intel Macs, and it does not run on Windows or Linux.
- Apple's Command Line Tools, which include Git: `xcode-select --install`
- [Node.js](https://nodejs.org/) 22.12 or newer, and [Rust](https://www.rust-lang.org/tools/install)
- [Codex CLI](https://developers.openai.com/codex/cli), signed in: `npm install -g @openai/codex`

```sh
git clone https://github.com/petercorders/MossBand.git
cd MossBand
npm ci
npm run tauri build -- --bundles app --no-sign
open src-tauri/target/release/bundle/macos/Mossband.app
```

## Your first resident

1. Mossband checks that Git and Codex are ready. Press **Add a Git project** and choose the top folder of a repository.
2. Pick a worktree in the **Not started** row, then **Open session** and **Start Codex**.
3. The first time, Codex shows **Hooks need review**. Mossband adds five hooks to the sessions it starts, so that a bubble can say "editing files" or "running tests". They pass on only the kind of activity and which conversation it is, never your prompts, commands or file names. If you do not trust them, sessions and raised hands still work, but bubbles cannot say what Codex is doing, residents only rest once their session ends, and Mossband cannot resume the conversation later.

Good to know:

- Each worktree runs one Codex session at a time. Mossband itself also runs once: opening it again brings the window you have to the front.
- If Git keeps its data separately and Mossband cannot find the primary checkout from a linked worktree, register the primary checkout's top-level folder.
- Mossband asks before quitting with a running session, including when you quit from the Dock. Once quitting is approved, no new session starts. Your files and branches stay.
- If Mossband knows your last conversation, you can choose **Resume conversation** or **Start new**. Resuming a long conversation may use more of your Codex plan. Mossband remembers the conversation id for that worktree and resumes the main conversation after a `/side` question. When Codex exits, Mossband checks for its final conversation record before showing those choices.
- When Codex ends, the terminal shows its last output before offering to start again. If another process keeps the old terminal open, Mossband reads its output for at most half a second after noticing the exit.
- Screen readers can read the terminal output, including the text around a Codex approval prompt.
- If a worktree reappears in the list, Mossband reconnects its terminal.
- Removing a project from the list clears its ended terminal sessions. The repository and resumable Codex conversations stay.
- Mossband does not edit your Codex configuration files.
- Mossband follows the language of macOS: Korean, or English for every other language. To choose one yourself, open **Mossband › Language** in the menu bar. Sessions and unsaved edits stay as they are.

### Keyboard

| Keys | What they do |
| --- | --- |
| <kbd>Tab</kbd>, <kbd>Enter</kbd> | Move between signs and residents, and select one |
| <kbd>⌘1</kbd> | Go from a session back to its resident |
| <kbd>⌘2</kbd> | Go to the session of the selected resident |
| <kbd>⌘F</kbd> | Find a resident or worktree by name, branch, or project. Use the arrow keys and Enter to select one |
| <kbd>Esc</kbd> | Close search, the bubble, or the list. Inside the terminal it goes to Codex |
| <kbd>⌘S</kbd> | Save the open file in the editor |

The button with two bars below the forest stops all movement. Mossband also follows the Reduce Motion setting of macOS.
The forest's light follows your Mac's clock. The creek reflects the dusk sky in patches, and lanterns come on one by one around the shelter, bridge, path and worksite. On quiet nights you may see a firefly. Choose **Always show daylight** (☀) below the forest to keep it in daylight. Mossband remembers your choice.
The magnifying glass next to the worktree picker also opens search. Results include worktrees you have yet to start.

### Display

The **Larger text** button (Aa) enlarges text in the forest, terminal, and editor. Mossband remembers your choice and follows the Increase Contrast and Reduce Transparency settings in macOS.

When the forest gets crowded, selected, focused and waiting residents get room for their nameplates first. A line points back to a spot when its nameplate moves up. Nameplates keep the part that distinguishes similar names. Hover, focus or select a nameplate to read the full name. Search shows how many nameplates are hidden and finds any resident by their full name.

### About and diagnostics

Open **About** (ⓘ) to see what Mossband stores on this Mac and read the open-source notices. **Save diagnostics** shows the JSON before you choose where to save it. The report contains versions, counts, elapsed times, and error codes. Mossband does not send it anywhere. Codex is an OpenAI product that manages its own communications separately.

## Development

```sh
npm ci
npm run tauri dev
```

Before sending a change, run the quick checks:

```sh
npm run build
node --test tests/*.test.mjs
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

The [development guide](docs/development.md) (in Korean) covers the screen tests, the performance measurements and the rest. Found a bug or have an idea? [Open an issue](https://github.com/petercorders/MossBand/issues).

Mossband is built with [Tauri](https://tauri.app/), [Three.js](https://threejs.org/), [xterm.js](https://xtermjs.org/) and [CodeMirror](https://codemirror.net/).

## License

No license has been chosen yet.
