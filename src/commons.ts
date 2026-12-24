import type { SessionState } from "./model";

const sitesPerSquare = 4;
const siteSpacing = 4.4;
export const squareLength = sitesPerSquare * siteSpacing;
export const departmentColors = [0xb64d46, 0xeab750, 0x657296, 0x4e8a7f];
export const bridgeX = -0.35;
export const benchSpot = { x: 2.15, z: 6.46, height: 0.49 };
export const logBench = { x: 0, z: 0.03, height: 0.53, length: 5.1 };

type Point = readonly [x: number, z: number];
export const workSites = {
  chop: { worker: [-0.45, -0.22], target: [0.48, 0.31] },
  haul: { worker: [-0.84, -0.26], target: [1.05, -0.23] },
  water: { worker: [-0.62, -0.32], target: [0.54, 0.47] },
} as const satisfies Record<string, { worker: Point; target: Point }>;
const siteOrder = ["chop", "haul", "water", "chop", "water", "haul", "chop", "haul", "water"] as const;

export function squareRange(square: number) {
  const start = square * sitesPerSquare;
  return [start, start + sitesPerSquare] as const;
}

export function roomSlot(index: number) {
  const square = Math.floor(index / sitesPerSquare);
  const x = (index % sitesPerSquare - 1.5) * siteSpacing;
  const origin = square * squareLength;
  const z = -2.55 + (index % 2 ? 0.64 : -0.28) + 0.32 * Math.sin((origin + x) * 0.39);
  return { x, z, index, square, origin, kind: siteOrder[index % siteOrder.length] };
}

export type RoomSlot = ReturnType<typeof roomSlot>;

export function creekZ(x: number) {
  return 3.24 + 0.57 * Math.sin(x * 0.27) + 0.17 * Math.sin(x * 0.69);
}

export function creekWidth(x: number) {
  return 0.96 + 0.12 * Math.cos(x * 0.58);
}

export function trailZ(x: number) {
  return creekZ(x) - 2.05 + 0.08 * Math.sin(x * 0.8);
}

export function bridgeLift(z: number) {
  const radius = Math.abs(z - creekZ(bridgeX)) / 1.65;
  return Math.max(0, 0.36 * (1 - radius * radius));
}

export type ResidentPosition = {
  x: number; z: number; y: number; face: number; action: "work" | "walk" | "rest";
  stride?: number; carrying?: boolean;
};

function riverPath(from: number, to: number, center: (x: number) => number): Point[] {
  const steps = Math.max(1, Math.ceil(Math.abs(to - from) / 0.68));
  return Array.from({ length: steps }, (_, step) => {
    const x = from + (to - from) * (step + 1) / steps;
    return [x, center(x)];
  });
}

export function southTrailZ(x: number) {
  return creekZ(x) + 2.08;
}

function walkPath(targets: Point[]) {
  let total = 0;
  const legs = targets.slice(1).flatMap(([x, z], i) => {
    const [fromX, fromZ] = targets[i];
    const length = Math.hypot(x - fromX, z - fromZ);
    if (length < 1e-6) return [];
    const leg = { fromX, fromZ, x, z, length, start: total, face: Math.atan2(x - fromX, z - fromZ) };
    total += length;
    return [leg];
  });
  return { total, legs };
}

function makeOuting(index: number) {
  const { x, z, kind } = roomSlot(index);
  const [dx, dz] = workSites[kind].worker;
  const approachX = x - 1.25;
  return walkPath([
    [x + dx, z + dz], [approachX, z + 0.12], [approachX, trailZ(approachX)],
    ...riverPath(approachX, bridgeX, trailZ), [bridgeX, southTrailZ(bridgeX)],
    ...riverPath(bridgeX, benchSpot.x, southTrailZ), [benchSpot.x, benchSpot.z + 0.24], [benchSpot.x, benchSpot.z],
  ]);
}

const outings = Array.from({ length: sitesPerSquare }, (_, index) => makeOuting(index));
const restSeconds = 3.5;
const walkSpeed = 1.40;
const haulCycle = 6;
// Depart when the wood carrier is back at the pickup point.
const outingWindow = haulCycle * Math.ceil((Math.max(...outings.map(({ total }) => total))
  * 2 / walkSpeed + restSeconds + 3) / haulCycle);

function atWork(slot: RoomSlot, time: number, steady: boolean): ResidentPosition {
  const { worker: [dx, dz], target: [tx, tz] } = workSites[slot.kind];
  const x = slot.x + dx;
  const z = slot.z + dz;
  const face = Math.atan2(tx - dx, tz - dz);
  const phase = time % haulCycle;
  if (slot.kind !== "haul" || steady || phase < 0.55) return { x, z, face, y: 0, action: "work" };
  const outward = Math.min(1, Math.max(0, (phase - 0.55) / 2.15));
  const returning = Math.min(1, Math.max(0, (phase - 3.3) / 2.15));
  const progress = outward - returning;
  const moving = (outward > 0 && outward < 1) || (returning > 0 && returning < 1);
  return {
    x: x + (tx - dx - 0.56) * progress, z, y: 0,
    face: phase > 3.3 && phase < 5.45 ? face - Math.PI : face,
    action: "work", stride: moving ? Math.sin(time * 8.7) * 0.54 : 0,
    carrying: phase >= 0.55 && phase < 3.18,
  };
}

