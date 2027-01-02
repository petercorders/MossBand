import { WorkClock } from "./pace.ts";
import {
  basketStumpHeight, benchSpot, bridgeLift, bridgeX, creekLedge, fireSeats, logBench, logPlace, picnicSeats, restPlaces, shelterYard,
  siteLength, stillRestPlace, treeBench, treeWalkFront, walkZ, workPlace,
  type BasketSeat, type Place, type Step, type WorkSlot,
} from "./commons.ts";
import type { SessionState } from "./model";
import { seatsPerSite, type WorkKind } from "./seats.ts";
import { hasToolLoop, nextToolChange, toolWorkSound, workRole } from "./work-roles.ts";
import type { WorkSound } from "./forest-synth.ts";

export type ResidentPosition = {
  x: number; z: number; y: number; face: number; action: "work" | "walk" | "rest" | "stand" | "wave";
  stride?: number; carrying?: boolean; lift?: number; stoop?: number;
  seat?: "log" | "tree" | "shelter" | "creek" | BasketSeat;
  greeting?: boolean;
  look?: Place["look"] | "company";
  snack?: Place["snack"];
  sip?: number;
  // From 0 to 1: down on the seat, down on the heels, asleep, bowing to a neighbor, and looking down.
  sit?: number; crouch?: number; doze?: number; nod?: number; tilt?: number;
  recline?: number;
  // From -1 to 1: the head to either side, and the feet that dangle from a seat.
  gaze?: number; swing?: number;
};

export interface Resident {
  id: string;
  slot: WorkSlot;
  state: SessionState | "unobserved";
  resting: boolean;
  waiting?: boolean;
}

// Residents who wait together wave at their own pace and take their pauses at different moments.
const waveCycle = (index: number) => 2.6 + (index % 5) * 0.23;
const wavePhase = (time: number, index: number) => (time / waveCycle(index) + index * 0.618) % 1;

// How far the raised arm swings, from -1 to 1.
export function waveSwing(time: number, index: number) {
  const phase = wavePhase(time, index);
  return phase < 0.6 ? Math.sin(phase / 0.6 * Math.PI * 6) : 0;
}

const chopCycle = 1.78;
const chopFalls = 0.54, chopLands = 0.69;
const chopPhase = (elapsed: number, index: number) => (elapsed / chopCycle + index * 0.27) % 1;
const haulCycle = 6;
const fishingCycle = 12;
const wateringCycle = 2.8;
const waterStarts = 0.27;
const smooth = (value: number) => {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
};

// Raise the axe, look, strike, and leave it on the block for a while.
export function chopLift(elapsed: number, index: number) {
  const phase = chopPhase(elapsed, index);
  if (phase < 0.38) return smooth(phase / 0.38);
  return phase < chopFalls ? 1 : 1 - smooth((phase - chopFalls) / (chopLands - chopFalls));
}

const wateringPhase = (elapsed: number, index: number) => (Math.max(0, elapsed) / wateringCycle + index * 0.27) % 1;

export function wateringPose(elapsed: number, index: number, steady: boolean) {
  if (steady) return { pour: 0, flow: 0, sway: 0 };
  const phase = wateringPhase(elapsed, index);
  return {
    pour: smooth((phase - 0.08) / 0.22) * (1 - smooth((phase - 0.57) / 0.21)),
    flow: smooth((phase - waterStarts) / 0.07) * (1 - smooth((phase - 0.55) / 0.15)),
    sway: Math.sin((phase - 0.35) * 42) * smooth((phase - 0.35) / 0.12) *
      (1 - smooth((phase - 0.53) / 0.33)) * -0.17,
  };
}

const fishingTime = (elapsed: number, index: number) => (Math.max(0, elapsed) + index * 2.13) % fishingCycle;
const liftsCatch = (time: number) => time >= 9.4 && time < 11.4;

export function fishingCatchCycle(elapsed: number) {
  if (liftsCatch(fishingTime(elapsed, 0))) return Math.floor(elapsed / fishingCycle);
}

// Raise the tip, follow the cast and let the float settle. After a long wait, lift the
// catch to hand height and lower the rod again before the next cast.
export function fishingPose(elapsed: number, index: number, steady: boolean) {
  const time = steady ? 5 : fishingTime(elapsed, index);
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
    reach, rise: arc + (1 - reach) * 0.36 + lift * 0.89, catch: liftsCatch(time),
  };
}

// The user's own resident waters for pleasure and rests between two pours.
const pourAndRest = wateringCycle + 1.8;

export function leisurePose(clock: number, steady: boolean) {
  return wateringPose(Math.min(clock % pourAndRest, wateringCycle - 0.01), 0, steady);
}

// How the body is built: the hips and shoulders of someone who stands, and how long the limbs are.
export const hips = 0.69;
export const shoulders = { x: 0.31, y: 0.47, z: 0.025 };
export const armLength = 0.365;
export const thighLength = 0.288;
const shinLength = 0.35;

// The hips sink and go back just as far as the bent legs reach, so both feet stay where they are.
export function crouched(crouch: number) {
  const bent = crouch * 1.72;
  const folded = crouch * 2.18;
  return {
    bent, folded,
    back: thighLength * Math.sin(bent) - shinLength * Math.sin(folded - bent),
    drop: thighLength * (1 - Math.cos(bent)) + shinLength * (1 - Math.cos(folded - bent)),
  };
}

export interface Reach { x: number; y: number; z: number }

type Key = readonly [at: number, ...values: number[]];

// Eases from each key to the next. The last one is where the first one begins again.
function along(keys: readonly Key[], time: number) {
  let next = 1;
  while (next < keys.length - 1 && keys[next][0] <= time) next++;
  const [from, ...before] = keys[next - 1];
  const [to, ...after] = keys[next];
  const share = smooth((time - from) / (to - from));
  return before.map((value, index) => value + (after[index] - value) * share);
}

// Everybody begins with the first step of their work. Neighbors who arrive together start one after
// another and take slightly different times, so they do not work in step.
const ownStart = (index: number) => index % 4 * 1.3;
const ownPace = (index: number) => 1 + index % 4 * 0.05;
const inCycle = (elapsed: number, index: number, cycle: number) =>
  Math.max(0, elapsed - ownStart(index)) / ownPace(index) % cycle;

