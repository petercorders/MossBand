import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const patches = fs.readdirSync(path.join(root, "scripts/qa")).filter((name) => name.endsWith(".patch"));

// The apps for the native checks are built from patched copies. Nothing is changed here.
test("the patches for the native checks apply to these sources", () => {
  assert(patches.length > 0);
  for (const name of patches) {
    const { status, stderr } = spawnSync("git", ["apply", "--check", `scripts/qa/${name}`], { cwd: root, encoding: "utf8" });
    assert.equal(status, 0, `${name} no longer applies. Make it again from the current sources.\n${stderr}`);
  }
});

test("native office commands are registered in the handler and allowed by the office capability", () => {
  const read = (file) => fs.readFileSync(path.join(root, "src-tauri", file), "utf8");
  const commands = read("build.rs").match(/\.commands\(&\[([\s\S]*?)\]\)/)[1].match(/\w+/g);
  const handlers = read("src/main.rs").match(/tauri::generate_handler!\[([\s\S]*?)\]/)[1].match(/\w+/g);
  const allowed = JSON.parse(read("capabilities/office.json")).permissions.filter((name) => name.startsWith("allow-"));
  assert.deepEqual(commands.sort(), handlers.sort());
  assert.deepEqual(allowed.sort(), commands.map((name) => "allow-" + name.replaceAll("_", "-")).sort());
});
