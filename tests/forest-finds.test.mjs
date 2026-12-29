import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog, ForestFinds, notebookKey, wildlifeAt } from "../src/forest-finds.ts";

function storage(raw = null) {
  return {
    raw, fail: false,
    getItem() { return this.raw; },
    setItem(key, value) {
      assert.equal(key, notebookKey);
      if (this.fail) throw new Error("disk");
      this.raw = value;
    },
    removeItem(key) {
      assert.equal(key, notebookKey);
      if (this.fail) throw new Error("disk");
      this.raw = null;
    },
  };
}

test("first local date survives reopening, repeat finds, and explicit clearing", () => {
  const disk = storage();
  let date = new Date(2026, 6, 26, 23, 50);
  const notebook = new ForestFinds(disk, () => date);
  assert.equal(notebook.find("firefly"), true);
  date = new Date(2026, 6, 27);
  assert.equal(notebook.find("firefly"), false);
  const reopened = new ForestFinds(disk, () => date);
  assert.equal(reopened.firstFound("firefly"), "2026-07-26");
  assert.deepEqual(JSON.parse(disk.raw), { version: 1, finds: { firefly: "2026-07-26" } });
  assert.equal(reopened.clear(), true);
  assert.equal(new ForestFinds(disk).firstFound("firefly"), undefined);
});

test("damaged and newer notebook bytes stay untouched even after a new find or clear", () => {
  for (const raw of ["{", '{"version":2,"finds":{}}', '{"version":1,"finds":{"firefly":"2026-02-30"}}',
    '{"version":1,"finds":{"constructor":"2026-01-01"}}']) {
    const disk = storage(raw);
    const notebook = new ForestFinds(disk);
    assert.equal(notebook.status, "protected");
    assert.equal(notebook.find("butterfly"), true);
    assert.ok(notebook.firstFound("butterfly"));
    assert.equal(notebook.clear(), false);
    assert.equal(disk.raw, raw);
  }
});

test("failed saving retains this run's finds and a later catch saves them together", () => {
  const disk = storage();
  const notebook = new ForestFinds(disk);
  disk.fail = true;
  assert.equal(notebook.find("butterfly"), true);
  assert.ok(notebook.firstFound("butterfly"));
  assert.equal(notebook.status, "unsaved");
  assert.equal(notebook.clear(), false);
  disk.fail = false;
  notebook.find("firefly");
  assert.equal(notebook.status, "ready");
  assert.ok(new ForestFinds(disk).firstFound("butterfly"));
});

test("ordinary fishing reaches every available catch before repeats, even at either random extreme", () => {
  const seen = new Set();
  for (const random of [() => 0, () => 0.9999]) {
    for (const [season, fish] of [["spring", "petalDace"], ["summer", "sunPerch"], ["autumn", "copperChub"], ["winter", "frostSmelt"]]) {
      for (const [night, rain] of [[false, false], [true, false], [false, season !== "winter"], [true, season !== "winter"]]) {
        const notebook = new ForestFinds(storage(), () => new Date(2026, 6, 26), random);
        const pool = ["brookMinnow", fish, night ? "moonLoach" : "stripedDace", ...(rain ? ["rainTrout"] : [])];
        const catches = pool.map(() => {
          const id = notebook.catch({ season, night, rain });
          notebook.find(id);
          seen.add(id);
          return id;
        });
        assert.deepEqual(catches.toSorted(), pool.toSorted());
      }
    }
  }
  assert.deepEqual([...seen].sort(), Object.keys(catalog).filter((key) => catalog[key].kind === "fish").sort());
});

test("the two wildlife habitats support clear mild days and nights without fishing", () => {
  for (const season of ["spring", "summer", "autumn"]) {
    assert.equal(wildlifeAt({ season, night: false, rain: false }), "butterfly");
    assert.equal(wildlifeAt({ season, night: true, rain: false }), "firefly");
    assert.equal(wildlifeAt({ season, night: true, rain: true }), undefined);
  }
  assert.equal(wildlifeAt({ season: "winter", night: true, rain: false }), undefined);
});
