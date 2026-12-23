import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

export const box = new T.BoxGeometry();
export const rounded = new RoundedBoxGeometry(1, 1, 1, 2, 0.15);
export const oval = new T.SphereGeometry(1, 12, 8);
const cylinder = new T.CylinderGeometry(1, 1, 1, 14);
const pot = new T.CylinderGeometry(1, 0.72, 1, 14);
const ground = new T.PlaneGeometry();

export function matte(color: number) {
  return new T.MeshStandardMaterial({ color, roughness: 0.91 });
}

const wood = matte(0xa9673e);
const honey = matte(0xe2a86b);
const blond = matte(0xf4c889);
const earth = matte(0x81523b);
const paving = [matte(0xe5b780), matte(0xf1ca98), matte(0xdca278)];
const terracotta = matte(0xc8774c);
const cream = matte(0xffe4ad);
const greens = [matte(0x6a8541), matte(0x90a246), matte(0xb4b750)];
const sage = matte(0x69826a);
const teal = matte(0x4d7972);
const roof = [matte(0xb7694d), matte(0xcf7e57), matte(0xe49165)];
const petals = [matte(0xffedbe), matte(0xf5c353)];
const flowerCenter = matte(0xd9923a);
const soil = matte(0x66553b);
const rug = matte(0xd7ae69);
const rugEdge = matte(0xbb9254);
const screen = matte(0x384848);
const light = new T.MeshBasicMaterial({ color: 0xffd986 });
const shadowTexture = radialTexture();
const shadow = new T.MeshBasicMaterial({ map: shadowTexture, transparent: true, depthWrite: false, opacity: 0.32 });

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

function radialTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(32, 32, 1, 32, 32, 32);
  gradient.addColorStop(0, "#362b16");
  gradient.addColorStop(1, "#362b1600");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 64, 64);
  return new T.CanvasTexture(canvas);
}

function woodGrain() {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 256;
  const ink = canvas.getContext("2d")!;
  const shades = ["#ba7d4a", "#d09358", "#d39b63", "#bf8453"];
  for (let row = 0; row < 8; row++) {
    const top = row * 32;
    const seam = (row * 137) % 512;
    ink.fillStyle = shades[row % shades.length];
    ink.fillRect(0, top, 512, 32);
    ink.fillStyle = shades[(row + 1) % shades.length];
    ink.fillRect(seam, top, 512 - seam, 32);
    ink.fillStyle = "#74492980";
    ink.fillRect(0, top, 512, 2);
    ink.fillRect(seam, top, 2, 32);
    for (let grain = 2; grain < 30; grain++) {
      ink.fillStyle = grain % 3 === 0 ? "#54351d18" : "#fbd9a429";
      ink.fillRect((grain * 79 + row * 37) % 512, top + grain, 20 + (grain * 31) % 126, 1);
    }
  }
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.repeat.set(2, 2);
  map.anisotropy = 4;
  return new T.MeshStandardMaterial({ map, roughness: 0.93 });
}

function grassMaterial(lawn: boolean) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 512;
  const ink = canvas.getContext("2d")!;
  const wash = ink.createLinearGradient(24, 0, 395, 512);
  wash.addColorStop(0, lawn ? "#858d53" : "#b7b878");
  wash.addColorStop(0.45, lawn ? "#757d45" : "#a5ac68");
  wash.addColorStop(1, lawn ? "#7f8649" : "#8d9a5e");
  ink.fillStyle = wash;
  ink.fillRect(0, 0, 512, 512);
  for (let index = 1; index <= 5000; index++) {
    const x = (index * 137.53) % 512;
    const y = (index * 297.87 + Math.sin(index) * 27 + 27) % 512;
    ink.fillStyle = index % 3 ? "#ffd79725" : "#53603a35";
    ink.fillRect(x, y, 1.35, 1 + index % 5);
  }
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  return new T.MeshStandardMaterial({ map, roughness: 1 });
}

function plant(parent: T.Group, x: number, y: number, z: number, scale: number, planted = false) {
  const plant = new T.Group();
  plant.position.set(x, y, z);
  plant.scale.setScalar(scale);
  parent.add(plant);
  if (!planted) {
    piece(plant, pot, terracotta, [0.35, 0.45, 0.35], [0, 0.24, 0]);
    piece(plant, cylinder, cream, [0.365, 0.11, 0.365], [0, 0.43, 0]);
    piece(plant, cylinder, soil, [0.32, 0.025, 0.32], [0, 0.49, 0], false);
  }
  const root = planted ? 0.02 : 0.47;
  piece(plant, cylinder, greens[0], [0.045, 0.64, 0.045], [0, root + 0.32, 0]);
  for (let index = 0; index < 6; index++) {
    const angle = index * 2.4;
    const leaf = piece(plant, oval, greens[index % greens.length], [0.23, 0.10, 0.34],
      [Math.sin(angle) * 0.31, root + 0.33 + (index % 3) * 0.16, Math.cos(angle) * 0.31]);
    leaf.rotation.y = angle;
    leaf.rotateX(0.36 - index % 3 * 0.24);
  }
}

