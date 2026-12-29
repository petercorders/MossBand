import {
  benchSpot, bridgeX, creekLedge, creekWidth, creekZ, fishingCreekZ, gardenBeds, logBench, logPlace, newsBoard, shoreRoom, shoreSpots, siteLength, skyMat, treeBench,
  waysideFlowers, waysideWatering, winterFire, type WorkSlot,
} from "./commons.ts";
import type { WorkKind } from "./seats";
import type { GardenAction } from "./garden.ts";

// Where the user's own resident can set foot, and the way from one place to another. The residents of
// the sessions follow the fixed ways of commons.ts instead.
export interface Spot { x: number; z: number }

// Where the user's own resident stays for a while: a place on a log bench, or one to fish or to water the
// flowers beside the trail. None of them belongs to a worksite.
export type Nook = Spot & {
  key: string;
  site: number;
  // Where to stand before, and which way to face then.
  front: Spot;
  face: number;
  // What it is about, and the ground that has to stay clear for it.
  target: Spot;
  needs: Spot[];
} & ({ kind: "log" | "fish" | "water" } | { kind: "garden"; bed: number; action?: GardenAction });

export const gardenNooks = gardenBeds.map((target, bed): Nook & { kind: "garden" } => {
  const front = { x: target.x + 0.12, z: target.z - 0.72 };
  return { ...front, key: `garden/${bed}`, kind: "garden", bed, site: 0, front, target,
    face: Math.atan2(target.x - front.x, target.z - front.z), needs: [front] };
});

// How far the middle of the body stays from anything solid.
const girth = 0.3;
const cell = 0.2;
// The forest is walked as far as every window can show it, whatever its shape.
const margin = 9.7;
const treeLine = -4.6;
// Behind a worksite the trees stand further back, to leave the way to the bench under the tree.
const clearedTreeLine = -5.75;
const south = 7;
// In front of the shelter, where its bench is entered.
const yard = 8;
// Beyond the creek there is only the path that leads past the shelter.
const farBank = { west: -7, east: 7.4 };
const benchPlaces = [0, 1, 2, 3];
const pine = { x: -9.3, z: -2.6, radius: 1.1 };
const bridgeDeck = 0.47;
const bridgePosts = 1.2;
const postBank = 1.45;
const fishingRoom = 0.75;

interface Box { west: number; east: number; north: number; south: number }

// What stands on a worksite and who works there, from its middle to the side, and its front and rear.
const workAreas: Record<Exclude<WorkKind, "fish">, { side: number; front: number; rear: number }> = {
  chop: { side: 3.15, front: -1.35, rear: -4.9 },
  haul: { side: 3.6, front: -1.75, rear: -5.35 },
  water: { side: 2.7, front: -1.75, rear: -5.35 },
  gather: { side: 2.8, front: -1.4, rear: -5 },
  cook: { side: 2.95, front: -1.95, rear: -4.6 },
  mushroom: { side: 2.85, front: -1.75, rear: -5.33 },
  basket: { side: 2.85, front: -1.65, rear: -5.25 },
  beekeeping: { side: 2.88, front: -1.60, rear: -5.25 },
  pottery: { side: 2.85, front: -1.60, rear: -5.25 },
};

export type Landmark = WorkKind | "bridge" | "shelter" | "bank" | "trail";

const distance = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.z - b.z);
const headingOf = (from: Spot, to: Spot) => Math.atan2(to.x - from.x, to.z - from.z);
const box = (x: number, side: number, north: number, south: number): Box =>
  ({ west: x - side, east: x + side, north, south });
const solid = (x: number, side: number, front: number, rear: number) =>
  box(x, side + girth, rear - girth, front + girth);
const contains = ({ west, east, north, south }: Box, x: number, z: number, closed = false) => closed
  ? x >= west && x <= east && z >= north && z <= south
  : x > west && x < east && z > north && z < south;