// Berries: reach out, pull, lay them in the basket. Once from high up, once down on bent knees, once more
// from the top, and then a rest. The hand is given from the feet: to the side that faces the user, up and forward.
const hanging = [0.34, 0.80, 0.07, 0.03, 0];
const overBasket = [-0.06, 0.93, 0.43, 0.20, 0];
const picks = [[0.17, 0.97, 0.70, 0.36, 0], [0.20, 0.66, 0.68, 0.74, 0.62], [0.08, 1.00, 0.69, 0.40, 0]];
const pickTimes = [0.95, 3.7, 6.5];
const gatheringKeys: Key[] = [
  [0, ...hanging],
  ...pickTimes.flatMap((at, index): Key[] => {
    const [x, y, z, lean, crouch] = picks[index];
    return [[at, x, y, z, lean, crouch], [at + 0.35, x, y, z, lean, crouch],
      [at + 0.72, x, y - 0.05, z - 0.09, lean - 0.07, crouch], [at + 1.55, ...overBasket], [at + 1.9, ...overBasket]];
  }),
  [9.2, ...hanging], [11, ...hanging],
];
export const gatheringCycle = gatheringKeys.at(-1)![0];

export function gatheringPose(elapsed: number, index: number, steady: boolean) {
  // Reduced motion shows a rest: one hand on the handle and the other on the rim.
  const time = steady ? 0 : inCycle(elapsed, index, gatheringCycle);
  const [x, y, z, lean, crouch] = steady ? [-0.02, 0.86, 0.42, 0.06, 0] : along(gatheringKeys, time);
  const pull = pickTimes.find((at) => time >= at + 0.3 && time < at + 1.5);
  const since = pull === undefined ? 0 : time - pull;
  return {
    hand: { x, y, z }, lean, crouch,
    basket: { x: -0.15, y: 1.02 - crouched(crouch).drop, z: 0.41 },
    // The berries leave the bush with the pull and stay in the basket when the hand opens.
    berries: !steady && pickTimes.some((at) => time >= at + 0.35 && time < at + 1.72),
    shake: pull === undefined ? 0 : Math.sin((since - 0.3) * 15) * once((since - 0.3) / 1.2) * 0.05,
    look: steady ? 0.12 : 0.10 + envelope(time, 9.3, 10.4, 0.4) * 0.26,
  };
}

// The pot: lower the ladle, stir round and round, lift it out over the pot, look and rest.
export const ladle = { length: 0.98, hands: 0.12 };
const stirTurn = 1.6;
const stirringKeys: Key[] = [
  [0, 1, 0, 0.02], [0.9, 0, 0, 0.13], [1.5, 0, 1, 0.13], [6.1, 0, 1, 0.13], [6.7, 0, 0, 0.13], [7.5, 1, 0, 0.02], [9.3, 1, 0, 0.02],
];
export const stirringCycle = stirringKeys.at(-1)![0];

// The end of the ladle is given from the middle of the pot, and what the upper hand holds from the feet.
// All ladles in a pot go round together, or they would meet. Each cook rests on their own time.
export function stirringPose(elapsed: number, clock: number, index: number, face: number, steady: boolean) {
  const [lift, round, lean] = steady ? [0, 0, 0.11] : along(stirringKeys, inCycle(elapsed, index, stirringCycle));
  const angle = clock / stirTurn * Math.PI * 2 + face;
  const side = Math.cos(angle) * round, depth = Math.sin(angle) * round;
  return {
    end: { x: side * 0.15, y: 0.67 + lift * 0.32, z: -0.29 + depth * 0.15 },
    hold: { x: 0.05 + side * 0.13, y: 1.12 + lift * 0.02 - depth * 0.05, z: 0.37 + depth * 0.10 },
    lean: lean + depth * 0.09, roll: side * -0.09, lift,
    look: 0.22 + lift * 0.10,
  };
}

function passed(before: number, after: number, cycle: number, beat: number) {
  return Math.floor((before - beat) / cycle) < Math.floor((after - beat) / cycle);
}

// Check for the contact within the same work cycle the drawings use. A long discontinuity (returning
// to the view, for example) does not replay the sounds of actions that already happened.
// `round` are the same two moments by the forest's time, which all ladles in a pot go round by.
export function workSoundCue(kind: WorkKind, index: number, started: number, before: number, after: number, face: number,
  round = [before, after]): WorkSound | undefined {
  if (before < started || after - before > 0.55 || after <= before) return;
  const a = before - started, b = after - started;
  const crosses = (cycle: number, offset: number, beat: number) => passed(a + offset, b + offset, cycle, beat);
  const role = workRole(kind, index % seatsPerSite);
  if (hasToolLoop(role)) {
    const { sound, beats, cycle } = toolWorkSound(role);
    return beats.some((at) => crosses(cycle, 0, at)) ? sound : undefined;
  }
  switch (role) {
    case "split": return crosses(chopCycle, index * 0.27 * chopCycle, chopLands * chopCycle) ? "wood" : undefined;
    case "pour": return crosses(wateringCycle, index * 0.27 * wateringCycle, waterStarts * wateringCycle) ? "pour" : undefined;
    case "cast": return crosses(fishingCycle, index * 2.13, 1.51) ? "splash" : undefined;
    case "carry": return before >= firstHaul(started) && passed(before, after, haulCycle, 3.17) ? "wood" : undefined;
    case "pick": return a >= ownStart(index) && pickTimes.some((time) =>
      passed((a - ownStart(index)) / ownPace(index), (b - ownStart(index)) / ownPace(index), gatheringCycle, time + 0.72)) ? "brush" : undefined;
    case "stir": {
      const phase = inCycle(b, index, stirringCycle);
      const offset = face * stirTurn / (2 * Math.PI);
      return phase >= 1.5 && phase < 6.1 && passed(round[0] + offset, round[1] + offset, stirTurn, 0) ? "stir" : undefined;
    }
  }
}

// How long a picture of somebody lasts, stretch by stretch of what they do over and over. A strike, a cast
// and a step need every picture. Fifteen a second are enough for what is slower, and a little less than their
// time so that no screen refresh is missed. Where nothing moves the picture stays.
const every = 0, calm = 0.058, still = Infinity;
export { calm as calmPicture };
type Stretch = readonly [until: number, lasts: number];
const stretches = {
  chop: [[0.38 * chopCycle, every], [0.54 * chopCycle, still], [0.69 * chopCycle, every], [chopCycle, still]],
  haul: [[5.45, every], [haulCycle, still]],
  water: [[0.224, still], [2.41, calm], [wateringCycle, still]],
  fish: [[1.96, every], [8.8, still], [fishingCycle, calm]],
  gather: [
    // The berries drop into the basket while the hand rests on it.
    ...pickTimes.flatMap((at): Stretch[] =>
      [[at, calm], [at + 0.3, still], [at + 1.55, calm], [at + 1.72, still], [at + 1.74, calm], [at + 1.9, still]]),
    [9.7, calm], [10.4, still], [10.8, calm], [gatheringCycle, still],
  ],
  // The steam rises and the flames lick also while the ladle rests.
  cook: [[stirringCycle, calm]],
  // The user's own resident rests longer between two pours.
  leisure: [[0.224, still], [2.41, calm], [pourAndRest, still]],
} satisfies Record<Exclude<WorkKind, "mushroom" | "basket" | "beekeeping" | "pottery"> | "leisure", Stretch[]>;

