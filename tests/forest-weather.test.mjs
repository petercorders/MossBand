import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { weatherAt } from "../src/forest-weather.ts";
import { workSlot } from "../src/commons.ts";
import { Grove } from "../src/motion.ts";

test("rain grows, passes and leaves a wet forest before the next local day", () => {
  let clear = 0;
  let rain = 0;
  let wet = 0;
  for (let day = 1; day <= 28; day++) {
    assert.deepEqual(weatherAt(new Date(2026, 11, day)).rain, 0);
    for (let minute = 0; minute < 1440; minute++) {
      const time = new Date(2026, 11, day, 0, minute, 30);
      const conditions = weatherAt(time);
      assert.deepEqual(weatherAt(new Date(time)), conditions);
      assert(conditions.wet >= conditions.rain);
      if (conditions.rain > 0) rain++;
      else if (conditions.wet > 0) wet++;
      else clear++;
    }
  }
  assert(rain > 400 && clear > rain * 8);
  assert(wet > 100 && wet < rain);
});

test("wake-up and local timezone changes sample the current clock without carrying rain forward", () => {
  const start = new Date(2026, 11, 1);
  const sample = Array.from({ length: 1440 }, (_, minute) => new Date(+start + minute * 60_000))
    .find((time) => weatherAt(time).rain === 1);
  assert(sample);
  assert.deepEqual(weatherAt(new Date(2026, 11, 2)), { rain: 0, wet: 0 });
  assert.equal(weatherAt(sample).rain, 1);
  assert.equal(weatherAt(new Date(2026, 11, 2, sample.getHours(), sample.getMinutes())).rain, 0);
  const module = new URL("../src/forest-weather.ts", import.meta.url).href;
  const utc = (zone) => execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { weatherAt } from ${JSON.stringify(module)};
     const a = new Date(2026, 11, 1, 12, 45);
     const samples = Array.from({length: 1440}, (_, i) => weatherAt(new Date(+a + i * 60_000)).rain);
     console.log(JSON.stringify([samples, weatherAt(new Date(${+sample}))]));`,
  ], { encoding: "utf8", env: { ...process.env, TZ: zone } });
  const [seoul] = JSON.parse(utc("Asia/Seoul"));
  const [newYork] = JSON.parse(utc("America/New_York"));
  assert.deepEqual(seoul, newYork, "same local calendar and clock give the same rain");
  const [, actual] = JSON.parse(utc(Intl.DateTimeFormat().resolvedOptions().timeZone));
  assert.deepEqual(actual, weatherAt(sample));
});

test("resting residents seek cover and never pick sky watching or dipping their feet in rain", () => {
  let seed = 15;
  const grove = new Grove(() => ((seed = (Math.imul(seed, 1664525) + 1013904223) | 0) >>> 0) / 2 ** 32);
  const resident = { id: "r", slot: workSlot({ kind: "chop", site: 0, seat: 0 }), state: "running", resting: false };
  grove.raining = true;
  grove.update([resident], 0, false);
  for (let time = 0; time <= 30; time += 0.1) {
    grove.advance(time, () => true);
    assert.equal(grove.position("r", time).action, "work", "keep working, including when it is time for a clear-day outing");
  }
  grove.update([{ ...resident, resting: true }], 30, false);
  const covered = new Set();
  for (let time = 30; time < 1300; time += 0.2) {
    grove.advance(time, () => true);
    const pose = grove.position("r", time);
    assert(!pose.recline && pose.seat !== "creek", `exposed pastime at ${time}`);
    if (pose.sit === 1 && (pose.seat === "shelter" || pose.seat === "tree")) covered.add(pose.seat);
  }
  assert.deepEqual(covered, new Set(["shelter", "tree"]));
  const before = grove.position("r", 1300);
  grove.raining = false;
  assert.deepEqual(grove.position("r", 1300), before, "drying out keeps the route and pose");
  grove.raining = true;
  grove.update([{ ...resident, waiting: true }], 1300, false);
  for (let time = 1300; time < 1330; time += 0.1) grove.advance(time, () => true);
  assert.equal(grove.position("r", 1330).action, "wave");
  grove.update([resident], 1330, false);
  assert.equal(grove.position("r", 1330).action, "work");
});

test("rain arriving during an exposed rest lets the resident get up in their own time", () => {
  const seeded = () => {
    let seed = 15;
    return new Grove(() => ((seed = (Math.imul(seed, 1664525) + 1013904223) | 0) >>> 0) / 2 ** 32);
  };
  const normal = seeded();
  const rainy = seeded();
  const resident = { id: "r", slot: workSlot({ kind: "chop", site: 0, seat: 0 }), state: "running", resting: true };
  for (const grove of [normal, rainy]) grove.update([resident], 0, false);
  let begins;
  for (let time = 0; time < 1300; time += 0.2) {
    if (begins !== undefined && time >= begins + 1.5) break;
    for (const grove of [normal, rainy]) grove.advance(time, () => true);
    assert.deepEqual(rainy.position("r", time), normal.position("r", time));
    if (begins === undefined && normal.position("r", time).recline > 0.5) {
      begins = time;
      rainy.raining = true;
    }
  }
  assert.notEqual(begins, undefined);
});