const shelter = solid(benchSpot.x, 1.1, benchSpot.z + 0.34, 4.9);
const matSin = Math.sin(skyMat.face), matCos = Math.cos(skyMat.face);
const matDepth = (matCos * skyMat.length + matSin * skyMat.width) / 2;
const matZ = skyMat.z + matCos * skyMat.center;
const creekSeat = solid(creekLedge.x, 0.64, creekLedge.z + 0.32, creekLedge.z - 0.28);
const picnicMat = solid(skyMat.x + matSin * skyMat.center, (matSin * skyMat.length + matCos * skyMat.width) / 2,
  matZ + matDepth, matZ - matDepth);
const fireRing = solid(winterFire.x, winterFire.radius + 0.18,
  winterFire.z + winterFire.radius + 0.18, winterFire.z - winterFire.radius - 0.18);
const outsideYard = [
  box(benchSpot.x, Infinity, yard, Infinity),
  { west: -Infinity, east: benchSpot.x - 3, north: south, south: Infinity },
  { west: benchSpot.x + 3, east: Infinity, north: south, south: Infinity },
];
const creekCuts = [bridgeX - bridgePosts, bridgeX - bridgeDeck, bridgeX + bridgeDeck, bridgeX + bridgePosts];

// The inside of a box can be crossed for much less than a step at its corner.
function cutsBox({ west, east, north, south }: Box, from: Spot, to: Spot, closed = false) {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const misses = (a: number, b: number, low: number, high: number) => closed
    ? Math.max(a, b) < low || Math.min(a, b) > high
    : Math.max(a, b) <= low || Math.min(a, b) >= high;
  if (misses(from.x, to.x, west, east) || misses(from.z, to.z, north, south)) return false;
  const enter = Math.max(0, dx ? ((dx > 0 ? west : east) - from.x) / dx : 0,
    dz ? ((dz > 0 ? north : south) - from.z) / dz : 0);
  const leave = Math.min(1, dx ? ((dx > 0 ? east : west) - from.x) / dx : 1,
    dz ? ((dz > 0 ? south : north) - from.z) / dz : 1);
  return closed ? enter <= leave : enter < leave;
}

// The bank is curved. Endpoints prove the interval if the segment is steeper than the
// bank, or if their clearance covers all the variation between them.
function above(edge: (x: number) => number, from: Spot, to: Spot, slope: number): boolean {
  const at = (x: number, z: number) => z - edge(x);
  const check = (x: number, z: number, a: number, endX: number, endZ: number, b: number): boolean => {
    if (a < 0 || b < 0) return false;
    const change = Math.abs(endZ - z);
    const bend = slope * Math.abs(endX - x);
    if (change >= bend || a + b >= change + bend) return true;
    const middleX = (x + endX) / 2;
    const middleZ = (z + endZ) / 2;
    const middle = at(middleX, middleZ);
    if (bend < 1e-6) return middle >= 0;
    return check(x, z, a, middleX, middleZ, middle) && check(middleX, middleZ, middle, endX, endZ, b);
  };
  return check(from.x, from.z, at(from.x, from.z), to.x, to.z, at(to.x, to.z));
}

export class Ground {
  readonly west = -margin;
  readonly east: number;
  readonly seats: readonly Nook[];
  readonly nooks: readonly Nook[];
  private readonly leisureFurniture: readonly Box[];
  private readonly sites = new Map<number, { kind: WorkKind; workers: Spot[] }>();
  private readonly obstacles = new Map<number, Box[]>();

