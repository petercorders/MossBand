import type { WorkSlot } from "./commons";

export const states = {
  idle: { label: "시작 전", color: "#66615e" },
  running: { label: "프로세스 실행 중", color: "#307259" },
  exited: { label: "프로세스 종료", color: "#9b640d" },
  unknown: { label: "상태 미확인", color: "#a14533" },
};

export type SessionState = keyof typeof states;

// Codex stopped until the user approves something or answers a question.
export type WaitKind = "permission" | "question";

export interface Desk {
  id: string;
  title: string;
  agent: string;
  state: SessionState;
  // The process ended, or it runs on after its answer was finished.
  resting: boolean;
  waiting?: WaitKind;
  // The user took the raised hand down for a while. The wait goes on.
  lowered?: boolean;
}

export interface Room {
  id: string;
  projectId: string;
  name: string;
  project: string;
  branch: string;
  path: string;
  state: SessionState;
}

export interface Section {
  room: Room;
  slot?: WorkSlot;
  desk: Desk;
}

// A worktree gets a place in the forest once its PTY has started.
export type SeatedSection = Section & { slot: WorkSlot };

export function isSeated(section: Section): section is SeatedSection {
  return section.slot !== undefined;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  // Why its worktrees cannot be shown, and why it cannot be taken off the list now.
  problem: string | null;
  blocked: string | null;
}

export interface Snapshot {
  rooms: Room[];
  projects: Project[];
  projectCount: number;
  warnings: string[];
}

export function sectionName({ room }: Section) {
  return room.name;
}

export function errorText(error: unknown) {
  return typeof error === "string" && error ? error
    : error instanceof Error ? error.message : "요청 결과를 확인할 수 없습니다.";
}
