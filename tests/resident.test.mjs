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
const { armLength, gatheringCycle, ladle, shoulders, stirringCycle } = await import("../src/motion.ts");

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
