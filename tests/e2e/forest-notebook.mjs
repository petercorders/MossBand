import assert from "node:assert/strict";
import { open } from "./harness.mjs";
import { notebookKey } from "../../src/forest-finds.ts";

const day = new Date("2026-07-26T12:00:00Z");
const night = new Date("2026-07-26T21:00:00Z");
const names = ["이끼", "물레", "여울", "고사리"];
const seats = names.map((_, seat) => ({ id: `w${seat}`, project: "숲", kind: "chop", site: 0, seat }));
const found = (page) => page.locator("#forest-notebook-entries [data-find]");
const read = (page) => page.evaluate((key) => localStorage.getItem(key), notebookKey);
const cue = (page) => page.locator("#forest-find");
const note = (page) => page.locator("#forest-notebook-dialog");

async function start(options) {
  const p = await open({ names, seats, states: names.map(() => "unknown"), forestTime: day,
    controlledTime: "paused", forestSeed: 3, ...options });
  await p.ok("self resident is ready", () => p.page.locator("#self-sign").isVisible());
  return p;
}

async function ground(page, x, y) {
  const box = await page.locator("#floor").boundingBox();
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
}

async function atCreek(p, steady = true) {
  const { page } = p;
  await ground(page, 0.74, 0.65);
  await p.ok("fishing started", async () => (await page.locator("#announcements").textContent()).includes("개울에 낚싯대를 드리웠습니다."), true, 9000);
  if (steady) {
    await page.focus("#map");
    await page.keyboard.press("Enter");
  }
}

export async function notebookFirstCatchAndClear() {
  const p = await start({ reducedMotion: "no-preference" });
  const { page } = p;
  await page.focus("#map");
  await page.keyboard.press("Meta+4");
  assert.equal(await p.focus(), "forest-notebook-title");
  assert.equal(await note(page).getByRole("heading", { name: "숲 수첩", exact: true }).count(), 1);
  assert.equal(await found(page).count(), 0);
  assert.equal(await page.locator("#forest-notebook-hints li").count(), 10);
  await p.shot("01-empty-light-ko");
  await page.emulateMedia({ colorScheme: "dark" });
  await p.shot("09-empty-dark-ko");
  await page.emulateMedia({ colorScheme: "light" });
  await page.keyboard.press("Escape");
  await p.ok("keyboard focus returns to forest", p.focus, "map");
  await atCreek(p, false);
  await p.ok("first fish is saved at a real lift", async () => !!await read(page), true, 14000);
  assert(await cue(page).isVisible());
  await p.ok("daytime cue becomes visible", () => cue(page).evaluate((node) => Number(getComputedStyle(node).opacity) > 0.92), true, 2300);
  await p.shot("04-day-find-ko");
  const stored = JSON.parse(await read(page));
  assert.deepEqual(Object.keys(stored).sort(), ["finds", "version"]);
  assert.deepEqual(Object.values(stored.finds), ["2026-07-26"]);
  assert.equal(await page.locator("#announcements p").filter({ hasText: "숲 수첩에 적었어요" }).count(), 1);
  assert.equal(await page.getByRole("button", { name: "숲 수첩 · 새 발견" }).count(), 1);
  await page.reload();
  await p.ok("forest reopened", () => page.locator("#self-sign").isVisible());
  await page.clock.runFor(400);
  await page.getByRole("button", { name: "숲 수첩", exact: true }).click();
  assert.equal(await found(page).count(), 1);
  assert.equal(await found(page).locator("time").getAttribute("datetime"), "2026-07-26");
  assert.equal(await found(page).locator("svg").count(), 1);
  await p.shot("02-part-filled-light-ko");
  await page.emulateMedia({ colorScheme: "dark" });
  await p.shot("03-part-filled-dark-ko");
  await page.keyboard.press("Escape");
  await page.click("#large-text");
  // The web dialog also works below the native window's minimum size.
  await page.setViewportSize({ width: 380, height: 620 });
  await page.getByRole("button", { name: "숲 수첩", exact: true }).click();
  assert(await page.locator("#forest-notebook-body").evaluate((node) => node.scrollWidth === node.clientWidth && node.scrollHeight > node.clientHeight));
  await p.shot("06-narrow-large-dark-ko");
  await page.keyboard.press("Escape");
  await page.click("#information");
  await page.click("#forest-notebook-clear");
  assert.equal(await p.focus(), "forest-notebook-confirm-cancel");
  await page.keyboard.press("Escape");
  assert(await read(page));
  await page.click("#forest-notebook-clear");
  await page.click("#forest-notebook-confirm-clear");
  assert.equal(await read(page), null);
  await page.click("#information-close");
  await page.click("#forest-notebook");
  assert.equal(await found(page).count(), 0);
}

