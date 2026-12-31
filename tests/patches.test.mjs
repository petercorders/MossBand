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

for (const command of ["forest_news", "worktree_suggest_branch", "outside_agents", "outside_register"]) {
  test(`the native office window can invoke ${command}`, () => {
    const read = (file) => fs.readFileSync(path.join(root, "src-tauri", file), "utf8");
    assert.match(read("build.rs"), new RegExp(`^\\s*"${command}",$`, "m"));
    assert.match(read("src/main.rs"), new RegExp(`^\\s*${command},$`, "m"));
    assert(JSON.parse(read("capabilities/office.json")).permissions.includes(`allow-${command.replaceAll("_", "-")}`));
  });
}
