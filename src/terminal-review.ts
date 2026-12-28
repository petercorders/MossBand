import { invoke } from "@tauri-apps/api/core";
import type { Terminal } from "@xterm/xterm";
import { newNoteId } from "./changes-notes";

export type ReviewStatus = "ready" | "ended" | "waiting" | "working" | "occupied" | "unavailable"
  | "manual" | "unverified" | "checking" | "invalidText" | "sent" | "rejected" | "uncertain";

export interface ReviewConnection {
  status(): Promise<ReviewStatus>;
  send(message: string, current: () => boolean): Promise<ReviewStatus>;
}

interface Target {
  worktreeId: string;
  id: number;
  terminal: Terminal;
  position(): number;
  current(): boolean;
  settled(): boolean;
}

const composerPrompt = /^\s*[›»❯>] +$/u;

// Read the live cells around Codex's input cursor. Its idle status can coexist with an overlay
// or a draft. The dim placeholder, caret and gutter identify the standard empty composer.
function composer(target: Target): ReviewStatus {
  const terminal = target.terminal;
  if (!terminal.modes.bracketedPasteMode) return "unavailable";
  const buffer = terminal.buffer.active;
  const row = buffer.getLine(buffer.baseY + buffer.cursorY);
  if (!row) return "unavailable";
  if (!composerPrompt.test(row.translateToString(false, 0, buffer.cursorX))) {
    return /^\s*[›»❯>] +\S/.test(row.translateToString(true)) ? "occupied" : "unavailable";
  }
  const text = row.translateToString(true, buffer.cursorX);
  if (row.getCell(buffer.cursorX)?.isDim() && /^Ask Codex to do anything\s*$/u.test(text)) return "ready";
  return text ? "occupied" : "unavailable";
}

export function reviewConnection(target?: Target, fallback: ReviewStatus = "ended"): ReviewConnection {
  if (!target) return { status: async () => fallback, send: async () => fallback };
  const call = (action: { kind: "status"; position: number }
    | { kind: "send"; position: number; message: string; attempt: string }) =>
    invoke<{ kind: ReviewStatus }>("terminal_review", { worktreeId: target.worktreeId, id: target.id, action });

  const status = async (): Promise<ReviewStatus> => {
    if (!target.current()) return "ended";
    const position = target.position();
    const screen = target.settled() ? composer(target) : "checking";
    try {
      const { kind } = await call({ kind: "status", position });
      if (!target.current()) return "ended";
      if (kind === "ready" || kind === "unverified" && screen === "occupied") {
        return target.position() === position ? screen : "checking";
      }
      return kind;
    } catch {
      return "unavailable";
    }
  };

  return {
    status,
    async send(message, current) {
      const checked = await status();
      if (checked !== "ready") return checked;
      if (!current() || !target.current()) return "ended";
      if (!target.settled() || composer(target) !== "ready") return "checking";
      try {
        const { kind } = await call({ kind: "send", position: target.position(), message, attempt: newNoteId() });
        return kind;
      } catch {
        // IPC can fail after Codex has accepted a turn. Retain the message and never replay it.
        return "uncertain";
      }
    },
  };
}
