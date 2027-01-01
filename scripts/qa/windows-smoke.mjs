// Install Mossband on a real Windows desktop, choose a folder, talk to a fake agent, close, start
// again and uninstall. Screenshots of the whole window, title bar and menu included, go to --out.
//
//   node scripts/qa/windows-smoke.mjs <setup.exe> --out <folder>
//
// The page is driven over WebView2's remote debugging, which only the environment of this script
// turns on. Keys that matter are real keystrokes, so that the window, the menu and WebView2 itself
// all see them. The folder picker is outside the page and is filled in with UI Automation.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  alive, app, begin, chooseInPicker, close, closed, connect, createRepository, environment, forbidDebugging,
  insideTheScreen, installFakeCodex, launch, log, powershell, press, run, screenshot, until,
} from "./windows-desk.mjs";

const [installer, flag, outArgument] = process.argv.slice(2);
if (process.platform !== "win32" || !installer || flag !== "--out" || !outArgument) {
  console.error("usage (Windows only): node windows-smoke.mjs <setup.exe> --out <folder>");
  process.exit(2);
}
const out = path.resolve(outArgument);
mkdirSync(out, { recursive: true });

// Short and without spaces: NSIS takes the rest of the command line as the folder.
const lab = mkdtempSync(path.join(tmpdir(), "mossband-smoke-"));
const home = path.join(lab, "home");
const roaming = path.join(home, "AppData", "Roaming");
const local = path.join(home, "AppData", "Local");
const codexHome = path.join(lab, "codex");
const claudeHome = path.join(lab, "claude");
const npm = path.join(lab, "npm");
const installed = path.join(lab, "install");
// A space and Korean letters, as folders of real people have.
const repositoryName = "Sample Checkout \uC774\uB07C";
const repository = path.join(home, repositoryName);
const agentProcess = path.join(lab, "agent.pid");
// Where an agent works that something else than the app started.
const elsewhereName = "Outside Notes \uC774\uB07C";
const elsewhere = path.join(home, elsewhereName);
for (const folder of [home, roaming, local, codexHome, claudeHome, npm]) mkdirSync(folder, { recursive: true });

const searchPath = Object.entries(process.env).find(([name]) => name.toLowerCase() === "path")[1];
const env = environment({
  PATH: `${npm}${path.delimiter}${searchPath}`,
  USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local,
  CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome,
  GIT_CONFIG_GLOBAL: "NUL", GIT_CONFIG_NOSYSTEM: "1",
  MOSSBAND_SMOKE_AGENT: agentProcess,
});

begin({ env, out, lab, home, npm, repository });

// A start without the variable above must not listen anywhere.
async function opensNoPort(program) {
  launch(program);
  const listening = await until("the page process of a normal start", () => {
    if (app.exitCode !== null) throw new Error(`the app exited with status ${app.exitCode}`);
    return powershell(`$all = Get-CimInstance Win32_Process
$tree = @([int]$env:APP_PID)
do {
  $more = @($all | Where-Object { $tree -contains $_.ParentProcessId -and $tree -notcontains $_.ProcessId } | ForEach-Object { [int]$_.ProcessId })
  $tree += $more
} while ($more.Count)
if (@($all | Where-Object { $tree -contains $_.ProcessId -and $_.CommandLine -like '*--type=renderer*' }).Count -eq 0) { exit 0 }
if ((Get-Process -Id $env:APP_PID).MainWindowHandle -eq 0) { exit 0 }
$open = @(Get-NetTCPConnection -State Listen | Where-Object { $tree -contains $_.OwningProcess } | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" })
"ports=" + ($open -join ',')`, { APP_PID: String(app.pid) });
  }, 90);
  if (listening !== "ports=") throw new Error(`a normal start listens: ${listening}`);
  console.log("a normal start opens no port");
}

// A copy of Node under the name of Claude Code, started outside the app, stands for such a session.
async function showsWhatRunsOutside(page, record) {
  run("git", ["init", "--quiet", "--initial-branch=main", elsewhere]);
  const standIn = path.join(lab, "outside", "claude.exe");
  mkdirSync(path.dirname(standIn), { recursive: true });
  copyFileSync(process.execPath, standIn);
  const agent = spawn(standIn, ["-e", "setInterval(() => {}, 1000)"], { cwd: elsewhere, env, stdio: "ignore" });
  const resident = `document.querySelector('.resident[data-desk^="outside."]')`;
  const text = (id) => `document.getElementById("${id}")?.textContent`;
  try {
    await page.wait("a resident for the agent outside", `${resident} !== null`, 30);
    await page.read(`${resident}.click()`);
    console.log(`outside: the page has the keyboard: ${await page.read("document.hasFocus()")}`);
    await page.wait("its bubble", `${text("robot-status")}.includes("Running elsewhere") &&
      ${text("robot-status")}.includes("Claude") &&
      ${text("robot-place")}.endsWith(${JSON.stringify(`\\${elsewhereName}`)}) &&
      !document.getElementById("robot-add").hidden`);
    console.log(`outside: ${await page.read(`[${text("robot-status")}, ${text("robot-place")},
      ${text("robot-task-label")}].join(" | ")`)}`);
    await page.drawn();
    screenshot("outside-agent");
    await page.read(`document.getElementById("robot-add").click()`);
    await until("its folder in the project record", () => readFileSync(record, "utf8").includes(elsewhereName));
    console.log("outside: Add this folder registered it");
  } finally {
    agent.kill();
  }
  await page.wait("the resident to leave with the agent", `${resident} === null`, 30);
}

