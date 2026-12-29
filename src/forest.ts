import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  basketSeat, basketStumpHeight, benchSpot, bridgeLift, bridgeX, creekLedge, creekWidth, creekZ, fishingCreekZ, fishingSpots, foregroundTreeX,
  logBench, nearGarden, nearTreeWalk, potRing, shoreRoom, shoreSpots, siteCenter, skyMat, southTrailZ, trailZ, treeBench, treeWalkFront, wateringFlower, waysideFlowers, winterFire, workPlace, workSlot, type WorkSlot,
} from "./commons";
import { seasonFor, type Season, type SeasonSample } from "./forest-season";
import { capColors, celadon, clayPot, combCell, honey, jar, mushroomCap, strawColor, terracotta, wick, wickerBand, wickerHandle, wickerShell, willowColor } from "./craft-shapes";
import { seatsPerSite } from "./seats";
import { workRole } from "./work-roles";

export const box = new T.BoxGeometry();
export const oval = new T.SphereGeometry(1, 8, 5);
export const cylinder = new T.CylinderGeometry(1, 1, 1, 8);
const ground = new T.PlaneGeometry();
const stone = new T.DodecahedronGeometry();
const pineTier = new T.CylinderGeometry(0.06, 1, 1, 7);
const bareBranch = new T.CylinderGeometry(0.55, 1, 1, 5);
const branchSnow = new T.SphereGeometry(1, 6, 3);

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
const winterBirch = matte(0xa48b6e);
const shrubs = [matte(0x527048), matte(0x789052), matte(0x8e9d5b)];
const rocks = [matte(0x817e6e), matte(0x9b9682), matte(0xb1a386)];
const mat = matte(0xa95742);
const weave = matte(0xe8c891);
const wicker = matte(strawColor);
const willow = matte(willowColor);
const mushroomColors = capColors.map(matte);
const gills = matte(0xe8cfa7);
const trail = matte(0xc4a475);
const bank = matte(0x92966e);
const creekEdge = matte(0x60928e);
const creek = matte(0x3c8588);
const dryCreek = creek.defines ?? { STANDARD: "" };
const wetCreek = { ...dryCreek, FOREST_CREEK_RAIN: 1 };
const creekSky = { value: new T.Color() };
const creekReflection = { value: 0 };
const creekRain = { value: 0 };
const creekClock = { value: 0 };
creek.onBeforeCompile = (shader) => {
  shader.uniforms.creekSky = creekSky;
  shader.uniforms.creekReflection = creekReflection;
  shader.uniforms.creekRain = creekRain;
  shader.uniforms.creekClock = creekClock;
  shader.vertexShader = `attribute float reflection; varying float reflected;
    #ifdef FOREST_CREEK_RAIN
      varying vec2 waterPoint;
    #endif
    ${shader.vertexShader}`.replace("#include <color_vertex>", `#include <color_vertex>
      reflected = reflection;
      #ifdef FOREST_CREEK_RAIN
        vec4 creekPoint = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          creekPoint = instanceMatrix * creekPoint;
        #endif
        waterPoint = (modelMatrix * creekPoint).xz;
      #endif`);
  shader.fragmentShader = `uniform vec3 creekSky; uniform float creekReflection; varying float reflected;
    #ifdef FOREST_CREEK_RAIN
      uniform float creekRain; uniform float creekClock; varying vec2 waterPoint;
    #endif
    ${shader.fragmentShader}`.replace("#include <color_fragment>", `#include <color_fragment>
      diffuseColor.rgb = mix(diffuseColor.rgb, creekSky, creekReflection * reflected);
      #ifdef FOREST_CREEK_RAIN
        vec2 tiled = waterPoint * vec2(2.65, 2.9);
        vec2 cell = floor(tiled);
        float offset = fract(sin(dot(cell, vec2(12.41, 78.23))) * 4731.4);
        float age = fract(creekClock + offset);
        vec2 center = vec2(0.28 + offset * 0.44, 0.26 + fract(offset * 7.3) * 0.48);
        float radius = length(fract(tiled) - center);
        float ring = 1.0 - smoothstep(0.012, 0.058, abs(radius - age * 0.37));
        float glimmer = step(0.29, offset) * smoothstep(0.02, 0.14, age) * (1.0 - smoothstep(0.27, 0.95, age));
        diffuseColor.rgb += creekSky * ring * glimmer * creekRain * 0.38;
      #endif`);
};
const ripple = matte(0x92b6a9);
const rippleTints = [new T.Color(0.72, 0.85, 0.87), new T.Color(0.46, 0.68, 0.73), new T.Color(1, 1, 1)];
const workGround = matte(0xa5966a);
const lanternGlass = matte(0xb7a17b);
lanternGlass.emissive.setHex(0xffab51);
lanternGlass.emissiveIntensity = 0;
const soil = matte(0x72523d);
const iron = matte(0x526064);
const blooms = [matte(0xe8818c), matte(0xedb553), matte(0xf4dfaa), matte(0xbdb5e5)];
const pistil = matte(0xe8aa54);
const berries = matte(0xc23f45);
const soup = matte(0xd8964c);
const snow = matte(0xe0ebf5);
const drift = matte(0xf1f3ed);
const ice = matte(0xaacbd0);
const blossom = [matte(0xf1adbb), matte(0xffd6c6), matte(0xe77f99)];
const fallen = [matte(0xbe542e), matte(0xdc8540), matte(0xe6b04d), matte(0x854b35)];
let leafGeometry: T.BufferGeometry | undefined;

function fallenLeaf() {
  if (!leafGeometry) {
    leafGeometry = new T.BufferGeometry().setAttribute("position", new T.Float32BufferAttribute([
      0, 0.04, -1, -0.62, 0, 0.02, 0, 0.14, 0.43,
      0, 0.04, -1, 0, 0.14, 0.43, 0.63, 0, -0.02,
      -0.62, 0, 0.02, 0, 0, 0.91, 0, 0.14, 0.43,
      0, 0.14, 0.43, 0, 0, 0.91, 0.63, 0, -0.02,
    ], 3));
    leafGeometry.computeVertexNormals();
  }
  return leafGeometry;
}
// Fire needs no other light, so it looks the same by day and by night.
const flame = new T.MeshBasicMaterial();
const flameTints = [new T.Color(0xff7a26), new T.Color(0xffa336), new T.Color(0xffdc7a)];
const firelight = new T.Color(0xffa04e);
// A canvas keeps its colors multiplied by their alpha. When WebKit divides that out again for WebGL,
// some of the white wraps around to a dark or bright color, so the pixels are written here directly.
export const falloff = (() => {
  const size = 48;
  const center = size / 2;
  const pixels = new Uint8Array(size * size * 4).fill(255);
  for (let index = 0; index < size * size; index++) {
    const from = Math.hypot(index % size + 0.5 - center, Math.floor(index / size) + 0.5 - center) / center;
    pixels[index * 4 + 3] = Math.round(from < 0.46 ? T.MathUtils.lerp(0xd9, 0x57, from / 0.46)
      : 0x57 * Math.max(0, 1 - (from - 0.46) / 0.54));
  }
  const texture = new T.DataTexture(pixels, size, size);
  texture.magFilter = T.LinearFilter;
  texture.minFilter = T.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
})();
const glow = new T.MeshBasicMaterial({
  map: falloff, blending: T.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false, visible: false,
});
// Everything that keeps its paint is drawn with these and takes its color with it, so that it needs one draw
// call however many colors it has. The light of the day changes the others.
const painted = matte(0xffffff);
const pigmented = matte(0xffffff);
pigmented.vertexColors = true;
const repainted = new Set<T.Material>([creek, creekEdge, ripple, lanternGlass]);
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

export function colorCreek(water: T.Color, shallows: T.Color, glint: T.Color, reflection: number) {
  creek.color.copy(water);
  creekEdge.color.copy(shallows);
  ripple.color.copy(glint);
  creekSky.value.copy(glint);
  creekReflection.value = reflection;
}

export function rainOnCreek(amount: number, seconds: number) {
  if (!!amount !== !!creekRain.value) {
    // Change programs once at either end of a shower. The clear program has no rain coordinates or rings.
    creek.defines = amount ? wetCreek : dryCreek;
    creek.needsUpdate = true;
  }
  creekRain.value = amount;
  creekClock.value = seconds;
}

export function lightLantern(amount: number) {
  lanternGlass.emissiveIntensity = amount * 2.15;
  glow.visible = amount > 0;
  glow.color.copy(firelight).multiplyScalar(amount * 0.5);
}

const groundColors: Record<Season, readonly number[]> = {
  spring: [0x94af77, 0xdac78e, 0x497d66, 0xffebbf, 0x355f45],
  summer: [0x7e985f, 0xc8bb73, 0x325d4e, 0xffe4a4, 0x274437],
  autumn: [0xb49a66, 0xe7a854, 0x875b45, 0xffca7d, 0x7d482e],
  winter: [0xd6e3eb, 0xffffff, 0x899eba, 0xffffff, 0x8eacca],
};

const plantColors = [fir, aspen, shrubs, [trail, bank, workGround]].flat();
const summerColors = plantColors.map(({ color }) => color.getHex());
const plantPalettes: Record<Season, readonly number[]> = {
  spring: [0x3b6e58, 0x507d59, 0x6e9a67, 0x84ae74, 0x85b870, 0xa4c87c, 0xb4cf85,
    0x578456, 0x75a369, 0x9ab76c, 0xcaae82, 0xa0a480, 0xac9c78],
  summer: summerColors,
  autumn: [0x3b5949, 0x4f6346, 0x62734a, 0x828450, 0xb15a35, 0xd98437, 0xe4b54e,
    0x786444, 0xa17f49, 0xbc914e, 0xcd9b69, 0x9a8563, 0xb18b63],
  winter: [0x324b51, 0x3a5657, 0x4b655f, 0x697a6b, 0x73877c, 0x87958b, 0xa6a699,
    0x596f66, 0x718a79, 0x9c9e85, 0x95918d, 0xaabac2, 0xb4ac9d],
};

export function colorScenery({ from, to, mix }: SeasonSample) {
  const goal = new T.Color();
  plantColors.forEach(({ color }, index) => {
    color.setHex(plantPalettes[from][index]).lerp(goal.setHex(plantPalettes[to][index]), mix);
  });
}

