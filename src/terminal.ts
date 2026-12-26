import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { terminalAppearance } from "./display";
import "@xterm/xterm/css/xterm.css";
import { recordOutput } from "./perf";
import { onLanguage } from "./language";
import { errorText, isFault, type Desk, type Room, type Said, type SessionState } from "./model";
import { t } from "./text";

interface Opened {
  id: number;
  state: Exclude<SessionState, "idle">;
  // The size of the PTY, which its output was written for.
  cols: number;
  rows: number;
  // An earlier page was given the output before this position.
  sent: number;
  // Codex ended before the earlier conversation was open.
  failed: boolean;
}

// What conversation.rs knows of an earlier conversation in a worktree.
type Offer = "none" | "ready" | "unsure";

interface Session extends Opened {
  roomId: string;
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
  error?: Said;
}

interface Selection {
  room: Room;
  desk: Desk;
  checking: boolean;
  openingFiles: boolean;
  verified: boolean;
  // Absent until the answer is there. No session can be started meanwhile.
  offer?: Offer;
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
  private readonly closeButton = byId<HTMLButtonElement>("terminal-close");
  private readonly filesButton = byId<HTMLButtonElement>("terminal-files");
  private readonly createButton = byId<HTMLButtonElement>("terminal-create");
  private readonly startButton = byId<HTMLButtonElement>("terminal-start");
  private readonly resumeButton = byId<HTMLButtonElement>("terminal-resume");
  private readonly checkButton = byId<HTMLButtonElement>("terminal-check");
  private readonly sessions = new Map<string, Session>();
  private readonly starts = new Map<string, Promise<void>>();
  private selection?: Selection;
  // Counts the questions about an earlier conversation. Only the last one is answered.
  private asked = 0;

