import * as T from "three";
import type { Age, Look } from "./age";
import { muscle } from "./strength";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { box, cylinder, forestFloor, matte, oval, patchFlowerHeight } from "./forest";
import { capColors, celadon, clayPot, combCell, honey, jar, mushroomCap, strawColor, terracotta, wick, wickerBand, wickerHandle, wickerShell, willowColor } from "./craft-shapes";
import { departmentColors, potRing, wateringFlower, type WorkSlot } from "./commons";
import {
  armLength, chopLift, crouched, fishingPose, gatheringPose, hips, ladle, shoulders, stirringPose, thighLength, wateringPose, waveSwing,
  type Glance, type Reach, type ResidentPosition,
} from "./motion";
import { carryingCap, fallingHerbs, hasToolLoop, toolPose, workRole, type ToolLoopRole } from "./work-roles";

export const fabric = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, flatShading: true });
fabric.emissive.setHex(0xffffff);
fabric.emissiveIntensity = 0;
fabric.onBeforeCompile = (shader) => {
  // The same vertex colors already in diffuseColor keep the different parts distinct in low light.
  shader.fragmentShader = shader.fragmentShader.replace("#include <emissivemap_fragment>",
    "#include <emissivemap_fragment>\ntotalEmissiveRadiance *= diffuseColor.rgb;");
};

export function colorResidentLight(lamp: number) {
  fabric.emissiveIntensity = lamp * 0.24;
}
export const skinColors = [0xe5b391, 0xa46a4c, 0xc38a62, 0xf2c09b];
const trouser = 0x363e49;
const shoes = 0x56392d;
export const hair = 0x4d342b;
export const linen = 0xf3dca5;
const shadow = new T.MeshBasicMaterial({ color: 0x233a36, transparent: true, opacity: 0.21, depthWrite: false });
const shadowShape = new T.CircleGeometry(1, 14).rotateX(-Math.PI / 2);
const steel = 0xc2d4cc;
const gear = matte(0xffffff);
gear.vertexColors = true;
const heldLog = cylinder.clone().rotateZ(Math.PI / 2);
const canPaint = 0x40899b;
const water = matte(0x9ed9df);
const canHandle = new T.TorusGeometry(0.135, 0.028, 5, 9, Math.PI).rotateY(Math.PI / 2);
const down = new T.Vector3(0, -1, 0);
const up = new T.Vector3(0, 1, 0);
const basketHandle = new T.TorusGeometry(0.135, 0.017, 5, 10, Math.PI);
const mugHandle = new T.TorusGeometry(0.063, 0.018, 5, 10);
const enamel = 0x3f9c9a;
const teaCup: Piece[] = [
  [cylinder, enamel, [0.132, 0.165, 0.132], [0, 0, 0]],
  [cylinder, linen, [0.138, 0.022, 0.138], [0, 0.084, 0]],
  [cylinder, 0x874220, [0.113, 0.006, 0.113], [0, 0.096, 0]],
  [mugHandle, enamel, [1, 1, 1], [0.14, 0, 0]],
];
const toastStick: Piece[] = [
  [cylinder, 0xb77842, [0.021, 1.11, 0.021], [0, 0, 0.355], Math.PI / 2],
  [cylinder, 0xffe6b9, [0.107, 0.21, 0.107], [0, 0, 0.76], Math.PI / 2],
  [cylinder, 0xcc7635, [0.104, 0.03, 0.104], [0, 0, 0.86], Math.PI / 2],
];
const steamCloud = new T.MeshStandardMaterial({ color: 0xfffaf0, roughness: 1, transparent: true, opacity: 0.30, depthWrite: false });
const fishingLine = new T.LineBasicMaterial({ color: 0xe1d6ba, transparent: true, opacity: 0.78, depthWrite: false });

function axe(group: T.Group) {
  part(group, "axe", [
    [cylinder, 0xb27449, [0.035, 0.89, 0.033], [0, 0.24, 0]],
    [box, 0x607478, [0.122, 0.17, 0.31], [0, 0.60, 0.07]],
    [box, steel, [0.088, 0.205, 0.065], [0, 0.60, 0.236]],
  ], gear).castShadow = true;
}

function armful(group: T.Group) {
  const pieces: Piece[] = [];
  for (const [y, z, length] of [[-0.02, -0.075, 0.73], [0, 0.10, 0.80], [0.125, 0.019, 0.68]]) {
    pieces.push([heldLog, 0x654735, [length, 0.096, 0.096], [0, y, z]]);
    for (const end of [-1, 1]) {
      pieces.push([heldLog, 0xdaaa70, [0.019, 0.085, 0.085], [end * length / 2, y, z]]);
    }
  }
  part(group, "armful", pieces);
}

const canPieces: Piece[] = [
  [cylinder, canPaint, [0.164, 0.25, 0.14], [0, -0.20, 0.075]],
  [canHandle, canPaint, [1, 0.77, 0.9], [0, -0.108, 0.075]],
  [cylinder, canPaint, [0.045, 0.33, 0.048], [0, -0.13, 0.27], 1.14],
  [cylinder, steel, [0.076, 0.045, 0.068], [0, -0.062, 0.43], 1.14],
];

export function wateringCan(group: T.Group) {
  part(group, "wateringCan", canPieces, gear).castShadow = true;
}

const berry = 0xc23f45;

function berryBasket(group: T.Group) {
  part(group, "basket", [
    [basketHandle, 0x8a5c3d, [1.42, 1.62, 1.3], [0, -0.22, 0]],
    [cylinder, 0xc08d58, [0.17, 0.15, 0.145], [0, -0.315, 0]],
    [cylinder, 0x8a5c3d, [0.205, 0.038, 0.18], [0, -0.235, 0]],
    [cylinder, 0x8a5c3d, [0.18, 0.026, 0.155], [0, -0.325, 0]],
    [oval, berry, [0.178, 0.075, 0.152], [0, -0.215, 0]],
    ...[[-0.09, 0.03], [0.02, -0.07], [0.10, 0.03], [0.01, 0.08], [-0.02, 0.01]].map(([x, z], index): Piece =>
      [oval, index % 2 ? 0xd9605a : berry, [0.05, 0.047, 0.05], [x, -0.165 + index % 2 * 0.012, z]]),
  ]);
}

// Its lower end is the origin.
function soupLadle(group: T.Group) {
  part(group, "ladle", [
    [cylinder, 0xa9794c, [0.026, ladle.length - 0.06, 0.026], [0, ladle.length / 2 + 0.03, 0]],
    [cylinder, 0x8a5c3d, [0.031, 0.10, 0.031], [0, ladle.length - 0.04, 0]],
    [oval, 0x8a5c3d, [0.085, 0.10, 0.045], [0, 0.05, 0]],
    [oval, 0xd8964c, [0.062, 0.074, 0.022], [0, 0.05, 0.032]],
  ]);
}

function ease(t: number) {
  return T.MathUtils.smoothstep(t, 0, 1);
}

type XYZ = [number, number, number];
export type Piece = [T.BufferGeometry, number, XYZ, XYZ, number?];
type Tool = { pieces: Piece[]; hands: [XYZ, XYZ] };
const woodHandle = 0xa16e46;
const paleWood = 0xd1a572;
const logPieces: Piece[] = [
  [heldLog, 0x835937, [0.70, 0.115, 0.115], [0, 0, 0]],
  ...[-1, 1].map((side): Piece => [heldLog, paleWood, [0.014, 0.104, 0.104], [side * 0.35, 0, 0]]),
];
const wrap = new T.TorusGeometry(0.137, 0.025, 5, 10).rotateY(Math.PI / 2);
const campCup = new T.TorusGeometry(0.118, 0.022, 5, 10).rotateX(Math.PI / 2);
const netRim = new T.TorusGeometry(0.208, 0.024, 5, 12).rotateX(-Math.PI / 2);
const leaves = 0x658748;
const cloth = 0xe3c779;
const greens: Piece[] = [-0.17, 0, 0.17].flatMap((x, n): Piece[] => [
  [oval, n % 2 ? 0xb9bc61 : leaves, [0.103, 0.13, 0.099], [x, 0.075, 0], n * 0.45 - 0.3],
  [oval, 0xcf7848, [0.058, 0.069, 0.058], [x * 0.71, 0.035, 0.13]],
]);

const reed = wick.clone().rotateZ(Math.PI / 2);
const handCap: Piece[] = [
  [wick, 0xe8cfa7, [0.035, 0.12, 0.035], [0, 0.043, 0]],
  [wick, 0xe8cfa7, [0.098, 0.023, 0.082], [0, 0.109, 0]],
  [mushroomCap, capColors[1], [0.116, 0.072, 0.094], [0, 0.114, 0]],
];

function handBasket(radius: number, height: number): Piece[] {
  return [
    [wickerShell, strawColor, [radius, height, radius * 0.78], [0, -height, 0.05]],
    [wickerBand, cloth, [radius, 0.31, radius * 0.78], [0, 0, 0.05]],
    [wickerBand, paleWood, [radius * 0.88, 0.26, radius * 0.69], [0, -height * 0.65, 0.05]],
  ];
}