  constructor(slots: readonly WorkSlot[] = [], winter = false, fire = winter) {
    const { x, z, width, depth } = newsBoard;
    this.leisureFurniture = [creekSeat, fire ? fireRing : picnicMat,
      solid(x, width / 2, z + depth / 2, z - depth / 2),
      // The low rim leaves room for the resident's feet. Only the tilled soil is off the walking route.
      ...gardenBeds.map(({ x, z }) => box(x, 0.35, z - 0.28, z + 0.28))];
    for (const { site, kind, origin, worker } of slots) {
      if (!this.sites.has(site)) this.sites.set(site, { kind, workers: [] });
      this.sites.get(site)!.workers.push({ x: origin + worker.x, z: worker.z });
    }
    this.east = Math.max(0, ...this.sites.keys()) * siteLength + margin;
    // The first bench and its flowers are there before anybody works beside them.
    const sites = [...new Set([0, ...this.sites.keys()])];
    for (const site of sites) {
      const x = site * siteLength;
      const used = this.sites.get(site);
      const boxes = [
        solid(x, logBench.length / 2, logBench.z + 0.27, logBench.z - 0.53),
        ...[-1, 1].map((side) => box(x + side * waysideFlowers.x, 0.6, waysideFlowers.z - 0.4, waysideFlowers.z + 0.4)),
      ];
      if (used) {
        boxes.push(solid(x, treeBench.length / 2, treeBench.z + 0.18, clearedTreeLine));
        if (used.kind !== "fish") {
          const { side, front, rear } = workAreas[used.kind];
          boxes.push(solid(x, side, front, rear));
        }
      }
      this.obstacles.set(site, boxes);
    }
    this.seats = sites.flatMap((site) => benchPlaces.map((bench): Nook => {
      const { key, approach } = logPlace(site, bench);
      const { x, z } = approach.at(-1)!;
      // Further forward than the others sit, because of the pack on the back.
      const seat = { x, z: z + 0.12 };
      return { ...seat, key, kind: "log", site, front: { x, z: z + 0.62 }, face: 0, target: seat, needs: [seat] };
    }));
    const flowers = winter ? [] : sites.flatMap((site) => [-1, 1].map((side) => this.flowers(site, side)));
    this.nooks = [...this.seats, ...flowers, ...this.shores(), ...gardenNooks];
  }

  private flowers(site: number, side: number): Nook {
    const { x, z, flowerX, flowerZ } = waysideWatering;
    const at = { x: site * siteLength + side * x, z };
    const target = { x: site * siteLength + side * flowerX, z: flowerZ };
    // Nobody walks through the water either.
    const between = { x: (at.x + target.x) / 2, z: (at.z + target.z) / 2 };
    return { ...at, key: `water/${site}/${side}`, kind: "water", site, front: at, face: headingOf(at, target), target, needs: [at, between] };
  }

  private shores() {
    return [-1, 1].flatMap((side) => shoreSpots(side, this.west, this.east).flatMap((x): Nook[] => {
      const site = Math.round(x / siteLength);
      // There the bank belongs to whoever fishes for a session.
      if (side < 0 && this.sites.get(site)?.kind === "fish") return [];
      const creek = this.channel(x);
      const at = { x, z: creek + side * (creekWidth(x) + shoreRoom) };
      // Seen from behind, the rod would be hidden by whoever holds it straight ahead.
      const target = { x: x + (side < 0 ? 0.5 : 1.25), z: creek - side * 0.1 };
      return [{ ...at, key: `fish/${side}/${x.toFixed(1)}`, kind: "fish", site, front: at, face: headingOf(at, target), target, needs: [at] }];
    }));
  }

  private channel(x: number) {
    const site = Math.round(x / siteLength);
    return this.sites.get(site)?.kind === "fish" ? fishingCreekZ(x, site * siteLength) : creekZ(x);
  }

  // Water, its stony edge and the posts of the bridge, measured from the middle of the creek.
  private bank(x: number) {
    return Math.abs(x - bridgeX) < bridgePosts ? postBank : creekWidth(x) + girth;
  }

  beyondCreek({ x, z }: Spot) {
    return z > this.channel(x);
  }

