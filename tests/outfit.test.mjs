import assert from "node:assert/strict";
import test from "node:test";
import { defaultOutfit, flowerPinKey, outfitKey, Wardrobe, canWearFish, canWearPin } from "../src/outfit.ts";
import { ForestFinds } from "../src/forest-finds.ts";

const outfit = { pin: "none", hat: "acorn", cloak: "lagoon", pattern: "bands", skin: "deep", hair: "silver", bag: "basket" };
const { pin, ...base } = outfit;
const record = JSON.stringify({ version: 1, ...base });
function shelf(raw = null) {
  return {
    raw, flower: null,
    getItem(key) { return key === flowerPinKey ? this.flower : this.raw; },
    setItem(key, value) { if (key === flowerPinKey) this.flower = value; else this.raw = value; },
    removeItem(key) { if (key === flowerPinKey) this.flower = null; else this.raw = null; },
  };
}

test("wearing an outfit saves only choices and restoring the original removes the record", () => {
  const storage = shelf();
  const wardrobe = new Wardrobe(storage);
  assert.deepEqual(wardrobe.current, defaultOutfit);
  wardrobe.wear(outfit);
  assert.deepEqual(JSON.parse(storage.raw), JSON.parse(record));
  const next = new Wardrobe(storage);
  assert.deepEqual(next.current, outfit);
  next.wear({ ...defaultOutfit });
  assert.equal(storage.raw, null);
});

test("bad or newer data survives changes and reset, even if replaced while trying clothes on", () => {
  for (const raw of ["", "{", "null", "[]", JSON.stringify({ version: 2, ...outfit }),
    JSON.stringify({ version: 1, ...base, extra: true }), ...Object.keys(base).flatMap((key) =>
      [undefined, "toString", ["basket"], null].map((bad) => JSON.stringify({ version: 1, ...base, [key]: bad })))]) {
    const storage = shelf(raw);
    const wardrobe = new Wardrobe(storage);
    assert.deepEqual(wardrobe.current, defaultOutfit);
    assert.equal(wardrobe.status, "protected");
    for (const choice of [outfit, defaultOutfit]) {
      wardrobe.wear(choice);
      assert.deepEqual(wardrobe.current, choice);
      assert.equal(storage.raw, raw);
      const changed = shelf(record);
      const other = new Wardrobe(changed);
      changed.raw = raw;
      other.wear(choice);
      assert.equal(changed.raw, raw);
    }
  }
});

test("read and write failures leave the choice usable in this window and allow retry", () => {
  for (const operation of ["getItem", "setItem", "removeItem"]) {
    const storage = shelf(record);
    const original = storage[operation];
    storage[operation] = () => { throw new Error(); };
    const wardrobe = new Wardrobe(storage);
    const choice = operation === "removeItem" ? defaultOutfit : { ...outfit, hat: "curls" };
    wardrobe.wear(choice);
    assert.equal(wardrobe.status, "unsaved");
    assert.deepEqual(wardrobe.current, choice);
    assert.equal(storage.raw, record);
    storage[operation] = original;
    wardrobe.wear(choice);
    assert.equal(wardrobe.status, "ready");
    assert.deepEqual(new Wardrobe(storage).current, choice);
  }
});

test("a fish in the notebook unlocks the pattern, and clearing it leaves a worn one alone", () => {
  const finds = new ForestFinds(new MapStorage());
  finds.find("butterfly");
  finds.find("firefly");
  assert.equal(canWearFish(finds, outfit), false);
  finds.find("rainTrout");
  assert.equal(canWearFish(finds, outfit), true);
  finds.clear();
  assert.equal(canWearFish(finds, { ...outfit, pattern: "fish" }), true);
  assert.equal(canWearFish(finds, outfit), false);
});

class MapStorage extends Map {
  getItem(key) { return this.get(key) ?? null; }
  setItem(key, value) { this.set(key, value); }
  removeItem(key) { this.delete(key); }
}


test("the first flower unlocks an independent pin and a worn pin survives older outfit edits", () => {
  const storage = shelf(record);
  const wardrobe = new Wardrobe(storage);
  const finds = new ForestFinds(new MapStorage());
  finds.find("brookMinnow");
  assert.equal(canWearPin(finds, wardrobe.current), false);
  finds.find("ribbonBell");
  assert.equal(canWearPin(finds, wardrobe.current), true);
  wardrobe.wear({ ...outfit, pin: "petalPin" });
  assert.equal(storage.raw, record);
  assert.equal(storage.flower, '{"version":1,"pin":"petalPin"}');
  storage.raw = JSON.stringify({ version: 1, ...base, cloak: "rose" });
  const reopened = new Wardrobe(storage);
  finds.clear();
  assert.equal(canWearPin(finds, reopened.current), true);
  assert.equal(reopened.current.cloak, "rose");
  assert.equal(reopened.current.pin, "petalPin");
  reopened.wear({ ...reopened.current, pin: "none" });
  assert.equal(canWearPin(finds, reopened.current), false);
  assert.equal(storage.flower, null);
});
