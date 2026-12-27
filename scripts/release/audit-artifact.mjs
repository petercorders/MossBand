// Run on the uncompressed frontend as well as the signed app. Tauri embeds and
// compresses the frontend, so a scan of the Mach-O alone cannot inspect that input.
import fs from "node:fs";
import path from "node:path";

const email = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z]{2,63}(?![A-Z0-9_+.@-])/i;
const userPath = /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[^/\\\s"'<>]+/i;
const ownHome = process.env.HOME;
let failed = false;

function hasUserPath(content) {
  return userPath.test(content) || Boolean(ownHome && ownHome !== "/" && content.includes(ownHome + "/"));
}

function inspect(candidate, content, entryName) {
  for (const [kind, matches] of [
    ["email address", email.test(content)],
    ["user home path", hasUserPath(content)],
  ]) {
    if (!matches) continue;
    const name = path.basename(candidate);
    const label = entryName || email.test(name) || hasUserPath(name) ? "an artifact entry" : name;
    console.error(`Potential ${kind} in ${label}`);
    failed = true;
  }
}

function scan(candidate) {
  const stat = fs.lstatSync(candidate);
  inspect(candidate, path.basename(candidate), true);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(candidate)) scan(path.join(candidate, name));
  } else if (stat.isFile()) {
    const bytes = fs.readFileSync(candidate);
    inspect(candidate, bytes.toString("utf8"), false);
    // Plists or string tables can hold either byte order, even at odd offsets.
    inspect(candidate, bytes.toString("utf16le"), false);
    const bigEndian = Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16();
    inspect(candidate, bigEndian.toString("utf16le"), false);
    const shifted = bytes.subarray(1);
    inspect(candidate, shifted.toString("utf16le"), false);
    inspect(candidate, Buffer.from(shifted.subarray(0, shifted.length & ~1)).swap16().toString("utf16le"), false);
  } else {
    console.error("Unexpected link or special file in release artifact");
    failed = true;
  }
}

const targets = process.argv.slice(2);
if (!targets.length) throw new Error("Supply the artifact files or directories to inspect.");
for (const target of targets) scan(target);
if (failed) process.exitCode = 1;
