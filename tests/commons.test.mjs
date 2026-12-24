import assert from "node:assert/strict";
import test from "node:test";
import {
  bridgeLift, bridgeX, creekWidth, creekZ, logBench, logSeat, ResidentMotion, residentPosition, siteLength,
  trailZ, workSlot,
} from "../src/commons.ts";
import { seatsPerSite, workKinds } from "../src/seats.ts";

const slotAt = (index, kind = "chop") =>
  workSlot({ kind, site: Math.floor(index / seatsPerSite), seat: index % seatsPerSite });
const apart = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

test("four seats of every kind share one site without touching each other or the log bench", () => {
  for (const kind of workKinds) {
    const slots = Array.from({ length: seatsPerSite }, (_, seat) => workSlot({ kind, site: 3, seat }));
    assert.equal(new Set(slots.map(({ shade }) => shade)).size, seatsPerSite);
    assert.equal(new Set(slots.map(({ bench }) => bench)).size, seatsPerSite);
    for (let time = 0; time < 12; time += 0.1) {
      const positions = slots.map((slot) => residentPosition(slot, time, 0, false));
      for (const [index, position] of positions.entries()) {
        assert.equal(position.action, "work");
        assert(Math.abs(position.x) < siteLength / 2 - 1);
        assert(position.z < logBench.z - 1.4);
        for (const other of positions.slice(index + 1)) assert(apart(position, other) > 1.6);
      }
    }
  }
});

test("the path stays on dry ground from one chunk to the next", () => {
  for (let x = -500; x <= 500; x += 0.11) {
    assert(creekZ(x) - creekWidth(x) - trailZ(x) > 0.81);
  }
});

test("residents start at their own sites and stay there with reduced motion", () => {
  for (let index = 0; index < 16; index++) {
    const slot = slotAt(index, workKinds[index % 3]);
    const working = residentPosition(slot, 0, 0, false);
    assert.equal(working.x, slot.worker.x);
    assert.equal(working.action, "work");
    assert.deepEqual(residentPosition(slot, 157, 0, true), working);
    assert.deepEqual(residentPosition(slot, 151.2, 151, false), working);
    assert.equal(residentPosition(slot, 157, 151, false).action, "work");
  }
  const nearBridge = slotAt(0);
  assert.equal(residentPosition(nearBridge, 20, 0, false).action, "walk");
  assert.deepEqual(residentPosition(nearBridge, 20, 0, true), residentPosition(nearBridge, 0, 0, false));
});

test("wood carriers in both columns walk to the shared stack and back along their own row", () => {
  for (let seat = 0; seat < seatsPerSite; seat++) {
    const slot = slotAt(seat, "haul");
    const at = (time) => residentPosition(slot, time, 0, false);
    const reach = (time) => Math.abs(at(time).x);
    assert(reach(1.5) < reach(0) && reach(1.5) > reach(3));
    assert(reach(4.5) < reach(0) && reach(4.5) > reach(3));
    assert(reach(3) > 1.4);
    assert.equal(at(1.5).carrying, true);
    assert.equal(at(4.5).carrying, false);
    assert.equal(at(6).x, at(0).x);
    assert.equal(at(3).z, slot.worker.z);
  }
});

test("nearby residents cross the creek only on the bridge and pause at the shared shelter", () => {
  let crossings = 0;
  const visitors = new Set();
  for (let time = 0; time < 240; time += 0.1) {
    const positions = Array.from({ length: 5 }, (_, index) => residentPosition(slotAt(index), time, 0, false));
    assert.equal(positions[4].action, "work");
    assert(positions.filter(({ action }) => action !== "work").length <= 1);
    for (const [index, { x, z, y, action }] of positions.entries()) {
      if (Math.abs(z - creekZ(x)) < creekWidth(x)) {
        assert(Math.abs(x - bridgeX) < 0.2);
        assert.equal(y, bridgeLift(z));
        assert(y > 0.1);
        crossings++;
      }
      if (action === "rest") visitors.add(index);
    }
  }
  assert(crossings > 20);
  assert.equal(visitors.size, 4);
});

test("only a confirmed exit sends a resident to the log, even when a quiet session has run for a long time", () => {
  const slot = slotAt(25);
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

test("each resident has a separate log seat at their own site, including far beyond the first bridge", () => {
  const seats = Array.from({ length: 240 }, (_, index) => {
    const slot = slotAt(index);
    const motion = new ResidentMotion(slot, "exited", 0);
    const seat = motion.position(0, 0, true);
    assert.deepEqual(seat, logSeat(slot));
    assert.equal(seat.action, "rest");
    assert(seat.z < creekZ(slot.origin + seat.x) - creekWidth(slot.origin + seat.x));
    assert(Math.abs(seat.x) < logBench.length / 2);
    return slot.origin + seat.x;
  }).sort((a, b) => a - b);
  for (let index = 1; index < seats.length; index++) {
    assert(seats[index] - seats[index - 1] > 1);
  }
});

test("restarting while walking reverses from the current location and returns to the original site", () => {
  const slot = slotAt(17);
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
    const slot = slotAt(index, workKinds[index % 3]);
    const motion = new ResidentMotion(slot, "running", 0);
    for (const [state, start] of [["exited", 1], ["running", 20]]) {
      motion.setState(state, 1, start, false);
      for (let now = start; motion.moving(now); now += 0.1) {
        const { x, y, z } = motion.position(1, now, false);
        assert(z < creekZ(slot.origin + x) - creekWidth(slot.origin + x));
        assert.equal(y, 0);
        // Pass around the bench, not through it, and keep to the resident's own half.
        if (z > logBench.z - 0.35 && z < logBench.z + 0.6 && Math.abs(x) < logBench.length / 2) {
          assert(Math.abs(x - logSeat(slot).x) < 1e-9);
        }
        assert(x * slot.x > 0);
      }
    }
  }
});

test("reduced motion seats and returns the resident immediately, including a change during travel", () => {
  const slot = slotAt(2);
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
  const slot = slotAt(0);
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
