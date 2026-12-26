import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { Vector3 } from "three";

// The model is built without a window: Vite finds "./forest" by itself, and a canvas only paints a texture.
registerHooks({ resolve: (name, context, next) => next(/^\.\/[\w-]+$/.test(name) ? `${name}.ts` : name, context) });
const brush = new Proxy({}, { get: (_, name) => name === "createRadialGradient" ? () => ({ addColorStop() {} }) : () => {} });
globalThis.document = { createElement: () => ({ getContext: () => brush }) };
const { buildResident } = await import("../src/resident.ts");
const { potRing, workPlace, workSlot } = await import("../src/commons.ts");
const { armLength, fishingPose, gatheringCycle, Glance, ladle, leisurePose, nextPastimePicture, shoulders, stirringCycle } = await import("../src/motion.ts");
const { buildSelf } = await import("../src/self.ts");
const { Ground } = await import("../src/ground.ts");

// A resident at work, and where the hands and what they hold really end up in the forest.
function at(kind, seat) {
  const slot = workSlot({ kind, site: 0, seat });
  const model = buildResident(slot);
  const [, root] = model.group.children;
  const [upper, , , tool] = root.children.filter(({ type }) => type === "Group");
  const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
  const handful = root.children.find(({ type }) => type === "Mesh");
  assert.equal(arms.length, 2);
  const position = { ...slot.worker, y: 0, face: workPlace(slot).face, action: "work" };
  return {
    slot, tool, handful,
    pose(time, steady = false, waving = false) {
      model.pose(position, time, 0, steady, waving);
      model.group.updateMatrixWorld(true);
      return arms.map((arm) => arm.localToWorld(new Vector3(0, -armLength, 0)));
    },
    place: (thing) => thing.getWorldPosition(new Vector3()),
  };
}

test("one hand of a berry picker holds the basket while the other brings the berries from the bush", () => {
  for (let seat = 0; seat < 4; seat++) {
    const { slot, tool, handful, pose, place } = at("gather", seat);
    let closest = Infinity, inBasket = 0;
    for (let time = 0; time < gatheringCycle * 2; time += 0.05) {
      const hands = pose(time);
      const basket = place(tool), berries = place(handful);
      const [holds, picks] = hands[0].distanceTo(basket) < hands[1].distanceTo(basket) ? hands : hands.toReversed();
      assert(holds.distanceTo(basket) < 0.06, `the basket is ${holds.distanceTo(basket)} away at ${time}`);
      assert(picks.distanceTo(berries) < 0.06, `the berries are ${picks.distanceTo(berries)} away at ${time}`);
      closest = Math.min(closest, Math.hypot(picks.x - slot.target.x, picks.z - slot.target.z));
      inBasket += handful.visible && Math.hypot(picks.x - basket.x, picks.z - basket.z) < 0.15;
    }
    assert(closest < 0.6 && inBasket > 10, `${closest} ${inBasket}`);
    pose(1.5, false, true);
    assert.deepEqual([tool.visible, handful.visible], [false, false]);
    // With reduced motion the basket is held as well, and the other hand is empty.
    assert(Math.min(...pose(1.5, true).map((hand) => hand.distanceTo(place(tool)))) < 0.06);
    assert.deepEqual([tool.visible, handful.visible], [true, false]);
  }
});

test("both hands of a cook stay on the ladle while its end goes round in the pot", () => {
  for (let seat = 0; seat < 4; seat++) {
    const { slot, tool, pose, place } = at("cook", seat);
    const ends = [];
    const held = (time, steady) => {
      for (const hand of pose(time, steady).map((hand) => tool.worldToLocal(hand))) {
        assert(Math.hypot(hand.x, hand.z) < 0.06 && hand.y > ladle.length * 0.55 && hand.y < ladle.length + 0.06, `${hand.toArray()} at ${time}`);
      }
      const end = place(tool);
      assert(Math.hypot(end.x - slot.target.x, end.z - slot.target.z) < potRing.rim, `outside the pot at ${time}`);
      ends.push(end);
    };
    for (let time = 0; time < stirringCycle * 2; time += 0.05) held(time, false);
    const wide = (key) => Math.max(...ends.map((end) => end[key])) - Math.min(...ends.map((end) => end[key]));
    assert(wide("x") > 0.25 && wide("z") > 0.25 && wide("y") > 0.25, `${wide("x")} ${wide("y")} ${wide("z")}`);
    held(3, true);
    pose(3, false, true);
    assert.equal(tool.visible, false);
  }
});

