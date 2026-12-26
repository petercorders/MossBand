import assert from "node:assert/strict";
import test from "node:test";
import { daylightAt } from "../src/daylight.ts";

const at = (hours, minutes = 0, alwaysDay = false) => daylightAt(new Date(2026, 11, 26, hours, minutes), alwaysDay);
const single = (light) => ({ from: light, to: light, mix: 0 });

test("the local clock gives the forest four distinct periods and a fixed daylight setting", () => {
  for (const [hour, period] of [[0, "night"], [6, "morning"], [12, "day"], [18, "evening"], [23, "night"]]) {
    assert.deepEqual(at(hour), single(period));
    assert.deepEqual(at(hour, 0, true), single("day"));
  }
});

test("light eases across each boundary, including the same night on both sides of midnight", () => {
  for (const [from, to, hour, minute] of [
    ["night", "morning", 5, 0], ["morning", "day", 9, 0],
    ["day", "evening", 17, 0], ["evening", "night", 20, 0],
  ]) {
    assert.deepEqual(at(hour, minute), { from, to, mix: 0.5 });
    const start = at(hour - 1, minute + 31);
    const end = at(hour, minute + 29);
    assert.equal(start.from, from);
    assert.equal(end.to, to);
    assert(start.mix > 0 && start.mix < 0.002);
    assert(end.mix < 1 && end.mix > 0.998);
  }
  assert.deepEqual(at(23, 59), at(0, 0));
});
