// Run on the uncompressed frontend as well as the signed app. Tauri embeds and
// compresses the frontend, so a scan of the Mach-O alone cannot inspect that input.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { emailAddresses, emailMatches } from "./email-addresses.mjs";

const originals = JSON.parse(fs.readFileSync(new URL("../notice-sources/email-notices.json", import.meta.url), "utf8"));
const { entries } = JSON.parse(fs.readFileSync(new URL("../notices-index.json", import.meta.url), "utf8"));
const documentIds = new Set(entries.filter(({ kind }) => ["npm", "cargo", "component"].includes(kind))
  .flatMap(({ documents }) => documents.map(({ id }) => id)));
const allowed = new Set();
for (const [id, original] of Object.entries(originals)) {
  if (!documentIds.has(id) || createHash("sha256").update(original).digest("hex") !== id) {
    throw new Error("An email notice does not match its indexed original");
  }
  // The bundled page holds a text escaped, where an address after a line break reads as `nname@`.
  for (const text of [original, JSON.stringify(original)]) {
    for (const address of emailAddresses(text)) allowed.add(address);
  }
}
const userPath = /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[^/\\\s"'<>]+/i;
const ownHome = process.env.HOME;
const targets = process.argv.slice(2);
const linux = targets[0] === "--linux";
if (linux) targets.shift();
let failed = false;
let bundled = 0;

// An AppImage carries Ubuntu's own libraries and their copyright files, which name their authors and build
// machines. Tauri puts Mossband's resources in usr/lib/Mossband, so that folder is always inspected.
function fromUbuntu(candidate) {
  const inside = candidate.split(path.sep).join("/").match(/\/squashfs-root\/(.+)$/)?.[1];
  return linux && inside !== undefined && (/^usr\/share\/doc\/[^/]+\/copyright$/.test(inside) ||
    (/^usr\/lib\/.+\.so(?:\.\d+)*$/.test(inside) && !/^usr\/lib\/mossband\//i.test(inside)));
}

// Prebuilt by the Tauri project and copied unchanged into the deb by @tauri-apps/cli 2.13.1. It names their
// build machine. A new Tauri version may bring another file: inspect it before changing this digest.
const tauriPlugin = "7e94585bd146e20022df4fee574f10967840bae9ded3b5099a13b182cdb0d2f8";
function fromTauri(candidate, bytes) {
  return linux && path.basename(candidate) === "libgsttauriasset.so" &&
    createHash("sha256").update(bytes).digest("hex") === tauriPlugin;
}

function hasUserPath(content) {
  return userPath.test(content) || Boolean(ownHome && ownHome !== "/" && content.includes(ownHome + "/"));
}

function inspect(candidate, email, home, entryName = false) {
  for (const [kind, matches] of [["email address", email], ["user home path", home]]) {
    if (!matches) continue;
    const name = path.basename(candidate);
    const label = entryName || emailAddresses(name).length || hasUserPath(name) ? "an artifact entry" : name;
    console.error(`Potential ${kind} in ${label}`);
    failed = true;
  }
}

function auditFile(candidate, bytes) {
  const shifted = bytes.subarray(1);
  const bigEndian = (buffer) => Buffer.from(buffer.subarray(0, buffer.length & ~1)).swap16().toString("utf16le");
  // The offsets locate the ASCII byte of each matching character in its encoding.
  const views = [
    [bytes.toString("latin1"), 0, 1],
    [bytes.toString("utf16le"), 0, 2],
    [bigEndian(bytes), 1, 2],
    [shifted.toString("utf16le"), 1, 2],
    [bigEndian(shifted), 2, 2],
  ];
  const hits = views.flatMap(([content, offset, stride]) => Array.from(emailMatches(content), (match) => {
    const start = match.index * stride + offset;
    return { address: match[0], stride, start, end: start + (match[0].length - 1) * stride };
  }));
  // A differently aligned UTF-16 view can see a truncated copy of the same address.
  // Judge the complete match when two views found email text in the same bytes.
  hits.sort((a, b) => a.stride - b.stride || a.start - b.start || b.end - a.end);
  const ends = [-1, -1, -1];
  const unapproved = hits.some(({ address, stride, end }) => {
    if (end <= ends[stride]) return false;
    ends[stride] = end;
    return !allowed.has(address);
  });
  inspect(candidate, unapproved, hasUserPath(bytes.toString("utf8")) || views.some(([content]) => hasUserPath(content)));
}

function scan(candidate) {
  const stat = fs.lstatSync(candidate);
  const name = path.basename(candidate);
  inspect(candidate, emailAddresses(name).some((address) => !allowed.has(address)), hasUserPath(name), true);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(candidate)) scan(path.join(candidate, name));
  } else if (stat.isFile()) {
    if (fromUbuntu(candidate)) bundled++;
    else {
      const bytes = fs.readFileSync(candidate);
      if (!fromTauri(candidate, bytes)) auditFile(candidate, bytes);
    }
  } else if (linux && stat.isSymbolicLink()) {
    const destination = fs.readlinkSync(candidate);
    inspect(candidate, emailAddresses(destination).some((address) => !allowed.has(address)), hasUserPath(destination), true);
  } else {
    console.error("Unexpected link or special file in release artifact");
    failed = true;
  }
}

if (!targets.length) throw new Error("Supply the artifact files or directories to inspect.");
for (const target of targets) scan(target);
if (bundled) console.log(`Skipped ${bundled} library and copyright files bundled from Ubuntu`);
if (failed) process.exitCode = 1;
