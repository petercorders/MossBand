import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { noticeInputs } from "../scripts/notices.mjs";

const json = (name) => JSON.parse(fs.readFileSync(new URL(name, import.meta.url), "utf8"));
const { entries, inputs } = json("../scripts/notices-index.json");

test("changes to the dependency locks or packaged assets require regenerating the notices", () => {
  assert.deepEqual(inputs, noticeInputs(), "Run node scripts/notices.mjs");
});

test("all locked production npm packages have notice entries at their installed versions", () => {
  const { packages } = json("../package-lock.json");
  const locked = Object.entries(packages)
    .filter(([location, pkg]) => location && !pkg.dev)
    .map(([location, { version }]) => [location.split("node_modules/").at(-1), version].join("@"));
  const seen = entries.filter(({ kind }) => kind === "npm").map(({ name, version }) => [name, version].join("@"));
  assert.deepEqual(seen.sort(), locked.sort());
});

test("an entry with missing evidence does not silently acquire a license", () => {
  for (const entry of entries) {
    if (entry.license && !entry.documents.length) assert(entry.missing.length, entry.name);
    for (const id of entry.missing) assert(entry.license.includes(id), entry.name);
  }
});
