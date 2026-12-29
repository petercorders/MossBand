import type { WorkKind } from "./seats";
import type { WorkSound } from "./forest-synth.ts";

const jobs = {
  chop: ["split", "saw", "strip", "sweep"],
  haul: ["carry", "stack", "bundle", "sort"],
  cook: ["stir", "season", "tend", "taste"],
  water: ["pour", "weed", "sow", "harvest"],
  gather: ["pick", "prune", "sift", "pack"],
  fish: ["cast", "handline", "net", "bait"],
  mushroom: ["mist", "turnLog", "pickCaps", "gradeCaps"],
  basket: ["trimWillow", "weaveBase", "raiseSides", "fitHandle"],
  beekeeping: ["smokeHive", "inspectComb", "brushBees", "jarHoney"],
  pottery: ["shapeClay", "paintPot", "feedKiln", "liftPot"],
} as const satisfies Record<WorkKind, readonly [string, string, string, string]>;

type Role = (typeof jobs)[keyof typeof jobs][number];
export type ToolLoopRole = Exclude<Role, "split" | "carry" | "stir" | "pour" | "pick" | "cast">;

export function workRole(kind: WorkKind, seat: number): Role | undefined {
  return jobs[kind][seat];
}

// The tool's grip, from the resident's feet, followed by the body and tool angles.
type Pose = readonly [x: number, y: number, forward: number, lean: number, crouch: number, pitch: number, roll: number, detail: number];
type Key = readonly [seconds: number, pose: Pose];
type Action = { still: Pose; keys: readonly Key[] };

const pose = (x: number, y: number, forward: number, lean: number, crouch = 0, pitch = 0, roll = 0, detail = 0): Pose =>
  [x, y, forward, lean, crouch, pitch, roll, detail];

