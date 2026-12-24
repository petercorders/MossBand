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

function cottage(parent: T.Group, x: number) {
  const house = new T.Group();
  house.position.set(x, -0.54, -4.48);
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

function garden(parent: T.Group, x: number) {
  const bed = new T.Group();
  bed.position.set(x, -0.54, -3.81);
  parent.add(bed);
  piece(bed, rounded, wood, [2.65, 0.3, 1.46], [0, 0.1, 0]);
  piece(bed, rounded, soil, [2.44, 0.05, 1.23], [0, 0.25, 0], false);
  for (const x of [-0.87, -0.29, 0.29, 0.87]) {
    plant(bed, x, 0.24, -0.23, 0.62, true);
    piece(bed, oval, roof[2], [0.14, 0.135, 0.14], [x + 0.13, 0.46, 0.15]);
  }
}

export const roomOffset = 6.3;

const meadow = grassMaterial(false);
meadow.map!.wrapS = T.MirroredRepeatWrapping;
const lawn = grassMaterial(true);
const officeGround = new T.Shape();
for (let index = 0; index <= 40; index++) {
  const angle = 2 * Math.PI * index / 40;
  const radius = 1 + 0.045 * Math.sin(angle * 3) + 0.05 * Math.cos(angle * 5);
  const x = radius * Math.cos(angle);
  const y = radius * Math.sin(angle);
  if (index === 0) officeGround.moveTo(x, y);
  else officeGround.lineTo(x, y);
}
const officeGrass = new T.ShapeGeometry(officeGround);
const grassUV = officeGrass.getAttribute("uv");
for (let index = 0; index < grassUV.count; index++) {
  grassUV.setXY(index, (grassUV.getX(index) + 1.1) / 2.2, (grassUV.getY(index) + 1.1) / 2.2);
}

export function buildMeadow() {
  const group = new T.Group();
  const grass = piece(group, ground, meadow, [44, 36, 1], [0, -0.54, 0], false);
  grass.rotation.x = -Math.PI / 2;
  return {
    group,
    resize(width: number) {
      grass.scale.x = width;
      meadow.map!.repeat.x = width / 44;
    },
  };
}

export const stationHeight = -0.51;
const trailDepth = 5.15;
const trailStep = 0.91;

export function signPosition(center: number): XYZ {
  return [center + 2.85, 0.57, -1.95];
}

function trailZ(x: number) {
  return trailDepth + Math.sin(x * 0.235) * 0.51;
}

export function buildParcel(parent: T.Group, x: number, origin: number, heading: number) {
  piece(parent, officeGrass, lawn, [4.5, 2.85, 1], [x, -0.53, -0.18], false).rotation.x = -Math.PI / 2;
  const [signX, signY, signZ] = signPosition(x);
  piece(parent, rounded, wood, [0.16, 1.05, 0.16], [signX, signY - 0.56, signZ]);
  plant(parent, signX + 0.45, -0.53, signZ + 0.33, 0.82);
  plant(parent, x - 2.72, -0.53, -1.43, 1.12);
  plant(parent, x + 3.26, -0.54, 1.67, 1.64, true);
  plant(parent, x - 3.03, -0.54, 1.89, 0.9, true);
  piece(parent, rounded, honey, [1.93, 0.15, 0.49], [x - 2.5, -0.09, 0.5]);
  for (const end of [-0.72, 0.72]) {
    piece(parent, rounded, wood, [0.17, 0.42, 0.36], [x - 2.5 + end, -0.33, 0.5]);
  }
  piece(parent, rounded, cream, [0.60, 0.12, 0.54], [x - 2.73, -0.01, 0.5]);
  for (let i = 0; i < 9; i++) {
    const angle = 0.7 + i * 0.71;
    const fx = x + (3.25 + Math.sin(i) * 0.48) * Math.cos(angle);
    const fz = (2.26 + Math.cos(i) * 0.32) * Math.sin(angle);
    flower(parent, fx, -0.49, fz, 0.27 + 0.045 * (i % 4), true);
  }

  if (x < 0 && origin === 0) cottage(parent, x - 4.65);
  else if (x < 0) {
    garden(parent, x - 2.3);
    plant(parent, x - 0.15, -0.54, -3.85, 2.0, true);
  }
  else garden(parent, x + 3.4);
  plant(parent, x - 4.55, -0.54, -0.66, 1.52, true);
  plant(parent, x + 4.2, -0.54, -2.57, 1.8, true);

  // Join this desk to the shared path in the path’s own coordinate system.
  const pathX = x * Math.cos(heading) + 0.58;
  const endZ = trailZ(pathX + origin) - 0.44;
  const startZ = x * Math.sin(heading) + 1.48;
  const spur = new T.Group();
  spur.rotation.y = heading;
  parent.add(spur);
  const steps = Math.max(1, Math.ceil((endZ - startZ) / 0.72));
  for (let step = 0; step < steps; step++) {
    const z = startZ + (endZ - startZ) * step / steps;
    const sway = 0.17 * Math.sin(step * 1.45);
    piece(spur, oval, paving[step % 3], [0.41, 0.035, 0.31], [pathX + sway, -0.515, z], false)
      .rotation.y = sway;
  }
}

export function buildVillageTrail(origin: number, start: number, end: number, heading: number) {
  const path = new T.Group();
  path.rotation.y = heading;
  for (let index = Math.ceil(start / trailStep); index * trailStep < end; index++) {
    const x = index * trailStep;
    const z = trailZ(x);
    const slope = (trailZ(x + 0.2) - z) / 0.2;
    for (const side of [-1, 1]) {
      const seam = (side < 0 ? -0.11 : 0.11) * (index % 2 === 0 ? 1 : -1);
      const color = ((index + Number(side > 0)) % 3 + 3) % 3;
      piece(path, rounded, paving[color], [0.87, 0.065, 0.53], [x - origin + seam, -0.52, z + side * 0.275], false)
        .rotation.y = -slope;
    }
    if (index % 5 === 0) {
      flower(path, x - origin + 0.27, -0.50, z + 1.10, 0.29, true);
      flower(path, x - origin - 0.18, -0.50, z + 0.92, 0.24, true);
    }
  }
  return batchStatic(path);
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