const combFrame: Piece[] = [
  [box, honey, [0.41, 0.26, 0.046], [0, 0, 0]],
  ...[-1, 1].flatMap((side): Piece[] => [
    [box, paleWood, [0.55, 0.047, 0.074], [0, side * 0.15, 0]],
    [box, woodHandle, [0.048, 0.28, 0.065], [side * 0.225, 0, 0]],
  ]),
  ...[-1, 0, 1].flatMap((i): Piece[] => [-1, 1].map((side): Piece =>
    [combCell, i ? 0xffcc53 : 0xb96923, [0.064, 0.064, 0.014], [i * 0.116, i ? 0.02 : -0.046, side * 0.027]])),
];

const craftGrips: Partial<Record<ToolLoopRole, Piece[]>> = {
  brushBees: [
    [reed, woodHandle, [0.32, 0.021, 0.022], [-0.08, 0, 0]],
    [box, linen, [0.18, 0.088, 0.053], [-0.16, -0.052, 0]],
  ],
  jarHoney: [
    [reed, paleWood, [0.32, 0.022, 0.022], [-0.086, 0, 0]],
    ...[-0.26, -0.22, -0.18].map((x): Piece => [heldLog, honey, [0.031, 0.058, 0.058], [x, 0, 0]]),
  ],
  shapeClay: [[oval, paleWood, [0.038, 0.093, 0.078], [-0.057, 0, 0]]],
  paintPot: [
    [reed, woodHandle, [0.29, 0.021, 0.021], [0, 0, 0]],
    [oval, linen, [0.075, 0.041, 0.041], [-0.15, 0, 0]],
  ],
  pickCaps: handCap,
  trimWillow: [
    [reed, woodHandle, [0.145, 0.045, 0.045], [0, 0, 0]],
    [box, steel, [0.145, 0.028, 0.065], [-0.13, 0, 0.016], 0.33],
  ],
  weaveBase: [[reed, cloth, [0.34, 0.02, 0.02], [-0.10, 0, 0.035], 0.17]],
  raiseSides: [[reed, willowColor, [0.33, 0.026, 0.023], [-0.10, 0, 0.046], -0.29]],
  fitHandle: [[wickerHandle, cloth, [0.24, 0.26, 0.20], [-0.24, 0, 0]]],
};

