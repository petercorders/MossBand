import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const names = Array.from({ length: 24 }, (_, i) => `Grove ${i + 1}`);
const noon = new Date("2026-12-26T12:00:00Z");
const options = { names, timezoneId: "UTC", forestTime: noon, locale: "en-US" };

export async function wildlifeStops() {
  const { page, ok } = await open({ ...options, states: names.map(() => "unknown") });
  const floor = page.locator("#floor");
  // No resident in this fixture can work or rest. A changing picture came from wildlife alone.
  const quiet = await floor.screenshot();
  await ok("a butterfly visits the quiet forest", async () => !(await floor.screenshot()).equals(quiet), true, 11_000);
  await page.locator("#still").click();
  await ok("pausing takes the butterfly off the scene", async () => (await floor.screenshot()).equals(quiet), true, 900);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => document.querySelector("#still").click());
  assert.equal(await page.locator("#still").getAttribute("aria-pressed"), "false");
  await page.reload();
  await page.waitForSelector(".resident:not([hidden])");
  await page.waitForTimeout(7900);
  assert((await floor.screenshot()).equals(quiet), "system reduced motion keeps the forest still");
}

export async function wildlifeYieldsToWait() {
  const { page, wait, see, ok } = await open({ ...options, states: names.map((_, i) => i ? "unknown" : "running") });
  await wait(0, "permission");
  await ok("one resident asks for attention", async () => (await see(0)).mark, "Needs approval");
  const floor = page.locator("#floor");
  const area = await floor.boundingBox();
  const clip = { x: area.x + area.width * 0.55, y: area.y + area.height * 0.24,
    width: area.width * 0.16, height: area.height * 0.30 };
  // Hide the overlay only in the captured pixels. The nameplates keep their layout and visibility state.
  const forestOnly = { style: "#placards { opacity: 0 !important; }" };
  const flowerPicture = () => page.screenshot({ clip, ...forestOnly });
  const flowers = await flowerPicture();
  const caller = await floor.screenshot(forestOnly);
  await ok("waiting resident continues to move", async () => !(await floor.screenshot(forestOnly)).equals(caller));
  await page.waitForTimeout(7600);
  assert((await flowerPicture()).equals(flowers), "nothing flutters at the flowers while a resident waits");
  const raised = await floor.screenshot(forestOnly);
  await ok("the resident still waves after seven seconds", async () => !(await floor.screenshot(forestOnly)).equals(raised));
  await wait(0, null);
  await ok("the resident returns to work", async () => !(await see(0)).mark);
  const quiet = await flowerPicture();
  await ok("the butterfly visits after the wait", async () => !(await flowerPicture()).equals(quiet), true, 11_000);
}
