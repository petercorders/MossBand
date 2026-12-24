import assert from "node:assert/strict";
import test from "node:test";
import {
  commonsResidents, gardenPosition, restSeats, roomSlot, squareRange, walkPosition,
} from "../src/commons.ts";

test("work areas keep their places as the connected forest extends", () => {
  const centers = [];
  for (let square = 0; square < 60; square++) {
    const [start, end] = squareRange(square);
    if (square) assert.equal(start, squareRange(square - 1)[1]);
    for (let index = start; index < end; index++) {
      const slot = roomSlot(index);
      assert.equal(slot.square, square);
      assert(!centers.some(([x, z]) => x === slot.origin + slot.x && z === slot.z));
      centers.push([slot.origin + slot.x, slot.z]);
    }
  }
  assert.equal(centers.slice(0, commonsResidents).filter(([x]) => Math.abs(x) < 9).length, commonsResidents);
  assert(centers[commonsResidents][0] > 9);
});

test("neighbors share the clearing route with space between them in motion and at rest", () => {
  for (let time = 0; time < 22; time += 0.08) {
    const positions = Array.from({ length: commonsResidents }, (_, index) => walkPosition(roomSlot(index), time));
    for (let index = 0; index < positions.length; index++) {
      const [x, z] = positions[index];
      assert(Math.abs(x) < 4 && z > 2 && z < 6);
      for (const [otherX, otherZ] of positions.slice(index + 1)) {
        assert(Math.hypot(x - otherX, z - otherZ) > 1.1);
      }
    }
  }
});

test("the sheltered bench has two independent seats and shared activities have room for all neighbors", () => {
  const garden = Array.from({ length: commonsResidents }, (_, index) => gardenPosition(roomSlot(index)));
  for (const spots of [garden, restSeats]) {
    assert.equal(spots.length, commonsResidents);
    for (let index = 0; index < spots.length; index++) {
      for (const other of spots.slice(index + 1)) {
        assert(Math.hypot(spots[index].x - other.x, spots[index].z - other.z) > 0.95);
      }
    }
  }
  assert.equal(restSeats[0].z, restSeats[1].z);
  assert.notEqual(restSeats[0].z, restSeats[2].z);
});