function paintGround(canvas: HTMLCanvasElement, { from, to, mix }: SeasonSample) {
  const ink = canvas.getContext("2d")!;
  const goal = new T.Color();
  const colors = groundColors[from].map((hex, i) =>
    new T.Color(hex).lerp(goal.setHex(groundColors[to][i]), mix).getHexString());
  ink.fillStyle = `#${colors[0]}`;
  ink.fillRect(0, 0, 512, 512);
  for (let index = 0; index < 240; index++) {
    const x = 512 * random(index * 9);
    const y = 512 * random(index * 9 + 1);
    const radius = 18 + 51 * random(index * 9 + 2);
    const wash = ink.createRadialGradient(x, y, 0, x, y, radius);
    wash.addColorStop(0, index % 3 ? `#${colors[1]}30` : `#${colors[2]}48`);
    wash.addColorStop(1, `#${colors[index % 3 ? 1 : 2]}00`);
    ink.fillStyle = wash;
    ink.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }
  for (let index = 0; index < 6500; index++) {
    ink.fillStyle = index % 3 ? `#${colors[3]}26` : `#${colors[4]}2f`;
    ink.fillRect(512 * random(index * 2), 512 * random(index * 2 + 1), 1, 1 + index % 4);
  }
}

const dryGrass = new T.Color(0xffffff);
const wetGrass = new T.Color(0x9eb3ae);

export function buildMeadow() {
  const group = new T.Group();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 512;
  const groundTexture = new T.CanvasTexture(canvas);
  groundTexture.colorSpace = T.SRGBColorSpace;
  groundTexture.wrapS = groundTexture.wrapT = T.MirroredRepeatWrapping;
  groundTexture.anisotropy = 4;
  const material = new T.MeshStandardMaterial({ map: groundTexture, roughness: 1 });
  const grass = piece(group, ground, material, [44, 36, 1], [0, forestFloor, 0], false);
  grass.rotation.x = -Math.PI / 2;
  return {
    group,
    wet(amount: number) { material.color.lerpColors(dryGrass, wetGrass, amount); },
    season(sample: SeasonSample) {
      paintGround(canvas, sample);
      groundTexture.needsUpdate = true;
    },
    resize(width: number, depth: number, center: number) {
      grass.scale.set(width, depth, 1);
      groundTexture.repeat.set(width / 44, depth / 36);
      groundTexture.offset.set((center - width / 2) / 44, -depth / 72);
    },
  };
}

function pine(parent: T.Group, x: number, z: number, scale: number, seed: number, season: Season) {
  const base = forestFloor;
  const turn = random(seed) * Math.PI;
  piece(parent, cylinder, bark, [0.14 * scale, 1.5 * scale, 0.14 * scale], [x, base + 0.76 * scale, z]);
  for (let tier = 0; tier < 4; tier++) {
    const width = (1.21 - tier * 0.245) * scale;
    const height = (1.31 - tier * 0.085) * scale;
    const lean = (random(seed + tier + 1) - 0.5) * scale * 0.19;
    piece(parent, pineTier, fir[tier], [width, height, width * 0.91],
      [x + lean, base + (1.22 + tier * 0.52) * scale, z], true).rotation.y = turn + tier * 0.31;
    if (season === "winter") {
      // A sloping cap leaves a dark skirt under each bough.
      const cap = 0.75 + random(seed + 301 + tier) * 0.16;
      piece(parent, pineTier, tier % 2 ? drift : snow, [width * cap, height * 0.75, width * (cap - 0.035)],
        [x + lean + (cap - 0.83) * scale * 0.32, base + (1.36 + tier * 0.52) * scale, z], false).rotation.y = turn + tier * 0.31;
    }
  }
}

function twig(parent: T.Group, from: XYZ, to: XYZ, radius: number, material: T.Material, shadow = true, geometry = cylinder) {
  const direction = new T.Vector3(...to).sub(new T.Vector3(...from));
  const middle = new T.Vector3(...from).addScaledVector(direction, 0.5);
  const branch = piece(parent, geometry, material, [radius, direction.length(), radius], middle.toArray(), shadow);
  branch.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), direction.normalize());
}

function bareGroveTree(parent: T.Group, x: number, z: number, scale: number, seed: number) {
  const point = (px: number, y: number, pz: number): XYZ => [x + px * scale, forestFloor + y * scale, z + pz * scale];
  const grow = (from: XYZ, to: XYZ, radius: number, material = winterBirch) =>
    twig(parent, from, to, radius * scale, material, true, bareBranch);
  const split = point(0.07, 1.62, 0);
  const leader = point(-0.09, 2.66, -0.19);
  grow(point(0, 0, 0), split, 0.17);
  grow(split, leader, 0.10);
  const lean = (random(seed) - 0.5) * 0.44;
  grow(leader, point(-0.26 + lean, 3.51, -0.33), 0.05);
  for (const side of [-1, 1]) {
    const lift = side === 1 ? 0.24 : 0;
    const elbow = point(side * 0.60, 2.09 + lift, side * 0.14);
    const fork = point(side * 0.88, 2.64 + lift, side * 0.31);
    grow(side === -1 ? split : point(0, 1.85, -0.03), elbow, 0.10);
    grow(elbow, fork, 0.068);
    grow(fork, point(side * (1.25 + lean), 3.08 + lift, side * 0.57), 0.041, birch);
    grow(fork, point(side * 0.68, 3.27 + lift, -side * 0.22), 0.036, birch);
    // A slim patch lies along the upper side of the branch and leaves its end visible.
    const direction = new T.Vector3(...fork).sub(new T.Vector3(...elbow));
    const cap = new T.Vector3(...elbow).addScaledVector(direction, 0.41);
    cap.y += 0.056 * scale;
    const patch = piece(parent, branchSnow, snow, [0.057 * scale, direction.length() * 0.48, 0.074 * scale], cap.toArray(), false);
    patch.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), direction.normalize());
  }
}