// The seconds from `at` until the picture has to change: when it has lasted long enough, or earlier
// when something quicker begins.
function lasts(stretches: readonly Stretch[], at: number) {
  let index = stretches.findIndex(([until]) => at < until);
  const [, own] = stretches[index];
  let [ahead] = stretches[index];
  ahead -= at;
  while (ahead < own) {
    index = (index + 1) % stretches.length;
    const [until, next] = stretches[index];
    if (next < own) return ahead;
    ahead += until - (stretches[index - 1]?.[0] ?? 0);
  }
  return own;
}

// When a resident at work, last drawn at `drawn`, looks different again. They came to work at `started`.
export function nextWorkPicture(kind: WorkKind, index: number, started: number, drawn: number) {
  if (drawn < started) return started;
  const elapsed = drawn - started;
  const role = workRole(kind, index % seatsPerSite);
  if (hasToolLoop(role)) return drawn + nextToolChange(role, elapsed, calm);
  switch (role) {
    case "split": return drawn + lasts(stretches.chop, chopPhase(elapsed, index) * chopCycle);
    case "pour": return drawn + lasts(stretches.water, wateringPhase(elapsed, index) * wateringCycle);
    case "cast": return drawn + lasts(stretches.fish, fishingTime(elapsed, index));
    case "carry": return Math.max(drawn + lasts(stretches.haul, drawn % haulCycle), firstHaul(started));
    case "stir": return drawn + calm;
    case "pick": {
      // Their own pace makes the rests longer, not the pictures.
      const left = lasts(stretches.gather, inCycle(elapsed, index, gatheringCycle));
      return Math.max(started + ownStart(index), drawn + (left > calm ? left * ownPace(index) : left));
    }
    default: return Infinity;
  }
}

// The same for the raised hand of somebody who waits.
export function nextWavePicture(index: number, drawn: number) {
  const cycle = waveCycle(index);
  return drawn + lasts([[0.6 * cycle, every], [cycle, still]], wavePhase(drawn, index) * cycle);
}

// The same for the user's own resident, who fishes or waters for as long as `drawn`.
export function nextPastimePicture(kind: "fish" | "water", drawn: number) {
  return drawn + (kind === "fish" ? lasts(stretches.fish, fishingTime(drawn, 0)) : lasts(stretches.leisure, drawn % pourAndRest));
}

// How far the head goes to either side while the body stays with its work.
const headTurn = 1.2;
const glanceTurnSpeed = 9;
const glanceSeconds = 0.3;
const glanceStays = 2.1;

// How a resident answers the user's own: they look up, nod, and go on. It lies over whatever they do and
// is known to nobody else here, so no work, walk or seat depends on it.
export class Glance {
  // From 0 to 1: how much of the attention is with the user's resident.
  share = 0;
  // Which way the head and the body turn from where the body faces, and how far the head is down.
  head = 0;
  body = 0;
  nod = 0;
  private attention = 0;
  private time: number;
  private since: number;
  private turned = false;

  constructor(time: number) {
    this.time = this.since = time;
  }

  // Spoken to once more before it was over.
  again() {
    this.since = this.time;
  }

  // `free` is somebody whose hands are empty and who stands: they turn as a whole. Answers whether it goes on.
  advance(time: number, face: number, toward: number, free: boolean) {
    const seconds = Math.max(0, time - this.time);
    this.time = time;
    const stays = time - this.since < glanceStays;
    this.attention = Math.min(1, Math.max(0, this.attention + (stays ? seconds : -seconds) / glanceSeconds));
    this.share = smooth(this.attention);
    this.turn(face, toward, free, this.turned ? glanceTurnSpeed * seconds : Infinity);
    const spoken = time - this.since - glanceSeconds;
    this.nod = (once(spoken / 0.6) + once((spoken - 0.5) / 0.5) * 0.6) * 0.42;
    return stays || this.attention > 0;
  }

  // One picture of it, for whoever asked for less movement.
  hold(face: number, toward: number, free: boolean) {
    this.share = 1;
    this.nod = 0.12;
    this.turn(face, toward, free, Infinity);
  }

  private turn(face: number, toward: number, free: boolean, most: number) {
    const whole = turnOf(face, toward);
    const close = (from: number, to: number) => from + Math.sign(to - from) * Math.min(Math.abs(to - from), most);
    this.body = close(this.body, free ? this.body + turnOf(this.body, whole) : 0);
    const rest = turnOf(this.body, whole);
    // Someone right behind is seen over the shoulder that the user can see too.
    const side = Math.abs(rest) < 2.4 ? Math.sign(rest) : Math.cos(face + headTurn) > Math.cos(face - headTurn) ? 1 : -1;
    this.head = close(this.head, Math.abs(rest) > headTurn ? side * headTurn : rest);
    this.turned = true;
  }
}

// Closest that two residents may come, including while one passes in front of a log seat.
export const clearance = 0.95;
const sampleSeconds = 0.1;
const gridStep = 0.6;
const wanderReach = siteLength * 2 + 1;
// Shared stops branch off the trail, so include their approach and the width of the destination site.
export const residentReach = wanderReach + siteLength;
const outingSpeed = 1.4;
const outingPause = 3.5;
const returnSpeeds = [2.2, 1.7, 1.25, 0.9];
const settleSpeeds = [1.8, 1.4, 1];

const turnSpeed = 8;
const sitSeconds = 0.8;
const crouchSeconds = 0.6;
const greetSeconds = 2.5;
const turnBackSeconds = 0.45;
const dozeSeconds = 1.3;
const reclineSeconds = 1.35;
const fidgetSeconds = 2.8;
// The ground one swing of the legs covers.
const pace = 0.65;

const loose = ["doze", "nod", "tilt", "gaze", "swing", "stride"] as const;

// Where a resident is at a given time. The last frame holds until a new walk replaces it.
// Two frames at one spot are a pause to turn or to get up from a crouch.
interface Frame extends Step {
  at: number;
  face: number;
  crouch: number;
  recline?: number;
  // The way walked since the last pause.
  far: number;
  place?: Place;
}

// What a resident does between arriving somewhere and leaving again, with one small movement at most.
interface Stay {
  from: number;
  until: number;
  fidget?: number;
}

type Fading = { since: number } & Record<typeof loose[number], number>;

interface Pose {
  face: number;
  crouch?: number;
  recline?: number;
  far: number;
  fading: Fading;
}

interface Walker extends Resident {
  clock: WorkClock;
  frames: Frame[];
  work: Place;
  standingWork?: Place;
  greeting?: boolean;
  goal?: "work" | "rest";
  next: number;
  recent: string[];
  strolls: number;
  encountered?: boolean;
  encounter?: { peer: string; face: number; start: number; end: number; bow: number };
  stay?: Stay;
  // What the head and the legs were doing when the walk began. It fades while the resident sets off.
  fading?: Fading;
  // The body just before a new state, which can turn a caller to the front at once.
  seen?: Pose;
}

