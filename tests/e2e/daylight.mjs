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

// Step the forest's daylight timers and record each rendered picture, including its lanterns.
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
    const cancel = window.clearTimeout;
    let nextTimer = -1;
    window.lightTimer = undefined;
    window.setTimeout = (call, delay = 0, ...args) => {
      if (delay !== 15_000 && delay !== 30_000) return later(call, delay, ...args);
      const id = nextTimer--;
      window.lightTimer = { id, delay, run: () => { window.clock += delay; call(...args); } };
      return id;
    };
    window.clearTimeout = (id) => {
      if (window.lightTimer?.id === id) window.lightTimer = undefined;
      else cancel(id);
    };
    window.pictures = [];
    let lastFrame;
    let frame;
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => raf((time) => {
      frame = time;
      callback(time);
    });
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) {
      // A picture clears its shadow buffers before it draws to the canvas.
      if (this.canvas.id === "floor" && this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) === null && frame !== lastFrame) {
        lastFrame = frame;
        pictures.push(document.querySelector("#placards").hasAttribute("data-lanterns"));
        if (window.afterPicture) queueMicrotask(window.afterPicture);
      }
      return clear.apply(this, args);
    };
    window.setFocus = (focused) => {
      document.hasFocus = () => focused;
      window.dispatchEvent(new Event(focused ? "focus" : "blur"));
    };
  }, localTime(hour).getTime());
  const front = (focused) => page.evaluate((focused) => window.setFocus(focused), focused);
  const seen = (visible) => page.evaluate((visible) => {
    window.hiddenNow = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible);
  const set = (hour) => page.evaluate((now) => { window.clock = now; }, localTime(hour).getTime());
  const pictures = () => page.evaluate(() => pictures.splice(0));
  const scheduled = (delay) => p.ok("the forest scheduled its next clock check",
    () => page.evaluate(() => window.lightTimer?.delay), delay);
  const tick = async () => {
    await page.evaluate(() => {
      const timer = window.lightTimer;
      if (!timer) throw new Error("No daylight timer to run");
      window.lightTimer = undefined;
      timer.run();
    });
    await scheduled(30_000);
    return pictures();
  };
  await front(true);
  await scheduled(15_000);
  return Object.assign(p, { front, seen, set, pictures, scheduled, tick });
}

export async function daylightBeside() {
  const p = await besideAt(12);
  const { page } = p;
  await p.front(false);
  await p.scheduled(30_000);
  await p.pictures();
  const people = () => page.evaluate(() => [...document.querySelectorAll(".resident:not([hidden])")]
    .map((one) => [one.dataset.desk, one.style.transform, one.dataset.waiting, one.textContent]));
  const before = await people();
  assert(before.some(([, , waiting]) => waiting === "Needs approval"));
  assert.deepEqual(await p.tick(), [], "the same light is not drawn again");
  await p.set(0);
  assert.deepEqual(await p.tick(), [true], "night comes in one picture");
  assert.deepEqual(await people(), before, "nobody moves behind another app");

  // Dusk changes with every look at the clock.
  await p.set(16.6);
  await p.tick();
  const began = await page.evaluate(() => clock);
  let drawn = 0;
  for (let check = 0; check < 8; check++) drawn += (await p.tick()).length;
  const minutes = (await page.evaluate(() => clock) - began) / 60_000;
  assert(drawn >= 3 && drawn / minutes <= 3, `${drawn} pictures in ${minutes} minutes`);

  // Movement stopped by the user.
  await page.evaluate((noon) => { window.clock = noon; document.querySelector("#still").click(); }, localTime(12).getTime());
  await p.scheduled(30_000);
  assert.equal((await p.pictures()).at(-1), false, "the still forest was lit for the day");
  await p.set(0);
  assert.deepEqual(await p.tick(), [true], "night comes while movement is stopped");

  // Daylight that was asked for stays.
  await page.evaluate(() => document.querySelector("#always-day").click());
  await p.scheduled(30_000);
  assert.equal((await p.pictures()).at(-1), false);
  await p.set(18);
  assert.deepEqual(await p.tick(), [], "daylight stays without another picture");
}

export async function daylightReturn() {
  const p = await besideAt(12);
  const { page } = p;
  for (const focused of [false, true]) {
    await p.front(false);
    await p.scheduled(30_000);
    await p.set(12);
    await p.tick();
    await p.seen(false);
    await p.pictures();
    await p.set(0);
    if (focused) await p.front(true);
    const whileHidden = await page.evaluate(() => new Promise((done) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        done({ pictures: pictures.splice(0), timer: !!window.lightTimer });
      }));
    }));
    assert.deepEqual(whileHidden, { pictures: [], timer: false }, "nothing is drawn out of sight");
    await p.seen(true);
    await p.scheduled(focused ? 15_000 : 30_000);
    const back = await p.pictures();
    assert(back.length > 0 && back.every(Boolean), `focused ${focused}: the first picture is lit for the night: ${back}`);
  }
  // Blurring cancels any pending foreground draw. Wait for its steady night update
  // before clearing the previous pictures and starting a new recording.
  await p.front(false);
  await p.scheduled(30_000);
  // Blur on the first frame of the fade, even if Chromium takes a long time to paint it.
  await page.evaluate((noon) => {
    pictures.length = 0;
    window.afterPicture = () => {
      window.afterPicture = undefined;
      window.fadeFirst = pictures.splice(0);
      window.setFocus(false);
    };
    window.clock = noon;
    window.setFocus(true);
  }, localTime(12).getTime());
  await p.ok("the fade has only begun", () => page.evaluate(() => window.fadeFirst), [true]);
  await p.scheduled(30_000);
  assert.deepEqual(await p.pictures(), [false], "the fade ends in one picture when another app comes to the front");
  assert.deepEqual(await p.tick(), []);
}

// WebKit damages the colors of a see-through canvas on its way into WebGL: white came out in bright
// specks around the lanterns of the macOS app. Chromium does not, so this checks what is handed over.
export async function lanternGlowKeepsItsColors() {
  const { page } = await open({ forestTime: localTime(0), timezoneId: "UTC", reducedMotion: "reduce", names, locale: "en-US",
    initPage: () => {
      window.uploads = { solid: 0, seeThrough: 0, glow: [] };
      const { texSubImage2D } = WebGL2RenderingContext.prototype;
      WebGL2RenderingContext.prototype.texSubImage2D = function (...args) {
        const source = args.at(-1);
        if (source instanceof HTMLCanvasElement) {
          const { data } = source.getContext("2d").getImageData(0, 0, source.width, source.height);
          uploads[data.some((value, index) => index % 4 === 3 && value < 255) ? "seeThrough" : "solid"]++;
        } else if (source instanceof Uint8Array && args[4] === 48 && args[5] === 48) uploads.glow.push([...source]);
        return texSubImage2D.apply(this, args);
      };
    } });
  await page.waitForFunction(() => document.querySelector("#placards").hasAttribute("data-lanterns") && uploads.solid);
  const { seeThrough, glow } = await page.evaluate(() => uploads);
  assert.equal(seeThrough, 0, "a see-through canvas became a texture");
  assert.equal(glow.length, 1, "the glow was handed over once");
  const alpha = (x, y) => glow[0][(y * 48 + x) * 4 + 3];
  assert(glow[0].every((value, index) => index % 4 === 3 || value === 255), "the glow is white everywhere");
  assert(alpha(24, 24) > 200 && alpha(24, 12) > 60 && alpha(24, 12) < 100 && alpha(0, 0) === 0,
    `the glow fades out: ${[alpha(24, 24), alpha(24, 12), alpha(0, 0)]}`);
}
