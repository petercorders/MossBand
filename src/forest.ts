import * as T from "three";
import {
  benchSpot, commonsSign, departmentColors, gardenSpot, restSeats, trailZ, type RoomSlot,
} from "./commons";

export const box = new T.BoxGeometry();
export const oval = new T.SphereGeometry(1, 8, 5);
export const cylinder = new T.CylinderGeometry(1, 1, 1, 8);
const ground = new T.PlaneGeometry();
const stone = new T.DodecahedronGeometry();
const pineTier = new T.CylinderGeometry(0.06, 1, 1, 7);

export const forestFloor = -0.54;

export function matte(color: number) {
  return new T.MeshStandardMaterial({ color, roughness: 0.93, flatShading: true });
}

type XYZ = [number, number, number];

export function piece(
  parent: T.Group, geometry: T.BufferGeometry, material: T.Material,
  size: XYZ, position: XYZ, castShadow = true,
) {
  const mesh = new T.Mesh(geometry, material);
  mesh.scale.set(...size);
  mesh.position.set(...position);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = material instanceof T.MeshStandardMaterial;
  parent.add(mesh);
  return mesh;
}

const bark = matte(0x5b4332);
const endgrain = matte(0xb38356);
const timber = matte(0x916447);
const wood = matte(0xc69361);
const roof = [matte(0x4c6755), matte(0x5d7960), matte(0x688362)];
const fir = [matte(0x254d42), matte(0x326251), matte(0x497957), matte(0x60865b)];
const aspen = [matte(0x778f54), matte(0x98a455), matte(0xb2ac5c)];
const birch = matte(0xcdbb90);
const shrubs = [matte(0x527048), matte(0x789052), matte(0x8e9d5b)];
const rocks = [matte(0x817e6e), matte(0x9b9682), matte(0xb1a386)];
const mulch = matte(0x66513b);
const soil = matte(0x594332);
const trail = matte(0xc4a475);
const clearingEdge = matte(0x9da56d);
const clearingGround = matte(0xbca87a);
const workGround = matte(0xa59565);
const textiles = departmentColors.map(matte);
const blooms = [matte(0xe8818c), matte(0xedb553), matte(0xf4dfaa), matte(0xbdb5e5)];
const pistil = matte(0xe8aa54);
const clearingShape = new T.CircleGeometry(1, 56).rotateX(-Math.PI / 2);
const edgePoints = clearingShape.getAttribute("position");
for (let index = 1; index < edgePoints.count; index++) {
  const angle = index * Math.PI / 28;
  const edge = 1 + 0.057 * Math.sin(angle * 3) + 0.028 * Math.cos(angle * 7);
  edgePoints.setXYZ(index, edgePoints.getX(index) * edge, 0, edgePoints.getZ(index) * edge);
}

function random(seed: number) {
  const value = Math.sin(seed * 27.183 + 16) * 43758.5453;
  return value - Math.floor(value);
}

const groundTexture = (() => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 512;
  const ink = canvas.getContext("2d")!;
  ink.fillStyle = "#7e985f";
  ink.fillRect(0, 0, 512, 512);
  for (let index = 0; index < 240; index++) {
    const x = 512 * random(index * 9);
    const y = 512 * random(index * 9 + 1);
    const radius = 18 + 51 * random(index * 9 + 2);
    const wash = ink.createRadialGradient(x, y, 0, x, y, radius);
    wash.addColorStop(0, index % 3 ? "#c8bb7330" : "#325d4e48");
    wash.addColorStop(1, "#667d5c00");
    ink.fillStyle = wash;
    ink.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }
  for (let index = 0; index < 6500; index++) {
    ink.fillStyle = index % 3 ? "#ffe4a426" : "#2744372f";
    ink.fillRect(512 * random(index * 2), 512 * random(index * 2 + 1), 1, 1 + index % 4);
  }
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.wrapS = T.MirroredRepeatWrapping;
  map.wrapT = T.MirroredRepeatWrapping;
  map.anisotropy = 4;
  return map;
})();

