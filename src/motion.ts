import {
  benchSpot, bridgeLift, bridgeX, logBench, logPlace, restPlaces, shelterYard,
  siteLength, stillRestPlace, treeBench, walkZ, workPlace,
  type Place, type Step, type WorkSlot,
} from "./commons.ts";
import type { SessionState } from "./model";

export type ResidentPosition = {
  x: number; z: number; y: number; face: number; action: "work" | "walk" | "rest" | "stand" | "wave";
  stride?: number; carrying?: boolean; lift?: number; stoop?: number;
  seat?: "log" | "tree" | "shelter";
  look?: Place["look"] | "company";
};

export interface Resident {
  id: string;
  slot: WorkSlot;
  state: SessionState;
  resting: boolean;
  waiting?: boolean;
}

// How far the raised arm swings, from -1 to 1. Residents who wait together have their own pace
// and take their pauses at different moments.
export function waveSwing(time: number, index: number) {
  if (time < 0 || time >= 5) return 0;
  const phase = (time / (2.6 + (index % 5) * 0.23) + index * 0.618) % 1;
  const strength = smooth(time / 0.16) * smooth((5 - time) / 0.4);
  return phase < 0.6 ? Math.sin(phase / 0.6 * Math.PI * 6) * strength : 0;
}

const fishingCycle = 12;
const smooth = (value: number) => {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
};

export function wateringPose(elapsed: number, index: number, steady: boolean) {
  if (steady) return { pour: 0, flow: 0, sway: 0 };
  const phase = (Math.max(0, elapsed) / 2.8 + index * 0.27) % 1;
  return {
    pour: smooth((phase - 0.08) / 0.22) * (1 - smooth((phase - 0.57) / 0.21)),
    flow: smooth((phase - 0.27) / 0.07) * (1 - smooth((phase - 0.55) / 0.15)),
    sway: Math.sin((phase - 0.35) * 42) * smooth((phase - 0.35) / 0.12) *
      (1 - smooth((phase - 0.53) / 0.33)) * -0.17,
  };
}

// Raise the tip, follow the cast and let the float settle. After a long wait, lift the
// catch to hand height and lower the rod again before the next cast.
export function fishingPose(elapsed: number, index: number, steady: boolean) {
  const time = steady ? 5 : (Math.max(0, elapsed) + index * 2.13) % fishingCycle;
  const windup = smooth(time / 0.76) * (1 - smooth((time - 0.76) / 0.52));
  const cast = smooth((time - 0.76) / 0.5) * (1 - smooth((time - 1.26) / 0.7));
  const lift = smooth((time - 8.8) / 1.32) * (1 - smooth((time - 10.55) / 1.45));
  const reach = smooth((time - 0.76) / 0.72) * (1 - smooth((time - 8.8) / 1.32));
  const arc = 4 * reach * (1 - reach) * (time < 3 ? 0.42 : 0.11);
  return {
    pitch: 0.73 - windup * 0.41 + cast * 0.38 - lift * 0.45,
    grip: 0.18 + windup * 0.12 + cast * 0.06 + lift * 0.20,
    lean: 0.04 - windup * 0.14 + cast * 0.17 - lift * 0.18,
    roll: windup * 0.06 - cast * 0.08 - lift * 0.10,
    reach, rise: arc + (1 - reach) * 0.36 + lift * 0.89, catch: time >= 9.4 && time < 11.4,
  };
}

// Closest that two residents may come, including while one passes in front of a log seat.
export const clearance = 0.95;
const sampleSeconds = 0.1;
const gridStep = 0.6;
const wanderReach = siteLength * 2 + 1;
// Shared stops branch off the trail, so include their approach and the width of the destination site.
export const residentReach = wanderReach + siteLength;
const haulCycle = 6;
const outingSpeed = 1.4;
const outingPause = 3.5;
const returnSpeeds = [2.2, 1.7, 1.25, 0.9];
const settleSpeeds = [1.8, 1.4, 1];

// Where a resident is at a given time. The last frame holds until a new walk replaces it.
interface Frame extends Step {
  at: number;
  place?: Place;
}

interface Walker extends Resident {
  frames: Frame[];
  work: Place;
  goal?: "work" | "rest";
  next: number;
  recent: string[];
  strolls: number;
  encountered?: boolean;
  encounter?: { peer: string; face: number; start: number; end: number };
}