function groveTree(parent: T.Group, x: number, z: number, scale: number, seed: number, season: Season) {
  if (season === "winter") {
    bareGroveTree(parent, x, z, scale, seed);
    return;
  }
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
    const px = x + Math.cos(angle) * spread, pz = z + Math.sin(angle) * spread;
    const spring = season === "spring";
    const turning = season === "autumn" && random(seed + lobe * 41) < 0.34;
    if (turning) continue;
    const fullness = spring ? 0.81 : 1;
    const petals = spring && random(seed * 5 + 2) < 0.73;
    piece(parent, stone, (petals ? blossom : aspen)[lobe % 3],
      [0.84 * scale * fullness, 0.88 * scale * fullness, 0.82 * scale * fullness],
      [px, base + height, pz]).rotation.y = angle;
    if (petals && lobe % 2 === 0) {
      piece(parent, stone, blossom[(lobe + 1) % 3], [0.43 * scale, 0.35 * scale, 0.42 * scale],
        [px + Math.cos(angle) * 0.48 * scale, base + height + 0.17 * scale, pz + Math.sin(angle) * 0.49 * scale], false);
    }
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

function shelter(parent: T.Group, winter: boolean) {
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
  piece(parent, cylinder, lanternGlass, [0.135, 0.23, 0.13], [lanternX, y + 1.82, roofZ + 0.60]);
  if (winter) {
    for (const side of [-1, 1]) {
      piece(parent, box, snow, [2.61, 0.12, 0.91],
        [x, y + 2.61, roofZ + side * 0.42], false).rotation.x = side * 0.45;
    }
  }
  for (const height of [1.68, 1.97]) {
    piece(parent, cylinder, endgrain, [0.15, 0.065, 0.15], [lanternX, y + height, roofZ + 0.60]);
  }
}

export function signPosition(slot: WorkSlot, viewHeight: number, resting: boolean): XYZ {
  const { worker, kind, seat } = slot;
  if (signByFeet(slot, viewHeight, resting)) {
    // The front berry workers face outward, leaving room for their labels on either side of the bench.
    // At the chopping block, draw the label inward to leave the wayside flowers open to clicks.
    const inset = kind === "chop" ? -0.93 : kind === "gather" ? 0.20 : 0;
    const alongBench = Math.sign(worker.x) * inset;
    const ahead = basketSeat(slot) === "mat" ? 0.57 : 0.15;
    return [worker.x + alongBench, forestFloor, worker.z + ahead];
  }
  if (kind === "fish") {
    // Give close names a little more space along the bank without moving the fishing spots.
    return [worker.x + (seat - 1.5) * 0.25, 2.19, worker.z - 0.12];
  }
  return [slot.x, 1.55, slot.z];
}

// Leave the bench free for resting residents and the bottom of a shallow view free for notices.
// When the nearer row works, their signs can sit by their feet, clear of the hands behind them.
export function signByFeet(slot: WorkSlot, viewHeight: number, resting: boolean) {
  return !resting && viewHeight >= 200 && slot.kind !== "fish" && slot.seat < 2;
}

export function buildCommons(parent: T.Group, sample: SeasonSample, fire = sample.current === "winter") {
  const winter = sample.current === "winter";
  shelter(parent, winter);
  const ledge = creekLedge;
  piece(parent, stone, rocks[0], [0.63, 0.23, 0.35], [ledge.x, forestFloor + 0.08, ledge.z + 0.05]);
  piece(parent, stone, rocks[2], [0.69, 0.115, 0.40], [ledge.x, forestFloor + ledge.height - 0.105, ledge.z]);
  if (fire) {
    const { x, z, radius } = winterFire;
    const pool = piece(parent, ground, glow, [5.4, 4.3, 1], [x, forestFloor + 0.045, z], false);
    pool.rotation.x = -Math.PI / 2;
    piece(parent, clearingShape, soil, [radius * 1.14, 1, radius * 1.14], [x, forestFloor + 0.021, z], false);
    for (let index = 0; index < 8; index++) {
      const angle = index * Math.PI / 4;
      piece(parent, stone, rocks[index % 3], [0.22, 0.15, 0.20],
        [x + Math.sin(angle) * radius, forestFloor + 0.075, z + Math.cos(angle) * radius]).rotation.y = angle;
    }
    for (const angle of [-0.55, 0.85, 2.3]) firewood(parent, x, forestFloor + 0.12, z, 0.74, 0.095, angle);
    for (let tip = 0; tip < 3; tip++) {
      fireTongue(parent, x + (tip - 1) * 0.15, z + tip * 0.035, 0.64 - Math.abs(tip - 1) * 0.21, tip + 4);
    }
  } else {
    const blanket = new T.Group();
    blanket.position.set(skyMat.x, forestFloor, skyMat.z);
    blanket.rotation.y = skyMat.face;
    parent.add(blanket);
    const { width, length, center: matCenter } = skyMat;
    piece(blanket, box, mat, [width, 0.04, length], [0, 0.021, matCenter], false);
    for (const end of [-1, 1]) {
      piece(blanket, box, weave, [width, 0.007, 0.073], [0, 0.044, matCenter + end * (length / 2 - 0.14)], false);
      for (const line of [-1, 0, 1]) {
        piece(blanket, box, weave, [0.07, 0.023, 0.15], [line * 0.31, 0.021, matCenter + end * length / 2], false);
      }
    }
  }
  const center = creekZ(bridgeX);
  for (let index = -8; index <= 8; index++) {
    const z = center + index * 0.19;
    const lift = bridgeLift(z);
    const slope = (bridgeLift(z + 0.05) - bridgeLift(z - 0.05)) / 0.1;
    piece(parent, box, index % 3 ? wood : endgrain, [1.77, 0.10, 0.193],
      [bridgeX, forestFloor + lift - 0.037, z]).rotation.x = -Math.atan(slope);
  }
  for (const side of [-1, 1]) {
    const x = bridgeX + side * 0.82;
    for (const z of [center - 1.25, center, center + 1.25]) {
      piece(parent, box, timber, [0.10, 0.72, 0.11], [x, forestFloor + bridgeLift(z) + 0.30, z]);
      piece(parent, box, wood, [0.14, 0.06, 0.14], [x, forestFloor + bridgeLift(z) + 0.67, z]);
    }
    for (const direction of [-1, 1]) {
      const middle = center + direction * 0.625;
      piece(parent, box, timber, [0.077, 0.10, 1.28],
        [x, forestFloor + 0.61 + (bridgeLift(center) + bridgeLift(center + direction * 1.25)) / 2, middle])
        .rotation.x = direction * 0.16;
    }
  }

  for (let index = 0; index < 32; index++) {
    const x = -5.5 + random(index * 17) * 11.9;
    const z = southTrailZ(x) + 0.85 + random(index + 4) * 0.85;
    if (Math.abs(x - benchSpot.x) < 1.6 || Math.abs(x - bridgeX) < 0.85 || nearGarden(x, z)) continue;
    const season = seasonFor(sample, random(index + 64));
    if (season === "winter" || season === "autumn") forestLitter(parent, x, z, 0.85, index, season);
    else if (index % 3 === 0 && season === "summer") fern(parent, x, z, 0.72, index);
    else flower(parent, x, forestFloor + 0.23 + 0.21 * random(index), z, season === "spring" ? 0.15 : 0.10, index % blooms.length);
  }
}

export function buildLogBench(parent: T.Group) {
  const { x, z, length, height } = logBench;
  const y = forestFloor;
  for (const side of [-1, 1]) {
    const leg = x + side * (length / 2 - 0.57);
    firewood(parent, leg, y + 0.14, z, 0.85, 0.16, 0);
    piece(parent, cylinder, timber, [0.085, 0.82, 0.085], [leg, y + 0.44, z - 0.32]).rotation.x = -0.19;
  }
  firewood(parent, x, y + height - 0.28, z, length, 0.25, Math.PI / 2);
  piece(parent, box, wood, [length - 0.07, 0.065, 0.49], [x, y + height - 0.033, z]);
  firewood(parent, x, y + 0.83, z - 0.40, length - 0.23, 0.13, Math.PI / 2);
  for (let groove = 0; groove < 3; groove++) {
    piece(parent, box, endgrain, [length - 0.26 - groove * 0.37, 0.007, 0.023],
      [x - groove * 0.08, y + height, z + (groove - 1) * 0.13], false);
  }
}

export function buildTreeBench(parent: T.Group, site: number, sample: SeasonSample) {
  const { x, z, height, length } = treeBench;
  groveTree(parent, x - 0.36, z - 0.87, 1.20, site + 41, seasonFor(sample, random(site + 32)));
  for (const side of [-1, 1]) {
    firewood(parent, x + side * 0.74, forestFloor + 0.09, z, 0.63, 0.11, 0);
    fern(parent, x + side * 1.49, z - 0.28, 0.62, site + side);
  }
  firewood(parent, x, forestFloor + 0.18, z, length, 0.16, Math.PI / 2);
  piece(parent, box, wood, [length - 0.06, 0.06, 0.36], [x, forestFloor + height - 0.03, z]);
}

// The shared clearing and each seat's supplies stay put when the crew changes.
export function buildWorkArea(parent: T.Group, slots: WorkSlot[], season: Season) {
  const plants = new Map<T.Group, number>();
  const [{ kind, origin, site }] = slots;
  const { x, z } = siteCenter;
  const y = forestFloor;
  if (kind === "fish") {
    for (let seat = 0; seat < seatsPerSite; seat++) {
      const slot = workSlot({ kind, site, seat });
      const { worker, index } = slot;
      piece(parent, clearingShape, bank, [0.63, 1, 0.32], [worker.x, y + 0.011, worker.z - 0.05], false);
      piece(parent, stone, rocks[index % rocks.length], [0.24, 0.13, 0.19],
        [worker.x - 0.56, y + 0.08, worker.z + 0.25]).rotation.y = index;
      if (workRole(kind, seat) === "net") {
        creel(parent, worker.x + 0.64, y, worker.z - 0.17);
      }
    }
    return plants;
  }
  if (kind === "gather") berryGarden(parent, x, z, site, plants, season === "winter");
  else if (kind === "cook") hearth(parent, x, z, site, plants);
  else if (kind === "mushroom") mushroomGrove(parent, site, season);
  else if (kind === "basket") basketClearing(parent, site, season);
  else if (kind === "beekeeping") blossomHives(parent, site, season);
  else if (kind === "pottery") potteryYard(parent, site, season);
  else piece(parent, clearingShape, workGround, [3.62, 1, 2.02], [x, y + 0.012, z], false);
  if (kind === "chop") woodStore(parent, x, z, 3);
  else if (kind === "haul") {
    woodStore(parent, x, z, 4);
    for (const side of [-1, 1]) {
      for (const post of [-1.18, 1.18]) {
        piece(parent, cylinder, timber, [0.07, 1.16, 0.07], [x + side * 0.72, y + 0.58, z + post]);
      }
    }
  } else if (kind === "water") gardenBed(parent, x, z, site, plants, season === "winter");
  // Supplies belong to the clearing, even when only one of these places is occupied.
  if (kind === "chop" || kind === "haul") {
    for (let seat = 0; seat < seatsPerSite; seat++) prepareWood(parent, workSlot({ kind, site, seat }));
  }
  for (const side of [-1, 1]) {
    fern(parent, x + side * 3.14, z - 3.22, 0.63, site + side);
    const lane = Math.abs(slots[0].lane) * side;
    const start = z + 1.55;
    const end = trailZ(origin + lane) - 0.44;
    for (let step = 0; step < 4; step++) {
      piece(parent, stone, rocks[step % 3], [0.22, 0.041, 0.19],
        [lane + (step % 2 ? 0.09 : -0.07), y + 0.022, T.MathUtils.lerp(start, end, step / 3)], false)
        .rotation.y = random(site * 7 + step) * 2.2;
    }
  }
  return plants;
}

const amber = matte(honey);
const clay = matte(terracotta);
const glaze = matte(celadon);
const cream = matte(0xffe4a4);
const rose = matte(0xe98e94);
const blush = matte(0xffc5b9);
const coal = matte(0x382b30);
const kilnDome = new T.LatheGeometry([
  new T.Vector2(1, 0), new T.Vector2(0.99, 0.46), new T.Vector2(0.88, 0.7),
  new T.Vector2(0.62, 0.9), new T.Vector2(0.25, 1), new T.Vector2(0, 1),
], 12);

function hive(parent: T.Group, x: number, z: number, turn: number, color: T.Material, winter: boolean) {
  const home = new T.Group();
  home.position.set(x, forestFloor + 0.015, z);
  home.rotation.y = turn;
  parent.add(home);
  for (const side of [-1, 1]) {
    piece(home, box, timber, [0.14, 0.28, 0.71], [side * 0.31, 0.14, 0]);
    piece(home, box, color, [0.73, 0.105, 1.04], [side * 0.31, 1.16, 0]).rotation.z = -side * 0.38;
    if (winter) piece(home, box, snow, [0.72, 0.066, 1.04], [side * 0.31, 1.24, 0], false).rotation.z = -side * 0.38;
  }
  piece(home, box, wicker, [0.65, 0.65, 0.81], [0, 0.84, 0]).rotation.z = Math.PI / 4;
  for (let row = 0; row < 3; row++) {
    const y = 0.39 + row * 0.235;
    piece(home, box, row === 1 ? cream : wicker, [0.99, 0.225, 0.84], [0, y, 0]);
    piece(home, box, timber, [0.26, 0.052, 0.026], [0, y, 0.426], false);
  }
  piece(home, box, bark, [1.09, 0.081, 1.03], [0, 0.245, 0.063]);
  piece(home, box, coal, [0.44, 0.078, 0.038], [0, 0.32, 0.432], false);
  piece(home, box, wood, [0.61, 0.045, 0.23], [0, 0.275, 0.527]);
  piece(home, combCell, amber, [0.15, 0.15, 0.047], [0, 0.9, 0.445]);
  piece(home, combCell, cream, [0.086, 0.086, 0.048], [0, 0.9, 0.45], false);
}

function blossomHives(parent: T.Group, site: number, season: Season) {
  const { z } = siteCenter;
  const y = forestFloor;
  const winter = season === "winter";
  piece(parent, clearingShape, bank, [2.86, 1, 1.82], [0, y + 0.012, z], false);
  const tree = new T.Group();
  tree.name = "blossom tree";
  tree.position.set(0, y, z - 1.35);
  parent.add(tree);
  twig(tree, [0.13, 0, 0], [-0.14, 2.18, 0.08], 0.145, bark, true, bareBranch);
  for (const [x, h, depth, radius] of [[-0.97, 2.83, 0.12, 0.86], [0.95, 3.06, 0, 0.94], [0, 3.51, 0.05, 1.08]]) {
    twig(tree, [-0.1, 1.71, 0.06], [x, h, depth], 0.095, timber, true, bareBranch);
    piece(tree, stone, winter ? winterBirch : rose, [radius, 0.55, 0.76], [x, h, depth]);
    for (let i = 0; i < 5; i++) {
      const angle = i * 1.26;
      piece(tree, stone, winter ? snow : i === 2 ? rose : blush, [0.46, 0.34, 0.44],
        [x + radius * 0.63 * Math.sin(angle), h + 0.29 * Math.cos(angle) + (winter ? 0.19 : 0), depth + 0.37], false);
    }
  }
  hive(parent, -0.92, z - 0.05, -0.28, glaze, winter);
  hive(parent, 0.55, z - 0.37, 0.19, clay, winter);
  const { target } = workSlot({ kind: "beekeeping", site, seat: 3 });
  for (const [x, depth, size] of [[0.48, z + 1.08, 0.23], [0.97, z + 0.95, 0.20],
    [0.74, z + 0.68, 0.25], [target.x - 0.12, target.z, 0.22], [target.x - 0.5, target.z - 0.17, 0.19]]) {
    piece(parent, jar, amber, [size, size * 1.94, size], [x, y + 0.022, depth]);
    piece(parent, cylinder, cream, [size * 1.01, size * 0.41, size * 1.01], [x, y + size * 0.92, depth], false);
    piece(parent, wick, x > 0.9 ? clay : glaze, [size, 0.084, size], [x, y + size * 1.93, depth]);
  }
  if (!winter) for (const [x, h, dz] of [[-0.88, 0.68, 0.78], [-0.38, 1.31, 0.64], [0.31, 1.63, 0.03], [1.15, 0.79, 0.32]]) {
    piece(parent, stone, amber, [0.103, 0.065, 0.062], [x, y + h, z + dz], false);
    piece(parent, stone, coal, [0.036, 0.07, 0.066], [x, y + h, z + dz], false);
    for (const side of [-1, 1]) piece(parent, stone, drift, [0.037, 0.068, 0.03],
      [x + side * 0.036, y + h + 0.076, z + dz], false).rotation.z = -side * 0.57;
  }
  for (const [x, dz] of [[-1.34, 1.08], [-0.35, 1.28], [1.52, -0.25]]) {
    if (winter) piece(parent, stone, snow, [0.33, 0.061, 0.28], [x, y + 0.04, z + dz], false);
    else for (const side of [-1, 0, 1]) {
      const h = side ? 0.22 : 0.34;
      piece(parent, wick, willow, [0.025, h, 0.025], [x + side * 0.17, y + h / 2, z + dz], false);
      piece(parent, stone, side ? cream : rose, [0.106, 0.082, 0.11], [x + side * 0.17, y + h, z + dz], false);
    }
  }
}

function potteryYard(parent: T.Group, site: number, season: Season) {
  const { z } = siteCenter;
  const y = forestFloor;
  piece(parent, clearingShape, workGround, [2.85, 1, 1.79], [0, y + 0.012, z], false);
  const kiln = new T.Group();
  kiln.position.set(-0.31, y, z - 0.39);
  kiln.rotation.y = -0.23;
  parent.add(kiln);
  piece(kiln, cylinder, bark, [1.06, 0.18, 1.06], [0, 0.105, 0]);
  piece(kiln, kilnDome, clay, [1.01, 1.43, 1.01], [0, 0.18, 0]);
  piece(kiln, wick, timber, [0.32, 0.91, 0.32], [0, 1.85, -0.16]);
  piece(kiln, cylinder, clay, [0.32, 0.16, 0.32], [0, 2.29, -0.16]);
  piece(kiln, cylinder, coal, [0.235, 0.02, 0.235], [0, 2.37, -0.16], false);
  // The arched firebox faces the trail, with alternating bricks around the mouth.
  piece(kiln, oval, coal, [0.53, 0.56, 0.15], [0, 0.48, 0.96], false);
  piece(kiln, box, coal, [0.95, 0.41, 0.18], [0, 0.28, 1], false);
  for (let i = -5; i <= 5; i++) {
    const angle = i * Math.PI / 10;
    piece(kiln, box, i % 2 ? wood : wicker, [0.19, 0.18, 0.24],
      [0.56 * Math.sin(angle), 0.49 + 0.56 * Math.cos(angle), 1.005]).rotation.z = -angle;
  }
  for (const side of [-1, 1]) {
    piece(kiln, box, wood, [0.18, 0.31, 0.25], [side * 0.56, 0.25, 1]);
    firewood(kiln, side * 0.16, 0.22, 1.15, 0.58, 0.093, side * 0.25);
    const tip = piece(kiln, pineTier, flame, [0.17, 0.4, 0.10], [side * 0.17, 0.43, 1.13], false);
    tip.rotation.z = side * 0.18;
    tip.userData.tint = flameTints[0];
  }
  const middle = piece(kiln, pineTier, flame, [0.19, 0.56, 0.11], [0, 0.53, 1.155], false);
  middle.rotation.z = -0.16;
  middle.userData.tint = flameTints[1];
  piece(kiln, pineTier, flame, [0.095, 0.31, 0.06], [0, 0.39, 1.225], false).userData.tint = flameTints[2];
  // Stoking port on the side of the dome, in line with the back row's armful.
  const stoker = workSlot({ kind: "pottery", site, seat: 2 });
  const { target } = stoker;
  const port = new T.Group();
  port.position.set(target.x + 0.15, y + 0.62, target.z + 0.045);
  port.rotation.y = workPlace(stoker).face;
  parent.add(port);
  piece(port, cylinder, timber, [0.285, 0.4, 0.285], [0, 0, 0.19]).rotation.x = Math.PI / 2;
  piece(port, cylinder, coal, [0.217, 0.032, 0.217], [0, 0, -0.02], false).rotation.x = Math.PI / 2;
  port.name = "stoking port";
  for (const [dx, h] of [[0, 0.15], [0.28, 0.15], [0.14, 0.38]]) {
    firewood(parent, target.x + dx, y + h, z + 0.85, 0.77, 0.138, -0.24);
  }
  for (const [x, dz, r, height, color] of [
    [0.60, 1.13, 0.25, 0.45, glaze], [1.24, 0.72, 0.34, 0.71, clay],
    [1.12, 1.31, 0.23, 0.31, cream], [1.40, -0.64, 0.32, 0.59, glaze], [1.03, -1.18, 0.27, 0.78, clay],
  ] as const) {
    piece(parent, clayPot, color, [r, height, r], [x, y + 0.025, z + dz]);
    piece(parent, wickerBand, color === cream ? glaze : cream, [r, 0.61, r], [x, y + height * 0.42 + 0.025, z + dz], false);
    piece(parent, wickerBand, color === clay ? glaze : clay, [r * 0.65, 0.52, r * 0.65], [x, y + height + 0.02, z + dz], false);
  }
  for (const dx of [-1.57, 1.67]) {
    if (season === "winter") piece(parent, stone, snow, [0.38, 0.068, 0.29], [dx, y + 0.036, z], false);
    else fern(parent, dx, z, 0.72, site + dx);
  }
}

function cap(parent: T.Group, x: number, y: number, z: number, size: number, color: number) {
  piece(parent, wick, gills, [size * 0.28, size * 0.68, size * 0.28], [x, y + size * 0.34, z], false);
  piece(parent, wick, gills, [size * 0.86, size * 0.12, size * 0.78], [x, y + size * 0.64, z], false);
  piece(parent, mushroomCap, mushroomColors[color], [size, size * 0.48, size * 0.88], [x, y + size * 0.69, z]);
}

function wickerBasket(parent: T.Group, x: number, y: number, z: number, radius: number, height: number, handle: boolean) {
  piece(parent, wickerShell, wicker, [radius, height, radius * 0.8], [x, y, z]);
  for (const [level, width] of [[0.25, 0.83], [0.55, 0.9], [0.92, 0.99]]) {
    piece(parent, wickerBand, level > 0.9 ? weave : endgrain,
      [radius * width, 0.31, radius * width * 0.8], [x, y + height * level, z], false);
  }
  if (handle) piece(parent, wickerHandle, weave,
    [radius * 0.91, radius * 1.14, radius * 0.73], [x, y + height * 0.88, z]).rotation.y = -0.31;
}

function leaningLog(parent: T.Group, x: number, z: number, height: number, angle: number, seed: number) {
  const log = new T.Group();
  log.position.set(x, forestFloor + 0.035, z);
  log.rotation.z = angle;
  log.rotation.x = -0.14;
  parent.add(log);
  piece(log, cylinder, bark, [0.19, height, 0.19], [0, height / 2, 0]);
  piece(log, cylinder, endgrain, [0.167, 0.014, 0.167], [0, height, 0]);
  piece(log, cylinder, timber, [0.071, 0.017, 0.067], [0.013, height, 0.008], false);
  piece(log, box, willow, [0.075, height * 0.34, 0.044], [0.13, height * 0.28, 0.138], false).rotation.z = -0.09;
  for (let index = 0; index < 3; index++) {
    const dx = (index - 1) * 0.125;
    cap(log, dx, height * (0.35 + index * 0.20) + random(seed + index) * 0.07,
      index % 2 ? 0.19 : 0.17, 0.122 + random(seed - index) * 0.061, (seed + index) % 3);
  }
}

function mushroomGrove(parent: T.Group, site: number, season: Season) {
  const { z } = siteCenter;
  const y = forestFloor;
  piece(parent, clearingShape, bank, [2.85, 1, 1.87], [0, y + 0.012, z], false);
  piece(parent, clearingShape, soil, [1.78, 1, 1.46], [0, y + 0.016, z - 0.12], false);
  // A high crown shades the rack from behind, above the caps and the reach of the hands.
  const shade = new T.Group();
  shade.name = "mushroom shade tree";
  shade.scale.y = 1.48;
  shade.position.set(-0.30, y * (1 - shade.scale.y), z - 1.22);
  parent.add(shade);
  groveTree(shade, 0, 0, 0.92, site + 53, season);
  twig(parent, [-1.28, y + 1.01, z - 0.65], [1.31, y + 1.04, z - 0.73], 0.088, bark);
  for (let index = 0; index < 5; index++) {
    const x = (index - 2) * 0.58;
    leaningLog(parent, x, z - 0.42 + (index % 2) * 0.12, 0.94 + random(site + index) * 0.50,
      index < 2 ? -0.32 : 0.31, site + index);
  }
  const front = workSlot({ kind: "mushroom", site, seat: 0 }).target;
  const rear = workSlot({ kind: "mushroom", site, seat: 2 }).target;
  leaningLog(parent, front.x + 0.12, front.z + 0.06, 1.02, -0.27, site + 4);
  leaningLog(parent, rear.x + 0.05, rear.z + 0.04, 0.99, -0.24, site + 7);
  const turning = workSlot({ kind: "mushroom", site, seat: 1 }).target;
  for (const dz of [-0.28, 0.20]) firewood(parent, turning.x - 0.20, y + 0.14, turning.z + dz, 0.69, 0.14, Math.PI / 2);
  const sorting = workSlot({ kind: "mushroom", site, seat: 3 }).target;
  wickerBasket(parent, sorting.x - 0.26, y + 0.02, sorting.z, 0.34, 0.19, true);
  wickerBasket(parent, 0.78, y + 0.02, z + 0.94, 0.43, 0.24, true);
  for (const [dx, dz, size] of [[0.61, 0.98, 0.17], [0.79, 0.84, 0.18], [0.92, 1.02, 0.15]]) {
    cap(parent, dx, y + 0.07, z + dz, size, Math.round(dx * 7) % 3);
  }
  for (const [dx, dz] of [[-1.97, 0.04], [0.16, 1.34], [1.91, -0.10]]) {
    if (season === "winter") piece(parent, stone, snow, [0.31, 0.052, 0.23], [dx, y + 0.02, z + dz], false);
    else fern(parent, dx, z + dz, 0.73, site + dx);
  }
}

function basketClearing(parent: T.Group, site: number, season: Season) {
  const { z } = siteCenter;
  const y = forestFloor;
  piece(parent, clearingShape, bank, [2.96, 1, 1.93], [0, y + 0.012, z], false);
  for (let seat = 0; seat < seatsPerSite; seat++) {
    const slot = workSlot({ kind: "basket", site, seat });
    const { worker } = slot;
    if (basketSeat(slot) === "stump") {
      const stump = new T.Group();
      stump.name = `basket stump ${seat}`;
      parent.add(stump);
      piece(stump, cylinder, bark, [0.31, basketStumpHeight, 0.28],
        [worker.x, y + basketStumpHeight / 2, worker.z]);
      piece(stump, cylinder, endgrain, [0.28, 0.021, 0.25],
        [worker.x, y + basketStumpHeight - 0.0105, worker.z]);
      piece(stump, cylinder, wood, [0.17, 0.009, 0.15],
        [worker.x + 0.021, y + basketStumpHeight, worker.z - 0.024], false);
      continue;
    }
    const blanket = new T.Group();
    const { face } = workPlace(slot);
    blanket.position.set(worker.x + Math.sin(face) * 0.40, y, worker.z + Math.cos(face) * 0.40);
    blanket.rotation.y = face;
    parent.add(blanket);
    piece(blanket, box, mat, [1.16, 0.028, 1.58], [0, 0.018, 0], false);
    for (const line of [-0.70, -0.61, 0.61, 0.70]) {
      piece(blanket, box, weave, [1.15, 0.008, 0.029], [0, 0.034, line], false);
    }
  }
  // Split willow fans out from the two ties, with the finished baskets facing the trail.
  for (let reed = 0; reed < 12; reed++) {
    const dx = (reed - 5.5) * 0.084;
    twig(parent, [-0.90 + dx * 0.48, y + 0.085 + (reed % 3) * 0.023, z + 0.81],
      [-0.69 + dx * 1.62, y + 0.063, z - 0.63 - random(reed + site) * 0.35],
      0.022, reed % 3 === 0 ? wicker : willow, false, wick);
  }
  for (const dz of [0.55, 0.31]) piece(parent, box, weave, [0.38, 0.045, 0.062], [-0.86, y + 0.12, z + dz], false);
  wickerBasket(parent, 0.27, y + 0.013, z + 0.62, 0.51, 0.31, true);
  wickerBasket(parent, 0.61, y + 0.013, z - 0.40, 0.42, 0.22, false);
  wickerBasket(parent, -0.07, y + 0.013, z - 1.27, 0.31, 0.17, true);
  if (season === "winter") {
    for (const side of [-1, 1]) piece(parent, stone, snow, [0.51, 0.06, 0.33], [side * 1.25, y + 0.03, z + 1.38], false);
  }
}

// Bushes all around, also where nobody picks yet, and a barrow for the harvest in the middle.
function berryGarden(parent: T.Group, x: number, z: number, site: number, plants: Map<T.Group, number>, winter: boolean) {
  piece(parent, clearingShape, bank, [3.05, 1, 2.08], [x, forestFloor + 0.012, z], false);
  for (let seat = 0; seat < seatsPerSite; seat++) {
    const { target, index } = workSlot({ kind: "gather", site, seat });
    const bush = berryBush(parent, target.x, target.z, index, winter);
    if (workRole("gather", seat) === "pick") plants.set(bush, index);
  }
  barrow(parent, x, z);
}

function creel(parent: T.Group, x: number, y: number, z: number) {
  piece(parent, cylinder, endgrain, [0.18, 0.36, 0.18], [x, y + 0.18, z]);
  for (const height of [0.10, 0.23, 0.36]) {
    piece(parent, cylinder, wood, [0.19, 0.042, 0.19], [x, y + height, z]);
  }
  piece(parent, cylinder, bark, [0.147, 0.018, 0.147], [x, y + 0.385, z]);
}

function berryBush(parent: T.Group, x: number, z: number, seed: number, winter: boolean) {
  const bush = new T.Group();
  bush.position.set(x, 0, z);
  parent.add(bush);
  const side = Math.sign(x);
  const y = forestFloor;
  // The side towards the resident is the same on every bush, so that a hand always finds berries.
  const lobes: [number, number, number, number][] = [
    [0, 0.42, 0, 0.55], [-side * 0.081, 0.78, 0.04, 0.36], [side * 0.22, 0.60, -0.30, 0.42],
    [side * 0.26, 0.50 + random(seed) * 0.1, 0.30, 0.43], [side * 0.18, 0.92 + random(seed + 3) * 0.12, -0.06, 0.29],
  ];
  const dot = (dx: number, dy: number, dz: number) =>
    piece(bush, oval, berries, [0.062, 0.06, 0.062], [dx, y + dy, dz], false);
  const picks = [[0.40, 0.94, 0.17], [0.38, 0.99, 0.02], [0.51, 0.62, 0.18], [0.50, 0.55, 0.06], [0.45, 0.78, 0.27]];
  if (winter) {
    for (const [index, [dx, dy, dz]] of lobes.entries()) {
      twig(bush, [0, y + 0.09, 0], [dx, y + dy, dz], 0.033, index % 2 ? endgrain : bark, false);
      dot(dx, dy, dz);
      dot(dx + side * 0.07, dy - 0.035, dz + 0.04);
    }
    for (const [forward, height, near] of picks) {
      twig(bush, [0, y + 0.23, 0], [-side * forward, y + height, near], 0.024, bark, false);
      dot(-side * forward, height, near);
    }
    piece(bush, stone, snow, [0.64, 0.087, 0.47], [0, y + 0.036, 0], false).rotation.y = seed;
    return bush;
  }
  for (const [index, [dx, dy, dz, radius]] of lobes.entries()) {
    piece(bush, stone, fir[index % 2 ? 3 : 2], [radius, radius * 0.88, radius], [dx, y + dy, dz]).rotation.y = seed + index * 1.3;
  }
  for (const [forward, height, near] of picks) {
    dot(-side * forward, height, near);
  }
  for (const [index, [dx, dy, dz, radius]] of lobes.entries()) {
    for (let spot = 0; spot < 4; spot++) {
      // The front and the top, where they can be seen.
      const turn = (spot - 1.5) * 0.62 + random(seed + index * 5 + spot) * 0.4;
      const height = 0.12 + 0.62 * random(seed * 3 + index + spot * 7);
      const across = Math.sqrt(1 - height * height) * radius * 0.96;
      dot(dx + Math.sin(turn) * across, dy + height * radius * 0.88, dz + Math.cos(turn) * across);
    }
  }
  return bush;
}

function barrow(parent: T.Group, x: number, z: number) {
  const cart = new T.Group();
  cart.position.set(x, forestFloor, z);
  cart.rotation.y = 0.42;
  parent.add(cart);
  piece(cart, box, timber, [0.56, 0.05, 0.74], [0, 0.30, 0]);
  for (const side of [-1, 1]) {
    piece(cart, box, wood, [0.05, 0.25, 0.80], [side * 0.29, 0.43, 0]).rotation.z = -side * 0.16;
    piece(cart, box, wood, [0.60, 0.25, 0.05], [0, 0.43, side * 0.39]);
    piece(cart, box, timber, [0.05, 0.055, 0.62], [side * 0.25, 0.42, -0.66]).rotation.x = 0.17;
    piece(cart, box, timber, [0.06, 0.34, 0.06], [side * 0.22, 0.15, -0.26]);
  }
  piece(cart, cylinder, timber, [0.17, 0.07, 0.17], [0, 0.17, 0.52]).rotation.z = Math.PI / 2;
  piece(cart, cylinder, endgrain, [0.065, 0.085, 0.065], [0, 0.17, 0.52]).rotation.z = Math.PI / 2;
  piece(cart, oval, berries, [0.27, 0.15, 0.36], [0, 0.52, 0]);
  for (let index = 0; index < 14; index++) {
    const angle = index * 2.4, reach = Math.sqrt(index / 14);
    piece(cart, oval, berries, [0.066, 0.062, 0.066],
      [Math.sin(angle) * reach * 0.23, 0.66 - reach * 0.08, Math.cos(angle) * reach * 0.31], false);
  }
}

// One pot for all, hung over a fire whose shape stays put as the seats fill up.
function hearth(parent: T.Group, x: number, z: number, site: number, plants: Map<T.Group, number>) {
  const y = forestFloor;
  const { rim, height } = potRing;
  piece(parent, clearingShape, workGround, [2.15, 1, 1.72], [x, y + 0.012, z], false);
  piece(parent, clearingShape, soil, [0.86, 1, 0.80], [x, y + 0.019, z], false);
  const light = piece(parent, ground, glow, [6.4, 5.0, 1], [x, y + 0.045, z + 0.25], false);
  light.rotation.x = -Math.PI / 2;
  for (let index = 0; index < 13; index++) {
    const angle = index * Math.PI * 2 / 13;
    const size = 0.13 + random(index + 5) * 0.045;
    piece(parent, stone, rocks[index % 3], [size, size * 0.72, size * 0.9],
      [x + Math.sin(angle) * 0.83, y + 0.06, z + Math.cos(angle) * 0.77]).rotation.y = angle;
  }
  for (const angle of [0.45, 1.55, 2.6]) firewood(parent, x, y + 0.10, z, 1.02, 0.075, angle);
  for (let index = 0; index < 6; index++) {
    const angle = index * Math.PI / 3 + 0.3;
    fireTongue(parent, x + Math.sin(angle) * 0.53, z + Math.cos(angle) * 0.50, 0.31 + random(index) * 0.10, index);
  }
  for (let seat = 0; seat < seatsPerSite; seat++) {
    const { worker, index } = workSlot({ kind: "cook", site, seat });
    const angle = Math.atan2(worker.x, worker.z - z) * 0.62;
    const tongue = fireTongue(parent, x + Math.sin(angle) * 0.40, z + Math.cos(angle) * 0.56, 0.43, seat);
    const role = workRole("cook", seat);
    if (role === "stir" || role === "tend") plants.set(tongue, index);
  }
  piece(parent, oval, iron, [rim * 0.97, 0.25, rim * 0.97], [x, y + height - 0.27, z]);
  piece(parent, cylinder, iron, [rim * 0.97, 0.27, rim * 0.97], [x, y + height - 0.15, z]);
  piece(parent, cylinder, iron, [rim, 0.055, rim], [x, y + height - 0.03, z]);
  // The rim right below it would draw its shadow map over the soup in stripes.
  piece(parent, cylinder, soup, [rim * 0.89, 0.012, rim * 0.89], [x, y + height + 0.002, z], false).receiveShadow = false;
  for (let index = 0; index < 5; index++) {
    const angle = index * 2.4 + 0.5, reach = 0.13 + index * 0.085;
    piece(parent, oval, index % 2 ? shrubs[1] : pistil, [0.065, 0.02, 0.05],
      [x + Math.sin(angle) * reach, y + height + 0.012, z + Math.cos(angle) * reach], false).rotation.y = angle;
  }
  const top = 2.36;
  for (const [dx, dz] of [[-1.03, 0], [1.03, 0], [0, -1.05]]) {
    const pole = piece(parent, cylinder, timber, [0.05, Math.hypot(dx, dz, top + 0.16), 0.05], [x + dx * 0.47, y + top * 0.53, z + dz * 0.47]);
    pole.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), new T.Vector3(-dx, top, -dz).normalize());
  }
  piece(parent, cylinder, iron, [0.018, top - height - 0.42, 0.018], [x, y + (top + height + 0.42) / 2, z]);
  for (const side of [-1, 1]) {
    piece(parent, cylinder, iron, [0.02, Math.hypot(rim * 0.94, 0.46), 0.02], [x + side * rim * 0.47, y + height + 0.21, z])
      .rotation.z = side * Math.atan2(rim * 0.94, 0.46);
  }
  // What goes into the fire and into the pot.
  for (const [dx, dy, dz] of [[-2.55, 0.10, -0.12], [-2.52, 0.10, 0.14], [-2.53, 0.29, 0.01]]) {
    firewood(parent, x + dx, y + dy, z + dz, 0.74, 0.10, Math.PI / 2 + 0.1);
  }
  const basketX = x + 2.5;
  piece(parent, cylinder, wood, [0.29, 0.22, 0.25], [basketX, y + 0.12, z]);
  piece(parent, cylinder, timber, [0.32, 0.05, 0.28], [basketX, y + 0.23, z]);
  for (let index = 0; index < 7; index++) {
    const angle = index * 2.4, reach = Math.sqrt(index / 7) * 0.19;
    piece(parent, oval, [pistil, shrubs[1], berries][index % 3], [0.095, 0.085, 0.09],
      [basketX + Math.sin(angle) * reach, y + 0.29 - reach * 0.12, z + Math.cos(angle) * reach], false);
  }
}

