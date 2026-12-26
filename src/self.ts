import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { box, cylinder, forestFloor, oval } from "./forest";
import { hips, shoulders } from "./motion";
import { buildContact, buildLegs, fabric, hair, joint, linen, part, skinColors } from "./resident";
import type { WandererPosition } from "./wanderer";

// The user's own resident: built like the others, but dressed for a walk and not for work. The straw hat
// and the pack are shapes that nobody else has, so that they are not told apart by a color alone.
const straw = 0xe9c983;
const strawShade = 0xd2a95f;
const moss = 0x5c7a3f;
const cloak = 0xf0e6cf;
const cloakHem = 0xd9c7a0;
const leather = 0x8a5c3d;
const blanket = 0xb9604f;
const skin = skinColors[2];

export function buildSelf() {
  const group = new T.Group();
  const contact = buildContact(group);
  const root = joint(group, 0, forestFloor, 0);
  const upper = joint(root, 0, hips, 0);
  // A cloak that widens to the knees over the same body.
  const cape = new T.CylinderGeometry(0.21, 0.43, 0.66, 9);
  part(upper, "selfCloak", [
    [cape, cloak, [1, 1, 0.76], [0, 0.27, 0]],
    [new T.CylinderGeometry(0.432, 0.445, 0.055, 9), cloakHem, [1, 1, 0.76], [0, -0.05, 0]],
    [oval, moss, [0.262, 0.115, 0.236], [0, 0.575, 0.004]],
    [box, moss, [0.10, 0.25, 0.06], [-0.12, 0.45, 0.225], -0.22],
    [oval, leather, [0.032, 0.032, 0.025], [0.05, 0.36, 0.252]],
    [oval, leather, [0.032, 0.032, 0.025], [0.05, 0.20, 0.297]],
    [box, leather, [0.44, 0.45, 0.22], [0, 0.31, -0.34]],
    [box, 0x74492f, [0.46, 0.16, 0.24], [0, 0.47, -0.345]],
    [box, linen, [0.08, 0.09, 0.03], [0, 0.37, -0.462]],
  ]);
  const roll = cylinder.clone().rotateZ(Math.PI / 2);
  part(upper, "selfBlanket", [
    [roll, blanket, [0.62, 0.105, 0.105], [0, 0.635, -0.33]],
    [roll, linen, [0.632, 0.05, 0.05], [0, 0.635, -0.33]],
    [roll, leather, [0.05, 0.115, 0.115], [-0.17, 0.635, -0.33]],
    [roll, leather, [0.05, 0.115, 0.115], [0.17, 0.635, -0.33]],
  ]);
  const head = joint(upper, 0, 0.59, 0);
  part(head, "selfHead", [
    [oval, hair, [0.345, 0.37, 0.312], [0, 0.265, -0.052]],
    [oval, hair, [0.11, 0.18, 0.13], [-0.27, 0.12, -0.03]],
    [oval, hair, [0.11, 0.18, 0.13], [0.27, 0.12, -0.03]],
    [oval, skin, [0.30, 0.32, 0.273], [0, 0.24, 0.046]],
    [oval, hair, [0.025, 0.036, 0.024], [-0.109, 0.245, 0.285]],
    [oval, hair, [0.025, 0.036, 0.024], [0.109, 0.245, 0.285]],
    [oval, skin, [0.061, 0.05, 0.070], [0, 0.185, 0.282]],
    // The brim is lifted in front, or it would hide the face from above.
    [new T.CylinderGeometry(0.545, 0.575, 0.045, 14), straw, [1, 1, 0.94], [0, 0.462, -0.045], -0.30],
    [new T.CylinderGeometry(0.332, 0.350, 0.085, 12), moss, [1, 1, 0.95], [0, 0.515, -0.063], -0.30],
    [new T.CylinderGeometry(0.225, 0.330, 0.175, 12), straw, [1, 1, 0.95], [0, 0.635, -0.10], -0.30],
    [new T.CylinderGeometry(0.15, 0.225, 0.03, 12), strawShade, [1, 1, 0.95], [0, 0.733, -0.130], -0.30],
  ]);
  const crown = joint(head, 0, 0.78, 0);
  const feet = joint(group, 0, forestFloor + 0.03, 0);
  const arms = [-1, 1].map((side) => {
    const arm = joint(upper, side * shoulders.x, shoulders.y, shoulders.z);
    part(arm, "selfArm", [
      [oval, cloak, [0.123, 0.245, 0.122], [0, -0.15, 0]],
      [cylinder, cloakHem, [0.095, 0.05, 0.095], [0, -0.315, 0.008]],
      [oval, skin, [0.095, 0.105, 0.095], [0, -0.375, 0.02]],
    ]);
    arm.rotation.z = side * 0.17;
    return arm;
  });
  const legs = buildLegs(root);

  const bend = (sit: number, gaze: number, stride: number, speed: number) => {
    // Leans into a run, and forward over the feet halfway down to a seat.
    const tip = Math.sin(sit * Math.PI) * 0.40;
    upper.rotation.set(0.03 * speed + 0.07 * sit + tip, stride * 0.10, 0);
    head.rotation.set(-0.018 * speed + 0.05 * sit - tip * 0.5, stride * -0.08 + gaze, 0);
    arms.forEach((arm, index) => { arm.rotation.x = T.MathUtils.lerp(index ? -stride : stride, -0.62, sit); });
    legs.forEach(({ hip, shin }, index) => {
      const step = index ? stride : -stride;
      hip.rotation.x = T.MathUtils.lerp(step, -1.48, sit);
      shin.rotation.x = T.MathUtils.lerp(Math.max(0, -step) * 0.85, 1.42, sit);
    });
  };
  // Someone who does not move is one piece, which costs one call to draw instead of nine.
  const moving = [...root.children];
  const [standing, seated] = [0, 1].map((sit) => {
    bend(sit, 0, 0, 0);
    root.updateMatrixWorld(true);
    const back = root.matrixWorld.clone().invert();
    const pieces: T.BufferGeometry[] = [];
    for (const child of moving) child.traverse((object) => {
      if (object instanceof T.Mesh) pieces.push(object.geometry.clone().applyMatrix4(object.matrixWorld).applyMatrix4(back));
    });
    const whole = new T.Mesh(mergeGeometries(pieces)!, fabric);
    whole.receiveShadow = true;
    for (const piece of pieces) piece.dispose();
    root.add(whole);
    return whole;
  });

  // Where a click sends the resident.
  const mark = new T.Mesh(new T.RingGeometry(0.20, 0.285, 20).rotateX(-Math.PI / 2),
    new T.MeshBasicMaterial({ color: 0xfff3d0, transparent: true, opacity: 0.85, depthWrite: false }));
  mark.visible = false;
  group.add(mark);

  return {
    group, crown, feet, mark,
    pose({ x, y, z, face, stride, speed, sit, gaze }: WandererPosition) {
      contact.position.set(x, forestFloor + Math.max(0, y) + 0.035, z);
      feet.position.set(x + Math.sin(face) * 0.38 * sit, forestFloor + y + 0.03 + 0.275 * sit, z + Math.cos(face) * 0.38 * sit);
      root.position.set(x, forestFloor + y + Math.abs(stride) * 0.09, z);
      root.rotation.y = face;
      const still = Math.abs(stride) <= 0.01 && speed <= 0.05 && !gaze;
      standing.visible = still && !sit;
      seated.visible = still && sit === 1;
      const moves = !standing.visible && !seated.visible;
      for (const child of moving) child.visible = moves;
      if (moves) bend(sit, gaze, stride, speed);
    },
  };
}
