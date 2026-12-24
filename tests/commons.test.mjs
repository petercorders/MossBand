import assert from "node:assert/strict";
import test from "node:test";
import {
  bridgeLift, bridgeX, creekWidth, creekZ, residentPosition, roomSlot, squareLength, squareRange, trailZ,
} from "../src/commons.ts";

test("each new worktree extends the same line by one desk across chunk boundaries", () => {
  const slots = Array.from({ length: 240 }, (_, index) => roomSlot(index));
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index];
    const [first, end] = squareRange(slot.square);
    assert(index >= first && index < end);
    assert(Math.abs(slot.x) < squareLength / 2);
    if (index === 0) continue;
    const previous = slots[index - 1];
    assert(Math.abs(slot.origin + slot.x - previous.origin - previous.x - squareLength / 4) < 1e-9);
  }
});

test("the path stays on dry ground from one chunk to the next", () => {
  for (let x = -500; x <= 500; x += 0.11) {
    assert(creekZ(x) - creekWidth(x) - trailZ(x) > 0.81);
  }
});

test("residents start at their own desks and stay there with reduced motion", () => {
  for (let index = 0; index < 16; index++) {
    const slot = roomSlot(index);
    const working = residentPosition(slot, 0, 0, false);
    assert.equal(working.x, slot.x - 0.47);
    assert.equal(working.action, "work");
    assert.deepEqual(residentPosition(slot, 157, 0, true), working);
    assert.deepEqual(residentPosition(slot, 157, 151, false), working);
  }
  const nearBridge = roomSlot(0);
  assert.equal(residentPosition(nearBridge, 20, 0, false).action, "walk");
  assert.deepEqual(residentPosition(nearBridge, 20, 0, true), residentPosition(nearBridge, 0, 0, false));
});

test("nearby residents cross the creek only on the bridge and pause at the shared shelter", () => {
  let crossings = 0;
  let rests = 0;
  for (let time = 0; time < 240; time += 0.1) {
    const positions = Array.from({ length: 4 }, (_, index) => residentPosition(roomSlot(index), time, 0, false));
    assert(positions.filter(({ action }) => action !== "work").length <= 1);
    for (const { x, z, y, action } of positions) {
      if (Math.abs(z - creekZ(x)) < creekWidth(x)) {
        assert(Math.abs(x - bridgeX) < 0.2);
        assert.equal(y, bridgeLift(z));
        assert(y > 0.1);
        crossings++;
      }
      if (action === "rest") rests++;
    }
  }
  assert(crossings > 20);
  assert(rests > 20);
});
