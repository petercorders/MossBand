import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { updateCask } from "../scripts/release/cask.mjs";

const cask = fs.readFileSync(new URL("../Casks/mossband.rb", import.meta.url), "utf8");
const arm = "a".repeat(64);
const intel = "b".repeat(64);

function folder(t) {
  const result = fs.mkdtempSync(path.join(os.tmpdir(), "mossband-cask-"));
  t.after(() => fs.rmSync(result, { recursive: true }));
  return result;
}

function sumFile(dir, architecture, digest, { version = "9.8.7", file, name } = {}) {
  const archive = `Mossband-${version}-macos-${architecture}.zip`;
  const target = path.join(dir, file ?? `${archive}.sha256`);
  fs.writeFileSync(target, `${digest}  ${name ?? archive}\n`);
  return target;
}

test("writes the version and both sums, and nothing else", t => {
  const dir = folder(t);
  const files = [sumFile(dir, "arm64", arm), sumFile(dir, "x86_64", intel.toUpperCase())];
  const result = updateCask(cask, "9.8.7", ...files);
  const expected = cask.replace(/version "[^"]+"/, 'version "9.8.7"')
    .replace(/arm:   "[^"]+"/, `arm:   "${arm}"`).replace(/intel: "[0-9a-f]{64}"/, `intel: "${intel}"`);
  assert.equal(result, expected);
  assert.equal(updateCask(result, "9.8.7", ...files), result);
});

test("refuses a wrong version, sum, file name or cask", t => {
  const dir = folder(t);
  const good = [sumFile(dir, "arm64", arm), sumFile(dir, "x86_64", intel)];
  for (const version of ["v9.8.7", "9.8", "9.8.7-rc.1", ""]) {
    assert.throws(() => updateCask(cask, version, ...good), /Version must be/);
  }
  for (const digest of ["a".repeat(63), "a".repeat(65), "g".repeat(64)]) {
    const bad = sumFile(folder(t), "arm64", digest);
    assert.throws(() => updateCask(cask, "9.8.7", bad, good[1]), /64-digit/);
  }
  assert.throws(() => updateCask(cask, "9.8.7", good[1], good[0]), /Expected Mossband-9\.8\.7-macos-arm64/);
  assert.throws(() => updateCask(cask, "9.8.8", ...good), /Expected Mossband-9\.8\.8/);
  const renamed = sumFile(folder(t), "arm64", arm, { file: "arm64.sha256" });
  assert.throws(() => updateCask(cask, "9.8.7", renamed, good[1]), /Expected/);
  const otherArchive = sumFile(folder(t), "x86_64", intel, { name: "Mossband-9.8.6-macos-x86_64.zip" });
  assert.throws(() => updateCask(cask, "9.8.7", good[0], otherArchive), /is for Mossband-9\.8\.6/);
  for (const other of [
    cask.replace('cask "mossband"', 'cask "other"'),
    cask.replace(/^  version .*$/m, "  version :latest"),
    cask.replace(/^  version .*$/m, "$&\n$&"),
    cask.replace(/^  sha256 [^\n]*\n[^\n]*$/m, "  sha256 :no_check"),
    cask.replace("-macos-#{arch}.zip", "-macos.zip"),
  ]) {
    assert.notEqual(other, cask);
    assert.throws(() => updateCask(other, "9.8.7", ...good), /not in the form/);
  }
});

test("the command rewrites the cask in place and leaves it alone on refusal", t => {
  const dir = folder(t);
  fs.mkdirSync(path.join(dir, "scripts/release"), { recursive: true });
  fs.mkdirSync(path.join(dir, "Casks"));
  const script = path.join(dir, "scripts/release/cask.mjs");
  fs.copyFileSync(new URL("../scripts/release/cask.mjs", import.meta.url), script);
  const target = path.join(dir, "Casks/mossband.rb");
  fs.writeFileSync(target, cask);
  const files = [sumFile(dir, "arm64", arm), sumFile(dir, "x86_64", intel)];
  const run = version => spawnSync(process.execPath, [script, version, ...files], { encoding: "utf8" });
  assert.equal(run("9.8").status, 1);
  assert.equal(fs.readFileSync(target, "utf8"), cask);
  assert.equal(run("9.8.7").status, 0);
  const first = fs.readFileSync(target, "utf8");
  assert.match(first, /version "9\.8\.7"/);
  assert.equal(run("9.8.7").status, 0);
  assert.equal(fs.readFileSync(target, "utf8"), first);
});