// Everything a resident at work is made of, as it is drawn.
function drawn(kind, seat, time, { met, waving = false, steady = false, toward = 0 } = {}) {
  const slot = workSlot({ kind, site: 0, seat });
  const model = buildResident(slot);
  const face = workPlace(slot).face;
  model.pose({ ...slot.worker, y: 0, face, action: waving ? "wave" : "work", carrying: kind === "haul", lift: 1 }, time, 0, steady, waving, met);
  model.group.updateMatrixWorld(true);
  const [, root] = model.group.children;
  const [upper, , , tool] = root.children.filter(({ type }) => type === "Group");
  const head = upper.children.find(({ position }) => position.y === 0.59);
  const loose = kind === "gather" || kind === "cook" ? tool : upper.children.filter(({ type }) => type === "Group").at(-1);
  const looks = new Vector3(0, 0, 1).transformDirection(head.matrixWorld);
  const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
  return {
    crown: model.crown.getWorldPosition(new Vector3()), tool: loose, looks, off: Math.abs(Math.atan2(Math.sin(toward - Math.atan2(looks.x, looks.z)), Math.cos(toward - Math.atan2(looks.x, looks.z)))),
    all: [root, upper, loose, ...arms].flatMap((part) => part.matrixWorld.toArray()),
    head: head.matrixWorld.toArray(), root: root.matrixWorld.toArray(), hands: arms.map((arm) => arm.localToWorld(new Vector3(0, -armLength, 0))),
    waters: root.children.some(({ isInstancedMesh, visible }) => isInstancedMesh && visible),
  };
}
const glanceAt = (face, toward, seconds, free = false) => {
  const glance = new Glance(0);
  let goes = true;
  for (let time = 0; time <= seconds + 1e-9; time += 1 / 30) goes = glance.advance(time, face, toward, free);
  return Object.assign(glance, { goes });
};

test("a resident who is talked to looks up and nods while the work stays where it is", () => {
  for (const kind of ["chop", "haul", "water", "fish", "gather", "cook"]) {
    for (let seat = 0; seat < 4; seat++) {
      const { face } = workPlace(workSlot({ kind, site: 0, seat }));
      for (const turn of [0.9, -0.9]) {
        const toward = face + turn;
        const met = glanceAt(face, toward, 1.7);
        assert(met.share === 1 && met.goes);
        for (const time of [1.1, 2.6, 4.3, 5.2, 7.4]) {
          const [before, now] = [undefined, met].map((met) => drawn(kind, seat, time, { met, toward }));
          assert(now.off < 0.05 && Math.abs(now.looks.y) < 0.05, `${kind}: looks ${now.off} past them`);
          assert.deepEqual(now.root, before.root, `${kind}: the feet stay`);
          if (kind === "chop") {
            // The axe rests on the block. Raised, it would be over the turned head.
            const lowest = Math.min(...Array.from({ length: 20 }, (_, i) => drawn(kind, seat, i * 0.09).tool.getWorldPosition(new Vector3()).y));
            assert(now.tool.getWorldPosition(new Vector3()).y < lowest + 0.01, `raised by ${now.tool.getWorldPosition(new Vector3()).y - lowest}`);
          } else if (kind === "water") assert.equal(now.waters, false, "nobody pours without looking");
          else assert.deepEqual(now.all, before.all, `${kind}: the hands stay with their work`);
        }
      }
    }
  }
});