const choreTools: Record<ToolLoopRole, Tool> = {
  smokeHive: {
    hands: [[-0.14, 0, 0], [0.14, 0, 0]],
    pieces: [
      [cylinder, 0x637475, [0.144, 0.31, 0.144], [0, 0, 0]],
      [cylinder, 0xbf7a42, [0.151, 0.052, 0.151], [0, -0.11, 0]],
      [wick, steel, [0.155, 0.094, 0.155], [0, 0.17, 0]],
      [wick, steel, [0.067, 0.20, 0.071], [0, 0.25, 0.085], 0.87],
      [box, woodHandle, [0.12, 0.22, 0.21], [0.17, 0, 0]],
    ],
  },
  inspectComb: { hands: [[-0.25, 0, 0], [0.25, 0, 0]], pieces: combFrame },
  brushBees: { hands: [[-0.22, 0, 0], [0, 0, 0]], pieces: combFrame },
  jarHoney: {
    hands: [[-0.16, 0, 0], [0, 0, 0]],
    pieces: [
      [jar, honey, [0.17, 0.31, 0.17], [0, -0.18, 0]],
      [cylinder, linen, [0.174, 0.085, 0.174], [0, -0.055, 0]],
      [cylinder, paleWood, [0.146, 0.034, 0.146], [0, 0.12, 0]],
    ],
  },
  shapeClay: {
    hands: [[-0.22, 0, 0], [0, 0, 0]],
    pieces: [
      [cylinder, woodHandle, [0.255, 0.052, 0.255], [0, -0.092, 0]],
      [clayPot, terracotta, [0.19, 0.26, 0.19], [0, -0.066, 0]],
    ],
  },
  paintPot: {
    hands: [[-0.18, 0, 0], [0, 0, 0]],
    pieces: [
      [clayPot, celadon, [0.18, 0.36, 0.18], [0, -0.18, 0]],
      [wickerBand, linen, [0.18, 0.44, 0.18], [0, -0.018, 0]],
    ],
  },
  feedKiln: {
    hands: [[-0.08, 0, 0.12], [0.08, 0, -0.10]],
    pieces: [
      [box, woodHandle, [0.17, 0.14, 0.96], [0, 0, 0.215]],
      [box, paleWood, [0.175, 0.14, 0.023], [0, 0, 0.70]],
      [box, 0x643b28, [0.17, 0.043, 0.96], [0, -0.08, 0.215]],
    ],
  },
  liftPot: {
    hands: [[-0.21, 0, 0], [0.21, 0, 0]],
    pieces: [
      [clayPot, terracotta, [0.218, 0.42, 0.218], [0, -0.19, 0]],
      [wickerBand, linen, [0.21, 0.63, 0.21], [0, 0.04, 0]],
      [wickerBand, celadon, [0.139, 0.64, 0.139], [0, 0.22, 0]],
    ],
  },
  mist: { hands: [[-0.02, 0, 0.075], [0.142, -0.15, 0.078]], pieces: canPieces },
  turnLog: {
    hands: [[-0.21, 0, -0.11], [0.21, 0, -0.11]],
    pieces: [
      ...logPieces,
      [mushroomCap, capColors[2], [0.116, 0.066, 0.11], [-0.18, 0.12, 0.04]],
      [mushroomCap, capColors[0], [0.137, 0.072, 0.12], [0, 0.12, 0.048]],
      [wick, 0xe8cfa7, [0.046, 0.08, 0.065], [0, 0.101, 0.045]],
    ],
  },
  pickCaps: { hands: [[-0.20, -0.065, 0.045], [0, 0, 0]], pieces: handBasket(0.20, 0.14) },
  gradeCaps: {
    hands: [[-0.28, -0.02, 0.05], [0.28, -0.02, 0.05]],
    pieces: [
      ...handBasket(0.29, 0.095),
      ...[[-0.14, 0.02], [0, 0.12], [0.13, 0.005]].map(([x, z], i): Piece =>
        [mushroomCap, capColors[i], [0.10, 0.095, 0.095], [x, -0.025, z]]),
    ],
  },
  trimWillow: {
    hands: [[-0.19, 0, 0], [0, 0, 0]],
    pieces: [
      [reed, willowColor, [0.79, 0.027, 0.026], [0, 0, 0]],
      [reed, paleWood, [0.63, 0.019, 0.019], [-0.059, 0.029, 0.052]],
      [reed, leaves, [0.16, 0.017, 0.016], [0.29, 0.014, 0.054], -0.21],
    ],
  },
  weaveBase: {
    hands: [[-0.21, 0, 0.045], [0, 0, 0]],
    pieces: [
      ...handBasket(0.29, 0.083),
      ...[-0.13, -0.04, 0.06, 0.16].map((z): Piece => [reed, willowColor, [0.54, 0.021, 0.024], [0, 0.009, z]]),
    ],
  },
  raiseSides: {
    hands: [[-0.27, -0.022, 0.05], [0, 0, 0]],
    pieces: [
      ...handBasket(0.28, 0.23),
      ...[-0.22, -0.08, 0.08, 0.22].map((x): Piece => [wick, willowColor, [0.026, 0.24, 0.026], [x, 0.06, 0.22], -0.21]),
    ],
  },
  fitHandle: { hands: [[-0.25, -0.042, 0.045], [0, 0, 0]], pieces: handBasket(0.27, 0.24) },
  saw: {
    hands: [[-0.14, 0, 0.04], [0.065, 0, 0.02]],
    pieces: [
      [heldLog, woodHandle, [0.33, 0.058, 0.057], [-0.034, 0, 0.04]],
      [box, steel, [0.042, 0.16, 0.58], [0.04, -0.12, 0.35]],
      ...Array.from({ length: 8 }, (_, index): Piece => [box, steel, [0.046, 0.044, 0.033], [0.04, -0.21, 0.105 + index * 0.07], 0.6]),
    ],
  },
  strip: {
    hands: [[-0.24, 0, 0], [0.24, 0, 0]],
    pieces: [
      [heldLog, paleWood, [0.15, 0.06, 0.06], [-0.24, 0, 0]],
      [heldLog, paleWood, [0.15, 0.06, 0.06], [0.24, 0, 0]],
      [box, steel, [0.45, 0.042, 0.16], [0, -0.034, 0.043], -0.18],
    ],
  },
  sweep: {
    hands: [[0, 0, 0], [0, -0.19, 0]],
    pieces: [
      [cylinder, woodHandle, [0.042, 1.23, 0.042], [0, -0.21, 0]],
      [box, 0x5b4337, [0.55, 0.053, 0.071], [0, -0.83, 0]],
      ...[-0.22, -0.11, 0, 0.11, 0.22].map((x): Piece => [box, paleWood, [0.038, 0.058, 0.155], [x, -0.86, 0.057], 0.18]),
    ],
  },
  stack: { hands: [[-0.23, -0.035, -0.085], [0.23, -0.035, -0.085]], pieces: logPieces },
  bundle: {
    hands: [[-0.24, 0.04, -0.09], [0.24, 0.04, -0.09]],
    pieces: [
      ...[-0.08, 0, 0.08].flatMap((z, index): Piece[] => [
        [heldLog, 0x9d6739, [0.74 - index * 0.06, 0.05, 0.05], [0, -0.045, z]],
        [heldLog, paleWood, [0.62 + index * 0.05, 0.045, 0.045], [0.015, 0.045, z]],
      ]),
      [wrap, linen, [1, 0.84, 1], [-0.24, 0, 0]], [wrap, linen, [1, 0.84, 1], [0.24, 0, 0]],
    ],
  },
  sort: { hands: [[-0.03, -0.092, -0.09], [0.18, -0.015, -0.10]], pieces: logPieces },
  season: {
    hands: [[-0.13, 0.012, -0.014], [0.13, 0.012, -0.014]],
    pieces: [
      [oval, 0xa8623b, [0.149, 0.106, 0.137], [0, 0.01, 0]],
      [cylinder, paleWood, [0.158, 0.045, 0.148], [0, 0.071, 0]],
      [oval, 0x83a34e, [0.127, 0.048, 0.113], [0, 0.077, 0]],
      [oval, 0xc8b75b, [0.07, 0.036, 0.044], [-0.036, 0.11, 0.03]],
    ],
  },
  tend: {
    hands: [[0, 0, -0.12], [0, 0, 0.04]],
    pieces: [
      [cylinder, woodHandle, [0.036, 0.32, 0.036], [0, 0, -0.025], Math.PI / 2],
      [cylinder, 0x6d776b, [0.025, 0.59, 0.025], [0, 0, 0.412], Math.PI / 2],
      [box, steel, [0.124, 0.036, 0.045], [0.039, 0, 0.70]],
    ],
  },
  taste: {
    hands: [[-0.114, 0, 0], [0.150, 0.027, 0]],
    pieces: [
      [cylinder, 0x559797, [0.11, 0.151, 0.11], [0, 0.034, 0]],
      [campCup, 0xb6d2c0, [1, 1, 1], [0, 0.103, 0]],
      [cylinder, 0xe7b557, [0.095, 0.012, 0.095], [0, 0.091, 0]],
      [campCup, 0x559797, [0.75, 0.85, 0.65], [0.115, 0.027, 0], Math.PI / 2],
    ],
  },
  weed: {
    hands: [[-0.086, 0, -0.09], [0.086, -0.10, 0.09]],
    pieces: [
      [cylinder, paleWood, [0.044, 1.04, 0.044], [0, -0.19, 0.28], 2.07],
      [heldLog, woodHandle, [0.19, 0.059, 0.059], [-0.005, 0, -0.09]],
      [heldLog, woodHandle, [0.19, 0.059, 0.059], [0.005, -0.10, 0.09]],
      [box, 0x51686b, [0.19, 0.13, 0.062], [0, -0.48, 0.68], -0.24],
      [box, steel, [0.21, 0.027, 0.063], [0, -0.55, 0.69], -0.24],
    ],
  },
  sow: {
    hands: [[-0.13, 0, 0], [0.13, 0, 0]],
    pieces: [
      [heldLog, paleWood, [0.43, 0.054, 0.054], [0, 0, 0]],
      [cylinder, woodHandle, [0.044, 0.42, 0.044], [0, -0.21, 0]],
      [oval, 0x9f6844, [0.042, 0.08, 0.041], [0, -0.39, 0]],
      [oval, cloth, [0.11, 0.095, 0.075], [-0.21, -0.10, 0.025]],
      [cylinder, woodHandle, [0.044, 0.038, 0.037], [-0.21, -0.03, 0.025]],
    ],
  },
  harvest: {
    hands: [[-0.26, 0.04, 0], [0, 0, 0]],
    pieces: [
      [oval, woodHandle, [0.29, 0.135, 0.17], [0, -0.06, 0]],
      [cylinder, paleWood, [0.31, 0.051, 0.19], [0, 0.005, 0]],
      ...[-0.26, 0.26].map((x): Piece => [box, paleWood, [0.13, 0.055, 0.092], [x, 0.04, 0]]),
      ...greens,
    ],
  },
  prune: {
    hands: [[0, 0, -0.21], [0, 0, -0.21]],
    pieces: [[cylinder, woodHandle, [0.028, 0.080, 0.028], [0, 0, 0.12]]],
  },
  sift: {
    hands: [[-0.26, 0, 0.01], [0.26, 0, 0.01]],
    pieces: [
      [cylinder, paleWood, [0.29, 0.079, 0.21], [0, -0.025, 0.035]],
      [cylinder, woodHandle, [0.255, 0.027, 0.179], [0, 0.02, 0.035]],
      ...[-0.27, 0.27].map((x): Piece => [heldLog, paleWood, [0.11, 0.045, 0.045], [x, 0, 0.01]]),
      ...Array.from({ length: 11 }, (_, n): Piece => [oval, n % 3 ? berry : 0xd9605a,
        [0.048, 0.040, 0.048], [Math.sin(n * 2.4) * 0.18, 0.048, 0.035 + Math.cos(n * 2.4) * 0.13]]),
    ],
  },
  pack: {
    hands: [[-0.16, 0, 0], [0.063, 0.014, -0.02]],
    pieces: [
      [oval, 0x8870a5, [0.18, 0.16, 0.17], [0, -0.035, 0.015]],
      [campCup, 0xa688b0, [1.24, 1.20, 1], [0, 0.103, 0.015]],
      [box, linen, [0.12, 0.10, 0.032], [0.037, 0.027, 0.163], -0.11],
      [oval, berry, [0.062, 0.046, 0.024], [0.037, 0.025, 0.182]],
      [oval, berry, [0.110, 0.040, 0.102], [0, 0.111, 0.013]],
    ],
  },
  handline: {
    hands: [[-0.14, 0, 0], [0.14, 0, 0]],
    pieces: [
      [heldLog, paleWood, [0.37, 0.08, 0.085], [0, 0, 0]],
      [heldLog, linen, [0.17, 0.093, 0.093], [0, 0, 0]],
      ...[-0.095, 0.095].map((x): Piece => [heldLog, woodHandle, [0.042, 0.114, 0.114], [x, 0, 0]]),
    ],
  },
  net: {
    hands: [[-0.065, 0, -0.17], [0.065, 0, -0.045]],
    pieces: [
      [cylinder, paleWood, [0.043, 1.25, 0.043], [0, 0, 0.405], Math.PI / 2],
      [cylinder, woodHandle, [0.067, 0.15, 0.067], [0, 0, -0.106], Math.PI / 2],
      [netRim, woodHandle, [1, 1, 1.12], [0, 0, 1.13]],
      ...[-0.13, -0.065, 0, 0.065, 0.13].map((x): Piece =>
        [box, 0xb4caba, [0.014, 0.013, 0.42 - Math.abs(x) * 0.53], [x, -0.035, 1.13]]),
      ...[-0.13, -0.065, 0, 0.065, 0.13].map((z): Piece =>
        [box, 0xb4caba, [0.39 - Math.abs(z) * 0.53, 0.013, 0.014], [0, -0.041, 1.13 + z]]),
    ],
  },
  bait: {
    hands: [[-0.15, 0, 0], [0, 0, 0]],
    pieces: [
      [cylinder, 0x638989, [0.171, 0.11, 0.15], [-0.048, -0.028, 0.02]],
      [campCup, steel, [1.26, 1.14, 1.1], [-0.048, 0.024, 0.02]],
      [oval, woodHandle, [0.102, 0.025, 0.083], [-0.055, 0.027, 0.02]],
      [oval, 0xc89274, [0.043, 0.035, 0.055], [-0.02, 0.047, 0.047]],
    ],
  },
};

function pruningBlades(tool: T.Group) {
  return [-1, 1].map((side) => {
    const blade = joint(tool, 0, side * 0.017, 0.12);
    blade.name = side < 0 ? "left shears grip" : "right shears grip";
    part(blade, "shears blade", [
      [cylinder, 0xa96548, [0.044, 0.21, 0.046], [0, 0, -0.185], Math.PI / 2],
      [box, steel, [0.064, 0.031, 0.27], [0, 0, 0.106]],
      [oval, steel, [0.048, 0.023, 0.079], [0, 0, 0.24]],
    ]);
    return blade;
  });
}
const meshes = new Map<string, T.BufferGeometry>();
const rodSpine = [
  [-0.16, 0, 0.037], [0.22, 0, 0.035], [0.77, 0.027, 0.025],
  [1.30, 0.115, 0.021], [1.73, 0.265, 0.017], [2.04, 0.46, 0.012], [2.23, 0.67, 0.009],
];
const rodSegments: Piece[] = rodSpine.slice(1).map(([y, z, radius], index) => {
  const [startY, startZ, startRadius] = rodSpine[index];
  const length = Math.hypot(y - startY, z - startZ);
  const shape = new T.CylinderGeometry(radius, startRadius, 1, 6);
  return [shape, index === 0 ? shoes : index < 3 ? 0xa9794c : 0xbd995f,
    [1, length, 1], [0, (startY + y) / 2, (startZ + z) / 2], Math.atan2(z - startZ, y - startY)];
});
const footRing = new T.RingGeometry(0.89, 1, 21, 1, 0.22, Math.PI * 1.76).rotateX(-Math.PI / 2);

export function part(parent: T.Object3D, key: string, pieces: Piece[], material = fabric, cache = meshes) {
  let geometry = cache.get(key);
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
    cache.set(key, geometry);
  }
  const mesh = new T.Mesh(geometry, material);
  mesh.receiveShadow = true;
  // Only shared shapes can stay in the cast after their owner leaves.
  if (cache === meshes) mesh.layers.set(understudy);
  parent.add(mesh);
  return mesh;
}

