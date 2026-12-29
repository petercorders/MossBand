import * as T from "three";
import { box, cylinder, oval } from "./forest";
import { colors, type Outfit } from "./outfit";
import { linen, type Piece } from "./resident";

const leather = 0x8a5c3d;
const moss = 0x5c7a3f;
const roll = cylinder.clone().rotateZ(Math.PI / 2);
const leaf = oval.clone().rotateZ(0.45);
const trim = { oat: 0xd9c7a0, lagoon: 0x205b62, rose: 0x984446, plum: 0x533f72 };

function luggage(bag: Outfit["bag"]): Piece[] {
  if (bag === "basket") return [
    [new T.CylinderGeometry(0.305, 0.22, 0.44, 10), 0xd79750, [1, 1, 0.68], [0, 0.31, -0.363]],
    ...[0.14, 0.29, 0.44, 0.53].map((y): Piece =>
      [cylinder, y === 0.53 ? leather : linen, [0.22 + y * 0.2, 0.035, 0.154 + y * 0.14], [0, y, -0.363]]),
    [oval, 0xc4493f, [0.112, 0.123, 0.11], [0.12, 0.55, -0.392]],
    [oval, 0xf1b743, [0.105, 0.11, 0.105], [-0.055, 0.54, -0.45]],
    [oval, moss, [0.087, 0.142, 0.062], [-0.17, 0.57, -0.343], -0.38],
  ];
  return [
    [box, leather, [0.44, 0.45, 0.22], [0, 0.31, -0.34]],
    [box, 0x74492f, [0.46, 0.16, 0.24], [0, 0.47, -0.345]],
    [box, linen, [0.08, 0.09, 0.03], [0, 0.37, -0.462]],
    [roll, 0xb9604f, [0.62, 0.105, 0.105], [0, 0.635, -0.33]],
    [roll, linen, [0.632, 0.05, 0.05], [0, 0.635, -0.33]],
    [roll, leather, [0.05, 0.115, 0.115], [-0.17, 0.635, -0.33]],
    [roll, leather, [0.05, 0.115, 0.115], [0.17, 0.635, -0.33]],
  ];
}

function embroidery({ pattern, cloak }: Outfit): Piece[] {
  const thread = cloak === "oat" ? 0x367275 : 0xffebae;
  if (pattern === "bands") return [0.046, 0.155].map((y): Piece => {
    const radius = 0.415 - y / 3;
    return [new T.CylinderGeometry(radius - 0.01, radius + 0.01, 0.06, 9), thread, [1, 1, 0.76], [0, y, 0]];
  });
  if (pattern === "fish") return [
    [oval, thread, [0.113, 0.066, 0.023], [0.024, 0.134, 0.281], -0.24],
    [new T.ConeGeometry(0.072, 0.095, 3).rotateZ(-Math.PI / 2), thread, [1, 1, 0.32], [-0.108, 0.134, 0.266], -0.24],
    [oval, 0x283737, [0.015, 0.015, 0.013], [0.073, 0.145, 0.297]],
  ];
  return [[oval, leather, [0.032, 0.032, 0.025], [0.05, 0.20, 0.297]]];
}

export function travelCloak(outfit: Outfit): Piece[] {
  const pin: Piece[] = outfit.pin === "petalPin" ? [
    ...Array.from({ length: 5 }, (_, index): Piece => {
      const angle = index * 2 * Math.PI / 5;
      return [oval, 0xf0b7b4, [0.036, 0.057, 0.019],
        [0.135 - 0.052 * Math.sin(angle), 0.456 + 0.052 * Math.cos(angle), 0.205], angle];
    }),
    [oval, 0xe7bd69, [0.034, 0.032, 0.028], [0.135, 0.456, 0.215]],
  ] : [];
  return [
    [new T.CylinderGeometry(0.21, 0.43, 0.66, 9), colors[outfit.cloak], [1, 1, 0.76], [0, 0.27, 0]],
    [new T.CylinderGeometry(0.432, 0.445, 0.055, 9), trim[outfit.cloak], [1, 1, 0.76], [0, -0.05, 0]],
    [oval, moss, [0.262, 0.115, 0.236], [0, 0.575, 0.004]],
    [box, moss, [0.10, 0.25, 0.06], [-0.12, 0.45, 0.225], -0.22],
    [oval, leather, [0.032, 0.032, 0.025], [0.05, 0.36, 0.252]],
    ...embroidery(outfit), ...pin, ...luggage(outfit.bag),
  ];
}

export function sleeve({ cloak, skin }: Outfit): Piece[] {
  return [
    [oval, colors[cloak], [0.123, 0.245, 0.122], [0, -0.15, 0]],
    [cylinder, trim[cloak], [0.095, 0.05, 0.095], [0, -0.315, 0.008]],
    [oval, colors[skin], [0.095, 0.105, 0.095], [0, -0.375, 0.02]],
  ];
}

export function headwear({ hat, hair }: Outfit): Piece[] {
  if (hat === "curls") return [
    ...[-1, 1].map((side): Piece => [oval, colors[hair], [0.17, 0.17, 0.174], [side * 0.25, 0.434, 0.071]]),
    ...[-1, 0, 1].map((side): Piece => [oval, colors[hair], [0.147, 0.145, 0.135],
      [side * 0.158, side ? 0.505 : 0.544, 0.166]]),
  ];
  if (hat === "acorn") return [
    [oval, 0xab5233, [0.383, 0.277, 0.368], [-0.017, 0.545, -0.067], -0.20],
    [new T.CylinderGeometry(0.371, 0.34, 0.08, 12), 0x803e2a, [1, 1, 0.95], [0, 0.437, -0.04], -0.22],
    [cylinder, leather, [0.047, 0.155, 0.045], [0.058, 0.841, -0.12], -0.42],
    [leaf, 0x9daf55, [0.159, 0.046, 0.076], [0.192, 0.863, -0.094]],
  ];
  // Lift the brim in front so the face is visible from above.
  return [
    [new T.CylinderGeometry(0.545, 0.575, 0.045, 14), 0xe9c983, [1, 1, 0.94], [0, 0.462, -0.045], -0.30],
    [new T.CylinderGeometry(0.332, 0.350, 0.085, 12), moss, [1, 1, 0.95], [0, 0.515, -0.063], -0.30],
    [new T.CylinderGeometry(0.225, 0.330, 0.175, 12), 0xe9c983, [1, 1, 0.95], [0, 0.635, -0.10], -0.30],
    [new T.CylinderGeometry(0.15, 0.225, 0.03, 12), 0xd2a95f, [1, 1, 0.95], [0, 0.733, -0.130], -0.30],
  ];
}
