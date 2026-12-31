// Point Casks/mossband.rb at a published release:
//   node scripts/release/cask.mjs X.Y.Z Mossband-X.Y.Z-macos-arm64.zip.sha256 Mossband-X.Y.Z-macos-x86_64.zip.sha256
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const versionLine = /^  version "\d+\.\d+\.\d+"$/gm;
const sums = /^  sha256 arm:   "[0-9a-f]{64}",\n         intel: "[0-9a-f]{64}"$/gm;

function sum(file, version, architecture) {
  const archive = `Mossband-${version}-macos-${architecture}.zip`;
  if (path.basename(file) !== `${archive}.sha256`) throw new Error(`Expected ${archive}.sha256, got ${path.basename(file)}`);
  const [, digest, name] = /^(\S+) [ *](.+)$/.exec(fs.readFileSync(file, "utf8").trimEnd()) ?? [];
  if (!/^[0-9a-f]{64}$/i.test(digest ?? "")) throw new Error(`${file} does not hold a 64-digit SHA-256`);
  if (name !== archive) throw new Error(`${file} is for ${name}, not ${archive}`);
  return digest.toLowerCase();
}

export function updateCask(cask, version, armFile, intelFile) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Version must be X.Y.Z, got ${version}`);
  const known = cask.startsWith('cask "mossband" do\n') && cask.match(versionLine)?.length === 1 &&
    cask.match(sums)?.length === 1 && cask.includes("/v#{version}/Mossband-#{version}-macos-#{arch}.zip");
  if (!known) throw new Error("The cask is not in the form this script can update");
  const arm = sum(armFile, version, "arm64");
  const intel = sum(intelFile, version, "x86_64");
  return cask.replace(versionLine, `  version "${version}"`)
    .replace(sums, `  sha256 arm:   "${arm}",\n         intel: "${intel}"`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, armFile, intelFile, ...rest] = process.argv.slice(2);
  try {
    if (!intelFile || rest.length) throw new Error("Usage: cask.mjs X.Y.Z <arm64.zip.sha256> <x86_64.zip.sha256>");
    const file = new URL("../../Casks/mossband.rb", import.meta.url);
    fs.writeFileSync(file, updateCask(fs.readFileSync(file, "utf8"), version, armFile, intelFile));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
