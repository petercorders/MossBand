import assert from "node:assert/strict";
import { advanceUntil, open, pauseClock } from "./harness.mjs";

const date = (month, day, hour, minute = 0) => new Date(Date.UTC(2026, month - 1, day, hour, minute));
const names = ["Alder", "Mallow", "Moss", "Violet", "Sedge", "Sorrel", "Larch", "Jasmine", "Fern", "Juniper", "Birch", "Hazel",
  "Pine", "Ivy", "Redbud", "Plum", "Flax", "Spruce", "Clover", "Briar", "Hazel", "Holly", "Iris", "Maple"];
const seats = names.map((_, i) => ({
  id: `w${i}`, project: "p0", site: Math.floor(i / 4), seat: i % 4,
  kind: ["gather", "water", "fish", "cook", "chop", "haul"][Math.floor(i / 4)],
}));

export async function forestSettingsFromOlderVersion() {
  const { page, ok } = await open({ forestTime: date(12, 1, 10, 30), locale: "en-US", reducedMotion: "reduce",
    viewport: { width: 420, height: 450 }, colorScheme: "dark" });
  await page.evaluate(() => {
    for (const key of ["always-day", "always-clear", "southern-seasons"]) localStorage.setItem(`agent-office.${key}`, "true");
  });
  await page.reload();
  await ok("the original hemisphere setting is applied at startup", async () =>
    await page.locator("#floor").getAttribute("data-season") === "summer");
  const settings = page.getByRole("button", { name: "Forest settings" });
  await settings.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Forest settings" });
  await dialog.waitFor();
  assert.deepEqual(await dialog.getByRole("checkbox").evaluateAll((choices) => choices.slice(0, 3).map((choice) => choice.checked)),
    [true, true, true]);
  const southern = dialog.getByRole("checkbox", { name: "Southern Hemisphere seasons" });
  assert.match(await southern.evaluate((choice) => document.getElementById(choice.getAttribute("aria-describedby")).textContent),
    /December is summer and June is winter/);
  assert.equal(await page.evaluate(() => document.activeElement.id), "always-day");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "southern-seasons");
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await ok("focus returns to the settings button", () => settings.evaluate((button) => button === document.activeElement));
  await ok("the new selection is applied", async () => await page.locator("#floor").getAttribute("data-season") === "winter");
  await settings.click();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}

export async function seasonClockAndHemisphere() {
  const { page, ok } = await open({ forestTime: date(11, 30, 23, 59), reducedMotion: "reduce", locale: "en-US" });
  const floor = page.locator("#floor");
  const settings = page.getByRole("button", { name: "Forest settings" });
  const inSeason = (season) => floor.getAttribute("data-season").then((value) => value === season);
  await ok("the day before winter", () => inSeason("autumn"));
  await settings.click();
  await page.locator("#always-day").check();
  await page.locator("#always-clear").check();
  await page.keyboard.press("Escape");
  const autumn = await floor.screenshot();
  await page.clock.setFixedTime(date(12, 1, 0));
  await ok("winter arrives with the window open and both overrides enabled", () => inSeason("winter"), true, 20_000);
  assert(!(await floor.screenshot()).equals(autumn));

  await settings.click();
  const south = page.getByRole("checkbox", { name: "Southern Hemisphere seasons" });
  await south.check();
  await ok("the southern season follows the same date", () => inSeason("summer"));
  await page.reload();
  await ok("the southern choice survives reload", () => inSeason("summer"));
  await settings.click();
  assert(await south.isChecked());
}

export async function snowWeatherAndWaiting() {
  const forestTime = date(12, 1, 10, 30);
  const { page, ok, wait, see, shot } = await open({
    forestTime, controlledTime: true, locale: "en-US", forestSeed: 41, names: names.slice(0, 8), seats: seats.slice(0, 8),
  });
  const snow = page.locator("#forest-snow");
  const rain = page.locator("#forest-rain");
  await snow.waitFor({ state: "visible" });
  assert.equal(await rain.count(), 0);
  await page.evaluate(() => {
    window.winterDraws = { snow: 0, forest: 0 };
    const fill = CanvasRenderingContext2D.prototype.fill;
    CanvasRenderingContext2D.prototype.fill = function (...args) {
      if (this.canvas.id === "forest-snow") winterDraws.snow++;
      return fill.apply(this, args);
    };
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) {
      if (this.canvas.id === "floor") winterDraws.forest++;
      return clear.apply(this, args);
    };
  });
  await wait(0, "permission");
  await ok("waiting resident is visible during snow", async () => {
    const resident = await see(0);
    return resident.mark === "Needs approval" && !resident.hidden && !resident.out;
  });
  await shot("winter-snow-waiting");
  await page.locator(".resident[data-desk=w0]").evaluate((button) => button.click());
  await page.locator("#robot-bubble").waitFor({ state: "visible" });
  assert.match(await page.locator("#robot-task-text").textContent(), /Waiting for approval/);
  await shot("winter-snow-bubble");
  await page.keyboard.press("Escape");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await snow.waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await snow.waitFor({ state: "visible" });
  await ok("snow is falling", () => page.evaluate(() => winterDraws.snow > 2));
  await page.evaluate(() => { window.hiddenNow = true; document.dispatchEvent(new Event("visibilitychange")); });
  await snow.waitFor({ state: "hidden" });
  const hidden = await page.evaluate(() => winterDraws);
  await page.waitForTimeout(350);
  assert.deepEqual(await page.evaluate(() => winterDraws), hidden);
  await page.evaluate(() => { window.hiddenNow = false; document.dispatchEvent(new Event("visibilitychange")); });
  await snow.waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Forest settings" }).click();
  await pauseClock(page, forestTime);
  await page.getByRole("checkbox", { name: "Always show clear weather" }).check();
  await page.keyboard.press("Escape");
  await advanceUntil(page, () => snow.isHidden(), 3500, "snow clears after changing the preference");
  assert.equal(await page.locator("#floor").getAttribute("data-season"), "winter");
}

export async function seasonPictures() {
  for (const [season, month] of [["spring", 4], ["summer", 7], ["autumn", 10], ["winter", 12]]) {
    for (const [framing, width, height] of [["near", 1250, 880], ["far", 1500, 650]]) {
      for (const [light, hour] of [["day", 12], ["night", 0]]) {
        const { page, shot, wait, set } = await open({
          forestTime: date(month, 26, hour), forestSeed: 41, locale: "en-US", names, seats,
          viewport: { width, height }, reducedMotion: "reduce",
        });
        assert.equal(await page.locator("#floor").getAttribute("data-season"), season);
        const anchor = framing === "near" ? 0 : 12;
        if (anchor) {
          await page.locator("#room-select").selectOption(`w${anchor}`);
          await page.keyboard.press("Escape");
        }
        await wait(anchor, "permission");
        await set(anchor + 2, "done");
        await page.locator(`.resident[data-desk=w${anchor}][data-waiting]:not([hidden])`).waitFor();
        await shot(`season-${season}-${light}-${framing}`);
        if (season === "winter") {
          await page.clock.setFixedTime(light === "day" ? date(12, 19, 12, 30) : date(12, 26, 1, 45));
          await page.emulateMedia({ reducedMotion: "no-preference" });
          await page.locator("#forest-snow").waitFor({ state: "visible" });
          await page.waitForTimeout(1850);
          await shot(`season-${season}-${light}-${framing}-snow`);
        }
      }
    }
  }
}
