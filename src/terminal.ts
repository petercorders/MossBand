import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { Desk, Room } from "./model";

interface Opened {
  id: number;
  cwd: string;
}

interface Attempt {
  terminal: Terminal;
  fit: FitAddon;
  opened: Promise<Opened>;
  id?: number;
  timer?: number;
  pending: Uint8Array[];
  pendingBytes: number;
  writing: boolean;
}

function byId<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

function errorText(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "상태를 확인할 수 없습니다.";
}

export class WorktreeTerminal {
  private readonly dialog = byId<HTMLDialogElement>("terminal-dialog");
  private readonly title = byId("terminal-title");
  private readonly cwd = byId("terminal-cwd");
  private readonly status = byId("terminal-status");
  private readonly output = byId("terminal-output");
  private readonly closeButton = byId<HTMLButtonElement>("terminal-close");
  private readonly filesButton = byId<HTMLButtonElement>("terminal-files");
  private readonly retry = byId<HTMLButtonElement>("terminal-retry");
  private readonly observer: ResizeObserver;
  private selection?: { room: Room; desk: Desk };
  private attempt?: Attempt;
  private closing?: Promise<void>;

  constructor(
    private readonly restoreFocus: (desk: Desk) => void,
    openFiles: (room: Room) => Promise<void>,
  ) {
    this.closeButton.addEventListener("click", () => this.close());
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.close();
    });
    this.retry.addEventListener("click", () => void this.start());
    this.filesButton.addEventListener("click", async () => {
      const selection = this.selection;
      if (!selection) return;
      this.filesButton.disabled = true;
      try {
        await openFiles(selection.room);
      } catch (error) {
        if (this.selection === selection) this.status.textContent = errorText(error);
      } finally {
        this.filesButton.disabled = false;
        if (this.selection === selection && document.activeElement === this.dialog) this.filesButton.focus();
      }
    });
    this.observer = new ResizeObserver(() => {
      const attempt = this.attempt;
      if (!attempt) return;
      attempt.fit.fit();
    });
    this.observer.observe(this.output);
  }

  hasRoom(room: Room) {
    return this.selection?.room === room;
  }

  focusFiles() {
    this.filesButton.focus();
  }

  open(room: Room, desk: Desk) {
    if (this.selection) return;
    this.selection = { room, desk };
    this.title.textContent = room.name;
    this.title.title = desk.title;
    this.dialog.showModal();
    void this.start();
  }

  verify(rooms: Room[]) {
    const target = this.selection;
    if (!target) return;
    const room = rooms.find((room) => room.id === target.room.id);
    if (!room?.desks.some((desk) => desk.id === target.desk.id)) {
      this.close();
      return "선택한 Orca 세션 또는 워크트리가 닫혀 터미널을 종료했습니다.";
    }
  }

  private async start() {
    const selection = this.selection;
    if (!selection || this.attempt) return;
    this.retry.hidden = true;
    this.cwd.textContent = selection.desk.title;
    this.status.textContent = "로컬 워크트리를 확인하는 중…";
    this.disposeView();
    await this.closing;
    if (this.selection !== selection || this.attempt) return;
    const terminal = new Terminal({
      fontFamily: "Menlo, Monaco, monospace",
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 3000,
      disableStdin: true,
      linkHandler: { activate: () => undefined },
      theme: { background: "#15251d", foreground: "#e8e5d7", cursor: "#f6cf92", selectionBackground: "#526f5d" },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(this.output);
    this.visibleTerminal = terminal;
    fit.fit();

    const opened = invoke<Opened>("terminal_open", { worktreeId: selection.room.id, cols: terminal.cols, rows: terminal.rows });
    const attempt: Attempt = { terminal, fit, opened, pending: [], pendingBytes: 0, writing: false };
    this.attempt = attempt;
    terminal.onResize(({ cols, rows }) => {
      if (attempt.id === undefined) return;
      void invoke("terminal_resize", { id: attempt.id, cols, rows }).catch((error: unknown) => {
        if (this.attempt === attempt) void this.finish(attempt, errorText(error));
      });
    });
    terminal.onData((data) => this.queue(attempt, new TextEncoder().encode(data)));
    terminal.onBinary((data) => this.queue(attempt, Uint8Array.from(data, (byte) => byte.charCodeAt(0))));
    try {
      const result = await opened;
      if (this.attempt !== attempt) return;
      attempt.id = result.id;
      this.cwd.textContent = result.cwd;
      this.status.textContent = "로컬 PTY 연결됨";
      terminal.options.disableStdin = false;
      if (!document.querySelector("dialog.editor[open]")) terminal.focus();
      await invoke("terminal_resize", { id: result.id, cols: terminal.cols, rows: terminal.rows });
      await this.read(attempt, result.id);
    } catch (error) {
      if (this.attempt === attempt) await this.finish(attempt, errorText(error));
    }
  }

  private async read(attempt: Attempt, id: number) {
    if (this.attempt !== attempt) return;
    try {
      const result = await invoke<ArrayBuffer>("terminal_read", { id });
      if (this.attempt !== attempt) return;
      const bytes = new Uint8Array(result);
      if (bytes[0] === 1) {
        await this.finish(attempt, "셸이 종료되었습니다.");
        return;
      }
      if (bytes.length > 1) {
        // Wait for xterm's parser before pulling more output.
        attempt.terminal.write(bytes.subarray(1), () => void this.read(attempt, id));
      } else {
        attempt.timer = window.setTimeout(() => void this.read(attempt, id), document.hidden ? 200 : 40);
      }
    } catch (error) {
      if (this.attempt === attempt) await this.finish(attempt, errorText(error));
    }
  }

  private queue(attempt: Attempt, bytes: Uint8Array) {
    if (attempt.id === undefined || this.attempt !== attempt) return;
    if (attempt.pendingBytes + bytes.length > 128 * 1024) {
      this.status.textContent = "입력이 너무 큽니다. 나누어 입력해 주세요.";
      return;
    }
    attempt.pending.push(bytes);
    attempt.pendingBytes += bytes.length;
    if (!attempt.writing) void this.write(attempt, attempt.id);
  }

  private async write(attempt: Attempt, id: number) {
    attempt.writing = true;
    try {
      while (this.attempt === attempt && attempt.pending.length) {
        const bytes = attempt.pending[0];
        const written = await invoke<number>("terminal_write", { id, bytes: Array.from(bytes.subarray(0, 8192)) });
        attempt.pendingBytes -= written;
        if (written === bytes.length) attempt.pending.shift();
        else attempt.pending[0] = bytes.subarray(written);
        if (written === 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } catch (error) {
      if (this.attempt === attempt) await this.finish(attempt, errorText(error));
    } finally {
      attempt.writing = false;
    }
  }

  private async finish(attempt: Attempt, message: string) {
    const selection = this.selection;
    this.status.textContent = message;
    attempt.terminal.options.disableStdin = true;
    // Preserve shell output until the dialog is closed or a new shell is requested.
    await this.release(attempt);
    if (selection && this.selection === selection && !this.attempt) {
      this.retry.hidden = false;
      if (!document.querySelector("dialog.editor[open]")) this.retry.focus();
    }
  }

  private release(attempt: Attempt) {
    this.attempt = undefined;
    clearTimeout(attempt.timer);
    const closing = attempt.opened.then(
      ({ id }) => invoke<void>("terminal_close", { id }),
      () => undefined,
    ).catch((error: unknown) => {
      if (this.selection) this.status.textContent = errorText(error);
    });
    this.closing = closing;
    return closing;
  }

  private close() {
    const selection = this.selection;
    if (!selection) return;
    this.selection = undefined;
    const attempt = this.attempt;
    if (attempt) void this.release(attempt);
    this.disposeView();
    this.dialog.close();
    this.restoreFocus(selection.desk);
  }

  private disposeView() {
    this.visibleTerminal?.dispose();
    this.visibleTerminal = undefined;
    this.output.replaceChildren();
  }

  private visibleTerminal?: Terminal;
}
