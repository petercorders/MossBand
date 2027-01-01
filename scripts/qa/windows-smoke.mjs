// Install Mossband on a real Windows desktop, choose a folder, talk to a fake agent, close, start
// again and uninstall. Screenshots of the whole window, title bar and menu included, go to --out.
//
//   node scripts/qa/windows-smoke.mjs <setup.exe> --out <folder>
//
// The page is driven over WebView2's remote debugging, which only the environment of this script
// turns on. Keys that matter are real keystrokes, so that the window, the menu and WebView2 itself
// all see them. The folder picker is outside the page and is filled in with UI Automation.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";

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
for (const folder of [home, roaming, local, codexHome, claudeHome, npm]) mkdirSync(folder, { recursive: true });

// Names of Windows variables ignore case, a copied object does not.
function environment(changes) {
  const names = new Set(Object.keys(changes).map((name) => name.toLowerCase()));
  const kept = Object.entries(process.env).filter(([name]) => !names.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...changes };
}
const searchPath = Object.entries(process.env).find(([name]) => name.toLowerCase() === "path")[1];
const env = environment({
  PATH: `${npm}${path.delimiter}${searchPath}`,
  USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local,
  CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome,
  GIT_CONFIG_GLOBAL: "NUL", GIT_CONFIG_NOSYSTEM: "1",
  MOSSBAND_SMOKE_AGENT: agentProcess,
});

function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: "utf8", env, timeout: 180_000, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${path.basename(program)} failed (${result.status}): ${result.error?.message ?? ""}${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return result.stdout.trim();
}

// PowerShell needs the real profile of the runner to load its own modules.
function powershell(script, values = {}) {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { env: { ...process.env, ...values } });
}

async function until(label, check, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
    await pause(100);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The fake agent, installed the way npm installs one: a .cmd that names node and a script. The app
// reads the .cmd and starts what it names.
function installFakeCodex() {
  const script = path.join(npm, "node_modules", "fake-codex", "codex.js");
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(script, `
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.180.0");
  process.exit(0);
}
if (!process.stdin.isTTY || !process.stdout.isTTY || !process.cwd().includes("Sample Checkout")) process.exit(1);
require("node:fs").writeFileSync(process.env.MOSSBAND_SMOKE_AGENT, String(process.pid));
process.stdin.setRawMode(true);
let got = "";
process.stdin.on("data", (data) => {
  const before = /\\x06[^]*\\x11/.test(got);
  got += data.toString("latin1");
  if (!before && /\\x06[^]*\\x11/.test(got)) process.stdout.write("MOSSBAND PTY KEYS RECEIVED\\r\\n");
});
process.stdout.write("MOSSBAND PTY READY\\r\\n\\uD55C\\uAE00 \\uCD9C\\uB825 \\uD655\\uC778\\r\\n");
`);
  writeFileSync(path.join(npm, "codex.cmd"), [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-codex\\codex.js" %*', "",
  ].join("\r\n"));
}

function createRepository() {
  run("git", ["init", "--quiet", "--initial-branch=main", repository]);
  run("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture",
    "commit", "--allow-empty", "--quiet", "-m", "Sample repository"]);
}

const user32 = `
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Desk {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int what, out RECT rect, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
[void][Desk]::SetProcessDPIAware()
function Bring($id) {
  $deadline = (Get-Date).AddSeconds(20)
  while ($true) {
    $owner = 0
    [void][Desk]::GetWindowThreadProcessId([Desk]::GetForegroundWindow(), [ref]$owner)
    if ($owner -eq $id) { return }
    if ((Get-Date) -gt $deadline) { throw "the app window did not come to the front" }
    $window = (Get-Process -Id $id).MainWindowHandle
    [void](New-Object -ComObject WScript.Shell).AppActivate($id)
    [void][Desk]::SetForegroundWindow($window)
    Start-Sleep -Milliseconds 100
  }
}
`;

let app;
let log = "";

function screenshot(name) {
  const file = path.join(out, `${name}.png`);
  powershell(`$ErrorActionPreference = 'Stop'
${user32}
$area = [System.Windows.Forms.SystemInformation]::VirtualScreen
if ($env:APP_PID) {
  try {
    Bring ([int]$env:APP_PID)
    $rect = New-Object Desk+RECT
    # 9 is the frame as drawn, without the shadow.
    if ([Desk]::DwmGetWindowAttribute((Get-Process -Id $env:APP_PID).MainWindowHandle, 9, [ref]$rect, 16) -eq 0) {
      $window = [System.Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)
      $window.Intersect($area)
      if ($window.Width -gt 0 -and $window.Height -gt 0) { $area = $window }
    }
  } catch { Write-Host "whole screen: $_" }
}
$image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
$image.Save($env:SHOT, [System.Drawing.Imaging.ImageFormat]::Png)`, { SHOT: file, APP_PID: app && app.exitCode === null ? String(app.pid) : "" });
  console.log(`screenshot ${file}`);
}

// Real keystrokes, in the syntax of SendKeys.
function press(keys) {
  powershell(`$ErrorActionPreference = 'Stop'
${user32}
Bring ([int]$env:APP_PID)
[System.Windows.Forms.SendKeys]::SendWait($env:KEYS)`, { APP_PID: String(app.pid), KEYS: keys });
}

