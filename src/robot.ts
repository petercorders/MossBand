import * as T from "three";
import type { Desk } from "./model";
import { matte, oval, piece, rounded } from "./village";

const shells = {
  working: matte(0x82b78a),
  waiting: matte(0xb4a8d5),
  blocked: matte(0xd98b79),
  done: matte(0xe2a565),
  unknown: matte(0xb8b6a2),
};
const enamel = matte(0xffe5b0);
const joint = matte(0x44524c);
const visor = matte(0x253436);
const eyes = new T.MeshBasicMaterial({ color: 0xc5fff1 });
const alertEyes = new T.MeshBasicMaterial({ color: 0xffd095 });
const collar = matte(0x527461);

export const stretchDuration = 1050;

export interface RobotMotion {
  state: Desk["state"];
  arms: [T.Group, T.Group];
  phase: number;
  stretchStarted?: number;
}

export function buildRobot(
  stationary: T.Group, moving: T.Group, state: Desk["state"], phase: number,
): RobotMotion {
  const shell = shells[state] ?? shells.unknown;
  piece(stationary, oval, shell, [0.30, 0.32, 0.24], [0, 0.73, -0.53], false);
  piece(stationary, rounded, collar, [0.32, 0.095, 0.26], [0, 1.00, -0.52], false);
  piece(stationary, oval, shell, [0.39, 0.30, 0.30], [0, 1.29, -0.52], false);
  piece(stationary, rounded, visor, [0.57, 0.32, 0.14], [0, 1.30, -0.245], false);
  for (const side of [-1, 1]) {
    piece(stationary, oval, enamel, [0.085, 0.118, 0.12], [side * 0.373, 1.27, -0.48], false);
    const eye = piece(stationary, oval, state === "blocked" ? alertEyes : eyes,
      [0.044, state === "done" ? 0.029 : 0.056, 0.013], [side * 0.12, 1.32, -0.172], false);
    if (state === "done") eye.rotation.z = side * 0.33;
  }
  const aerial = piece(stationary, rounded, joint, [0.043, 0.25, 0.043], [0.15, 1.62, -0.57], false);
  aerial.rotation.z = -0.37;
  const cap = piece(stationary, oval, enamel, [0.105, 0.074, 0.076], [0.205, 1.745, -0.57], false);
  cap.rotation.z = 0.44;

  const arm = (side: number) => {
    const pivot = new T.Group();
    pivot.position.set(side * 0.34, 1.01, -0.37);
    moving.add(pivot);
    piece(pivot, rounded, shell, [0.14, 0.33, 0.125], [0, -0.135, 0], false);
    piece(pivot, oval, enamel, [0.093, 0.096, 0.09], [0, -0.32, 0], false);
    return pivot;
  };
  return { state, arms: [arm(-1), arm(1)], phase };
}

export function poseRobot(robot: RobotMotion, now: number, animate: boolean) {
  const [left, right] = robot.arms;
  left.rotation.set(-0.75, 0, -0.48);
  right.rotation.set(-0.75, 0, 0.48);
  if (robot.state === "working") {
    const tap = animate ? Math.sin(now / 73 + robot.phase) * 0.31 : 0;
    left.rotation.set(-1.47 + tap, 0, 0.30);
    right.rotation.set(-1.47 - tap, 0, -0.30);
    return animate;
  }
  if (robot.state === "waiting") right.rotation.set(-0.12, 0, 2.15);
  if (robot.state === "blocked") left.rotation.set(-0.12, 0, -2.15);
  if (robot.state === "done" && animate && robot.stretchStarted !== undefined) {
    const progress = (now - robot.stretchStarted) / stretchDuration;
    if (progress < 1) {
      const reach = Math.sin(Math.max(0, progress) * Math.PI);
      left.rotation.set(-0.75 + reach * 0.60, 0, -0.48 - reach * 1.72);
      right.rotation.set(-0.75 + reach * 0.60, 0, 0.48 + reach * 1.72);
      return true;
    }
  }
  return false;
}