export function buildMeadow() {
  const group = new T.Group();
  const material = new T.MeshStandardMaterial({ map: groundTexture, roughness: 1 });
  const grass = piece(group, ground, material, [44, 36, 1], [0, forestFloor, 0], false);
  grass.rotation.x = -Math.PI / 2;
  return {
    group,
    resize(width: number, depth: number) {
      grass.scale.set(width, depth, 1);
      groundTexture.repeat.set(width / 44, depth / 36);
    },
  };
}

function pine(parent: T.Group, x: number, z: number, scale: number, seed: number) {
  const base = forestFloor;
  const turn = random(seed) * Math.PI;
  piece(parent, cylinder, bark, [0.14 * scale, 1.5 * scale, 0.14 * scale], [x, base + 0.76 * scale, z]);
  for (let tier = 0; tier < 4; tier++) {
    const width = (1.21 - tier * 0.245) * scale;
    const height = (1.31 - tier * 0.085) * scale;
    const lean = (random(seed + tier + 1) - 0.5) * scale * 0.19;
    piece(parent, pineTier, fir[tier], [width, height, width * 0.91],
      [x + lean, base + (1.22 + tier * 0.52) * scale, z], true).rotation.y = turn + tier * 0.31;
  }
}

function groveTree(parent: T.Group, x: number, z: number, scale: number, seed: number) {
  const base = forestFloor;
  piece(parent, cylinder, birch, [0.14 * scale, 2.58 * scale, 0.14 * scale],
    [x, base + 1.29 * scale, z]).rotation.z = -0.08;
  for (const fork of [-1, 1]) {
    piece(parent, cylinder, birch, [0.091 * scale, 1.27 * scale, 0.091 * scale],
      [x + fork * 0.30 * scale, base + 1.80 * scale, z]).rotation.z = -fork * 0.57;
  }
  for (let lobe = 0; lobe < 6; lobe++) {
    const angle = lobe * Math.PI * 0.4 + seed;
    const spread = lobe === 5 ? 0 : 0.67 * scale;
    const height = (lobe === 5 ? 3.11 : 2.60 + 0.26 * random(seed + lobe)) * scale;
    piece(parent, stone, aspen[lobe % 3], [0.84 * scale, 0.88 * scale, 0.82 * scale],
      [x + Math.cos(angle) * spread, base + height, z + Math.sin(angle) * spread])
      .rotation.y = angle;
  }
}

function fern(parent: T.Group, x: number, z: number, size: number, seed: number) {
  for (let leaf = 0; leaf < 5; leaf++) {
    const angle = seed + leaf * Math.PI * 0.4;
    const blade = piece(parent, oval, shrubs[leaf % 3], [0.10 * size, 0.052 * size, 0.34 * size],
      [x + Math.sin(angle) * size * 0.22, forestFloor + 0.19 * size, z + Math.cos(angle) * size * 0.22], false);
    blade.rotation.set(-0.42, angle, 0, "YXZ");
  }
}

function flower(parent: T.Group, x: number, y: number, z: number, size: number, kind: number) {
  piece(parent, cylinder, shrubs[0], [0.023, y - forestFloor, 0.025], [x, (y + forestFloor) / 2, z], false);
  piece(parent, oval, shrubs[1], [size * 0.8, size * 0.19, size * 0.33], [x + size * 0.3, y - 0.13, z], false);
  for (let petal = 0; petal < 5; petal++) {
    const angle = petal * Math.PI * 0.4;
    const tip = piece(parent, oval, blooms[kind], [size * 0.41, size * 0.23, size * 0.60],
      [x + Math.sin(angle) * size * 0.59, y, z + Math.cos(angle) * size * 0.59], false);
    tip.rotation.y = angle;
  }
  piece(parent, oval, pistil, [size * 0.38, size * 0.23, size * 0.38], [x, y + 0.021, z], false);
}

