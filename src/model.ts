import type { WorkSlot } from "./commons.ts";
import { t } from "./text.ts";

export const states = {
  idle: { color: "#66615e" },
  running: { color: "#307259" },
  exited: { color: "#9b640d" },
  unknown: { color: "#a14533" },
};
export const outsideColor = "#5b6f94";

export type SessionState = keyof typeof states;
export type Agent = "codex" | "claude-code" | "shell";

export function agentName(agent?: Agent) {
  if (agent === "codex") return t.codexName;
  if (agent === "claude-code") return t.claudeName;
  if (agent === "shell") return t.shellName;
}

// A session stopped for input or confirmation.
export type WaitKind = "permission" | "question" | "confirmation";

export interface Desk {
  id: string;
  title: string;
  agent?: string;
  activityUnknown?: boolean;
  activityMessage?: string;
  sessionId?: number | null;
  taskObservation?: { sessionId: number; unconfirmed: boolean };
  state: SessionState;
  // The process ended, or it runs on after its answer was finished.
  resting: boolean;
  waiting?: WaitKind;
  // The user took the raised hand down for a while. The wait goes on.
  lowered?: boolean;
}

export interface Room {
  id: string;
  checkoutKey?: string | null;
  projectId: string;
  name: string;
  project: string;
  // Null when no branch is checked out.
  branch: string | null;
  path: string;
  // It holds the repository, so it cannot be removed.
  main?: boolean;
  git: boolean;
  state: SessionState;
  sessionId: number | null;
  liveSessions?: number;
  agent?: Agent;
  // Another app started it. There is no session to open, and only that it runs is known.
  outside?: { id: string; folder: string; started: number; registered: boolean };
}

export interface Section {
  room: Room;
  slot?: WorkSlot;
  desk: Desk;
  place?: Room;
  sessionKey?: string;
  activityKey?: string;
  signName?: string;
  // When the conversation of an open session began.
  since?: number;
}

// An open session has a seat. An inactive workspace waits at the edge of the forest.
export type SeatedSection = Section & { slot: WorkSlot };

export function isSeated(section: Section): section is SeatedSection {
  return section.slot !== undefined;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  // Why its worktrees cannot be shown, and why it cannot be taken off the list now.
  problem: Fault | null;
  blocked: Fault | null;
}

// What went wrong, as src-tauri/src/fault.rs names it.
export interface Fault {
  code: keyof typeof t.faults;
  value?: string;
  // What Git or the system said.
  detail?: string;
  cause?: Fault;
}

export interface Warning {
  project: string | null;
  worktree: string | null;
  fault: Fault;
}

// What src-tauri/src/workspace.rs says about a damaged project list.
export interface Damage {
  missing?: boolean;
  // Names this damage and this backup. Restoring is refused when either is another by then.
  stamp: string;
  backup: { saved: number; projects: { name: string; path: string }[] } | null;
  // Later backups that cannot be used.
  skipped: number;
}

// A sentence that stays on the screen is kept as this, and read again when the language changes.
export type Said = () => string;

export interface Recovery {
  original: string | null;
  path: string | null;
  removedPath?: string | null;
  remove?: string | null;
  preview?: string | null;
  created?: number | null;
  removed?: boolean;
  changed: boolean;
  interrupted: boolean;
  unreadable?: boolean;
}

export interface RecoveryHistory {
  entries: Recovery[];
  fault?: Fault | null;
}

export interface Snapshot {
  rooms: Room[];
  projects: Project[];
  projectCount: number;
  warnings: Warning[];
  keptRemovals?: Fault[];
  recoveries?: Recovery[];
  recoveryFault?: Fault | null;
  draftNotice?: boolean;
  retainedMissingSessions?: number[];
}

export function sectionName({ room }: Section) {
  return room.name;
}

export function branchName({ branch, git, name }: Room) {
  return git === false ? name : branch ?? t.detached;
}

export function isFault(error: unknown): error is Fault {
  return typeof error === "object" && error !== null && "code" in error && Object.hasOwn(t.faults, String(error.code));
}

export function errorText(error: unknown): string {
  if (!isFault(error)) {
    const said = typeof error === "string" ? error : error instanceof Error ? error.message : "";
    return withDetail(t.faults.noAnswer, said);
  }
  const sentence = t.faults[error.code] as string | ((value: string) => string);
  const text = typeof sentence === "string" ? sentence : sentence(error.value ?? "");
  return withDetail(error.cause ? `${text} ${errorText(error.cause)}` : text, error.detail);
}

function withDetail(text: string, detail?: string) {
  return detail ? `${text} ${t.details}: ${detail}` : text;
}

export function warningText({ project, worktree, fault }: Warning) {
  const place = [project, worktree].filter(Boolean).join(" / ");
  return [place, errorText(fault)].filter(Boolean).join(" · ");
}