const sawBack = pose(0.01, 0.75, 0.31, 0.50, 0.39);
const sawForward = pose(0.01, 0.75, 0.57, 0.62, 0.39);
const barkFar = pose(0, 0.59, 0.61, 0.62, 0.61, -0.08);
const barkNear = pose(0, 0.65, 0.40, 0.50, 0.61, 0.18);
const sweepOut = pose(0.10, 0.87, 0.35, 0.34, 0.16, 0.35, -0.31);
const sweepIn = pose(-0.10, 0.88, 0.32, 0.34, 0.16, 0.21, 0.37);
const rakeParked = pose(0.04, 0.98, 0.32, 0.12, 0, 0.20, -0.10);
const stacking = pose(0, 0.92, 0.43, 0.07);
const stackLow = pose(-0.08, 0.45, 0.52, 0.65, 0.78);
const stackHigh = pose(0.07, 0.75, 0.70, 0.70, 0.39);
const bundleLow = pose(0, 0.44, 0.54, 0.67, 0.76, -0.16);
const bundleUp = pose(0, 0.77, 0.45, 0.16, 0.40, 0.27);
const sortLow = pose(0, 0.56, 0.48, 0.54, 0.51, 0.09, -0.25);
const sortTall = pose(-0.06, 1.06, 0.54, 0.17, 0, 0, 1.12);
const sortDown = pose(-0.08, 0.95, 0.57, 0.41, 0.35, 0, 1.12);
const herbs = pose(0.07, 0.96, 0.40, 0.06);
const readyToSeason = pose(0.04, 1.05, 0.66, 0.39, 0, 0.72, 0.05);
const sprinkle = pose(0.04, 1.01, 0.70, 0.39, 0, 1.30, 0.08);
const firstHerb = 1.43, lastHerb = 2.08;
const pokerBack = pose(-0.09, 0.84, 0.34, 0.43, 0.36, 0.78, 0.07);
const pokerIn = pose(-0.03, 0.78, 0.47, 0.66, 0.36, 0.91, -0.07);
const cup = pose(0.03, 0.96, 0.40, 0.08);
const sip = pose(0.02, 1.40, 0.47, 0.03, 0, -0.51);
const hoeRest = pose(0, 0.91, 0.38, 0.23, 0.10, 0.33, 0.13);
const hoeOut = pose(-0.07, 0.86, 0.62, 0.61, 0.25, 0.64, -0.10);
const hoeIn = pose(0.05, 0.85, 0.47, 0.41, 0.25, 0.45, 0.15);
const seedsUp = pose(0, 0.82, 0.40, 0.40, 0.48, 0.14);
const seedsIn = pose(-0.15, 0.50, 0.53, 0.68, 0.83, 0.13, 0.13);
const seedsAlong = pose(0.14, 0.50, 0.54, 0.68, 0.83, 0.15, -0.12);
const trug = pose(-0.06, 0.87, 0.43, 0.13, 0, -0.13);
const trugLoaded = pose(-0.06, 0.87, 0.43, 0.13, 0, -0.13, 0, 3);
const trugReset = pose(-0.06, 0.87, 0.43, 0.13, 0, -0.13, 0, 4);
const gatherGreens = pose(0.08, 0.49, 0.48, 0.73, 0.79, 0.12);
const takeGreens = pose(0.08, 0.49, 0.48, 0.73, 0.79, 0.12, 0, 1);
const layGreens = pose(0.08, 0.49, 0.48, 0.73, 0.79, 0.12, 0, 2);
const showGreens = pose(-0.05, 0.75, 0.50, 0.36, 0.31, 0.44, -0.16, 3);
const shearsBack = pose(0.03, 0.93, 0.30, 0.16, 0, -0.32, 0, 1);
const openHigh = pose(0.09, 0.85, 0.59, 0.42, 0.16, -0.11, -0.16, 1);
const snipHigh = pose(0.09, 0.85, 0.59, 0.42, 0.16, -0.11, -0.16);
const openLow = pose(0.02, 0.64, 0.52, 0.41, 0.59, 0.11, 0.16, 1);
const snipLow = pose(0.02, 0.64, 0.52, 0.41, 0.59, 0.11, 0.16);
const tray = pose(0.04, 0.91, 0.43, 0.10, 0, -0.17);
const siftLeft = pose(-0.06, 0.89, 0.48, 0.14, 0, -0.13, 0.30);
const siftRight = pose(0.16, 0.88, 0.48, 0.16, 0, -0.13, -0.28);
const crock = pose(-0.04, 0.97, 0.44, 0.15, 0, -0.28);
const fillCrock = pose(0.06, 0.60, 0.46, 0.43, 0.65, -0.43, 0.16, 1);
const liftCrock = pose(0.04, 0.95, 0.44, 0.19, 0.15, -0.20, 0, 1);
const sealCrock = pose(-0.09, 1.10, 0.49, 0.27, 0, -0.34);
const spool = pose(0.08, 0.86, 0.41, 0.12, 0.16, 0.10, -0.34);
const takeLine = pose(-0.04, 1.02, 0.47, 0.23, 0.08, 0.06, 0.38);
const netReady = pose(0.04, 0.99, 0.43, 0.16, 0, 0.43, -0.12);
const netDown = pose(-0.05, 0.90, 0.54, 0.40, 0.36, 0.72, 0.12);
const netSweep = pose(0.12, 0.86, 0.56, 0.43, 0.39, 0.67, -0.09);
const baitTin = pose(-0.05, 0.84, 0.40, 0.22, 0.35, -0.20, 0, 0.55);
const hookDown = pose(0.04, 0.70, 0.53, 0.57, 0.60, 0.08, 0.12);
const checkHook = pose(0.06, 1.02, 0.43, 0.20, 0.26, -0.30, -0.13, 1);
const mistReady = pose(0.05, 1.02, 0.34, 0.16);
const mistHigh = pose(0.04, 1.13, 0.48, 0.35, 0, 0.55, -0.08, 1);
const mistLow = pose(-0.08, 1.03, 0.49, 0.38, 0.12, 0.79, 0.14, 1);
const mistLowered = pose(-0.08, 1.03, 0.49, 0.38, 0.12, 0.79, 0.14);
const logLow = pose(0, 0.57, 0.59, 0.68, 0.77, -0.08, 0.15);
const logLifted = pose(0, 0.94, 0.44, 0.20, 0.11, -0.12, 0.69);
const logTurned = pose(0.03, 0.90, 0.45, 0.23, 0.13, 0.38, -0.60);
const capsReach = pose(-0.02, 0.94, 0.54, 0.50, 0.20, 0.36, -0.13);
const capsPlucked = pose(-0.08, 0.99, 0.48, 0.34, 0.08, -0.12, 0.16, 1);
const capsDown = pose(0.07, 0.74, 0.47, 0.42, 0.38, 0.56, -0.09, 2);
const capPluckedAt = 1.12, capBasketAt = 3.4;
const gradeInspect = pose(0.05, 1.07, 0.44, 0.23, 0.11, -0.22, 0.12);
const gradeShake = pose(-0.08, 1.02, 0.49, 0.34, 0.11, 0.20, -0.28);
const gradeTip = pose(0.09, 0.82, 0.54, 0.55, 0.35, 0.58, 0.39);
const trimReady = pose(0, 0.64, 0.42, 0.27, 0, -0.16, 0.12);
const trimCut = pose(0.06, 0.58, 0.47, 0.36, 0, 0.11, -0.12, 1);
const trimSlide = pose(-0.07, 0.59, 0.49, 0.37, 0, 0.13, 0.21, 0.35);
const baseNear = pose(0, 0.20, 0.58, 0.54, 0, -0.05, 0.04);
const baseThread = pose(-0.025, 0.21, 0.59, 0.57, 0, 0.03, -0.07, 1);
const basePress = pose(0.035, 0.19, 0.58, 0.57, 0, 0.08, 0.07, 0.54);
const sidesLow = pose(-0.025, 0.30, 0.57, 0.45, 0, 0.07, -0.07);
const sidesUp = pose(0.01, 0.33, 0.59, 0.39, 0, 0.04, 0.16, 1);
const sidesTuck = pose(-0.025, 0.31, 0.59, 0.50, 0, -0.09, -0.10, 0.35);
const handleAlign = pose(-0.06, 0.61, 0.45, 0.26, 0, 0.06, -0.20);
const handleSeat = pose(-0.04, 0.55, 0.51, 0.36, 0, 0.17, 0.17, 1);
const handleCheck = pose(0.03, 0.76, 0.46, 0.16, 0, -0.24, 0.07, 1);

