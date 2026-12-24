import assert from "node:assert/strict";
import test from "node:test";
import {
  bridgeLift, bridgeX, creekWidth, creekZ, logSeat, ResidentMotion, residentPosition, roomSlot, squareLength,
  squareRange, trailZ, workSites,
} from "../src/commons.ts";

test("each new worktree extends the same line by one site across chunk boundaries", () => {
  const slots = Array.from({ length: 240 }, (_, index) => roomSlot(index));
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index];
    const [first, end] = squareRange(slot.square);
    assert(index >= first && index < end);
    assert(Math.abs(slot.x) < squareLength / 2);
    if (index === 0) continue;
    const previous = slots[index - 1];
    assert.notEqual(slot.kind, previous.kind);
    assert(Math.abs(slot.origin + slot.x - previous.origin - previous.x - squareLength / 4) < 1e-9);
  }
  assert.deepEqual(new Set(slots.slice(0, 4).map(({ kind }) => kind)), new Set(Object.keys(workSites)));
  assert.notDeepEqual(slots.slice(0, 4).map(({ kind }) => kind), slots.slice(4, 8).map(({ kind }) => kind));
});

test("the path stays on dry ground from one chunk to the next", () => {
  for (let x = -500; x <= 500; x += 0.11) {
    assert(creekZ(x) - creekWidth(x) - trailZ(x) > 0.81);
  }
});

test("residents start at their own sites and stay there with reduced motion", () => {
  for (let index = 0; index < 16; index++) {
    const slot = roomSlot(index);
    const working = residentPosition(slot, 0, 0, false);
    assert.equal(working.x, slot.x + workSites[slot.kind].worker[0]);
    assert.equal(working.action, "work");
    assert.deepEqual(residentPosition(slot, 157, 0, true), working);
    assert.deepEqual(residentPosition(slot, 151.2, 151, false), working);
    assert.equal(residentPosition(slot, 157, 151, false).action, "work");
  }
  const nearBridge = roomSlot(0);
  assert.equal(residentPosition(nearBridge, 20, 0, false).action, "walk");
  assert.deepEqual(residentPosition(nearBridge, 20, 0, true), residentPosition(nearBridge, 0, 0, false));
});

test("wood carriers walk to their own stack and return along the same dry clearing", () => {
  const slot = roomSlot(1);
  const origin = residentPosition(slot, 0, 0, false);
  const outward = residentPosition(slot, 1.5, 0, false);
  const unloading = residentPosition(slot, 3, 0, false);
  const returning = residentPosition(slot, 4.5, 0, false);
  assert(outward.x > origin.x && outward.x < unloading.x);
  assert(returning.x > origin.x && returning.x < unloading.x);
  assert.equal(outward.carrying, true);
  assert.equal(returning.carrying, false);
  assert.equal(residentPosition(slot, 6, 0, false).x, origin.x);
  assert(Math.abs(unloading.z - slot.z) < 0.9);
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

test("only a confirmed exit sends a resident to the log, even when a quiet session has run for a long time", () => {
  const slot = roomSlot(25);
  const motion = new ResidentMotion(slot, "running", 0);
  assert.equal(motion.position(120, 120, false).action, "work");
  motion.setState("unknown", 120, 120, false);
  assert.equal(motion.position(120, 120, false).action, "work");
  motion.setState("exited", 121, 121, false);
  assert.equal(motion.position(121, 121.5, false).action, "walk");
  assert(motion.moving(121.5));
  assert.deepEqual(motion.position(123, 140, false), logSeat(slot));
  assert(!motion.moving(140));
});

test("each work site has its own seat, including far beyond the first bridge", () => {
  const seats = Array.from({ length: 240 }, (_, index) => {
    const slot = roomSlot(index);
    const motion = new ResidentMotion(slot, "exited", 0);
    const seat = motion.position(0, 0, true);
    assert.deepEqual(seat, logSeat(slot));
    assert.equal(seat.action, "rest");
    assert(seat.z < creekZ(slot.origin + seat.x) - creekWidth(slot.origin + seat.x));
    assert(Math.abs(seat.x) < squareLength / 2);
    return slot.origin + seat.x;
  });
  for (let index = 1; index < seats.length; index++) {
    assert(seats[index] - seats[index - 1] > 1);
  }
});

test("restarting while walking reverses from the current location and returns to the original site", () => {
  const slot = roomSlot(17);
  const motion = new ResidentMotion(slot, "running", 0);
  const work = motion.position(0, 0, true);
  motion.setState("exited", 3, 3, false);
  const before = motion.position(3.4, 3.4, false);
  motion.setState("running", 3.4, 3.4, false);
  const after = motion.position(3.4, 3.4, false);
  assert.equal(after.action, "walk");
  assert.equal(after.x, before.x);
  assert.equal(after.z, before.z);
  const closer = motion.position(3.5, 3.5, false);
  assert(Math.hypot(closer.x - work.x, closer.z - work.z) < Math.hypot(after.x - work.x, after.z - work.z));
  assert.deepEqual(motion.position(20, 20, false), work);
});

test("exit and restart trips in expanded sections stay on the local dry bank at ground level", () => {
  for (let index = 4; index < 80; index++) {
    const slot = roomSlot(index);
    const motion = new ResidentMotion(slot, "running", 0);
    for (const [state, start] of [["exited", 1], ["running", 20]]) {
      motion.setState(state, 1, start, false);
      for (let now = start; motion.moving(now); now += 0.1) {
        const { x, y, z } = motion.position(1, now, false);
        assert(z < creekZ(slot.origin + x) - creekWidth(slot.origin + x));
        assert.equal(y, 0);
      }
    }
  }
});

test("reduced motion seats and returns the resident immediately, including a change during travel", () => {
  const slot = roomSlot(2);
  const motion = new ResidentMotion(slot, "running", 0);
  const work = motion.position(0, 0, true);
  motion.setState("exited", 1, 1, false);
  assert.equal(motion.position(1, 1.1, false).action, "walk");
  motion.settle(1);
  assert.deepEqual(motion.position(1, 1.1, true), logSeat(slot));
  assert(!motion.moving(1.1));
  motion.setState("running", 2, 2, true);
  assert(!motion.inTransit);
  assert.deepEqual(motion.position(2, 2, true), work);
});

test("exiting during an outing leaves the south bank via the existing bridge", () => {
  const slot = roomSlot(0);
  const motion = new ResidentMotion(slot, "running", 0);
  let time = 18;
  while (time < 40 && motion.position(time, time, false).action !== "rest") time += 0.1;
  assert(time < 40);
  const atShelter = motion.position(time, time, false);
  motion.setState("exited", time, time, false);
  const leaving = motion.position(time, time, false);
  assert.equal(leaving.x, atShelter.x);
  assert.equal(leaving.z, atShelter.z);
  let crossings = 0;
  for (let now = time; motion.moving(now); now += 0.05) {
    const { x, y, z } = motion.position(time, now, false);
    if (Math.abs(z - creekZ(x)) < creekWidth(x)) {
      assert(Math.abs(x - bridgeX) < 0.12);
      assert(y > 0.1);
      crossings++;
    }
  }
  assert(crossings > 10);
  assert.deepEqual(motion.position(time, time + 60, false), logSeat(slot));
});
