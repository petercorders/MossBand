import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { licenseSelection, noticeInputs } from "../scripts/notices.mjs";

const json = (name) => JSON.parse(fs.readFileSync(new URL(name, import.meta.url), "utf8"));
const { entries, inputs } = json("../scripts/notices-index.json");
const lockedTarget = "aarch64-apple-darwin";

function cargo(t, scenario) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "mossband-notices-"));
  t.after(() => fs.rmSync(fixture, { recursive: true }));
  const log = path.join(fixture, "calls");
  fs.writeFileSync(path.join(fixture, "cargo"), `#!/usr/bin/env node
const fs = require("node:fs");
const commands = process.argv.slice(2);
const log = process.env.NOTICE_TEST_LOG;
const scenario = process.env.NOTICE_TEST_SCENARIO;
fs.appendFileSync(log, JSON.stringify(commands) + "\\n");
if (commands.includes("--offline")) {
  if (scenario === "warm") console.log("{}");
  else {
    const errors = {
      invalidMetadata: "error: the lock file /fixtures/no matching package named/Cargo.lock needs to be updated but --locked was passed",
      cold: "error: failed to download fixture v1.0.0\\n\\nCaused by:\\n  attempting to make an HTTP request, but --offline was specified",
    };
    console.error(errors[scenario] ?? "error: no matching package named fixture found");
    process.exitCode = 101;
  }
} else if (scenario === "cold") {
  console.log("{}");
} else {
  const errors = {
    offline: "note: offline mode (via \x60--offline\x60) can sometimes cause surprising resolution failures",
    disconnected: "Caused by:\\n  [6] Could not resolve hostname (Could not resolve host: index.crates.io)",
    changedLock: "error: the lock file /fixtures/offline mode/Cargo.lock needs to be updated but --locked was passed",
  };
  console.error(errors[scenario]);
  process.exitCode = 101;
}
`, { mode: 0o700 });
  const url = new URL("../scripts/notices.mjs", import.meta.url);
  const result = spawnSync(process.execPath, [
    "--input-type=module", "--eval", "import { cargoMetadata } from " + JSON.stringify(url.href)
      + "; cargoMetadata(" + JSON.stringify(lockedTarget) + ");",
  ], {
    encoding: "utf8",
    env: { ...process.env, PATH: fixture + path.delimiter + process.env.PATH, NOTICE_TEST_LOG: log, NOTICE_TEST_SCENARIO: scenario },
  });
  return { result, calls: fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) };
}

test("a warm notice cache is read offline without a fetch", (t) => {
  const { result, calls } = cargo(t, "warm");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls.map(([command]) => command), ["metadata"]);
  assert(calls[0].includes("--offline"));
});

test("a cold notice cache retries the same locked metadata query with network access", (t) => {
  const { result, calls } = cargo(t, "cold");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls, [
    ["metadata", "--offline", "--locked", "--manifest-path", "src-tauri/Cargo.toml", "--format-version", "1", "--filter-platform", lockedTarget],
    ["metadata", "--locked", "--manifest-path", "src-tauri/Cargo.toml", "--format-version", "1", "--filter-platform", lockedTarget],
  ]);
});

test("a missing connection produces one message with the retry action", (t) => {
  for (const scenario of ["offline", "disconnected"]) {
    const { result } = cargo(t, scenario);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Cargo could not download the locked packages[^\n]+run the build again\.\n$/);
  }
});

test("a lock file error keeps Cargo's reason", (t) => {
  const { result } = cargo(t, "changedLock");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the lock file \/fixtures\/offline mode\/Cargo\.lock needs to be updated but --locked was passed/);
  assert.doesNotMatch(result.stderr, /check your network connection/);

  const { result: metadataFailure, calls } = cargo(t, "invalidMetadata");
  assert.equal(metadataFailure.status, 1);
  assert.match(metadataFailure.stderr, /the lock file \/fixtures\/no matching package named\/Cargo\.lock needs to be updated but --locked was passed/);
  assert.deepEqual(calls.map(([command]) => command), ["metadata"]);
});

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
    assert.equal(Boolean(entry.selectedLicense), Boolean(entry.license && !entry.missing.length), entry.name);
  }
});

