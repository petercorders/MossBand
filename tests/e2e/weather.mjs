import assert from "node:assert/strict";
import { weatherAt } from "../../src/forest-weather.ts";
import { open } from "./harness.mjs";

const names = ["Alder", "Mallow", "Moss", "Violet", "Sedge", "Sorrel", "Larch", "Jasmine"];
const timeAt = (day, minute) => new Date(Date.UTC(2026, 6, day) + minute * 60_000);
const rainDay = timeAt(22, 630);
const seatsFor = (list) => list.map((_, i) => ({
  id: `w${i}`, project: "p0", site: Math.floor(i / 4), seat: i % 4, kind: ["chop", "water", "haul", "fish"][Math.floor(i / 4)],
}));

function phases(day, start, end) {
  const samples = Array.from({ length: (end - start) * 6 },
    (_, i) => weatherAt(new Date(2026, 6, day, 0, start, i * 10)));
  const first = samples.findIndex(({ rain }) => rain > 0);
  const onset = samples.findIndex(({ rain }) => rain >= 0.3);
  const shower = samples.findIndex(({ rain }) => rain === 1);
  const wet = samples.findIndex(({ rain, wet }, i) => i > shower && !rain && wet > 0.5);
  assert(first > 0 && onset >= first && shower > onset && wet > shower);
  const time = (index) => timeAt(day, start + index / 6);
  return [["clear", time(first - 1)], ["onset", time(onset)], ["rain", time(shower + 18)], ["wet", time(wet)]];
}

async function clock(page, time, focus = true) {
  await page.clock.setFixedTime(time);
  if (focus) await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

async function inkCount(page) {
  return page.evaluate(() => ({ ...window.weatherInk }));
}

async function watchInk(page) {
  await page.evaluate(() => {
    const count = window.weatherInk = { rain: 0, forest: 0 };
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      if (this.canvas.id === "forest-rain") count.rain++;
      return stroke.apply(this, args);
    };
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) {
      if (this.canvas.id === "floor") count.forest++;
      return clear.apply(this, args);
    };
  });
}

export async function weatherClearAndStill() {
  const { page, ok } = await open({ forestTime: rainDay, locale: "en-US", names, states: names.map(() => "unknown") });
  const floor = async () => page.screenshot({ clip: await page.locator("#floor").boundingBox(), style: "#placards { opacity: 0 !important; }" });
  const rain = page.locator("#forest-rain");
  const clear = page.getByRole("checkbox", { name: "Always show clear weather", exact: true });
  const settings = page.getByRole("button", { name: "Forest settings" });
  await watchInk(page);
  await rain.waitFor({ state: "visible" });
  await ok("rain falls", async () => (await inkCount(page)).rain >= 3);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await rain.waitFor({ state: "hidden" });
  await page.waitForTimeout(400);
  const wet = await floor();
  const before = await inkCount(page);
  await page.waitForTimeout(500);
  assert.deepEqual(await inkCount(page), before);
  assert((await floor()).equals(wet));

  await settings.click();
  assert.equal(await page.evaluate(() => document.activeElement.id), "always-day");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "always-clear");
  await page.keyboard.press("Space");
  assert(await clear.isChecked());
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.id), "forest-settings");
  await ok("always clear dries the picture", async () => !(await floor()).equals(wet));
  const dry = await floor();
  await page.reload({ waitUntil: "commit" });
  await page.waitForSelector(".resident:not([hidden])");
  await ok("the saved choice starts with the same dry forest", async () => (await floor()).equals(dry));
  await settings.click();
  assert(await clear.isChecked());
  await clear.uncheck();
  await page.keyboard.press("Escape");
  await ok("turning off clear restores the wet forest", async () => (await floor()).equals(wet));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await rain.waitFor({ state: "visible" });
}