  free({ x, z }: Spot) {
    if (x < this.west || x > this.east) return false;
    if (this.leisureFurniture.some((area) => contains(area, x, z))) return false;
    const site = Math.round(x / siteLength);
    const used = this.sites.get(site);
    const creek = this.channel(x);
    if (Math.abs(z - creek) < this.bank(x)) return Math.abs(x - bridgeX) < bridgeDeck;
    if (z > creek) {
      if (x < farBank.west || x > farBank.east) return false;
      if (contains(shelter, x, z)) return false;
      return z < south || !outsideYard.some((area) => contains(area, x, z, true));
    }
    if (z < (used ? clearedTreeLine : treeLine) || distance({ x, z }, pine) < pine.radius) return false;
    if (this.obstacles.get(site)?.some((area) => contains(area, x, z))) return false;
    return used?.kind !== "fish" || used.workers.every((worker) => distance(worker, { x, z }) > fishingRoom);
  }

  // The water that is meant by a place in the picture.
  isCreek({ x, z }: Spot) {
    return Math.abs(z - this.channel(x)) < creekWidth(x);
  }

  // Whether the straight line between two places is free.
  open(from: Spot, to: Spot) {
    return this.free(from) && this.free(to) && this.clearLine(from, to);
  }

  // The endpoints have already been checked, for example as nodes in the search.
  private clearLine(from: Spot, to: Spot) {
    const first = Math.round(Math.min(from.x, to.x) / siteLength);
    const last = Math.round(Math.max(from.x, to.x) / siteLength);
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const squared = dx * dx + dz * dz;
    if (!squared) return true;
    const point = (part: number) => ({ x: from.x + dx * part, z: from.z + dz * part });
    const projection = ({ x, z }: Spot) => ((x - from.x) * dx + (z - from.z) * dz) / squared;
    const maxZ = Math.max(from.z, to.z);
    if (this.leisureFurniture.some((area) => cutsBox(area, from, to)) ||
        (maxZ > shelter.north && cutsBox(shelter, from, to)) ||
        (maxZ >= south && outsideYard.some((area) => cutsBox(area, from, to, true))) ||
        (first <= -1 && Math.min(from.z, to.z) < pine.z + pine.radius && maxZ > pine.z - pine.radius &&
          distance(pine, point(Math.min(1, Math.max(0, projection(pine))))) < pine.radius)) return false;
    let fishing = false;
    for (let site = first; site <= last; site++) {
      if (this.obstacles.get(site)?.some((area) => cutsBox(area, from, to))) return false;
      const work = this.sites.get(site);
      const line = work ? clearedTreeLine : treeLine;
      if (Math.min(from.z, to.z) < line && cutsBox(box(site * siteLength, siteLength / 2, -Infinity, line), from, to)) return false;
      if (work?.kind === "fish" && work.workers.some((worker) => {
        const part = projection(worker);
        const nearest = point(Math.min(1, Math.max(0, part)));
        if (distance(worker, nearest) > fishingRoom) return false;
        // The deck is walkable even where a fishing spot borders it. The chord through
        // the worker's circle has to lie wholly inside the part of the deck over water.
        const gap = distance(worker, point(part));
        const reach = Math.sqrt(Math.max(0, fishingRoom ** 2 - gap ** 2) / squared);
        const a = point(Math.max(0, part - reach));
        const b = point(Math.min(1, part + reach));
        return Math.max(Math.abs(a.x - bridgeX), Math.abs(b.x - bridgeX)) >= bridgeDeck ||
          !above((x) => this.channel(x) - postBank, a, b, 2.1) ||
          !above((x) => -this.channel(x) - postBank, { x: a.x, z: -a.z }, { x: b.x, z: -b.z }, 2.1);
      })) return false;
      fishing ||= work?.kind === "fish";
    }
    // Even at the lowest bend, the water and the posts are above this line.
    if (maxZ < 1.05) return true;
    const start = dx < 0 ? to : from;
    const end = dx < 0 ? from : to;
    let a = start;
    for (const x of creekCuts) {
      if (x <= start.x || x >= end.x) continue;
      const b = { x, z: from.z + dz * (x - from.x) / dx };
      if (!this.openBank(a, b, fishing)) return false;
      a = b;
    }
    return this.openBank(a, end, fishing);
  }

