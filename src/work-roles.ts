import type { WorkKind } from "./seats";

const jobs = {
  chop: ["split", "saw", "strip", "sweep"],
  haul: ["carry", "stack", "bundle", "sort"],
  cook: ["stir", "season", "tend", "taste"],
} as const satisfies Partial<Record<WorkKind, readonly [string, string, string, string]>>;

type Role = (typeof jobs)[keyof typeof jobs][number];
export type ToolLoopRole = Exclude<Role, "split" | "carry" | "stir">;

export function workRole(kind: WorkKind, seat: number): Role | undefined {
  return kind === "chop" || kind === "haul" || kind === "cook" ? jobs[kind][seat] : undefined;
}

// The tool's grip, from the resident's feet, followed by the body and tool angles.
type Pose = readonly [x: number, y: number, forward: number, lean: number, crouch: number, pitch: number, roll: number];
type Key = readonly [seconds: number, pose: Pose];
type Action = { still: Pose; keys: readonly Key[] };

const pose = (x: number, y: number, forward: number, lean: number, crouch = 0, pitch = 0, roll = 0): Pose =>
  [x, y, forward, lean, crouch, pitch, roll];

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

const actions: Record<ToolLoopRole, Action> = {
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
};

export function hasToolLoop(role: Role | undefined): role is ToolLoopRole {
  return role !== undefined && Object.hasOwn(actions, role);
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
  return [at(0), at(1), at(2), at(3), at(4), at(5), at(6)];
}

export function nextToolChange(role: ToolLoopRole, elapsed: number, calm: number) {
  const { keys } = actions[role];
  const time = phaseOf(keys, elapsed);
  const next = segment(keys, time);
  const [until, after] = keys[next];
  return keys[next - 1][1] === after ? until - time : calm;
}
