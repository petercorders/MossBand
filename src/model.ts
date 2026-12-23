export const states = {
  working: { label: "작업 중", color: "#23684c", lamp: 0x72eaaf },
  waiting: { label: "대기", color: "#78511d", lamp: 0xffcf77 },
  blocked: { label: "막힘", color: "#963f32", lamp: 0xff946c },
  done: { label: "완료", color: "#455b67", lamp: 0xa2c6d9 },
  unknown: { label: "미확인", color: "#5a5665", lamp: 0xc5b6d6 },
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