// The camera does not see the parts themselves. All of one shape are drawn in one call, whoever they belong to.
export const understudy = 1;

export function buildCast() {
  const group = new T.Group();
  const roles = new Map<T.BufferGeometry, T.InstancedMesh>();
  const take = (object: T.Object3D) => {
    if (!(object instanceof T.Mesh) || !object.layers.isEnabled(understudy)) return;
    let role = roles.get(object.geometry);
    if (!role || role.count === role.instanceMatrix.count) {
      const larger = new T.InstancedMesh(object.geometry, object.material, role ? role.count * 2 : 8);
      larger.instanceMatrix.setUsage(T.DynamicDrawUsage);
      if (role) larger.instanceMatrix.array.set(role.instanceMatrix.array);
      larger.count = role?.count ?? 0;
      larger.castShadow = object.castShadow;
      larger.receiveShadow = object.receiveShadow;
      // Whoever has a model is in or next to the view.
      larger.frustumCulled = false;
      // The shadows under the feet lie below every other thing that light passes through.
      larger.renderOrder = object.renderOrder;
      role?.removeFromParent().dispose();
      group.add(larger);
      roles.set(object.geometry, role = larger);
    }
    role.setMatrixAt(role.count++, object.matrixWorld);
  };
  return {
    group,
    // Between the poses and the picture.
    gather(troupes: T.Object3D[]) {
      for (const role of roles.values()) role.count = 0;
      for (const troupe of troupes) troupe.traverseVisible(take);
      for (const role of roles.values()) {
        role.visible = role.count > 0;
        role.instanceMatrix.needsUpdate = role.visible;
      }
    },
  };
}

export function joint(parent: T.Group, x: number, y: number, z: number) {
  const group = new T.Group();
  group.position.set(x, y, z);
  parent.add(group);
  return group;
}

const direction = new T.Vector3();

// Points an arm at something, a little longer or shorter so that the hand is there.
export function aim(arm: T.Group, x: number, y: number, z: number) {
  direction.set(x, y, z).sub(arm.position);
  arm.scale.y = T.MathUtils.clamp(direction.length() / armLength, 0.82, arm.userData.longest ?? 1.48);
  arm.quaternion.setFromUnitVectors(down, direction.normalize());
}

export function fishingTackle(root: T.Group, upper: T.Group, tool: T.Group, rodTilt: number) {
  part(tool, "fishingRod", [
    ...rodSegments,
    [oval, 0x716d63, [0.072, 0.076, 0.055], [0.028, 0.126, 0.044]],
  ]);
  const [tipY, tipZ] = rodSpine.at(-1)!;
  const tip = new T.Vector3();
  const support = new T.Vector3();
  const hold = new T.Vector3();
  const lineShape = new T.BufferGeometry();
  const points = new T.BufferAttribute(new Float32Array(9), 3).setUsage(T.DynamicDrawUsage);
  lineShape.setAttribute("position", points);
  const line = new T.Line(lineShape, fishingLine);
  // Each resident is culled with their model. The line endpoints change every frame.
  line.frustumCulled = false;
  root.add(line);
  const float = part(root, "fishingFloat", [
    [oval, 0xcb7658, [0.047, 0.071, 0.046], [0, 0.026, 0]],
    [oval, 0xcdbda1, [0.039, 0.035, 0.038], [0, 0.070, 0]],
  ]);
  const fish = part(float, "minnow", [
    [oval, 0x8aa9a0, [0.057, 0.132, 0.033], [0, -0.116, 0]],
    [oval, 0x6c8d83, [0.066, 0.049, 0.017], [0, -0.231, 0]],
  ]);
  return {
    support, hold,
    dispose: () => lineShape.dispose(),
    hide() { line.visible = float.visible = false; },
    // The float goes as far as `distance` from the feet. `hands` is where they hold the rod, and `share` how
    // much of it is out: it grows and shrinks with everything that hangs from it.
    pose(cast: ReturnType<typeof fishingPose>, distance: number, elapsed: number, hands = { x: 0.15, y: 0, z: 0.29 }, share = 1) {
      line.visible = float.visible = true;
      const { pitch, grip, lean, roll } = cast;
      const reach = cast.reach * share;
      const rise = T.MathUtils.lerp(0.36, cast.rise, share);
      upper.rotation.set(lean * share, 0, roll * share);
      tool.position.set(hands.x, grip + hands.y, hands.z);
      tool.scale.setScalar(share);
      float.scale.setScalar(share);
      tool.rotation.set(pitch, 0, rodTilt);
      support.set(-0.026, 0.12, -0.015).applyEuler(tool.rotation).add(tool.position);
      hold.set(0.024, -0.15, 0.01).applyEuler(tool.rotation).add(tool.position);
      tip.set(0, tipY, tipZ).multiplyScalar(share).applyEuler(tool.rotation).add(tool.position).applyEuler(upper.rotation).add(upper.position);
      float.position.set(0.35 - reach * 0.29, 0.045 + rise, T.MathUtils.lerp(0.83, distance, reach));
      fish.visible = cast.catch;
      fish.rotation.z = 0.15 * Math.sin(elapsed * 3);
      points.setXYZ(0, tip.x, tip.y, tip.z);
      points.setXYZ(1, (tip.x + float.position.x) / 2, (tip.y + float.position.y) / 2 - 0.09, (tip.z + float.position.z) / 2);
      points.setXYZ(2, float.position.x, float.position.y + 0.08, float.position.z);
      points.needsUpdate = true;
    },
  };
}

function fishingHandline(root: T.Group, tool: T.Group, distance: number) {
  const points = new T.BufferAttribute(new Float32Array(9), 3).setUsage(T.DynamicDrawUsage);
  const shape = new T.BufferGeometry().setAttribute("position", points);
  const line = new T.Line(shape, fishingLine);
  line.frustumCulled = false;
  root.add(line);
  const float = part(root, "handline cork", [
    [oval, 0xb45d3d, [0.059, 0.039, 0.059], [0, 0.01, 0]],
    [oval, cloth, [0.042, 0.032, 0.042], [0, 0.033, 0]],
  ]);
  const from = new T.Vector3();
  return {
    hide() { line.visible = float.visible = false; },
    dispose: () => shape.dispose(),
    pose(back: number, drop: number) {
      line.visible = float.visible = true;
      from.set(0, 0, 0.093).applyQuaternion(tool.quaternion).add(tool.position);
      float.position.set(-0.12, 0.05 + drop, distance + back - from.y * 0.12);
      const { x, y, z } = float.position;
      points.setXYZ(0, from.x, from.y, from.z);
      points.setXYZ(1, (from.x + x) / 2, (from.y + y) / 2 - 0.10, (from.z + z) / 2);
      points.setXYZ(2, x, y + 0.04, z);
      points.needsUpdate = true;
    },
  };
}

const dropCount = 6;

// The water between the can and the flower. `landing` is given from the feet.
export function wateringDrops(root: T.Group, upper: T.Group | undefined, tool: T.Group, landing: T.Vector3) {
  const drops = new T.InstancedMesh(oval, water, dropCount);
  drops.instanceMatrix.setUsage(T.DynamicDrawUsage);
  drops.frustumCulled = false;
  root.add(drops);
  const spout = new T.Vector3();
  const droplet = new T.Matrix4();
  return {
    dispose: () => drops.dispose(),
    hide() { drops.visible = false; },
    pose(flow: number, time: number) {
      drops.visible = flow > 0.03;
      if (!drops.visible) return;
      spout.set(0, -0.062, 0.43).applyEuler(tool.rotation).add(tool.position);
      if (upper) spout.applyEuler(upper.rotation).add(upper.position);
      for (let index = 0; index < dropCount; index++) {
        const fall = (time * 3.25 + index / dropCount) % 1;
        const size = (0.016 + 0.010 * fall) * flow;
        droplet.makeScale(size, size * (1.45 + fall), size);
        droplet.setPosition(
          T.MathUtils.lerp(spout.x, landing.x, fall) + Math.sin(index * 2.4) * fall * 0.10,
          T.MathUtils.lerp(spout.y, landing.y, fall * fall),
          T.MathUtils.lerp(spout.z, landing.z, fall),
        );
        drops.setMatrixAt(index, droplet);
      }
      drops.instanceMatrix.needsUpdate = true;
    },
  };
}

// Tips the can over the flower. The hands go where it is.
export function pourPose(upper: T.Group, tool: T.Group, pour: number, hands = { y: 0.16, z: 0.34 }) {
  upper.rotation.x = 0.21 * pour;
  tool.position.set(0.16 - pour * 0.08, hands.y + 0.07 * pour, hands.z + 0.11 * pour);
  tool.rotation.x = 0.86 * pour;
}

export function buildContact(group: T.Group) {
  const contact = new T.Mesh(shadowShape, shadow);
  contact.scale.set(0.53, 1, 0.35);
  contact.position.y = forestFloor + 0.042;
  contact.renderOrder = -1;
  contact.layers.set(understudy);
  group.add(contact);
  return contact;
}

const thighPart = (k: number): [string, Piece[]] => [`thigh ${k}`,
  [[oval, trouser, [0.124 + 0.034 * k, 0.229, 0.119 + 0.03 * k], [0, -0.133, 0]]]];
