import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { box, cylinder, forestFloor, oval } from "./forest";
import { benchSpot, departmentColors, gardenPosition, restPosition, walkPosition, type RoomSlot } from "./commons";
import type { SessionState } from "./model";

const fabric = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, flatShading: true });
const skinColors = [0xe5b391, 0xa46a4c, 0xc38a62, 0xf2c09b];
const trouser = 0x363e49;
const shoes = 0x56392d;
const hair = 0x4d342b;
const linen = 0xf3dca5;
const can = 0x679eb4;
const water = new T.MeshBasicMaterial({ color: 0xb7f0ec });
const shadow = new T.MeshBasicMaterial({ color: 0x233a36, transparent: true, opacity: 0.21, depthWrite: false });
const shadowShape = new T.CircleGeometry(1, 14).rotateX(-Math.PI / 2);

type XYZ = [number, number, number];
type Piece = [T.BufferGeometry, number, XYZ, XYZ, number?];
const meshes = new Map<string, T.BufferGeometry>();

function part(parent: T.Group, key: string, pieces: Piece[]) {
  let geometry = meshes.get(key);
  if (!geometry) {
    const parts = pieces.map(([shape, color, [sx, sy, sz], [x, y, z], tilt = 0]) => {
      const buffer = shape.index ? shape.toNonIndexed() : shape.clone();
      buffer.scale(sx, sy, sz).rotateX(tilt).translate(x, y, z);
      const pigment = new T.Color(color);
      const colors = new Float32Array(buffer.getAttribute("position").count * 3);
      for (let index = 0; index < colors.length; index += 3) pigment.toArray(colors, index);
      buffer.setAttribute("color", new T.BufferAttribute(colors, 3));
      return buffer;
    });
    geometry = mergeGeometries(parts)!;
    for (const part of parts) part.dispose();
    meshes.set(key, geometry);
  }
  const mesh = new T.Mesh(geometry, fabric);
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function joint(parent: T.Group, x: number, y: number, z: number) {
  const group = new T.Group();
  group.position.set(x, y, z);
  parent.add(group);
  return group;
}

export function buildResident(slot: RoomSlot) {
  const shade = slot.index % departmentColors.length;
  const coat = departmentColors[shade];
  const skin = skinColors[shade];
  const group = new T.Group();
  const contact = new T.Mesh(shadowShape, shadow);
  contact.scale.set(0.53, 1, 0.35);
  contact.position.y = forestFloor + 0.042;
  group.add(contact);
  const root = joint(group, 0, forestFloor, 0);
  const upper = joint(root, 0, 0.69, 0);
  part(upper, `coat${shade}`, [
    [oval, coat, [0.36, 0.39, 0.23], [0, 0.29, 0]],
    [box, coat, [0.45, 0.17, 0.29], [0, 0.015, 0]],
    [oval, linen, [0.269, 0.115, 0.249], [0, 0.57, 0.003]],
    [box, linen, [0.11, 0.27, 0.075], [0.18, 0.43, 0.17], -0.15],
    [oval, linen, [0.03, 0.03, 0.025], [-0.02, 0.34, 0.23]],
    [oval, linen, [0.03, 0.03, 0.025], [-0.02, 0.20, 0.225]],
  ]);
  const head = joint(upper, 0, 0.59, 0);
  part(head, `head${shade}`, [
    [oval, hair, [0.34, 0.38, 0.307], [0, 0.29, -0.047]],
    [oval, skin, [0.30, 0.32, 0.273], [0, 0.24, 0.046]],
    [oval, skin, [0.065, 0.085, 0.055], [-0.287, 0.21, 0.012]],
    [oval, skin, [0.065, 0.085, 0.055], [0.287, 0.21, 0.012]],
    [oval, hair, [0.025, 0.036, 0.024], [-0.109, 0.245, 0.285]],
    [oval, hair, [0.025, 0.036, 0.024], [0.109, 0.245, 0.285]],
    [oval, skin, [0.061, 0.05, 0.070], [0, 0.185, 0.282]],
    [oval, coat, [0.355, 0.205, 0.313], [0, 0.49, -0.021], -0.14],
    [cylinder, coat, [0.37, 0.079, 0.331], [0, 0.407, 0.016], 0.08],
    [oval, coat, [0.23, 0.050, 0.18], [0, 0.407, 0.215], 0.12],
    [box, linen, [0.088, 0.071, 0.025], [0.13, 0.412, 0.288]],
  ]);
  const crown = joint(head, 0, 0.70, 0);
  const feet = joint(group, 0, forestFloor + 0.03, 0);
  const left = joint(upper, -0.31, 0.47, 0.025);
  const right = joint(upper, 0.31, 0.47, 0.025);
  for (const arm of [left, right]) {
    part(arm, `arm${shade}`, [
      [oval, coat, [0.123, 0.256, 0.119], [0, -0.16, 0]],
      [oval, skin, [0.099, 0.108, 0.099], [0, -0.365, 0.02]],
    ]);
  }
  const legs = [-1, 1].map((side) => {
    const hip = joint(root, side * 0.126, 0.68, 0);
    const shin = joint(hip, 0, -0.288, 0);
    part(hip, "thigh", [[oval, trouser, [0.124, 0.229, 0.119], [0, -0.133, 0]]]);
    part(shin, "boot", [
      [oval, trouser, [0.109, 0.185, 0.102], [0, -0.127, 0]],
      [box, shoes, [0.221, 0.155, 0.303], [0, -0.301, 0.057]],
      [box, hair, [0.225, 0.054, 0.312], [0, -0.348, 0.06]],
    ]);
    return { hip, shin };
  });
  const pail = joint(right, 0, -0.38, 0.065);
  part(pail, "watering can", [
    [cylinder, can, [0.15, 0.235, 0.15], [0, -0.16, 0.005]],
    [cylinder, 0x466d78, [0.103, 0.015, 0.103], [0, -0.037, 0.005]],
    [box, can, [0.04, 0.15, 0.035], [0, -0.11, -0.18], -0.32],
    [box, can, [0.045, 0.037, 0.118], [0, -0.024, -0.127]],
    [cylinder, can, [0.035, 0.30, 0.035], [0, -0.127, 0.237], 1.19],
    [cylinder, linen, [0.065, 0.047, 0.065], [0, -0.074, 0.37], 1.19],
  ]);
  const nozzle = joint(pail, 0, -0.074, 0.398);
  // Droplets live in parcel space so gravity stays vertical as the hand tilts.
  const droplets = Array.from({ length: 7 }, () => {
    const drop = new T.Mesh(oval, water);
    drop.scale.set(0.029, 0.049, 0.029);
    group.add(drop);
    return drop;
  });
  const source = new T.Vector3();
  const ahead = new T.Vector3();
  const offset = slot.index * 2.08;
  const garden = gardenPosition(slot);

  return {
    group, crown, feet,
    pose(state: SessionState, time: number, steady: boolean, seat: number) {
      const walking = state === "idle";
      const resting = state === "exited";
      const tending = state === "running";
      const stride = steady ? 0 : Math.sin(time * 8.7 + offset) * 0.54;
      const pour = steady ? 0.83 : (0.5 + 0.5 * Math.sin(time * 1.56 + offset)) ** 1.5;

      let x = slot.x - 0.43;
      let z = slot.z + 0.55;
      let face = 0.19;
      if (walking) {
        const routeTime = steady ? 0 : time;
        [x, z] = walkPosition(slot, routeTime);
        const [nextX, nextZ] = walkPosition(slot, routeTime + 0.02);
        face = Math.atan2(nextX - x, nextZ - z);
      } else if (tending) {
        ({ x, z, face } = garden);
      } else if (resting) {
        ({ x, z, face } = restPosition(slot, seat));
      }

      contact.position.x = x;
      contact.position.z = z;
      root.position.set(x, forestFloor + (resting ? benchSpot.height - 0.66 : walking ? Math.abs(stride) * 0.09 : 0), z);
      root.rotation.y = face;
      upper.rotation.x = tending ? 0.13 + pour * 0.18 : resting ? 0.07 : 0;
      head.rotation.x = tending ? 0.18 : resting ? -0.08 : 0;
      head.rotation.y = resting && !steady ? Math.sin(time * 0.75 + offset) * 0.17 : 0;
      left.rotation.set(walking ? stride : tending ? -0.36 : resting ? -0.48 : 0, 0, -0.11);
      right.rotation.set(walking ? -stride : tending ? -0.95 - pour * 0.51 : resting ? -0.54 : 0, 0, 0.11);
      legs.forEach(({ hip, shin }, index) => {
        const step = index ? stride : -stride;
        hip.rotation.x = resting ? -Math.PI * 0.5 : walking ? step : 0;
        shin.rotation.x = resting ? Math.PI * 0.5 : walking ? Math.max(0, -step) * 0.70 : 0;
      });
      feet.position.set(x + (resting ? Math.sin(face) * 0.38 : 0), forestFloor + (resting ? 0.17 : 0.03),
        z + (resting ? Math.cos(face) * 0.38 : 0));
      pail.visible = tending;
      pail.rotation.x = tending ? 0.79 + pour * 1.13 : 0;
      const flowing = tending && !steady && pour > 0.45;
      droplets.forEach((drop) => { drop.visible = flowing; });
      if (!flowing) return;
      nozzle.getWorldPosition(source);
      pail.localToWorld(ahead.set(0, -0.074, 0.6));
      group.worldToLocal(source);
      group.worldToLocal(ahead).sub(source);
      droplets.forEach((drop, index) => {
        const phase = (time * 2.4 + index / droplets.length) % 1;
        drop.position.set(source.x + ahead.x * phase + (index % 3 - 1) * 0.075 * phase,
          source.y - 0.66 * phase * phase, source.z + ahead.z * phase);
      });
    },
  };
}
