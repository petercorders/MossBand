// What the tests of the installed app on Windows share: a fake agent and a repository, the window
// and its keys, the folder picker, and the page of the app over WebView2's remote debugging.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";

let env, out, lab, home, npm, repository, browserMark;
// The folders and the environment of the test that runs.
export function begin(test) {
  ({ env, out, lab, home, npm, repository } = test);
  // What the command line of the app's WebView2 contains: its data folder.
  browserMark = test.browserMark ?? path.basename(lab);
}

// Names of Windows variables ignore case, a copied object does not.
export function environment(changes) {
  const names = new Set(Object.keys(changes).map((name) => name.toLowerCase()));
  const kept = Object.entries(process.env).filter(([name]) => !names.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...changes };
}
export function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: "utf8", env, timeout: 180_000, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${path.basename(program)} failed (${result.status}): ${result.error?.message ?? ""}${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return result.stdout.trim();
}

// PowerShell needs the real profile of the runner to load its own modules.
export function powershell(script, values = {}) {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { env: { ...process.env, ...values } });
}

export async function until(label, check, seconds = 60) {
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

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The fake agent, installed the way npm installs one: a .cmd that names node and a script. The app
// reads the .cmd and starts what it names.
export function installFakeCodex() {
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

export function createRepository() {
  run("git", ["init", "--quiet", "--initial-branch=main", repository]);
  run("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture",
    "commit", "--allow-empty", "--quiet", "-m", "Sample repository"]);
}

export const user32 = `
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
    # The ARM64 image opens a Linux subsystem prompt over every window at any time.
    Get-Process WindowsTerminal -ErrorAction SilentlyContinue |
      Where-Object MainWindowTitle -like '*wsl.exe*' | Stop-Process -Force -ErrorAction SilentlyContinue
    $window = (Get-Process -Id $id).MainWindowHandle
    [void](New-Object -ComObject WScript.Shell).AppActivate($id)
    [void][Desk]::SetForegroundWindow($window)
    Start-Sleep -Milliseconds 100
  }
}
`;

export let app;
export let log = "";

export function screenshot(name, pid) {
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
$image.Save($env:SHOT, [System.Drawing.Imaging.ImageFormat]::Png)`, { SHOT: file, APP_PID: String(pid ?? (app && app.exitCode === null ? app.pid : "")) });
  console.log(`screenshot ${file}`);
}

// Real keystrokes, in the syntax of SendKeys.
export function press(keys, pid = app.pid) {
  powershell(`$ErrorActionPreference = 'Stop'
${user32}
Bring ([int]$env:APP_PID)
[System.Windows.Forms.SendKeys]::SendWait($env:KEYS)`, { APP_PID: String(pid), KEYS: keys });
}

// The picker opens with the keys in its folder field, so the path is typed there. UI Automation does
// not show that field on every Windows.
export function chooseInPicker(folder) {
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
# Single keystrokes can get lost in a busy picker, so the path is pasted as a whole.
Set-Clipboard -Value $env:FOLDER
[System.Windows.Forms.SendKeys]::SendWait('^a^v')
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
# A typed path can only open the folder; a later Enter then chooses it. Losing the front is not
# closing, so the picker's own window is watched and brought back before each Enter.
$closed = { -not [Title]::IsWindowVisible($picker) }
for ($again = 0; $again -lt 4 -and -not (Until 5 $closed); $again++) {
  [void][Desk]::SetForegroundWindow($picker)
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}
if (-not (Until 5 $closed)) { throw 'the folder picker stayed open' }`, { APP_PID: String(app.pid), FOLDER: folder });
}

export function insideTheScreen() {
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

export async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function launch(program, extra = {}) {
  app = spawn(program, [], { env: { ...env, ...extra }, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [app.stdout, app.stderr]) stream.on("data", (data) => { log += data; });
  app.on("error", (error) => { log += `${error.message}\n`; });
}

// WebView2 ignores the variable below in an elevated process, as on the runners of GitHub. There
// only a policy of the computer turns debugging on, for this program and until the page is reached.
const policy = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
let allowed;

export function allowDebugging(program, port) {
  const name = path.basename(program);
  const added = spawnSync("reg", ["add", policy, "/v", name, "/t", "REG_SZ", "/d", `--remote-debugging-port=${port}`, "/f"]);
  if (added.status === 0) allowed = name;
}

export function forbidDebugging() {
  if (allowed) run("reg", ["delete", policy, "/v", allowed, "/f"]);
  allowed = undefined;
}

export async function connect(program) {
  const port = await freePort();
  allowDebugging(program, port);
  launch(program, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` });
  return connectTo(port, () => {
    if (app.exitCode !== null) throw new Error(`the app exited with status ${app.exitCode}`);
  });
}

// The page of an app that listens on `port`, however it was started.
export async function connectTo(port, stillThere = () => {}) {
  const target = await until("the page of the app", async () => {
    stillThere();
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

export async function close() {
  powershell("[void](Get-Process -Id $env:APP_PID).CloseMainWindow()", { APP_PID: String(app.pid) });
}

// The browser processes of WebView2 end a moment after the app. A start that finds them still there
// cannot give them other arguments.
export async function closed() {
  await until("the app to end", () => app.exitCode !== null || app.signalCode !== null);
  await until("its WebView2 to end", () => powershell(`@(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
    Where-Object { $_.CommandLine -like "*$env:LAB*" }).Count`, { LAB: browserMark }) === "0", 30);
}
