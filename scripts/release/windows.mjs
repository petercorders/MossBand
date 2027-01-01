// Checks the installer that `tauri build --bundles nsis` left and copies it under its release name.
// It installs the program to look inside, so run it only on a build machine.
//   node scripts/release/windows.mjs <version> <output folder>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [version, out] = process.argv.slice(2);
if (process.platform !== "win32" || !/^\d+\.\d+\.\d+$/.test(version ?? "") || !out) {
  console.error("usage (Windows only): node windows.mjs <version> <output folder>");
  process.exit(2);
}
// The program is built for the machine that builds it. Node must be native too, or this stops.
const arch = process.arch;
const machine = { x64: 0x8664, arm64: 0xaa64 }[arch];
if (!machine) throw new Error(`no Windows release for ${arch}`);

const root = path.resolve(import.meta.dirname, "../..");
const setup = path.join(root, `src-tauri/target/release/bundle/nsis/Mossband_${version}_${arch}-setup.exe`);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mossband-release-"));
const installed = path.join(scratch, "install");

function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: "utf8", timeout: 180_000, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${path.basename(program)} failed (${result.status}): ${result.error?.message ?? ""}${result.stdout}${result.stderr}`);
  }
  return result.stdout.trim();
}

// The folders of this build, as both kinds of slash and both ways Windows stores text.
function buildPaths() {
  const folders = [root, os.homedir(), process.env.CARGO_HOME, run("rustc", ["--print", "sysroot"])].filter(Boolean);
  return folders.flatMap((folder) => [folder.replaceAll("/", "\\"), folder.replaceAll("\\", "/")])
    .map((folder) => folder.toLowerCase());
}

function files(folder) {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

// NSIS takes /D last and without quotes.
run(setup, ["/S", `/D=${installed}`], { windowsVerbatimArguments: true });
const program = path.join(installed, "Mossband.exe");

const header = fs.readFileSync(program);
const built = header.readUInt16LE(header.readUInt32LE(0x3c) + 4);
if (built !== machine) throw new Error(`Mossband.exe is for machine 0x${built.toString(16)}, not ${arch}`);
const stated = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  "(Get-Item -LiteralPath $env:PROGRAM).VersionInfo.ProductVersion"], { env: { ...process.env, PROGRAM: program } });
if (stated !== version) throw new Error(`Mossband.exe says version ${stated}, not ${version}`);

const paths = buildPaths();
for (const file of files(installed)) {
  const bytes = fs.readFileSync(file);
  for (const text of [bytes.toString("latin1"), bytes.toString("utf16le"), bytes.subarray(1).toString("utf16le")]) {
    const lower = text.toLowerCase();
    const found = paths.find((folder) => lower.includes(folder));
    if (found) throw new Error(`a build path is inside ${path.basename(file)}: ${found}`);
  }
}
// Scan dist separately because Tauri compresses the frontend inside its executable.
process.stdout.write(run(process.execPath, [path.join(root, "scripts/release/audit-artifact.mjs"), path.join(root, "dist"), installed]));

run(path.join(installed, "uninstall.exe"), ["/S"]);
// The uninstaller copies itself elsewhere and returns at once.
for (const end = Date.now() + 90_000; fs.existsSync(program);) {
  if (Date.now() > end) throw new Error("the program is still installed");
  await new Promise((resolve) => setTimeout(resolve, 500));
}
fs.rmSync(scratch, { recursive: true, force: true });

fs.mkdirSync(out);
const name = `Mossband-${version}-windows-${arch}-setup.exe`;
fs.copyFileSync(setup, path.join(out, name));
const digest = createHash("sha256").update(fs.readFileSync(setup)).digest("hex");
fs.writeFileSync(path.join(out, `${name}.sha256`), `${digest}  ${name}\n`);
console.log(`${name}: ${fs.statSync(setup).size} bytes, sha256 ${digest}`);
