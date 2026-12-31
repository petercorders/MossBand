import type { SessionState } from "./model";

export const seatsPerSite = 4;
export const workKinds = ["chop", "haul", "water", "fish", "gather", "cook", "mushroom", "basket", "beekeeping", "pottery"] as const;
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

// A release that doesn't recognize a kind would give up the seat. Save a kind it knows in the
// seat list, with a note that the current release uses to recover the real kind.
const standIns: Partial<Record<WorkKind, WorkKind>> = { gather: "water", cook: "chop", mushroom: "water", basket: "haul", beekeeping: "water", pottery: "chop" };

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
  // The six-kind release rewrites its notes. Keep newer notes under their own storage key.
  const craftNotes: Note[] = [];
  // The eight-kind release also rewrites craftNotes.
  const groveNotes: Note[] = [];
  const seats = reservations.map((entry) => {
    const standIn = standIns[entry.kind];
    if (!standIn) return entry;
    const { id, site, kind } = entry;
    const list = kind === "gather" || kind === "cook" ? notes
      : kind === "mushroom" || kind === "basket" ? craftNotes : groveNotes;
    list.push({ id, site, kind });
    return { ...entry, kind: standIn };
  });
  return { seats: JSON.stringify(seats), notes: JSON.stringify(notes), craftNotes: JSON.stringify(craftNotes), groveNotes: JSON.stringify(groveNotes) };
}

export function parseReservations(
  json: string | null, notes: string | null = null, craftNotes: string | null = null, groveNotes: string | null = null,
): Reservation[] {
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
  for (const note of [...parseList(notes), ...parseList(craftNotes), ...parseList(groveNotes)] as (Partial<Note> | null)[]) {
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

function chooseSeat(reservations: Reservation[], kind: WorkKind, alone = false): Seat {
  const occupied = new Map<number, Set<number>>();
  const sameKind = new Set<number>();
  const extensions = new Set(reservations.filter(({ id }) => id.includes(".")).map(({ site }) => site));
  for (const entry of reservations) {
    occupied.set(entry.site, (occupied.get(entry.site) ?? new Set<number>()).add(entry.seat));
    if (entry.kind === kind) sameKind.add(entry.site);
  }
  const sites = [...sameKind].sort((a, b) => a - b);
  for (const site of sites) {
    if (alone || extensions.has(site)) continue;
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

// Agents that other apps started have seats only while they run. The dot keeps other places off their sites.
const outsidePrefix = "outside.";
export const outsideSeat = (id: string) => outsidePrefix + id;
export const isOutside = (id: string) => id.startsWith(outsidePrefix);

// The first PTY earns a seat. The seat belongs to the worktree until it leaves the forest,
// even when the app has closed all of its PTYs. Incomplete snapshots can't remove it.
export function reserveSeats(
  saved: Reservation[], worktrees: { id: string; project: string; state: SessionState }[], complete: boolean,
) {
  const ids = new Set(worktrees.map(({ id }) => id));
  const reservations = complete ? saved.filter(({ id }) => isOutside(id) || ids.has(id.split(".", 1)[0])) : [...saved];
  const reserved = new Set(reservations.map(({ id }) => id));
  for (const { id, project, state } of worktrees) {
    if (state === "idle" || reserved.has(id)) continue;
    const guests = reservations.filter((entry) => isOutside(entry.id) && entry.project === id);
    if (guests.length) {
      const belongs = (one: string) => guests.some((guest) => guest.id === one);
      reservations.push(seatBeside(reservations, { ...guests[0], project }, [id], belongs).find((entry) => entry.id === id)!);
    } else reservations.push({ id, project, ...chooseSeat(reservations, chooseKind(reservations, project)) });
  }
  return reservations.sort((a, b) => a.site - b.site || a.seat - b.seat);
}

// The reservation belongs to the tab key, not its position in the tab strip.
export function reserveSessionSeats(saved: Reservation[], place: string, keys: string[]) {
  const root = saved.find(({ id }) => id === place);
  if (!root) return saved;
  const open = new Set(keys);
  const belongs = (id: string) => id.startsWith(place + ".");
  const seats = saved.filter(({ id }) => !belongs(id) || open.has(id));
  return seatBeside(seats, root, keys, belongs);
}

// Each group is a place with the agents that run there. They sit with the sessions of a workspace that
// has a seat, and otherwise at a worksite of their own.
export function reserveOutsideSeats(saved: Reservation[], groups: { key: string; ids: string[] }[]) {
  const places = new Map(groups.flatMap(({ key, ids }) => ids.map((id) => [id, key] as const)));
  let seats = saved.flatMap((entry) => {
    if (!isOutside(entry.id)) return [entry];
    // The place is another one once its folder was added.
    const project = places.get(entry.id);
    return project === undefined ? [] : [{ ...entry, project }];
  });
  for (const { key, ids } of groups) {
    const own = new Set(ids);
    let root = seats.find(({ id }) => id === key) ?? seats.find(({ id }) => own.has(id));
    if (!root) {
      root = { id: ids[0], project: key, ...chooseSeat(seats, chooseKind(seats, key), true) };
      seats = [...seats, root];
    }
    seats = seatBeside(seats, { ...root, project: key }, ids, (id) => own.has(id) || id.startsWith(key + "."));
  }
  return seats;
}

function seatBeside(saved: Reservation[], root: Reservation, keys: string[], belongs: (id: string) => boolean) {
  const seats = [...saved];
  const bySite = new Map<number, Set<number>>();
  const own = new Set([root.site]);
  const reserved = new Set<string>();
  for (const { id, site, seat } of seats) {
    let taken = bySite.get(site);
    if (!taken) bySite.set(site, taken = new Set());
    taken.add(seat);
    reserved.add(id);
    if (belongs(id)) own.add(site);
  }
  for (const id of keys) {
    if (reserved.has(id)) continue;
    const sites = [...own].sort((a, b) => Math.abs(a - root.site) - Math.abs(b - root.site) || b - a);
    let site = sites.find((site) => bySite.get(site)!.size < seatsPerSite);
    for (let distance = 1; site === undefined; distance++) {
      site = sites.flatMap((site) => [site + distance, site - distance])
        .find((site) => site >= (root.kind === "fish" ? 1 : 0) && !bySite.has(site));
    }
    const taken = bySite.get(site) ?? new Set<number>();
    const seat = Array.from({ length: seatsPerSite }, (_, i) => i).find((i) => !taken.has(i))!;
    taken.add(seat);
    bySite.set(site, taken);
    own.add(site);
    seats.push({ id, project: root.project, kind: root.kind, site, seat });
  }
  return seats.sort((a, b) => a.site - b.site || a.seat - b.seat);
}
