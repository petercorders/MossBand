import assert from "node:assert/strict";
import { advanceUntil, floorDrawn, open, pauseClock, waitForFloor } from "./harness.mjs";

const names = Array.from({ length: 24 }, (_, i) => `Grove ${i + 1}`);
const noon = new Date("2026-07-26T12:00:00Z");
const options = { names, timezoneId: "UTC", forestTime: noon, locale: "en-US" };

export async function wildlifeStops() {
  const { page, ok } = await open({ controlledTime: "paused", ...options, states: names.map(() => "unknown") });
  const floor = page.locator("#floor");
  await ok("the quiet forest is drawn", () => floorDrawn(page));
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
  await waitForFloor(page, true);
  await page.clock.runFor(7900);
  assert((await floor.screenshot()).equals(quiet), "system reduced motion keeps the forest still");
}

export async function wildlifeYieldsToWait() {
  const { page, wait, see, ok } = await open({ ...options, controlledTime: true, states: names.map((_, i) => i ? "unknown" : "running") });
  await wait(0, "permission");
  await ok("one resident asks for attention", async () => (await see(0)).mark, "Needs approval");
  await pauseClock(page);
  // The caller strip resizes the canvas. Its native observer can arrive after the waiting mark.
  await advanceUntil(page, () => floorDrawn(page), 2000, "the forest redraws below the caller strip");
  const floor = page.locator("#floor");
  const area = await floor.boundingBox();
  const clip = { x: area.x + area.width * 0.55, y: area.y + area.height * 0.24,
    width: area.width * 0.16, height: area.height * 0.30 };
  // Hide the overlay only in the captured pixels. The nameplates keep their layout and visibility state.
  const forestOnly = { style: "#placards { opacity: 0 !important; }" };
  const flowerPicture = () => page.screenshot({ clip, ...forestOnly });
  const floorPicture = () => page.screenshot({ clip: area, ...forestOnly });
  const flowers = await flowerPicture();
  const caller = await floorPicture();
  await advanceUntil(page, async () => !(await floorPicture()).equals(caller), 1000, "waiting resident continues to move");
  await page.clock.runFor(7600);
  assert((await flowerPicture()).equals(flowers), "nothing flutters at the flowers while a resident waits");
  const raised = await floorPicture();
  await advanceUntil(page, async () => !(await floorPicture()).equals(raised), 1000, "the resident still waves after seven seconds");
  await wait(0, null);
  await advanceUntil(page, async () => !(await see(0)).mark && await floorDrawn(page), 2000,
    "the resident returns to work and the forest redraws without the caller strip");
  const quiet = await flowerPicture();
  await advanceUntil(page, async () => !(await flowerPicture()).equals(quiet), 11_000, "the butterfly visits after the wait");
}