  private openBank(a: Spot, b: Spot, fishing: boolean) {
    const middle = (a.x + b.x) / 2;
    const off = Math.abs(middle - bridgeX);
    if (off < bridgeDeck) return true;
    const posts = off < bridgePosts;
    const edge = (x: number, side: number) => side * this.channel(x) + (posts ? postBank : creekWidth(x) + girth);
    // Bounds on the slope of the channel plus the width. Fishing blends the bank
    // out at the ends of a worksite, which makes for a steeper curve there.
    const slope = fishing ? 2.1 : 0.35;
    if (this.beyondCreek(a)) {
      return a.x >= farBank.west && b.x <= farBank.east && above((x) => edge(x, 1), a, b, slope);
    }
    return above((x) => edge(x, -1), { x: a.x, z: -a.z }, { x: b.x, z: -b.z }, slope);
  }

  // The closest place to stand, if need be with more conditions.
  nearest(spot: Spot, suits: (spot: Spot) => boolean = () => true): Spot {
    const at = { x: Math.min(this.east, Math.max(this.west, spot.x)), z: spot.z };
    if (this.free(at) && suits(at)) return at;
    let best: Spot | undefined;
    let least = Infinity;
    // Rings around the place. A ring further out than the best one so far has nothing closer.
    for (let ring = 1; ring * cell < Math.min(40, least + cell); ring++) {
      const count = Math.max(8, ring * 6);
      for (let index = 0; index < count; index++) {
        const angle = index / count * Math.PI * 2;
        const next = { x: at.x + Math.sin(angle) * ring * cell, z: at.z + Math.cos(angle) * ring * cell };
        if (ring * cell >= least || !this.free(next) || !suits(next)) continue;
        best = next;
        least = ring * cell;
      }
    }
    return best ?? spot;
  }

  // The way on foot, without its beginning. Where the goal cannot be reached it ends as close to it as
  // possible. `crowded` makes a detour around whoever stands in the way worthwhile.
  way(from: Spot, to: Spot, crowded: (spot: Spot) => boolean = () => false): Spot[] {
    if (!this.free(from)) return [];
    const reaches = this.free(to);
    if (reaches && !crowded(to) && this.clearLine(from, to) && !this.passes(from, to, crowded)) return [to];
    const ends = [from.x, to.x, ...this.beyondCreek(from) === this.beyondCreek(to) ? [] : [bridgeX]];
    const low = Math.max(this.west, Math.min(...ends) - 6);
    const high = Math.min(this.east, Math.max(...ends) + 6);
    const columns = Math.floor((high - low) / cell) + 1;
    const rows = Math.floor((yard - clearedTreeLine) / cell) + 1;
    const spotAt = (index: number): Spot => ({ x: low + index % columns * cell, z: clearedTreeLine + Math.floor(index / columns) * cell });
    const known = new Int8Array(columns * rows);
    const passable = (index: number) => (known[index] ||= this.free(spotAt(index)) ? 1 : -1) > 0;
    const cost = new Float32Array(columns * rows).fill(Infinity);
    const before = new Int32Array(columns * rows).fill(-1);
    const done = new Uint8Array(columns * rows);
    const queue = new Queue();

    const column = Math.round((from.x - low) / cell);
    const row = Math.round((from.z - clearedTreeLine) / cell);
    for (let reach = 1; reach < 4 && !queue.size; reach++) {
      for (let down = -reach; down <= reach; down++) {
        for (let across = -reach; across <= reach; across++) {
          const [x, z] = [column + across, row + down];
          const index = z * columns + x;
          if (x < 0 || x >= columns || z < 0 || z >= rows || !passable(index)) continue;
          const there = spotAt(index);
          if (!this.clearLine(from, there)) continue;
          cost[index] = distance(from, there);
          queue.push(index, cost[index] + distance(there, to));
        }
      }
    }
    let best = -1;
    let left = Infinity;
    let exact = false;
    while (queue.size) {
      const index = queue.pop();
      if (done[index]) continue;
      done[index] = 1;
      const here = spotAt(index);
      const rest = distance(here, to);
      if (rest < left) {
        left = rest;
        best = index;
      }
      if (reaches && rest < cell * 1.5 && this.clearLine(here, to)) {
        best = index;
        exact = true;
        break;
      }
      const x = index % columns;
      for (let down = -1; down <= 1; down++) {
        for (let across = -1; across <= 1; across++) {
          const next = index + down * columns + across;
          if ((!down && !across) || x + across < 0 || x + across >= columns || next < 0 || next >= known.length ||
              done[next] || !passable(next)) continue;
          const there = spotAt(next);
          const total = cost[index] + Math.hypot(down, across) * cell * (crowded(there) ? 12 : 1);
          if (total >= cost[next] || !this.clearLine(here, there)) continue;
          cost[next] = total;
          before[next] = index;
          queue.push(next, total + distance(there, to));
        }
      }
    }
    if (best < 0) return [];
    const cells: Spot[] = [];
    for (let index = best; index >= 0; index = before[index]) cells.unshift(spotAt(index));
    if (exact) cells.push(to);
    return this.straighten(from, cells, crowded);
  }