function garden(parent: T.Group) {
  const { x, z } = gardenSpot;
  piece(parent, stone, soil, [1.13, 0.20, 0.68], [x, forestFloor + 0.026, z], false);
  for (const side of [-1, 1]) {
    piece(parent, box, timber, [1.78, 0.18, 0.13], [x, forestFloor + 0.09, z + side * 0.55]).rotation.y = side * 0.04;
    piece(parent, box, timber, [0.13, 0.18, 1.02], [x + side * 0.88, forestFloor + 0.09, z]);
  }
  for (let index = 0; index < 12; index++) {
    const px = x + (index % 6 - 2.5) * 0.27 + 0.10 * random(index);
    const pz = z + (index < 6 ? -0.23 : 0.25) + 0.09 * random(-index);
    flower(parent, px, forestFloor + 0.37 + random(index * 4) * 0.24, pz,
      0.105 + random(-index * 6) * 0.04, index % blooms.length);
  }
}

function shelter(parent: T.Group) {
  const { x, z } = benchSpot;
  const y = forestFloor;
  const roofZ = z - 0.90;
  for (const side of [-1, 1]) {
    for (const post of [-0.63, 0.63]) {
      piece(parent, cylinder, timber, [0.09, 2.25, 0.09], [x + side * 1.09, y + 1.13, roofZ + post]);
      piece(parent, stone, rocks[0], [0.23, 0.13, 0.23], [x + side * 1.09, y + 0.08, roofZ + post]);
    }
    piece(parent, box, timber, [2.48, 0.15, 0.15], [x, y + 2.19, roofZ + side * 0.65]);
    const rafter = piece(parent, box, timber, [2.58, 0.16, 0.88], [x, y + 2.42, roofZ + side * 0.39]);
    rafter.rotation.x = side * 0.45;
    for (let tile = 0; tile < 9; tile++) {
      const shingle = piece(parent, box, roof[tile % 3], [0.287, 0.11, 0.94],
        [x + (tile - 4) * 0.28, y + 2.51 + (tile % 2) * 0.033, roofZ + side * 0.40]);
      shingle.rotation.x = rafter.rotation.x;
    }
    piece(parent, box, timber, [0.16, 0.43, 0.43], [x + side * 0.77, y + 0.22, z - 0.08]);
  }
  piece(parent, box, endgrain, [2.66, 0.10, 0.15], [x, y + 2.72, roofZ]);
  for (const slat of [-1, 0, 1]) {
    piece(parent, box, wood, [2.03, 0.10, 0.22], [x, y + benchSpot.height - 0.05, z + slat * 0.23]);
  }
  const lanternX = x - 0.75;
  piece(parent, cylinder, endgrain, [0.026, 0.28, 0.026], [lanternX, y + 2.03, roofZ + 0.60]);
  piece(parent, cylinder, blooms[2], [0.11, 0.23, 0.11], [lanternX, y + 1.82, roofZ + 0.60]);
  for (const height of [1.68, 1.97]) {
    piece(parent, cylinder, endgrain, [0.15, 0.065, 0.15], [lanternX, y + height, roofZ + 0.60]);
  }
}

export function signPosition(slot: RoomSlot): XYZ {
  return [slot.x - 0.10, 0.87, slot.z - 0.89];
}

function signPost(parent: T.Group, [x, y, z]: readonly [number, number, number], material: T.Material) {
  piece(parent, box, timber, [0.12, y - forestFloor, 0.12], [x, (y + forestFloor) / 2, z]);
  piece(parent, box, material, [0.56, 0.17, 0.15], [x, y - 0.16, z]);
  piece(parent, stone, mulch, [0.27, 0.03, 0.22], [x, forestFloor + 0.006, z], false);
}

