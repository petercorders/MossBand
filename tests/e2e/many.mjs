// Two hundred worktrees cost what twelve do to draw, and the last one is as reachable as the first.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function start() {
  // Nobody walks, so one redraw is the same picture every time.
  const p = await open({ reducedMotion: "reduce" });
  const { page } = p;
  await page.evaluate(() => {
    window.draws = 0;
    window.instances = 0;
    for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
      const real = WebGL2RenderingContext.prototype[name];
      WebGL2RenderingContext.prototype[name] = function (...args) {
        window.draws++;
        if (name.endsWith("Instanced")) window.instances += args.at(-1);
        return real.apply(this, args);
      };
    }
  });
  // What one redraw costs and how many sites and residents it shows.
  const frame = () => page.evaluate(async () => {
    const next = () => new Promise((ok) => requestAnimationFrame(ok));
    await next(); await next();
    window.draws = window.instances = 0;
    window.dispatchEvent(new Event("focus"));
    await next(); await next();
    return {
      draws: window.draws,
      instances: window.instances,
      sites: document.querySelectorAll(".worksite:not([hidden])").length,
      residents: document.querySelectorAll(".resident:not([hidden])").length,
    };
  });
  const grow = async (count = 200) => {
    await page.evaluate((count) => {
      for (let i = 12 + fake.added.length; i < count; i++) fake.added.push({ id: "w" + i, name: "숲" + i, project: "숲", branch: "b" + i, path: "/x/" + i, state: "running" });
    }, count);
    await page.click("#refresh");
    await page.waitForFunction((count) => document.querySelectorAll("#room-select option").length === count, count);
  };
  const chosen = () => page.locator("#room-select").inputValue();
  // The forest orders worktrees by their seats, so its end is read from the list.
  const last = () => page.locator("#room-select option").last().evaluate((node) => node.value);
  const position = () => page.locator("#map-position").textContent();
  const worksite = (i) => page.locator(`.worksite[data-desk=w${i}]`);
  return Object.assign(p, { frame, grow, chosen, last, position, worksite });
}

export async function manyDrawing() {
  const p = await start();
  // Enough that the sites in view are full, as they stay when there are many more.
  await p.grow(40);
  const small = await p.frame();
  assert(small.draws > 0 && small.instances > 0 && small.sites > 0, JSON.stringify(small));
  await p.grow();
  const large = await p.frame();
  assert(large.draws <= small.draws + 85, JSON.stringify({ small, large }));
  assert(large.instances <= small.instances + 32, JSON.stringify({ small, large }));
  assert.deepEqual([large.sites, large.residents], [small.sites, small.residents]);
  assert(large.residents < 20);
}

export async function manyFarEnd() {
  const p = await start();
  const { page } = p;
  await p.grow();
  const end = await p.last();
  await page.selectOption("#room-select", end);
  await p.ok("last site", () => p.worksite(end.slice(1)).isVisible());
  assert.equal(await p.position(), "200 / 200");
  assert.equal(await p.worksite(0).isVisible(), false);
  assert.equal(await page.locator(`.resident[data-desk=${end}]`).isVisible(), true);
  await page.click("#previous");
  await p.ok("one back", p.position, "199 / 200");
  // The wheel moves the forest, and the chosen worktree follows the view.
  await page.selectOption("#room-select", end);
  await p.ok("last again", () => p.worksite(end.slice(1)).isVisible());
  await page.locator("#map").hover();
  await page.mouse.wheel(0, -2000);
  await p.ok("followed", async () => (await p.chosen()) !== end);
  await p.ok("left behind", () => p.worksite(end.slice(1)).isVisible(), false);
}

