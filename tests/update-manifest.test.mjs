import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const script = path.resolve(import.meta.dirname, "../scripts/release/update-manifest.mjs");
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const ok = (...args) => {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
};

// The signatures here only have the shape of one; the app is what verifies them.
function release(directory, file, architecture, notes = "New paths.") {
  const archive = path.join(directory, file);
  fs.writeFileSync(archive, file);
  fs.writeFileSync(`${archive}.sig`, "c2lnbmF0dXJl\n");
  const english = path.join(directory, "en.txt");
  const korean = path.join(directory, "ko.txt");
  fs.writeFileSync(english, notes);
  fs.writeFileSync(korean, "New paths, Korean.");
  const metadata = path.join(directory, `metadata-${architecture}`);
  const prepared = run("prepare", metadata, archive, "1.2.3", architecture, english, korean);
  if (prepared.status !== 0) return { error: prepared.stderr };
  for (const name of fs.readdirSync(metadata)) {
    if (name !== "draft.json") fs.writeFileSync(path.join(metadata, `${name}.sig`), "c2lnbmF0dXJl\n");
  }
  const manifest = path.join(directory, `${architecture}.json`);
  ok("create", manifest, metadata);
  return { manifest, entries: JSON.parse(fs.readFileSync(manifest, "utf8")).platforms };
}

test("Windows installers join the macOS release in one signed list", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mossband-manifest-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const mac = release(directory, "Mossband-1.2.3-macos-universal.app.tar.gz", "universal");
  const x64 = release(directory, "Mossband-1.2.3-windows-x64-setup.exe", "windows-x64");
  const arm = release(directory, "Mossband-1.2.3-windows-arm64-setup.exe", "windows-arm64");
  assert.deepEqual(Object.keys(x64.entries), ["windows-x86_64"]);
  assert.deepEqual(Object.keys(arm.entries), ["windows-aarch64"]);
  const merged = path.join(directory, "latest.json");
  ok("merge", merged, mac.manifest, x64.manifest, arm.manifest);
  const { platforms } = JSON.parse(fs.readFileSync(merged, "utf8"));
  assert.deepEqual(Object.keys(platforms), ["darwin-aarch64", "darwin-x86_64", "windows-x86_64", "windows-aarch64"]);
  assert.deepEqual(platforms["windows-x86_64"], x64.entries["windows-x86_64"]);
  assert.equal(platforms["windows-aarch64"].url,
    "https://github.com/petercorders/MossBand/releases/download/v1.2.3/Mossband-1.2.3-windows-arm64-setup.exe");
  assert.equal(JSON.parse(platforms["windows-aarch64"].metadata).platform, "windows-aarch64");

  assert.match(run("merge", path.join(directory, "twice.json"), x64.manifest, x64.manifest).stderr, /Duplicate platform/);
  const other = release(directory, "Mossband-1.2.3-windows-arm64-setup.exe", "windows-arm64-other", "Else.");
  assert.match(other.error, /Unknown release architecture/);
});

test("an installer is listed only under its own release name", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mossband-manifest-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.ok(release(directory, "Mossband-1.2.3-windows-x64-setup.exe", "windows-arm64").error);
});