export function buildCommons(parent: T.Group) {
  piece(parent, clearingShape, clearingEdge, [7.01, 1, 4.57], [0, forestFloor + 0.007, 1.41], false);
  piece(parent, clearingShape, clearingGround, [6.44, 1, 4.10], [0, forestFloor + 0.009, 1.42], false);
  garden(parent);
  shelter(parent);
  signPost(parent, commonsSign, endgrain);
  const openBench = restSeats.slice(2);
  piece(parent, box, wood, [2.05, 0.13, 0.52], [-0.04, forestFloor + benchSpot.height - 0.065, openBench[0].z]);
  for (const seat of openBench) {
    piece(parent, cylinder, bark, [0.21, 0.40, 0.21], [seat.x, forestFloor + 0.20, seat.z]);
  }
  // Fragments of stone mark the edge of the clearing, leaving the approaches open.
  for (let index = 0; index < 23; index++) {
    const angle = 0.61 + index * 0.225;
    const x = Math.cos(angle) * (6.40 + random(index) * 0.45);
    const z = 1.43 + Math.sin(angle) * 4.07;
    if (Math.abs(z - trailZ(x)) < 1.05) continue;
    const size = 0.10 + random(index * 4) * 0.15;
    piece(parent, stone, rocks[index % 3], [size, size * 0.37, size * 0.76],
      [x, forestFloor + 0.053, z], false).rotation.y = angle;
  }
}

export function buildWorkArea(parent: T.Group, slot: RoomSlot) {
  const { x, z, index, shared } = slot;
  const accent = textiles[index % textiles.length];
  const groundY = forestFloor;
  const tableZ = z - 0.37;
  const narrow = index % 2 === 0;
  signPost(parent, signPosition(slot), accent);
  piece(parent, clearingShape, workGround, [1.75, 1, 1.10], [x, groundY + 0.012, z], false);
  piece(parent, box, wood, [narrow ? 1.70 : 1.99, 0.12, 0.73], [x, groundY + 0.84, tableZ]);
  for (const side of [-1, 1]) {
    piece(parent, box, timber, [0.16, 0.77, narrow ? 0.17 : 0.60],
      [x + side * 0.66, groundY + 0.39, tableZ]);
  }
  piece(parent, box, accent, [0.58, 0.041, 0.51], [x - 0.27, groundY + 0.92, tableZ + 0.06]).rotation.y = -0.14;
  if (narrow) {
    piece(parent, box, blooms[2], [0.40, 0.033, 0.27], [x - 0.18, groundY + 0.95, tableZ + 0.03]).rotation.y = 0.19;
    piece(parent, cylinder, bark, [0.23, 0.43, 0.23], [x + 0.30, groundY + 0.22, z + 0.56]);
  } else {
    for (const [side, book] of [wood, accent, blooms[2]].entries()) {
      piece(parent, box, book, [0.12, 0.30 + side * 0.04, 0.30], [x + 0.38 + side * 0.12, groundY + 1.04, tableZ - 0.13]);
    }
    piece(parent, box, timber, [0.70, 0.39, 0.38], [x + 0.46, groundY + 0.20, z + 0.59]);
  }
  if (!shared) {
    piece(parent, cylinder, bark, [0.27, 0.46, 0.27], [x - 1.12, groundY + 0.23, z + 0.66]);
    piece(parent, cylinder, timber, [0.23, 0.25, 0.23], [x + 1.15, groundY + 0.125, z - 0.26]);
    flower(parent, x + 1.15, groundY + 0.58, z - 0.26, 0.129, index % blooms.length);
  }
  // Stepping stones open toward the common path.
  const edgeX = shared && z < -3 ? x * 0.70 : x;
  for (let step = 1; step <= 4; step++) {
    const fraction = step / 5;
    const px = T.MathUtils.lerp(x + (narrow ? 0.12 : -0.12), edgeX, fraction);
    const pz = T.MathUtils.lerp(z + 1.0, z < -3 ? -2.45 : trailZ(slot.origin + edgeX) - 0.43, fraction);
    piece(parent, stone, rocks[step % 3], [0.23 + step * 0.024, 0.036, 0.22],
      [px, groundY + 0.029, pz], false).rotation.y = random(index + step) * 2.2;
  }
}