export async function manyFarSeated() {
  const p = await start();
  const { page } = p;
  await p.grow();
  const end = await p.last();
  const i = Number(end.slice(1));
  const name = await page.evaluate((id) => fake.added.find((one) => one.id === id).name, end);
  await page.evaluate((id) => { fake.added.find((one) => one.id === id).state = "exited"; }, end);
  await page.click("#refresh");
  await page.selectOption("#room-select", end);
  await p.ok("sits", () => page.locator(`.resident[data-desk=w${i}]:visible`).getAttribute("data-log-seat"), "");
  await page.locator(`.resident[data-desk=w${i}]`).click();
  await p.ok("own bubble", () => page.locator("#robot-title").textContent(), name);
}

// Whoever is partly in view is drawn. The forest moves by a few pixels at a time, and what both pictures
// show must be the same: a resident who comes or goes at an edge would be in one of them only.
export async function manyEdges() {
  const p = await start();
  const { page } = p;
  await p.grow(100);
  await page.evaluate(() => {
    // The 3D picture alone, read right after it is drawn.
    const canvas = document.querySelector("#floor");
    const copy = document.createElement("canvas");
    const map = document.querySelector("#map");
    window.look = async (left) => {
      map.scrollLeft = left;
      const next = () => new Promise((ok) => requestAnimationFrame(ok));
      await next(); await next();
      window.dispatchEvent(new Event("focus"));
      await new Promise((ok) => requestAnimationFrame(() => ok()));
      copy.width = canvas.width;
      copy.height = canvas.height;
      const pen = copy.getContext("2d", { willReadFrequently: true });
      pen.drawImage(canvas, 0, 0);
      return { left: map.scrollLeft, data: pen.getImageData(0, 0, copy.width, copy.height).data, width: copy.width, height: copy.height };
    };
    window.compare = async (from, to, step) => {
      const worst = { changed: 0 };
      let before = await look(from);
      for (let at = from + step; at <= to; at += step) {
        const now = await look(at);
        const shift = now.left - before.left;
        // The strips at both sides, where somebody could come or go.
        for (const [begin, end] of [[0, 90], [now.width - shift - 90, now.width - shift]]) {
          let changed = 0;
          for (let y = 0; y < now.height; y++) for (let x = begin; x < end; x++) {
            const a = 4 * (y * now.width + x), b = 4 * (y * now.width + x + shift);
            if (Math.abs(now.data[a] - before.data[b]) + Math.abs(now.data[a + 1] - before.data[b + 1]) + Math.abs(now.data[a + 2] - before.data[b + 2]) > 120) changed++;
          }
          if (changed > worst.changed) Object.assign(worst, { changed, at, begin });
        }
        before = now;
      }
      return worst;
    };
  });
  // Three sites, each of them with all of its residents, come in on one side and leave on the other.
  const worst = await page.evaluate(() => compare(2000, 3500, 12));
  assert(worst.changed < 60, JSON.stringify(worst));
}

// Along the whole forest everybody has a place, and whoever waits has a raised hand and is counted.
export async function manyWait() {
  for (const count of [100, 200]) {
    const p = await start();
    const { page } = p;
    await p.grow(count);
    const waits = Array.from({ length: count / 10 }, (_, i) => `w${10 * i}`);
    for (const id of waits) await p.wait(Number(id.slice(1)), "permission");
    await p.ok("counted", () => page.locator("#attention-toggle").textContent().then((text) => parseInt(text.match(/\d+/)[0])), waits.length);
    const found = await page.evaluate(async () => {
      const map = document.querySelector("#map");
      const seen = new Set(), raised = new Set();
      for (let left = 0; left < map.scrollWidth; left += 400) {
        map.scrollLeft = left;
        for (let i = 0; i < 3; i++) await new Promise((ok) => requestAnimationFrame(ok));
        for (const one of document.querySelectorAll(".resident:not([hidden])")) {
          seen.add(one.dataset.desk);
          if (one.dataset.waiting) raised.add(one.dataset.desk);
        }
      }
      return { seen: seen.size, raised: [...raised].sort() };
    });
    assert.deepEqual(found, { seen: count, raised: waits.sort() });
  }
}