  private straighten(from: Spot, cells: Spot[], crowded: (spot: Spot) => boolean) {
    const path: Spot[] = [];
    let here = from;
    for (let index = 0; index < cells.length;) {
      let next = index;
      // Someone to walk around keeps the bend that the search made for them.
      while (next + 1 < cells.length && !crowded(cells[next]) && this.clearLine(here, cells[next + 1]) &&
          !this.passes(here, cells[next + 1], crowded)) next++;
      here = cells[next];
      path.push(here);
      index = next + 1;
    }
    return path;
  }

  private passes(from: Spot, to: Spot, crowded: (spot: Spot) => boolean) {
    const steps = Math.ceil(distance(from, to) / cell);
    for (let step = 1; step < steps; step++) {
      const share = step / steps;
      if (crowded({ x: from.x + (to.x - from.x) * share, z: from.z + (to.z - from.z) * share })) return true;
    }
    return false;
  }

  // What someone who cannot see the forest is told about a place.
  landmark({ x, z }: Spot): Landmark {
    const creek = this.channel(x);
    if (Math.abs(z - creek) < this.bank(x)) return "bridge";
    if (z > creek) return distance({ x, z }, { x: benchSpot.x, z: benchSpot.z + 0.6 }) < 2 ? "shelter" : "bank";
    const site = Math.round(x / siteLength);
    return Math.abs(x - site * siteLength) < 4.2 ? this.sites.get(site)?.kind ?? "trail" : "trail";
  }
}

class Queue {
  private readonly heap: [value: number, order: number][] = [];

  get size() {
    return this.heap.length;
  }

  push(value: number, order: number) {
    const { heap } = this;
    let at = heap.push([value, order]) - 1;
    while (at) {
      const parent = (at - 1) >> 1;
      if (heap[parent][1] <= heap[at][1]) break;
      [heap[parent], heap[at]] = [heap[at], heap[parent]];
      at = parent;
    }
  }

  pop() {
    const { heap } = this;
    const [[first]] = heap;
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      for (let at = 0; ;) {
        let least = at;
        for (const child of [2 * at + 1, 2 * at + 2]) if (child < heap.length && heap[child][1] < heap[least][1]) least = child;
        if (least === at) break;
        [heap[least], heap[at]] = [heap[at], heap[least]];
        at = least;
      }
    }
    return first;
  }
}