export async function weatherHidesAndWakes() {
  const { page, ok } = await open({ forestTime: rainDay, names, states: names.map(() => "unknown") });
  assert.equal(await page.locator("#always-clear").isChecked(), false);
  const setHidden = (hidden) => page.evaluate((hidden) => {
    window.hiddenNow = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await watchInk(page);
  await page.evaluate(() => {
    const schedule = window.requestAnimationFrame;
    let capture = false;
    window.armWeatherPicture = () => { capture = true; window.weatherPicture = undefined; };
    window.requestAnimationFrame = (draw) => schedule.call(window, (now) => {
      const before = weatherInk.forest;
      draw(now);
      if (capture && weatherInk.forest > before) {
        capture = false;
        window.weatherPicture = document.querySelector("#floor").toDataURL();
      }
    });
  });
  await ok("painted during rain", async () => (await inkCount(page)).rain >= 3);
  await page.waitForTimeout(650);
  await setHidden(true);
  const hidden = await inkCount(page);
  await page.waitForTimeout(275);
  assert.deepEqual(await inkCount(page), hidden);
  const midnight = timeAt(23, 0);
  await clock(page, midnight, false);
  await page.evaluate(() => armWeatherPicture());
  await setHidden(false);
  await ok("a forest picture returns", async () => (await inkCount(page)).forest > hidden.forest);
  const first = await page.evaluate(() => weatherPicture);
  assert(first?.startsWith("data:image/png") && first.length > 30_000);
  await page.waitForTimeout(400);
  assert.equal((await inkCount(page)).rain, hidden.rain, "the first picture has midnight's clear sky");
  await page.waitForTimeout(600);
  await page.evaluate(() => { armWeatherPicture(); window.dispatchEvent(new Event("focus")); });
  await ok("the returned forest is already dry, including the residents' gear", async () =>
    await page.evaluate(() => weatherPicture) === first);
  await clock(page, rainDay);
  await ok("new clock information brings back the rain", async () => (await inkCount(page)).rain > hidden.rain);
  await page.locator("#map").evaluate((map) => { map.style.visibility = "hidden"; map.style.display = "none"; });
  await page.locator("#forest-rain").waitFor({ state: "hidden" });
  // Let the intersection observer receive the layout change before measuring.
  await page.waitForTimeout(150);
  const outOfView = await inkCount(page);
  await page.waitForTimeout(450);
  assert.deepEqual(await inkCount(page), outOfView, "no pixels are painted outside the viewport");
}

export async function weatherSessionChanges() {
  const { page, wait, see, until, set, shot } = await open({
    controlledTime: "paused", forestTime: rainDay, forestSeed: 41, locale: "en-US", names, seats: seatsFor(names),
  });
  await set(1, "done");
  await until(1, (one) => one.out && !one.log && !one.hidden);
  await wait(1, "permission");
  await until(1, (one) => one.mark === "Needs approval" && !one.hidden);
  await shot("weather-waiting-in-rain");
  await page.locator(".resident[data-desk=w1]").evaluate((button) => button.click());
  await page.locator("#robot-bubble").waitFor({ state: "visible", timeout: 5000 });
  assert.match(await page.locator("#robot-task-text").textContent(), /Waiting for approval/);
  await shot("weather-waiting-bubble");
  await page.keyboard.press("Escape");
  await wait(1, null);
  await set(1, "test");
  await until(1, (one) => !one.out && !one.log && !one.mark && !one.hidden);
  assert.equal(await page.locator("#forest-rain").isVisible(), true);
  assert.equal((await see(1)).mark, undefined);
}

export async function weatherPictures() {
  // Compare the approach to the village with a wider view farther along the creek.
  const village = [...names, "Fern", "Juniper", "Birch", "Hazel", "Pine", "Ivy", "Redbud", "Plum"];
  for (const [framing, width, height] of [["near", 1180, 880], ["far", 1440, 650]]) {
    for (const [light, times] of [["day", phases(22, 600, 660)], ["night", phases(21, 0, 60)]]) {
      const p = await open({ forestTime: times[0][1], forestSeed: 41, locale: "en-US", names: village,
        seats: seatsFor(village), viewport: { width, height } });
      if (framing === "far") {
        await p.page.locator("#room-select").selectOption("w8");
        await p.page.keyboard.press("Escape");
      }
      await p.wait(framing === "near" ? 0 : 8, "permission");
      await p.set(framing === "near" ? 1 : 9, "done");
      await p.set(framing === "near" ? 2 : 10, "done");
      for (const [weather, time] of times) {
        await clock(p.page, time);
        await p.page.waitForTimeout(2050);
        await p.shot(`weather-${light}-${framing}-${weather}`);
      }
    }
  }
}
