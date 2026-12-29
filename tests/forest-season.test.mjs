import assert from "node:assert/strict";
import test from "node:test";
import { seasonAt, seasonFor, seasonWeight } from "../src/forest-season.ts";
import { restPlaces, winterFire, workSlot } from "../src/commons.ts";
import { Grove } from "../src/motion.ts";
import { Ground } from "../src/ground.ts";

const day = (year, month, date, hour = 12) => new Date(year, month - 1, date, hour);
const season = (year, month, date, south = false) => seasonAt(day(year, month, date), south);

test("the local date gives all four seasons, with opposite seasons in the south", () => {
  for (const [month, north, south] of [[4, "spring", "autumn"], [7, "summer", "winter"],
    [10, "autumn", "spring"], [1, "winter", "summer"]]) {
    assert.equal(season(2026, month, 15).current, north);
    assert.equal(season(2026, month, 15, true).current, south);
  }
  const original = process.env.TZ;
  try {
    const instant = new Date("2026-12-01T02:00:00Z");
    process.env.TZ = "America/Vancouver";
    assert.equal(seasonAt(instant).current, "autumn");
    process.env.TZ = "Asia/Seoul";
    assert.equal(seasonAt(instant).current, "winter");
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test("changes span several civil days, including leap day, and winter holds across New Year", () => {
  assert.deepEqual(season(2026, 12, 31), season(2027, 1, 1));
  assert.equal(season(2026, 11, 27).from, "autumn");
  assert.equal(season(2026, 12, 1).mix, 0.5);
  assert.equal(season(2026, 12, 5).from, "winter");
  const samples = [season(2028, 2, 28), season(2028, 2, 29), season(2028, 3, 1), season(2028, 3, 2)];
  for (let i = 1; i < samples.length; i++) assert(samples[i].mix > samples[i - 1].mix);
  assert.deepEqual(samples[1], season(2027, 2, 28));
  assert.equal(seasonWeight(samples[1], "winter"), 1 - samples[1].mix);
  assert.equal(seasonFor(samples[1], 0.25), "spring");
  assert.equal(seasonFor(samples[1], 0.75), "winter");
  assert.deepEqual(seasonAt(day(2028, 2, 29, 0)), seasonAt(day(2028, 2, 29, 23)));
});

test("winter offers a fire and removes warm-weather rests; an answer still brings out the wave", () => {
  assert(restPlaces([0]).some(({ kind }) => kind === "sky"));
  const places = restPlaces([0], true);
  assert(places.some(({ kind }) => kind === "fire"));
  assert(places.every(({ kind, look }) => kind !== "sky" && kind !== "creek" && look !== "flowers"));
  const nooks = new Ground([], true).nooks;
  assert(nooks.some(({ kind }) => kind === "fish") && nooks.every(({ kind }) => kind !== "water"));

  const grove = new Grove(() => 0.4);
  const slot = workSlot({ site: 0, seat: 0, kind: "chop" });
  const resident = { id: "one", slot, state: "running", resting: true };
  grove.setWinter(true, 0);
  grove.update([resident], 0, false);
  let warmedUp = false;
  for (let step = 1; step <= 1800; step++) {
    const now = step / 10;
    grove.advance(now, () => true);
    const position = grove.position("one", now);
    assert(!position.recline && position.seat !== "creek" && position.look !== "flowers");
    warmedUp ||= position.look === "fire";
  }
  assert(warmedUp);
  grove.update([{ ...resident, resting: false, waiting: true }], 180, false);
  for (let time = 180; time < 210; time += 0.25) grove.advance(time, () => true);
  assert.equal(grove.position("one", 210).action, "wave");
});

test("a resident already lying on the mat gets up when winter arrives", () => {
  let seed = 15;
  const grove = new Grove(() => ((seed = (Math.imul(seed, 1664525) + 1013904223) | 0) >>> 0) / 2 ** 32);
  const slot = workSlot({ site: 0, seat: 0, kind: "chop" });
  grove.update([{ id: "one", slot, state: "running", resting: true }], 0, false);
  let change;
  for (let step = 1; step <= 6500; step++) {
    const now = step / 5;
    grove.advance(now, () => true);
    if (grove.position("one", now).recline > 0.5) {
      change = now;
      break;
    }
  }
  assert(change, "the seeded outing reaches the mat");
  grove.setWinter(true, change);
  for (let step = 1; step <= 75; step++) grove.advance(change + step / 5, () => true);
  const position = grove.position("one", change + 15);
  assert(!position.recline && position.seat !== "creek");
});

test("winter walking avoids the fire ring while crossing the old mat's vacant edge", () => {
  const summer = new Ground();
  const winter = new Ground([], true);
  const from = { x: -7.8, z: -1.65 };
  const to = { x: -4.45, z: -1.65 };
  assert(summer.free(from) && summer.free(to));
  assert(!summer.open(from, to));
  assert(winter.open(from, to));
  const west = { x: winterFire.x - 1.65, z: winterFire.z };
  const east = { x: winterFire.x + 1.65, z: winterFire.z };
  assert(winter.free(west) && winter.free(east));
  assert(!winter.free(winterFire));
  assert(!winter.open(west, east));
});
