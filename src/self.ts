import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { siteLength } from "./commons";
import { forestFloor, oval, waysideFlowerHeight } from "./forest";
import { fishingPose, hips, leisurePose, shoulders } from "./motion";
import {
  aim, buildContact, buildLegs, fabric, fishingTackle, joint, part, pourPose, warmScarf, wateringCan, wateringDrops,
} from "./resident";
import type { Pastime, WandererPosition } from "./wanderer";
import { colors, defaultOutfit, type Outfit } from "./outfit";
import { headwear, sleeve, travelCloak } from "./travel-clothes";

const wool = 0x9d4b42;
const shearling = 0xf0d2a0;
const armSpread = 0.17;
// The cloak is wider than a coat, so what the hands hold is further in front.
const rodHands = { x: 0.05, y: 0.13, z: 0.39 };
// Past the brim of the hat, also when a fish is lifted.
const rodTilt = -0.45;
const canHands = { y: 0.26, z: 0.45 };
type Layers = "outfit" | "rain" | "winter";

function dressed(outfit: Outfit) {
  // These geometries live only as long as this fitting or forest model.
  const shapes = new Map<string, T.BufferGeometry>();
  const hair = colors[outfit.hair], skin = colors[outfit.skin];
  const group = new T.Group();
  const contact = buildContact(group);
  const root = joint(group, 0, forestFloor, 0);
  const upper = joint(root, 0, hips, 0);
  // A cloak that widens to the knees over the same body.
  part(upper, "cloak", travelCloak(outfit), fabric, shapes);
  const head = joint(upper, 0, 0.59, 0);
  part(head, "selfFace", [
    [oval, hair, [0.345, 0.37, 0.312], [0, 0.265, -0.052]],
    [oval, hair, [0.11, 0.18, 0.13], [-0.27, 0.12, -0.03]],
    [oval, hair, [0.11, 0.18, 0.13], [0.27, 0.12, -0.03]],
    [oval, skin, [0.30, 0.32, 0.273], [0, 0.24, 0.046]],
    [oval, 0x281f22, [0.025, 0.036, 0.024], [-0.109, 0.245, 0.285]],
    [oval, 0x281f22, [0.025, 0.036, 0.024], [0.109, 0.245, 0.285]],
    [oval, skin, [0.061, 0.05, 0.070], [0, 0.185, 0.282]],
  ], fabric, shapes);
  const hat = part(head, "hat", headwear(outfit), fabric, shapes);
  const rainHat = part(head, "selfRainHat", [
    [oval, 0x386557, [0.393, 0.257, 0.353], [0, 0.505, -0.07]],
    [oval, 0x528772, [0.482, 0.048, 0.407], [0, 0.46, 0.015], -0.19],
    [oval, 0xc99a48, [0.039, 0.041, 0.025], [0.19, 0.527, 0.246]],
  ]);
  const winterHat = part(head, "selfWinterHat", [
    [oval, wool, [0.362, 0.272, 0.334], [0, 0.51, -0.052]],
    [oval, shearling, [0.35, 0.101, 0.12], [0, 0.426, 0.235], -0.18],
    [oval, wool, [0.094, 0.19, 0.132], [-0.303, 0.326, 0.01]],
    [oval, wool, [0.094, 0.19, 0.132], [0.303, 0.326, 0.01]],
    [oval, shearling, [0.114, 0.108, 0.112], [0, 0.766, -0.094]],
  ]);
  const scarf = warmScarf(upper, true);
  const crown = joint(head, 0, 0.78, 0);
  const dress = (layers: Layers) => {
    hat.visible = layers === "outfit";
    rainHat.visible = layers === "rain";
    winterHat.visible = scarf.visible = layers === "winter";
    crown.position.y = layers === "winter" || (hat.visible && outfit.hat === "acorn") ? 0.93 : 0.78;
  };
  const feet = joint(group, 0, forestFloor + 0.03, 0);
  const arms = [-1, 1].map((side) => {
    const arm = joint(upper, side * shoulders.x, shoulders.y, shoulders.z);
    part(arm, "arm", sleeve(outfit), fabric, shapes);
    return arm;
  });
  const legs = buildLegs(root);

  const bend = (sit: number, gaze: number, stride: number, speed: number) => {
    // Leans into a run, and forward over the feet halfway down to a seat.
    const tip = Math.sin(sit * Math.PI) * 0.40;
    upper.rotation.set(0.03 * speed + 0.07 * sit + tip, stride * 0.10, 0);
    head.rotation.set(-0.018 * speed + 0.05 * sit - tip * 0.5, stride * -0.08 + gaze, 0);
    arms.forEach((arm, index) => {
      arm.rotation.set(T.MathUtils.lerp(index ? -stride : stride, -0.62, sit), 0, index ? armSpread : -armSpread);
      arm.scale.y = 1;
    });
    legs.forEach(({ hip, shin }, index) => {
      const step = index ? stride : -stride;
      hip.rotation.x = T.MathUtils.lerp(step, -1.48, sit);
      shin.rotation.x = T.MathUtils.lerp(Math.max(0, -step) * 0.85, 1.42, sit);
    });
  };
  return {
    group, contact, root, upper, head, arms, crown, feet, bend, dress,
    dispose() { for (const geometry of shapes.values()) geometry.dispose(); },
  };
}