let page;
let program;
try {
  installFakeCodex();
  createRepository();
  run(path.resolve(installer), ["/S", `/D=${installed}`], { windowsVerbatimArguments: true });
  const programs = readdirSync(installed).filter((name) => /\.exe$/i.test(name) && !/^uninstall/i.test(name));
  console.log(`installed: ${readdirSync(installed).join(", ")}`);
  if (programs.join() !== "Mossband.exe") throw new Error("expected Mossband.exe as the one program in the installed folder");
  program = path.join(installed, programs[0]);

  page = await connect(program);
  await page.wait("the start screen", `document.getElementById("setup")?.hidden === false &&
    document.getElementById("setup-codex")?.textContent.includes("0.180.0")`, 90);
  console.log("start screen: the fake codex.cmd was found");
  insideTheScreen();
  await page.drawn();
  screenshot("start-screen");

  await page.click("Choose folder\u2026");
  chooseInPicker(repository);
  await page.wait("the forest", `document.getElementById("search-worktrees")?.disabled === false &&
    document.getElementById("setup").hidden`);
  const record = path.join(roaming, "io.github.petercorders.mossband", "projects.json");
  await until("the project record", () => existsSync(record) && readFileSync(record, "utf8").includes(repositoryName));
  console.log("forest: the folder is registered in the app's own data folder");
  await page.drawn();
  screenshot("forest");

  press("^f");
  await page.wait("the place search", `document.activeElement?.getAttribute("role") === "combobox"`);
  await page.send("Input.insertText", { text: repositoryName });
  await page.wait("the search result", `[...document.querySelectorAll("[data-worktree]")]
    .some((one) => one.textContent.includes(${JSON.stringify(repositoryName)}))`);
  press("{ENTER}");
  await page.click("Open session");
  await page.click("Start Codex");
  const shows = (marker) => page.wait(marker,
    `document.getElementById("terminal-panel")?.textContent.replaceAll("\\u00a0", " ").includes(${JSON.stringify(marker)})`);
  await shows("MOSSBAND PTY READY");
  await page.wait("terminal input focus", `document.activeElement?.getAttribute("aria-label") === "Terminal input"`);
  press("^f^q");
  await shows("MOSSBAND PTY KEYS RECEIVED");
  console.log("session: output shown, Ctrl+F and Ctrl+Q reached the agent");
  await page.drawn();
  screenshot("session");
  const agent = Number(readFileSync(agentProcess, "utf8"));

  await close();
  await page.wait("the question before quitting", `document.getElementById("quit-dialog").open &&
    !document.getElementById("quit-agree").disabled`);
  await page.drawn();
  screenshot("quit-question");
  await page.read(`document.getElementById("quit-agree").click()`);
  await closed();
  await until("the agent to end with the app", () => !alive(agent), 20);
  console.log("close: the app asked, ended and took the agent with it");

  page = await connect(program);
  await page.wait("the same workspace after a new start",
    `document.getElementById("search-worktrees")?.disabled === false && document.getElementById("setup").hidden`, 90);
  press("^f");
  await page.wait("the workspace in the search", `[...document.querySelectorAll("[data-worktree]")]
    .some((one) => one.textContent.includes(${JSON.stringify(repositoryName)}))`);
  press("{ESC}");
  console.log("second start: the workspace is there");
  await showsWhatRunsOutside(page, record);
  insideTheScreen();
  await page.read(`localStorage.setItem("agent-office.language", "ko")`);
  await page.send("Page.reload");
  await page.wait("the Korean forest", `document.documentElement.lang === "ko" &&
    document.getElementById("search-worktrees")?.disabled === false`);
  await page.drawn();
  screenshot("forest-korean");
  await close();
  await closed();

  await opensNoPort(program);
  await close();
  await closed();

  // WebView2 has browser keys of its own. A window of an app must not load again on them.
  page = await connect(program);
  const ready = `document.getElementById("search-worktrees")?.disabled === false`;
  await page.wait("the forest of a third start", ready, 90);
  await page.read("window.smokeMarker = true");
  press("{F5}");
  press("^r");
  // A key the app answers, so that a reload had its time.
  press("^f");
  await page.wait("the place search after the reload keys", `document.querySelector("dialog[open]") !== null`);
  if (await page.read("window.smokeMarker !== true")) throw new Error("F5 or Ctrl+R loaded the page again");
  press("{ESC}");
  console.log("F5 and Ctrl+R leave the page as it is");
  // The same keys past the guard of the page, to see that the check above can fail.
  await page.read(`window.addEventListener("keydown", (event) => event.stopImmediatePropagation(), true)`);
  press("{F5}");
  await until("a reload", () => page.read("window.smokeMarker !== true"), 15)
    .then(() => console.log("without the guard F5 loads the page again"))
    .catch(() => console.log("note: F5 did not load the page again even without the guard"));
  await close();
  await closed();

  run(path.join(installed, "uninstall.exe"), ["/S"]);
  // The uninstaller copies itself elsewhere and returns at once.
  await until("the program to be uninstalled", () => !existsSync(program), 90);
  console.log("uninstalled");
  console.log("Windows smoke test passed");
} catch (error) {
  console.error(error.stack ?? error);
  try {
    screenshot("failure");
    if (page) console.error((await page.read("document.body.innerText")).slice(0, 3000));
  } catch (second) {
    console.error(`no more to show: ${second.message}`);
  }
  console.error(log.slice(-4000));
  try {
    console.error(powershell(`Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
      Where-Object { $_.CommandLine -notlike '*--type=*' } | ForEach-Object { $_.CommandLine }`));
  } catch (second) {
    console.error(`no browser command line: ${second.message}`);
  }
  process.exitCode = 1;
} finally {
  page?.socket.close();
  forbidDebugging();
  if (app && app.exitCode === null) spawnSync("taskkill", ["/T", "/F", "/PID", String(app.pid)]);
}