const same = (a: Step, b: Step) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.z - b.z) < 1e-6;
const isSeat = ({ kind }: Place) => kind === "log" || kind === "tree" || kind === "shelter";
// Someone standing here is in the way of the shared trail or the bridge.
const blocksWay = ({ kind }: Place) => kind === "trail" || kind === "bridge" || kind === "bank";
const between = (low: number, high: number, random: number) => low + (high - low) * random;

// Paths form a tree, so removing every turn back leaves the direct way.
export function withoutBacktracking(steps: Step[]) {
  const path: Step[] = [];
  for (const step of steps) {
    for (;;) {
      const last = path.at(-1);
      const before = path.at(-2);
      const turnsBack = last && before && (same(before, step) ||
        (before.trail && last.trail && step.trail && (last.x - before.x) * (step.x - last.x) < 0));
      if (!turnsBack) break;
      path.pop();
    }
    if (!path.length || !same(path.at(-1)!, step)) path.push(step);
  }
  return path;
}

export function pathBetween(from: Place, to: Place): Step[] {
  const start = from.approach[0].x;
  const end = to.approach[0].x;
  const trail: Step[] = [];
  const direction = Math.sign(end - start);
  for (let index = Math.round(start / gridStep) - direction; direction; index += direction) {
    const x = index * gridStep;
    if ((end - x) * direction <= 1e-6) break;
    if ((x - start) * direction > 1e-6) trail.push({ x, z: walkZ(x), trail: true });
  }
  return withoutBacktracking([...[...from.approach].reverse(), ...trail, ...to.approach]);
}

function walk(steps: Step[], start: number, speed: number, place: Place): Frame[] {
  let at = start;
  const frames = steps.map((step, index): Frame => {
    const before = steps[index - 1];
    if (before) at += Math.hypot(step.x - before.x, step.z - before.z) / speed;
    return { x: step.x, z: step.z, trail: step.trail, at };
  });
  frames.at(-1)!.place = place;
  return frames;
}

const arrival = (frames: Frame[]) => frames.at(-1)!.at;

function legAt(frames: Frame[], time: number, from = 0) {
  let leg = from;
  while (leg < frames.length - 1 && frames[leg + 1].at <= time) leg++;
  return leg;
}

function pointAt(frames: Frame[], leg: number, time: number) {
  const from = frames[leg];
  const to = frames[leg + 1];
  if (!to) return from;
  const fraction = Math.max(0, (time - from.at) / (to.at - from.at));
  return { x: from.x + (to.x - from.x) * fraction, z: from.z + (to.z - from.z) * fraction };
}

function meets(a: Frame[], b: Frame[], start: number) {
  const end = Math.max(arrival(a), arrival(b)) + sampleSeconds;
  let legA = 0, legB = 0;
  let limit = clearance;
  for (let time = start; time <= end; time += sampleSeconds) {
    legA = legAt(a, time, legA);
    legB = legAt(b, time, legB);
    const p = pointAt(a, legA, time);
    const q = pointAt(b, legB, time);
    const distance = Math.hypot(p.x - q.x, p.z - q.z);
    // Two residents who already stand too close may still walk apart.
    if (time === start) limit = Math.min(clearance, distance);
    if (distance < limit - 1e-6) return true;
  }
  return false;
}

function reachOf(frames: Frame[], from: number) {
  let low = Infinity, high = -Infinity;
  for (let index = from; index < frames.length; index++) {
    low = Math.min(low, frames[index].x);
    high = Math.max(high, frames[index].x);
  }
  return [low, high];
}

function atWork({ slot, state, frames, work, waiting: calling }: Walker, time: number, steady: boolean): ResidentPosition {
  const { worker, target, origin } = slot;
  const { x, z } = frames.at(-1)!;
  const { face } = work;
  // Whoever needs the user turns to the front.
  if (calling) return { x, z, face: 0, y: 0, action: "wave" };
  const phase = time % haulCycle;
  // After a walk, wait for the next pickup instead of joining in the middle of a haul.
  const waiting = time < Math.ceil(arrival(frames) / haulCycle) * haulCycle;
  if (slot.kind !== "haul" || steady || state !== "running" || waiting) {
    return { x, z, face, y: 0, action: "work" };
  }
  const outward = Math.min(1, Math.max(0, (phase - 0.55) / 2.15));
  const returning = Math.min(1, Math.max(0, (phase - 3.3) / 2.15));
  const progress = outward - returning;
  const moving = (outward > 0 && outward < 1) || (returning > 0 && returning < 1);
  const walkStep = returning > 0 ? returning : outward;
  return {
    x: origin + worker.x + (target.x - worker.x + Math.sign(worker.x) * 0.56) * progress, z, y: 0,
    face: phase > 3.3 && phase < 5.45 ? face - Math.PI : face,
    action: "work", stride: moving ? Math.sin(time * 8.7) * 0.54 * Math.min(1, 12 * walkStep, 12 * (1 - walkStep)) : 0,
    carrying: phase >= 0.18 && phase < 3.18,
    lift: smooth((phase - 0.18) / 0.37) * (1 - smooth((phase - 2.74) / 0.44)),
    stoop: smooth(phase / 0.20) * (1 - smooth((phase - 0.26) / 0.28)) +
      smooth((phase - 2.73) / 0.44) * (1 - smooth((phase - 3.18) / 0.25)),
  };
}