test("license choices select a complete alternative and require every term joined by AND", () => {
  const spdx = (file) => ({ full: fs.readFileSync(new URL("../scripts/notice-sources/" + file, import.meta.url), "utf8") });
  const mit = spdx("SPDX-MIT.txt");
  const apache = spdx("Apache-LICENSE-2.0.txt");
  const mpl = spdx("Mozilla-MPL-2.0.txt");
  assert.deepEqual(licenseSelection("Apache-2.0 OR MIT", [mit]), { selectedLicense: "MIT", missing: [] });
  assert.deepEqual(licenseSelection("Apache-2.0/MIT", [mit]), { selectedLicense: "MIT", missing: [] });
  assert.deepEqual(licenseSelection("Apache-2.0 AND MIT", [mit]), { selectedLicense: null, missing: ["Apache-2.0"] });
  assert.deepEqual(licenseSelection("(Apache-2.0 OR MIT) AND MPL-2.0", [mit, mpl]), {
    selectedLicense: "MIT AND MPL-2.0", missing: [],
  });
  assert.deepEqual(licenseSelection("Apache-2.0 OR MIT AND MPL-2.0", [apache, mit]), {
    selectedLicense: "Apache-2.0", missing: [],
  });
  assert.deepEqual(licenseSelection("Apache-2.0 WITH LLVM-exception", [apache]), {
    selectedLicense: null, missing: ["Apache-2.0 WITH LLVM-exception"],
  });
});

test("the MIT-only objc2 crates retain the upstream SDK notice with the standard SPDX text", () => {
  const sources = new URL("../scripts/notice-sources/", import.meta.url);
  const sdk = createHash("sha256").update(fs.readFileSync(new URL("objc2-LICENSE.md", sources))).digest("hex");
  const mit = createHash("sha256").update(fs.readFileSync(new URL("SPDX-MIT.txt", sources))).digest("hex");
  const crates = entries.filter(({ standardMit }) => standardMit);
  assert.deepEqual(crates.map(({ name }) => name).sort(), ["block2", "objc2", "objc2-encode", "objc2-foundation"]);
  for (const { documents, sources, selectedLicense, missing } of crates) {
    assert.equal(selectedLicense, "MIT");
    assert.deepEqual(missing, []);
    assert(documents.some(({ id }) => id === mit));
    assert(documents.some(({ id }) => id === sdk));
    assert(sources.some((url) => url.startsWith("https://raw.githubusercontent.com/madsmtm/objc2/")));
    assert(sources.some((url) => url.endsWith("/text/MIT.txt")));
  }
});

test("upstream versions pin their source URLs and the exact imported originals", () => {
  for (const { revision, packages, evidence } of json("../scripts/notice-sources/index.json")) {
    assert.match(revision, /^[a-f0-9]{40}$/);
    for (const { name, version } of packages) {
      assert(entries.some((entry) => entry.kind === "cargo" && entry.name === name && entry.version === version));
    }
    for (const { url, sha256, file, referencedBy } of evidence) {
      if (referencedBy) {
        assert(evidence.some((source) => source.url === referencedBy && !source.referencedBy));
        assert(new URL(referencedBy).pathname.split("/").includes(revision));
      } else {
        assert(new URL(url).pathname.split("/").includes(revision));
      }
      assert.match(sha256, /^[a-f0-9]{64}$/);
      if (file) {
        const original = fs.readFileSync(new URL("../scripts/notice-sources/" + file, import.meta.url));
        assert.equal(createHash("sha256").update(original).digest("hex"), sha256);
      }
    }
  }
});
