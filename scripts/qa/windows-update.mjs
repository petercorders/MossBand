// Update an installed Mossband on a real Windows desktop: build an older and a newer version of the
// update-test app, sign the newer one with a key made here, serve it from this computer, install the
// older one, open a session and update from inside the app. A changed installer is refused first.
// Then, with the older version again, a copy of the program folder is refused, and "Install when I
// quit" installs the newer one without starting it.
//
//   node scripts/qa/windows-update.mjs --out <folder>
//
// For a build machine only: it builds twice into src-tauri/target, and the app keeps its data in the
// real profile of the account, because the installer starts the new version with that profile.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  alive, allowDebugging, app, begin, chooseInPicker, connect, connectTo, createRepository, environment,
  forbidDebugging, freePort, installFakeCodex, log, powershell, press, run, screenshot, until,
} from "./windows-desk.mjs";

const [flag, outArgument] = process.argv.slice(2);
if (process.platform !== "win32" || !process.env.CI || flag !== "--out" || !outArgument) {
  console.error("usage (Windows build machine only): node windows-update.mjs --out <folder>");
  process.exit(2);
}
const out = path.resolve(outArgument);
mkdirSync(out, { recursive: true });
const root = path.resolve(import.meta.dirname, "../..");
const identifier = "io.github.petercorders.mossband.updatetest";
const { version } = JSON.parse(readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"));
const older = "0.0.1";
const arch = process.arch;
const platform = `windows-${{ x64: "x86_64", arm64: "aarch64" }[arch]}`;

// Short and without spaces: NSIS takes the rest of the command line as the folder.
const lab = mkdtempSync(path.join(tmpdir(), "mossband-update-"));
const codexHome = path.join(lab, "codex");
const claudeHome = path.join(lab, "claude");
const npm = path.join(lab, "npm");
const installed = path.join(lab, "install");
const repositoryName = "Sample Checkout \uC774\uB07C";
const repository = path.join(lab, repositoryName);
const agentProcess = path.join(lab, "agent.pid");
for (const folder of [codexHome, claudeHome, npm]) mkdirSync(folder, { recursive: true });
const searchPath = Object.entries(process.env).find(([name]) => name.toLowerCase() === "path")[1];
const env = environment({
  PATH: `${npm}${path.delimiter}${searchPath}`,
  CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome,
  GIT_CONFIG_GLOBAL: "NUL", GIT_CONFIG_NOSYSTEM: "1",
  MOSSBAND_SMOKE_AGENT: agentProcess,
});
begin({ env, out, lab, home: lab, npm, repository, browserMark: identifier });

const tauri = path.join(root, "node_modules/@tauri-apps/cli/tauri.js");
function cli(args, extra = {}) {
  const result = spawnSync(process.execPath, [tauri, ...args], { cwd: root, env: { ...process.env, ...extra }, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`tauri ${args[0]} failed (${result.status})`);
}

const signing = { TAURI_SIGNING_PRIVATE_KEY: "", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" };
function sign(file) {
  cli(["signer", "sign", "--app-version", version, file], signing);
  return readFileSync(`${file}.sig`, "utf8").trim();
}

function build(name, config, features, extra = {}) {
  cli(["build", "--ci", "--bundles", "nsis", "--config", JSON.stringify(config), ...features, "--", "--locked", "-j", "4"], extra);
  const setup = path.join(root, `src-tauri/target/release/bundle/nsis/Mossband_${config.version}_${arch}-setup.exe`);
  const file = path.join(lab, name);
  copyFileSync(setup, file);
  return file;
}

// The release list and the installer, as a release has them but for their address.
let served = {};
const server = createServer((request, response) => {
  const body = served[request.url];
  console.log(`served ${request.url}: ${body ? body.length : "nothing"}`);
  response.writeHead(body ? 200 : 404, body ? { "Content-Length": body.length } : {});
  response.end(body);
});
const port = await freePort();
await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${port}/latest.json`;

function releaseFiles(setup) {
  const notes = path.join(lab, "notes.txt");
  writeFileSync(notes, "A newer test version.\n");
  const folder = path.join(lab, "release");
  const manifest = path.join(lab, "latest.json");
  const script = path.join(root, "scripts/release/update-manifest.mjs");
  sign(setup);
  run(process.execPath, [script, "prepare", folder, setup, version, `windows-${arch}`, notes, notes]);
  // The published address becomes this computer's, before the entry is signed.
  const address = `http://127.0.0.1:${port}/${path.basename(setup)}`;
  const draft = JSON.parse(readFileSync(path.join(folder, "draft.json"), "utf8"));
  draft.platforms[platform].url = address;
  writeFileSync(path.join(folder, "draft.json"), JSON.stringify(draft));
  const entry = path.join(folder, `${platform}.json`);
  writeFileSync(entry, JSON.stringify({ ...JSON.parse(readFileSync(entry, "utf8")), url: address }));
  sign(entry);
  run(process.execPath, [script, "create", manifest, folder]);
  return { manifest: readFileSync(manifest), route: `/${path.basename(setup)}` };
}

// The running app of the installed folder, with the version its file states.
function running() {
  const found = powershell(`$ErrorActionPreference = 'Stop'
Get-Process | Where-Object { $_.Name -eq 'Mossband' -and $_.Path } | ForEach-Object {
  "$($_.Id)|$((Get-Item -LiteralPath $_.Path).VersionInfo.ProductVersion)|$($_.Path)" }`);
  return found.split(/\r?\n/).filter(Boolean).map((line) => {
    const [pid, stated, file] = line.split("|");
    return { pid: Number(pid), version: stated, file };
  });
}

let page;
// Opens an installed older version on the workspace it had, and asks it to download the newer one.
async function askToUpdate(program) {
  page = await connect(program);
  await page.wait("the workspace", `document.getElementById("search-worktrees")?.disabled === false &&
    document.getElementById("setup").hidden`, 90);
  await page.wait("no check running", `!document.getElementById("update-check").disabled`, 90);
  await page.read(`document.getElementById("update-check").click()`);
  await page.wait("the offer", `document.getElementById("update-notice")?.hidden === false`, 90);
  await page.read(`document.getElementById("update-notice-open").click()`);
  await page.wait("the Update button", `!document.getElementById("update-download").hidden`);
  await page.read(`document.getElementById("update-download").click()`);
}
// With an update queued, the app asks before it quits.
async function closeApp(queued = false) {
  powershell("[void](Get-Process -Id $env:APP_PID).CloseMainWindow()", { APP_PID: String(app.pid) });
  if (queued) {
    await page.wait("the question before quitting", `document.getElementById("quit-dialog").open &&
      !document.getElementById("quit-agree").disabled`);
    await page.read(`document.getElementById("quit-agree").click()`);
  }
  page.socket.close();
  page = undefined;
  await until("the app to end", () => app.exitCode !== null, 60);
  if (app.exitCode !== 0) throw new Error(`the app ended with status ${app.exitCode}`);
}
let failed = false;
try {
  run(process.execPath, [tauri, "signer", "generate", "--ci", "-p", "", "-w", path.join(lab, "key")]);
  signing.TAURI_SIGNING_PRIVATE_KEY = readFileSync(path.join(lab, "key"), "utf8");
  const pubkey = readFileSync(path.join(lab, "key.pub"), "utf8").trim();
  const config = (number) => ({ identifier, version: number, plugins: { updater: { pubkey } } });
  const oldSetup = build("older-setup.exe", config(older), ["--features", "update-test"],
    { MOSSBAND_UPDATE_TEST_ENDPOINT: endpoint });
  const newSetup = build(`Mossband-${version}-windows-${arch}-setup.exe`, config(version), []);
  const release = releaseFiles(newSetup);
  const installer = readFileSync(newSetup);
  const changed = Buffer.concat([installer, Buffer.from(".")]);
  served = { "/latest.json": release.manifest, [release.route]: changed };

  installFakeCodex();
  createRepository();
  run(oldSetup, ["/S", `/D=${installed}`], { windowsVerbatimArguments: true });
  const program = path.join(installed, "Mossband.exe");
  page = await connect(program);
  await page.wait("the start screen", `document.getElementById("setup")?.hidden === false &&
    document.getElementById("setup-codex")?.textContent.includes("0.180.0")`, 90);
  await page.click("Choose folder\u2026");
  chooseInPicker(repository);
  await page.wait("the forest", `document.getElementById("search-worktrees")?.disabled === false &&
    document.getElementById("setup").hidden`);
  press("^f");
  await page.wait("the place search", `document.activeElement?.getAttribute("role") === "combobox"`);
  await page.send("Input.insertText", { text: repositoryName });
  await page.wait("the search result", `[...document.querySelectorAll("[data-worktree]")]
    .some((one) => one.textContent.includes(${JSON.stringify(repositoryName)}))`);
  press("{ENTER}");
  await page.click("Open session");
  await page.click("Start Codex");
  await page.wait("the session", `document.getElementById("terminal-panel")?.textContent
    .replaceAll("\\u00a0", " ").includes("MOSSBAND PTY READY")`);
  const agent = Number(readFileSync(agentProcess, "utf8"));
  const [before] = running();
  if (before?.version !== older) throw new Error(`expected ${older} to run, not ${before?.version}`);

  // The check that starts by itself may have run while this script could not answer: its server waits
  // behind every PowerShell call. So ask for one now.
  await page.wait("no check running", `!document.getElementById("update-check").disabled`, 90);
  await page.read(`document.getElementById("update-check").click()`);
  await page.wait("the offer", `document.getElementById("update-notice")?.hidden === false &&
    document.getElementById("update-notice-text").textContent.includes(${JSON.stringify(version)})`, 90);
  await page.read(`document.getElementById("update-notice-open").click()`);
  const download = async () => {
    await page.wait("the Update button", `!document.getElementById("update-download").hidden`);
    await page.read(`document.getElementById("update-download").click()`);
  };
  await download();
  await page.wait("the refusal of a changed installer", `document.getElementById("update-status")
    .textContent.includes("Could not verify the update signature")`, 120);
  await page.drawn();
  screenshot("update-refused");
  if (!alive(agent) || running()[0]?.pid !== before.pid) throw new Error("the refusal disturbed the app or its session");
  console.log("a changed installer is refused; the older version and its session go on");

  served[release.route] = installer;
  await download();
  await page.wait("the verified download", `!document.getElementById("update-restart").hidden`, 180);
  await page.drawn();
  screenshot("update-ready");
  await page.read(`document.getElementById("update-restart").click()`);
  await page.wait("the question before quitting", `document.getElementById("quit-dialog").open &&
    !document.getElementById("quit-agree").disabled`);
  // The new version is started by the installer, without this script's variables. The policy of the
  // computer is what lets the page be reached then.
  const debugging = await freePort();
  forbidDebugging();
  allowDebugging(program, debugging);
  await page.read(`document.getElementById("quit-agree").click()`);
  page.socket.close();
  page = undefined;
  await until("the older app to end", () => app.exitCode !== null, 60);
  if (app.exitCode !== 0) throw new Error(`the older app ended with status ${app.exitCode}`);
  await until("its session to end", () => !alive(agent), 20);
  const after = await until(`version ${version} to start`, () =>
    running().find((one) => one.version === version), 180);
  if (path.resolve(after.file).toLowerCase() !== program.toLowerCase()) {
    throw new Error(`the new version runs from ${after.file}`);
  }
  console.log(`version ${after.version} runs from the same folder`);
  page = await connectTo(debugging);
  await page.wait("the same workspace", `document.getElementById("search-worktrees")?.disabled === false &&
    document.getElementById("setup").hidden`, 90);
  press("^f", after.pid);
  await page.wait("the workspace in the search", `[...document.querySelectorAll("[data-worktree]")]
    .some((one) => one.textContent.includes(${JSON.stringify(repositoryName)}))`);
  press("{ESC}", after.pid);
  await page.drawn();
  screenshot("updated", after.pid);
  console.log("the same workspace is there after the update");
  page.socket.close();
  page = undefined;
  powershell("[void](Get-Process -Id $env:APP_PID).CloseMainWindow()", { APP_PID: String(after.pid) });
  await until("the new app to end", () => !alive(after.pid), 30);
  run(path.join(installed, "uninstall.exe"), ["/S"]);
  await until("the program to be uninstalled", () => !existsSync(program), 90);

  run(oldSetup, ["/S", `/D=${installed}`], { windowsVerbatimArguments: true });
  const copy = path.join(lab, "copy");
  cpSync(installed, copy, { recursive: true });
  await askToUpdate(path.join(copy, "Mossband.exe"));
  await page.wait("the refusal of a copied program", `document.getElementById("update-status")
    .textContent.includes("Only a copy that the Mossband installer put on this PC")`, 90);
  await page.drawn();
  screenshot("update-copy-refused");
  await closeApp();
  console.log("a copied program folder is refused");

  await askToUpdate(program);
  await page.wait("the verified download", `!document.getElementById("update-later").hidden`, 180);
  await page.read(`document.getElementById("update-later").click()`);
  await page.wait("the update queued", `document.getElementById("update-later")
    .getAttribute("aria-pressed") === "true"`);
  await closeApp(true);
  await until(`version ${version} to be installed`, () => powershell(`$ErrorActionPreference = 'Stop'
if (-not (Get-Process -Name 'Mossband-*-setup' -ErrorAction SilentlyContinue)) {
  (Get-Item -LiteralPath $env:APP_PROGRAM).VersionInfo.ProductVersion }`, { APP_PROGRAM: program })
    .trim() === version, 180);
  // Nothing can be waited for when nothing is to happen.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  if (running().length) throw new Error(`the app started again: ${JSON.stringify(running())}`);
  console.log("Install when I quit installs the new version and starts nothing");
  run(path.join(installed, "uninstall.exe"), ["/S"]);
  await until("the program to be uninstalled", () => !existsSync(program), 90);
  console.log("Windows update test passed");
} catch (error) {
  failed = true;
  console.error(error.stack ?? error);
  try {
    screenshot("update-failure");
    console.error(running());
    if (page) console.error((await page.read("document.body.innerText")).slice(0, 2000));
  } catch (second) {
    console.error(`no more to show: ${second.message}`);
  }
  console.error(log.slice(-4000));
} finally {
  page?.socket.close();
  forbidDebugging();
  spawnSync("taskkill", ["/T", "/F", "/IM", "Mossband.exe"]);
  server.close();
}
// The new version was not started by this script; nothing of it may keep the script waiting.
process.exit(failed ? 1 : 0);