  constructor(
    private readonly restoreFocus: (desk: Desk) => void,
    openFiles: (room: Room, isCurrent: () => boolean) => Promise<void>,
    openCreate: (room: Room) => void,
    private readonly changed: () => void,
  ) {
    this.closeButton.addEventListener("click", () => this.close());
    this.panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || this.output.contains(event.target as Node)) return;
      event.preventDefault();
      this.close();
    });
    this.startButton.addEventListener("click", () => this.start(false));
    this.resumeButton.addEventListener("click", () => this.start(true));
    this.checkButton.addEventListener("click", () => {
      if (!this.selection) return;
      this.closeButton.focus({ preventScroll: true });
      void this.attach(this.selection);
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
    new ResizeObserver(() => {
      const session = this.visibleSession();
      if (session) this.fit(session);
    }).observe(this.output);
    onLanguage(() => this.relabel());
    this.relabel();
  }

  // The names xterm gives its own parts. Its input field keeps the one it was made with.
  private relabel() {
    Terminal.strings.promptLabel = t.terminalInput;
    Terminal.strings.tooMuchOutput = t.terminalTooMuch;
    for (const { terminal } of this.sessions.values()) terminal.textarea?.setAttribute("aria-label", t.terminalInput);
    this.render();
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

  get projectId() {
    return this.selection?.room.projectId;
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
    this.selection = selection;
    this.output.replaceChildren();
    this.title.textContent = this.title.title = room.name;
    this.cwd.textContent = this.cwd.title = room.path;
    this.panel.hidden = false;
    this.closeButton.focus({ preventScroll: true });
    void this.attach(selection);
  }

  // Takes up the sessions that were there before this page, so that their output has a reader.
  resume(worktreeIds: string[]) {
    for (const worktreeId of worktreeIds) {
      void invoke<Opened | null>("terminal_attach", { worktreeId }).then((opened) => {
        // The panel may have been faster.
        if (opened && !this.sessions.has(worktreeId) && !this.starts.has(worktreeId)) this.accept(worktreeId, opened);
      }).catch(() => { /* Opening the panel tries again and says why. */ });
    }
  }

  verify(valid: ReadonlySet<string>) {
    for (const session of this.sessions.values()) {
      if (!valid.has(session.roomId)) this.suspend(session);
    }
    const selection = this.selection;
    if (selection?.verified && !valid.has(selection.room.id)) {
      selection.verified = false;
      selection.error = () => t.worktreeGoneSession;
      this.render();
    }
  }

  close() {
    const selection = this.selection;
    if (!selection) return;
    this.selection = undefined;
    this.output.replaceChildren();
    this.panel.hidden = true;
    this.restoreFocus(selection.desk);
  }

  private visibleSession() {
    return this.selection && this.sessions.get(this.selection.room.id);
  }

  private startable(selection: Selection) {
    const session = this.sessions.get(selection.room.id);
    return !selection.checking && !this.starts.has(selection.room.id) && selection.verified && !!selection.offer
      && (!session || (session.state === "exited" && session.drained));
  }

  private render() {
    const selection = this.selection;
    if (!selection) return;
    const session = this.visibleSession();
    const busy = selection.checking || this.starts.has(selection.room.id);
    this.filesButton.hidden = this.createButton.hidden = !selection.verified;
    this.filesButton.ariaBusy = String(selection.openingFiles);
    this.checkButton.hidden = busy || (selection.verified && !session?.error && session?.state !== "unknown");
    const { offer } = selection;
    const startable = this.startable(selection);
    this.startButton.hidden = !startable;
    const known = !!offer && offer !== "none";
    this.startButton.textContent = known ? t.newCodex : session || selection.error ? t.restartCodex : t.startCodex;
    this.resumeButton.hidden = !startable || offer !== "ready";
    // Why there is one button or two.
    const choice = startable && known ? (offer === "ready" ? t.resumeReady : t.faults.conversationUnsure) : "";
    const state = session && {
      running: t.codexRunning,
      exited: !session.drained ? t.codexDraining : session.failed ? t.resumeFailed : t.codexExited,
      unknown: t.codexUnknown,
    }[session.state];
    this.status.textContent = busy
      ? (selection.checking ? t.worktreeChecking : t.codexStarting)
      : selection.error?.() || session?.error?.()
        || state && [state, session.skipped && t.outputSkipped, !session.failed && choice].filter(Boolean).join(" ")
        || choice || t.codexReady;
  }

  // Asks whether an earlier conversation can go on. The answer is about the moment of the question, so
  // a later question makes it void, and starting looks once more.
  private async ask(selection: Selection) {
    const asked = ++this.asked;
    selection.offer = undefined;
    this.render();
    let offer: Offer = "none";
    try {
      offer = await invoke<Offer>("conversation_offer", { worktreeId: selection.room.id });
    } catch { /* A new conversation can start all the same. */ }
    if (this.selection !== selection || asked !== this.asked) return;
    selection.offer = offer;
    this.render();
  }

  private async attach(selection: Selection) {
    selection.checking = true;
    selection.error = undefined;
    this.render();
    try {
      await this.starts.get(selection.room.id);
      if (this.selection !== selection) return;
      const opened = await invoke<Opened | null>("terminal_attach", { worktreeId: selection.room.id });
      if (this.selection !== selection) return;
      selection.verified = true;
      if (opened) this.show(this.accept(selection.room.id, opened));
      if (!opened || opened.state === "exited") await this.ask(selection);
    } catch (error) {
      if (this.selection === selection) {
        selection.verified = false;
        selection.error = () => errorText(error);
      }
    } finally {
      if (this.selection === selection) {
        selection.checking = false;
        this.render();
        this.focusAction();
      }
    }
  }

  private start(resume: boolean) {
    const selection = this.selection;
    if (!selection || !this.startable(selection) || (resume && selection.offer !== "ready")) return;
    this.closeButton.focus({ preventScroll: true });
    const task = this.launch(selection, resume);
    this.starts.set(selection.room.id, task);
    this.render();
  }

  private async launch(selection: Selection, resume: boolean) {
    const worktreeId = selection.room.id;
    const previous = this.sessions.get(worktreeId);
    selection.error = undefined;
    try {
      const opened = await invoke<Opened>("terminal_start", {
        worktreeId, previousId: previous?.id ?? null, resume,
        cols: previous?.terminal.cols ?? 80, rows: previous?.terminal.rows ?? 24,
      });
      const session = this.accept(worktreeId, opened);
      if (this.selection === selection && selection.verified) this.show(session);
    } catch (error) {
      if (this.selection?.room.id === worktreeId) {
        this.selection.error = () => errorText(error);
        await this.ask(this.selection);
      }
    } finally {
      this.starts.delete(worktreeId);
      if (this.selection === selection) {
        this.render();
        this.focusAction();
      }
      this.changed();
    }
  }

  private accept(roomId: string, opened: Opened) {
    const previous = this.sessions.get(roomId);
    const session = previous?.id === opened.id ? previous : this.newSession(roomId, opened);
    if (!session.drained) session.state = opened.state;
    session.unavailable = false;
    // The last change may not have arrived.
    const { cols, rows } = session.terminal;
    if (cols !== opened.cols || rows !== opened.rows) this.sendSize(session, cols, rows);
    session.error = undefined;
    this.allowInput(session);
    if (!session.drained) this.scheduleRead(session, 0);
    return session;
  }

  private newSession(roomId: string, opened: Opened): Session {
    const previous = this.sessions.get(roomId);
    if (previous) {
      this.suspend(previous);
      previous.terminal.dispose();
    }
    const terminal = new Terminal({
      cols: opened.cols,
      rows: opened.rows,
      fontFamily: "Menlo, Monaco, monospace",
      ...terminalAppearance(),
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 3000,
      disableStdin: true,
      linkHandler: { activate: () => undefined },
    });
    const fit = new FitAddon();
    const host = document.createElement("div");
    host.className = "terminal-screen";
    terminal.loadAddon(fit);
    const session: Session = {
      ...opened, roomId, terminal, fit, host, reading: false, position: 0, skipped: false, incomplete: false, drained: false, unavailable: false,
      pending: [], pendingBytes: 0, writing: false,
    };
    this.sessions.set(roomId, session);
    terminal.onResize(({ cols, rows }) => this.sendSize(session, cols, rows));
    terminal.onData((data) => this.queue(session, new TextEncoder().encode(data)));
    terminal.onBinary((data) => this.queue(session, Uint8Array.from(data, (byte) => byte.charCodeAt(0))));
    return session;
  }

  private sendSize(session: Session, cols: number, rows: number) {
    if (session.state !== "running" || session.unavailable) return;
    void invoke("terminal_resize", { id: session.id, worktreeId: session.roomId, cols, rows }).catch((error: unknown) => {
      this.report(session, error);
    });
  }

  private show(session: Session) {
    if (session.host.parentElement !== this.output) this.output.replaceChildren(session.host);
    if (!session.terminal.element) session.terminal.open(session.host);
    this.fit(session);
  }

  // Output that is repeated belongs to the size it was written for.
  private fit(session: Session) {
    if (session.position >= session.sent && session.host.parentElement === this.output) session.fit.fit();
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
    } else if (!this.startButton.hidden) {
      this.startButton.focus({ preventScroll: true });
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
    if (session.unavailable || this.sessions.get(session.roomId) !== session) return;
    session.reading = true;
    let nextRead = document.hidden ? 200 : this.visibleSession() === session ? 40 : 120;
    try {
      const bytes = new Uint8Array(await invoke<ArrayBuffer>("terminal_read", {
        id: session.id, worktreeId: session.roomId, from: session.position, hidden: document.hidden,
      }));
      if (this.sessions.get(session.roomId) !== session) return;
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
        if (session.incomplete && next >= session.sent) this.redraw(session);
        nextRead = 0;
      }
    } catch (error) {
      this.report(session, error);
      if (isFault(error) && error.code === "outputUnreadable") this.finish(session);
      else this.suspend(session);
    } finally {
      session.reading = false;
      this.scheduleRead(session, nextRead);
    }
  }

  private finish(session: Session) {
    session.drained = true;
    session.state = "exited";
    this.allowInput(session);
    if (this.selection && this.visibleSession() === session) void this.ask(this.selection).then(() => this.focusAction());
    this.changed();
  }

  // Codex draws only what changes, except for a new size.
  private redraw(session: Session) {
    session.incomplete = false;
    const { cols, rows } = session.terminal;
    const other = rows > 2 ? rows - 1 : rows + 1;
    session.terminal.resize(cols, other);
    setTimeout(() => {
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
    session.unavailable = true;
    this.allowInput(session);
    clearTimeout(session.timer);
    session.pending.length = 0;
    session.pendingBytes = 0;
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
      session.pending.length = 0;
      session.pendingBytes = 0;
      this.report(session, error);
    } finally {
      session.writing = false;
      if (!session.unavailable && session.pending.length) void this.write(session);
    }
  }
}