function fence(parent: T.Group, x: number, z: number, length: number, alongZ = false) {
  const rail = new T.Group();
  rail.position.set(x, 0.10, z);
  if (alongZ) rail.rotation.y = Math.PI / 2;
  parent.add(rail);
  const bays = Math.ceil(length / 2.2);
  for (let index = 0; index < bays; index++) {
    const bay = length / bays;
    const middle = -length / 2 + bay * (index + 0.5);
    piece(rail, rounded, honey, [bay + 0.035, 0.24, 0.11], [middle, 0.3, 0]);
    piece(rail, rounded, blond, [bay + 0.04, 0.105, 0.14], [middle, 0.74, 0]);
  }
  for (let index = 0; index <= bays; index++) {
    const offset = length * (index / bays - 0.5);
    piece(rail, rounded, wood, [0.18, 0.85, 0.18], [offset, 0.43, 0]);
    piece(rail, oval, blond, [0.11, 0.073, 0.11], [offset, 0.86, 0]);
  }
}

function flower(parent: T.Group, x: number, y: number, z: number, size: number, flat = false) {
  const bloom = new T.Group();
  bloom.position.set(x, y, z);
  bloom.scale.setScalar(size);
  if (!flat) {
    piece(bloom, cylinder, greens[0], [0.035, 0.83, 0.035], [0, -0.4, 0], false);
    piece(bloom, oval, greens[1], [0.25, 0.07, 0.09], [-0.13, -0.46, 0], false);
  }
  piece(bloom, oval, flowerCenter, [0.16, 0.04, 0.16], [0, 0, 0], false);
  for (let index = 0; index < 5; index++) {
    const angle = index * Math.PI * 2 / 5;
    const petal = piece(bloom, oval, petals[index % 2], [0.10, 0.035, 0.18],
      [Math.sin(angle) * 0.23, 0, Math.cos(angle) * 0.23], false);
    petal.rotation.y = angle;
  }
  parent.add(bloom);
}

function cottage(parent: T.Group) {
  const house = new T.Group();
  house.position.set(-12.1, -0.5, -3.88);
  house.rotation.y = 0.26;
  parent.add(house);
  piece(house, rounded, wood, [2.6, 1.98, 1.48], [0, 0.99, 0]);
  for (const angle of [-1, 1]) {
    for (let strip = 0; strip < 3; strip++) {
      const tile = piece(house, rounded, roof[strip], [2.91, 0.14, 0.44],
        [0, 2.28 - strip * 0.195, angle * (0.22 + strip * 0.35)]);
      tile.rotation.x = angle * 0.51;
    }
  }
  piece(house, rounded, cream, [1.16, 1.21, 0.19], [0, 1.19, 0.77]);
  piece(house, rounded, light, [0.93, 0.97, 0.12], [0, 1.19, 0.88], false);
  piece(house, box, wood, [0.065, 0.99, 0.07], [0, 1.19, 0.96]);
  piece(house, box, wood, [0.95, 0.065, 0.07], [0, 1.19, 0.96]);
  piece(house, rounded, blond, [1.35, 0.13, 0.30], [0, 0.62, 0.86]);
  plant(house, -0.87, 0.03, 0.86, 0.8);
}

function garden(parent: T.Group) {
  const bed = new T.Group();
  bed.position.set(10.65, -0.41, -6.3);
  parent.add(bed);
  piece(bed, rounded, wood, [2.65, 0.3, 1.46], [0, 0.1, 0]);
  piece(bed, rounded, soil, [2.44, 0.05, 1.23], [0, 0.25, 0], false);
  for (const x of [-0.87, -0.29, 0.29, 0.87]) {
    plant(bed, x, 0.24, -0.23, 0.62, true);
    piece(bed, oval, roof[2], [0.14, 0.135, 0.14], [x + 0.13, 0.46, 0.15]);
  }
}

export const roomOffset = 6.3;

