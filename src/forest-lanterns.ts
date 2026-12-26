import * as T from "three";
import { benchSpot, bridgeLift, bridgeX, creekZ, southTrailZ } from "./commons";
import { box, forestFloor } from "./forest";

const amber = new T.Color(0xffb366);
const wick = new T.Color(0xffdc87);
const wood = new T.Color(0x6b4637);
const dark = new T.Color(0);
const ash = new T.Color(0x49403a);
const boatZ = creekZ(bridgeX) + 1.24;
const trailX = -4.27;

const posts = [
  { x: bridgeX + 0.82, z: boatZ, base: bridgeLift(boatZ) + 0.66, height: 0.34, onset: 0.23, reach: 1.85 },
  { x: trailX, z: southTrailZ(trailX) + 0.83, base: 0, height: 0.67, onset: 0.36, reach: 2.25 },
  { x: 7.08, z: -0.66, base: 0, height: 0.58, onset: 0.49, reach: 2.05 },
];

function falloff() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 48;
  const ink = canvas.getContext("2d")!;
  const gradient = ink.createRadialGradient(24, 24, 0, 24, 24, 24);
  gradient.addColorStop(0, "#ffffffd9");
  gradient.addColorStop(0.46, "#ffffff57");
  gradient.addColorStop(1, "#ffffff00");
  ink.fillStyle = gradient;
  ink.fillRect(0, 0, 48, 48);
  return new T.CanvasTexture(canvas);
}

// A single batch paints the light on the floor, the front of the shelter posts and the fixtures.
// It doesn't add a scene light or cause another shadow pass.
export function buildForestLanterns() {
  const group = new T.Group();
  const y = forestFloor;
  const shelterX = benchSpot.x - 0.75;
  const shelterZ = benchSpot.z - 0.30;
  const patches = [
    { x: shelterX + 0.40, y: y + 0.038, z: shelterZ + 0.58, width: 5.1, height: 4.1, flat: true, onset: 0, strength: 0.36 },
    { x: shelterX, y: y + 1.82, z: shelterZ + 0.14, width: 0.95, height: 0.95, flat: false, onset: 0, strength: 0.61 },
    ...[-1, 1].map((side) => ({
      x: benchSpot.x + side * 1.09, y: y + 0.91, z: shelterZ + 0.128, width: 0.155, height: 1.77,
      flat: false, onset: 0, strength: side < 0 ? 0.86 : 0.58,
    })),
    ...posts.flatMap(({ x, z, base, height, onset, reach }) => [
      { x, y: y + base + height, z: z + 0.11, width: 0.68, height: 0.67, flat: false, onset, strength: 0.28 },
      { x, y: y + (base > 0 ? 0.15 : 0.038), z: z + 0.22, width: reach, height: reach * 0.85, flat: true, onset, strength: 0.37 },
    ]),
  ];
  const patchesMaterial = new T.MeshBasicMaterial({
    map: falloff(), color: 0xffffff, blending: T.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false,
  });
  const wash = new T.InstancedMesh(new T.PlaneGeometry(), patchesMaterial, patches.length + 1);
  const fixtures = new T.InstancedMesh(box, new T.MeshBasicMaterial(), posts.length * 3);
  const transform = new T.Object3D();
  const color = new T.Color();
  const put = (mesh: T.InstancedMesh, index: number, x: number, y: number, z: number,
    width: number, height: number, depth: number, flat = false) => {
    transform.position.set(x, y, z);
    transform.rotation.x = flat ? -Math.PI / 2 : 0;
    transform.scale.set(width, height, depth);
    transform.updateMatrix();
    mesh.setMatrixAt(index, transform.matrix);
  };
  for (const [index, { x, y, z, width, height, flat }] of patches.entries()) {
    put(wash, index, x, y, z, width, height, 1, flat);
    wash.setColorAt(index, dark);
  }
  wash.setColorAt(patches.length, dark);
  for (const [index, { x, z, base, height }] of posts.entries()) {
    put(fixtures, index * 3, x, y + base + height * 0.43, z, 0.069, height * 0.86, 0.069);
    put(fixtures, index * 3 + 1, x, y + base + height, z, 0.18, 0.22, 0.18);
    put(fixtures, index * 3 + 2, x, y + base + height + 0.13, z, 0.24, 0.075, 0.23);
    fixtures.setColorAt(index * 3, wood);
    fixtures.setColorAt(index * 3 + 1, ash);
    fixtures.setColorAt(index * 3 + 2, ash);
  }
  group.add(wash, fixtures);
  return {
    group,
    light(amount: number) {
      for (const [index, { onset, strength }] of patches.entries()) {
        wash.setColorAt(index, color.copy(amber).multiplyScalar(strength * T.MathUtils.smoothstep(amount, onset, onset + 0.30)));
      }
      for (const [index, { onset }] of posts.entries()) {
        fixtures.setColorAt(index * 3 + 1, color.lerpColors(ash, wick, T.MathUtils.smoothstep(amount, onset, onset + 0.32)));
      }
      wash.instanceColor!.needsUpdate = fixtures.instanceColor!.needsUpdate = true;
      wash.visible = amount > 0;
      fixtures.visible = amount > posts[0].onset;
    },
    firefly(x: number, y: number, z: number, amount: number) {
      put(wash, patches.length, x, y, z, 0.21, 0.21, 1);
      wash.instanceMatrix.needsUpdate = true;
      wash.computeBoundingSphere();
      wash.setColorAt(patches.length, color.copy(wick).multiplyScalar(amount));
      wash.instanceColor!.needsUpdate = true;
    },
  };
}