test("a glance comes, nods without its bubble, and is gone", () => {
  const { face } = workPlace(workSlot({ kind: "cook", site: 0, seat: 0 }));
  const at = (seconds) => {
    const met = glanceAt(face, face + 1, seconds);
    return { met, ...drawn("cook", 0, 2, { met, toward: face + 1 }) };
  };
  assert(at(0.1).off > 0.2);
  const nods = [0.4, 0.5, 0.6, 0.7].map((seconds) => at(seconds));
  assert(Math.min(...nods.map(({ looks }) => looks.y)) < -0.3, "nods");
  const { crown } = drawn("cook", 0, 2);
  for (const one of nods) assert(one.crown.distanceTo(crown) < 0.001, `the bubble moves by ${one.crown.distanceTo(crown)}`);
  const end = at(2.6);
  assert.equal(end.met.goes, false);
  assert.deepEqual(end.head, drawn("cook", 0, 2).head);
  // Talked to again in the middle, it goes on and does not start from the work.
  const twice = glanceAt(face, face + 1, 1.5);
  twice.again();
  for (let time = 1.5; time < 3.2; time += 1 / 30) assert(twice.advance(time, face, face + 1, false) && twice.share === 1);
});

test("nobody turns their head around, and only free hands turn the body", () => {
  for (const toward of [1.6, 2.6, Math.PI, -2.6, -1.6]) {
    const worker = glanceAt(0, toward, 1);
    assert(Math.abs(worker.head) <= 1.2 && worker.body === 0, `${toward}: ${worker.head}`);
    const free = glanceAt(0, toward, 1, true);
    assert(Math.abs(Math.sin((free.head + free.body - toward) / 2)) < 0.01, `${toward}: ${free.body}`);
  }
  // Somebody behind walks past: the head goes around the front instead of jumping.
  const glance = new Glance(0);
  let before;
  for (let time = 0; time < 1.5; time += 1 / 30) {
    glance.advance(time, 0, 2 + time * 1.6, false);
    if (before !== undefined) assert(Math.abs(glance.head - before) < 0.35, `${glance.head - before}`);
    before = glance.head;
  }
});

test("whoever waits for the user keeps waving, whoever talks to them", () => {
  for (const kind of ["chop", "cook"]) {
    const met = glanceAt(0, 1, 0.6);
    const [plain, spoken] = [undefined, met].map((met) => drawn(kind, 0, 1.3, { met, waving: true }));
    assert.deepEqual([spoken.all, spoken.head], [plain.all, plain.head]);
    assert(Math.max(...spoken.hands.map(({ y }) => y)) > spoken.crown.y - 0.6, `the hand is up: ${spoken.hands.map(({ y }) => y)} ${spoken.crown.y}`);
  }
});

// The user's own resident at the creek or the flowers.
function leisure(kind, side = 1) {
  const nook = new Ground([]).nooks.find((one) => one.kind === kind && Math.sign(one.target.x - one.x) * side > 0);
  const model = buildSelf();
  const [, root] = model.group.children;
  const [upper] = root.children;
  const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
  const [rod, can] = upper.children.slice(-2);
  const head = upper.children.find(({ position }) => position.y === 0.59);
  assert.equal(arms.length, 2);
  return {
    nook, upper, tool: kind === "fish" ? rod : can, other: kind === "fish" ? can : rod, head,
    pose(clock, share = 1, steady = false) {
      const { x, z, face } = nook;
      const sway = model.pose({ x, z, y: 0, face, stride: 0, speed: 0, sit: 0, gaze: 0, pastime: { nook, share, clock } }, steady);
      model.group.updateMatrixWorld(true);
      return { sway, hands: arms.map((arm) => arm.localToWorld(new Vector3(0, -armLength, 0))) };
    },
    rest() { model.pose({ x: 0, z: 0, y: 0, face: 0, stride: 0, speed: 0, sit: 0, gaze: 0 }, false); },
  };
}
function cornersOf(thing) {
  const corners = [];
  thing.traverse(({ geometry, matrixWorld }) => {
    const at = geometry?.getAttribute("position");
    for (let i = 0; i < (at?.count ?? 0); i++) corners.push(new Vector3().fromBufferAttribute(at, i).applyMatrix4(matrixWorld));
  });
  return corners;
}
// How far outside the cloak something is that the upper body holds. The cloak has nine sides.
function clearOf({ x, y, z }) {
  const side = Math.PI * 2 / 9;
  const turn = Math.atan2(x, z / 0.76);
  const flat = Math.cos(side / 2) / Math.cos(turn - (Math.floor(turn / side) + 0.5) * side);
  return Math.hypot(x, z / 0.76) - (0.43 - (Math.max(-0.06, y) + 0.06) / 0.66 * 0.22) * flat;
}

