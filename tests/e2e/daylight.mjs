import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const localTime = (hour) => new Date(Date.UTC(2026, 6, 26) + hour * 3_600_000);
const names = Array.from({ length: 24 }, (_, i) => `Grove ${i + 1}`);
const nameplate = ".worksite[data-desk=w0] .desk-label";
const residentNameplate = ".resident[data-desk=w0] .desk-label";

async function forestAt(hour, width = 1280, height = 840) {
  const p = await open({ forestTime: localTime(hour), timezoneId: "UTC", reducedMotion: "reduce", names,
    viewport: { width, height }, locale: "en-US" });
  await p.wait(0, "permission");
  await p.page.waitForSelector(`${nameplate}[data-waiting]`);
  return p;
}

async function contrast(page, target = nameplate) {
  return page.evaluate((selector) => {
    const label = document.querySelector(selector);
    const luminance = (color) => color.match(/\d+/g).slice(0, 3).reduce((sum, channel, i) => {
      const t = Number(channel) / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (t <= 0.04045 ? t / 12.92 : ((t + 0.055) / 1.055) ** 2.4);
    }, 0);
    const back = luminance(getComputedStyle(label).backgroundColor);
    return [getComputedStyle(label).color, getComputedStyle(label, "::before").color].map((ink) => {
      const front = luminance(ink);
      return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
    });
  }, target);
}

export async function daylightReadability() {
  for (const [width, height] of [[1280, 840], [720, 560]]) {
    const pictures = [];
    for (const [hour, period] of [[6, "morning"], [12, "day"], [18, "evening"], [0, "night"]]) {
      const { page, shot } = await forestAt(hour, width, height);
      assert.equal(await page.locator(".resident[data-desk=w0]").getAttribute("data-waiting"), "Needs approval");
      const background = await page.locator(nameplate).evaluate((label) => getComputedStyle(label).backgroundColor);
      assert.equal(background, hour === 0 || hour === 18 ? "rgb(255, 217, 138)" : "rgb(46, 74, 55)");
      for (const ratio of await contrast(page)) assert(ratio >= 4.5, `${width} ${period} contrast ${ratio}`);
      for (const ratio of await contrast(page, residentNameplate)) assert(ratio >= 4.5, `${width} ${period} resident contrast ${ratio}`);
      pictures.push(await page.locator("#floor").screenshot());
      await shot(`forest-day-${period}-${width}`);
      if (period !== "night") continue;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-contrast", value: "more" }] });
      assert(await page.evaluate(() => matchMedia("(prefers-contrast: more)").matches));
      for (const ratio of await contrast(page)) assert(ratio >= 4.5, `${width} high contrast ${ratio}`);
      for (const ratio of await contrast(page, residentNameplate)) {
        assert(ratio >= 4.5, `${width} high contrast resident ${ratio}`);
      }
    }
    assert.equal(new Set(pictures.map((picture) => picture.toString("base64"))).size, 4);
  }
}

export async function daylightOverride() {
  const { page } = await open({ forestTime: localTime(0), timezoneId: "UTC", locale: "en-US",
    states: names.map(() => "unknown"), names });
  const canvas = page.locator("#floor");
  const button = page.getByRole("checkbox", { name: "Always show daylight" });
  const settings = page.getByRole("button", { name: "Forest settings" });
  const night = await canvas.screenshot();
  await settings.click();
  await button.check();
  await page.keyboard.press("Escape");
  const first = await canvas.screenshot();
  await page.waitForTimeout(2200);
  const day = await canvas.screenshot();
  assert(!night.equals(day), "the daylight override changes the night scene");
  assert(!first.equals(day), "lighting fades instead of reaching daylight on the next frame");
  await page.reload();
  await page.waitForSelector(".worksite[data-desk=w0]:not([hidden])");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await settings.click();
  assert(await button.isChecked());
  await button.uncheck();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(190);
  assert((await canvas.screenshot()).equals(night), "reduced motion applies local time in a single update");
  await page.waitForTimeout(1900);
  assert((await canvas.screenshot()).equals(night), "the lighting stays still after that update");
}

