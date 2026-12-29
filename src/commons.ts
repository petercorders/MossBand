import type { Seat, WorkKind } from "./seats";

// One terrain chunk holds one worksite: shared props, up to four seats and a log bench.
export const siteLength = 9.6;
export const departmentColors = [0xb64d46, 0xeab750, 0x657296, 0x4e8a7f];
export const bridgeX = -0.35;
export const benchSpot = { x: 2.15, z: 6.46, height: 0.49, length: 2.03 };
export const logBench = { x: 0, z: 0.03, height: 0.53, length: 5.1 };
export const treeBench = { x: 0, z: -6.01, height: 0.355, length: 2.24 };
export const basketStumpHeight = 0.43;
export const siteCenter = { x: 0, z: -3.33 };
// Residents stop at the corner of the patch, so that they do not hide the flowers they look at.
export const waysideFlowers = { x: 3.30, z: -0.91, stopX: 2.95, stopZ: -0.30, lookX: 3.50, lookZ: -0.71 };

// The user's own resident waters the flower at the outer corner of a patch. They stand further out, between
// two worksites, where they hide neither the flowers nor a seat.
export const waysideWatering = { x: 4.80, z: -0.40, flowerX: 3.66, flowerZ: -0.71 };

type Point = readonly [x: number, z: number];
// Distances from the middle of the worksite and from each row. The two columns mirror each other.
export const workSites = {
  chop: { worker: [2.86, 0], target: [1.93, 0.42] },
  haul: { worker: [3.02, 0], target: [0.98, 0] },
  water: { worker: [2.36, 0], target: [1.05, 0] },
  mushroom: { worker: [2.48, 0], target: [1.56, -0.27] },
  basket: { worker: [2.44, 0], target: [1.55, 0.36] },
  beekeeping: { worker: [2.52, 0], target: [1.57, 0.23] },
  pottery: { worker: [2.47, 0], target: [1.52, 0.29] },
} as const satisfies Partial<Record<WorkKind, { worker: Point; target: Point }>>;

// Distances from the middle of the site. The berry bushes stand around the residents, who come in between
// the front and the rear ones. Around the pot everybody faces the middle.
export const berryRing = { worker: 0.98, front: 1.30, rear: 1.12, bush: 2.2 } as const;
export const potRing = { worker: [1.16, 0.92], rim: 0.66, height: 0.76 } as const;

export const fishingSpots = [-3.24, -1.08, 1.08, 3.24];

export function foregroundTreeX(x: number, crown: number, fishingSites: ReadonlySet<number>) {
  const site = Math.round(x / siteLength);
  if (fishingSites.has(site)) return undefined;
  const origin = site * siteLength;
  const reach = siteLength / 2 - crown;
  // A neighboring tree can keep its height if the crown stays on its side of the seam.
  const left = fishingSites.has(site - 1) ? origin - reach : -Infinity;
  const right = fishingSites.has(site + 1) ? origin + reach : Infinity;
  return Math.min(right, Math.max(left, x));
}

// The row beside the trail fills first. Bench places keep the two columns from crossing.
const seats = [
  { side: -1, z: -2.12, bench: 0 },
  { side: 1, z: -2.28, bench: 3 },
  { side: -1, z: -4.54, bench: 1 },
  { side: 1, z: -4.40, bench: 2 },
];
const aisle = 4.1;
const treeAisle = aisle + 0.24;
export const treeWalkFront = treeBench.z + 0.47;
// Feet stand here before a resident sits down on the log or in the shelter.
const seatFront = 0.40;

// Keep scenery clear of the bench and the two approaches from the trail.
export function nearTreeWalk(x: number, z: number, radius: number, hasBench = true) {
  const margin = radius + 0.38;
  const near = (at: number) =>
    (Math.abs(at) < treeAisle + margin && Math.abs(z - treeWalkFront) < margin) ||
    (Math.abs(Math.abs(at) - treeAisle) < margin && z > treeWalkFront - margin) ||
    (Math.abs(at - treeBench.x) < treeBench.length / 2 + margin && Math.abs(z - treeBench.z) < margin);
  // A decoration generated in this chunk can extend into a neighboring worksite.
  return (hasBench && near(x)) ||
    (Math.abs(x) + margin > siteLength / 2 && near(x - Math.sign(x) * siteLength));
}