function fireTongue(parent: T.Group, x: number, z: number, height: number, seed: number) {
  const tongue = new T.Group();
  tongue.position.set(x, 0, z);
  parent.add(tongue);
  for (const [layer, share] of [1, 0.62].entries()) {
    const blade = piece(tongue, pineTier, flame, [0.13 * share, height * share, 0.11 * share],
      [0, forestFloor + 0.09 + height * share / 2, 0.035 * layer], false);
    blade.rotation.y = seed;
    blade.userData.tint = flameTints[layer ? 2 : seed % 2];
  }
  return tongue;
}

function prepareWood(parent: T.Group, slot: WorkSlot) {
  const { kind, seat, worker, target, index } = slot;
  const role = workRole(kind, seat);
  if (role === "split") {
    choppingBlock(parent, target.x, target.z, index);
    return;
  }
  if (role === "carry") {
    const side = Math.sign(worker.x);
    firewood(parent, worker.x + side * 0.26, forestFloor + 0.13, worker.z - 0.55, 0.91, 0.13, side * 1.17);
    firewood(parent, worker.x + side * 0.16, forestFloor + 0.31, worker.z - 0.61, 0.79, 0.12, side * 1.48);
    return;
  }
  // Coordinates from the person facing the wood, the same as for their tools.
  const supplies = new T.Group();
  supplies.name = `${role} supplies`;
  supplies.position.set(worker.x, forestFloor, worker.z);
  supplies.rotation.y = Math.atan2(target.x - worker.x, target.z - worker.z);
  parent.add(supplies);
  switch (role) {
    case "saw":
      for (const x of [-0.27, 0.30]) {
        firewood(supplies, x, 0.14, 0.90, 0.69, 0.135, 0.05);
        firewood(supplies, x, 0.28, 0.90, 0.32, 0.095, 0);
      }
      firewood(supplies, 0.03, 0.415, 0.92, 0.89, 0.124, Math.PI / 2);
      break;
    case "strip":
      firewood(supplies, 0, 0.14, 0.71, 0.72, 0.11, Math.PI / 2);
      firewood(supplies, 0, 0.26, 0.82, 0.72, 0.11, Math.PI / 2);
      firewood(supplies, 0, 0.43, 0.94, 0.63, 0.128, 0);
      break;
    case "sweep":
      for (let chip = 0; chip < 11; chip++) {
        const x = random(index + chip * 2) * 0.74 - 0.37;
        const z = 0.46 + random(index + chip * 7) * 0.51;
        piece(supplies, box, chip % 2 ? wood : endgrain, [0.08, 0.024, 0.038], [x, 0.029, z], false).rotation.y = chip;
      }
      break;
    case "stack":
      for (const [x, y, z] of [[-0.24, 0.13, 0.68], [-0.29, 0.25, 0.74], [0.15, 0.13, 0.70], [0.12, 0.33, 0.70], [0.07, 0.53, 0.70]]) {
        firewood(supplies, x, y, z, 0.68, 0.102, Math.PI / 2);
      }
      break;
    case "bundle":
      for (let stick = 0; stick < 6; stick++) {
        firewood(supplies, -0.02, 0.089 + Math.floor(stick / 3) * 0.095,
          0.79 + stick % 3 * 0.105, 0.65 + stick % 2 * 0.12, 0.05, Math.PI / 2);
      }
      break;
    case "sort":
      for (const [index, length] of [0.49, 0.70, 0.96].entries()) {
        const x = -0.27 + index * 0.245;
        const shape = piece(supplies, cylinder, bark, [0.104, length, 0.104], [x, length / 2, 0.99]);
        shape.rotation.z = 0.10 - index * 0.09;
        piece(supplies, cylinder, wood, [0.098, 0.017, 0.098],
          [x - Math.sin(shape.rotation.z) * length / 2, length, 0.99]).rotation.z = shape.rotation.z;
      }
      break;
  }
}