// The forest's long timers run fifty times faster and take the clock along. Every picture is kept with
// whether it was lit by lanterns.
async function besideAt(hour) {
  const p = await open({ timezoneId: "UTC", names, locale: "en-US" });
  const { page } = p;
  await p.wait(0, "permission");
  await page.waitForSelector(".resident[data-desk=w0][data-waiting]:not([hidden])");
  await page.evaluate((now) => {
    window.clock = now;
    const RealDate = Date;
    window.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [window.clock])); }
    };
    const later = window.setTimeout;
    window.setTimeout = (call, delay = 0, ...args) => delay < 15_000 ? later(call, delay, ...args)
      : later(() => { window.clock += delay; call(); }, delay / 50);
    window.pictures = [];
    let last = 0;
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) {
      // One picture clears more than once: its shadows first.
      if (performance.now() - last > 5) pictures.push(document.querySelector("#placards").hasAttribute("data-lanterns"));
      last = performance.now();
      return clear.apply(this, args);
    };
  }, localTime(hour).getTime());
  const front = (focused) => page.evaluate((focused) => {
    document.hasFocus = () => focused;
    window.dispatchEvent(new Event(focused ? "focus" : "blur"));
  }, focused);
  const seen = (visible) => page.evaluate((visible) => {
    window.hiddenNow = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible);
  const set = (hour) => page.evaluate((now) => { window.clock = now; }, localTime(hour).getTime());
  const pictures = () => page.evaluate(() => pictures.splice(0));
  // Takes the light of the clock that was just put in place of the real one.
  await front(true);
  await page.waitForTimeout(2200);
  return Object.assign(p, { front, seen, set, pictures });
}

// Longer than one long timer of a window behind another app.
const turn = 1000;

export async function daylightBeside() {
  const p = await besideAt(12);
  const { page } = p;
  await p.front(false);
  await page.waitForTimeout(turn);
  await p.pictures();
  const people = () => page.evaluate(() => [...document.querySelectorAll(".resident:not([hidden])")]
    .map((one) => [one.dataset.desk, one.style.transform, one.dataset.waiting, one.textContent]));
  const before = await people();
  assert(before.some(([, , waiting]) => waiting === "Needs approval"));
  await page.waitForTimeout(turn);
  assert.deepEqual(await p.pictures(), [], "the same light is not drawn again");
  await p.set(0);
  await page.waitForTimeout(turn);
  assert.deepEqual(await p.pictures(), [true], "night comes in one picture");
  assert.deepEqual(await people(), before, "nobody moves behind another app");

  // Dusk changes with every look at the clock.
  await p.set(16.6);
  await page.waitForTimeout(turn);
  await p.pictures();
  const began = await page.evaluate(() => clock);
  await page.waitForTimeout(4000);
  const minutes = (await page.evaluate(() => clock) - began) / 60_000;
  const drawn = (await p.pictures()).length;
  assert(drawn >= 3 && drawn / minutes <= 3, `${drawn} pictures in ${minutes} minutes`);

  // Movement stopped by the user.
  await page.evaluate(() => document.querySelector("#still").click());
  await p.set(12);
  await page.waitForTimeout(turn);
  await p.pictures();
  await p.set(0);
  await page.waitForTimeout(turn);
  assert.deepEqual(await p.pictures(), [true], "night comes while movement is stopped");

  // Daylight that was asked for stays.
  await page.evaluate(() => document.querySelector("#always-day").click());
  await page.waitForTimeout(turn);
  assert.equal((await p.pictures()).at(-1), false);
  await p.set(18);
  await page.waitForTimeout(turn);
  assert.deepEqual(await p.pictures(), [], "daylight stays without another picture");
}

export async function daylightReturn() {
  const p = await besideAt(12);
  const { page } = p;
  for (const focused of [false, true]) {
    await p.front(false);
    await p.set(12);
    await page.waitForTimeout(turn);
    await p.seen(false);
    await page.waitForTimeout(300);
    await p.pictures();
    await p.set(0);
    await page.waitForTimeout(2 * turn);
    assert.deepEqual(await p.pictures(), [], "nothing is drawn out of sight");
    if (focused) await p.front(true);
    await p.seen(true);
    await page.waitForTimeout(300);
    const back = await p.pictures();
    assert(back.length > 0 && back.every(Boolean), `focused ${focused}: the first picture is lit for the night: ${back}`);
  }
  // Leaving in the middle of a fade ends it at once.
  await p.front(true);
  await p.set(12);
  await p.front(true);
  await page.waitForTimeout(200);
  assert.equal((await p.pictures()).at(-1), true, "the fade has only begun");
  await p.front(false);
  await page.waitForTimeout(300);
  assert.equal((await p.pictures()).at(-1), false, "the fade ends when another app comes to the front");
  await page.waitForTimeout(turn);
  assert.deepEqual(await p.pictures(), []);
}