export function workSlot({ kind, site, seat }: Seat) {
  const { side, z, bench } = seats[seat];
  const origin = site * siteLength;
  const common = { kind, site, seat, bench, origin, index: site * seats.length + seat, shade: (site + seat) % departmentColors.length };
  if (kind === "fish") {
    const x = fishingSpots[seat];
    const worker = { x, z: walkZ(origin + x) + 1.15 };
    const targetX = x + 0.54;
    return { ...common, x, z: worker.z, lane: x, worker, target: { x: targetX, z: fishingCreekZ(origin + targetX, origin) - 0.26 } };
  }
  const row = Math.sign(z - siteCenter.z);
  if (kind === "gather") {
    const { worker, front, rear, bush } = berryRing;
    const own = siteCenter.z + (row > 0 ? front : -rear);
    return {
      ...common, z: own, x: side * 2.4, lane: side * aisle, entry: siteCenter.z,
      worker: { x: side * worker, z: own }, target: { x: side * bush, z: own },
    };
  }
  if (kind === "cook") {
    const [x, depth] = potRing.worker;
    const own = siteCenter.z + row * depth;
    return { ...common, z: own, x: side * 2.05, lane: side * aisle, worker: { x: side * x, z: own }, target: { ...siteCenter } };
  }
  const { worker, target } = workSites[kind];
  return {
    ...common, z, x: side * 2.28, lane: side * aisle,
    worker: { x: side * worker[0], z: z + worker[1] },
    target: { x: side * target[0], z: z + target[1] },
  };
}

// Where a way in from the side does not follow the resident's own row, `entry` is the row it follows.
export type WorkSlot = ReturnType<typeof workSlot> & { entry?: number };

export type BasketSeat = "mat" | "stump";

export function basketSeat({ kind, seat }: WorkSlot): BasketSeat | undefined {
  if (kind === "basket") return seat === 1 || seat === 2 ? "mat" : "stump";
}

export function wateringFlower({ target }: WorkSlot) {
  const z = target.z * 0.7 + siteCenter.z * 0.3;
  const nearRow = target.z > siteCenter.z;
  return { x: target.x * 0.78, z, stemZ: z + (nearRow ? 0.2 : -0.2), stem: nearRow ? 4 : 1 };
}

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

export function southTrailZ(x: number) {
  return creekZ(x) + 2.08;
}

export const gardenBeds = [-4.40, -3.13, -1.86].map((x) => ({ x, z: southTrailZ(x) + 1.04 }));
export const gardenBedSize = { x: 0.56, z: 0.43 };

// The garden sits on the far side of the commons path. Keep the wild plants out of the tended soil.
export function nearGarden(x: number, z: number) {
  return gardenBeds.some((bed) => Math.abs(x - bed.x) < 0.71 && Math.abs(z - bed.z) < 0.60);
}

const bankStep = 0.68;
const creekSteps = 7;
const dipX = bridgeX - creekSteps * bankStep;
export const creekLedge = { x: dipX, z: creekZ(dipX) + creekWidth(dipX) + 0.12, height: 0.27, face: -2.12 };
export const newsBoard = { x: -7.18, z: -0.67, width: 1.52, depth: 0.27, reach: 1.34 };
export const skyMat = { x: -5.68, z: -1.82, face: 0.52, width: 1.04, length: 2.34, center: -0.34 };
export const winterFire = { x: -6.58, z: -2.86, radius: 0.56 };

// Residents walk along the trail, but swing out around the feet of anyone on a log bench.
export function walkZ(x: number) {
  return Math.max(trailZ(x), logBench.z + 1);
}

// Where the user's own resident fishes: `side` is -1 on the side of the trail and 1 across the creek. No
// tree or roof hides them there, and the stones of the bank leave room.
export const shoreRoom = 0.36;
const freeShores = [{ side: -1, x: -6.2 }, { side: 1, x: -6.2 }, { side: 1, x: -3 }];
// The trees that buildForestEdge puts in front of the creek.
const firstForegroundTree = 8.12;
const foregroundTreeStep = 5.64;

// How far whoever stands at the creek there is from everybody who walks along the trail.
const shoreGap = (x: number) => creekZ(x) - creekWidth(x) - shoreRoom - walkZ(x);

