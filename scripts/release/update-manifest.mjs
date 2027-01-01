import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const base = "https://github.com/petercorders/MossBand/releases/download";

// What each architecture argument names: the released file and the updater platforms it serves.
const macos = (arch, ...slices) => ({ file: version => `Mossband-${version}-macos-${arch}.app.tar.gz`, platforms: slices.map(slice => `darwin-${slice}`) });
const windows = (arch, slice) => ({ file: version => `Mossband-${version}-windows-${arch}-setup.exe`, platforms: [`windows-${slice}`] });
const releases = {
  arm64: macos("arm64", "aarch64"),
  x86_64: macos("x86_64", "x86_64"),
  universal: macos("universal", "aarch64", "x86_64"),
  "windows-x64": windows("x64", "x86_64"),
  "windows-arm64": windows("arm64", "aarch64"),
};

function draft(archive, version, architecture, english, korean) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.ok(Object.hasOwn(releases, architecture), "Unknown release architecture");
  const release = releases[architecture];
  const file = path.basename(archive);
  assert.equal(file, release.file(version));
  assert.ok(fs.statSync(archive).size > 0);
  const signature = fs.readFileSync(`${archive}.sig`, "utf8").trim();
  assert.match(signature, /^[A-Za-z0-9+/]+={0,2}$/);
  const en = fs.readFileSync(english, "utf8").trim();
  const ko = fs.readFileSync(korean, "utf8").trim();
  for (const notes of [en, ko]) assert.ok(notes.length && [...notes].length <= 4000, "Release notes must contain 1–4000 characters per language");
  const artifact = { signature, url: `${base}/v${version}/${file}` };
  return {
    version,
    notes: en,
    localizedNotes: { en, ko },
    platforms: Object.fromEntries(release.platforms.map(platform => [platform, artifact])),
  };
}

function descriptor(manifest, platform) {
  const { version, notes, localizedNotes } = manifest;
  const { url, signature } = manifest.platforms[platform];
  return { version, notes, localizedNotes, platform, url, signature };
}

function metadataPath(directory, platform) {
  return path.join(directory, `${platform}.json`);
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
}

function prepare(directory, ...inputs) {
  const manifest = draft(...inputs);
  fs.mkdirSync(directory);
  writeJson(path.join(directory, "draft.json"), manifest);
  for (const platform of Object.keys(manifest.platforms)) {
    writeJson(metadataPath(directory, platform), descriptor(manifest, platform));
  }
}

function create(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "draft.json"), "utf8"));
  for (const [platform, artifact] of Object.entries(manifest.platforms)) {
    const file = metadataPath(directory, platform);
    artifact.metadata = fs.readFileSync(file, "utf8");
    artifact.metadataSignature = fs.readFileSync(`${file}.sig`, "utf8").trim();
    verifyDescriptor(manifest, platform);
  }
  return manifest;
}

function verifyDescriptor(manifest, platform) {
  const { metadata, metadataSignature } = manifest.platforms[platform];
  assert.match(metadataSignature, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.deepEqual(JSON.parse(metadata), descriptor(manifest, platform));
}

function merge(files) {
  assert.ok(files.length > 1, "Pass the manifest from each architecture build");
  const [first, ...rest] = files.map(file => JSON.parse(fs.readFileSync(file, "utf8")));
  for (const platform of Object.keys(first.platforms)) verifyDescriptor(first, platform);
  for (const next of rest) {
    assert.equal(next.version, first.version, "Manifest versions differ");
    assert.equal(next.notes, first.notes, "Release notes differ");
    assert.deepEqual(next.localizedNotes, first.localizedNotes, "Localized release notes differ");
    for (const [platform, artifact] of Object.entries(next.platforms)) {
      verifyDescriptor(next, platform);
      assert.ok(!Object.hasOwn(first.platforms, platform), `Duplicate platform ${platform}`);
      first.platforms[platform] = artifact;
    }
  }
  return first;
}

const [mode, output, ...args] = process.argv.slice(2);
assert.ok(output && ["prepare", "create", "merge"].includes(mode), "Use prepare DIR ARCHIVE VERSION ARCH EN_NOTES KO_NOTES, create OUTPUT DIR or merge OUTPUT MANIFESTS…");
if (mode === "prepare") prepare(output, ...args);
else writeJson(output, mode === "create" ? create(...args) : merge(args));
