import { mac, primaryShortcut, shortcutModifier } from "./platform";
import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { terminalAppearance } from "./display";
import "@xterm/xterm/css/xterm.css";
import { recordOutput } from "./perf";
import { onLanguage } from "./language";
import { errorText, isFault, type Agent, type Desk, type Room, type Said, type SessionState } from "./model";
import { draftStage, instruction, outcomeUnknown, taskDrafts, taskIssue, taskUnknown, writingTask, type AssignmentDraft } from "./task";
import { language, t } from "./text";
import { reviewConnection } from "./terminal-review";
import { TerminalFind } from "./terminal-find";
import { TerminalLinks, type TerminalFile } from "./terminal-links";

interface Opened {
  id: number;
  agent?: Agent;
  state: Exclude<SessionState, "idle">;
  // The size of the PTY, which its output was written for.
  cols: number;
  rows: number;
  // An earlier page was given the output before this position.
  sent: number;
  // Codex ended before the earlier conversation was open.
  failed: boolean;
  taskUnconfirmed?: boolean;
}

// What conversation.rs knows of an earlier conversation in a worktree.
type RecoveryDate = { began: number | null };
type Offer = "none" | "checking" | "ready" | "unsure" | "unwritten" | "newer"
  | { interrupted: RecoveryDate } | { unfinished: RecoveryDate };

const resumable = (offer?: Offer) => offer === "ready"
  || (typeof offer === "object" && "interrupted" in offer);

interface Session extends Opened {
  roomId: string;
  projectId: string;
  terminal: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
  timer?: number;
  reading: boolean;
  // How much of the output xterm has read, counted from the start of the PTY.
  position: number;
  // Some output was dropped before this page could have it.
  skipped: boolean;
  // Output is missing on the screen, so Codex has to draw it again.
  incomplete: boolean;
  drained: boolean;
  unavailable: boolean;
  pending: Uint8Array[];
  pendingBytes: number;
  writing: boolean;
  resizing: number;
  error?: Said;
}

interface AgentChoice {
  agent: Agent | null;
  pendingAgent?: Agent;
  claudeAvailable: boolean;
}

interface Selection {
  room: Room;
  desk: Desk;
  checking: boolean;
  attachment?: object;
  openingFiles: boolean;
  verified: boolean;
  // Absent until the answer is there. No session can be started meanwhile.
  offer?: Offer;
  choice?: AgentChoice;
  choosing?: boolean;
  savedTask?: AssignmentDraft;
  recoveredTask?: AssignmentDraft;
  taskUncertain?: boolean;
  error?: Said;
}

function byId<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

export class WorktreeTerminal {
  private readonly panel = byId("terminal-panel");
  private readonly title = byId("terminal-title");
  private readonly cwd = byId("terminal-cwd");
  private readonly status = byId("terminal-status");
  private readonly output = byId("terminal-output");
  private readonly find = new TerminalFind();
  private readonly links: TerminalLinks;
  private readonly findButton = byId<HTMLButtonElement>("terminal-find-open");
  private readonly pathButton = byId<HTMLButtonElement>("terminal-path-open");
  private readonly closeButton = byId<HTMLButtonElement>("terminal-close");
  private readonly filesButton = byId<HTMLButtonElement>("terminal-files");
  private readonly gitHelp = byId("terminal-git-help");
  private readonly changesButton = byId<HTMLButtonElement>("terminal-changes");
  private readonly createButton = byId<HTMLButtonElement>("terminal-create");
  private readonly removeButton = byId<HTMLButtonElement>("terminal-remove");
  private readonly startButton = byId<HTMLButtonElement>("terminal-start");
  private readonly resumeButton = byId<HTMLButtonElement>("terminal-resume");
  private readonly checkButton = byId<HTMLButtonElement>("terminal-check");
  private readonly choiceLabel = byId("terminal-agent-choice");
  private readonly choiceInput = byId<HTMLSelectElement>("terminal-agent");
  private readonly taskBox = byId("terminal-task");
  private readonly taskInput = byId<HTMLTextAreaElement>("terminal-instruction");
  private readonly taskError = byId("terminal-task-error");
  private readonly taskRecover = byId<HTMLButtonElement>("terminal-task-recover");
  private readonly composingTask = writingTask(this.taskInput, () => {
    if (this.selection && !this.taskInput.value.trim()) this.selection.recoveredTask = undefined;
    this.render();
  });
  private readonly sessions = new Map<string, Session>();
  private readonly starts = new Map<string, Promise<void>>();
  private readonly choiceWrites = new Map<string, Promise<AgentChoice>>();
  // A room from an uninterrupted run of snapshots in which the worktree is present.
  private worktrees = new Map<string, Room>();
  private readonly retry = new Set<Room>();
  private projects: ReadonlySet<string> = new Set();
  private selection?: Selection;
  // Counts the questions about an earlier conversation. Only the last one is answered.
  private asked = 0;

