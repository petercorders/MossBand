// node scripts/notices.mjs after npm ci.
// Run with --check to compare a fresh generation to the checked-in index,
// or --check-inputs to check freshness without caches.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { emailAddresses } from "./release/email-addresses.mjs";

const root = path.resolve(import.meta.dirname, "..");
const output = "src/third-party-notices.json";
const index = "scripts/notices-index.json";
const sourceFolder = "scripts/notice-sources";
const sourceIndex = sourceFolder + "/index.json";
const emailNotices = sourceFolder + "/email-notices.json";
// What the Windows installer and program carry that is no npm or Cargo package.
const windowsIndex = sourceFolder + "/windows.json";
const standardMit = sourceFolder + "/SPDX-MIT.txt";
const spdxMitUrl = "https://github.com/spdx/license-list-data/blob/v3.26.0/text/MIT.txt";
const originalIcons = new Set(["src-tauri/icons/icon.png", "src-tauri/icons/icon.icns"]);
const targets = [
  "aarch64-apple-darwin", "x86_64-apple-darwin", "aarch64-pc-windows-msvc", "x86_64-pc-windows-msvc",
];
const read = (file) => fs.readFileSync(path.join(root, file));
const json = (file) => JSON.parse(read(file));
const config = () => json("src-tauri/tauri.conf.json");
const digest = (data) => createHash("sha256").update(data).digest("hex");

function assets() {
  const files = new Set((config().bundle?.icon ?? []).map((file) => path.posix.join("src-tauri", file)));
  // Vite copies public files and can import assets from src. README media lives outside both.
  const bundled = /\.(?:avif|bmp|gif|icns|ico|jpe?g|png|svg|webp|otf|ttf|ttc|woff2?)$/i;
  for (const folder of ["public", "src"]) {
    if (!fs.existsSync(path.join(root, folder))) continue;
    for (const file of fs.readdirSync(path.join(root, folder), { recursive: true })) {
      if (bundled.test(file)) files.add(path.posix.join(folder, file));
    }
  }
  return [...files].sort();
}

export function noticeInputs() {
  const originals = json(sourceIndex).flatMap(({ evidence }) => evidence.flatMap(({ file }) =>
    file ? [sourceFolder + "/" + file] : []));
  const files = [
    "package.json", "package-lock.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
    "src-tauri/tauri.conf.json", "vite.config.ts", "scripts/notices.mjs",
    "scripts/release/email-addresses.mjs", standardMit,
    "LICENSE", "src-tauri/icons/mossband.svg", sourceIndex, ...new Set(originals), ...assets(),
    windowsIndex, ...json(windowsIndex).map(({ file }) => sourceFolder + "/" + file),
  ];
  return Object.fromEntries(files.sort().map((file) => [file, digest(read(file))]));
}

function upstreamEvidence() {
  const checked = new Map();
  for (const { repository, revision, packages, evidence } of json(sourceIndex)) {
    const originals = evidence.flatMap(({ file, sha256 }) => {
      if (!file) return [];
      const bytes = read(sourceFolder + "/" + file);
      if (digest(bytes) !== sha256) throw new Error("Upstream notice differs from the pinned source: " + file);
      return [{ name: file, full: bytes.toString("utf8") }];
    });
    const sources = evidence.map(({ url }) => url);
    for (const { name, version } of packages) checked.set(name + "@" + version, { repository, revision, originals, sources });
  }
  return checked;
}

function upstream(pkg, checked) {
  if (pkg.kind !== "cargo") return;
  const source = checked.get(pkg.name + "@" + pkg.version);
  if (!source) return;
  const vcs = JSON.parse(fs.readFileSync(path.join(pkg.directory, ".cargo_vcs_info.json"), "utf8"));
  if (vcs.git?.sha1 !== source.revision) throw new Error("Upstream notice is for another release of " + pkg.name);
  return source;
}