export function buildVillage() {
  const base = new T.Group();
  piece(base, ground, matte(0x9ca567), [160, 160, 1], [0, -0.55, 0], false)
    .rotation.x = -Math.PI / 2;
  const grass = piece(base, ground, grassMaterial(false), [44, 36, 1], [0, -0.54, 0], false);
  grass.rotation.x = -Math.PI / 2;
  const lawn = grassMaterial(true);
  piece(base, rounded, earth, [23.08, 0.54, 10.96], [0, -0.27, 0]);
  piece(base, box, woodGrain(), [23, 0.10, 10.88], [0, 0.008, 0]);
  for (let row = 0; row < 8; row++) {
    const z = -4.74 + row * 1.35;
    const seam = row % 2 ? 0.19 : -0.19;
    piece(base, rounded, paving[row % 3], [1.27 + seam, 0.082, 1.32], [(seam - 1.30) / 2, 0.094, z]);
    piece(base, rounded, paving[(row + 1) % 3], [1.27 - seam, 0.082, 1.32], [(seam + 1.30) / 2, 0.094, z]);
    if (row % 2 === 0) flower(base, seam - 0.55, 0.14, z, 0.64, true);
  }
  piece(base, rounded, honey, [2.72, 0.2, 0.55], [0, -0.23, 5.58]);
  piece(base, rounded, wood, [3.08, 0.19, 0.48], [0, -0.42, 5.94]);
  for (let row = 0; row < 5; row++) {
    const stone = piece(base, oval, paving[row % 3], [0.48, 0.09, 0.27],
      [Math.sin(row * 1.25) * 0.59, -0.49, 6.43 + row * 0.62]);
    stone.rotation.y = Math.sin(row) * 0.64;
  }
  for (const side of [-1, 1]) {
    const x = side * roomOffset;
    piece(base, rounded, lawn, [9.76, 0.055, 9.37], [x, 0.079, 0]);
    fence(base, x, -5.06, 9.8);
    fence(base, side * 11.22, -0.18, 9.76, true);
    fence(base, side * 1.41, -3.9, 2.32, true);
    fence(base, side * 1.41, 3.79, 2.12, true);
    plant(base, side * 10.28, 0.10, -4.32, 1.13);
    plant(base, side * 1.97, 0.10, 4.39, 0.93);
    plant(base, side * 10.65, 0.10, 4.18, 0.85);
    const bench = x + side * 2.6;
    piece(base, rounded, honey, [2.08, 0.15, 0.51], [bench, 0.48, 4.96]);
    for (const end of [-0.78, 0.78]) piece(base, rounded, wood, [0.17, 0.42, 0.36], [bench + end, 0.28, 4.96]);
    piece(base, rounded, cream, [0.61, 0.14, 0.56], [bench - 0.2, 0.55, 4.96]);
    for (let index = 0; index < 12; index++) {
      const front = index < 8;
      const fx = side * (front ? 2.3 + 1.23 * index : 11.82 + 0.22 * (index % 3));
      const fz = front ? 5.82 + Math.sin(index * 1.9) * 0.37 : -2.8 + (index - 8) * 1.8;
      flower(base, fx, -0.31, fz, 0.23 + 0.055 * (index % 3));
      if (index % 3 === 0) plant(base, fx + 0.42, -0.55, fz + 0.24, 0.48, true);
    }
    for (const [x, z, size] of [[12.6, 5.2, 1.6], [11.5, 6.45, 1.15], [13.6, 2.1, 1.4]]) {
      plant(base, side * x, -0.54, z, size, true);
    }
  }
  plant(base, 0.66, 0.12, -4.69, 0.83);
  cottage(base);
  garden(base);
  return batchStatic(base);
}

export function deskFurniture(parent: T.Group, spacious: boolean) {
  const contact = piece(parent, ground, shadow, [2.3, 2.08, 1], [0.1, 0.006, 0.11], false);
  contact.rotation.x = -Math.PI / 2;
  if (spacious) {
    piece(parent, cylinder, rugEdge, [1.25, 0.022, 0.9], [0, 0.013, 0.01], false);
    piece(parent, cylinder, rug, [1.15, 0.025, 0.82], [0, 0.015, 0.01], false);
  }
  for (const x of [-0.71, 0.71]) {
    for (const z of [-0.08, 0.56]) piece(parent, rounded, wood, [0.10, 0.68, 0.104], [x, 0.34, z]);
  }
  piece(parent, rounded, wood, [1.77, 0.11, 0.94], [0, 0.67, 0.23]);
  piece(parent, rounded, honey, [1.83, 0.087, 0.98], [0, 0.74, 0.23]);
  // The laptop opens toward the robot on the far side of the table.
  piece(parent, rounded, teal, [0.60, 0.041, 0.40], [0, 0.80, 0.13]);
  const lid = piece(parent, rounded, sage, [0.60, 0.37, 0.055], [0, 0.976, 0.41]);
  lid.rotation.x = 0.23;
  const display = piece(parent, rounded, screen, [0.52, 0.29, 0.025], [0, 0.98, 0.377], false);
  display.rotation.x = lid.rotation.x;
  piece(parent, oval, cream, [0.042, 0.042, 0.015], [0, 0.99, 0.442], false);
  piece(parent, rounded, cream, [0.33, 0.055, 0.23], [-0.62, 0.82, 0.43]);
  piece(parent, rounded, teal, [0.29, 0.052, 0.21], [-0.60, 0.87, 0.42]);
  piece(parent, pot, cream, [0.078, 0.11, 0.078], [0.64, 0.84, 0.35]);
  piece(parent, cylinder, earth, [0.061, 0.012, 0.061], [0.64, 0.9, 0.35], false);
}

// Instance repeated scenery by geometry and material. Movable arms are kept outside these groups.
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
