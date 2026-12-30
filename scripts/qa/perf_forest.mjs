// Records what the forest costs to draw with a synthetic load and what happens while it is hidden.
// Only states are made up: no PTY and no Codex. Headless Chromium, so none of this is the macOS app.
//   VITE_MOSSBAND_PERF=1 VITE_MOSSBAND_PERF_WARMUP=60 npx vite build --outDir <folder>
//   MOSSBAND_DIST=<folder> MOSSBAND_PLAYWRIGHT=<…> node scripts/qa/perf_forest.mjs <residents> <seconds>
// The numbers are a record, not a verdict on any target.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import os from "node:os";

assert(process.env.MOSSBAND_DIST, "MOSSBAND_DIST must name a build made with VITE_MOSSBAND_PERF=1");
const [residents, seconds] = process.argv.slice(2).map(Number);
const onePlace = process.argv.includes("--one-place");
assert(residents >= 12 && seconds > 0, "usage: perf_forest.mjs <residents, 12 or more> <seconds> [--one-place]");
const { launch, open, close } = await import("../../tests/e2e/harness.mjs");
const { sessionForest } = await import("../../tests/e2e/session-residents.mjs");

try {
  await launch();
  await measure();
} finally {
  await close();
}

async function measure() {
  const [waits, rests] = residents === 12 ? [3, 3] : [Math.round(residents / 10), Math.round(residents * 0.3)];
  const fixture = onePlace ? sessionForest(residents) : {};
  if (fixture.residentSessions) {
    for (const [i, session] of fixture.residentSessions.entries()) {
      if (i < waits) session.waiting = { number: 1, kind: "permission", seconds: 15 };
      else if (i < waits + rests) session.report = "done";
    }
  }
  const p = await open({ ...fixture, viewport: { width: 1280, height: 840 },
    forestTime: new Date("2026-12-26T00:00:00Z"), timezoneId: "UTC", forestSeed: 41 });
  const { page } = p;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(
    ({ name, value }) => [name, value],
  ));
  const heapMiB = (bytes) => Math.round(bytes / 2 ** 20 * 10) / 10;
  // One in ten waits and three in ten rest; the others work. Twelve residents are L12: 6, 3 and 3.
  if (!onePlace) await page.evaluate(([residents, waits, rests]) => {
    const role = (i) => i < waits ? "wait" : i < waits + rests ? "rest" : "work";
    // Spread the three roles evenly over the sites.
    const order = [...Array(residents).keys()].map((i) => (i * (residents % 7 ? 7 : residents - 1)) % residents);
    const roles = Object.fromEntries(order.map((i, at) => ["w" + i, role(at)]));
    for (let i = 12; i < residents; i++) {
      fake.added.push({ id: "w" + i, name: "숲" + i, project: "숲", branch: "b" + i, path: "/x/" + i, state: "running" });
    }
    const real = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => cmd !== "terminal_activity" ? real(cmd, args)
      : Object.fromEntries(Object.entries(roles).map(([id, role]) => [id, {
        sessionId: Number(id.slice(1)) + 1,
        report: role === "rest" ? "done" : "test",
        waiting: role === "wait" ? { number: 1, kind: "permission", seconds: Math.floor(performance.now() / 1000) } : null,
      }]));
  }, [residents, waits, rests]);
  await page.click("#refresh");
  await page.waitForFunction((n) => document.querySelectorAll("#room-select option").length === n, residents);
  if (onePlace) {
    const center = Math.floor(residents / 8) * 4;
    await page.selectOption("#room-select", `w0.${center}`);
    await page.waitForFunction((key) => document.querySelector(`.worksite[data-desk="${key}"]:not([hidden])`), `w0.${center}`);
  }

  const summary = () => page.evaluate(() => mossbandPerf());
  await page.waitForFunction(() => mossbandPerf().measuredMs > 0, undefined, { timeout: 90_000 });
  await cdp.send("HeapProfiler.collectGarbage");
  const first = await metrics();
  const firstDraw = (await summary()).draws;
  let heapMax = first.JSHeapUsedSize;
  for (let second = 0; second < seconds; second++) {
    await page.waitForTimeout(1_000);
    heapMax = Math.max(heapMax, (await metrics()).JSHeapUsedSize);
  }
  const last = await metrics();
  const front = await summary();
  await cdp.send("HeapProfiler.collectGarbage");
  const retained = await metrics();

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
    commit: process.env.MOSSBAND_SOURCE_REV ?? run("git", "rev-parse", "HEAD"),
    changed: !process.env.MOSSBAND_SOURCE_REV && run("git", "status", "--porcelain", "--", "src") !== "",
    machine: `${run("sysctl", "-n", "hw.model")}, ${os.cpus()[0].model}, ${os.totalmem() / 2 ** 30}GB`,
    macos: run("sw_vers", "-productVersion"), power: run("pmset", "-g", "batt").split("\n")[0],
    browser: await page.evaluate(() => navigator.userAgent), viewport: "1280x840 at 1x",
    load: { places: onePlace ? 1 : residents, residents, waits, rests, works: residents - waits - rests },
    front,
    scriptMsPerFrame: Math.round((last.ScriptDuration - first.ScriptDuration) * 100_000 / (front.draws - firstDraw)) / 100,
    jsHeapMiB: { max: heapMiB(heapMax), end: heapMiB(last.JSHeapUsedSize), live: heapMiB(retained.JSHeapUsedSize) },
    hidden: { seconds: 10, draws: hiddenDraws, firstDrawAfterReturnMs: Math.round(backMs * 10) / 10 },
  }));
}