export function residentPosition(slot: RoomSlot, time: number, started: number, steady: boolean): ResidentPosition {
  // Wait for the next pickup if the session starts in the middle of a haul.
  const work = (pause = false) => atWork(slot, time, steady || pause || time < Math.ceil(started / haulCycle) * haulCycle);
  const outing = outings[slot.index];
  if (steady || !outing) return work();

  // Neighbors take turns using the bridge and the shared shelter.
  const schedule = time - 18 - slot.index * outingWindow;
  const cycle = outingWindow * outings.length;
  if (schedule < 0) return work();
  const elapsed = schedule % cycle;
  if (elapsed >= outingWindow || time - elapsed < started + 12) return work();
  const walkSeconds = outing.total / walkSpeed;
  if (elapsed >= walkSeconds * 2 + restSeconds) {
    const finished = time - elapsed + walkSeconds * 2 + restSeconds;
    return work(time < Math.ceil(finished / haulCycle) * haulCycle);
  }
  if (elapsed >= walkSeconds && elapsed < walkSeconds + restSeconds) {
    return { x: benchSpot.x, z: benchSpot.z, y: benchSpot.height - 0.66, face: 0, action: "rest" };
  }
  const returning = elapsed >= walkSeconds;
  const distance = (returning ? walkSeconds * 2 + restSeconds - elapsed : elapsed) * walkSpeed;
  return walkPosition(outing, distance, slot.origin, returning);
}

function walkPosition(path: ReturnType<typeof walkPath>, distance: number, origin: number, returning = false): ResidentPosition {
  const leg = path.legs.find(({ start, length }) => distance <= start + length) ?? path.legs.at(-1)!;
  const fraction = Math.min(1, (distance - leg.start) / leg.length);
  const x = leg.fromX + (leg.x - leg.fromX) * fraction;
  const z = leg.fromZ + (leg.z - leg.fromZ) * fraction;
  const y = Math.abs(origin + x - bridgeX) < 0.55 ? bridgeLift(z) : 0;
  return { x, z, y, face: leg.face + (returning ? Math.PI : 0), action: "walk" };
}

export function logSeat(slot: RoomSlot): ResidentPosition {
  const seat = slot.index % sitesPerSquare;
  return { x: logBench.x + (seat - (sitesPerSquare - 1) / 2) * 1.16, z: logBench.z,
    y: logBench.height - 0.66, face: 0, action: "rest" };
}

const benchWalkSpeed = 2.5;

function benchPath(slot: RoomSlot, from: ResidentPosition, toSeat: boolean) {
  const seat = logSeat(slot);
  const work = atWork(slot, 0, true);
  const approach: Point = [slot.x - 1.36, slot.z + 0.12];
  const behind = logBench.z - 0.83;
  const flank = logBench.x + (slot.x < logBench.x ? -1 : 1) * (logBench.length / 2 + 0.68);
  const trail = (x: number) => trailZ(slot.origin + x);
  const front = (x: number) => Math.max(trail(x), logBench.z + 0.61);
  const northOfBench = from.z < logBench.z - 0.38;
  const path: Point[] = [[from.x, from.z]];
  let trailEntry = from.x;
  if (slot.square === 0 && from.z > creekZ(from.x) - creekWidth(from.x)) {
    // An exit or restart can arrive while a resident is using the old bridge or shelter.
    if (Math.abs(from.x - bridgeX) > 0.12) {
      path.push([from.x, southTrailZ(from.x)], ...riverPath(from.x, bridgeX, southTrailZ));
    }
    path.push([bridgeX, trail(bridgeX)]);
    trailEntry = bridgeX;
  }
  if (toSeat) {
    if (northOfBench) {
      if (from.action === "work") path.push(approach);
      path.push([path.at(-1)![0], behind], [flank, behind], [flank, front(flank)]);
      trailEntry = flank;
    }
    path.push([trailEntry, front(trailEntry)]);
    path.push(...riverPath(trailEntry, seat.x, front), [seat.x, seat.z]);
  } else {
    const atWorkEntrance = from.z <= behind && Math.abs(from.x - approach[0]) < 1.1;
    if (atWorkEntrance) {
      if (from.z > approach[1]) path.push(approach);
    } else {
      if (!northOfBench) {
        path.push([trailEntry, front(trailEntry)], ...riverPath(trailEntry, flank, front), [flank, behind]);
      }
      path.push([path.at(-1)![0], behind], [approach[0], behind], approach);
    }
    path.push([work.x, work.z]);
  }
  return walkPath(path);
}

export class ResidentMotion {
  private readonly slot: RoomSlot;
  private state: SessionState;
  private started: number;
  private trip?: { at: number; path: ReturnType<typeof walkPath> };

  constructor(slot: RoomSlot, state: SessionState, time: number) {
    this.slot = slot;
    this.state = state;
    this.started = time;
  }

  get workStarted() {
    return this.started;
  }

  get inTransit() {
    return this.trip !== undefined;
  }

  moving(now: number) {
    return this.trip !== undefined && (now - this.trip.at) * benchWalkSpeed < this.trip.path.total;
  }

  settle(time: number) {
    if (this.trip && this.state === "running") this.started = time;
    this.trip = undefined;
  }

  setState(state: SessionState, time: number, now: number, reduced: boolean) {
    if (state === this.state) return;
    const previous = this.state;
    const toSeat = state === "exited";
    if (!reduced && previous !== "idle" && state !== "idle" && toSeat !== (previous === "exited")) {
      const path = benchPath(this.slot, this.position(time, now, false), toSeat);
      this.trip = path.total > 0 ? { at: now, path } : undefined;
    } else if (state === "idle" || previous === "idle" || reduced) {
      this.settle(time);
    }
    this.state = state;
    if (state === "running") this.started = time;
  }

  position(time: number, now: number, reduced: boolean): ResidentPosition {
    if (!reduced && this.trip && this.moving(now)) {
      return walkPosition(this.trip.path, Math.max(0, now - this.trip.at) * benchWalkSpeed, this.slot.origin);
    }
    this.settle(time);
    return this.state === "exited" ? logSeat(this.slot)
      : residentPosition(this.slot, time, this.started, reduced || this.state !== "running");
  }
}
