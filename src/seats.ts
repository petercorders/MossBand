import type { SessionState } from "./model";

export const seatsPerSite = 4;
export const workKinds = ["chop", "haul", "water", "fish", "gather", "cook"] as const;
export type WorkKind = typeof workKinds[number];

export interface Seat {
  kind: WorkKind;
  site: number;
  seat: number;
}

export interface Reservation extends Seat {
  id: string;
  project: string;
}

// Versions that only know the first four kinds give up a seat of any other kind. For them such a site is
// saved as one of the four, and a note beside it says what is done there. They leave that note alone.
const standIns: Partial<Record<WorkKind, WorkKind>> = { gather: "water", cook: "chop" };

type Note = Pick<Reservation, "id" | "site" | "kind">;

const isIndex = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function parseList(json: string | null): unknown[] {
  try {
    const saved: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

export function describeReservations(reservations: Reservation[]) {
  const notes: Note[] = [];
  const seats = reservations.map((entry) => {
    const standIn = standIns[entry.kind];
    if (!standIn) return entry;
    notes.push({ id: entry.id, site: entry.site, kind: entry.kind });
    return { ...entry, kind: standIn };
  });
  return { seats: JSON.stringify(seats), notes: JSON.stringify(notes) };
}

export function parseReservations(json: string | null, notes: string | null = null): Reservation[] {
  const saved = parseList(json) as (Partial<Reservation> | null)[];
  const ids = new Set<string>();
  const taken = new Set<string>();
  const kinds = new Map<number, WorkKind>();
  const reservations = saved.flatMap((entry) => {
    if (!entry) return [];
    const { id, project, kind, site, seat } = entry;
    if (typeof id !== "string" || typeof project !== "string" || !kind || !workKinds.includes(kind) ||
        !isIndex(site) || !isIndex(seat) || seat >= seatsPerSite || (kind === "fish" && site === 0)) return [];
    const place = `${site}/${seat}`;
    if (ids.has(id) || taken.has(place) || (kinds.get(site) ?? kind) !== kind) return [];
    ids.add(id);
    taken.add(place);
    kinds.set(site, kind);
    return [{ id, project, kind, site, seat }];
  });
  // A note counts while the resident it names still has a seat there. An older version may have seated
  // others beside them since, and they all do the same work.
  for (const note of parseList(notes) as (Partial<Note> | null)[]) {
    if (!note?.kind || !Object.hasOwn(standIns, note.kind)) continue;
    const { id, site, kind } = note;
    if (reservations.some((entry) => entry.id === id && entry.site === site && entry.kind === standIns[kind])) {
      for (const entry of reservations) if (entry.site === site) entry.kind = kind;
    }
  }
  return reservations;
}

// Keep the kinds even within the project first, then across the whole forest.
function chooseKind(reservations: Reservation[], project: string): WorkKind {
  const load = (kind: WorkKind) => {
    const sameKind = reservations.filter((entry) => entry.kind === kind);
    return { own: sameKind.filter((entry) => entry.project === project).length, all: sameKind.length };
  };
  return workKinds.reduce((least, kind) => {
    const a = load(kind);
    const b = load(least);
    return (a.own - b.own || a.all - b.all) < 0 ? kind : least;
  });
}

function chooseSeat(reservations: Reservation[], kind: WorkKind): Seat {
  const occupied = new Map<number, Set<number>>();
  const sameKind = new Set<number>();
  for (const entry of reservations) {
    occupied.set(entry.site, (occupied.get(entry.site) ?? new Set<number>()).add(entry.seat));
    if (entry.kind === kind) sameKind.add(entry.site);
  }
  const sites = [...sameKind].sort((a, b) => a - b);
  for (const site of sites) {
    for (let seat = 0; seat < seatsPerSite; seat++) {
      if (!occupied.get(site)!.has(seat)) return { kind, site, seat };
    }
  }
  if (!sites.length) {
    if (kind === "fish") {
      // The first stretch of creek is shared with the bridge.
      let site = 1;
      while (occupied.has(site)) site++;
      return { kind, site, seat: 0 };
    }
    // Leave one clearing free so the previous kind of work can grow beside itself.
    return { kind, site: occupied.size ? Math.max(...occupied.keys()) + 2 : 0, seat: 0 };
  }
  for (let distance = 1; ; distance++) {
    const free = sites.flatMap((site) => [site + distance, site - distance])
      .find((site) => site >= (kind === "fish" ? 1 : 0) && !occupied.has(site));
    if (free !== undefined) return { kind, site: free, seat: 0 };
  }
}

// The first PTY earns a seat. The seat belongs to the worktree until it leaves the forest,
// even when the app has closed all of its PTYs. Incomplete snapshots can't remove it.
export function reserveSeats(
  saved: Reservation[], worktrees: { id: string; project: string; state: SessionState }[], complete: boolean,
) {
  const ids = new Set(worktrees.map(({ id }) => id));
  const reservations = complete ? saved.filter(({ id }) => ids.has(id)) : [...saved];
  const reserved = new Set(reservations.map(({ id }) => id));
  for (const { id, project, state } of worktrees) {
    if (state === "idle" || reserved.has(id)) continue;
    reservations.push({ id, project, ...chooseSeat(reservations, chooseKind(reservations, project)) });
  }
  return reservations.sort((a, b) => a.site - b.site || a.seat - b.seat);
}