const bootPart = (k: number): [string, Piece[]] => [`boot ${k}`, [
  [oval, trouser, [0.109 + 0.028 * k, 0.185, 0.102 + 0.025 * k], [0, -0.127, 0]],
  [box, shoes, [0.221 + 0.025 * k, 0.155, 0.303], [0, -0.301, 0.057]],
  [box, hair, [0.225 + 0.025 * k, 0.054, 0.312], [0, -0.348, 0.06]],
]];

export function buildLegs(root: T.Group, k = 0) {
  return [-1, 1].map((side) => {
    const hip = joint(root, side * (0.126 + 0.018 * k), 0.68, 0);
    const shin = joint(hip, 0, -thighLength, 0);
    const thigh = part(hip, ...thighPart(k));
    const boot = part(shin, ...bootPart(k));
    return { hip, shin, thigh, boot };
  });
}

// A waxed brim leaves the face clear. The umbrella is a folded leaf on a hazel twig.
export function warmScarf(upper: T.Object3D, personal = false) {
  const wool = personal ? 0xa44745 : 0x28536b;
  const edging = personal ? 0xffc481 : 0xe4bb67;
  return part(upper, personal ? "travel scarf" : "work scarf", [
    [oval, wool, [0.278, 0.117, 0.262], [0, 0.565, 0.023]],
    [oval, edging, [0.265, 0.031, 0.25], [0, 0.531, 0.035]],
    [box, wool, [0.122, 0.25, 0.071], [0.093, 0.42, 0.234], -0.21],
    [box, edging, [0.12, 0.037, 0.072], [0.093, 0.31, 0.259], -0.21],
  ]);
}

function rainGear(upper: T.Group, head: T.Group, hand: T.Group) {
  const brim = part(head, "waxed brim", [
    [oval, 0xb47d33, [0.385, 0.13, 0.355], [0, 0.50, -0.018], -0.12],
    [oval, 0xe3ab52, [0.466, 0.046, 0.402], [0, 0.435, 0.032], 0.075],
    [oval, 0xf0bc6c, [0.16, 0.047, 0.083], [0.20, 0.476, 0.235], 0.08],
  ]);
  const holder = joint(upper, 0, 0, 0);
  holder.rotation.y = Math.PI;
  part(holder, "leaf stem", [
    [cylinder, 0xa68e61, [0.024, 1.02, 0.024], [0, 0.46, 0]],
  ]);
  const canopy = joint(holder, 0, 0.97, 0);
  canopy.rotation.set(0.11, 0.28, -0.16);
  part(canopy, "leaf umbrella", [
    [oval, 0x53845c, [0.73, 0.13, 0.53], [-0.32, -0.01, 0], 0.08],
    [oval, 0x76a269, [0.58, 0.10, 0.40], [-0.61, -0.04, 0], 0.04],
    [oval, 0xaabf79, [0.99, 0.023, 0.025], [-0.31, 0.098, 0]],
    [oval, 0x97b778, [0.031, 0.02, 0.32], [-0.22, 0.084, 0]],
    [oval, 0x97b778, [0.029, 0.012, 0.27], [-0.58, 0.067, 0]],
  ]);
  const reach = new T.Vector3();
  let hat = 0;
  let leaf = 0;
  let last: number | undefined;
  return (position: ResidentPosition, amount: number, resting: boolean, waiting: boolean, now: number, steady: boolean) => {
    const covered = position.sit && (position.seat === "tree" || position.seat === "shelter");
    const umbrella = resting && !waiting && !covered && !position.recline && !position.crouch &&
      (position.action === "walk" || position.action === "rest" && position.seat === "log");
    const dryHead = !covered && (!resting || waiting);
    const wanted = Math.min(1, amount * 2.4);
    const hatTarget = dryHead ? wanted : 0;
    const leafTarget = umbrella ? wanted : 0;
    const step = steady ? 1 : Math.min(1, (now - (last ?? now - 16)) / 700);
    last = now;
    const fold = (from: number, to: number) => from + T.MathUtils.clamp(to - from, -step, step);
    hat = fold(hat, hatTarget);
    leaf = fold(leaf, leafTarget);
    brim.visible = hat > 0.005;
    brim.scale.set(0.70 + hat * 0.30, 0.82 + hat * 0.18, 0.70 + hat * 0.30);
    holder.visible = leaf > 0.005;
    if (holder.visible) {
      // Take the twig at the side of the body, then unfold it as the forearm rises.
      if (resting && !waiting) {
        const open = ease(leaf);
        hand.rotation.x = T.MathUtils.lerp(hand.rotation.x, -1.58, open);
        hand.rotation.z = T.MathUtils.lerp(hand.rotation.z, -0.31, open);
      }
      holder.position.copy(reach.set(0, -armLength, 0.02).applyQuaternion(hand.quaternion).add(hand.position));
      holder.scale.set(leaf, leaf, leaf);
      holder.rotation.z = -0.48 * (1 - leaf);
      canopy.scale.set(1, 1, 0.12 + 0.88 * ease(leaf));
    }
    return hat !== hatTarget || leaf !== leafTarget;
  };
}

// Brown, then greying, grey and white.
const hairColors = [hair, 0x93867e, 0xbbb8b2, 0xeeebe3];
const spectacles = 0x2f2a28;
const glassRim = new T.TorusGeometry(1, 0.17, 4, 12);

// What the most muscle adds. The shoulders go up and out, the neck gets longer and the legs do too.
const broader = { out: 0.1, up: 0.06, neck: 0.11, legs: 0.17 };
// From the hips to the soles.
const legLength = 0.663;

function coatPieces(shade: number, age: Age, k: number): Piece[] {
  const coat = departmentColors[shade];
  // The chest grows and the waist stays, so that the body narrows downward.
  const front = 0.23 + 0.05 * k;
  return [
    [oval, coat, [0.36 + 0.145 * k, 0.39 + 0.055 * k, front], [0, 0.29 + 0.05 * k, 0]],
    [box, coat, [0.45, 0.17, 0.29], [0, 0.015, 0]],
    [oval, linen, [0.269 + 0.045 * k, 0.115, 0.249], [0, 0.57 + broader.up * k, 0.003]],
    [box, linen, [0.11, 0.27, 0.075], [0.18, 0.43 + 0.05 * k, 0.17 + 0.04 * k], -0.15],
    [oval, linen, [0.03, 0.03, 0.025], [-0.02, 0.34 + 0.02 * k, front]],
    [oval, linen, [0.03, 0.03, 0.025], [-0.02, 0.20, front - 0.005]],
    ...k ? [
      [cylinder, skinColors[shade], [0.11 + 0.065 * k, 0.17, 0.11 + 0.055 * k], [0, 0.585 + 0.1 * k, 0.012]],
      [oval, coat, [0.17 + 0.07 * k, 0.07 + 0.06 * k, 0.17], [-0.15 - 0.03 * k, 0.49 + 0.07 * k, -0.005], 0],
      [oval, coat, [0.17 + 0.07 * k, 0.07 + 0.06 * k, 0.17], [0.15 + 0.03 * k, 0.49 + 0.07 * k, -0.005], 0],
    ] as Piece[] : [],
    // The rounded back of the oldest.
    ...age === 3 ? [[oval, coat, [0.33 + 0.08 * k, 0.27, 0.23 + 0.04 * k], [0, 0.40 + 0.05 * k, -0.13]] as Piece] : [],
  ];
}

function armPieces(shade: number, k: number): Piece[] {
  const coat = departmentColors[shade];
  const skin = skinColors[shade];
  const thick = 1 + 0.55 * k;
  return [
    [oval, coat, [0.123 * thick, 0.256, 0.119 * thick], [0, -0.16, 0]],
    [oval, skin, [0.099 * (1 + 0.2 * k), 0.108, 0.099 * (1 + 0.2 * k)], [0, -0.365, 0.02]],
    ...k ? [
      // Shoulder, upper arm and a forearm with its sleeve rolled up.
      [oval, coat, [0.11 + 0.1 * k, 0.09 + 0.06 * k, 0.11 + 0.08 * k], [0, -0.035, 0]],
      [oval, coat, [0.11 + 0.12 * k, 0.125, 0.11 + 0.11 * k], [0, -0.13, 0.01]],
      [oval, skin, [0.08 + 0.1 * k, 0.115, 0.08 + 0.09 * k], [0, -0.275, 0.014]],
    ] as Piece[] : [],
  ];
}

// From a day on, neighbours differ: a beard for one shade, round glasses and a bun for the next.
function headPieces(shade: number, age: Age): Piece[] {
  const coat = departmentColors[shade];
  const skin = skinColors[shade];
  const locks = hairColors[age];
  const pieces: Piece[] = [
    [oval, locks, [0.34, 0.38, 0.307], [0, 0.29, -0.047]],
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
  ];
  if (!age) return pieces;
  for (const side of [-1, 1]) pieces.push([oval, locks, [0.062, 0.022, 0.024], [side * 0.112, 0.313, 0.292]]);
  if (age === 1) return pieces;
  const long = age === 3;
  if (shade % 2 === 0) {
    pieces.push(
      [oval, locks, long ? [0.215, 0.20, 0.115] : [0.205, 0.105, 0.105], long ? [0, 0.005, 0.225] : [0, 0.075, 0.22]],
      [oval, locks, [0.095, 0.033, 0.036], [-0.066, 0.138, 0.305]],
      [oval, locks, [0.095, 0.033, 0.036], [0.066, 0.138, 0.305]],
    );
  } else {
    for (const side of [-1, 1]) pieces.push([glassRim, spectacles, [0.078, 0.078, 0.078], [side * 0.112, 0.238, 0.32]]);
    pieces.push(
      [box, spectacles, [0.07, 0.014, 0.014], [0, 0.25, 0.325]],
      [oval, locks, long ? [0.225, 0.215, 0.19] : [0.165, 0.155, 0.14], long ? [0, 0.22, -0.40] : [0, 0.24, -0.36]],
    );
  }
  return pieces;
}