export function buildForestEdge(parent: T.Group, origin: number, start: number, end: number) {
  for (let index = Math.ceil(start / 1.88); index * 1.88 < end; index++) {
    const seed = index * 11;
    const x = index * 1.88 - origin;
    const z = -8.05 - random(seed) * 2.6;
    const scale = 0.95 + random(seed + 2) * 0.71;
    if (index % 4 === 0) groveTree(parent, x, z, scale, seed);
    else pine(parent, x, z, scale, seed);
    if (index % 3 === 1) groveTree(parent, x + 0.6, 7.7 + random(seed + 1) * 1.2, scale * 0.68, seed + 5);
  }
  if (origin === 0) {
    pine(parent, -10.82, -2.45, 1.21, 34);
    groveTree(parent, -11.52, 1.05, 1.12, 14);
    pine(parent, -8.65, 6.17, 1.10, 72);
    groveTree(parent, 8.18, 6.68, 0.99, 59);
  }

  for (let index = Math.ceil(start / 0.61); index * 0.61 < end; index++) {
    const tuft = index * 9;
    const px = index * 0.61 - origin;
    const pz = index % 3 ? -6.81 - random(tuft + 1) * 3.90 : 6.0 + random(tuft + 1) * 2.9;
    fern(parent, px, pz, 0.50 + random(tuft + 2) * 0.60, tuft);
    if (index % 4 === 0) {
      piece(parent, stone, rocks[index % 3], [0.31, 0.21, 0.23], [px + 0.37, forestFloor + 0.10, pz])
        .rotation.y = random(tuft + 3) * 3;
    }
    if (index % 2 === 0) {
      const pz = 6.08 + random(tuft + 3) * 0.50;
      flower(parent, px + 0.16, forestFloor + 0.18 + random(tuft + 1) * 0.23, pz, 0.074, Math.abs(index % 4));
    }
  }
}

function ribbon(
  parent: T.Group, material: T.Material, steps: number,
  edge: (fraction: number, side: number) => number[],
) {
  const coords: number[] = [];
  for (let index = 0; index < steps; index++) {
    const t = index / steps;
    const next = (index + 1) / steps;
    const a = edge(t, -1), b = edge(t, 1), c = edge(next, -1), d = edge(next, 1);
    coords.push(...a, ...b, ...c, ...b, ...d, ...c);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position", new T.Float32BufferAttribute(coords, 3));
  geometry.computeVertexNormals();
  piece(parent, geometry, material, [1, 1, 1], [0, 0, 0], false);
  return geometry;
}

export function buildForestTrail(
  parent: T.Group, origin: number, start: number, end: number, first: boolean, last: boolean,
) {
  // Sample the same centerline and width from both sides of every chunk seam.
  return ribbon(parent, trail, Math.ceil((end - start) / 0.17), (fraction, side) => {
    const x = T.MathUtils.lerp(start, end, fraction);
    const fromEnd = Math.min(first ? x - start : 1, last ? end - x : 1);
    const taper = Math.sqrt(T.MathUtils.clamp(fromEnd / 0.58, 0, 1));
    const width = (0.64 + 0.068 * Math.sin(x * 3.18)) * taper;
    return [x - origin, forestFloor + 0.016, trailZ(x) + side * width];
  });
}

export function trailPebbles(parent: T.Group, origin: number, start: number, end: number) {
  for (let index = Math.ceil(start / 0.29); index * 0.29 < end; index++) {
    const x = index * 0.29;
    const width = random(index) * 0.13 + 0.035;
    const z = trailZ(x) + (random(index * 2 + 1) - 0.5) * 1.25;
    piece(parent, stone, rocks[Math.abs(index % 3)], [width, 0.023, width * 0.68],
      [x - origin, forestFloor + 0.024, z], false).rotation.y = index * 1.52;
  }
}

// Each parcel chunk shares draw calls across repeated scenery.
export function batchStatic(source: T.Group) {
  const batches = new Map<string, T.Mesh[]>();
  source.updateMatrixWorld(true);
  source.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    const key = [object.geometry.id, object.material.id, object.castShadow, object.receiveShadow].join("/");
    const batch = batches.get(key);
    if (batch) batch.push(object);
    else batches.set(key, [object]);
  });
  const result = new T.Group();
  for (const batch of batches.values()) {
    const first = batch[0];
    const copies = new T.InstancedMesh(first.geometry, first.material, batch.length);
    copies.castShadow = first.castShadow;
    copies.receiveShadow = first.receiveShadow;
    batch.forEach((object, index) => copies.setMatrixAt(index, object.matrixWorld));
    result.add(copies);
  }
  return result;
}
