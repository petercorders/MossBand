// MOSSBAND_DIST and MOSSBAND_SHOTS point at a build and an evidence directory.
// Pass --perf for the paired 100/200-resident frame sample (perf window build).
import fs from "node:fs";
import { alone, close, open, shots } from "../../tests/e2e/harness.mjs";
import { fishingFixture, forestGeometry, windowSizes } from "../../tests/e2e/geometry.mjs";

async function geometry() {
  const only = process.argv.find((arg) => arg.startsWith("--case="))?.slice(7).split(",");
  const scenarios = windowSizes.flatMap(([width, height]) => ["ko-KR", "en-US"].flatMap((locale) =>
    [false, true].flatMap((large) => [false, true].flatMap((long) => [1, 4, 16, 24].map((count) =>
      ({ width, height, locale, large, long, count })))))).filter(({ width, locale, large, long, count }) =>
    !only || only.includes(`${width}/${locale}/${+large}/${+long}/${count}`));
  const rows = [];
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let test; (test = scenarios.shift());) await alone(async () => {
      const { width, height, locale, large, long, count } = test;
      const p = await open({ ...fishingFixture(count, locale, long), reducedMotion: "reduce", viewport: { width, height } });
      const { page } = p;
      if (large) await page.click("#large-text");
      await page.evaluate(() => {
        fake.waits = fake.states.map((_, i) => i % 3 === 0 ? ["permission", 60 - i, performance.now(), i + 1] : null);
      });
      await p.ok("waiting", async () => !!(await p.count()));
      const id = count >= 4 ? "w3" : "w0";
      const chosen = () => page.locator(`.worksite[data-desk=${id}]`).evaluate((button) => button.click());
      const record = async (state) => {
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        rows.push({ ...test, state, ...(await page.evaluate(forestGeometry)) });
      };
      await page.selectOption("#room-select", id);
      await record("forest");
      if (locale === "en-US" && large && long && count === 24) await p.shot(`${width}-forest`);
      await chosen();
      await p.ok("bubble", () => page.locator("#robot-bubble").isVisible());
      await record("bubble");
      await page.click("#robot-open");
      await p.ok("panel", () => page.locator("#terminal-panel").isVisible());
      await record("panel+bubble");
      if (locale === "en-US" && large && long && count === 24) await p.shot(`${width}-panel-bubble`);
      await page.click("#attention-toggle");
      await record("panel+list");
      if (locale === "en-US" && large && long && count === 24) await p.shot(`${width}-panel-list`);
      await page.click("#terminal-close");
      if (!await page.locator("#attention-list").isVisible()) await page.click("#attention-toggle");
      await record("list");
    });
  }));
  rows.sort((a, b) => a.width - b.width || a.locale.localeCompare(b.locale) || a.large - b.large || a.long - b.long || a.count - b.count || a.state.localeCompare(b.state));
  fs.writeFileSync(`${shots}/geometry.json`, JSON.stringify(rows, null, 2) + "\n");
  const fields = ["width", "height", "locale", "large", "long", "count", "state", "labels", "pairs", "bubble", "attention", "edges", "layout", "listFloor", "floorPanel", "buttons", "undersized", "smallPrimary"];
  fs.writeFileSync(`${shots}/geometry.tsv`, fields.join("\t") + "\n" + rows.map((row) =>
    fields.map((key) => Array.isArray(row[key]) ? row[key].length : row[key]).join("\t")).join("\n") + "\n");
  console.log(`${rows.length} layout measurements`);
  if (process.argv.includes("--check")) {
    const problems = rows.filter((row) => row.pairs.length || row.bubble || row.attention || row.preview || row.edges ||
      row.layout.length || row.listFloor || row.floorPanel || row.undersized.length || row.smallPrimary.length ||
      row.buttonEdges.length || row.coveredButtons.length);
    if (problems.length) {
      console.error(`${problems.length} layout measurements with overlap, clipping or small buttons`);
      process.exitCode = 1;
    }
  }
}

async function perf() {
  const samples = [];
  // Keep the GPU to one view at a time. The first two seconds warm up the scene and the browser.
  for (const count of [100, 200, 200, 100, 100, 200]) await alone(async () => {
    const p = await open({ names: Array.from({ length: count }, (_, i) => `Worktree-${i + 1}`), locale: "en-US" });
    const { page } = p;
    await page.evaluate(() => {
      fake.waits = fake.states.map((_, i) => i % 10 === 0 ? ["permission", 60, performance.now(), i + 1] : null);
      fake.reports = fake.states.map((_, i) => [1, 4, 7].includes(i % 10) ? "done" : "test");
    });
    await p.ok("waiting", async () => !!(await p.count()));
    await page.waitForTimeout(2000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const read = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
    await page.evaluate(() => mossbandReset());
    const before = await read();
    await page.waitForTimeout(6000);
    const after = await read();
    const sample = await page.evaluate(() => mossbandPerf());
    const msPerDraw = (name) => Math.round((after[name] - before[name]) * 100000 / sample.draws) / 100;
    samples.push({ count, ...sample, scriptMsPerDraw: msPerDraw("ScriptDuration"), layoutMsPerDraw: msPerDraw("LayoutDuration") });
  });
  fs.writeFileSync(`${shots}/frames.json`, JSON.stringify(samples, null, 2) + "\n");
  console.log(`${samples.length} frame samples`);
}

try {
  if (process.argv.includes("--perf")) await perf();
  else await geometry();
} finally {
  await close();
}