function choppingBlock(parent: T.Group, x: number, z: number, seed: number) {
  const y = forestFloor;
  piece(parent, cylinder, bark, [0.40, 0.45, 0.36], [x, y + 0.225, z]);
  piece(parent, cylinder, wood, [0.37, 0.027, 0.33], [x, y + 0.451, z]);
  piece(parent, cylinder, endgrain, [0.25, 0.013, 0.23], [x - 0.037, y + 0.468, z]);
  piece(parent, cylinder, wood, [0.20, 0.014, 0.18], [x - 0.045, y + 0.474, z]);
  for (let root = 0; root < 5; root++) {
    const angle = root * Math.PI * 0.4 + seed;
    piece(parent, oval, bark, [0.115, 0.11, 0.31],
      [x + 0.30 * Math.sin(angle), y + 0.072, z + 0.30 * Math.cos(angle)]).rotation.y = angle;
  }
  piece(parent, cylinder, bark, [0.14, 0.25, 0.13], [x, y + 0.60, z]);
  piece(parent, cylinder, wood, [0.132, 0.018, 0.123], [x, y + 0.727, z]);
  for (let chip = 0; chip < 8; chip++) {
    const angle = chip * 2.4;
    const reach = 0.46 + random(seed + chip) * 0.31;
    piece(parent, box, chip % 2 ? wood : endgrain, [0.08, 0.032, 0.036],
      [x + Math.sin(angle) * reach, y + 0.03, z + Math.cos(angle) * reach], false).rotation.y = angle;
  }
}