function npmPackages() {
  // Follow the runtime lock graph so the notices include packages used only by
  // lazy chunks, such as the editor grammars and their parser dependencies.
  return Object.entries(json("package-lock.json").packages)
    .filter(([location, pkg]) => location && !pkg.dev)
    .map(([location, { version }]) => {
      const metadata = json(path.posix.join(location, "package.json"));
      const expectedName = location.split("node_modules/").at(-1);
      if (metadata.name !== expectedName || metadata.version !== version) {
        throw new Error("Run npm ci before generating notices for " + location);
      }
      return { kind: "npm", name: metadata.name, version, license: metadata.license, directory: path.join(root, location) };
    });
}

const manifest = ["--locked", "--manifest-path", "src-tauri/Cargo.toml"];
const cargoOptions = { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
const offlineCacheMiss = /^[\t ]*(?:error: )?(?:no matching package named |attempting to make an HTTP request, but --offline was specified|can't checkout[^\r\n]+offline mode)/m;
const offlineCargoNote = /^note: offline mode \(via `--offline`\) can sometimes cause surprising resolution failures\r?$/m;
const cargoNetworkCause = /^[\t ]*(?:error: |\[\d+\] )?(?:network failure|could not (?:resolve host(?:name)?|connect)|failed to connect|connection (?:reset|refused|timed out)|timeout was reached)\b/im;

export function cargoMetadata(target) {
  const args = [
    "metadata", "--offline", ...manifest, "--format-version", "1", "--filter-platform", target,
  ];
  let result = spawnSync("cargo", args, cargoOptions);
  if (result.status !== 0 &&
      offlineCacheMiss.test(result.stderr ?? "")) {
    // A cross-target fetch can leave packages that metadata needs out of the cache.
    result = spawnSync("cargo", args.filter((arg) => arg !== "--offline"), cargoOptions);
    const reason = (result.stderr ?? "").trim();
    if (result.status !== 0 && (offlineCargoNote.test(reason) || cargoNetworkCause.test(reason))) {
      console.error("Cargo could not download the locked packages for the open-source notices, so check your network connection and run the build again.");
      process.exit(1);
    }
  }
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim());
  return JSON.parse(result.stdout);
}

function cargoPackages() {
  const packages = new Map();
  for (const target of targets) {
    const { packages: available, resolve } = cargoMetadata(target);
    // The runtime dependency closure of each macOS and Windows target. Build-only and test dependencies
    // of Mossband are outside it. Normal edges include proc macros and can conservatively
    // include crates dropped by the linker.
    const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
    const byId = new Map(available.map((pkg) => [pkg.id, pkg]));
    const visiting = [resolve.root];
    const seen = new Set();
    for (const id of visiting) {
      if (seen.has(id)) continue;
      seen.add(id);
      for (const dep of nodes.get(id).deps) {
        if (dep.dep_kinds.some(({ kind }) => kind === null)) visiting.push(dep.pkg);
      }
      if (id === resolve.root || packages.has(id)) continue;
      const { name, version, license, license_file: declaredFile, manifest_path } = byId.get(id);
      packages.set(id, { kind: "cargo", name, version, license, declaredFile, directory: path.dirname(manifest_path) });
    }
  }
  return [...packages.values()];
}

function documents({ directory, declaredFile }) {
  const named = /^(?:licen[cs]es?|copying|copyright|notice|unlicense|third[-_ ]party)(?:$|[._ -])/i;
  const files = new Set();
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!named.test(entry.name)) continue;
    if (entry.isFile()) files.add(entry.name);
    if (entry.isDirectory()) {
      for (const nested of fs.readdirSync(path.join(directory, entry.name), { withFileTypes: true })) {
        if (nested.isFile()) files.add(path.posix.join(entry.name, nested.name));
      }
    }
  }
  if (declaredFile) {
    const declared = path.resolve(directory, declaredFile);
    if (fs.existsSync(declared)) {
      const relative = path.relative(fs.realpathSync(directory), fs.realpathSync(declared));
      if (relative && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)) {
        files.add(relative);
      }
    }
  }
  return [...files].sort().flatMap((name) => {
    const full = fs.readFileSync(path.resolve(directory, name), "utf8");
    return full.trim() ? [{ name, full }] : [];
  });
}