const same = (a: Step, b: Step) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.z - b.z) < 1e-6;
const sameStep = (a: Step, b: Step) => same(a, b) && (a.sit ?? 0) === (b.sit ?? 0);
const fidgets = ({ fidget }: Stay, time: number) => fidget !== undefined && time >= fidget && time < fidget + fidgetSeconds;
const gathering = ({ kind }: Place) => kind === "fire" || kind === "picnic";
const isSeat = ({ kind }: Place) => kind === "log" || kind === "tree" || kind === "shelter" || kind === "creek" || kind === "fire" || kind === "picnic";
// Someone standing here is in the way of the shared trail or the bridge.
const blocksWay = ({ kind }: Place) => kind === "trail" || kind === "bridge" || kind === "bank";
const between = (low: number, high: number, random: number) => low + (high - low) * random;
const turnOf = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
const headingOf = (from: Step, to: Step) => Math.atan2(to.x - from.x, to.z - from.z);
// Down after the start, up again after the end.
const envelope = (time: number, start: number, end: number, seconds: number) =>
  smooth((time - start) / seconds) * (1 - smooth((time - end) / seconds));
const once = (progress: number) => progress > 0 && progress < 1 ? Math.sin(progress * Math.PI) ** 2 : 0;

// Paths form a tree, so removing every turn back leaves the direct way.
export function withoutBacktracking(steps: Step[]) {
  const path: Step[] = [];
  for (const step of steps) {
    for (;;) {
      const last = path.at(-1);
      const before = path.at(-2);
      const turnsBack = last && before && (sameStep(before, step) ||
        (before.trail && last.trail && step.trail && (last.x - before.x) * (step.x - last.x) < 0));
      if (!turnsBack) break;
      path.pop();
    }
    if (!path.length || !sameStep(path.at(-1)!, step)) path.push(step);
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

// Residents turn on the spot before they set off another way, and face the front to sit down or get up.
function walk(steps: Step[], start: number, speed: number, place: Place, { face, crouch = 0, recline = 0, far = 0 }: {
  face: number; crouch?: number; recline?: number; far?: number;
}): Frame[] {
  const frames: Frame[] = [];
  // Someone on the way back to work also gets up and turns faster.
  const hurry = Math.max(1, speed / outingSpeed);
  let at = start;
  if (recline) {
    const { x, z } = steps[0];
    frames.push({ x, z, at, face, crouch: 0, recline, far: 0 });
    at += recline * reclineSeconds / hurry;
  }
  for (const [index, { x, z, trail, sit = 0, ledge, basketSeat }] of steps.entries()) {
    const next = steps[index + 1];
    const seating = !!next && sit !== (next.sit ?? 0);
    const seatFace = basketSeat ? face : next?.basketSeat ? place.face : ledge || next?.ledge ? creekLedge.face : 0;
    const heading = !next ? place.face : seating ? seatFace : headingOf({ x, z }, next);
    const turn = Math.abs(turnOf(face, heading));
    const pause = Math.max(turn > 0.3 ? turn / turnSpeed : 0, crouch * crouchSeconds) / hurry;
    if (pause) {
      frames.push({ x, z, trail, sit, ledge, basketSeat, at, face, crouch, far });
      at += pause;
      far = 0;
    }
    face = heading;
    crouch = 0;
    frames.push({ x, z, trail, sit, ledge, basketSeat, at, face, crouch, far });
    if (!next) break;
    const length = Math.hypot(next.x - x, next.z - z);
    at += seating ? Math.abs((next.sit ?? 0) - sit) * sitSeconds / hurry : length / speed;
    far = seating ? 0 : far + length;
  }
  frames.at(-1)!.place = place;
  return frames;
}

const arrival = (frames: Frame[]) => frames.at(-1)!.at;

function legAt(frames: Frame[], time: number, from = 0) {
  let leg = from;
  while (leg < frames.length - 1 && frames[leg + 1].at <= time) leg++;
  return leg;
}

function pointAt(frames: Frame[], leg: number, time: number): Step {
  const from = frames[leg];
  const to = frames[leg + 1];
  if (!to) return from;
  const { sit = 0 } = from;
  const lower = (to.sit ?? 0) - sit;
  const even = Math.max(0, (time - from.at) / (to.at - from.at));
  const fraction = lower ? smooth(even) : even;
  return {
    x: from.x + (to.x - from.x) * fraction, z: from.z + (to.z - from.z) * fraction,
    sit: sit + lower * fraction, basketSeat: from.basketSeat ?? to.basketSeat,
  };
}

// The legs swing with the ground they cover, and come together before every pause.
function strideAt(frames: Frame[], leg: number, time: number) {
  const from = frames[leg];
  const to = frames[leg + 1];
  if ((from.sit ?? 0) !== (to.sit ?? 0)) return { far: 0, stride: 0 };
  const fraction = (time - from.at) / (to.at - from.at);
  if (same(from, to)) return { far: 0, stride: Math.sin(fraction * Math.PI) * 0.08 * Math.abs(turnOf(from.face, to.face)) };
  const far = from.far + (to.far - from.far) * fraction;
  let last = leg + 1;
  while (frames[last + 1]?.far > frames[last].far) last++;
  return { far, stride: Math.sin(far / pace * Math.PI) * 0.54 * Math.min(1, far / 0.3, (frames[last].far - far) / 0.3) };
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

// After a walk, wait for the next pickup instead of joining in the middle of a haul.
const firstHaul = (started: number) => Math.ceil(started / haulCycle) * haulCycle;

function atWork({ slot, state, frames, clock, waiting: calling, greeting }: Walker, time: number, steady: boolean): ResidentPosition {
  const { worker, target, origin } = slot;
  const { x, z, basketSeat, face } = frames.at(-1)!;
  if (state === "unobserved" && !basketSeat) return { x, z, face, y: 0, action: "stand" };
  if (basketSeat) return { x, z, face, y: seatHeight(basketSeat), sit: 1, seat: basketSeat, action: calling || greeting || state === "unobserved" ? "stand" : "work" };
  // Whoever needs the user turns to the front.
  if (calling) return { x, z, face: 0, y: 0, action: "wave" };
  if (greeting) return { x, z, face, y: 0, action: "stand", greeting: true };
  const worked = clock.read(arrival(frames), time);
  const phase = worked % haulCycle;
  const waiting = worked < firstHaul(arrival(frames));
  const carrier = slot.kind === "haul" && workRole(slot.kind, slot.seat) === "carry";
  if (steady && carrier && state === "running") return { x, z, face, y: 0, action: "work", carrying: true, lift: 1 };
  if (!carrier || state !== "running" || waiting) {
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

export const seatHeight = (kind: NonNullable<ResidentPosition["seat"]>) =>
  (kind === "mat" ? 0.17 : kind === "stump" ? basketStumpHeight
    : (kind === "tree" ? treeBench : kind === "log" ? logBench : kind === "creek" ? creekLedge : benchSpot).height) - 0.66;

const workDestination = (walker: Walker) =>
  (walker.waiting || walker.greeting || walker.state === "unobserved" ? walker.standingWork : undefined) ?? walker.work;

function atPlace({ kind, face, look, snack }: Place, { x, z, sit }: Step, waiting: boolean, resting: boolean): ResidentPosition {
  // Keep feet over the water and bodies on the mat while a caller waits for a clear route.
  const angle = waiting && kind !== "creek" && kind !== "sky" ? 0 : face;
  if (sit && snack) return { x, z, face: angle, y: seatHeight("mat"), action: "rest", seat: "mat", sit,
    look: resting ? look : undefined, snack: resting ? snack : undefined };
  if (kind === "tree" || kind === "log" || kind === "shelter" || kind === "creek") {
    return { x, z, face: angle, y: seatHeight(kind), action: "rest", seat: kind, sit: 1 };
  }
  return {
    x, z, face: angle, y: kind === "bridge" ? bridgeLift(z) : 0, action: "stand", look: waiting ? undefined : look,
    tilt: look === "flowers" ? 1 : look ? 0.45 : 0,
  };
}

// Every resident's walk is settled here. A walk starts only if it stays clear of all walks
// already under way and of everyone who has stopped, so residents never meet on the way.
export class Grove {
  private readonly walkers = new Map<string, Walker>();
  private neighbors: Walker[] = [];
  private places: Place[] = [];
  private nextOuting = 18;
  private nextEncounter = 0;
  private lastVisitor = -1;
  private readonly random: () => number;
  private readonly occupied: (step: Step) => boolean;
  private winter = false;
  private evening = false;
  raining = false;

  constructor(random: () => number = Math.random, occupied: (step: Step) => boolean = () => false) {
    this.random = random;
    this.occupied = occupied;
  }

  setWinter(winter: boolean, time: number) {
    this.setOutdoors(winter, this.evening, this.raining, time);
  }

  get fire() { return this.winter || (this.evening && !this.raining); }

  private available(sites: Iterable<number>) {
    const places = restPlaces(sites, this.winter, this.fire);
    if (!this.fire && !this.raining) places.push(...picnicSeats);
    return places;
  }

  setOutdoors(winter: boolean, evening: boolean, raining: boolean, time: number) {
    if (this.winter === winter && this.evening === evening && this.raining === raining) return;
    this.winter = winter;
    this.evening = evening;
    this.raining = raining;
    this.places = this.available(Array.from(this.walkers.values(), ({ slot }) => slot.site));
    const open = new Map(this.places.map((place) => [place.key, place]));
    for (const walker of this.walkers.values()) {
      const last = walker.frames.at(-1)!;
      const place = last.place!;
      if (place.kind === "work") continue;
      const next = open.get(place.key);
      if (next) last.place = next;
      else {
        if (walker.stay) walker.stay.until = Math.min(walker.stay.until, time);
        walker.goal = walker.resting ? "rest" : "work";
        walker.next = time;
        this.pursue(walker, time);
      }
    }
  }

  update(residents: Resident[], time: number, reduced: boolean) {
    const ids = new Set(residents.map(({ id }) => id));
    for (const [id, walker] of this.walkers) {
      if (ids.has(id)) continue;
      this.partWays(walker, time);
      this.walkers.delete(id);
    }
    this.places = this.available(residents.map(({ slot }) => slot.site));
    const open = new Set(this.places.map(({ key }) => key));
    for (const { id, slot, state, resting: onBreak, waiting = false } of residents) {
      const resting = onBreak && !waiting;
      const walker = this.walkers.get(id);
      if (!walker || walker.slot.index !== slot.index || walker.slot.kind !== slot.kind) {
        this.add({ id, slot, state, resting, waiting }, time);
        continue;
      }
      // A process that ends after its answer leaves the resident resting as before.
      if (resting !== walker.resting || (!resting && (state !== walker.state || waiting !== walker.waiting))) {
        this.leaveWork(walker, time);
        walker.seen = this.poseAt(walker, time);
        this.partWays(walker, time);
        if (walker.stay && walker.frames.at(-1)!.place!.kind !== "sky") walker.stay.until = Math.min(walker.stay.until, time);
        walker.goal = resting ? "rest" : "work";
        walker.next = time;
      }
      walker.state = state;
      walker.resting = resting;
      walker.waiting = waiting;
      if (waiting || resting) walker.greeting = false;
      const last = walker.frames.at(-1)!;
      if (last.place!.kind !== "work" && !gathering(last.place!) && !open.has(last.place!.key)) {
        // The bench went away with its worksite.
        const approach = last.place!.approach.map((step) => ({ ...step, sit: 0 }));
        last.place = { ...last.place!, kind: "trail", look: undefined, approach };
        last.sit = 0;
        walker.next = Math.min(walker.next, Math.max(time, last.at));
      }
    }
    // Two neighboring sites can have a vacant clearing in between them. Even the
    // farthest of these walks must fit inside the distance the renderer keeps loaded.
    this.neighbors = [...this.walkers.values()].filter(({ slot, resting }) => resting && slot.site <= 2);
    if (reduced) this.settle(time);
    else for (const walker of this.walkers.values()) this.pursue(walker, time);
  }

  // In the evening the first few neighbors can sit together even in a still forest.
  settle(time: number) {
    const seats = this.evening && this.fire ? fireSeats.filter((seat) => !this.occupied(seat.approach.at(-1)!)) : [];
    for (const walker of this.walkers.values()) {
      const seat = this.neighbors.includes(walker) ? seats.shift() : undefined;
      const place = seat ?? (walker.resting ? stillRestPlace(walker.slot) : workDestination(walker));
      if (walker.frames.length > 1 || walker.frames[0].place!.key !== place.key) this.stop(walker, place, time);
      walker.goal = undefined;
      walker.encounter = undefined;
      walker.next = time + between(1, 7, this.random());
    }
  }

  greet(id: string, time: number, reduced: boolean, greeting: boolean) {
    const walker = this.walkers.get(id);
    if (!walker?.standingWork || walker.resting || walker.waiting || !!walker.greeting === greeting) return;
    if (greeting && (walker.frames.at(-1)!.place !== walker.work || time < arrival(walker.frames))) return;
    walker.greeting = greeting;
    if (reduced) {
      this.stop(walker, workDestination(walker), time);
      walker.goal = undefined;
    } else {
      walker.goal = "work";
      walker.next = time;
      this.pursue(walker, time);
    }
  }

  // Residents outside the view keep still, but never where they would be in someone's way.
  advance(time: number, inView: (id: string) => boolean) {
    // While someone cannot get back to work, nobody else sets off for pleasure and fills the way again.
    let called = false;
    for (const walker of this.walkers.values()) {
      if (walker.goal) this.pursue(walker, time);
      called ||= walker.goal === "work";
    }
    for (const walker of this.walkers.values()) {
      if (walker.goal || !walker.resting || time < walker.next || time < arrival(walker.frames)) continue;
      const seen = inView(walker.id);
      if (!called && seen && this.join(walker, time, inView)) continue;
      if (blocksWay(walker.frames.at(-1)!.place!) || (!called && seen)) this.stroll(walker, time, called);
    }
    if (!called && !this.raining && !this.winter && time >= this.nextOuting) this.startOuting(time, inView);
    if (time >= this.nextEncounter) this.pairNeighbors(time, inView);
  }

  private pairNeighbors(time: number, inView: (id: string) => boolean) {
    const visible = [...this.walkers.values()].filter((walker) => this.canMeet(walker, inView));
    if (visible.length < 2) return;
    this.nextEncounter = time + 0.25;
    const paused: { at: Frame; walker: Walker }[] = [];
    for (const walker of visible) {
      const at = walker.frames.at(-1)!;
      const { kind } = at.place!;
      if (walker.goal || walker.encountered || at.at > time || time >= walker.next ||
          (walker.stay && fidgets(walker.stay, time)) ||
          kind === "work" || kind === "bridge" || kind === "creek" || kind === "sky") continue;
      const neighbor = paused.findIndex(({ at: there, walker: peer }) => {
        const gap = Math.hypot(there.x - at.x, there.z - at.z);
        const seats = Number(isSeat(at.place!)) + Number(isSeat(there.place!));
        // On a bench only a neighbor who has just come is greeted, not everyone who already sat there.
        if (seats ? seats < 2 || !(walker.stay || peer.stay) : !at.place!.look && !there.place!.look) return false;
        return gap >= clearance && gap <= (seats ? 1.3 : 2.9);
      });
      if (neighbor < 0) {
        paused.push({ at, walker });
        continue;
      }
      const [{ walker: peer, at: there }] = paused.splice(neighbor, 1);
      const end = time + greetSeconds;
      const face = headingOf(at, there);
      // Whoever came last bows first, and the other one answers.
      const first = at.at > there.at;
      walker.encounter = { peer: peer.id, face, start: time, end, bow: time + (first ? 0.5 : 1.05) };
      peer.encounter = { peer: walker.id, face: face + Math.PI, start: time, end, bow: time + (first ? 1.05 : 0.5) };
      for (const one of [walker, peer]) {
        one.encountered = true;
        one.next = Math.max(one.next, end + turnBackSeconds + 0.4);
        if (!one.stay) continue;
        delete one.stay.fidget;
        // Get up from the flowers for a greeting. A sleeper only lifts the head.
        if (one.frames.at(-1)!.place!.look === "flowers") one.stay.until = Math.min(one.stay.until, time);
      }
    }
  }

  private canMeet(walker: Walker, inView: (id: string) => boolean) {
    return walker.resting && !gathering(walker.frames.at(-1)!.place!) && inView(walker.id);
  }

  // When advance() has something to decide again, as long as nobody moves. Asking it earlier changes nothing.
  nextDecision(time: number, inView: (id: string) => boolean) {
    let next = Infinity;
    let idle = 0;
    for (const walker of this.walkers.values()) {
      const { resting, slot, state, waiting } = walker;
      const at = walker.frames.at(-1)!;
      const due = Math.max(walker.next, at.at);
      // Whoever is due already was told to stay, because nobody sees them.
      if (resting && due > time) next = Math.min(next, due);
      else if (!this.raining && !this.winter && !resting && slot.site === 0 && state === "running" && !waiting && inView(walker.id)) {
        next = Math.min(next, this.nextOuting);
      }
      if (walker.stay && walker.stay.until > time && at.place!.kind === "sky" && inView(walker.id)) {
        next = Math.min(next, walker.stay.until);
      }
      if (gathering(at.place!)) {
        const fidget = walker.stay?.fidget;
        if (fidget !== undefined && fidget > time && inView(walker.id)) next = Math.min(next, fidget);
      } else if (this.canMeet(walker, inView) && ++idle > 1) next = Math.min(next, this.nextEncounter);
    }
    return next;
  }

  // Both turn back from where they are when one of them has to go.
  private partWays(walker: Walker, time: number) {
    const peer = walker.encounter && this.walkers.get(walker.encounter.peer);
    for (const { encounter } of [walker, ...peer?.encounter?.peer === walker.id ? [peer] : []]) {
      if (encounter) encounter.end = Math.min(encounter.end, time);
    }
  }

  moving(id: string, time: number) {
    const walker = this.walkers.get(id);
    if (!walker) return false;
    const { goal, frames, encounter, stay } = walker;
    if (goal !== undefined || time < arrival(frames) || time < (encounter?.end ?? -Infinity) + turnBackSeconds) return true;
    if (!stay) return false;
    const { from, until } = stay;
    const { kind, look } = frames.at(-1)!.place!;
    const within = (start: number, seconds: number) => time >= start && time < start + seconds;
    return fidgets(stay, time) || (!!look && look !== "fire" && within(from, turnBackSeconds)) ||
      (look === "flowers" && (within(from, crouchSeconds) || within(until, crouchSeconds))) ||
      (kind === "tree" && (within(from + 1.2, dozeSeconds) || within(until, dozeSeconds))) ||
      (kind === "sky" && (within(from, reclineSeconds) || within(until, reclineSeconds)));
  }

  // On an outing they stand at the shelter for a while with nothing to decide. Answers until when.
  // Whoever is called from there looks for a way all the time.
  pausesUntil(id: string, time: number) {
    const { frames, goal } = this.walkers.get(id)!;
    const leg = legAt(frames, time);
    return !goal && frames[leg].place && frames[leg + 1] && time >= frames[leg].at ? frames[leg + 1].at : undefined;
  }

  // Who is near the user's own resident and where they are about to be. Nothing here knows of that
  // resident: no way is planned around them, so they can never keep anybody from getting to work.
  around(x: number, reach: number, time: number, seconds: number, step: number) {
    const near: { id: string; x: number; z: number; ahead: { x: number; z: number }[] }[] = [];
    for (const { id, frames } of this.walkers.values()) {
      const leg = legAt(frames, time);
      const { x: here, z } = pointAt(frames, leg, time);
      if (Math.abs(here - x) > reach) continue;
      const ahead: { x: number; z: number }[] = [];
      for (let at = time + step; time < arrival(frames) && at <= time + seconds; at += step) {
        const spot = pointAt(frames, legAt(frames, at, leg), at);
        ahead.push({ x: spot.x, z: spot.z });
      }
      near.push({ id, x: here, z, ahead });
    }
    return near;
  }

  // Whether somebody sits here or is on the way.
  seatTaken({ key, x, z }: { key: string; x: number; z: number }, time: number) {
    for (const { frames } of this.walkers.values()) {
      const at = pointAt(frames, legAt(frames, time), time);
      if (frames.at(-1)!.place!.key === key || Math.hypot(at.x - x, at.z - z) < clearance * 0.7) return true;
    }
    return false;
  }

  // The time by which the work of this resident goes: pose, next picture and sounds.
  workClock(id: string, time: number) {
    const { clock, frames } = this.walkers.get(id)!;
    return clock.read(arrival(frames), time);
  }

  quicken(time: number, paceOf: (id: string) => number) {
    for (const [id, { clock, frames }] of this.walkers) clock.advance(arrival(frames), time, paceOf(id));
  }

  // The forest's time at which the work, drawn at `drawn`, reaches the clock that `next` names.
  workDue(id: string, drawn: number, next: (clock: number) => number) {
    const { clock, frames } = this.walkers.get(id)!;
    return clock.due(arrival(frames), drawn, next);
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
        return this.enliven(walker, atPlace(from.place!, from, !!walker.waiting, walker.resting), time);
      }
      if (!walker.resting) return atWork(walker, time, steady);
      if (from.basketSeat) return { ...atWork(walker, time, steady), action: "stand" };
      return { x: from.x, z: from.z, y: 0, face: walker.work.face, action: "stand" };
    }
    if (from.place) return atPlace(from.place, from, !!walker.waiting, walker.resting);
    const { x, z, sit = 0, basketSeat } = pointAt(frames, leg, time);
    const turning = same(from, to) ? smooth((time - from.at) / (to.at - from.at)) : 0;
    const position: ResidentPosition = {
      x, z, y: Math.abs(x - bridgeX) < 0.55 ? bridgeLift(z) : 0, face: from.face + turnOf(from.face, to.face) * turning,
      action: "walk", stride: strideAt(frames, leg, time).stride,
    };
    if (from.crouch) position.crouch = from.crouch * (1 - turning);
    if (from.recline) position.recline = from.recline * (1 - turning);
    if (sit) {
      const seat = basketSeat ?? (from.ledge || to.ledge ? "creek" : z < treeWalkFront ? "tree" : z < logBench.z + 1 ? "log" : "shelter");
      Object.assign(position, { sit, seat, y: seatHeight(seat) * sit });
    }
    const { fading } = walker;
    const left = fading ? 1 - smooth((time - fading.since) / turnBackSeconds) : 0;
    if (left) for (const key of loose) if (fading![key]) position[key] = (position[key] ?? 0) + fading![key] * left;
    return position;
  }

  // The small things a resident does while they stay somewhere.
  private enliven({ frames, stay, encounter }: Walker, position: ResidentPosition, time: number) {
    const { kind, look } = frames.at(-1)!.place!;
    const seated = position.action === "rest";
    const greeting = encounter ? envelope(time, encounter.start, encounter.end, turnBackSeconds) : 0;
    if (stay) {
      const { from, until } = stay;
      if (position.tilt) position.tilt *= smooth((time - from) / turnBackSeconds);
      if (look === "flowers") position.crouch = envelope(time, from, until, crouchSeconds);
      if (kind === "tree") position.doze = envelope(time, from + 1.2, until, dozeSeconds) * (1 - greeting);
      if (kind === "sky") position.recline = envelope(time, from, until, reclineSeconds);
      if (fidgets(stay, time)) {
        const progress = (time - stay.fidget!) / fidgetSeconds;
        if (position.snack) {
          position.sip = once(progress);
          position.nod = once((progress - 0.60) / 0.4) * 0.45;
          return position;
        }
        position.gaze = Math.sin(progress * Math.PI * 2) * Math.sin(progress * Math.PI) * 0.6;
        if (seated) position.swing = Math.sin(progress * Math.PI * 6) * Math.sin(progress * Math.PI);
      }
    }
    if (!encounter) return position;
    // On a bench only the head turns.
    const turn = turnOf(position.face, encounter.face) * greeting;
    if (seated) position.gaze = Math.max(-1, Math.min(1, turn));
    else {
      position.face += turn;
      position.stride = Math.sin(greeting * Math.PI) * 0.2;
      position.tilt! *= 1 - greeting;
    }
    position.nod = once((time - encounter.bow) / 0.8) * greeting;
    if (time < encounter.end) position.look = "company";
    return position;
  }

  private add(resident: Resident, time: number) {
    const work = workPlace(resident.slot);
    const { kind, worker } = resident.slot;
    const clearOfTools = kind === "beekeeping" || kind === "pottery";
    const last = work.approach.at(-1)!;
    if (clearOfTools) {
      // Both destinations share the approach, so a caller only takes one step away from the tools.
      work.approach.splice(-1, 0, { x: last.x + Math.sign(worker.x) * 0.55, z: last.z });
    }
    const standingWork = last.basketSeat || clearOfTools
      ? { ...work, key: `${work.key}/standing`, face: 0, approach: work.approach.slice(0, -1) } : undefined;
    const walker: Walker = {
      ...resident, work, standingWork, clock: new WorkClock(), frames: [], next: time + between(2, 8, this.random()), recent: [], strolls: 0,
    };
    this.stop(walker, workDestination(walker), time);
    const seat = logPlace(resident.slot.site, resident.slot.bench);
    this.walkers.set(resident.id, walker);
    // A visitor may be using the seat of a resident who already rests when they appear.
    if (!resident.resting) return;
    const { frames } = walker;
    this.stop(walker, seat, time);
    if (!this.isClear(walker, walker.frames, time)) walker.frames = frames;
  }

  private stop(walker: Walker, place: Place, time: number) {
    walker.frames = [{ ...place.approach.at(-1)!, at: time, face: place.face, crouch: 0, far: 0, place }];
    walker.stay = undefined;
  }

  // A carrier may be halfway to the stack. Their own row is always free, so walk back along it first.
  private leaveWork(walker: Walker, time: number) {
    const last = walker.frames.at(-1)!;
    if (last.place !== walker.work || time < last.at) return;
    const { x, z, face } = atWork(walker, time, false);
    if (!same({ x, z }, last)) walker.frames = walk([{ x, z }, last], time, outingSpeed, walker.work, { face });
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
    if (here.sit) here.ledge = from.ledge || ahead?.ledge;
    const rest = withoutBacktracking([...frames.slice(leg), ...pathBetween(frames.at(-1)!.place!, to)]);
    if (ahead && rest[1] && sameStep(rest[1], ahead)) rest.shift();
    return withoutBacktracking([here, ...rest]);
  }

  // A new walk begins with the body as it is seen now.
  private poseAt({ id, frames, seen: before }: Walker, time: number): Pose {
    if (before?.fading.since === time) return before;
    const { doze = 0, nod = 0, tilt = 0, gaze = 0, swing = 0, stride = 0, ...seen } = this.position(id, time);
    const leg = legAt(frames, time);
    const { place } = frames[leg];
    return {
      face: place?.kind === "work" ? place.face : seen.face, crouch: seen.crouch, recline: seen.recline,
      far: frames[leg + 1] && !place ? strideAt(frames, leg, time).far : 0,
      fading: { since: time, doze, nod, tilt, gaze, swing, stride },
    };
  }

  private go(walker: Walker, place: Place, time: number, speeds: number[]) {
    if (place.snack && this.occupied(place.approach.at(-1)!)) return false;
    // The ends of the blanket and its middle are different spots but share one surface.
    if (place.kind === "sky" || place.kind === "picnic") {
      const otherKind = place.kind === "sky" ? "picnic" : "sky";
      for (const other of this.walkers.values()) {
        if (other.frames.at(-1)!.place!.kind === otherKind) return false;
      }
    }
    const steps = this.route(walker, place, time);
    const pose = this.poseAt(walker, time);
    for (const speed of speeds) {
      const frames = walk(steps, time, speed, place, pose);
      if (!this.isClear(walker, frames, time)) continue;
      walker.frames = frames;
      this.partWays(walker, time);
      walker.encounter = walker.stay = undefined;
      walker.fading = { ...pose.fading, stride: pose.fading.stride - (frames[1] ? strideAt(frames, 0, time).stride : 0) };
      return true;
    }
    return false;
  }

  // Until the way is clear, finish the walk already under way: nobody else will cross it.
  private pursue(walker: Walker, time: number) {
    if (!walker.goal || time < walker.next) return;
    if (walker.goal === "work") {
      if (this.go(walker, workDestination(walker), time, returnSpeeds)) {
        walker.goal = undefined;
        walker.strolls = 0;
        return;
      }
      // A passer-by may have the trail. Get up and wave now, reserving the same
      // patch of ground until it is safe to walk back.
      const last = walker.frames.at(-1)!;
      if (last.place!.snack && last.at <= time) {
        const { key, kind, approach } = last.place!;
        const standing: Place = { key: key + "/standing", kind, face: 0, approach: approach.slice(0, -1) };
        this.go(walker, standing, time, returnSpeeds);
      }
    } else {
      const own = logPlace(walker.slot.site, walker.slot.bench);
      const seats = this.places.filter(({ key, kind }) => kind === "log" && key.startsWith(`log/${walker.slot.site}/`));
      const cover = this.raining || this.winter ? this.places.filter((place) => isCover(place) &&
        Math.abs(place.approach.at(-1)!.x - walker.slot.origin) < siteLength) : [];
      for (const seat of [...cover, own, ...seats.filter(({ key }) => key !== own.key)]) {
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
    const flowers = place.look === "flowers";
    const pastime = place.kind === "sky" || place.kind === "creek";
    const [low, high] = place.snack ? [22, 32] : pastime ? [12, 20] : place.kind === "tree" ? [9, 17]
      : seated ? [5, 14] : flowers ? [4.5, 8] : [1.5, 4];
    const from = arrival(walker.frames);
    const until = from + between(low, high, this.random());
    const spare = until - from - fidgetSeconds - 1;
    walker.stay = { from, until, fidget: spare > 0 && !pastime && place.kind !== "tree" ? from + 1 + spare * this.random() : undefined };
    walker.next = until + (flowers ? crouchSeconds : place.kind === "tree" ? dozeSeconds : place.kind === "sky" ? reclineSeconds : 0);
    walker.strolls = seated ? 0 : walker.strolls + 1;
    walker.recent = [place.key, ...walker.recent].slice(0, 3);
    walker.encountered = false;
  }

  // Visits begin with a visible resident. When their only company is resting just
  // outside the view, try that walk once too, never polling for an empty seat.
  private join(walker: Walker, time: number, inView: (id: string) => boolean) {
    if (this.raining || this.neighbors.length < 2 || !this.neighbors.includes(walker)) return false;
    if (!this.fire && this.neighbors.length !== 2) return false;
    const ready = (one: Walker) => !one.frames.at(-1)!.place!.snack &&
      !one.recent.some((key) => key.startsWith("picnic/") || key.startsWith("fire/"));
    if (!ready(walker)) return false;
    const seats = this.fire ? fireSeats : picnicSeats;
    const visit = (one: Walker) => {
      for (const seat of seats) {
        if (this.neighbors.some((guest) => guest.frames.at(-1)!.place === seat)) continue;
        if (!this.go(one, seat, time, settleSpeeds)) continue;
        this.arrive(one, seat);
        return true;
      }
      return false;
    };
    if (!visit(walker)) return false;
    const others = this.neighbors.filter((one) => one !== walker);
    if (!others.some((one) => inView(one.id))) {
      const guest = others.find((one) => !one.goal && time >= arrival(one.frames) && ready(one));
      if (guest) visit(guest);
    }
    return true;
  }

  private stroll(walker: Walker, time: number, yielding: boolean) {
    const here = walker.frames.at(-1)!;
    const seated = isSeat(here.place!);
    const options = this.places.flatMap((place) => {
      if (place.kind === "picnic" || (place.kind === "fire" && (!this.winter || yielding || here.place!.snack))) return [];
      const distance = Math.abs(place.approach[0].x - walker.slot.origin);
      if (distance > wanderReach || walker.recent.includes(place.key)) return [];
      const pastime = place.kind === "creek" || place.kind === "sky";
      if (pastime && (this.raining || yielding || Math.abs(place.approach.at(-1)!.x - walker.slot.origin) > siteLength)) return [];
      let weight = { log: 1, tree: 1.7, shelter: 2, side: 2, trail: 2, bridge: 3, bank: 2, creek: 2.6, sky: 2.4, fire: 12, work: 0 }[place.kind];
      if (isSeat(place) && !pastime && !place.snack) weight *= seated ? 0.1 : walker.strolls > 2 ? 6 : 1;
      if (this.raining && isCover(place)) weight *= 6;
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
    const out = walk(this.route(walker, shelterYard, time), time, outingSpeed, shelterYard, this.poseAt(walker, time));
    const back = walk(pathBetween(shelterYard, walker.work), arrival(out) + outingPause, outingSpeed, walker.work, shelterYard);
    const frames = [...out, ...back];
    if (!this.isClear(walker, frames, time)) return;
    walker.frames = frames;
    this.lastVisitor = walker.slot.seat;
    this.nextOuting = arrival(frames) + 3;
  }
}

const isCover = ({ kind }: Place) => kind === "tree" || kind === "shelter";