  constructor(
    private readonly restoreFocus: (desk: Desk) => void,
    openFiles: (room: Room, isCurrent: () => boolean) => Promise<void>,
    openCreate: (room: Room) => void,
    openRemove: (room: Room) => void,
    private readonly changed: (fresh?: boolean) => void,
    openChanges: (room: Room, isCurrent: () => boolean) => void,
    openFile: (room: Room, file: TerminalFile, isCurrent: () => boolean) => Promise<void>,
  ) {
    this.links = new TerminalLinks(openFile);
    this.findButton.setAttribute("aria-keyshortcuts", mac ? "Meta+F" : "Control+Shift+F");
    this.pathButton.setAttribute("aria-keyshortcuts", `${shortcutModifier}+Shift+O`);
    this.findButton.addEventListener("click", () => this.findOutput());
    this.pathButton.addEventListener("click", () => this.openPath());
    this.panel.addEventListener("keydown", (event) => {
      if (!primaryShortcut(event) || event.altKey || event.defaultPrevented
          || event.isComposing || event.keyCode === 229 || this.composingTask()) return;
      const find = event.code === "KeyF" && event.shiftKey === !mac;
      const path = event.code === "KeyO" && event.shiftKey;
      const session = this.visibleSession();
      if ((!find && !path) || !session || !this.terminalCurrent(session)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (find) this.findOutput();
      else this.openPath();
    }, true);
    this.closeButton.addEventListener("click", () => this.close());
    this.panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing || this.composingTask()
          || event.defaultPrevented || this.output.contains(event.target as Node)) return;
      event.preventDefault();
      this.close();
    });
    this.choiceInput.addEventListener("change", () => {
      const selection = this.selection;
      const chosen = this.choiceInput.value;
      if (!selection?.verified || (chosen !== "codex" && chosen !== "claude-code")) return;
      void this.choose(selection, chosen);
    });
    this.startButton.addEventListener("click", () => this.start(false));
    this.resumeButton.addEventListener("click", () => this.start(true));
    this.taskRecover.addEventListener("click", () => {
      const selection = this.selection;
      const saved = selection?.savedTask;
      if (!selection || !this.startable(selection) || (!saved && !selection.taskUncertain)) return;
      if (saved && (!this.taskInput.value.trim() || this.taskInput.value === saved.text)) {
        this.taskInput.value = saved.text;
        selection.recoveredTask = saved;
      }
      selection.savedTask = undefined;
      selection.taskUncertain = false;
      this.render();
      this.taskInput.focus();
    });
    this.checkButton.addEventListener("click", () => {
      if (!this.selection) return;
      this.closeButton.focus({ preventScroll: true });
      if (this.worktrees.has(this.selection.room.id)) void this.attach(this.selection);
      else this.changed(true);
    });
    this.filesButton.addEventListener("click", async () => {
      const selection = this.selection;
      if (!selection?.verified || selection.openingFiles) return;
      selection.openingFiles = true;
      this.render();
      try {
        await openFiles(selection.room, () => this.selection === selection && selection.verified);
      } catch (error) {
        if (this.selection === selection) {
          selection.error = () => errorText(error);
        }
      } finally {
        selection.openingFiles = false;
        if (this.selection === selection) this.render();
      }
    });
    this.createButton.addEventListener("click", () => {
      if (this.selection?.verified) openCreate(this.selection.room);
    });
    this.changesButton.addEventListener("click", () => {
      const selection = this.selection;
      if (!selection?.verified || selection.room.git === false) return;
      this.changesButton.focus();
      openChanges(selection.room, () => this.selection === selection && selection.verified && selection.room.git !== false);
    });
    this.removeButton.addEventListener("click", () => {
      if (!this.selection?.verified) return;
      // Where the focus returns to. WebKit does not focus a button that is clicked.
      this.removeButton.focus();
      openRemove(this.selection.room);
    });
    new ResizeObserver(() => {
      const session = this.visibleSession();
      if (session) this.fit(session);
    }).observe(this.output);
    onLanguage(() => this.relabel());
    this.relabel();
  }

  review(room: Room) {
    const selection = this.selection;
    const session = this.sessions.get(room.id);
    if (session?.agent === "claude-code") return reviewConnection(undefined, "manual");
    if (!selection || selection.room !== room || !session) return reviewConnection();
    return reviewConnection({
      worktreeId: room.id, id: session.id, terminal: session.terminal,
      position: () => session.position,
      current: () => this.selection === selection && this.sessions.get(room.id) === session
        && selection.verified && session.state === "running" && !session.unavailable,
      // Rust also checks that the displayed output position matches the live PTY.
      settled: () => !session.writing && !session.pendingBytes && !session.resizing
        && !session.incomplete && session.position >= session.sent,
    });
  }

  // The names xterm gives its own parts. Its input field keeps the one it was made with.
  private relabel() {
    Terminal.strings.promptLabel = t.terminalInput;
    Terminal.strings.tooMuchOutput = t.terminalTooMuch;
    for (const { terminal } of this.sessions.values()) {
      terminal.textarea?.setAttribute("aria-label", t.terminalInput);
      this.labelOutput(terminal);
    }
    this.find.render();
    this.render();
  }

  private terminalCurrent(session: Session) {
    return !!this.selection?.verified && this.visibleSession() === session && !session.unavailable
      && session.host.parentElement === this.output;
  }

  private findOutput() {
    const session = this.visibleSession();
    if (!session || !this.terminalCurrent(session)) return;
    this.links.reset();
    this.find.open(session.terminal);
  }

  private openPath() {
    const selection = this.selection;
    const session = this.visibleSession();
    if (!selection || !session || !this.terminalCurrent(session)) return;
    this.find.close();
    this.links.openPath(session.terminal, selection.room, () =>
      this.selection === selection && this.terminalCurrent(session));
  }

  private resetTools() {
    this.find.reset();
    this.links.reset();
  }

  private labelOutput(terminal: Terminal) {
    terminal.element?.querySelector(".xterm-accessibility-tree")?.setAttribute("aria-label", t.terminalOutput);
  }

  displayChanged() {
    const appearance = terminalAppearance();
    for (const session of this.sessions.values()) session.terminal.options = appearance;
    const shown = this.visibleSession();
    if (shown) this.fit(shown);
  }

  hasRoom(room: Room) {
    return this.selection?.verified && this.selection.room === room;
  }

  // The worktree the panel shows, also after it is gone from the workspace.
  get roomId() {
    return this.selection?.room.id;
  }

  // Whether the panel says that this session ended. It may have stopped reading it before.
  showsEnd(roomId: string) {
    const session = this.visibleSession();
    return session?.roomId === roomId && session.state === "exited" && !session.error;
  }

  focus() {
    if (!this.selection) return;
    this.closeButton.focus({ preventScroll: true });
    this.focusAction();
  }

  focusFiles() {
    (this.filesButton.hidden ? this.closeButton : this.filesButton).focus();
  }

  open(room: Room, desk: Desk) {
    if (this.selection?.room.id === room.id) return this.focus();
    const selection = { room, desk, checking: true, openingFiles: false, verified: false };
    this.resetTools();
    this.selection = selection;
    this.taskInput.value = "";
    this.output.replaceChildren();
    this.title.textContent = this.title.title = room.name;
    this.cwd.textContent = this.cwd.title = room.path;
    this.panel.hidden = false;
    this.closeButton.focus({ preventScroll: true });
    void this.attach(selection);
  }

  // Takes up the sessions that were there before this page, so that their output has a reader.
  private async follow(room: Room) {
    const worktreeId = room.id;
    if (this.starts.has(worktreeId)) await this.starts.get(worktreeId);
    if (this.worktrees.get(worktreeId) !== room) return;
    const previous = this.sessions.get(worktreeId);
    try {
      const opened = await invoke<Opened | null>("terminal_attach", { worktreeId });
      // The panel may have attached while this background request was waiting.
      if (opened && this.worktrees.get(worktreeId) === room && this.sessions.get(worktreeId) === previous
          && (!previous || previous.unavailable) && !this.starts.has(worktreeId)) this.accept(room, opened);
    } catch (error) {
      this.retryAfterSnapshot(room, error);
    }
  }

  verify(rooms: Room[], projects: ReadonlySet<string>, retainedMissing?: ReadonlySet<number>) {
    for (const id of this.projects) {
      if (!projects.has(id)) this.forgetProject(id);
    }
    this.projects = projects;
    const previous = this.worktrees;
    this.worktrees = new Map(rooms.map((room) => [room.id, previous.get(room.id) ?? room]));
    for (const room of this.retry) {
      if (this.worktrees.get(room.id) !== room) this.retry.delete(room);
    }
    for (const session of this.sessions.values()) {
      if (this.worktrees.has(session.roomId)) continue;
      if (retainedMissing && !retainedMissing.has(session.id)) this.release(session);
      else if (previous.has(session.roomId)) this.suspend(session);
    }
    const selection = this.selection;
    const current = selection && rooms.find(({ id }) => id === selection.room.id);
    if (selection && current && current.git !== selection.room.git) {
      selection.room.git = current.git;
      selection.room.main = current.main;
      const focus = document.activeElement;
      this.render();
      if (focus === this.createButton || focus === this.changesButton || focus === this.removeButton) {
        if (current.git === false) this.filesButton.focus({ preventScroll: true });
      }
    }
    if (selection && previous.has(selection.room.id) && !this.worktrees.has(selection.room.id)) {
      selection.checking = false;
      selection.verified = false;
      selection.offer = undefined;
      selection.error = () => t.worktreeGoneSession;
      this.render();
    }
    for (const room of rooms) {
      const version = previous.get(room.id);
      if (version && !this.retry.delete(version)) continue;
      if (selection?.room.id === room.id) {
        if (document.activeElement === this.checkButton) this.closeButton.focus({ preventScroll: true });
        void this.attach(selection);
      } else if (this.sessions.has(room.id) || this.starts.has(room.id) || room.state === "running" || room.state === "unknown") {
        void this.follow(version ?? room);
      }
    }
  }

  forgetProject(id: string) {
    if (this.selection?.room.projectId === id) this.close();
    for (const [worktreeId, room] of this.worktrees) {
      if (room.projectId === id) this.worktrees.delete(worktreeId);
    }
    for (const session of this.sessions.values()) {
      if (session.projectId === id) this.release(session);
    }
  }

  forgetWorktree(id: string) {
    if (this.selection?.room.id === id) this.close();
    this.worktrees.delete(id);
    const session = this.sessions.get(id);
    if (session) this.release(session);
  }

  close() {
    const selection = this.selection;
    if (!selection) return;
    this.resetTools();
    this.selection = undefined;
    this.taskInput.value = "";
    this.output.replaceChildren();
    this.panel.hidden = true;
    this.restoreFocus(selection.desk);
  }

  private visibleSession() {
    return this.selection && this.sessions.get(this.selection.room.id);
  }

  private startable(selection: Selection) {
    return this.canChoose(selection) && !!selection.choice?.agent
      && !!selection.offer && selection.offer !== "checking";
  }

  private canChoose(selection: Selection) {
    const session = this.sessions.get(selection.room.id);
    return !selection.checking && !selection.choosing && !this.starts.has(selection.room.id) && selection.verified
      && (!session || (session.state === "exited" && session.drained));
  }

  refreshActivity(desk?: Desk) {
    const selection = this.selection;
    const session = this.visibleSession();
    if (!selection || !desk || desk.id !== selection.room.id || session?.agent !== "claude-code") return;
    if (!session.drained && desk.taskObservation?.sessionId === session.id) {
      session.taskUnconfirmed = desk.taskObservation.unconfirmed;
    }
    selection.desk = desk;
    this.render();
  }

  private render() {
    const selection = this.selection;
    if (!selection) return;
    const session = this.visibleSession();
    const busy = selection.checking || selection.choosing || (selection.verified && this.starts.has(selection.room.id));
    const toolsAvailable = !!session && this.terminalCurrent(session);
    if (!toolsAvailable && !this.findButton.hidden) this.resetTools();
    this.findButton.hidden = this.pathButton.hidden = !toolsAvailable;
    const plain = selection.room.git === false;
    this.filesButton.hidden = !selection.verified;
    this.gitHelp.hidden = !selection.verified || !plain;
    this.createButton.hidden = this.changesButton.hidden = !selection.verified || plain;
    this.removeButton.hidden = !selection.verified || plain || !!selection.room.main;
    this.filesButton.ariaBusy = String(selection.openingFiles);
    const needsAgentCheck = !selection.choice && !!selection.error;
    this.checkButton.hidden = busy || (selection.verified && !needsAgentCheck && !session?.error && session?.state !== "unknown");
    const { offer } = selection;
    const confirming = offer === "checking";
    const startable = this.startable(selection);
    const claude = selection.choice?.agent === "claude-code";
    const choiceVisible = !!selection.choice && (selection.choice.claudeAvailable || selection.choice.agent !== "codex");
    const canChoose = this.canChoose(selection);
    this.choiceLabel.hidden = !choiceVisible || (!canChoose && !selection.choosing);
    this.choiceInput.disabled = !canChoose;
    this.choiceInput.value = selection.choice?.agent ?? "";
    this.startButton.hidden = !startable;
    const known = !!offer && offer !== "none";
    const assigning = !!this.taskInput.value.trim();
    const issue = taskIssue(this.taskInput.value, selection.choice?.agent ?? undefined);
    this.taskBox.hidden = !startable;
    this.taskInput.readOnly = !!selection.taskUncertain;
    this.startButton.disabled = this.resumeButton.disabled = !!issue || !!selection.taskUncertain;
    this.startButton.textContent = assigning ? (claude ? t.claudeTaskStart : t.taskStart)
      : claude ? (known ? t.newCodex : t.startClaude)
      : known ? t.newCodex : session || selection.error ? t.restartCodex : t.startCodex;
    this.resumeButton.hidden = !startable || !resumable(offer);
    this.resumeButton.textContent = assigning ? (claude ? t.claudeTaskResume : t.taskResume) : t.resumeCodex;
    this.taskRecover.hidden = !selection.taskUncertain && (!selection.savedTask || assigning);
    this.taskRecover.textContent = assigning ? t.taskReviewAgain : t.taskRecover;
    const taskState = selection.taskUncertain ? taskUnknown(selection.choice?.agent ?? undefined)
      : selection.savedTask ? draftStage(selection.savedTask.stage, selection.savedTask.agent) : "";
    const taskMessage = issue || taskState;
    if (this.taskError.textContent !== taskMessage) this.taskError.textContent = taskMessage;
    // Why there is one button or two.
    const choice = startable && known ? (offer === "ready" ? (claude ? t.claudeResumeReady : t.resumeReady)
      : typeof offer === "object" ? this.recoveryMessage(offer)
      : offer === "unwritten" ? t.faults.conversationNotSaved
      : offer === "newer" ? t.faults.conversationNewer : t.faults.conversationUnsure) : "";
    const state = session && (session.agent === "claude-code" ? {
      running: selection.desk.activityMessage
        ? `Claude Code · ${selection.desk.activityMessage}`
        : t.claudeRunning,
      exited: !session.drained ? t.claudeDraining : session.failed ? t.claudeResumeFailed : t.claudeExited,
      unknown: t.claudeUnknown,
    }[session.state] : {
      running: t.codexRunning,
      exited: !session.drained ? t.codexDraining : session.failed ? t.resumeFailed : t.codexExited,
      unknown: t.codexUnknown,
    }[session.state]);
    this.status.textContent = confirming ? t.faults.conversationChecking : busy
      ? (selection.checking || selection.choosing ? t.worktreeChecking : claude ? t.claudeStarting : t.codexStarting)
      : selection.taskUncertain ? taskUnknown(selection.choice?.agent ?? undefined)
      : selection.error?.() || session?.error?.()
        || state && [state, session.taskUnconfirmed && (session.state === "exited" ? t.claudeTaskUnknown : t.claudeTaskStillUnconfirmed), session.skipped && t.outputSkipped, !session.failed && choice].filter(Boolean).join(" ")
        || (selection.choice?.pendingAgent
          ? t.agentCreationPending(selection.choice.pendingAgent === "claude-code" ? t.claudeName : t.codexName)
          : selection.choice?.agent === null ? t.chooseAgent : "")
        || choice || (claude ? t.claudeReady : t.codexReady);
  }

  private recoveryMessage(offer: { interrupted: RecoveryDate } | { unfinished: RecoveryDate }) {
    const interrupted = "interrupted" in offer;
    const { began } = interrupted ? offer.interrupted : offer.unfinished;
    const when = began === null ? "" : t.resumeRecordedStart(
      new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }).format(began),
    );
    return interrupted ? [t.resumeInterrupted, when, t.resumeReady].filter(Boolean).join(" ")
      : [t.resumeUnfinished, when].filter(Boolean).join(" ");
  }

  private async choose(selection: Selection, agent: Agent) {
    if (!this.canChoose(selection)) return;
    const worktreeId = selection.room.id;
    const focused = document.activeElement === this.choiceInput;
    selection.choosing = true;
    selection.error = undefined;
    ++this.asked;
    this.render();
    const write = invoke<AgentChoice>("session_agent", { worktreeId, selected: agent });
    this.choiceWrites.set(worktreeId, write);
    try {
      const choice = await write;
      if (this.selection !== selection || !selection.verified) return;
      selection.choice = choice;
      if (selection.recoveredTask && (selection.recoveredTask.agent ?? "codex") !== choice.agent) {
        this.taskInput.value = "";
        selection.recoveredTask = undefined;
        selection.taskUncertain = false;
      }
      selection.savedTask = undefined;
      if (choice.agent) void this.loadTask(selection);
      await this.ask(selection);
    } catch (error) {
      if (this.selection !== selection) return;
      // The write may have committed even when its reply is lost. Read before allowing start.
      selection.choice = undefined;
      selection.error = () => errorText(error);
    } finally {
      if (this.choiceWrites.get(worktreeId) === write) this.choiceWrites.delete(worktreeId);
      selection.choosing = false;
      if (this.selection === selection) {
        this.render();
        if (focused && document.activeElement === document.body) {
          (this.choiceLabel.hidden ? this.checkButton : this.choiceInput).focus({ preventScroll: true });
        }
      }
    }
  }

  // Asks whether an earlier conversation can go on. The answer is about the moment of the question, so
  // a later question makes it void, and starting looks once more.
  private async ask(selection: Selection) {
    const room = this.worktrees.get(selection.room.id);
    if (!room) return;
    const asked = ++this.asked;
    const agent = selection.choice?.agent;
    const current = () => this.selection === selection && this.worktrees.get(selection.room.id) === room
      && selection.choice?.agent === agent && asked === this.asked;
    selection.offer = agent ? undefined : "none";
    this.render();
    if (!agent) return;
    while (current()) {
      let offer: Offer = "none";
      try {
        offer = await invoke<Offer>("conversation_offer", { worktreeId: selection.room.id, expectedAgent: agent });
      } catch (error) {
        if (!current()) return;
        if (this.retryAfterSnapshot(room, error)) {
          selection.verified = false;
          selection.error = () => errorText(error);
          this.render();
          return;
        }
      }
      if (!current()) return;
      selection.offer = offer;
      this.render();
      if (offer !== "checking") return;
      await new Promise(resolve => window.setTimeout(resolve, 125));
    }
  }

  private async attach(selection: Selection) {
    const worktreeId = selection.room.id;
    const room = this.worktrees.get(worktreeId);
    if (!room) {
      selection.checking = false;
      selection.error = () => t.worktreeGoneSession;
      this.render();
      this.focusAction();
      return;
    }
    const attachment = selection.attachment = {};
    const current = () => this.selection === selection && selection.attachment === attachment && this.worktrees.get(worktreeId) === room;
    selection.checking = true;
    selection.error = undefined;
    this.render();
    try {
      await this.starts.get(worktreeId);
      await this.choiceWrites.get(worktreeId)?.catch(() => undefined);
      if (!current()) return;
      const opened = await invoke<Opened | null>("terminal_attach", { worktreeId });
      if (!current()) return;
      selection.verified = true;
      if (opened) this.show(this.accept(room, opened));
      if (!opened || opened.state === "exited") {
        const choice = await invoke<AgentChoice>("session_agent", { worktreeId });
        if (!current()) return;
        selection.choice = choice;
        if (choice.agent) void this.loadTask(selection);
        await this.ask(selection);
      }
    } catch (error) {
      if (current()) {
        this.retryAfterSnapshot(room, error);
        selection.verified = false;
        selection.error = () => errorText(error);
      }
    } finally {
      if (current()) {
        selection.checking = false;
        this.render();
        this.focusAction();
      }
    }
  }

  private async loadTask(selection: Selection, attempted?: string) {
    const agent = selection.choice?.agent;
    const drafts = await taskDrafts().catch(() => undefined);
    if (this.selection !== selection || selection.choice?.agent !== agent || !drafts) return;
    const tasks = drafts.filter((draft) => !!draft.checkout && draft.checkout === selection.room.checkoutKey &&
      (draft.agent ?? "codex") === agent &&
      (draft.stage === "ready" || draft.stage === "failed" || draft.stage === "uncertain"));
    if (attempted) {
      const source = selection.recoveredTask;
      selection.recoveredTask = tasks.find(({ id }) => id === attempted) ?? tasks.find(({ id }) => id === source?.id);
      if (source && (!selection.recoveredTask || selection.recoveredTask.stage === "uncertain")) {
        selection.taskUncertain = true;
      }
    }
    selection.savedTask = (attempted ? selection.recoveredTask : undefined) ?? tasks.at(-1);
    this.render();
  }

  private start(resume: boolean) {
    const selection = this.selection;
    const agent = selection?.choice?.agent;
    if (!selection || !agent || !this.startable(selection) || (resume && !resumable(selection.offer))) return;
    if (selection.taskUncertain || this.composingTask() || taskIssue(this.taskInput.value, agent)) return;
    const room = this.worktrees.get(selection.room.id);
    if (!room) return;
    this.closeButton.focus({ preventScroll: true });
    const text = this.taskInput.value;
    const source = selection.recoveredTask?.id;
    const task = this.launch(selection, room, agent, resume, text.trim() ? instruction(text, source) : undefined);
    this.starts.set(selection.room.id, task);
    this.render();
  }

  private async launch(selection: Selection, room: Room, agent: Agent, resume: boolean, task?: ReturnType<typeof instruction>) {
    const worktreeId = selection.room.id;
    const previous = this.sessions.get(worktreeId);
    selection.error = undefined;
    try {
      const opened = await invoke<Opened>("terminal_start", {
        worktreeId, previousId: previous?.id ?? null, resume, expectedAgent: agent,
        cols: previous?.terminal.cols ?? 80, rows: previous?.terminal.rows ?? 24,
        ...(task ? { assignment: { kind: "new", ...task } } : {}),
      });
      if (this.worktrees.get(worktreeId) !== room) return;
      const session = this.accept(room, opened);
      if (this.selection === selection && selection.verified) {
        if (task) {
          this.taskInput.value = "";
          selection.recoveredTask = selection.savedTask = undefined;
        }
        this.show(session);
      }
    } catch (error) {
      if (this.selection?.room.id === worktreeId && this.worktrees.get(worktreeId) === room) {
        const current = this.selection;
        current.taskUncertain = !!task && outcomeUnknown(error);
        current.error = current.taskUncertain ? () => taskUnknown(agent)
          : isFault(error) && error.code === "conversationChecking" ? undefined : () => errorText(error);
        if (task) await this.loadTask(current, task.id);
        if (isFault(error) && error.code === "agentSelection") {
          current.choice = undefined;
        } else await this.ask(current);
      }
    } finally {
      this.starts.delete(worktreeId);
      if (this.selection === selection) {
        this.render();
        this.focusAction();
        // A lost reply can leave a live PTY. Reconnect to it without sending any input.
        if (selection.taskUncertain) void this.attach(selection);
      }
      this.changed();
    }
  }

  private accept(room: Room, opened: Opened) {
    const previous = this.sessions.get(room.id);
    const session = previous?.id === opened.id ? previous : this.newSession(room, opened);
    if (!session.drained) {
      session.state = opened.state;
      if (opened.state === "exited") session.taskUnconfirmed = opened.taskUnconfirmed;
    }
    session.unavailable = false;
    // The last change may not have arrived.
    const { cols, rows } = session.terminal;
    if (cols !== opened.cols || rows !== opened.rows) this.sendSize(session, cols, rows);
    session.error = undefined;
    this.allowInput(session);
    if (!session.drained) this.scheduleRead(session, 0);
    return session;
  }

  private newSession(room: Room, opened: Opened): Session {
    const roomId = room.id;
    const previous = this.sessions.get(roomId);
    if (previous) this.release(previous);
    const terminal = new Terminal({
      cols: opened.cols,
      rows: opened.rows,
      fontFamily: "Menlo, Monaco, monospace",
      ...terminalAppearance(),
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 3000,
      allowProposedApi: true, // xterm's decoration API for the active find match.
      screenReaderMode: true,
      disableStdin: true,
      linkHandler: { activate: () => undefined },
    });
    const fit = new FitAddon();
    const host = document.createElement("div");
    host.className = "terminal-screen";
    terminal.loadAddon(fit);
    terminal.attachCustomKeyEventHandler((event) => {
      // With screen reading on, xterm expects the browser to handle a key after sending it.
      if (event.type === "keydown" && event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
      }
      return true;
    });
    const session: Session = {
      ...opened, roomId, projectId: room.projectId, terminal, fit, host, reading: false, position: 0, skipped: false, incomplete: false, drained: false, unavailable: false,
      pending: [], pendingBytes: 0, writing: false, resizing: 0,
    };
    this.sessions.set(roomId, session);
    this.links.connect(terminal, room, () => this.terminalCurrent(session));
    terminal.onResize(({ cols, rows }) => this.sendSize(session, cols, rows));
    terminal.onData((data) => this.queue(session, new TextEncoder().encode(data)));
    terminal.onBinary((data) => this.queue(session, Uint8Array.from(data, (byte) => byte.charCodeAt(0))));
    return session;
  }

  private sendSize(session: Session, cols: number, rows: number) {
    if (session.state !== "running" || session.unavailable) return;
    const room = this.worktrees.get(session.roomId);
    session.resizing++;
    void invoke("terminal_resize", { id: session.id, worktreeId: session.roomId, cols, rows }).catch((error: unknown) => {
      if (this.worktrees.get(session.roomId) === room) this.report(session, error);
    }).finally(() => { session.resizing--; });
  }

  private show(session: Session) {
    if (session.host.parentElement !== this.output) this.output.replaceChildren(session.host);
    if (!session.terminal.element) {
      session.terminal.open(session.host);
      this.labelOutput(session.terminal);
      this.listenForInsertedText(session.terminal);
    }
    // Include the tools before fitting, since the toolbar may wrap in a narrow panel.
    if (this.visibleSession() === session) this.render();
    this.fit(session);
  }

  // Screen reader mode leaves the textarea's input events alone. Forward text the browser inserts
  // directly, while xterm handles keystrokes and IME composition.
  private listenForInsertedText(terminal: Terminal) {
    const textarea = terminal.textarea;
    if (!textarea) return;
    let key: string | undefined;
    let keyTimer: number | undefined;
    let composing = false;
    let compositionTimer: number | undefined;
    const waitForComposition = () => {
      clearTimeout(compositionTimer);
      composing = true;
      compositionTimer = window.setTimeout(() => { composing = false; });
    };
    terminal.onKey(({ key: sent }) => {
      key = sent;
      clearTimeout(keyTimer);
      keyTimer = window.setTimeout(() => { key = undefined; });
    });
    textarea.addEventListener("compositionstart", () => {
      clearTimeout(compositionTimer);
      composing = true;
    });
    // xterm also reads the textarea on the next turn after an IME key without a composition.
    textarea.addEventListener("keydown", (event) => {
      if (event.keyCode === 229 && !composing) waitForComposition();
    });
    textarea.addEventListener("compositionend", waitForComposition);
    textarea.addEventListener("input", (event) => {
      if (!(event instanceof InputEvent) || event.inputType !== "insertText" || !event.data || event.isComposing || composing) return;
      if (event.data === key) key = undefined;
      else terminal.input(event.data, true);
    });
  }

  // Output that is repeated belongs to the size it was written for.
  private fit(session: Session) {
    if (session.position < session.sent || session.host.parentElement !== this.output) return;
    // A temporarily collapsed panel can offer one row, which the PTY cannot accept.
    const size = session.fit.proposeDimensions();
    if (size && size.rows >= 2) session.fit.fit();
  }

  // Repeated output repeats what the program once asked the terminal. An earlier page has answered
  // that, and a second answer would be typed into Codex, so xterm may not send anything until then.
  private allowInput(session: Session) {
    session.terminal.options.disableStdin = session.state !== "running" || session.unavailable || session.position < session.sent;
  }

  private focusAction() {
    if (document.activeElement !== this.closeButton) return;
    const session = this.visibleSession();
    if (session?.state === "running" && !session.unavailable && session.host.parentElement === this.output) {
      session.terminal.focus();
    } else if (this.selection?.room.git === false && !this.taskBox.hidden && !this.taskInput.readOnly) {
      this.taskInput.focus({ preventScroll: true });
    } else if (!this.startButton.hidden && !this.startButton.disabled) {
      this.startButton.focus({ preventScroll: true });
    } else if (!this.choiceLabel.hidden && !this.choiceInput.disabled) {
      this.choiceInput.focus({ preventScroll: true });
    } else if (!this.taskBox.hidden && !this.taskRecover.hidden) {
      this.taskRecover.focus({ preventScroll: true });
    } else if (!this.checkButton.hidden) {
      this.checkButton.focus({ preventScroll: true });
    }
  }

  private scheduleRead(session: Session, delay: number) {
    if (session.reading || session.unavailable || session.drained) return;
    clearTimeout(session.timer);
    session.timer = window.setTimeout(() => void this.read(session), delay);
  }

  private async read(session: Session) {
    const room = this.worktrees.get(session.roomId);
    const current = () => this.sessions.get(session.roomId) === session && this.worktrees.get(session.roomId) === room;
    if (!room || session.unavailable || !current()) return;
    session.reading = true;
    let nextRead = document.hidden ? 200 : this.visibleSession() === session ? 40 : 120;
    try {
      const bytes = new Uint8Array(await invoke<ArrayBuffer>("terminal_read", {
        id: session.id, worktreeId: session.roomId, from: session.position, hidden: document.hidden,
      }));
      if (!current()) return;
      const next = Number(new DataView(bytes.buffer).getBigUint64(1, true));
      const output = bytes.subarray(9);
      if (bytes[0] & 2) {
        session.skipped = true;
        if (this.visibleSession() === session) this.render();
      }
      if (bytes[0] & 4) session.incomplete = true;
      if (bytes[0] & 1) {
        session.error = undefined;
        session.failed = !!(bytes[0] & 8);
        if (session.agent === "claude-code") session.taskUnconfirmed = !!(bytes[0] & 16);
        this.finish(session);
      } else if (output.length) {
        if (session.position < session.sent) {
          const live = Math.min(output.length, Math.max(0, next - session.sent));
          await this.showOutput(session, output.subarray(0, output.length - live));
          session.position = next - live;
          this.allowInput(session);
          this.fit(session);
          await this.showOutput(session, output.subarray(output.length - live));
        } else await this.showOutput(session, output);
        session.position = next;
        if (current() && session.incomplete && next >= session.sent) this.redraw(session);
        nextRead = 0;
      }
    } catch (error) {
      if (!current()) return;
      this.retryAfterSnapshot(room, error);
      this.report(session, error);
      if (isFault(error) && error.code === "outputUnreadable") this.finish(session);
      else {
        this.suspend(session);
        if (this.visibleSession() === session) this.render();
      }
    } finally {
      session.reading = false;
      this.scheduleRead(session, nextRead);
    }
  }

  private finish(session: Session) {
    session.drained = true;
    session.state = "exited";
    this.allowInput(session);
    if (this.selection && this.visibleSession() === session) {
      if (this.selection.choice) {
        if (this.selection.choice.agent) void this.loadTask(this.selection);
        void this.ask(this.selection).then(() => this.focusAction());
      } else if (!this.selection.checking) void this.attach(this.selection);
    }
    this.changed();
  }

  private retryAfterSnapshot(room: Room, error: unknown) {
    if (this.worktrees.get(room.id) !== room || !isFault(error)) return false;
    if (error.code !== "worktreeChanged" && error.code !== "worktreeMissing" && error.code !== "worktreeNotFound") return false;
    this.retry.add(room);
    return true;
  }

  // Codex draws only what changes, except for a new size.
  private redraw(session: Session) {
    const room = this.worktrees.get(session.roomId);
    session.incomplete = false;
    const { cols, rows } = session.terminal;
    const other = rows > 2 ? rows - 1 : rows + 1;
    session.terminal.resize(cols, other);
    setTimeout(() => {
      if (this.sessions.get(session.roomId) !== session || this.worktrees.get(session.roomId) !== room) return;
      if (session.terminal.cols === cols && session.terminal.rows === other) session.terminal.resize(cols, rows);
      this.fit(session);
    }, 100);
  }

  // Waits for xterm's parser, so that no more output is pulled than it can read.
  private async showOutput(session: Session, output: Uint8Array) {
    await new Promise<void>((resolve) => session.terminal.write(output, resolve));
    if (import.meta.env.VITE_MOSSBAND_PERF) recordOutput(session.roomId, output);
  }

  private suspend(session: Session) {
    if (this.visibleSession() === session) this.resetTools();
    session.unavailable = true;
    this.allowInput(session);
    clearTimeout(session.timer);
    session.pending.length = 0;
    session.pendingBytes = 0;
  }

  private release(session: Session) {
    this.suspend(session);
    this.sessions.delete(session.roomId);
    session.terminal.dispose();
  }

  private report(session: Session, error: unknown) {
    if (this.sessions.get(session.roomId) !== session) return;
    session.error = () => errorText(error);
    if (this.visibleSession() === session) this.render();
  }

  private queue(session: Session, bytes: Uint8Array) {
    if (session.state !== "running" || session.unavailable || this.sessions.get(session.roomId) !== session) return;
    if (session.pendingBytes + bytes.length > 128 * 1024) {
      this.report(session, { code: "inputTooLarge" });
      return;
    }
    session.pending.push(bytes);
    session.pendingBytes += bytes.length;
    if (!session.writing) void this.write(session);
  }

  private async write(session: Session) {
    session.writing = true;
    const room = this.worktrees.get(session.roomId);
    try {
      while (!session.unavailable && session.pending.length) {
        const bytes = session.pending[0];
        const written = await invoke<number>("terminal_write", {
          id: session.id, worktreeId: session.roomId, bytes: Array.from(bytes.subarray(0, 8192)),
        });
        if (session.pending[0] !== bytes) break;
        session.pendingBytes -= written;
        if (written === bytes.length) session.pending.shift();
        else session.pending[0] = bytes.subarray(written);
        if (written === 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } catch (error) {
      if (this.worktrees.get(session.roomId) !== room) return;
      session.pending.length = 0;
      session.pendingBytes = 0;
      this.report(session, error);
    } finally {
      session.writing = false;
      if (!session.unavailable && session.pending.length) void this.write(session);
    }
  }
}
