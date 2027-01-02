# Using Mossband

[한국어 사용 안내](guide.md) · [README](../README.md) · [Build and test](development.md)

Mossband lets you open agents and terminals in a workspace. A workspace can be any supported working folder. In the forest, each session has its own resident. You can work directly in the session panel without walking through the forest.

- [Start a session](#start-a-session)
- [Update Mossband](#update-mossband)
- [Give a resident a task](#give-a-resident-a-task)
- [Create a workspace by name](#create-a-workspace-by-name)
- [Return to a conversation](#return-to-a-conversation)
- [Find out who needs you](#find-out-who-needs-you)
- [Review changes and send notes](#review-changes-and-send-notes)
- [Edit files and recover work](#edit-files-and-recover-work)
- [Commit and sync a branch](#commit-and-sync-a-branch)
- [Remove a workspace or project](#remove-a-workspace-or-project)
- [Explore and adjust the forest](#explore-and-adjust-the-forest)
- [Restore a project list or save diagnostics](#restore-a-project-list-or-save-diagnostics)

## Update Mossband

On macOS, install the first release with in-app updates manually if you are using 0.1.0. In an installed build with updates enabled, a quiet notice appears at the foot of the forest when a newer release is available. Choose **View update** to read what changed. You can also choose **Check for updates** in the Mossband menu or **About**.

Choose **Update** to download and verify the archive. You can cancel during the download. When it is ready, choose **Install and restart** or **Install when I quit**. Mossband asks about unsaved edits and running sessions through the usual quit flow. If you stay, your sessions continue. Installation needs space on the app’s volume and a writable app folder. If you opened Mossband from a disk image, drag it to Applications and open that copy.

On Windows 10 and 11, updates work the same way. Mossband does not install one while it is committing, pushing or pulling; try again when the work is done. Only a copy put there by the installer can update itself.

On Ubuntu, choose **See releases** in **About** and update manually by replacing the AppImage or installing the new deb with Apt.

On macOS and Windows, automatic checks read the public GitHub release listing shortly after opening the app, then at most once a day while it stays open. They send no user identifier or project information. Turn them off in **Forest settings** and continue checking manually when you choose.

## Start a session

1. Find Mossband on the [download page](https://mossband.petercoders.com/download/) or [GitHub Releases](https://github.com/petercorders/MossBand/releases), or [build it from source](../README.md#build-from-source). On macOS 14 or later, pick the `macos-arm64.zip` for Apple Silicon or the `macos-x86_64.zip` for Intel. Open the ZIP and move **Mossband.app** to **Applications**. On Windows 10 or 11, run `windows-x64-setup.exe`, or `windows-arm64-setup.exe` on an ARM64 PC. The installer has no Windows code-signing certificate yet, so if **Windows protected your PC** appears, choose **More info**, then **Run anyway**. You can first compare `Get-FileHash` of the file in PowerShell with its `.sha256` file. Git features need [Git for Windows](https://gitforwindows.org/). On Ubuntu 24.04 x86-64, make the `linux-x86_64.AppImage` executable and run it, or install the `linux-x86_64.deb` using `sudo apt install ./Mossband-X.Y.Z-linux-x86_64.deb`.

   On a Mac you can install with [Homebrew](https://brew.sh) instead:

   ```sh
   brew tap petercorders/mossband https://github.com/petercorders/MossBand && brew install --cask petercorders/mossband/mossband
   ```

2. Install [Codex CLI](https://developers.openai.com/codex/cli) or [Claude Code](https://code.claude.com/docs/en/setup) to run a session. Sign in through your chosen tool. **Check again** on the first screen checks the installed tools. Coming back from Terminal also refreshes the card.
3. Choose **Choose folder…** on the first screen or **Add folder** at the top. Pick a folder you own. You can browse and edit its files before starting a session.
4. In the session panel, write a task if you have one, choose the tool and start. Mossband remembers the tool for that session. To open the panel from the forest, choose a workspace under **Not started**, then **Open session** in its speech bubble. You can use Tab and Return.

A workspace is a folder. Git is optional. To create Git-backed workspaces and review changes for a folder, install Git and run `git init` in that folder in Terminal. Mossband picks up an ordinary repository on refresh. The same workspace keeps its sessions, drafts and conversation links. If the repository is removed, the workspace still opens as a folder. To add an existing Git repository with linked worktrees or separate metadata, choose the top of a checkout.

Use a specific working folder. Mossband refuses your home, disk roots and protected folders. A symbolic link chooses the folder it points to. Folders on other volumes work when the filesystem provides their creation time. A missing folder stays on the list and reappears when the original folder returns. To work in a replacement, add it again. A plain folder can't overlap a registered workspace. Choose a Git checkout's top folder to work in one of its ordinary subfolders.

File and content search in a plain folder skip symbolic links, protected files, nested repositories, and common build directories. The search has time, depth, and size limits.

If the app cannot find a tool, check where the executable is installed. A desktop launcher may give the app a different PATH from your shell. Mossband searches absolute PATH entries and common locations including `~/.local/bin`, `~/.volta/bin`, and `/usr/local/bin`. It also checks `/opt/homebrew/bin` on macOS. It also checks `~/.codex/bin` for Codex. When Codex is ready, the setup card hides a missing Claude Code installation.

On Linux, use Ctrl in place of ⌘ in the app. Press Ctrl+Shift+F to find terminal output. Plain Ctrl chords go to the session while terminal input has focus. Use the session panel controls to move focus back to the forest.

On Windows, press Ctrl where this guide writes ⌘, Alt for ⌥, and Shift for ⇧. Find output is Ctrl+Shift+F and **Open path…** is Ctrl+Shift+O. While the terminal has focus, Ctrl keys go to the session, so click the forest to return to it. Ctrl+C copies selected terminal text and otherwise interrupts; Ctrl+V pastes.

Windows has limits for now. Mossband does not make signed commits, and refuses network folders, whole drives and repositories with `core.filemode=true`. It was tested on Windows 11 and Windows Server with a stand-in agent, not yet with real Codex or Claude Code sessions.

### Switch between sessions

You can run several agents and terminals in the same workspace. Choose **Add session** in the session panel and pick a tool. Switch using the tabs or choose a resident in the forest. Each session has its own resident, who looks older the longer the conversation has run: greying after 4 hours, with grey hair from a day and white hair and a slight stoop from 3 days. The more tokens the conversation has used, the broader, more muscular and taller the resident gets, little by little from 300,000 tokens to 30 million. To name a session, double-click its tab, or press F2 on the tab or the **✎** button; its resident shows the name too. An empty name brings back the automatic one. To end a session from its terminal, enter `/quit` in Codex, `/exit` in Claude Code, or `exit` in a shell.

| To do this | In the forest or session panel |
| --- | --- |
| Find a workspace, including one where no session has started | Use the magnifying glass or ⌘F in the forest. Type part of a name, branch or project. Use ↑, ↓ and Return. |
| Go from the terminal to the forest | Press ⌘1. The panel stays open. |
| Open the focused workspace’s session | Press ⌘2 or choose **Open session** in its bubble. |
| Go to who has waited longest | Press ⌘J anywhere, and again for the next one. It is the same as picking a name in **Needs you**; Return then opens that session. Mossband says so when nobody is waiting. |
| Find terminal output | Press ⌘F in the session panel. Use Enter or Shift+Enter to move between matches, and Escape to return to your previous scroll position. You can also search a finished session. |
| Open files and links | Hover over a path or a web link to see its destination, then ⌘-click. To use the keyboard, copy a path from the output, choose **Open path…** (⌘⇧O), paste it and press Enter. Paths start at the workspace and can include a line and column, such as `src/main.ts:12:5`. |
| Read output with a screen reader | Find **Terminal output**. Tab and Escape in the terminal go to the CLI. |
| Hide the panel | Choose **Close session panel**. Reopen it to return to the same terminal. |

Closing the panel or hiding the window leaves the process running. If unread output exceeds 16 MiB per session, Mossband can skip older output and tells you in the panel. After the process exits you can still read the final screen. Save anything you need before quitting.

Quit from the app menu to end your sessions. If asked about unsaved edits, review the listed files. Choose **Keep draft and quit** to keep those edits without saving them to the workspace. Then confirm **End sessions and quit** if prompted. Opening another copy of the app normally brings the existing window forward. After a restart, workspaces are back under **Not started**. Starting a session brings its resident back to its seat.

## Give a resident a task

Before starting, put your first request in **Task**. For example, “Find where the date is formatted and explain the current behavior. Leave the files unchanged.” Check the workspace and tool before choosing a button.

| Tool | New conversation | Previous conversation, when available |
| --- | --- | --- |
| Codex | **Assign in a new conversation** | **Resume and assign task** |
| Claude Code | **Assign to Claude Code** | **Resume and assign to Claude Code** |

Use up to 32 KiB of UTF-8 text. A Codex task cannot start with `!`. A Claude Code task cannot start with `/` even after leading spaces. Send follow-up requests in the terminal.

**Leave secrets out of the task.** The CLI receives it as a launch argument. Other processes running as your user may see it. The bubble can show up to 120 characters of the first nonblank line. A summary alone does not prove delivery.

### Recover a task without sending it twice

Mossband saves the text on this Mac when you assign it. Closing the panel before assigning can clear what you typed. After it confirms receipt, it removes the saved text for that attempt and retains the attempt ID. Receipt only means the tool received the request. Check the terminal for the result.

- **The launch failed.** Open the workspace, select the same tool and choose **Load saved text**. Read it before submitting again.
- **Delivery is uncertain.** Check the terminal and the conversation first. A trust prompt or missing hook may delay or prevent confirmation. For Claude Code, Mossband looks for a matching first prompt followed by a tool call from the main session or a final response for that same prompt. If the task already arrived, avoid resending it. Use **Review text before retrying** when offered.
- **The app closed during creation.** Check the workspace list and **About → Saved tasks**. Copy the text if the app could not associate it with a workspace. Some messages call **About** “Information.” Use **Delete saved text** when you no longer need the local copy.

## Create a workspace by name

1. Choose **New workspace** in the forest or in a session panel.
2. In a Git project, enter a workspace name. Mossband suggests a unique branch and folder name. Open **Details** to change the branch or check the starting commit. If the starting point changes, review it again. From a plain folder, choose another folder for the new workspace.
3. With both tools ready, **Session tool** defaults to Codex. Leave **Task** blank and choose **Create** to save the choice and add the workspace under **Not started**. Enter a first request to create the workspace and start the chosen tool with that task.

If the tool fails to start or the app closes during creation, check the workspace list and **About → Saved tasks** before retrying. If Git reports a partial result, check `git worktree list` and the branch in Terminal.

## Return to a conversation

Open the same workspace and select the same tool. When Mossband has a usable record, choose **Resume conversation** or **Start new**. A failed resume leaves the CLI’s explanation in the terminal. You decide whether to start a new conversation.

**Codex.** If Codex shows **Hooks need review**, review the five Mossband commands ending in `--codex-hook`. Trust them only if you recognize them. These hooks run for the session alongside your own hooks. They let Mossband identify the main conversation and show activity. You can keep using the terminal without them. Without a verified conversation, Mossband cannot offer that session for resume.

![A finished Codex session offers Resume conversation and Start new.](assets/readme/en/resume.webp)

A side question in `/side` leaves the main conversation as the resume target. After an unexpected quit, the saved ID may be older than the last conversation. Check the conversation in the terminal. If another Codex process is using it, finish there first. Resuming a long conversation can use more of your plan.

**Claude Code.** Mossband remembers a conversation after it sees a final response and its matching completion signal. It tracks conversations it can verify for this checkout. Resume opens a **copy** with a new ID. You can also assign a first task to that copy. If you exit before a completed reply, the last saved conversation may still be the previous one. Missing or disabled session hooks can leave activity unavailable, tasks unconfirmed and no new conversation to resume.

Claude Code integration was checked only with **2.1.358** in an isolated setup. No real account session was tested. Other versions and managed settings may give different signals.

## Find out who needs you

Open **Needs you** to see waiting residents, longest wait first. Choose a name to jump to its bubble, then **Open session** to respond. From the button, press ↓ to open the list. Use ↑, ↓, Home, End and Return to choose. Escape closes the list.

- **Lower for 10 min** hides a hand and pauses outside alerts for that wait. The resident stays on the list. If the hand goes up again, **Keep lowered** lasts until that wait ends. A new request can raise the hand again. If the request changes while you are lowering the hand, check the new request.
- **Doing now** describes activity. A resident can rest or walk after a reply while the process is still running. A quiet terminal alone does not mean the work finished. If activity is unavailable or stale, check the terminal.
- **Codex** reports blocked approvals and questions through its terminal status signal (OSC 7501), independently of the activity hooks. This was checked with Codex CLI 0.180.0. Login, trust prompts and ordinary idle input may need attention even without a raised hand.
- **Claude Code** uses hooks added for the session without editing your settings files. They report broad activity such as working, resting after a reply, or being interrupted. A wait can show as a general confirmation if Mossband cannot identify a single tool. Some prompts may have no signal. Check the terminal to read and answer the request.

### Agents running in other apps

Codex and Claude Code sessions started in another terminal, editor or app also appear as residents marked **Running elsewhere**, and the bubble shows their tool, folder and running time. While one runs, its resident is shown working. The harder a session or one of these agents works the computer, the faster its resident works in the forest. Mossband reads only the tool, folder, start time and processor time from the process list, never conversations, arguments, environment variables or activity. If the folder is not registered, choose **Add this folder** in the bubble. On Windows the folder is read from the memory of the recognized agent process, and only that text; an agent whose folder cannot be read, such as one run as administrator while Mossband is not, is not shown. The older Claude Code package that runs inside Node.js is not shown either.

### Catch up after time away

Press ⌘3 or open **Forest news** below the map. Current waits appear first, then recent events such as completed replies, interruptions, commits and pushes. Select an entry to visit its session if the workspace is still available.

The board keeps up to 100 items for seven days on this Mac. It records names, worksites, event types, times and identifiers. It excludes conversations, command output and file contents. **About → Clear all forest news** clears saved news and your reading position. Current waits remain.

### Control alerts outside the app

When the app is in the background, the Dock badge counts residents whose hands are up, even during the first 30 seconds of a wait. Open **About → Notification settings** to switch it off or pause both kinds of alert for an hour or for today. **Resume alerts** ends a pause early.

macOS notifications require a signed build and are off by default. Turn them on in Mossband and allow notifications in macOS. Check **System Settings → Notifications → Mossband** if you previously declined. Notifications show a count after a 30-second wait. The limits are once per wait, once per minute and four per hour. Delivery and clicks in a signed app still need verification.

## Review changes and send notes

1. Open **Changes** in the session panel. **Uncommitted** compares saved work with HEAD. When Git history identifies the branch’s starting commit, **All changes** includes commits since that point. Check the base shown in the panel.
2. Pick a file to read changed lines in context. Changes highlights changed words on paired lines. Turn on **Side by side** to compare before and after. Narrow windows use one column. You can select and copy source text without line numbers and diff signs.
3. Use ⌥↑ and ⌥↓ to jump between changed blocks in the file. Use ⌥← and ⌥→ to switch files. **Mark as read** folds the current patch until you show it again. If the file changes, its read mark clears. Mossband saves read marks and your layout choice on this Mac.
4. **Open in editor** opens eligible files. The list and patches can be partial. Binary files, protected paths, links and submodule contents may have no preview.
5. Choose **Note on file**, or select a changed line and use **Note on selected lines**. Shift-click another line in the same block to extend the range. With the keyboard, use the arrows, Shift and Return.
6. Open **Review and send notes**. Read the paths, line numbers, code and comments in the combined message. Edit it before sharing. If the code moved, check the original excerpt kept with the note.

**Send** requires a verified Codex conversation and an empty, available composer. For a new session, send a request in the terminal first. If Codex is busy or waiting, use **Copy message**. For Claude Code, copy the message and paste it into the terminal yourself. If delivery is uncertain, read the conversation before retrying.

Messages over 32 KiB can be copied or shortened before sending. If you edited the combined message and then changed a note, copy your edits before choosing **Rebuild message from current notes**. Rebuilding replaces the text.

Notes and message edits stay on this Mac. After a commit or a change of comparison scope, find notes whose lines disappeared under **Review and send notes**.

## Edit files and recover work

Open **Edit files** in a workspace, even before starting a session. Select a file in the folder list. On save, Mossband checks whether another program has changed the file. The editor handles UTF-8 text up to 1 MiB. Mixed line endings make a file read-only. It skips sensitive names such as `.env` and most dotfiles. Exceptions include `.gitignore`, `.gitattributes`, `.editorconfig` and `.github`.

| In the editor | Action |
| --- | --- |
| ⌘P | Find files by part of the name or path. |
| ⇧⌘F | Find text in saved files across the workspace. |
| ⌘F | Find in the current tab, including unsaved text. Return and Shift-Return move between matches. |
| ⌃G | Go to a line. |
| ⌃Tab or ⇧⌃Tab | Move to the next or previous tab. |
| ⌘1 through ⌘8, ⌘9 | Select a numbered tab or the last tab. |
| ⇧⌃W | Close the current tab. |
| ⌘S | Save the current file. |

Workspace searches omit ignored untracked files and files the editor cannot open. Search returns at most 200 results. Check for a partial-results message and narrow your query. Use ↑, ↓ and Return to open a result. Editing a file opened from search keeps its tab open. You can have up to 16 tabs.

In **Find in file**, choose **Match case** or **Whole word** as needed. **Replace** changes one match or all matches in this file. Undo **Replace all** with one ⌘Z. Save to write the changes. If another program changed the file, copy your edits with **Copy buffer text** before choosing **Open disk version**. **Check disk** retries a failed check.

### Preview Markdown and images

In a Markdown tab, choose **Preview** or press ⇧⌘V to read your unsaved edits. Use **Source** or the same shortcut to return to editing. Markdown over 262,144 UTF-16 code units appears as plain text, and complex documents can fall back to text sooner. The preview loads only supported images inside the workspace, up to 16 images with a combined budget of 16 MiB and 33,554,432 pixels across frames. Remote images stay as text.

Open PNG, JPEG, GIF, WebP or SVG from the file list. Raster images can be up to 8 MiB. Pictures are limited to 8,192 pixels per side and 16,777,216 pixels per image. Animations have a further limit of 128 frames and a combined decoding budget of 33,554,432 pixels. SVG preview supports simple static drawings up to 256 KiB. If a drawing cannot be shown, choose **Source** or press ⇧⌘V to read or edit its SVG text, subject to the editor’s usual text limits.

### Recover unsaved edits

Open **Editing drafts** from the forest or editor. Choose **Compare editing draft**, then **Continue editing** to reopen the text. Check it against the file and save when ready. If the original path is gone, copy the draft before discarding it.

![Draft comparison with the saved file on the left, an extra line on the right and Continue editing below.](assets/readme/en/draft.webp)

The editor reserves space for up to 16 drafts of 1 MiB each. It keeps a newer draft if an earlier save finishes first. Check the editor warning if it could not keep or remove a draft. If all slots are in use, new files can open read-only. Close unused tabs or review old drafts, then reopen the disk version. Drafts older than 30 days remain available in the list even when no comparison opens automatically.

### Recover an earlier save

Open **Recovery history** and check the path, reason and time. Choose **Compare contents** and then **Load into editor**. Review the result and save it to replace the file. If the original cannot be opened, copy the text or use **Copy recovery path** to locate the backup.

Ordinary recovery copies have limits of 16 files, 16 MiB total and seven days per storage location. Temporary storage can disappear sooner. Interrupted saves have separate protection. Check the contents before choosing **Delete recovery file**. If you find an unfamiliar recovery record, leave the files in place while you review it. If a save on another volume was interrupted, reconnect it before opening recovery history. Mossband briefly checks for late writes to a replaced file. If you edited its recovery copy in the meantime, Mossband keeps the copy and puts a late write it detects in another entry. Late writes can still be missed. Keep a separate backup of important work.

## Commit and sync a branch

### Commit selected files locally

1. Save the edits you want to include. Open **Changes → Uncommitted → Prepare commit…**. Select whole files and enter a commit message. A review allows up to 40 selections and 2 MiB of patches in total. The trimmed message can use up to 16 KiB.
2. Choose **Review selected changes**. Check the branch, HEAD, paths, patches, hooks and signing settings. A detected rename includes both paths. Handle partial staging, links, submodules, filters and encoding conversions in Terminal.
3. Choose **Commit selected files**. Mossband rechecks the selection and preserves staged changes in other files. If the branch, files or settings changed, review again.
4. Check the recorded commit and any differences from the review. Repository hooks can change files or the message. **Cancel commit** cannot undo edits a hook already made. A failed post-commit hook can leave a successful commit.

Closing the commit panel leaves the operation running. If you quit or lose the result, reopen the same workspace’s commit panel and choose **Check Git again** when offered. Check `git status` and `git log -1` before repeating a commit. If signing needs an interactive prompt or a hook needs tools from your shell startup files, use Terminal.

### Check the destination

Choose **Changes → Check remote**, or **Push…** after a commit. This contacts the remote. Check the address, branch, commit titles and time of the check. Use Apple Git 2.46 or later (`/usr/bin/git`). If the app reports an unsupported version, update Xcode or Command Line Tools, or use Terminal.

Mossband looks for the branch’s `pushRemote`, then `remote.pushDefault`, the upstream remote, `origin`, or the only configured remote. It targets the same branch name. Use Terminal for a different upstream branch on that remote or separate fetch and push addresses. Mossband stops if the remote rewrites the push and fetch destinations to different addresses.

- **Local branch ahead or new.** Review what will be sent and choose **Push reviewed commits**. Git can use your credential helper or SSH agent and runs the repository’s pre-push hook. If the connection drops, choose **Check remote again** before retrying.
- **Remote branch ahead.** Review incoming commits and files. **Pull reviewed commits** fast-forwards to the reviewed commit. End sessions that could write files first. Resolve any overlapping local edits, untracked paths, staged changes or drafts listed under **What blocks the pull**. Use Terminal when the update needs hooks, filters or submodule work.
- **Both branches have new commits.** Review both lists. **Ask resident to reconcile** prepares a request for you to review. Decide how to handle your work before sending it.

After pushing to GitHub.com or GitLab.com, review the destination shown beside **Open pull request page**. The button opens the host’s page in your browser. Changes also offers the link later when local Git knows both the branch’s upstream and the remote’s default branch. The default branch has no button.

### Check an interrupted pull

Once local file updates begin, a separate process finishes the operation even if you close the window. After an interruption, choose **Check remote again**. If Mossband cannot finish or roll back safely, it shows the affected paths and backup folder. Save the copies you need and reconcile the checkout in Terminal before choosing **Finish recovery and check remote**.

Pull backups can contain files and the Git index. Look under `mossband-pull-recovery-…` in the shared Git directory, usually `.git`. Completed backups are kept for seven days before eligible copies can be cleaned up during another remote check. Changed or unverifiable copies may remain longer.

## Remove a workspace or project

**To take a project off the map**, choose **Manage projects → Remove…**. First end running sessions and deal with unsaved files. Removing a registration closes finished terminals but leaves the repository, branches, worktrees and files in place. If you moved a registered folder, choose **Add again…** and select its new location. For a missing linked checkout, inspect `git worktree list` in Terminal. Repair a moved checkout before pruning any stale entries.

**To delete a linked checkout**, open its session panel and choose **Remove…**. This action is unavailable for the main worktree. Check the exact path. Close other programs using it. Mossband checks local Git records, including remote-tracking references, without contacting the remote during removal.

- Resolve blockers such as a live session, unsaved edits or drafts, uncommitted or untracked files, unpushed commits, a worktree lock or an unfinished merge.
- Review **Items deleted as well**. Ignored directories may be listed by name only. Copy anything irreplaceable, such as a local `.env` file, out of the checkout.
- Review **Commits that can be lost**. Create branches for commits you want to keep if they are reachable only through this worktree’s refs or reflogs.

Only confirm losses you accept. If an ignored file changes inside an ignored directory, read the updated review before confirming. **Remove** deletes the folder and frees its seat. Mossband then tries to clear both conversation links. A warning about a saved conversation can appear even though the folder is already gone. The branch, the CLI’s own history and editor recovery history remain. If the review changes, read it again before confirming.

## Explore and adjust the forest

Look for **You** under your resident. Click the ground or use arrow keys with the forest focused. The view follows you until you scroll away. Walk again to resume following. Use the trackpad, wheel or map controls to move the view alone.

Stop beside a resident and read the prompt under your feet. Press Return once to talk and again to open the session. Click an empty bench, the creek or flowers beside the path to sit, fish or water flowers. Walk away to stop. These actions leave your sessions alone.

### Dress your resident

Open **Forest settings → Dress your resident**. Choose a hat or hairstyle, cloak colour and pattern, backpack or basket, skin tone and hair colour. Check the front and back preview, then choose **Wear** to apply it and save it on this Mac. **Try defaults** resets the preview. Select **Wear** to keep that look. Catch your first fish to unlock the fish pattern. Your hat can change with rain or winter weather.

### Keep a forest notebook

Open **Forest notebook** below the forest or press ⌘4. It records fish you catch and butterflies and fireflies you see nearby. Check the hints for discoveries you still need. The fish you can catch depend on the season, time of day and weather. With motion paused or reduced, press Return or click the fishing spot again to reel in the line.

The notebook keeps your discoveries and their first-found dates on this Mac. If a resident needs your attention, a new discovery appears as a dot on the notebook button. Use **About → Clear forest notebook** to clear the record.

### Tend your garden

Cross the bridge and turn left to find three stone-edged beds. Click an empty bed or press Return beside it to plant the season’s seed. While the soil is moist, it grows in real time from seed to sprout to bud to flower. A dry plant waits for you to water it or for rain in the forest. Moist soil supports growth while the app is closed, too.

Pick a bloom to record the date in **Forest notebook → Garden flowers**. Your first flower unlocks the **Petal pin** in the dressing room. To remove your plantings, use **About → Clear garden**.

### Worksites and settings

A worksite seats up to four residents. Jobs include chopping and carrying wood, gardening, fishing, gathering berries, cooking, growing mushrooms, weaving baskets, keeping bees at the blossom hives and making pottery at the wood-fired kiln. A fifth resident doing the same job opens another site nearby. These jobs are decorative. Read the bubble for the actual session state. In a crowded view, hover or focus a shortened nameplate to see the full name. Search still finds hidden names.

Nearby resting residents can sit together around the campfire on clear evenings and share a picnic blanket in clear daytime weather outside winter. They start back to their worksites when work resumes.

- **Mossband → Language** follows macOS by default. Choose English or Korean to override it. File names and terminal output stay as they are.
- **Larger text** (Aa) enlarges the interface, terminal and editor. **Pause motion** stops the animation. With macOS Reduce Motion on, movement is already reduced and this button is hidden.
- The forest follows local time and date. Open **Forest settings**. Choose **Always show daylight** or **Always show clear weather** to change the scene. Clear weather stops falling rain and snow. Snow already on the ground stays. **Southern Hemisphere seasons** shifts the calendar by six months.
- **Forest sounds** starts off. Turn it on in **Forest settings** and adjust **Volume**. Sounds fade when the window goes into the background. Choose **Try again** if audio could not start.

## Restore a project list or save diagnostics

Open **About** (ⓘ) for the running version, storage details, notification preferences, saved tasks and **Open-source notices**. **See releases** opens the release list in your browser. The app data folder is `~/Library/Application Support/io.github.petercorders.mossband`. On Windows it is `%APPDATA%\io.github.petercorders.mossband`. It contains actual checkouts under `worktrees`. Move or finish them and save your drafts before removing any app data.

### Restore missing projects

If `projects.json` is damaged or missing, choose **Check backup…** when offered. Check the timestamp and projects before choosing **Restore**. Reapply later registrations or removals yourself. Adding a project instead starts a new list and ends the offer. A damaged original is kept in a `projects-damaged-…` folder.

Mossband keeps the three latest nonempty saved project lists and tracks an empty list separately. If the main file is missing and the latest usable copy is empty, there is no restore offer. An unreadable or newer-format file may require fixing permissions or updating Mossband first. You can still open drafts and recovery history from the forest warning.

### Know what you share

Mossband keeps tool choices in `worktree-agents.json`, Codex IDs in `conversations.json` and Claude Code IDs in `claude-conversations.json`. The CLIs manage their own histories and may send requests and code to their providers. Session hooks use local sockets for activity and conversation information. Codex task verification can read conversation turns locally. While the forest is in front, Mossband also reads the processor time of each session and outside agent, with everything they started, to set how fast residents work; it does not save it. Mossband reads the usage numbers from the record file of the sessions it runs and keeps no text of it.

Saved tasks, editing drafts, recovery files, notes and Git operation records can contain private text or code. WebKit also stores preferences, notes and commit message drafts. See the [privacy summary](../README.md#privacy).

Choose **About → Save diagnostics**. Review the JSON, including versions, counts, timings and error codes. **Choose where to save** writes the preview to a local file. Mossband does not automatically upload it. Check screenshots and logs for private data before sharing. Follow the [private reporting instructions](../.github/SECURITY.md) for security concerns.
