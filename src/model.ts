import type { WorkSlot } from "./commons";

export const states = {
  idle: { label: "시작 전", color: "#66615e" },
  running: { label: "프로세스 실행 중", color: "#307259" },
  exited: { label: "프로세스 종료", color: "#9b640d" },
  unknown: { label: "상태 미확인", color: "#a14533" },
};

export type SessionState = keyof typeof states;

export interface Desk {
  id: string;
  title: string;
  agent: string;
  state: SessionState;
}

export interface Room {
  id: string;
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

export interface Snapshot {
  rooms: Room[];
  projectCount: number;
  warnings: string[];
}

export function sectionName({ room }: Section) {
  return room.name;
}

// The terminal title that the session itself sent, without its spinner.
// A title that only repeats the worktree or project name says nothing new.
export function sessionTitle(raw: string, room: Room) {
  const title = raw.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\s]+/gu, " ").replace(/^[\u2800-\u28ff\s]+/u, "").trim();
  return title === room.name || title === room.project ? "" : [...title].slice(0, 160).join("");
}

export function errorText(error: unknown) {
  return typeof error === "string" && error ? error
    : error instanceof Error ? error.message : "요청 결과를 확인할 수 없습니다.";
}