// The picker opens with the keys in its folder field, so the path is typed there. UI Automation does
// not show that field on every Windows.
function chooseInPicker(folder) {
  powershell(`$ErrorActionPreference = 'Stop'
${user32}
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class Title {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
}
"@
function InPicker {
  $window = [Desk]::GetForegroundWindow()
  $owner = 0
  [void][Desk]::GetWindowThreadProcessId($window, [ref]$owner)
  $text = New-Object System.Text.StringBuilder 256
  [void][Title]::GetWindowText($window, $text, 256)
  $owner -eq [int]$env:APP_PID -and $text.ToString() -eq 'Choose a folder to work in'
}
function Until($seconds, $check) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while (-not (& $check)) {
    if ((Get-Date) -gt $deadline) { return $false }
    Start-Sleep -Milliseconds 100
  }
  $true
}
if (-not (Until 45 { InPicker })) { throw 'the folder picker did not come to the front' }
$picker = [Desk]::GetForegroundWindow()
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$field = { [System.Windows.Automation.AutomationElement]::FocusedElement.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit }
if (-not (Until 10 $field)) { Write-Host 'picker: the focused field is not seen as one' }
[System.Windows.Forms.SendKeys]::SendWait($env:KEYS)
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
# A typed path can only open the folder; a later Enter then chooses it. Losing the front is not
# closing, so the picker's own window is watched and brought back before each Enter.
$closed = { -not [Title]::IsWindowVisible($picker) }
for ($again = 0; $again -lt 4 -and -not (Until 5 $closed); $again++) {
  [void][Desk]::SetForegroundWindow($picker)
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}
if (-not (Until 5 $closed)) { throw 'the folder picker stayed open' }`, { APP_PID: String(app.pid), KEYS: folder.replace(/[+^%~(){}[\]]/g, "{$&}") });
}

function insideTheScreen() {
  const answer = powershell(`$ErrorActionPreference = 'Stop'
${user32}
$window = (Get-Process -Id $env:APP_PID).MainWindowHandle
$rect = New-Object Desk+RECT
[void][Desk]::DwmGetWindowAttribute($window, 9, [ref]$rect, 16)
$room = [System.Windows.Forms.Screen]::FromHandle($window).WorkingArea
$fits = $rect.Left -ge $room.Left -and $rect.Top -ge $room.Top -and $rect.Right -le $room.Right -and $rect.Bottom -le $room.Bottom
"$fits window $($rect.Left),$($rect.Top) to $($rect.Right),$($rect.Bottom) in $($room.Width)x$($room.Height)"`, { APP_PID: String(app.pid) });
  console.log(`window: ${answer}`);
  if (!answer.startsWith("True ")) throw new Error("the window opened partly outside the screen");
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function launch(program, extra = {}) {
  app = spawn(program, [], { env: { ...env, ...extra }, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [app.stdout, app.stderr]) stream.on("data", (data) => { log += data; });
  app.on("error", (error) => { log += `${error.message}\n`; });
}

// WebView2 ignores the variable below in an elevated process, as on the runners of GitHub. There
// only a policy of the computer turns debugging on, for this program and until the page is reached.
const policy = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
let allowed;

function allowDebugging(program, port) {
  const name = path.basename(program);
  const added = spawnSync("reg", ["add", policy, "/v", name, "/t", "REG_SZ", "/d", `--remote-debugging-port=${port}`, "/f"]);
  if (added.status === 0) allowed = name;
}

function forbidDebugging() {
  if (allowed) run("reg", ["delete", policy, "/v", allowed, "/f"]);
  allowed = undefined;
}

async function connect(program) {
  const port = await freePort();
  allowDebugging(program, port);
  launch(program, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` });
  const target = await until("the page of the app", async () => {
    if (app.exitCode !== null) throw new Error(`the app exited with status ${app.exitCode}`);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return targets.find((one) => one.type === "page");
  }, 90);
  forbidDebugging();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("no debugging socket")), { once: true });
  });
  const waiting = new Map();
  let next = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Runtime.exceptionThrown") log += `page: ${JSON.stringify(message.params.exceptionDetails).slice(0, 800)}\n`;
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 20_000);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
  await send("Runtime.enable");
  const read = async (expression) => {
    const answer = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.text);
    return answer.result.value;
  };
  const wait = (label, expression, seconds) => until(label, () => read(expression), seconds);
  // A button that a person could press now: shown, enabled, and found by its words.
  const click = (label) => wait(`button ${label}`, `(() => {
    const words = (one) => [...one.childNodes].filter((node) => node.ariaHidden !== "true")
      .map((node) => node.textContent).join("").trim();
    const button = [...document.querySelectorAll("button")].find((one) => one.offsetParent !== null &&
      !one.disabled && one.getAttribute("aria-disabled") !== "true" &&
      (words(one) === ${JSON.stringify(label)} || one.getAttribute("aria-label") === ${JSON.stringify(label)}));
    button?.click();
    return Boolean(button);
  })()`);
  // Fonts loaded and two pictures drawn since.
  const drawn = () => read(`document.fonts.ready.then(() => new Promise((done) =>
    requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))`);
  return { send, read, wait, click, drawn, socket };
}

async function close() {
  powershell("[void](Get-Process -Id $env:APP_PID).CloseMainWindow()", { APP_PID: String(app.pid) });
}

// The browser processes of WebView2 end a moment after the app. A start that finds them still there
// cannot give them other arguments.
async function closed() {
  await until("the app to end", () => app.exitCode !== null || app.signalCode !== null);
  await until("its WebView2 to end", () => powershell(`@(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
    Where-Object { $_.CommandLine -like "*$env:LAB*" }).Count`, { LAB: path.basename(lab) }) === "0", 30);
}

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