// Match identifying phrases in the supplied texts. An identifier alone, or a
// reference in a README, is insufficient evidence that the full text was shipped.
const signatures = {
  "0BSD": /permission to use, copy, modify, and\/or distribute.+?provided "as is"/is,
  "Apache-2.0": /apache license\s+version 2\.0.+?9\. accepting warranty or additional liability.+?reason\s+of your accepting any such warranty or additional liability/is,
  "Apache-2.0 WITH LLVM-exception": /llvm exceptions to the apache 2\.0 license/is,
  "BSD-2-Clause": /redistributions in binary form(?!.*neither the name).*?this software is provided/is,
  "BSD-3-Clause": /redistributions in binary form.+?(?:neither the name|the name of [\w ]+, or the names of its contributors\s+may not be used).+?this software is provided/is,
  "bzip2-1.0.6": /this program, "bzip2".+?julian r seward.+?altered source versions.+?this software is provided/is,
  "CPL-1.0": /common public license version 1\.0.+?7\. general/is,
  "CC0-1.0": /1\. copyright and related rights.+?4\. limitations and disclaimers/is,
  "MIT": /permission is hereby granted.+?above copyright notice and this permission notice.+?the software is provided/is,
  "MIT-0": /mit no attribution.+?permission is hereby granted.+?the software is provided/is,
  "MPL-2.0": /mozilla public license.+?version 2\.0.+?exhibit b/is,
  "Unicode-3.0": /unicode license v3.+?permission is hereby granted.+?except as contained in this notice/is,
  "Unlicense": /this is free and unencumbered software.+?for more information/is,
  "Zlib": /this software is provided .as.is.+?origin of this software.+?altered source versions/is,
};

export function licenseSelection(expression, docs) {
  if (!expression) return { selectedLicense: null, missing: [] };
  // Legacy Cargo manifests spell a choice with / (the predecessor of SPDX OR).
  const tokens = expression.split(/(\s+(?:AND|OR)\s+|[()/])/)
    .map((token) => token.trim()).filter(Boolean).map((token) => token === "/" ? "OR" : token);
  let offset = 0;
  const invalid = () => new Error("Invalid license expression: " + expression);
  const hasText = (id) => Object.hasOwn(signatures, id) && docs.some(({ full }) => signatures[id].test(full));

  function term() {
    const token = tokens[offset++];
    if (token === "(") {
      const choice = alternatives();
      if (tokens[offset++] !== ")") throw invalid();
      return choice;
    }
    if (!token || token === "AND" || token === "OR" ||
        !/^[\w.+-]+(?: WITH [\w.+-]+)?$/.test(token)) throw invalid();
    const required = token.includes(" WITH ") ? [token.split(" WITH ")[0], token] : [token];
    return { selected: token, missing: required.filter((id) => !hasText(id)) };
  }

  function conjunction() {
    let choice = term();
    while (tokens[offset] === "AND") {
      offset++;
      const next = term();
      choice = {
        selected: choice.selected + " AND " + next.selected,
        missing: [...new Set([...choice.missing, ...next.missing])],
      };
    }
    return choice;
  }

  function alternatives() {
    let choice = conjunction();
    while (tokens[offset] === "OR") {
      offset++;
      const next = conjunction();
      if (next.missing.length < choice.missing.length) choice = next;
    }
    return choice;
  }

  const { selected, missing } = alternatives();
  if (offset !== tokens.length) throw invalid();
  return { selectedLicense: missing.length ? null : selected, missing };
}

