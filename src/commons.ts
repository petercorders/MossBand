import type { SessionState } from "./model";
import type { Seat, WorkKind } from "./seats";

// One terrain chunk holds one worksite: shared props, up to four seats and a log bench.
export const siteLength = 9.6;
export const departmentColors = [0xb64d46, 0xeab750, 0x657296, 0x4e8a7f];
export const bridgeX = -0.35;
export const benchSpot = { x: 2.15, z: 6.46, height: 0.49 };
export const logBench = { x: 0, z: 0.03, height: 0.53, length: 5.1 };
export const siteCenter = { x: 0, z: -3.33 };

type Point = readonly [x: number, z: number];
// Distances from the middle of the worksite and from each row. The two columns mirror each other.
export const workSites = {
  chop: { worker: [2.86, 0], target: [1.93, 0.42] },
  haul: { worker: [3.02, 0], target: [0.98, 0] },
  water: { worker: [2.36, 0], target: [1.05, 0] },
} as const satisfies Record<WorkKind, { worker: Point; target: Point }>;

// The row beside the trail fills first. Bench places keep the two columns from crossing.
const seats = [
  { side: -1, z: -2.12, bench: 0 },
  { side: 1, z: -2.28, bench: 3 },
  { side: -1, z: -4.54, bench: 1 },
  { side: 1, z: -4.40, bench: 2 },
];
const aisle = 4.1;

export function workSlot({ kind, site, seat }: Seat) {
  const { side, z, bench } = seats[seat];
  const { worker, target } = workSites[kind];
  return {
    kind, site, seat, bench, z, x: side * 2.28, lane: side * aisle,
    index: site * seats.length + seat, origin: site * siteLength, shade: (site + seat) % departmentColors.length,
    worker: { x: side * worker[0], z: z + worker[1] },
    target: { x: side * target[0], z: z + target[1] },
  };
}

export type WorkSlot = ReturnType<typeof workSlot>;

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

// The local trail bends around the front of the log bench.
function benchFront(origin: number) {
  return (x: number) => Math.max(trailZ(origin + x), logBench.z + 0.61);
}

function makeOuting({ worker, lane }: WorkSlot) {
  const front = benchFront(0);
  return walkPath([
    [worker.x, worker.z], [lane, worker.z], [lane, front(lane)],
    ...riverPath(lane, bridgeX, front), [bridgeX, southTrailZ(bridgeX)],
    ...riverPath(bridgeX, benchSpot.x, southTrailZ), [benchSpot.x, benchSpot.z + 0.24], [benchSpot.x, benchSpot.z],
  ]);
}

const outingsFor = (kind: WorkKind) => seats.map((_, seat) => makeOuting(workSlot({ kind, site: 0, seat })));
const outings = { chop: outingsFor("chop"), haul: outingsFor("haul"), water: outingsFor("water") };
const restSeconds = 3.5;
const walkSpeed = 1.40;
const haulCycle = 6;
// Depart when the wood carrier is back at the pickup point.
const outingWindow = haulCycle * Math.ceil((Math.max(...Object.values(outings).flat().map(({ total }) => total))
  * 2 / walkSpeed + restSeconds + 3) / haulCycle);

function atWork(slot: WorkSlot, time: number, steady: boolean): ResidentPosition {
  const { worker: { x, z }, target } = slot;
  const face = Math.atan2(target.x - x, target.z - z);
  const phase = time % haulCycle;
  if (slot.kind !== "haul" || steady || phase < 0.55) return { x, z, face, y: 0, action: "work" };
  const outward = Math.min(1, Math.max(0, (phase - 0.55) / 2.15));
  const returning = Math.min(1, Math.max(0, (phase - 3.3) / 2.15));
  const progress = outward - returning;
  const moving = (outward > 0 && outward < 1) || (returning > 0 && returning < 1);
  return {
    x: x + (target.x - x + Math.sign(x) * 0.56) * progress, z, y: 0,
    face: phase > 3.3 && phase < 5.45 ? face - Math.PI : face,
    action: "work", stride: moving ? Math.sin(time * 8.7) * 0.54 : 0,
    carrying: phase >= 0.55 && phase < 3.18,
  };
}

export function residentPosition(slot: WorkSlot, time: number, started: number, steady: boolean): ResidentPosition {
  // Wait for the next pickup if the session starts in the middle of a haul.
  const work = (pause = false) => atWork(slot, time, steady || pause || time < Math.ceil(started / haulCycle) * haulCycle);
  if (steady || slot.site !== 0) return work();

  // Neighbors take turns using the bridge and the shared shelter.
  const outing = outings[slot.kind][slot.seat];
  const schedule = time - 18 - slot.seat * outingWindow;
  const cycle = outingWindow * seats.length;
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

export function logSeat(slot: WorkSlot): ResidentPosition {
  return { x: logBench.x + (slot.bench - (seats.length - 1) / 2) * 1.16, z: logBench.z,
    y: logBench.height - 0.66, face: 0, action: "rest" };
}

const benchWalkSpeed = 2.5;

function benchPath(slot: WorkSlot, from: ResidentPosition, toSeat: boolean) {
  const { worker, lane } = slot;
  const seat = logSeat(slot);
  const front = benchFront(slot.origin);
  const path: Point[] = [[from.x, from.z]];
  // Residents stay between the bench and the creek, or in their own row and side lane.
  let onTrail = from.z > logBench.z - 0.38 && Math.abs(from.x) < Math.abs(lane) - 1e-6;
  let trailEntry = from.x;
  if (slot.site === 0 && from.z > creekZ(from.x) - creekWidth(from.x)) {
    // An exit or restart can arrive while a resident is using the old bridge or shelter.
    if (Math.abs(from.x - bridgeX) > 0.12) {
      path.push([from.x, southTrailZ(from.x)], ...riverPath(from.x, bridgeX, southTrailZ));
    }
    onTrail = true;
    trailEntry = bridgeX;
  }
  if (toSeat) {
    if (!onTrail) {
      path.push([lane, from.z]);
      trailEntry = lane;
    }
    path.push([trailEntry, front(trailEntry)], ...riverPath(trailEntry, seat.x, front), [seat.x, seat.z]);
  } else {
    if (onTrail) path.push([trailEntry, front(trailEntry)], ...riverPath(trailEntry, lane, front), [lane, worker.z]);
    else if (Math.abs(from.z - worker.z) > 1e-6) path.push([lane, from.z], [lane, worker.z]);
    path.push([worker.x, worker.z]);
  }
  return walkPath(path);
}

export class ResidentMotion {
  private readonly slot: WorkSlot;
  private state: SessionState;
  private started: number;
  private trip?: { at: number; path: ReturnType<typeof walkPath> };

  constructor(slot: WorkSlot, state: SessionState, time: number) {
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