const smoker = pose(0.02, 0.93, 0.42, 0.13);
const spentSmoker = pose(0.02, 0.93, 0.42, 0.13, 0, 0, 0, 2);
const puff = pose(0.04, 0.86, 0.57, 0.41, 0.21, 0.29, -0.11, 1);
const drift = pose(-0.05, 0.97, 0.50, 0.29, 0.09, 0.08, 0.13, 2);
const frameLow = pose(0, 0.67, 0.52, 0.51, 0.49, -0.07);
const frameHigh = pose(0, 1.22, 0.49, 0.12, 0, -0.23, 0.12);
const frameTurn = pose(-0.06, 1.11, 0.46, 0.19, 0, 0.42, -0.23);
const brushHigh = pose(0, 0.92, 0.42, 0.16, 0, -0.16);
const brushLow = pose(0.04, 0.82, 0.51, 0.32, 0.17, 0.19, 0.15, 1);
const dipHoney = pose(0, 0.91, 0.45, 0.17, 0, -0.06, 0.08);
const letDrip = pose(-0.05, 1.02, 0.43, 0.16, 0, -0.11, -0.05, 1);
const clayLow = pose(0, 0.73, 0.46, 0.35, 0.31, 0.04);
const drawClay = pose(0, 0.81, 0.48, 0.32, 0.25, -0.09, 0.05, 1);
const potReady = pose(0.02, 0.97, 0.41, 0.13, 0, -0.21, -0.06);
const potStroke = pose(-0.05, 0.92, 0.47, 0.25, 0.08, -0.13, 0.23, 1);
const fuelLow = pose(0, 0.62, 0.35, 0.54, 0.66, 0.36);
const fuelForward = pose(0, 0.74, 0.49, 0.58, 0.52, 0.18, 0.05);
const fromShelf = pose(-0.04, 0.61, 0.49, 0.48, 0.57);
const checkGlaze = pose(0.05, 1.13, 0.44, 0.13, 0, 0.26, -0.18);
const tipGlaze = pose(0, 1.01, 0.49, 0.21, 0, -0.39, 0.14);