export function buildSelf(outfit = defaultOutfit) {
  const body = dressed(outfit);
  const { group, contact, root, upper, head, arms, crown, feet, bend, dress } = body;
  // Someone who does not move is one piece, which costs one call to draw instead of nine.
  const moving = [...root.children];
  function makeStill(sit: number) {
    bend(sit, 0, 0, 0);
    root.updateMatrixWorld(true);
    const back = root.matrixWorld.clone().invert();
    const pieces: T.BufferGeometry[] = [];
    for (const child of moving) child.traverseVisible((object) => {
      if (object instanceof T.Mesh) pieces.push(object.geometry.clone().applyMatrix4(object.matrixWorld).applyMatrix4(back));
    });
    const whole = new T.Mesh(mergeGeometries(pieces)!, fabric);
    whole.receiveShadow = true;
    for (const piece of pieces) piece.dispose();
    root.add(whole);
    return whole;
  }
  const rest = (layers: Layers) => {
    dress(layers);
    return { standing: makeStill(0), seated: makeStill(1) };
  };
  const poses = { outfit: rest("outfit"), rain: rest("rain"), winter: rest("winter") };

  // The same rod and can that the residents of the sessions use.
  const rod = joint(upper, 0, 0, 0);
  const can = joint(upper, 0, 0, 0);
  const tackle = fishingTackle(root, upper, rod, rodTilt);
  wateringCan(can);
  const landing = new T.Vector3();
  const drops = wateringDrops(root, upper, can, landing);
  const putAway = () => {
    rod.visible = can.visible = false;
    tackle.hide();
    drops.hide();
  };
  putAway();
  const hanging = new T.Quaternion();
  const holding = new T.Quaternion();
  const hand = new T.Vector3();
  // An arm on its way between the side of the body and what it holds.
  const hold = (arm: T.Group, share: number, x: number, y: number, z: number) => {
    hanging.copy(arm.quaternion);
    aim(arm, x, y, z);
    arm.quaternion.slerpQuaternions(hanging, holding.copy(arm.quaternion), share);
    arm.scale.y = T.MathUtils.lerp(1, arm.scale.y, share);
  };
  // Answers how far the watered flower bends.
  const enjoy = ({ nook, share: out, clock }: Pastime, steady: boolean) => {
    const { kind, site, x, z, target } = nook;
    // Nothing can be drawn at a size of zero.
    const share = Math.max(0.02, out);
    const distance = Math.hypot(target.x - x, target.z - z);
    const [left, right] = arms;
    if (kind === "fish") {
      rod.visible = true;
      tackle.pose(fishingPose(clock, 0, steady), distance, clock, rodHands, share);
      head.rotation.x = (0.13 - upper.rotation.x * 0.5) * share;
      const { support, hold: { x, y, z } } = tackle;
      hold(left, share, support.x, support.y, support.z);
      hold(right, share, x, y, z);
      return 0;
    }
    if (kind === "garden" && nook.action !== "water") {
      const reach = (nook.action === "look" ? 0.28 : 0.70) * share;
      upper.rotation.x += reach;
      head.rotation.x = 0.18 * share;
      if (nook.action !== "look") hold(right, share, 0.08, -0.02, 0.48);
      return 0;
    }
    const { pour, flow, sway } = leisurePose(kind === "garden" ? Math.min(clock * 1.25, 2.78) : clock, steady);
    can.visible = true;
    can.scale.setScalar(share);
    pourPose(upper, can, pour * share, canHands);
    head.rotation.x = 0.23 * pour * share;
    hold(right, share, can.position.x, can.position.y, can.position.z);
    hold(left, share, -0.14, can.position.y - 0.08, can.position.z + 0.04);
    // The can goes along with the hand that takes it out.
    right.updateMatrix();
    can.position.lerpVectors(hand.set(0, -0.375, 0.02).applyMatrix4(right.matrix), can.position, share ** 3);
    landing.set(0, kind === "garden" ? forestFloor + 0.16 :
      waysideFlowerHeight(site, Math.sign(target.x - site * siteLength)), distance);
    drops.pose(share < 1 ? 0 : flow, clock);
    return sway * share;
  };

  // Where a click sends the resident.
  const mark = new T.Mesh(new T.RingGeometry(0.20, 0.285, 20).rotateX(-Math.PI / 2),
    new T.MeshBasicMaterial({ color: 0xfff3d0, transparent: true, opacity: 0.85, depthWrite: false }));
  mark.visible = false;
  group.add(mark);
  return {
    group, crown, feet, mark,
    dispose() {
      body.dispose();
      for (const { standing, seated } of Object.values(poses)) {
        standing.geometry.dispose();
        seated.geometry.dispose();
      }
      mark.geometry.dispose();
      mark.material.dispose();
      tackle.dispose();
      drops.dispose();
    },
    // Answers how far the flower bends that they water.
    pose({ x, y, z, face, stride, speed, sit, gaze, pastime }: WandererPosition, steady: boolean, layers: Layers = "outfit") {
      contact.position.set(x, forestFloor + Math.max(0, y) + 0.035, z);
      feet.position.set(x + Math.sin(face) * 0.38 * sit, forestFloor + y + 0.03 + 0.275 * sit, z + Math.cos(face) * 0.38 * sit);
      root.position.set(x, forestFloor + y + Math.abs(stride) * 0.09, z);
      root.rotation.y = face;
      const still = Math.abs(stride) <= 0.01 && speed <= 0.05 && !gaze && !pastime;
      const moves = !still || (sit !== 0 && sit !== 1);
      for (const [season, { standing, seated }] of Object.entries(poses)) {
        standing.visible = season === layers && !moves && sit === 0;
        seated.visible = season === layers && !moves && sit === 1;
      }
      for (const child of moving) child.visible = moves;
      dress(layers);
      if (moves) bend(sit, gaze, stride, speed);
      putAway();
      const sway = pastime ? enjoy(pastime, steady) : 0;
      return sway;
    },
  };
}