export async function notebookProtectedAndUnsaved() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  for (const raw of ["{unfinished", '{"version":2,"finds":{}}']) {
    await page.evaluate(([key, raw]) => localStorage.setItem(key, raw), [notebookKey, raw]);
    await page.reload();
    await p.ok("reopened forest", () => page.locator("#self-sign").isVisible());
    await atCreek(p);
    await page.keyboard.press("Meta+4");
    assert.equal(await found(page).count(), 1);
    assert.match(await page.locator("#forest-notebook-status").textContent(), /그대로 두었어요/);
    assert.equal(await read(page), raw);
    await page.keyboard.press("Escape");
    await page.click("#information");
    await page.click("#forest-notebook-clear");
    await page.click("#forest-notebook-confirm-clear");
    assert.equal(await read(page), raw);
    await page.click("#information-close");
  }
  await page.evaluate((key) => localStorage.removeItem(key), notebookKey);
  await page.reload();
  await p.ok("reopened forest", () => page.locator("#self-sign").isVisible());
  await page.evaluate((key) => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (item, value) {
      if (item === key) throw new DOMException("Quota", "QuotaExceededError");
      return save.call(this, item, value);
    };
  }, notebookKey);
  await atCreek(p);
  await page.keyboard.press("Meta+4");
  assert.equal(await found(page).count(), 1);
  assert.match(await page.locator("#forest-notebook-status").textContent(), /저장하지 못했어요/);
  assert.equal(await read(page), null);
}

export async function notebookWaitingComesFirst() {
  const p = await start({ reducedMotion: "reduce", states: ["running", "unknown", "unknown", "unknown"] });
  const { page } = p;
  await p.wait(0, "question");
  await p.ok("first caller is visible", async () => !(await p.see(0)).hidden && !!(await p.see(0)).mark);
  await atCreek(p);
  assert(await read(page), "the waiting resident does not block saving");
  assert.equal(await cue(page).isVisible(), false, "the find cue yields to the resident");
  assert.equal(await page.locator("#announcements p").filter({ hasText: "숲 수첩에 적었어요" }).count(), 0);
  assert.equal(await p.focus(), "map");
  await page.locator("#attention-toggle").click();
  await page.locator("#attention-list button").first().click();
  await page.locator("#robot-open").click();
  await p.ok("caller session opens immediately", () => page.locator("#terminal-panel").isVisible());
  await p.wait(0, null);
  await p.ok("caller stands down", async () => !(await p.see(0)).mark);
  assert.equal(await cue(page).isVisible(), false, "the missed cue is never replayed");
  assert.equal(await page.locator("#forest-notebook[data-new-find]").count(), 1);
}

export async function notebookSteadyWildlifeAndIdle() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  await page.evaluate(() => {
    window.notebookDraws = 0;
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) {
      if (this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) === null) window.notebookDraws++;
      return clear.apply(this, args);
    };
  });
  const draws = () => page.evaluate(() => window.notebookDraws);
  assert.equal(await read(page), null, "nothing is found from afar");
  await ground(page, 0.385, 0.474);
  await p.ok("the wildlife is drawn and recorded on approach", async () => !!JSON.parse(await read(page))?.finds.butterfly);
  assert.equal(await cue(page).getAttribute("data-steady"), "");
  assert.equal(await cue(page).evaluate((node) => getComputedStyle(node).animationName), "none");
  await p.shot("08-day-butterfly-ko");
  await page.clock.runFor(600);
  const still = await draws();
  await page.clock.runFor(3000);
  assert.equal(await draws(), still, "neither a sighting nor its cue schedules idle draws");
  await page.evaluate(() => { window.hiddenNow = true; document.dispatchEvent(new Event("visibilitychange")); });
  await page.clock.runFor(3000);
  assert.equal(await draws(), still, "a hidden forest has no notebook draws");
  assert.equal(await cue(page).isVisible(), false);
}

export async function notebookNightAndPause() {
  const p = await start({ reducedMotion: "no-preference", forestTime: night });
  const { page } = p;
  await page.click("#still");
  assert.equal(await read(page), null, "the firefly has not been approached yet");
  await atCreek(p);
  assert.equal(await cue(page).getAttribute("data-steady"), "");
  assert(await cue(page).isVisible());
  await p.shot("05-night-find-ko");
  await ground(page, 0.432, 0.748);
  await p.ok("on the far trail the firefly is drawn and recorded", async () => !!JSON.parse(await read(page))?.finds.firefly);
  await p.shot("07-night-firefly-ko");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.click("#forest-notebook");
  assert.equal(await found(page).count(), 2);
  await p.shot("10-fish-and-firefly-dark-ko");
}

export async function notebookRainAndEnglish() {
  const p = await start({ reducedMotion: "reduce", forestTime: new Date("2026-07-26T07:30:00Z"), locale: "en-US" });
  const { page } = p;
  await ground(page, 0.74, 0.65);
  await p.ok("a real fishing spot in the rain", async () => (await page.locator("#announcements").textContent()).includes("Your line is in the creek."));
  await page.focus("#map");
  for (let cast = 0; cast < 4; cast++) await page.keyboard.press("Enter");
  await page.keyboard.press("Meta+4");
  const dialog = page.getByRole("dialog", { name: "Forest notebook" });
  const accessible = await dialog.ariaSnapshot();
  assert.match(accessible, /heading "Rain trout"/);
  assert.match(accessible, /First found July 26, 2026/);
  assert.equal(Object.keys(JSON.parse(await read(page)).finds).length, 4);
}