test("the user's resident holds the rod with both hands in front of the cloak", () => {
  const { tool, other, upper, head, pose, rest } = leisure("fish");
  for (let clock = 0; clock < 24; clock += 0.05) {
    const { hands } = pose(clock);
    assert.deepEqual([tool.visible, other.visible, tool.scale.x], [true, false, 1]);
    const [support, hold] = [[-0.026, 0.12, -0.015], [0.024, -0.15, 0.01]].map((at) => tool.localToWorld(new Vector3(...at)));
    assert(hands[0].distanceTo(support) < 0.07 && hands[1].distanceTo(hold) < 0.07,
      `${hands[0].distanceTo(support)} ${hands[1].distanceTo(hold)} at ${clock}`);
    for (const at of [support, hold]) assert(clearOf(upper.worldToLocal(at.clone())) > 0.03, `in the cloak at ${clock}`);
    // The brim is a disc on the head, higher in front, and the rod passes beside it.
    for (let along = 0.3; along < 1.3; along += 0.05) {
      const at = head.worldToLocal(tool.localToWorld(new Vector3(0, along, Math.max(0, along - 0.7) * 0.17)));
      at.sub(new Vector3(0, 0.462, -0.045)).applyAxisAngle(new Vector3(1, 0, 0), 0.30);
      const off = Math.hypot(Math.max(0, Math.hypot(at.x, at.z / 0.94) - 0.575), Math.max(0, Math.abs(at.y) - 0.023));
      assert(off > 0.045, `${off} from the hat at ${clock}`);
    }
  }
  rest();
  assert.equal(tool.visible, false);
});

test("the user's resident carries the can to the flowers and lets go of it nowhere", () => {
  for (const side of [-1, 1]) {
    const { tool, upper, pose } = leisure("water", side);
    let bent = 0;
    for (let clock = 0; clock < 9.2; clock += 0.05) {
      const { hands, sway } = pose(clock);
      const can = tool.getWorldPosition(new Vector3());
      assert(hands[1].distanceTo(can) < 0.08, `${hands[1].distanceTo(can)} at ${clock}`);
      const nearest = Math.min(...cornersOf(tool).map((corner) => clearOf(upper.worldToLocal(corner))));
      assert(nearest > 0, `${nearest} into the cloak at ${clock}`);
      bent = Math.max(bent, Math.abs(sway));
    }
    assert(bent > 0.1, "the flower bends");
    // On its way out it is in the hand as well.
    for (let share = 0; share < 1; share += 0.1) {
      const { hands } = pose(0, share);
      const gap = hands[1].distanceTo(tool.getWorldPosition(new Vector3()));
      assert(gap < 0.08, `${gap} with ${share} of the can`);
    }
    const { sway } = pose(3, 1, true);
    assert.equal(sway, 0);
  }
});

test("the picture may rest exactly while nothing moves at the creek and the flowers", () => {
  const poses = {
    fish: (clock) => fishingPose(clock, 0, false),
    water: (clock) => leisurePose(clock, false),
  };
  for (const [kind, cycle] of [["fish", 12], ["water", 4.6]]) {
    let still = 0;
    for (let drawn = 0; drawn < cycle * 2; drawn += 0.013) {
      const next = nextPastimePicture(kind, drawn);
      assert(next >= drawn && next - drawn < 7);
      if (next - drawn < 0.1) continue;
      still++;
      const there = poses[kind](drawn);
      for (let clock = drawn; clock < next; clock += 0.05) {
        for (const [name, value] of Object.entries(poses[kind](clock))) {
          assert(Math.abs(value - there[name]) < 0.012, `${kind} ${name} at ${clock}: ${value} after ${there[name]}`);
        }
      }
    }
    assert(still > 100, kind);
  }
});