// One still picture of both sides, using the forest's context. No frame callback or
// persistent preview scene. The offscreen target has its own depth and colour buffers.
export function portrait(renderer: T.WebGLRenderer, canvas: HTMLCanvasElement, outfit: Outfit) {
  const brush = canvas.getContext("2d");
  if (!brush) return;
  const { width, height } = canvas;
  const body = dressed(outfit);
  body.bend(0, 0, 0, 0);
  body.dress("outfit");
  const scene = new T.Scene();
  const back = body.group.clone();
  body.group.position.x = -0.69;
  body.group.rotation.y = 0.22;
  back.position.x = 0.69;
  back.rotation.y = Math.PI - 0.46;
  const sun = new T.DirectionalLight(0xffeed5, 2.0);
  sun.position.set(-3, 5, 4);
  scene.add(body.group, back, sun, new T.HemisphereLight(0xfff8ea, 0xe2d1bd, 1.85));
  const span = 1.24 * width / height;
  const camera = new T.OrthographicCamera(-span, span, 1.24, -1.24, 0.1, 20);
  camera.position.set(0, 1.75, 6);
  camera.lookAt(0, forestFloor + 1.04, 0);
  camera.layers.enableAll();
  const target = new T.WebGLRenderTarget(width, height, { colorSpace: T.SRGBColorSpace, samples: 4 });
  const previous = renderer.getRenderTarget();
  const alpha = renderer.getClearAlpha();
  const pendingShadow = renderer.shadowMap.needsUpdate;
  try {
    renderer.setClearAlpha(0);
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    const pixels = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
    const image = brush.createImageData(width, height);
    const row = width * 4;
    for (let y = 0; y < height; y++) {
      image.data.set(pixels.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
    }
    brush.putImageData(image, 0, 0);
  } finally {
    renderer.setRenderTarget(previous);
    renderer.setClearAlpha(alpha);
    renderer.shadowMap.needsUpdate = pendingShadow;
    target.dispose();
    body.dispose();
  }
}
