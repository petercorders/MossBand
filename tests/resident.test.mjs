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
const { armLength, gatheringCycle, Glance, ladle, shoulders, stirringCycle } = await import("../src/motion.ts");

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
