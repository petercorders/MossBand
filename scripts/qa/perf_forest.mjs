// Records what the forest costs to draw with 12, 100 or 200 residents, and what happens while it is hidden.
// Only states are made up: no PTY and no Codex. Headless Chromium, so none of this is the macOS app.
//   VITE_MOSSBAND_PERF=1 VITE_MOSSBAND_PERF_WARMUP=60 npx vite build --outDir <folder>
//   MOSSBAND_DIST=<folder> MOSSBAND_PLAYWRIGHT=<…> node scripts/qa/perf_forest.mjs <residents> <seconds>
// The numbers are a record, not a verdict on any target.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import os from "node:os";

assert(process.env.MOSSBAND_DIST, "MOSSBAND_DIST must name a build made with VITE_MOSSBAND_PERF=1");
const [residents, seconds] = process.argv.slice(2).map(Number);
assert(residents >= 12 && seconds > 0, "usage: perf_forest.mjs <residents, 12 or more> <seconds>");
const { open, close } = await import("../../tests/e2e/harness.mjs");

const p = await open();
const { page } = p;
// One in ten waits and three in ten rest; the others work. Twelve residents are L12: 6, 3 and 3.
const [waits, rests] = residents === 12 ? [3, 3] : [Math.round(residents / 10), Math.round(residents * 0.3)];
await page.evaluate(([residents, waits, rests]) => {
  const role = (i) => i < waits ? "wait" : i < waits + rests ? "rest" : "work";
  // Spread the three roles evenly over the sites.
  const order = [...Array(residents).keys()].map((i) => (i * 7) % residents);
  const roles = Object.fromEntries(order.map((i, at) => ["w" + i, role(at)]));
  for (let i = 12; i < residents; i++) {
    fake.added.push({ id: "w" + i, name: "숲" + i, project: "숲", branch: "b" + i, path: "/x/" + i, state: "running" });
  }
  const real = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => cmd !== "terminal_activity" ? real(cmd, args)
    : Object.fromEntries(Object.entries(roles).map(([id, role]) => [id, {
      report: role === "rest" ? "done" : "test",
      waiting: role === "wait" ? { number: 1, kind: "permission", seconds: Math.floor(performance.now() / 1000) } : null,
    }]));
}, [residents, waits, rests]);
await page.click("#refresh");
await page.waitForFunction((n) => document.querySelectorAll("#room-select option").length === n, residents);

const summary = () => page.evaluate(() => mossbandPerf());
await page.waitForFunction((ms) => mossbandPerf().measuredMs >= ms, seconds * 1000, { timeout: (seconds + 90) * 1000, polling: 1000 });
const front = await summary();

// Hidden the way the window tells the page. macOS occlusion itself is not reproduced here.
const hide = (hidden) => page.evaluate((hidden) => {
  window.hiddenNow = hidden;
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);
await hide(true);
await page.waitForTimeout(500);
const before = (await summary()).draws;
await page.waitForTimeout(10_000);
const hiddenDraws = (await summary()).draws - before;
const backMs = await page.evaluate(() => new Promise((ok) => {
  const draws = mossbandPerf().draws;
  const start = performance.now();
  window.hiddenNow = false;
  document.dispatchEvent(new Event("visibilitychange"));
  const look = () => mossbandPerf().draws > draws ? ok(performance.now() - start) : requestAnimationFrame(look);
  requestAnimationFrame(look);
}));

const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8" }).trim();
console.log(JSON.stringify({
  commit: run("git", "rev-parse", "HEAD"), changed: run("git", "status", "--porcelain", "--", "src") !== "",
  machine: `${run("sysctl", "-n", "hw.model")}, ${os.cpus()[0].model}, ${os.totalmem() / 2 ** 30}GB`,
  macos: run("sw_vers", "-productVersion"), power: run("pmset", "-g", "batt").split("\n")[0],
  browser: await page.evaluate(() => navigator.userAgent), viewport: "1280x840 at 1x",
  load: { residents, waits, rests, works: residents - waits - rests },
  front,
  hidden: { seconds: 10, draws: hiddenDraws, firstDrawAfterReturnMs: Math.round(backMs * 10) / 10 },
}));
await close();