export function shoreSpots(side: number, from: number, to: number) {
  const spots = freeShores.filter((shore) => shore.side === side).map(({ x }) => x);
  // Between two trees each, where the bank is widest.
  for (let middle = firstForegroundTree - foregroundTreeStep / 2; side < 0 && middle - 1.2 <= to; middle += foregroundTreeStep) {
    const near = Array.from({ length: 13 }, (_, step) => middle + (step - 6) * 0.2);
    const best = near.reduce((one, other) => shoreGap(other) > shoreGap(one) ? other : one);
    if (shoreGap(best) > 0.62) spots.push(best);
  }
  return spots.filter((x) => x >= from && x <= to);
}

// The channel bends away from the trail to leave a dry shelf, tapering at both chunk seams.
export function fishingCreekZ(x: number, origin: number) {
  const blend = Math.min(1, Math.max(0, (siteLength / 2 - Math.abs(x - origin)) / 1.42));
  const room = Math.max(0, walkZ(x) + 1.65 + creekWidth(x) - creekZ(x));
  return creekZ(x) + room * blend * blend * (3 - 2 * blend);
}

export interface Step {
  x: number;
  z: number;
  trail?: boolean;
  // How far down on the seat. The step before is right in front of it.
  sit?: number;
  ledge?: boolean;
  basketSeat?: BasketSeat;
}

export interface Place {
  key: string;
  kind: "work" | "log" | "tree" | "shelter" | "side" | "trail" | "bridge" | "bank" | "creek" | "sky" | "fire" | "picnic";
  snack?: "tea" | "toast";
  face: number;
  look?: "flowers" | "creek" | "fire";
  // The way in from the shared trail. The first step is on the trail and the last is the place itself.
  approach: Step[];
}

const onTrail = (x: number): Step => ({ x, z: walkZ(x), trail: true });

export function workPlace(slot: WorkSlot): Place {
  const { origin, lane, worker, target, index, entry = worker.z } = slot;
  const place: Place = {
    key: `work/${index}`, kind: "work", face: Math.atan2(target.x - worker.x, target.z - worker.z),
    approach: [onTrail(origin + lane), { x: origin + lane, z: entry }, { x: origin + worker.x, z: entry },
      ...entry === worker.z ? [] : [{ x: origin + worker.x, z: worker.z }]],
  };
  const seat = basketSeat(slot);
  if (seat) place.approach.push({ ...place.approach.at(-1)!, sit: 1, basketSeat: seat });
  return place;
}

export function logPlace(site: number, bench: number): Place {
  const x = site * siteLength + logBench.x + (bench - (seats.length - 1) / 2) * 1.16;
  return { key: `log/${site}/${bench}`, kind: "log", face: 0, approach: [onTrail(x), { x, z: logBench.z + seatFront }, { x, z: logBench.z, sit: 1 }] };
}

export function treePlace(site: number, side: number): Place {
  const origin = site * siteLength;
  const lane = origin + side * treeAisle;
  const x = origin + side * 0.59;
  return {
    key: `tree/${site}/${side}`, kind: "tree", face: 0,
    approach: [onTrail(lane), { x: lane, z: treeWalkFront }, { x, z: treeWalkFront }, { x, z: treeBench.z, sit: 1 }],
  };
}

// In a still forest each resident has an assigned seat, including the two under the tree.
export function stillRestPlace({ site, bench }: WorkSlot) {
  if (bench === 1 || bench === 2) return treePlace(site, bench === 1 ? -1 : 1);
  return logPlace(site, bench);
}

const bridgeSteps = [onTrail(bridgeX), { x: bridgeX, z: creekZ(bridgeX) }];
const southSteps = [...bridgeSteps, { x: bridgeX, z: southTrailZ(bridgeX) }];
const shelterYardX = 0.46;
export const shelterYard: Place = {
  key: "shelter-yard", kind: "side", face: 0.64,
  approach: [...southSteps, { x: shelterYardX, z: southTrailZ(shelterYardX) + 0.60 }],
};
function bankWalk(steps: number): Step[] {
  return [...southSteps, ...Array.from({ length: steps }, (_, index) => {
    const x = bridgeX - (index + 1) * bankStep;
    return { x, z: southTrailZ(x) };
  })];
}

function bankPlace(steps: number, face: number): Place {
  return { key: `bank/${steps}`, kind: "bank", face, look: "creek", approach: bankWalk(steps) };
}