function atPlace({ kind, face, look }: Place, { x, z }: Step, waiting = false): ResidentPosition {
  const angle = waiting ? 0 : face;
  if (kind === "tree" || kind === "log" || kind === "shelter") {
    const seat = kind === "tree" ? treeBench : kind === "log" ? logBench : benchSpot;
    return { x, z, face: angle, y: seat.height - 0.66, action: "rest", seat: kind };
  }
  return { x, z, face: angle, y: kind === "bridge" ? bridgeLift(z) : 0, action: "stand", look: waiting ? undefined : look };
}

// Every resident's walk is settled here. A walk starts only if it stays clear of all walks
// already under way and of everyone who has stopped, so residents never meet on the way.
export class Grove {
  private readonly walkers = new Map<string, Walker>();
  private places: Place[] = [];
  private nextOuting = 18;
  private nextEncounter = 0;
  private lastVisitor = -1;
  private readonly random: () => number;

  constructor(random: () => number = Math.random) {
    this.random = random;
  }

  update(residents: Resident[], time: number, reduced: boolean) {
    const ids = new Set(residents.map(({ id }) => id));
    for (const id of this.walkers.keys()) if (!ids.has(id)) this.walkers.delete(id);
    this.places = restPlaces(residents.map(({ slot }) => slot.site));
    const open = new Set(this.places.map(({ key }) => key));
    for (const { id, slot, state, resting, waiting = false } of residents) {
      const walker = this.walkers.get(id);
      if (!walker || walker.slot.index !== slot.index || walker.slot.kind !== slot.kind) {
        this.add({ id, slot, state, resting, waiting }, time);
        continue;
      }
      // A process that ends after its answer leaves the resident resting as before.
      if (resting !== walker.resting || (!resting && (state !== walker.state || waiting !== walker.waiting))) {
        this.leaveWork(walker, time);
        walker.encounter = undefined;
        walker.goal = resting ? "rest" : "work";
        walker.next = time;
      }
      walker.state = state;
      walker.resting = resting;
      walker.waiting = waiting;
      const last = walker.frames.at(-1)!;
      if (last.place!.kind !== "work" && !open.has(last.place!.key)) {
        // The bench went away with its worksite.
        last.place = { ...last.place!, kind: "trail", look: undefined };
        walker.next = Math.min(walker.next, Math.max(time, last.at));
      }
    }
    if (reduced) this.settle(time);
    else for (const walker of this.walkers.values()) this.pursue(walker, time);
  }

  // Reduced motion keeps each resident at their own work spot or bench seat.
  settle(time: number) {
    for (const walker of this.walkers.values()) {
      const place = walker.resting ? stillRestPlace(walker.slot) : walker.work;
      if (walker.frames.length > 1 || walker.frames[0].place!.key !== place.key) this.stop(walker, place, time);
      walker.goal = undefined;
      walker.encounter = undefined;
      walker.next = time + between(1, 7, this.random());
    }
  }

  // Residents outside the view keep still, but never where they would be in someone's way.
  advance(time: number, inView: (id: string) => boolean) {
    for (const walker of this.walkers.values()) {
      if (walker.goal) this.pursue(walker, time);
      else if (walker.resting && time >= walker.next && time >= arrival(walker.frames) &&
          (blocksWay(walker.frames.at(-1)!.place!) || inView(walker.id))) this.stroll(walker, time);
    }
    if (time >= this.nextOuting) this.startOuting(time, inView);
    if (time >= this.nextEncounter) this.pairNeighbors(time, inView);
  }