function firewood(parent: T.Group, x: number, y: number, z: number, length: number, radius: number, angle: number) {
  const log = new T.Group();
  log.position.set(x, y, z);
  log.rotation.y = angle;
  parent.add(log);
  piece(log, cylinder, bark, [radius, length, radius], [0, 0, 0]).rotation.x = Math.PI / 2;
  for (const end of [-1, 1]) {
    piece(log, cylinder, wood, [radius * 0.91, 0.014, radius * 0.91], [0, 0, end * length / 2])
      .rotation.x = Math.PI / 2;
    piece(log, cylinder, endgrain, [radius * 0.49, 0.014, radius * 0.49], [0.012, 0, end * (length / 2 + 0.007)])
      .rotation.x = Math.PI / 2;
  }
}

function woodStore(parent: T.Group, x: number, z: number, rows: number) {
  const y = forestFloor;
  for (const half of [-1, 1]) {
    for (let row = 0; row < rows; row++) {
      const columns = rows + 1 - row;
      for (let column = 0; column < columns; column++) {
        firewood(parent, x + (column - (columns - 1) / 2) * 0.27, y + 0.15 + row * 0.215, z + half * 0.55,
          0.93 + (row + column) % 3 * 0.06, 0.145, half * 0.05 - column * 0.03);
      }
    }
  }
}

function gardenBed(parent: T.Group, x: number, z: number, site: number, plants: Map<T.Group, number>, winter: boolean) {
  const y = forestFloor;
  const width = 1.46, depth = 1.36;
  piece(parent, clearingShape, soil, [width, 1, depth], [x, y + 0.018, z], false);
  for (let index = 0; index < 26; index++) {
    const angle = index * Math.PI / 13;
    const scale = 0.10 + random(index) * 0.055;
    piece(parent, stone, rocks[index % 3], [scale, scale * 0.55, scale * 0.78],
      [x + Math.cos(angle) * width, y + 0.052, z + Math.sin(angle) * depth]).rotation.y = angle;
  }
  if (winter) {
    // The beds keep hardy greens under hinged frames. Leave the front open for the workers' tools.
    for (const side of [-1, 1]) {
      piece(parent, box, timber, [0.13, 0.26, 2.33], [x + side * 1.22, y + 0.13, z], false);
      piece(parent, box, snow, [0.16, 0.055, 2.29], [x + side * 1.22, y + 0.28, z], false);
    }
    const lid = new T.Group();
    lid.position.set(x, y + 0.60, z - 1.18);
    lid.rotation.x = -0.98;
    parent.add(lid);
    piece(lid, box, wood, [2.48, 0.06, 1.06], [0, 0, 0], false);
    for (const panel of [-1, 0, 1]) {
      piece(lid, box, ice, [0.72, 0.043, 0.87], [panel * 0.78, 0.035, 0], false);
    }
  }
  const barrelZ = z - depth - 0.42;
  piece(parent, cylinder, timber, [0.26, 0.40, 0.26], [x, y + 0.20, barrelZ]);
  for (const height of [0.10, 0.35]) {
    piece(parent, cylinder, iron, [0.27, 0.055, 0.27], [x, y + height, barrelZ]);
  }
  piece(parent, cylinder, creekEdge, [0.225, 0.025, 0.225], [x, y + 0.40, barrelZ]);
  for (const across of [-0.28, 0.28]) {
    piece(parent, oval, endgrain, [0.105, 0.03, 0.84], [x + across, y + 0.037, z], false);
    for (const along of [-0.57, -0.24, 0.10, 0.44, 0.69]) {
      for (const side of [-1, 1]) {
        piece(parent, oval, shrubs[side < 0 ? 1 : 2], [0.058, 0.11, 0.036],
          [x + across + side * 0.046, y + 0.13, z + along], false).rotation.z = -side * 0.62;
      }
    }
  }
  for (let seat = 0; seat < seatsPerSite; seat++) {
    const slot = workSlot({ kind: "water", site, seat });
    const role = workRole(slot.kind, seat);
    if (role === "pour") {
      const { x, z, stem } = wateringFlower(slot);
      plants.set(flowerPatch(parent, x, z, slot.index, stem, winter)!, slot.index);
      continue;
    }
    const row = new T.Group();
    row.position.set(slot.worker.x, y, slot.worker.z);
    row.rotation.y = Math.atan2(slot.target.x - slot.worker.x, slot.target.z - slot.worker.z);
    parent.add(row);
    piece(row, clearingShape, soil, [0.43, 1, 0.60], [0, 0.027, 0.98], false);
    if (role === "weed") {
      for (const [across, forward] of [[-0.23, 0.70], [0.19, 0.93], [-0.13, 1.29]]) {
        for (const side of [-1, 1]) {
          piece(row, oval, shrubs[2], [0.025, 0.11, 0.026], [across + side * 0.026, 0.091, forward], false).rotation.z = -side * 0.53;
        }
      }
    } else if (role === "sow") {
      for (const across of [-0.24, 0, 0.24]) {
        piece(row, oval, endgrain, [0.056, 0.032, 0.36], [across, 0.048, 0.89], false);
        piece(row, oval, birch, [0.045, 0.023, 0.040], [across, 0.076, 0.62], false);
      }
    } else if (role === "harvest") {
      for (const [across, forward] of [[0.13, 0.72], [-0.26, 1.32], [0.28, 1.13]]) {
        for (let leaf = 0; leaf < 4; leaf++) {
          const angle = leaf * Math.PI / 2 + 0.34;
          const green = piece(row, oval, shrubs[leaf % 2], [0.067, 0.14, 0.045],
            [across + Math.sin(angle) * 0.08, 0.125, forward + Math.cos(angle) * 0.08], false);
          green.rotation.set(0.78, angle, 0, "YXZ");
        }
      }
      const stem = piece(row, cylinder, shrubs[2], [0.018, 0.29, 0.018], [0.20, 0.335, 0.68], false);
      stem.name = "carrot tops";
      for (const side of [-1, 1]) {
        piece(row, oval, shrubs[1], [0.036, 0.109, 0.035],
          [0.20 + side * 0.047, 0.41, 0.68], false).rotation.z = -side * 0.47;
      }
    }
  }
}

