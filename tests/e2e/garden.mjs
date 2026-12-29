import assert from "node:assert/strict";
import { flowersKey } from "../../src/forest-finds.ts";
import { gardenKey } from "../../src/garden.ts";
import { flowerPinKey } from "../../src/outfit.ts";
import { open } from "./harness.mjs";

const hour = 3_600_000;
const noon = new Date("2026-07-26T12:00:00Z");
const read = (page, key) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);
const bed = async (page) => (await read(page, gardenKey))?.beds[2];
const prompt = (page) => page.evaluate(() => document.querySelector("#self-sign[data-garden]")?.textContent);
const notices = (page) => page.locator("#announcements");

async function setTime(page, time) {
  await page.clock.setSystemTime(time);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

async function headToGarden(page) {
  await page.focus("#map");
  for (const [key, steps] of [["ArrowRight", 15], ["ArrowDown", 6], ["ArrowLeft", 2], ["ArrowDown", 1]]) {
    for (let step = 0; step < steps; step++) await page.keyboard.press(key);
  }
}

export async function gardenKeyboardToNotebook() {
  const p = await open({ names: ["Alder"], states: ["unknown"], locale: "en-US", reducedMotion: "reduce", colorScheme: "dark",
    controlledTime: "paused", forestTime: noon, viewport: { width: 480, height: 660 },
    initPage: () => localStorage.setItem("agent-office.always-clear", "true") });
  const { page, ok } = p;
  await ok("the forest is ready", () => page.locator("#self-sign").isVisible());
  await headToGarden(page);
  await ok("keyboard reaches a garden bed", () => prompt(page), "↵ Plant a seed");
  await ok("garden and the seasonal seed are announced", async () =>
    (await notices(page).textContent()).includes("Empty garden bed. Press Enter to plant a seed for Amber cup."));
  await page.keyboard.press("Enter");
  await ok("a summer seed is saved", async () => (await bed(page))?.seed, "amberCup");
  await ok("moist seed prompt", () => prompt(page), "Seed · Moist");
  await setTime(page, new Date(+noon + 7 * hour));
  await ok("sprout prompt", () => prompt(page), "Sprout · Moist");

  await setTime(page, new Date(+noon + 72 * hour));
  await ok("absence leaves a dry bud", () => prompt(page), "↵ Water · Bud");
  await page.keyboard.press("Enter");
  await ok("watering uses the bed's prompt", () => prompt(page), "Bud · Moist");
  await setTime(page, new Date(+noon + 94 * hour));
  await ok("bloom prompt", () => prompt(page), "↵ Pick the flower");
  await page.keyboard.press("Enter");
  await ok("the picked bed is empty", () => bed(page), null);
  await ok("flower date is recorded", async () => (await read(page, flowersKey))?.finds.amberCup, "2026-07-30");

  await page.focus("#large-text");
  await page.keyboard.press("Enter");
  await page.focus("#map");
  await page.keyboard.press("Meta+4");
  const notebook = page.getByRole("dialog", { name: "Forest notebook" });
  await notebook.waitFor();
  const flowers = notebook.getByRole("region", { name: "Garden flowers" });
  assert.equal(await flowers.getByRole("heading", { name: "Amber cup" }).count(), 1);
  assert.equal(await flowers.locator("time").getAttribute("datetime"), "2026-07-30");
  assert.equal(await page.locator("#forest-notebook-entries [data-find]").count(), 0);
  assert(await page.locator("#forest-notebook-body").evaluate((body) => body.scrollWidth === body.clientWidth));
  await p.shot("garden-notebook-narrow-dark");
  await page.keyboard.press("Escape");
  await ok("notebook returns focus to map", p.focus, "map");
  const closeThenMoveTo = (next) => page.evaluate(async (next) => {
    const dialog = document.querySelector("dialog[open]");
    const closed = new Promise((done) => dialog.addEventListener("close", done, { once: true }));
    dialog.close();
    document.getElementById(next).focus();
    await closed;
    return document.activeElement.id;
  }, next);
  await page.keyboard.press("Meta+4");
  await notebook.waitFor();
  assert.equal(await closeThenMoveTo("forest-settings"), "forest-settings", "a late close event keeps the focus the person moved");
  await page.keyboard.press("Enter");
  assert.equal(await closeThenMoveTo("map"), "map", "closing settings late keeps it too");

  await page.getByRole("button", { name: "Forest settings" }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Dress your resident" }).focus();
  await page.keyboard.press("Enter");
  const pin = page.getByRole("radio", { name: "Petal pin" });
  assert(await pin.isEnabled());
  const portrait = () => page.locator("#outfit-preview").evaluate((canvas) => canvas.toDataURL());
  const withoutPin = await portrait();
  await pin.focus();
  await page.keyboard.press("Space");
  assert.notEqual(await portrait(), withoutPin, "the pin is visible on the resident preview");
  await p.shot("garden-petal-pin");
  await page.getByRole("button", { name: "Wear", exact: true }).focus();
  await page.keyboard.press("Enter");
  assert.equal((await read(page, flowerPinKey)).pin, "petalPin");
  await page.keyboard.press("Escape");

  await page.focus("#map");
  await page.keyboard.press("Enter");
  await ok("the harvested soil can be planted again", async () => (await bed(page))?.seed, "amberCup");
  await page.locator("#information").focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Clear garden", exact: true }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await p.focus(), "garden-confirm-cancel");
  await page.keyboard.press("Escape");
  await ok("cancel brings back the clear garden button", p.focus, "garden-clear");
  assert(await bed(page));
  await page.keyboard.press("Enter");
  await page.locator("#garden-confirm-clear").focus();
  await page.keyboard.press("Enter");
  assert.equal(await read(page, gardenKey), null);
  assert((await read(page, flowersKey)).finds.amberCup);
  assert.equal((await read(page, flowerPinKey)).pin, "petalPin");
}

export async function gardenClickAndWaiting() {
  const names = ["Alder", "Fern", "Sedge", "Violet"];
  const save = { version: 1, rainSlot: null, beds: [{ seed: "ribbonBell", grown: 46 * hour, water: 0, wall: +noon }, null, null] };
  const p = await open({
    names, states: ["running", "unknown", "unknown", "unknown"], locale: "en-US",
    controlledTime: "paused", forestTime: noon, forestSeed: 4, viewport: { width: 1160, height: 950 },
    initPage: `localStorage.setItem(${JSON.stringify(gardenKey)}, ${JSON.stringify(JSON.stringify(save))});`,
  });
  const { page, ok, see } = p;
  await ok("the forest is ready", () => page.locator("#self-sign").isVisible());
  const floor = await page.locator("#floor").boundingBox();
  await page.mouse.click(floor.x + floor.width * 0.302, floor.y + floor.height * 0.785);
  assert.equal((await read(page, gardenKey)).beds[0].seed, "ribbonBell", "the resident walks to the flower");
  await p.wait(0, "permission");
  await ok("the resident waiting for you stays visible", async () => {
    const who = await see(0);
    return who.mark === "Needs approval" && !who.hidden;
  });
  await ok("the clicked blossom is harvested after walking", async () => (await read(page, flowersKey))?.finds.ribbonBell,
    "2026-07-26", 18_000);
  assert.equal((await read(page, gardenKey)).beds[0], null);
  assert.equal(await page.locator("#forest-find").isVisible(), false);
  assert.equal(await page.getByRole("button", { name: "Forest notebook · New find" }).count(), 1);
  assert.equal((await see(0)).mark, "Needs approval");
}

export async function gardenRainAndSnow() {
  // Both dates are in a local shower. The same dry soil receives rain in summer.
  for (const [weather, when, seed] of [
    ["rain", "2026-07-22T10:30:00Z", "amberCup"],
    ["snow", "2026-12-01T10:30:00Z", "snowLantern"],
  ]) {
    const whenDate = new Date(when);
    const p = await open({
      first: true, locale: "ko-KR", forestTime: whenDate, controlledTime: "paused",
      initPage: `localStorage.setItem(${JSON.stringify(gardenKey)}, ${JSON.stringify(JSON.stringify({
        version: 1, rainSlot: null, beds: [null, null, { seed, grown: 26 * hour, water: 0, wall: +whenDate }],
      }))});`,
    });
    await p.ok(`the forest shows ${weather}`, () => p.page.locator(`#forest-${weather}`).isVisible());
    assert.equal((await bed(p.page)).water > 0, weather === "rain");
  }
}
