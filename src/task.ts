import { invoke } from "@tauri-apps/api/core";
import { newNoteId } from "./changes-notes";
import { errorText, isFault } from "./model";
import { t } from "./text";
import type { Agent } from "./model";
import "./task.css";

export type DraftStage = "creating" | "ready" | "starting" | "failed" | "creationUnknown" | "uncertain";
export interface AssignmentDraft {
  id: string;
  text: string;
  name: string;
  checkout: string | null;
  stage: DraftStage;
  agent?: Agent;
}

export function instruction(text: string, replaces?: string) {
  return { id: newNoteId(), text, replaces };
}

export function writingTask(input: HTMLTextAreaElement, changed: () => void) {
  let composing = false;
  let settling = false;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => {
    composing = false;
    // The Enter that confirmed the IME candidate can also submit a containing form.
    settling = true;
    setTimeout(() => { settling = false; changed(); }, 0);
  });
  input.addEventListener("input", () => { if (!composing) changed(); });
  return () => composing || settling;
}

export function taskIssue(text: string, agent: Agent = "codex") {
  if (!text.trim()) return "";
  if (text.length > 32 * 1024 || new TextEncoder().encode(text).length > 32 * 1024) return t.faults.taskTooLarge;
  if (agent === "codex" && text.startsWith("!")) return t.faults.taskShellEscape;
  if (agent === "claude-code" && text.trimStart().startsWith("/")) return t.faults.taskSlashCommand;
  if (/[\x00\r]/u.test(text)) return t.faults.taskInvalid;
  return "";
}

export function outcomeUnknown(error: unknown) {
  return !isFault(error) || ["noAnswer", "taskUncertain", "taskStorage", "worktreePartlyCreated"].includes(error.code);
}

export function taskDrafts(secondary?: boolean) {
  return invoke<AssignmentDraft[]>("task_drafts", secondary ? { secondary } : undefined);
}

export function taskUnknown(agent?: Agent) {
  return agent === "claude-code" ? t.claudeTaskUnknown : t.taskUnknown;
}

export function draftStage(stage: DraftStage, agent?: Agent) {
  if (stage === "uncertain") return taskUnknown(agent);
  const message = {
    failed: t.taskFailed,
    ready: t.taskRetained,
    creating: t.taskInProgress,
    starting: t.taskInProgress,
    creationUnknown: t.taskCreationInterrupted,
  }[stage];
  return agent === "claude-code" ? `${t.claudeName} · ${message}` : message;
}

export async function showTaskDrafts(root: HTMLElement, status: HTMLElement, current: () => boolean) {
  const drafts = await taskDrafts().catch((error: unknown) => {
    if (current()) status.textContent = errorText(error);
    return undefined;
  });
  if (!current() || !drafts) return;
  status.textContent = drafts.length ? "" : t.taskNoDrafts;
  root.replaceChildren(...drafts.map((draft) => {
    const row = document.createElement("li");
    const label = document.createElement("label");
    const text = document.createElement("textarea");
    const state = document.createElement("p");
    const discard = document.createElement("button");
    text.value = draft.text;
    text.readOnly = true;
    text.rows = 2;
    label.textContent = draft.name;
    label.append(text);
    state.textContent = draftStage(draft.stage, draft.agent);
    discard.type = "button";
    discard.textContent = t.taskDiscard;
    discard.setAttribute("aria-label", t.taskDiscardNamed(draft.name));
    discard.disabled = draft.stage === "creating" || draft.stage === "starting";
    discard.onclick = async () => {
      discard.disabled = true;
      try {
        await invoke("task_discard", { id: draft.id });
        if (!current()) return;
        const next = row.nextElementSibling ?? row.previousElementSibling;
        row.remove();
        if (!root.childElementCount) status.textContent = t.taskNoDrafts;
        (next?.querySelector("textarea") ?? status).focus();
      } catch (error) {
        if (!current()) return;
        status.textContent = errorText(error);
        discard.disabled = false;
        discard.focus();
      }
    };
    row.append(label, state, discard);
    return row;
  }));
}