// Beside the log bench. The stem at the outer corner bends when the user's own resident waters it. Stems of a
// worksite count from 0, so these have the numbers below.
export const waysideStem = (side: number) => side < 0 ? -1 : -2;

export function waysideFlowerHeight(site: number, side: number) {
  return patchFlowerHeight(site * 2 + (side > 0 ? 1 : 0), side < 0 ? 3 : 5);
}

export function buildWaysideFlowers(parent: T.Group, site: number, plants: Map<T.Group, number>, sample: SeasonSample) {
  for (const side of [-1, 1]) {
    const seed = site * 2 + (side > 0 ? 1 : 0);
    const x = side * waysideFlowers.x, z = waysideFlowers.z;
    if (sample.current === "winter") {
      forestLitter(parent, x, z, 1.2, seed, "winter");
      fern(parent, x + 0.23, z, 0.68, seed);
      continue;
    }
    plants.set(flowerPatch(parent, x, z, seed, side < 0 ? 3 : 5, false, seasonFor(sample, random(seed)) === "spring" ? 0.15 : 0.11)!,
      waysideStem(side));
  }
}

export function patchFlowerHeight(seed: number, index: number) {
  return 0.29 + random(seed + index) * 0.30;
}

function flowerPatch(parent: T.Group, x: number, z: number, seed: number, bending?: number, hardy = false, size = 0.11) {
  const sprout = (where: T.Group, x: number, top: number, z: number, color: number) => {
    if (!hardy) return flower(where, x, top, z, size, color);
    piece(where, cylinder, shrubs[1], [0.032, top - forestFloor, 0.031], [x, (top + forestFloor) / 2, z], false);
    for (let leaf = 0; leaf < 4; leaf++) {
      const angle = leaf * Math.PI / 2 + color;
      piece(where, oval, shrubs[1 + leaf % 2], [0.075, 0.035, 0.17],
        [x + Math.sin(angle) * 0.10, top - leaf % 2 * 0.08, z + Math.cos(angle) * 0.10], false).rotation.set(-0.45, angle, 0, "YXZ");
    }
  };
  let plant: T.Group | undefined;
  for (let index = 0; index < 6; index++) {
    const stemX = x + (index % 3 - 1) * 0.36;
    const stemZ = z + (index < 3 ? -0.2 : 0.2);
    const top = forestFloor + patchFlowerHeight(seed, index);
    const color = (seed + Math.floor(index / 3)) % blooms.length;
    if (index === bending) {
      plant = new T.Group();
      plant.position.set(stemX, 0, stemZ);
      parent.add(plant);
      sprout(plant, 0, top, 0, color);
    } else sprout(parent, stemX, top, stemZ, color);
  }
  return plant;
}

function forestLitter(parent: T.Group, x: number, z: number, size: number, seed: number, season: Season) {
  if (season === "winter") {
    piece(parent, stone, seed % 3 ? snow : drift, [size * 0.82, size * 0.092, size * 0.57],
      [x, forestFloor + 0.012, z], false).rotation.y = random(seed) * 6.28;
  } else {
    for (let leaf = 0; leaf < 5; leaf++) {
      const dx = random(seed * 7 + leaf) - 0.5;
      const dz = random(seed * 7 - leaf - 13) - 0.5;
      piece(parent, fallenLeaf(), fallen[Math.abs((seed + leaf) % 4)], [0.15 * size, 0.08, 0.19 * size],
        [x + dx * size * 1.45, forestFloor + 0.027, z + dz * size], false).rotation.y = dx * 12.56;
    }
  }
}

export function buildForestEdge(
  parent: T.Group, origin: number, start: number, end: number, hasBench: boolean, fishingSites: ReadonlySet<number>, sample: SeasonSample,
) {
  const growth = (seed: number) => seasonFor(sample, random(seed + 671));
  const foregroundTree = (x: number, z: number, scale: number, seed: number) => {
    const position = foregroundTreeX(origin + x, 1.51 * scale + 0.08, fishingSites);
    if (position === undefined) fern(parent, x, z, scale, seed);
    else groveTree(parent, position - origin, z, scale, seed, growth(seed));
  };
  for (let index = Math.ceil(start / 1.88); index * 1.88 < end; index++) {
    const seed = index * 11;
    const x = index * 1.88 - origin;
    const edge = -6.7 - random(seed) * 2.4;
    const scale = 0.95 + random(seed + 2) * 0.71;
    if (!hasBench || Math.abs(x - treeBench.x) > 1.67) {
      const reach = (index % 4 === 0 ? 1.51 : 1.21) * scale;
      const z = hasBench ? Math.min(edge, treeWalkFront - 0.38 - reach) : edge;
      if (index % 4 === 0) groveTree(parent, x, z, scale, seed, growth(seed));
      else pine(parent, x, z, scale, seed, growth(seed));
    }
    // Leave the front of the shared shelter open so residents resting there can be seen.
    if (index % 3 === 1 && index !== 1) foregroundTree(x + 0.6, 7.7 + random(seed + 1) * 1.2, scale * 0.68, seed + 5);
  }
  if (origin === 0) {
    pine(parent, -9.3, -2.6, 1.11, 34, growth(34));
    groveTree(parent, -11.2, 0.1, 1.12, 14, growth(14));
    pine(parent, -8.3, 6.7, 0.88, 72, growth(72));
    foregroundTree(8.9, 6.9, 0.89, 59);
  }

  for (let index = Math.ceil(start / 0.61); index * 0.61 < end; index++) {
    const tuft = index * 9;
    const px = index * 0.61 - origin;
    const pz = index % 3 ? -5.4 - random(tuft + 1) * 3.2 : 7.0 + random(tuft + 1) * 2.9;
    const size = 0.50 + random(tuft + 2) * 0.60;
    const season = growth(tuft);
    if (pz > 0 || !nearTreeWalk(px, pz, 0.56 * size, hasBench)) {
      if (season === "autumn" || season === "winter") forestLitter(parent, px, pz, size, tuft, season);
      else fern(parent, px, pz, size, tuft);
    }
    if (index % 4 === 0 && (pz > 0 || !nearTreeWalk(px + 0.37, pz, 0.31, hasBench))) {
      piece(parent, stone, rocks[Math.abs(index % 3)], [0.31, 0.21, 0.23], [px + 0.37, forestFloor + 0.10, pz])
        .rotation.y = random(tuft + 3) * 3;
    }
    if (season === "spring" ? index % 2 === 0 || index % 3 === 0 : season === "summer" && index % 2 === 0) {
      const pz = 6.08 + random(tuft + 3) * 0.50;
      if (!nearGarden(origin + px + 0.16, pz)) flower(parent, px + 0.16, forestFloor + 0.18 + random(tuft + 1) * 0.23, pz,
        season === "spring" ? 0.116 : 0.074, Math.abs(index % 4));
    }
  }
}

