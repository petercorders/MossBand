export const states = {
  working: { label: "작업 중", color: "#307259" },
  waiting: { label: "입력 대기", color: "#9b640d" },
  blocked: { label: "막힘", color: "#a14533" },
  done: { label: "완료", color: "#477332" },
  unknown: { label: "미확인", color: "#66615e" },
};

export interface Desk {
  id: string;
  title: string;
  agent: string;
  state: keyof typeof states;
}

export interface Room {
  id: string;
  name: string;
  project: string | null;
  desks: Desk[];
}

export interface Section {
  room: Room;
  desks: Desk[];
  part: number;
  parts: number;
}

export interface Snapshot {
  rooms: Room[];
  partial: boolean;
}

export function sectionName({ room, part, parts }: Section) {
  return parts > 1 ? `${room.name} (${part + 1}/${parts})` : room.name;
}
