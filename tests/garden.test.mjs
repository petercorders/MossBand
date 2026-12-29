import assert from "node:assert/strict";
import test from "node:test";
import { Garden, gardenKey } from "../src/garden.ts";

class Shelf extends Map {
  getItem(key) { return this.get(key) ?? null; }
  setItem(key, value) { this.set(key, value); }
  removeItem(key) { this.delete(key); }
}

const hour = 3_600_000;
const start = Date.UTC(2026, 6, 26, 12);
const time = (hours, live = 0, rain = false) => ({ wall: start + hours * hour, live: live * hour, rain });
const view = (garden, at = 0) => garden.view(at);

test("seasonal seeds sprout, bud, wait dry through a long absence, and bloom after another watering", () => {
  const shelf = new Shelf();
  let garden = new Garden(shelf);
  assert.equal(garden.tend(0, "plant", "summer", time(0)), "amberCup");
  assert.equal(garden.tend(1, "plant", "winter", time(0)), "snowLantern");
  assert.equal(view(garden).stage, "seed");
  garden.check(time(6));
  assert.equal(view(garden).stage, "sprout");
  garden.check(time(22));
  assert.equal(view(garden).stage, "bud");
  garden = new Garden(shelf);
  garden.check(time(400));
  assert.deepEqual(view(garden), { seed: "amberCup", stage: "bud", wet: false, action: "water" });
  assert.equal(garden.tend(0, "pick", "summer", time(400)), undefined);
  garden.tend(0, "water", "winter", time(400));
  garden = new Garden(shelf);
  garden.check(time(420));
  assert.equal(view(garden).stage, "bloom");
  assert.equal(garden.tend(0, "pick", "winter", time(420)), "amberCup");
  assert.equal(view(garden).stage, "empty");
  assert.equal(new Garden(shelf).view(1).stage, "bud");
});

test("rollback and replay cannot duplicate elapsed wall time and live growth carries on", () => {
  const shelf = new Shelf();
  let garden = new Garden(shelf);
  garden.tend(0, "plant", "spring", time(0));
  garden.check(time(17));
  garden = new Garden(shelf);
  garden.check(time(0));
  garden.check(time(17));
  assert.equal(view(garden).stage, "sprout");
  garden.check(time(0, 5));
  assert.equal(view(garden).stage, "bud");
  garden.check(time(17, 5));
  assert.equal(view(garden).wet, true);
  garden.check(time(0, 9));
  assert.equal(view(garden).wet, false);
  garden.tend(0, "water", "spring", time(0, 9));
  garden = new Garden(shelf);
  garden.check(time(20));
  assert.equal(view(garden).stage, "bloom");
});

test("rain waters dry plants once in a shower slot, without soaking empty beds", () => {
  const shelf = new Shelf();
  let garden = new Garden(shelf);
  garden.tend(0, "plant", "autumn", time(0));
  garden.tend(2, "plant", "autumn", time(12));
  garden.check(time(27, 0, true));
  assert.equal(view(garden).wet, true);
  assert.equal(view(garden, 1).stage, "empty");
  assert.equal(JSON.parse(shelf.get(gardenKey)).beds[2].water, 26 * hour);
  garden.tend(0, "pick", "autumn", time(47));
  garden.tend(0, "plant", "autumn", time(0));
  garden = new Garden(shelf);
  garden.check(time(27, 0, true));
  assert.equal(view(garden).wet, false);
  garden.check(time(30, 0, true));
  assert.equal(view(garden).wet, true);
});

test("protected records survive play and clearing, including damage appearing after startup", () => {
  for (const damaged of ["{", "null", '{"version":2}', '{"version":1,"beds":[42,null,null],"rainSlot":null}']) {
    const shelf = new Shelf();
    const garden = new Garden(shelf);
    shelf.set(gardenKey, damaged);
    assert.equal(garden.tend(0, "plant", "spring", time(0)), "ribbonBell");
    assert.equal(garden.status, "protected");
    assert.equal(garden.clear(), false);
    assert.equal(shelf.get(gardenKey), damaged);
  }
});

test("failed writes leave a playable garden and are retried, and clear removes the saved beds", () => {
  const shelf = new Shelf();
  const write = shelf.setItem;
  const garden = new Garden(shelf);
  shelf.setItem = () => { throw new Error(); };
  garden.tend(0, "plant", "spring", time(0));
  assert.equal(garden.status, "unsaved");
  assert.equal(view(garden).stage, "seed");
  shelf.setItem = write;
  garden.check(time(0));
  assert.equal(garden.status, "ready");
  assert.equal(new Garden(shelf).view(0).stage, "seed");
  assert.equal(garden.clear(), true);
  assert.equal(new Garden(shelf).view(0).stage, "empty");
  assert.equal(shelf.has(gardenKey), false);
});