function ribbon(
  parent: T.Group, material: T.Material, steps: number,
  edge: (fraction: number, side: number) => number[],
  bands = [-1, 1],
) {
  const coords: number[] = [];
  for (let index = 0; index < steps; index++) {
    const t = index / steps;
    const next = (index + 1) / steps;
    for (let row = 1; row < bands.length; row++) {
      const low = bands[row - 1], high = bands[row];
      const a = edge(t, low), b = edge(t, high), c = edge(next, low), d = edge(next, high);
      coords.push(...a, ...b, ...c, ...b, ...d, ...c);
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position", new T.Float32BufferAttribute(coords, 3));
  geometry.computeVertexNormals();
  piece(parent, geometry, material, [1, 1, 1], [0, 0, 0], false);
  return geometry;
}

export function buildForestPaths(parent: T.Group, origin: number, start: number, end: number, fishing: boolean, frost: number) {
  // Width and centerline are sampled in world coordinates on both sides of each chunk seam.
  const across = (material: T.Material, center: (x: number) => number, width: (x: number) => number, rise: number, bands?: number[]) =>
    ribbon(parent, material, Math.ceil((end - start) / 0.16), (fraction, side) => {
      const x = T.MathUtils.lerp(start, end, fraction);
      return [x - origin, forestFloor + rise, center(x) + side * width(x)];
    }, bands);
  const channel = fishing ? (x: number) => fishingCreekZ(x, origin) : creekZ;
  const waterWidth = (x: number) => creekWidth(x) * 0.77;
  const path = across(trail, trailZ, (x) => 0.59 + 0.057 * Math.sin(x * 2.6), 0.017);
  const paths = [
    across(bank, channel, (x) => creekWidth(x) + 0.22 + 0.07 * Math.sin(x * 3.1), 0.008),
    across(creekEdge, channel, creekWidth, 0.015),
    across(creek, channel, waterWidth, 0.020, [-1, -0.48, 0.08, 0.62, 1]),
  ];
  const surface = paths[2];
  const vertices = surface.getAttribute("position");
  const reflections = new Float32Array(vertices.count);
  for (let index = 0; index < vertices.count; index++) {
    const x = vertices.getX(index) + origin;
    const bank = (vertices.getZ(index) - channel(x)) / waterWidth(x);
    const patch = Math.max(0, 1 - Math.abs(bank - Math.sin(x * 0.84) * 0.51) / 0.68);
    reflections[index] = patch * (0.35 + 0.65 * Math.sin(x * 0.59 + 1) ** 2);
  }
  surface.setAttribute("reflection", new T.BufferAttribute(reflections, 1));
  if (frost) {
    const shelves = [-1, 1].map((side) => ribbon(parent, ice, Math.ceil((end - start) / 0.39), (fraction, edge) => {
      const x = T.MathUtils.lerp(start, end, fraction);
      const rime = (0.19 + 0.048 * Math.sin(x * 2.3 + side) + 0.035 * Math.cos(x * 5.1 + side)) * frost;
      return [x - origin, forestFloor + 0.024, channel(x) + creekWidth(x) * (side * (0.88 - rime) + edge * rime)];
    }));
    const joined = mergeGeometries(shelves)!;
    for (const child of [...parent.children]) {
      if (child instanceof T.Mesh && shelves.includes(child.geometry)) {
        child.geometry.dispose();
        child.removeFromParent();
      }
    }
    piece(parent, joined, ice, [1, 1, 1], [0, 0, 0], false);
    paths.push(joined);
  }
  if (origin === 0) {
    const south = ribbon(parent, trail, 60, (fraction, side) => {
      const x = T.MathUtils.lerp(-6.75, 7.15, fraction);
      const width = Math.min(1, Math.min(fraction, 1 - fraction) * 12) * 0.47;
      return [x, forestFloor + 0.016, southTrailZ(x) + side * width];
    });
    const approach = ribbon(parent, trail, 24, (fraction, side) => {
      const center = creekZ(bridgeX);
      const z = T.MathUtils.lerp(trailZ(bridgeX), center - 1.32, fraction);
      // This ribbon runs across the other paths, with its winding reversed.
      return [bridgeX - side * 0.70, forestFloor + 0.021, z];
    });
    const exit = ribbon(parent, trail, 6, (fraction, side) => [
      bridgeX - side * 0.70, forestFloor + 0.021,
      T.MathUtils.lerp(creekZ(bridgeX) + 1.32, southTrailZ(bridgeX), fraction),
    ]);
    const walks = [path, south, approach, exit];
    const joined = mergeGeometries(walks)!;
    for (const child of [...parent.children]) {
      if (child instanceof T.Mesh && walks.includes(child.geometry)) {
        child.geometry.dispose();
        child.removeFromParent();
      }
    }
    piece(parent, joined, trail, [1, 1, 1], [0, 0, 0], false);
    paths.push(joined);
  } else paths.push(path);
  return paths;
}

export function decorateCreek(parent: T.Group, origin: number, start: number, end: number, fishing: boolean, sampleSeason: SeasonSample) {
  const shores = [-1, 1].map((side) => ({ side, spots: fishing && side < 0 ? [] : shoreSpots(side, start - 1, end + 1) }));
  for (const { side, spots } of shores) {
    for (const x of spots) {
      if (x < start || x >= end) continue;
      const center = fishing ? fishingCreekZ(x, origin) : creekZ(x);
      piece(parent, clearingShape, bank, [0.60, 1, 0.31],
        [x - origin, forestFloor + 0.011, center + side * (creekWidth(x) + shoreRoom + 0.03)], false);
    }
  }
  for (let index = Math.ceil(start / 0.31); index * 0.31 < end; index++) {
    const worldX = index * 0.31;
    const x = worldX - origin;
    const center = fishing ? fishingCreekZ(worldX, origin) : creekZ(worldX);
    const width = creekWidth(worldX);
    const sample = random(index * 2) - 0.5;
    const tone = Math.abs(index % 3);
    const glint = piece(parent, oval, ripple,
      [0.10 + 0.27 * random(index * 3), 0.004, 0.019 + 0.046 * random(index + 51)],
      [x, forestFloor + 0.025, center + sample * width * 1.42], false);
    glint.rotation.y = -0.18 * Math.cos(worldX * 0.27);
    glint.userData.tint = rippleTints[tone];
    if (Math.abs(worldX - bridgeX) < 1.15) continue;
    const side = index % 2 ? 1 : -1;
    if (side > 0 && Math.abs(worldX - creekLedge.x) < 0.87) continue;
    if (fishing && side < 0 && fishingSpots.some((spot) => Math.abs(spot - x) < 0.67)) continue;
    if (shores.some((shore) => shore.side === side && shore.spots.some((spot) => Math.abs(spot - worldX) < 0.8))) continue;
    const size = 0.13 + random(index + 7) * 0.28;
    const z = center + side * (width + sample * 0.31);
    piece(parent, stone, rocks[tone], [size, size * 0.50, size * 0.81],
      [x, forestFloor + size * 0.21, z]).rotation.y = 2.8 * sample;
    const season = seasonFor(sampleSeason, random(index + 621));
    if (season === "winter" || season === "autumn") {
      if (index % 3 === 0) forestLitter(parent, x + 0.12, z + side * 0.22, 0.64, index, season);
    } else {
      if (index % 3 === 0) fern(parent, x + 0.12, z + side * 0.28, 0.45 + random(index + 3) * 0.51, index);
      if (index % (season === "spring" ? 5 : 7) === 0) flower(parent, x + 0.1, forestFloor + 0.21, z + side * 0.31,
        season === "spring" ? 0.116 : 0.077, Math.abs(index % blooms.length));
    }
  }
}

export function trailPebbles(parent: T.Group, origin: number, start: number, end: number, sample: SeasonSample) {
  for (let index = Math.ceil(start / 0.29); index * 0.29 < end; index++) {
    const x = index * 0.29;
    const width = random(index) * 0.13 + 0.035;
    const z = trailZ(x) + (random(index * 2 + 1) - 0.5) * 1.25;
    const season = seasonFor(sample, random(index + 351));
    if (season === "autumn" && index % 2 === 0) forestLitter(parent, x - origin, z, 0.72, index, season);
    if (season === "winter" && index % 3 === 0) {
      const side = index % 2 === 0 ? -1 : 1;
      forestLitter(parent, x - origin, trailZ(x) + side * (0.90 + random(index) * 0.28), 0.62, index, season);
    }
    piece(parent, stone, rocks[Math.abs(index % 3)], [width, 0.023, width * 0.68],
      [x - origin, forestFloor + 0.024, z], false).rotation.y = index * 1.52;
  }
}

interface Stem {
  at: T.Vector3;
  angle: number;
  parts: { mesh: T.InstancedMesh; index: number; rest: T.Matrix4 }[];
}

// Keep the bend callback out of the batching scope. Only the instanced meshes and their
// straight transforms need to survive, not the temporary source tree or its buckets.
function swayStems(stems: ReadonlyMap<number, Stem>) {
  const swing = new T.Matrix4();
  const rest = new T.Matrix4();
  const pivot = new T.Vector3();
  return (id: number, angle: number) => {
    const stem = stems.get(id);
    if (!stem || stem.angle === angle) return;
    stem.angle = angle;
    swing.makeRotationZ(angle);
    swing.setPosition(pivot.copy(stem.at).applyMatrix4(swing).negate().add(stem.at));
    for (const { mesh, index, rest: straight } of stem.parts) {
      mesh.setMatrixAt(index, rest.multiplyMatrices(swing, straight));
      mesh.instanceMatrix.addUpdateRange(index * 16, 16);
      mesh.instanceMatrix.needsUpdate = true;
    }
  };
}

// What never moves becomes one shape, or two where some of it casts no shadow.
function join(objects: T.Mesh[]) {
  const parts = objects.map(({ geometry, matrixWorld, userData }) => {
    const part = new T.BufferGeometry();
    for (const name of ["position", "normal"]) part.setAttribute(name, geometry.getAttribute(name).clone());
    const { count } = part.getAttribute("position");
    part.setIndex(geometry.index ?? [...Array(count).keys()]);
    const colors = new Float32Array(count * 3);
    for (let index = 0; index < colors.length; index += 3) userData.tint.toArray(colors, index);
    return part.setAttribute("color", new T.BufferAttribute(colors, 3)).applyMatrix4(matrixWorld);
  });
  const mesh = new T.Mesh(mergeGeometries(parts)!, pigmented);
  mesh.castShadow = objects[0].castShadow;
  mesh.receiveShadow = objects[0].receiveShadow;
  return mesh;
}

// Each parcel chunk shares draw calls across repeated scenery.
export function batchStatic(source: T.Group, plants?: ReadonlyMap<T.Group, number>) {
  const batches = new Map<string, T.Mesh[]>();
  source.updateMatrixWorld(true);
  source.traverse((object) => {
    if (!(object instanceof T.Mesh)) return;
    if (object.material instanceof T.MeshStandardMaterial && !repainted.has(object.material)) {
      object.userData.tint = object.material.color;
      object.material = plants?.has(object.parent as T.Group) ? painted : pigmented;
    }
    const shape = object.material === pigmented ? "" : object.geometry.id;
    const key = [shape, object.material.id, object.castShadow, object.receiveShadow].join("/");
    const batch = batches.get(key);
    if (batch) batch.push(object);
    else batches.set(key, [object]);
  });
  const result = new T.Group();
  const shapes: T.BufferGeometry[] = [];
  const stems = new Map<number, Stem>();
  for (const batch of batches.values()) {
    const first = batch[0];
    if (first.material === pigmented) {
      const joined = join(batch);
      shapes.push(joined.geometry);
      result.add(joined);
      continue;
    }
    const copies = new T.InstancedMesh(first.geometry, first.material, batch.length);
    copies.castShadow = first.castShadow;
    copies.receiveShadow = first.receiveShadow;
    batch.forEach((object, index) => {
      copies.setMatrixAt(index, object.matrixWorld);
      if (object.userData.tint) copies.setColorAt(index, object.userData.tint);
      const parent = object.parent;
      if (!(parent instanceof T.Group)) return;
      const id = plants?.get(parent);
      if (id === undefined) return;
      let stem = stems.get(id);
      if (!stem) {
        stem = { at: new T.Vector3(parent.position.x, forestFloor, parent.position.z), angle: 0, parts: [] };
        stems.set(id, stem);
      }
      copies.instanceMatrix.setUsage(T.DynamicDrawUsage);
      stem.parts.push({ mesh: copies, index, rest: object.matrixWorld.clone() });
    });
    result.add(copies);
  }
  return { group: result, shapes, sway: swayStems(stems) };
}
