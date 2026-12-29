import * as T from "three";
import { gardenBeds, gardenBedSize } from "./commons";
import { batchStatic, box, cylinder, forestFloor, matte, oval, piece } from "./forest";
import { flowers, type GardenView } from "./garden";

const stones = [matte(0x95816c), matte(0xaa9880), matte(0x766e62)];
const snow = matte(0xd6e2e4);
const wood = matte(0xbb8c59);
const paint = matte(0x537b70);
const dry = matte(0x795439), wet = matte(0x493a32);
const shell = matte(0xd8ac73);
const stalk = matte(0x46764b), leaf = matte(0x709d55);
const palettes = Object.fromEntries(Object.entries(flowers).map(([id, { colors }]) =>
  [id, colors.map((hex) => matte(Number(`0x${hex.slice(1)}`)))]));

export function buildGardenBeds(parent: T.Group, winter: boolean) {
  for (const [i, { x, z }] of gardenBeds.entries()) {
    for (let n = 0; n < 8; n++) {
      const angle = n * Math.PI / 4;
      const dx = Math.sin(angle) * (gardenBedSize.x - 0.08);
      const dz = Math.cos(angle) * (gardenBedSize.z - 0.06);
      const size = 0.95 + 0.12 * Math.sin(n * 2 + i);
      piece(parent, oval, stones[(i + n) % stones.length], [0.22 * size, 0.10 * size, 0.11],
        [x + dx, forestFloor + 0.078, z + dz], false).rotation.y = -angle + n * 0.037;
      if (winter && (n + i) % 3 !== 0) {
        piece(parent, oval, snow, [0.15 * size, 0.04, 0.08], [x + dx, forestFloor + 0.155, z + dz], false).rotation.y = -angle;
      }
    }
    // A painted seed marker, low enough to leave the plant and the path behind it visible.
    const pegX = x - 0.41, pegZ = z - 0.18;
    piece(parent, box, wood, [0.085, 0.33, 0.048], [pegX, forestFloor + 0.20, pegZ], false).rotation.z = 0.16;
    piece(parent, box, paint, [0.19, 0.13, 0.068], [pegX - 0.024, forestFloor + 0.353, pegZ], false).rotation.z = 0.16;
    piece(parent, oval, shell, [0.037, 0.026, 0.012], [pegX - 0.027, forestFloor + 0.354, pegZ + 0.034], false)
      .rotation.z = 0.65;
  }
}

function plant(parent: T.Group, index: number, { seed, stage, wet: moist }: GardenView) {
  const { x, z } = gardenBeds[index];
  const ground = forestFloor + 0.115;
  piece(parent, cylinder, moist ? wet : dry, [gardenBedSize.x, 0.16, gardenBedSize.z], [x, ground - 0.077, z], false);
  if (!seed) return;
  if (stage === "seed") {
    for (const offset of [-1, 0, 1]) {
      const husk = piece(parent, oval, shell, [0.069, 0.036, 0.049],
        [x + offset * 0.17, ground + 0.018, z + offset ** 2 * 0.08], false);
      husk.rotation.y = -offset * 0.7;
    }
    return;
  }

  const { petals, height } = flowers[seed];
  const [petal, heart] = palettes[seed];
  const tip = stage === "sprout" ? 0.23 : stage === "bud" ? height * 0.75 : height;
  piece(parent, cylinder, stalk, [0.032, tip, 0.034], [x, ground + tip / 2, z], false).rotation.z = -0.05;
  for (const side of [-1, 1]) {
    const blade = piece(parent, oval, leaf, [stage === "sprout" ? 0.15 : 0.19, 0.039, 0.081],
      [x + side * 0.10, ground + tip * (side === 1 ? 0.46 : 0.66), z], false);
    blade.rotation.z = side * 0.42;
    blade.rotation.y = side * 0.34;
  }
  if (stage === "sprout") return;
  const y = ground + tip;
  if (stage === "bud") {
    piece(parent, oval, stalk, [0.112, 0.075, 0.102], [x, y - 0.025, z], false);
    piece(parent, oval, petal, [0.096, 0.114, 0.088], [x, y + 0.033, z], false);
    return;
  }

  const reach = seed === "duskAster" ? 0.17 : 0.145;
  const open = seed === "amberCup" ? 0.46 : seed === "snowLantern" ? -0.46 : 0.16;
  for (let index = 0; index < petals; index++) {
    const angle = index * 2 * Math.PI / petals;
    const blade = piece(parent, oval, petal, [petals >= 8 ? 0.060 : 0.092, 0.057, 0.157],
      [x + Math.sin(angle) * reach, y + 0.028, z + Math.cos(angle) * reach], false);
    blade.rotation.set(open, angle, 0, "YXZ");
  }
  piece(parent, oval, heart, [0.115, 0.071, 0.112], [x, y + 0.054, z], false);
}

// All three beds share the existing vertex-colour batch. Replace it only when what is visible changes.
export function buildGardenPlants() {
  const group = new T.Group();
  let previous = "";
  let shapes: T.BufferGeometry[] = [];
  return {
    group,
    update(beds: GardenView[]) {
      const key = beds.map(({ stage, wet, seed }) => `${stage}/${wet}/${seed}`).join(",");
      if (key === previous) return false;
      previous = key;
      const source = new T.Group();
      beds.forEach((bed, index) => plant(source, index, bed));
      const combined = batchStatic(source);
      group.clear().add(combined.group);
      for (const shape of shapes) shape.dispose();
      shapes = combined.shapes;
      return true;
    },
  };
}