  private pairNeighbors(time: number, inView: (id: string) => boolean) {
    this.nextEncounter = time + 0.25;
    const paused: { at: Frame; walker: Walker }[] = [];
    for (const walker of this.walkers.values()) {
      const at = walker.frames.at(-1)!;
      const kind = at.place!.kind;
      if (!walker.resting || walker.waiting || walker.goal || walker.encountered || at.at > time ||
          walker.next - time < 1.45 || !inView(walker.id) || (kind !== "side" && kind !== "bank" && kind !== "trail")) continue;
      const neighbor = paused.findIndex(({ at: there }) => {
        if (!at.place!.look && !there.place!.look) return false;
        const gap = Math.hypot(there.x - at.x, there.z - at.z);
        return gap >= clearance && gap <= 2.9;
      });
      if (neighbor < 0) {
        paused.push({ at, walker });
        continue;
      }
      const [{ walker: peer, at: there }] = paused.splice(neighbor, 1);
      const end = Math.min(walker.next, peer.next, time + 2.7);
      const face = Math.atan2(there.x - at.x, there.z - at.z);
      walker.encounter = { peer: peer.id, face, start: time, end };
      peer.encounter = { peer: walker.id, face: face + Math.PI, start: time, end };
      walker.encountered = peer.encountered = true;
    }
  }

  moving(id: string, time: number) {
    const walker = this.walkers.get(id);
    return !!walker && (walker.goal !== undefined || time < arrival(walker.frames) || time < (walker.encounter?.end ?? 0));
  }

  workStarted(id: string) {
    return arrival(this.walkers.get(id)!.frames);
  }

  position(id: string, time: number, steady = false): ResidentPosition {
    const walker = this.walkers.get(id)!;
    const { frames } = walker;
    const leg = legAt(frames, time);
    const from = frames[leg];
    const to = frames[leg + 1];
    if (!to) {
      if (from.place!.kind !== "work") {
        const position = atPlace(from.place!, from, walker.waiting);
        const turn = walker.encounter;
        if (!steady && turn && time < turn.end && this.walkers.get(turn.peer)?.encounter?.peer === id) {
          const delta = turn.face - position.face;
          const reach = smooth((time - turn.start) / 0.45) * smooth((turn.end - time) / 0.45);
          position.face += Math.atan2(Math.sin(delta), Math.cos(delta)) * reach;
          position.look = "company";
        }
        return position;
      }
      if (!walker.resting) return atWork(walker, time, steady);
      return { x: from.x, z: from.z, y: 0, face: walker.work.face, action: "stand" };
    }
    if (from.place) return atPlace(from.place, from, walker.waiting);
    const { x, z } = pointAt(frames, leg, time);
    const y = Math.abs(x - bridgeX) < 0.55 ? bridgeLift(z) : 0;
    return { x, z, y, face: Math.atan2(to.x - from.x, to.z - from.z), action: "walk" };
  }

  private add(resident: Resident, time: number) {
    const work = workPlace(resident.slot);
    const walker: Walker = {
      ...resident, work, frames: [], next: time + between(2, 8, this.random()), recent: [], strolls: 0,
    };
    this.stop(walker, work, time);
    const seat = logPlace(resident.slot.site, resident.slot.bench);
    this.walkers.set(resident.id, walker);
    // A visitor may be using the seat of a resident who already rests when they appear.
    if (resident.resting && this.isClear(walker, [{ ...seat.approach.at(-1)!, at: time, place: seat }], time)) {
      this.stop(walker, seat, time);
    }
  }

  private stop(walker: Walker, place: Place, time: number) {
    walker.frames = [{ ...place.approach.at(-1)!, at: time, place }];
  }

  // A carrier may be halfway to the stack. Their own row is always free, so walk back along it first.
  private leaveWork(walker: Walker, time: number) {
    const last = walker.frames.at(-1)!;
    if (last.place !== walker.work || time < last.at) return;
    const { x, z } = atWork(walker, time, false);
    if (!same({ x, z }, last)) walker.frames = walk([{ x, z }, last], time, outingSpeed, walker.work);
  }

  private isClear(walker: Walker, frames: Frame[], time: number) {
    const [low, high] = reachOf(frames, 0);
    for (const other of this.walkers.values()) {
      if (other === walker) continue;
      const [otherLow, otherHigh] = reachOf(other.frames, legAt(other.frames, time));
      if (otherLow > high + clearance || otherHigh < low - clearance) continue;
      if (meets(frames, other.frames, time)) return false;
    }
    return true;
  }