const actions: Record<ToolLoopRole, Action> = {
  smokeHive: { still: puff, keys: [
    [0, smoker], [1.15, puff], [2.46, drift], [3.85, spentSmoker], [7.1, spentSmoker],
  ] },
  inspectComb: { still: frameHigh, keys: [
    [0, frameLow], [1.62, frameHigh], [2.42, frameHigh], [3.53, frameTurn], [4.08, frameTurn], [5.45, frameLow], [8, frameLow],
  ] },
  brushBees: { still: brushLow, keys: [
    [0, brushHigh], [1.02, brushLow], [1.87, brushHigh], [2.91, brushLow], [3.93, brushHigh], [6.9, brushHigh],
  ] },
  jarHoney: { still: letDrip, keys: [
    [0, dipHoney], [1.67, letDrip], [3.24, letDrip], [4.46, dipHoney], [7.8, dipHoney],
  ] },
  shapeClay: { still: drawClay, keys: [
    [0, clayLow], [1.18, drawClay], [2.08, clayLow], [3.51, drawClay], [4.64, clayLow], [6.8, clayLow],
  ] },
  paintPot: { still: potStroke, keys: [
    [0, potReady], [1.28, potStroke], [2.30, potReady], [3.51, potStroke], [4.82, potReady], [7.6, potReady],
  ] },
  feedKiln: { still: fuelForward, keys: [
    [0, fuelLow], [1.52, fuelForward], [2.22, fuelForward], [3.69, fuelLow], [7.3, fuelLow],
  ] },
  liftPot: { still: tipGlaze, keys: [
    [0, fromShelf], [1.56, checkGlaze], [2.35, checkGlaze], [3.42, tipGlaze], [4.06, tipGlaze], [5.49, fromShelf], [8.4, fromShelf],
  ] },
  saw: { still: sawBack, keys: [
    [0, sawBack], [0.73, sawForward], [1.38, sawBack], [2.11, sawForward], [2.76, sawBack], [4.3, sawBack],
  ] },
  strip: { still: barkFar, keys: [
    [0, barkFar], [0.65, barkNear], [1.05, barkNear], [1.77, barkFar], [2.32, barkNear], [3.42, barkNear],
    [4.23, barkFar], [5.3, barkFar],
  ] },
  sweep: { still: rakeParked, keys: [
    [0, sweepOut], [0.9, sweepIn], [1.25, sweepIn], [2.05, sweepOut], [2.95, sweepIn], [3.8, sweepIn],
    [4.66, rakeParked], [5.63, rakeParked], [6.6, sweepOut],
  ] },
  stack: { still: stacking, keys: [
    [0, stacking], [0.95, stackLow], [1.35, stackLow], [2.28, stacking], [3.10, stackHigh], [3.71, stackHigh],
    [4.6, stacking], [6.2, stacking],
  ] },
  bundle: { still: bundleUp, keys: [
    [0, bundleUp], [1.27, bundleLow], [2.1, bundleLow], [2.93, bundleUp], [3.8, bundleLow], [4.38, bundleLow],
    [5.19, bundleUp], [6.7, bundleUp],
  ] },
  sort: { still: sortTall, keys: [
    [0, sortLow], [1.2, sortTall], [2.4, sortTall], [3.3, sortDown], [3.95, sortDown], [5.2, sortLow], [7, sortLow],
  ] },
  season: { still: herbs, keys: [
    [0, herbs], [firstHerb, readyToSeason], [lastHerb, sprinkle], [3.44, herbs], [5.7, herbs],
  ] },
  tend: { still: pokerBack, keys: [
    [0, pokerBack], [0.89, pokerIn], [1.31, pokerIn], [2.12, pokerBack], [3.1, pokerIn], [3.7, pokerIn],
    [4.57, pokerBack], [6.1, pokerBack],
  ] },
  taste: { still: cup, keys: [
    [0, cup], [1.7, sip], [2.4, sip], [3.6, cup], [6.6, cup],
  ] },
  weed: { still: hoeRest, keys: [
    [0, hoeRest], [0.78, hoeOut], [1.49, hoeIn], [2.14, hoeOut], [2.94, hoeIn],
    [3.79, hoeRest], [6.7, hoeRest],
  ] },
  sow: { still: seedsIn, keys: [
    [0, seedsUp], [1.36, seedsIn], [1.88, seedsIn], [3.42, seedsAlong], [3.92, seedsAlong],
    [5.01, seedsUp], [8.3, seedsUp],
  ] },
  harvest: { still: trug, keys: [
    [0, trug], [1.17, gatherGreens], [1.66, takeGreens], [2.43, layGreens], [3.51, trugLoaded],
    [4.58, showGreens], [5.83, showGreens], [6.92, trugLoaded], [7.51, trugReset], [8.9, trugReset],
  ] },
  prune: { still: snipHigh, keys: [
    [0, shearsBack], [0.94, openHigh], [1.32, snipHigh], [2.06, shearsBack], [3.34, openLow],
    [3.83, snipLow], [5.31, shearsBack], [8.3, shearsBack],
  ] },
  sift: { still: tray, keys: [
    [0, tray], [0.95, siftRight], [1.82, siftLeft], [2.72, siftRight], [3.51, siftLeft],
    [4.34, tray], [7.8, tray],
  ] },
  pack: { still: crock, keys: [
    [0, crock], [1.43, fillCrock], [2.10, fillCrock], [2.96, liftCrock], [3.71, sealCrock], [4.40, sealCrock],
    [5.73, crock], [9.2, crock],
  ] },
  handline: { still: spool, keys: [
    [0, spool], [6, spool], [7.50, takeLine], [8.1, takeLine], [9.62, spool], [12.4, spool],
  ] },
  net: { still: netReady, keys: [
    [0, netReady], [1.52, netDown], [2.86, netSweep], [3.48, netSweep], [4.85, netReady], [9.2, netReady],
  ] },
  bait: { still: baitTin, keys: [
    [0, baitTin], [1.17, hookDown], [2.61, checkHook], [3.50, checkHook], [4.89, baitTin], [9.8, baitTin],
  ] },
  mist: { still: mistHigh, keys: [
    [0, mistReady], [1.03, mistHigh], [2.25, mistLow], [3.05, mistLowered], [4.01, mistReady], [6.4, mistReady],
  ] },
  turnLog: { still: logLifted, keys: [
    [0, logLow], [1.15, logLow], [2.10, logLifted], [3.26, logTurned], [4.45, logLow], [7.2, logLow],
  ] },
  pickCaps: { still: capsPlucked, keys: [
    [0, capsReach], [0.75, capsReach], [1.7, capsPlucked], [2.34, capsPlucked], [capBasketAt, capsDown], [4.15, capsDown],
    [5.4, capsReach], [6.0, capsReach],
  ] },
  gradeCaps: { still: gradeInspect, keys: [
    [0, gradeInspect], [1.0, gradeShake], [1.7, gradeInspect], [2.55, gradeShake], [3.55, gradeTip], [4.22, gradeTip], [5.35, gradeInspect], [7.4, gradeInspect],
  ] },
  trimWillow: { still: trimReady, keys: [
    [0, trimReady], [1.2, trimSlide], [1.62, trimCut], [2.31, trimSlide], [2.7, trimCut], [3.76, trimReady], [6.3, trimReady],
  ] },
  weaveBase: { still: baseThread, keys: [
    [0, baseNear], [0.86, baseThread], [1.65, basePress], [2.37, baseNear], [3.28, baseThread], [4.10, basePress], [4.89, baseNear], [6.8, baseNear],
  ] },
  raiseSides: { still: sidesUp, keys: [
    [0, sidesLow], [1.1, sidesUp], [1.82, sidesTuck], [2.5, sidesLow], [3.6, sidesUp], [4.39, sidesTuck], [5.21, sidesLow], [7.0, sidesLow],
  ] },
  fitHandle: { still: handleCheck, keys: [
    [0, handleAlign], [1.3, handleSeat], [2.21, handleSeat], [3.48, handleCheck], [4.55, handleCheck], [5.63, handleAlign], [8, handleAlign],
  ] },
};

