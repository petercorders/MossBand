import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src-tauri");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
// The list between two marks, without comments, attributes and module paths.
const names = (file, open, close) => {
  const source = read(file);
  const start = source.indexOf(open);
  assert(start >= 0, `${file} has no ${open}`);
  const end = source.indexOf(close, start + open.length);
  assert(end >= 0, `${file} does not close ${open}`);
  return source.slice(start + open.length, end)
    .replace(/\/\/.*|#\[[^\]]*\]|"/g, "")
    .split(",").map((name) => name.trim().split("::").at(-1)).filter(Boolean).sort();
};

// The browser tests replace the native side, so only this sees a command the app would refuse.
test("the office window may invoke exactly the commands the app handles", () => {
  const handled = names("src/main.rs", "tauri::generate_handler![", "])");
  assert(handled.length > 50, "the handler list was not read");
  assert.deepEqual(names("build.rs", ".commands(&[", "]),"), handled, "build.rs");
  const allowed = JSON.parse(read("capabilities/office.json")).permissions.filter((one) => !one.startsWith("core:"));
  assert.deepEqual(allowed.sort(), handled.map((name) => `allow-${name.replaceAll("_", "-")}`).sort(), "office.json");
});