  // The way from wherever the resident is now, even in the middle of another walk.
  private route({ frames }: Walker, to: Place, time: number) {
    const leg = legAt(frames, time);
    const from = frames[leg];
    const ahead = frames[leg + 1];
    const here: Step = { ...pointAt(frames, leg, time), trail: from.trail && (!ahead || ahead.trail) };
    const rest = withoutBacktracking([...frames.slice(leg), ...pathBetween(frames.at(-1)!.place!, to)]);
    if (ahead && rest[1] && same(rest[1], ahead)) rest.shift();
    return withoutBacktracking([here, ...rest]);
  }

  private go(walker: Walker, place: Place, time: number, speeds: number[]) {
    const steps = this.route(walker, place, time);
    for (const speed of speeds) {
      const frames = walk(steps, time, speed, place);
      if (!this.isClear(walker, frames, time)) continue;
      walker.frames = frames;
      walker.encounter = undefined;
      return true;
    }
    return false;
  }

  // Until the way is clear, finish the walk already under way: nobody else will cross it.
  private pursue(walker: Walker, time: number) {
    if (!walker.goal || time < walker.next) return;
    if (walker.goal === "work") {
      if (this.go(walker, walker.work, time, returnSpeeds)) {
        walker.goal = undefined;
        walker.strolls = 0;
      }
    } else {
      const own = logPlace(walker.slot.site, walker.slot.bench);
      const seats = this.places.filter(({ key, kind }) => kind === "log" && key.startsWith(`log/${walker.slot.site}/`));
      for (const seat of [own, ...seats.filter(({ key }) => key !== own.key)]) {
        if (!this.go(walker, seat, time, settleSpeeds)) continue;
        walker.goal = undefined;
        this.arrive(walker, seat);
        return;
      }
    }
    walker.next = time + 0.25;
  }

  private arrive(walker: Walker, place: Place) {
    const seated = isSeat(place);
    const [low, high] = seated ? [5, 14] : [1.5, 4];
    walker.next = arrival(walker.frames) + between(low, high, this.random());
    walker.strolls = seated ? 0 : walker.strolls + 1;
    walker.recent = [place.key, ...walker.recent].slice(0, 3);
    walker.encountered = false;
  }

  private stroll(walker: Walker, time: number) {
    const here = walker.frames.at(-1)!;
    const seated = isSeat(here.place!);
    const options = this.places.flatMap((place) => {
      const distance = Math.abs(place.approach[0].x - walker.slot.origin);
      if (distance > wanderReach || walker.recent.includes(place.key)) return [];
      let weight = { log: 1, tree: 1.7, shelter: 2, side: 2, trail: 2, bridge: 3, bank: 2, work: 0 }[place.kind];
      if (isSeat(place)) weight *= seated ? 0.1 : walker.strolls > 2 ? 6 : 1;
      weight /= 1 + Math.abs(place.approach[0].x - here.x) / siteLength;
      return [{ place, order: Math.log(1 - this.random()) / weight }];
    }).sort((a, b) => b.order - a.order);
    for (const { place } of options.slice(0, 6)) {
      if (!this.go(walker, place, time, [between(1, 1.4, this.random())])) continue;
      this.arrive(walker, place);
      return;
    }
    walker.next = time + between(0.6, 1.5, this.random());
  }

  // Residents working beside the bridge take turns visiting the shared shelter.
  private startOuting(time: number, inView: (id: string) => boolean) {
    this.nextOuting = time + 0.5;
    const ready = [...this.walkers.values()].filter((walker) => {
      const { slot, state, resting, waiting, goal, frames, work, id } = walker;
      return slot.site === 0 && state === "running" && !resting && !waiting && !goal && frames.at(-1)!.place === work &&
        time >= arrival(frames) + 12 && inView(id) && same(atWork(walker, time, false), frames.at(-1)!);
    }).sort((a, b) => a.slot.seat - b.slot.seat);
    const turn = ready.findIndex(({ slot }) => slot.seat > this.lastVisitor);
    const walker = ready[Math.max(0, turn)];
    if (!walker) return;
    const out = walk(this.route(walker, shelterYard, time), time, outingSpeed, shelterYard);
    const back = walk(pathBetween(shelterYard, walker.work), arrival(out) + outingPause, outingSpeed, walker.work);
    const frames = [...out, ...back];
    if (!this.isClear(walker, frames, time)) return;
    walker.frames = frames;
    this.lastVisitor = walker.slot.seat;
    this.nextOuting = arrival(frames) + 3;
  }
}