export function hasToolLoop(role: Role | undefined): role is ToolLoopRole {
  return role !== undefined && Object.hasOwn(actions, role);
}

// Contacts within the tool keys above, for example a saw starting its stroke, the net entering the
// creek, or the resident putting the greens into the trug. Quiet stretches have no sound cue.
const toolSounds = {
  smokeHive: ["brush", [1.15]], inspectComb: ["wood", [5.45]], brushBees: ["brush", [1.02, 2.91]], jarHoney: ["stir", [4.46]],
  shapeClay: ["brush", [1.18, 3.51]], paintPot: ["brush", [1.28, 3.51]], feedKiln: ["wood", [1.52]], liftPot: ["wood", [5.49]],
  saw: ["brush", [0.12, 0.78, 1.49, 2.16]], strip: ["brush", [0.37, 2.10]], sweep: ["brush", [0.46, 2.55]],
  stack: ["wood", [0.99, 3.13]], bundle: ["brush", [1.58, 4.13]], sort: ["wood", [3.91]],
  season: ["brush", [firstHerb + 0.22]], tend: ["brush", [0.88, 3.11]], taste: ["stir", [3.54]],
  weed: ["brush", [1.14, 2.53]], sow: ["brush", [2.16, 3.70]], harvest: ["brush", [1.64, 2.45]],
  prune: ["brush", [1.31, 3.81]], sift: ["brush", [0.28, 1.19, 2.02, 2.91]], pack: ["wood", [3.71]],
  handline: ["splash", [7.49]], net: ["splash", [1.52]], bait: ["brush", [1.19]],
  mist: ["pour", [1.03]], turnLog: ["wood", [4.45]], pickCaps: ["brush", [capPluckedAt, capBasketAt]], gradeCaps: ["brush", [1.0, 3.55]],
  trimWillow: ["brush", [1.62, 2.70]], weaveBase: ["brush", [1.65, 4.1]], raiseSides: ["brush", [1.82, 4.39]], fitHandle: ["wood", [1.3]],
} satisfies Record<ToolLoopRole, [WorkSound, number[]]>;