function generate() {
  const texts = {};
  const checked = upstreamEvidence();
  const entries = [...npmPackages(), ...cargoPackages()]
    .sort((a, b) => {
      const key = ({ kind, name, version }) => [kind, name, version].join("/");
      return key(a) < key(b) ? -1 : Number(key(a) > key(b));
    })
    .map((pkg) => {
      const { kind, name, version } = pkg;
      const license = typeof pkg.license === "string" ? pkg.license : null;
      const source = upstream(pkg, checked);
      // The updater's TLS dependency offers either license. Ship its Apache text without
      // importing the separate MIT notice's contact address into release artifacts.
      const apachePkiNotice = kind === "cargo" && name === "rustls-pki-types" && license === "MIT OR Apache-2.0";
      const docs = [...documents(pkg), ...(source?.originals ?? [])]
        .filter(({ name }) => !apachePkiNotice || name !== "LICENSE-MIT");
      const sources = [...(source?.sources ?? [])];
      const usesStandardMit = source?.repository === "https://github.com/madsmtm/objc2" &&
        license === "MIT" && !docs.some(({ full }) => signatures.MIT.test(full));
      if (usesStandardMit) {
        docs.push({ name: "SPDX-MIT.txt", full: read(standardMit).toString("utf8") });
        sources.push(spdxMitUrl);
      }
      if (kind === "cargo" && license?.includes("MPL-2.0")) {
        sources.push(`https://crates.io/crates/${name}/${version}`);
      }
      return { kind, name, version, license, ...licenseSelection(license, docs),
        ...(usesStandardMit ? { standardMit: true } : {}), sources, documents: docs.map(({ name, full }) => {
        const id = digest(full);
        texts[id] = full;
        return { name, id };
      }) };
    });
  for (const name of assets()) {
    const kind = /\.(?:otf|ttf|ttc|woff2?)$/i.test(name) ? "font" : "image";
    const entry = { kind, name, version: config().version, license: null, selectedLicense: null, missing: [], sources: [], documents: [] };
    if (originalIcons.has(name)) {
      const full = read("LICENSE").toString("utf8");
      const id = digest(full);
      texts[id] = full;
      entry.license = "MIT";
      entry.selectedLicense = "MIT";
      entry.sources = ["https://github.com/petercorders/MossBand/blob/main/src-tauri/icons/mossband.svg"];
      entry.documents.push({ name: "LICENSE", id });
    }
    entries.push(entry);
  }
  for (const { name, version, license, url, file, sha256 } of json(windowsIndex)) {
    const bytes = read(sourceFolder + "/" + file);
    if (digest(bytes) !== sha256) throw new Error("Notice differs from the pinned original: " + file);
    const full = bytes.toString("utf8");
    texts[sha256] = full;
    entries.push({ kind: "component", name, version, license, ...licenseSelection(license, [{ full }]),
      sources: [url], documents: [{ name: file, id: sha256 }] });
  }
  return { entries, texts };
}

function main(mode) {
  const inputs = noticeInputs();
  const checked = mode === undefined ? null : json(index);
  const fresh = checked !== null && JSON.stringify(checked.inputs) === JSON.stringify(inputs);
  if (mode === "--check-inputs") {
    if (!fresh) {
      throw new Error("Notices are out of date. Run node scripts/notices.mjs");
    }
  } else if (mode === "--check" || mode === "--prepare" || mode === undefined) {
    if (mode === "--prepare" && fresh && fs.existsSync(path.join(root, output)) &&
        digest(read(output)) === checked.outputSha256) return;

    // Keep complete upstream texts in the build output, including upstream attribution, with
    // repeated texts stored once. The tracked index pins each exact document by its digest.
    const notices = generate();
    const payload = JSON.stringify(notices) + "\n";
    const updated = JSON.stringify({ inputs, outputSha256: digest(payload), entries: notices.entries }, null, 2) + "\n";
    // Snapshot the unchanged third-party texts so the release audit reads only reviewed inputs.
    const thirdPartyIds = new Set(notices.entries.filter(({ kind }) => ["npm", "cargo", "component"].includes(kind))
      .flatMap(({ documents }) => documents.map(({ id }) => id)));
    const originals = JSON.stringify(Object.fromEntries(Object.entries(notices.texts)
      .filter(([id, text]) => thirdPartyIds.has(id) && emailAddresses(text).length).sort()), null, 2) + "\n";
    if (mode === undefined) {
      fs.writeFileSync(path.join(root, index), updated);
      fs.writeFileSync(path.join(root, emailNotices), originals);
      for (const { kind, name, version, license, missing } of notices.entries) {
        if (!license || missing.length) console.log(kind, name, version, missing.join(", ") || "unverified");
      }
    } else if (read(index).toString("utf8") !== updated || read(emailNotices).toString("utf8") !== originals) {
      throw new Error("Notices have changed. Run node scripts/notices.mjs");
    }
    if (mode !== "--check") fs.writeFileSync(path.join(root, output), payload);
  } else {
    throw new Error("Usage: node scripts/notices.mjs [--check | --check-inputs | --prepare]");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main(process.argv[2]);
