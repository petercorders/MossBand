// Two hundred worktrees cost what twelve do to draw, and the last one is as reachable as the first.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function start() {
  // Nobody walks, so one redraw is the same picture every time.
  const p = await open({ reducedMotion: "reduce" });
  const { page } = p;
  await page.evaluate(() => {
    window.draws = 0;
    for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
      const real = WebGL2RenderingContext.prototype[name];
      WebGL2RenderingContext.prototype[name] = function (...args) { window.draws++; return real.apply(this, args); };
    }
  });
  // What one redraw costs and how many sites and residents it shows.
  const frame = () => page.evaluate(async () => {
    const next = () => new Promise((ok) => requestAnimationFrame(ok));
    await next(); await next();
    window.draws = 0;
    window.dispatchEvent(new Event("focus"));
    await next(); await next();
    return {
      draws: window.draws,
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
  assert(small.draws > 0 && small.sites > 0, JSON.stringify(small));
  await p.grow();
  const large = await p.frame();
  assert(large.draws <= small.draws + 85, JSON.stringify({ small, large }));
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