// The shelter bench faces away from the creek, so go around its end and sit down from the front.
function shelterPlace(side: number): Place {
  const x = benchSpot.x + side * 0.52;
  const end = 0.35;
  // Far enough out to pass whoever sits on the other half.
  const front = benchSpot.z + 0.98;
  return {
    key: `shelter/${side}`, kind: "shelter", face: 0,
    approach: [...southSteps, { x: end, z: southTrailZ(end) }, { x: end, z: front }, { x, z: front },
      { x, z: benchSpot.z + seatFront }, { x, z: benchSpot.z, sit: 1 }],
  };
}

export const shelterPlaces = [shelterPlace(-1), shelterPlace(1)];
const sharedPlaces: Place[] = [
  { key: "bridge", kind: "bridge", face: 1.4, look: "creek", approach: bridgeSteps },
  bankPlace(3, 2.7), bankPlace(6, 3.0), bankPlace(8, -2.8), ...shelterPlaces,
  {
    key: "creek-ledge", kind: "creek", face: creekLedge.face,
    approach: [...bankWalk(creekSteps), {
      x: creekLedge.x - Math.sin(creekLedge.face) * seatFront, z: creekLedge.z - Math.cos(creekLedge.face) * seatFront,
    },
      { x: creekLedge.x, z: creekLedge.z, ledge: true, sit: 1 }],
  },
  {
    key: "sky-mat", kind: "sky", face: skyMat.face,
    approach: [onTrail(skyMat.x), { x: skyMat.x, z: skyMat.z }],
  },
];

function groundSeat(kind: "fire" | "picnic", name: string, x: number, z: number, approach: Step[], face: number,
  snack: Place["snack"]): Place {
  return {
    key: `${kind}/${name}`, kind, face, snack, look: kind === "fire" ? "fire" : undefined,
    approach: [...approach, { x, z }, { x, z, sit: 1, basketSeat: "mat" }],
  };
}

// Each approach is reversible even with both other seats occupied. Go behind the board
// from the right, and come to the back of the fire along the first tree bench's aisle.
const { x: fireX, z: fireZ } = winterFire;
export const fireSeats = [
  groundSeat("fire", "west", fireX - 1.29, fireZ - 0.38,
    [onTrail(-5.99), { x: -5.99, z: -1.15 }, { x: -7.70, z: -1.15 }], 1.25, "toast"),
  groundSeat("fire", "east", fireX + 1.24, fireZ - 0.16, [onTrail(fireX + 1.24)], -1.34, "tea"),
  groundSeat("fire", "back", fireX - 0.09, fireZ - 1.52,
    [onTrail(-treeAisle), { x: -treeAisle, z: fireZ - 1.52 }], 0.12, "tea"),
];

// Two places on the blanket leave room for feet and a cup.
export const picnicSeats = [
  groundSeat("picnic", "far", -6.36, -2.98, [onTrail(-treeAisle), { x: -treeAisle, z: -2.98 }], 0.68, "tea"),
  groundSeat("picnic", "near", -5.36, -1.29, [onTrail(-5.36)], -2.33, "tea"),
];

// Every spot a resting resident can choose. Log seats belong to worksites that are in use.
export function restPlaces(sites: Iterable<number>, winter = false, fire = winter): Place[] {
  const used = [...new Set(sites)];
  if (!used.length) return [];
  const places = sharedPlaces.filter(({ kind }) => !(winter && kind === "creek") && !(fire && kind === "sky"));
  if (fire) places.push(...fireSeats);
  for (const site of used) {
    for (let bench = 0; bench < seats.length; bench++) places.push(logPlace(site, bench));
    for (const side of [-1, 1]) {
      places.push(treePlace(site, side));
      const { stopX, stopZ, lookX, lookZ } = waysideFlowers;
      const x = site * siteLength + side * stopX;
      places.push({
        key: `side/${site}/${side}`, kind: "side", look: winter ? undefined : "flowers",
        face: Math.atan2(side * (lookX - stopX), lookZ - stopZ),
        approach: [onTrail(x), { x, z: stopZ }],
      });
    }
  }
  for (let gap = 0; gap <= Math.max(...used) + 1; gap++) {
    places.push({ key: `trail/${gap}`, kind: "trail", face: gap % 2 ? 0.4 : -0.6, approach: [onTrail((gap - 0.5) * siteLength)] });
  }
  return places;
}