export function toolWorkSound(role: ToolLoopRole) {
  const [sound, beats] = toolSounds[role];
  return { sound, beats, cycle: actions[role].keys.at(-1)![0] };
}

function segment(keys: readonly Key[], time: number) {
  let next = 1;
  while (keys[next][0] <= time) next++;
  return next;
}

const phaseOf = (keys: readonly Key[], elapsed: number) => Math.max(0, elapsed) % keys.at(-1)![0];

export function fallingHerbs(elapsed: number) {
  const time = phaseOf(actions.season.keys, elapsed);
  return time >= firstHerb && time < lastHerb ? (time - firstHerb) / (lastHerb - firstHerb) : undefined;
}

export function carryingCap(elapsed: number, steady: boolean) {
  const time = phaseOf(actions.pickCaps.keys, elapsed);
  return steady || (time >= capPluckedAt && time < capBasketAt);
}

export function toolPose(role: ToolLoopRole, elapsed: number, steady: boolean): Pose {
  const { keys, still } = actions[role];
  if (steady) return still;
  const time = phaseOf(keys, elapsed);
  const next = segment(keys, time);
  const [from, before] = keys[next - 1], [until, after] = keys[next];
  if (before === after) return before;
  const t = (time - from) / (until - from);
  const share = t * t * (3 - 2 * t);
  const at = (i: number) => before[i] + (after[i] - before[i]) * share;
  return [at(0), at(1), at(2), at(3), at(4), at(5), at(6), at(7)];
}

export function nextToolChange(role: ToolLoopRole, elapsed: number, calm: number) {
  const { keys } = actions[role];
  const time = phaseOf(keys, elapsed);
  const next = segment(keys, time);
  const [until, after] = keys[next];
  return keys[next - 1][1] === after ? until - time : calm;
}
