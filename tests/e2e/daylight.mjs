import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const localTime = (hour) => new Date(Date.UTC(2026, 11, 26, hour));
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
  const button = page.getByRole("button", { name: "Always show daylight" });
  const night = await canvas.screenshot();
  await button.click();
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  const first = await canvas.screenshot();
  await page.waitForTimeout(2200);
  const day = await canvas.screenshot();
  assert(!night.equals(day), "the daylight override changes the night scene");
  assert(!first.equals(day), "lighting fades instead of reaching daylight on the next frame");
  await page.reload();
  await page.waitForSelector(".worksite[data-desk=w0]:not([hidden])");
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await button.click();
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  await page.waitForTimeout(190);
  assert((await canvas.screenshot()).equals(night), "reduced motion applies local time in a single update");
  await page.waitForTimeout(1900);
  assert((await canvas.screenshot()).equals(night), "the lighting stays still after that update");
}