export function buildResident(slot: WorkSlot, look: Look = { age: 0 }) {
  const { shade } = slot;
  const role = workRole(slot.kind, slot.seat);
  const chore = hasToolLoop(role) ? role : undefined;
  const group = new T.Group();
  const contact = buildContact(group);
  const root = joint(group, 0, forestFloor, 0);
  const upper = joint(root, 0, hips, 0);
  const head = joint(upper, 0, 0.59, 0);
  let worn = "";
  // How much muscle they show.
  let k = 0;
  let body: T.Mesh[] = [];
  const crownHeight = 0.70;
  const crown = joint(head, 0, crownHeight, 0);
  const feet = joint(group, 0, forestFloor + 0.03, 0);
  const left = joint(upper, -shoulders.x, shoulders.y, shoulders.z);
  const right = joint(upper, shoulders.x, shoulders.y, shoulders.z);
  let cover: ReturnType<typeof rainGear> | undefined;
  let scarf: T.Mesh | undefined;
  const legs = buildLegs(root);
  // Changes the body where it is. The joints keep their pose, so whoever works goes on.
  const wear = ({ age, strength = 0 }: Look) => {
    if (`${age} ${strength}` === worn) return false;
    worn = `${age} ${strength}`;
    k = muscle(strength);
    for (const mesh of body) mesh.removeFromParent();
    body = [
      part(upper, `coat${shade} ${strength}${age === 3 ? " stooped" : ""}`, coatPieces(shade, age, k)),
      part(head, `head${shade} ${age}`, headPieces(shade, age)),
      ...[left, right].map((arm) => part(arm, `arm${shade} ${strength}`, armPieces(shade, k))),
    ];
    for (const [side, arm] of [[-1, left], [1, right]] as const) {
      // Broader shoulders are farther from what the hands hold.
      arm.userData.longest = 1.48 + 0.5 * k;
      arm.position.set(side * (shoulders.x + broader.out * k), shoulders.y + broader.up * k, shoulders.z);
    }
    for (const [index, { hip, thigh, boot }] of legs.entries()) {
      hip.position.x = (index ? 1 : -1) * (0.126 + 0.018 * k);
      thigh.removeFromParent();
      boot.removeFromParent();
      legs[index].thigh = part(hip, ...thighPart(k));
      legs[index].boot = part(legs[index].shin, ...bootPart(k));
    }
    // A stoop is in the shape of the body, not in its joints, so that it fits every pose.
    head.position.set(0, (age === 3 ? 0.545 : 0.59) + broader.neck * k, age === 3 ? 0.085 : 0);
    return true;
  };
  wear(look);
  let ripples: T.Mesh | undefined;
  let cup: T.Mesh | undefined, stick: T.Mesh | undefined;
  // What stays level or rests in the pot does not lean with the body.
  const tool = joint(role === "pick" || role === "stir" || chore ? root : upper, 0, 0, 0);
  tool.name = role ?? slot.kind;
  if (role === "split") axe(tool);
  else if (role === "carry") armful(tool);
  else if (role === "pour") wateringCan(tool);
  else if (role === "pick") berryBasket(tool);
  else if (role === "stir") soupLadle(tool);
  else if (chore) part(tool, chore === "sort" ? "stack" : chore, choreTools[chore].pieces);
  const smoke = chore === "smokeHive" ? part(tool, "smoker puff", [
    [oval, 0xd6d8cd, [0.069, 0.062, 0.071], [0, 0, 0]],
    [oval, 0xe9eadb, [0.098, 0.082, 0.092], [0.029, 0.12, 0.072]],
  ]) : undefined;
  if (smoke) smoke.name = "smoker puff";
  const handPiece = chore && craftGrips[chore];
  const craftGrip = handPiece ? joint(tool, 0, 0, 0) : undefined;
  if (craftGrip && handPiece) {
    craftGrip.name = "craft grip";
    part(craftGrip, `${chore} in hand`, handPiece);
  }
  const cropGrip = role === "harvest" ? joint(tool, 0, 0, 0) : undefined;
  const settledCrop = cropGrip ? part(tool, "carrot in trug", [
    [oval, 0xcf7848, [0.041, 0.038, 0.099], [0, 0, 0.009], 0.19],
    [oval, leaves, [0.062, 0.037, 0.051], [0, 0.014, -0.061]],
  ]) : undefined;
  if (settledCrop) {
    settledCrop.name = "carrot in trug";
    settledCrop.position.set(0.15, 0.14, 0.027);
  }
  if (cropGrip) {
    cropGrip.name = "harvest grip";
    part(cropGrip, "picked carrot", [
      [oval, 0xcf7848, [0.053, 0.114, 0.043], [0, -0.073, 0.012], -0.32],
      [oval, leaves, [0.045, 0.062, 0.035], [0, 0.047, 0.025], 0.42],
    ]);
  }
  const blades = role === "prune" ? pruningBlades(tool) : undefined;
  const heldLid = role === "pack" ? joint(tool, 0, 0, 0) : undefined;
  if (heldLid) {
    heldLid.name = "crock lid grip";
    part(heldLid, "crock lid", [
      [cylinder, cloth, [0.163, 0.051, 0.148], [0, 0, 0]],
      [oval, woodHandle, [0.046, 0.037, 0.044], [0.022, 0.033, 0]],
    ]);
  }
  const heldHook = role === "bait" ? joint(tool, 0, 0, 0) : undefined;
  if (heldHook) {
    heldHook.name = "bait hook grip";
    part(heldHook, "bait hook", [
      [campCup, steel, [0.32, 0.40, 0.30], [0, -0.062, 0.022], Math.PI / 2],
      [oval, 0xd48c72, [0.039, 0.056, 0.034], [-0.017, -0.082, 0.021]],
      [box, linen, [0.052, 0.09, 0.024], [0, -0.016, 0.012], -0.32],
    ]);
  }
  const handful = role === "pick" ? part(root, "handful", [
    [oval, berry, [0.055, 0.052, 0.055], [-0.035, 0, 0]],
    [oval, 0xd9605a, [0.052, 0.05, 0.052], [0.04, 0.012, 0.012]],
    [oval, berry, [0.05, 0.05, 0.05], [0.004, 0.044, 0.028]],
    [oval, 0x5f7f4a, [0.055, 0.016, 0.03], [0.01, 0.082, 0]],
  ]) : undefined;
  if (handful) handful.visible = false;
  const herbs = role === "season" ? part(root, "falling herbs", [
    [oval, 0x89a24c, [0.035, 0.026, 0.059], [-0.045, 0.032, 0]],
    [oval, 0xabbd65, [0.038, 0.02, 0.06], [0.008, -0.026, 0.06]],
    [oval, 0xb2a855, [0.03, 0.026, 0.05], [0.056, 0.005, 0.015]],
  ]) : undefined;
  if (herbs) herbs.visible = false;
  const steam = role === "stir" ? new T.InstancedMesh(oval, steamCloud, 3) : undefined;
  const targetDistance = Math.hypot(slot.target.x - slot.worker.x, slot.target.z - slot.worker.z);
  const tackle = role === "cast" ? fishingTackle(root, upper, tool, -0.22) : undefined;
  const handline = role === "handline" ? fishingHandline(root, tool, targetDistance) : undefined;
  const landing = new T.Vector3();
  const drops = role === "pour" || role === "mist" ? wateringDrops(root, role === "pour" ? upper : undefined, tool, landing) : undefined;
  const stem = wateringFlower(slot);
  const stemHeight = patchFlowerHeight(slot.index, stem.stem);
  const droplet = new T.Matrix4();
  if (steam) {
    steam.instanceMatrix.setUsage(T.DynamicDrawUsage);
    steam.frustumCulled = false;
    root.add(steam);
  }
  const turned = new T.Quaternion();
  // The same for a point given from the root, whichever way the body leans.
  const reach = (arm: T.Group, point: T.Vector3) => {
    point.sub(upper.position).applyQuaternion(turned.copy(upper.quaternion).conjugate());
    aim(arm, point.x, point.y, point.z);
  };
  const hold = new T.Vector3();
  const shaft = new T.Vector3();
  const grip = (arm: T.Group, anchor: T.Group | undefined, point: XYZ) => {
    hold.set(...point);
    if (anchor) hold.applyQuaternion(anchor.quaternion).add(anchor.position);
    reach(arm, hold.applyQuaternion(tool.quaternion).add(tool.position));
  };
  const looking = new T.Quaternion();
  const lookAngles = new T.Euler(0, 0, 0, "YXZ");

  return {
    group, crown, feet, wear,
    dress(position: ResidentPosition, rain: number, winter: boolean, resting: boolean, waiting: boolean, now: number, steady: boolean) {
      if (winter) scarf ??= warmScarf(upper);
      else if (scarf) {
        scarf.removeFromParent();
        scarf = undefined;
      }
      scarf?.position.setY(broader.up * k);
      if (!now) return false;
      if (rain > 0) cover ??= rainGear(upper, head, left);
      return cover?.(position, rain, resting, waiting, now, winter || steady) ?? false;
    },
    dispose() {
      tackle?.dispose();
      handline?.dispose();
      drops?.dispose();
      steam?.dispose();
    },
    pose(position: ResidentPosition, time: number, started: number, steady: boolean, waving = false, met?: Glance, round = time) {
      const { x, y, z, face, action, stride = 0, carrying, lift = 0, stoop = 0, seat,
        sit = 0, doze = 0, nod = 0, tilt = 0, gaze = 0, swing = 0, recline = 0 } = position;
      const working = action === "work";
      // A raised hand has nothing over it, not even an answer to the user's own resident.
      const glance = waving ? undefined : met;
      // Whoever swings an axe or pours water stops for as long as they look away.
      const busy = 1 - (glance?.share ?? 0);
      const gathering = handful && working && !waving ? gatheringPose(time - started, slot.index, steady) : undefined;
      const doing = chore && working && !waving ? toolPose(chore, time - started, steady) : undefined;
      const crouch = doing?.[4] ?? gathering?.crouch ?? position.crouch ?? 0;
      const underTree = seat === "tree";
      const dipping = seat === "creek";
      const onMat = seat === "mat";
      const atBasketSeat = onMat || seat === "stump";
      const knees = recline ? ease(recline * 2) : 0;
      const leanBack = recline ? ease(recline * 2 - 1) : 0;
      const bentToSit = recline ? crouched(knees) : undefined;
      const sitBack = (bentToSit?.back ?? 0) * (1 - leanBack);
      const sitDrop = bentToSit ? T.MathUtils.lerp(bentToSit.drop, 0.56, leanBack) : 0;
      // Weight goes forward over the feet halfway down to a seat.
      const tip = Math.sin(sit * Math.PI) * 0.42;
      const sitting = crouched(crouch);
      const { bent, folded } = sitting;
      // The legs are longer only as far as they stand. A seat and the ground under it stay where they are.
      const stretch = 1 + broader.legs * k * (1 - Math.max(sit, knees));
      const raise = legLength * (stretch - 1);
      const back = sitting.back * stretch;
      const drop = sitting.drop * stretch;
      // What the upper body holds stays where the work is, however tall they are.
      upper.position.y = hips + raise;
      for (const { hip, shin, thigh, boot } of legs) {
        hip.position.y = 0.68 + raise;
        shin.position.y = -thighLength * stretch;
        thigh.scale.y = boot.scale.y = stretch;
      }
      let sway = 0;

      contact.position.set(x, forestFloor + Math.max(0, y) + 0.035, z);
      root.position.set(x - Math.sin(face) * (back + sitBack),
        forestFloor + y + Math.abs(stride) * 0.088 - stoop * 0.094 - drop - sitDrop,
        z - Math.cos(face) * (back + sitBack));
      root.rotation.y = face + (glance ? glance.body * glance.share : 0);
      upper.rotation.set((underTree ? -0.13 : 0.11) * sit + tip + stoop * 0.35, 0, underTree ? 0.07 * sit : 0);
      head.rotation.set((underTree ? 0.13 : 0.09) * sit - tip * 0.5 + stoop * 0.18, underTree && !waving ? -0.19 * sit : 0, 0);
      const lookDown = waving ? 0 : tilt;
      // Someone who sits bows with the head. Whoever looks around lifts it.
      upper.rotation.x += lookDown * 0.11 + crouch * 0.31 + nod * (0.36 - sit * 0.24) - doze * 0.05;
      head.rotation.x += lookDown * 0.29 - crouch * 0.12 + nod * 0.30 + doze * 0.34 - Math.abs(gaze) * sit * 0.14;
      head.rotation.y += gaze * 0.95;
      head.rotation.z = doze * -0.16;
      left.scale.y = right.scale.y = 1;
      left.rotation.set(T.MathUtils.lerp(stride, underTree ? -0.36 : -0.60, sit), 0, -0.11);
      right.rotation.set(T.MathUtils.lerp(-stride, underTree ? -0.22 : -0.65, sit), 0, 0.11);
      if (cup) cup.visible = false;
      if (stick) stick.visible = false;
      // Both hands cradle a cup. Only the tip of the twig reaches over the stones.
      if (position.snack && !waving) {
        const lift = (position.sip ?? 0) * busy;
        if (position.snack === "tea") {
          cup ??= part(upper, "enamel mug", teaCup);
          cup.visible = true;
          const height = 0.28 + lift * 0.33 + broader.neck * k * lift;
          cup.position.set(0, height, 0.415);
          cup.rotation.x = -0.12 - lift * 0.35;
          aim(left, -0.156, height - 0.03, 0.40);
          aim(right, 0.18, height, 0.41);
          head.rotation.x += lift * 0.11;
        } else {
          stick ??= part(upper, "toasting twig", toastStick);
          stick.visible = true;
          stick.position.set(0.21, 0.30 + lift * 0.12, 0.42);
          stick.rotation.set(-0.47 - lift * 0.22, -0.19, 0);
          aim(right, stick.position.x, stick.position.y, stick.position.z);
          left.rotation.x = -0.96;
          head.rotation.x -= lift * 0.16;
        }
      }
      if (recline) {
        upper.rotation.x += 0.31 * knees - 1.65 * leanBack;
        head.rotation.x += 0.17 * leanBack;
        left.rotation.set((0.94 - leanBack * 0.52) * knees, 0, -0.49 * knees);
        right.rotation.set((0.89 - leanBack * 0.77) * knees, 0, 0.61 * knees);
      }
      if (dipping) {
        upper.rotation.x += sit * 0.11;
        head.rotation.x += sit * 0.24;
        left.rotation.x += sit * 0.95;
        right.rotation.x += sit * 0.91;
      }
      const soaking = dipping && sit > 0.80;
      if (soaking) {
        ripples ??= part(group, "foot ripples", [
          [footRing, 0x91bcb3, [0.29, 1, 0.17], [0, 0, 0]],
          [footRing, 0x80ada4, [0.39, 1, 0.22], [-0.013, 0, 0.043]],
        ]);
        const size = ease((sit - 0.80) / 0.20);
        ripples.position.set(x + Math.sin(face) * 0.54, forestFloor + 0.042, z + Math.cos(face) * 0.54);
        ripples.scale.set(size, 1, size);
      }
      if (ripples) ripples.visible = soaking;
      if (crouch) {
        // One hand on the knee, the one that can be seen out to a flower.
        const [out, knee] = Math.sin(face) < 0 ? [left, right] : [right, left];
        knee.rotation.x = -0.75 * crouch;
        out.rotation.x = -(1.30 + gaze * 0.2) * crouch;
        out.scale.y = 1 + 0.30 * crouch;
      }
      tool.visible = working && !waving && (role !== "carry" || !!carrying);
      if (tool.visible) tackle?.pose(fishingPose(time - started, slot.index, steady), targetDistance, time - started,
        { x: 0.15, y: -raise, z: 0.29 });
      else tackle?.hide();
      if (!tool.visible) handline?.hide();
      drops?.hide();
      if (steam) steam.visible = false;
      if (handful) handful.visible = !!gathering?.berries;
      if (herbs) herbs.visible = false;
      if (tool.visible) {
        if (chore && doing) {
          const [x, y, forward, lean, , pitch, roll, detail] = doing;
          const { hands } = choreTools[chore];
          upper.rotation.set(lean, 0, roll * 0.1);
          const sip = chore === "taste" ? (y - 0.96) * 0.68 : 0;
          head.rotation.set(lean * 0.5 + crouch * 0.18 - sip, 0, 0);
          tool.position.set(x, y + drop - (atBasketSeat ? position.y : 0), forward + back);
          tool.rotation.set(pitch, 0, roll);
          if (cropGrip) {
            const toBed = Math.max(0, 1 - Math.abs(detail - 1));
            cropGrip.position.set(0.26 - toBed * 0.135, 0.04 - toBed * 0.025, toBed * 0.185);
            cropGrip.visible = detail >= 1 && detail < 2;
          }
          if (settledCrop) {
            settledCrop.visible = detail >= 2 && detail < 4;
            settledCrop.scale.setScalar(Math.min(1, (4 - detail) / 0.49));
          }
          if (blades) {
            const open = 0.25 + detail * 0.37;
            blades[0].rotation.y = open;
            blades[1].rotation.y = -open;
          }
          if (heldLid) {
            heldLid.position.set(detail * 0.185, 0.146 + detail * 0.075, 0.014 - detail * 0.05);
            heldLid.rotation.z = detail * -0.65;
          }
          if (heldHook) {
            heldHook.position.set(-0.009 + detail * 0.225, 0.13 + detail * 0.17, 0.045 - detail * 0.03);
            heldHook.rotation.z = detail * -0.45;
          }
          if (smoke) {
            // The puff shares the bellows stroke and disappears before the long hold.
            smoke.visible = detail > 0 && detail < 2;
            smoke.position.set(0, 0.32 + detail * 0.12, 0.16 + detail * 0.16);
            smoke.scale.setScalar(Math.min(detail, 2 - detail));
          }
          if (craftGrip && chore === "jarHoney") {
            craftGrip.position.set(0.23, 0.14 + detail * 0.205, 0);
            craftGrip.rotation.z = 0.25 - detail * 0.14;
          } else if (craftGrip && chore === "brushBees") {
            craftGrip.position.set(0.23 - 0.10 * detail, 0.18 - detail * 0.24, 0.074);
          } else if (craftGrip && chore === "shapeClay") {
            craftGrip.position.set(0.24 - detail * 0.053, 0.135 * detail, 0);
          } else if (craftGrip && chore === "paintPot") {
            craftGrip.position.set(0.28 - detail * 0.12, 0.048 - detail * 0.058, 0.14 + detail * 0.039);
            craftGrip.rotation.z = 0.4 - detail * 0.37;
          } else if (craftGrip) {
            const drawIn = Math.min(1, detail);
            const dropCap = Math.max(0, detail - 1);
            craftGrip.position.set(0.24 - 0.03 * drawIn - 0.15 * dropCap, 0.11 - 0.06 * drawIn - 0.10 * dropCap, 0.12 - 0.06 * drawIn);
            craftGrip.rotation.z = (1 - drawIn) * 0.43;
            craftGrip.visible = chore !== "pickCaps" || carryingCap(time - started, steady);
          }
          grip(left, blades?.[0], hands[0]);
          grip(right, blades?.[1] ?? cropGrip ?? heldLid ?? heldHook ?? craftGrip, hands[1]);
          if (chore === "mist" && !steady) {
            landing.set(x * 1.5, 0.71 + drop, targetDistance + back);
            drops?.pose(detail, time - started);
          }
          handline?.pose(back, drop);
          if (chore === "tend") sway = steady ? 0 : 0.7 * (forward - 0.34);
          if (herbs && !steady) {
            const fall = fallingHerbs(time - started);
            if (fall !== undefined) {
              herbs.visible = true;
              herbs.position.set(x, 1.09 - fall ** 1.5 * 0.32, 0.76 + fall * 0.23);
              herbs.rotation.z = fall * 2.8;
            }
          }
        } else if (role === "split") {
          const lift = (steady ? 0.18 : chopLift(time - started, slot.index)) * busy;
          upper.rotation.x = 0.20 - 0.29 * lift;
          head.rotation.x = 0.16 - 0.17 * lift;
          tool.position.set(0.01, 0.16 + 0.59 * lift - raise, 0.42 - 0.36 * lift);
          tool.rotation.x = 1.44 - 2.07 * lift;
          aim(left, tool.position.x - 0.049, tool.position.y, tool.position.z + 0.024);
          aim(right, tool.position.x + 0.056, tool.position.y + 0.066 * lift, tool.position.z);
        } else if (role === "carry") {
          tool.position.set(0, 0.03 + lift * 0.19 - raise, 0.35 - lift * 0.04 + 0.04 * k);
          tool.rotation.set(0.12 * (1 - lift), 0, stride * 0.06);
          aim(left, -0.24, tool.position.y - 0.075, tool.position.z + 0.03);
          aim(right, 0.24, tool.position.y - 0.075, tool.position.z + 0.03);
        } else if (gathering) {
          // The arm that faces the user picks, and the basket hangs from the other one.
          const near = Math.sin(face) < 0 ? 1 : -1;
          const { hand, basket, lean, shake, look } = gathering;
          const from = (point: T.Vector3, { x, y, z }: Reach) => point.set(near * x, y + drop, z + back);
          sway = shake;
          upper.rotation.set(lean, 0, 0);
          head.rotation.set(look - lean * 0.35, 0, 0);
          tool.position.copy(from(hold, basket));
          reach(near > 0 ? left : right, hold);
          handful!.position.copy(from(hold, hand));
          reach(near > 0 ? right : left, hold);
        } else if (steam) {
          const { end, hold: { x, y, z }, lean, roll, look } = stirringPose(time - started, round, slot.index, face, steady);
          upper.rotation.set(lean, 0, roll);
          head.rotation.set(look - lean, 0, 0);
          tool.position.set(end.x, end.y, targetDistance + end.z);
          shaft.set(x, y, z).sub(tool.position).normalize();
          tool.quaternion.setFromUnitVectors(up, shaft);
          reach(left, hold.set(x, y, z));
          reach(right, hold.set(x, y, z).addScaledVector(shaft, -ladle.hands));
          if (!steady) {
            // The flames lick and the pot steams while somebody stirs.
            sway = Math.sin(time * 6.1 + slot.index) * 0.13 + Math.sin(time * 9.7) * 0.07;
            steam.visible = true;
            for (let index = 0; index < steam.count; index++) {
              const rise = (time * 0.31 + index / steam.count + slot.index * 0.21) % 1;
              const size = 0.23 * Math.sqrt(rise) * (1 - ease((rise - 0.55) / 0.45));
              droplet.makeScale(size, size * 0.9, size);
              droplet.setPosition(Math.sin(rise * 5 + index * 2.1) * 0.09, potRing.height + 0.08 + rise * 1.6, targetDistance - 0.22);
              steam.setMatrixAt(index, droplet);
            }
            steam.instanceMatrix.needsUpdate = true;
          }
        } else if (tackle) {
          head.rotation.x = 0.13 - upper.rotation.x * 0.50;
          const { support, hold } = tackle;
          aim(left, support.x, support.y, support.z);
          aim(right, hold.x, hold.y, hold.z);
        } else if (drops) {
          const watering = wateringPose(time - started, slot.index, steady);
          const [pour, flow] = [watering.pour * busy, watering.flow * busy];
          sway = watering.sway * busy;
          pourPose(upper, tool, pour, { y: 0.16 - raise, z: 0.34 });
          head.rotation.x = 0.23 * pour;
          aim(right, tool.position.x, tool.position.y, tool.position.z);
          aim(left, -0.14, tool.position.y - 0.08, tool.position.z + 0.04);
          const dx = stem.x - slot.worker.x;
          const dz = stem.stemZ - slot.worker.z;
          landing.set(dx * Math.cos(face) - dz * Math.sin(face), stemHeight,
            dx * Math.sin(face) + dz * Math.cos(face));
          drops.pose(flow, time);
        }
      }
      crown.position.set(0, crownHeight, 0);
      if (glance) {
        // The bubble hangs from the crown and is read meanwhile, so it does not nod along.
        crown.position.applyQuaternion(head.quaternion);
        // Given from the feet, so that the head is level whichever way the body leans.
        looking.setFromEuler(lookAngles.set(glance.nod, glance.head, 0));
        head.quaternion.slerp(looking.premultiply(turned.copy(upper.quaternion).conjugate()), glance.share);
        crown.position.applyQuaternion(turned.copy(head.quaternion).conjugate());
      }
      if (waving || position.greeting) {
        // Also on the way back to work, so nobody has to arrive before they are noticed.
        const raised = atBasketSeat ? ease((1 - sit - 0.62) / 0.38) : 1;
        const wave = 2.5 + (steady ? 0 : waveSwing(time, slot.index) * 0.42);
        right.rotation.set(right.rotation.x * (1 - raised), 0, T.MathUtils.lerp(right.rotation.z, wave, raised));
        right.scale.y = T.MathUtils.lerp(right.scale.y, 1.4, raised);
        if (waving) head.rotation.y = 0;
      }
      let sole = atBasketSeat ? -Infinity : 0;
      legs.forEach(({ hip, shin }, index) => {
        const step = index ? stride : -stride;
        const hipAngle = onMat ? -1.78 : underTree ? -1.69 : dipping ? -1.54 : -1.48;
        const shinAngle = onMat ? 0.49 + index * 0.14 : underTree ? 1.27 + index * 0.10 : dipping ? 0.98 + index * 0.10 : 1.42;
        hip.rotation.x = T.MathUtils.lerp(step - stoop * 0.47, hipAngle, sit) - bent;
        shin.rotation.x = T.MathUtils.lerp(Math.max(0, -step) * 0.70 + stoop * 0.74, shinAngle, sit) +
          folded + swing * (index ? 0.38 : -0.38);
        hip.rotation.y = onMat ? (index ? 0.48 : -0.48) * sit : 0;
        hip.rotation.z = onMat ? (index ? 0.16 : -0.16) * sit : 0;
        if (bentToSit) {
          hip.rotation.x = T.MathUtils.lerp(-bentToSit.bent, index ? -1.91 : -1.68, leanBack);
          shin.rotation.x = T.MathUtils.lerp(bentToSit.folded, index ? 0.75 : 0.28, leanBack);
        }
        if (bentToSit || atBasketSeat) {
          const bootAngle = hip.rotation.x + shin.rotation.x;
          const reach = Math.sin(bootAngle) * (bootAngle > 0 ? 0.216 : -0.096);
          // The heel or toe supports the descent as the knees fold.
          sole = Math.max(sole, (thighLength * Math.cos(hip.rotation.x) + 0.375 * Math.cos(bootAngle)) * stretch + reach - hip.position.y);
        }
      });
      if (bentToSit || atBasketSeat) root.position.y = Math.max(root.position.y, forestFloor + (onMat ? 0.032 : 0.02) + sole);
      const toes = 0.38 * sit + 0.46 * knees;
      feet.position.set(x + Math.sin(face) * toes, forestFloor + y + 0.03 + 0.275 * sit, z + Math.cos(face) * toes);
      return sway;
    },
  };
}
