import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const names = ["Alder", "Mallow", "Moss", "Violet", "Sedge", "Sorrel", "Larch", "Jasmine"];
const seats = names.map((_, i) => ({ id: "w" + i, project: "p0", site: Math.floor(i / 4), kind: i < 4 ? "chop" : "water", seat: i % 4 }));
const defaults = { names, seats, project: "Grove", locale: "en-US", forestSeed: 41, reducedMotion: "reduce" };

async function seed(page, count, seen = 0) {
  await page.evaluate(([count, seen, names]) => {
    fake.checkoutKeys = names.map((_, i) => "checkout-" + i);
    const kinds = ["finished", "question", "committed", "pushed", "ended", "error", "permission", "interrupted"];
    const entries = Array.from({ length: count }, (_, i) => {
      const n = i % names.length;
      return { number: count - i, kind: kinds[n], place: n < 4 ? "chop" : "water", at: Date.now() - i * 70000,
        resident: { id: "w" + n, checkout: fake.checkoutKeys[n], name: names[n], project: "Grove" } };
    });
    localStorage.setItem("fixture.forest-news", JSON.stringify({ entries, seen, storage: "ready" }));
    newsChanged();
  }, [count, seen, names]);
  await page.locator("#refresh").click();
}

export async function forestNewsVisitAndClear() {
  const { page, ok, wait, shot } = await open({ ...defaults, forestTime: new Date("2026-07-26T12:00:00Z") });
  const opener = page.getByRole("button", { name: "Forest news", exact: true });
  const dialog = page.getByRole("dialog", { name: "Forest news" });
  const recent = page.locator("#forest-news-entries");
  const current = page.locator("#forest-news-waiting-rows");
  await opener.focus();
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "forest-news-title");
  await dialog.getByText("There’s no news on the board yet.").waitFor();
  await shot("news-summer-day-empty-sheet");
  await page.keyboard.press("Escape");
  await ok("the board returns keyboard focus", () => opener.evaluate((button) => button === document.activeElement));
  await shot("news-summer-day-empty-board");

  await seed(page, 8, 5);
  await wait(1, "question");
  await ok("a new paper hangs on the board", () => opener.evaluate((button) => button.classList.contains("has-paper")));
  await shot("news-summer-day-new-board");
  await page.keyboard.press("Meta+Digit3");
  await dialog.waitFor();
  await current.getByRole("button", { name: /Mallow/ }).waitFor();
  assert.equal(await recent.locator("[data-new]").count(), 3);
  assert.equal(await recent.locator("li").first().locator("strong").textContent(), "Alder");
  assert.match(await recent.getByRole("button", { name: /Alder/ }).getAttribute("data-news-row"), /^8$/);
  await shot("news-summer-day-new-sheet");

  // The selected news row depends on this exact checkout. Refresh returns while the click is in flight.
  await page.evaluate(() => { fake.checkoutKeys[0] = "replacement"; });
  await recent.getByRole("button", { name: /Alder/ }).click();
  await dialog.getByRole("status").getByText("This resident’s worktree is no longer in the forest.").waitFor();
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  await page.evaluate(() => { fake.missingRooms = ["w3"]; });
  await recent.getByRole("button", { name: /Violet/ }).click();
  await dialog.getByText("This resident’s worktree is no longer in the forest.").waitFor();
  assert.equal(await page.locator("#changes-dialog").isVisible(), false);

  await recent.getByRole("button", { name: /Moss/ }).click();
  await page.locator("#changes-dialog").waitFor();
  assert.equal(await page.locator("#terminal-title").textContent(), "Moss");
  await page.keyboard.press("Escape");
  await page.locator("#terminal-close").click();
  await ok("closing the board remembers what was seen", async () => !await opener.evaluate((button) => button.classList.contains("has-paper")));
  await page.reload();
  await opener.click();
  await recent.getByRole("button", { name: /Moss/ }).waitFor();
  assert.equal(await recent.locator("[data-new]").count(), 0);
  await page.keyboard.press("Escape");

  await page.locator("#information").click();
  await page.locator("#forest-news-clear").click();
  const clear = page.getByRole("alertdialog", { name: "Clear all forest news" });
  await clear.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "forest-news-confirm-cancel");
  await page.keyboard.press("Escape");
  await clear.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("fixture.forest-news")).entries.length), 8);
  await page.locator("#forest-news-clear").click();
  await clear.getByRole("button", { name: "Clear all forest news" }).click();
  await page.getByText("Saved forest news was cleared.").waitFor();
  await page.locator("#information-close").click();
  await opener.click();
  assert.equal(await recent.locator("li").count(), 0);
}

export async function forestNewsNarrowAndDark() {
  const { page, ok, shot, wait } = await open({ ...defaults, forestTime: new Date("2026-12-25T23:50:00Z"),
    locale: "ko-KR", colorScheme: "dark", viewport: { width: 420, height: 570 } });
  await seed(page, 100, 96);
  await wait(4, "permission");
  await ok("winter and night reached the canvas", () => page.evaluate(() =>
    document.querySelector("#floor").dataset.season === "winter" && document.querySelector("#placards").hasAttribute("data-lanterns")));
  await shot("news-winter-night-many-board");
  await page.getByRole("button", { name: "숲 소식", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "숲 소식" });
  await dialog.getByText("지금 기다리는 주민").waitFor();
  assert.equal(await page.locator("#forest-news-entries li").count(), 100);
  const body = await page.locator("#forest-news-body").evaluate((body) => ({
    scrolls: body.scrollHeight > body.clientHeight, fits: body.scrollWidth === body.clientWidth,
    scheme: getComputedStyle(body.closest("dialog")).backgroundColor,
  }));
  assert.deepEqual(body, { scrolls: true, fits: true, scheme: "rgb(32, 44, 36)" });
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "forest-news-close");
  const contrast = await page.evaluate(() => {
    const light = (color) => color.match(/\d+/g).slice(0, 3).map(Number).reduce((sum, value, index) => {
      const intensity = value / 255;
      const linear = intensity <= 0.04045 ? intensity / 12.92 : ((intensity + 0.055) / 1.055) ** 2.4;
      return sum + [0.2126, 0.7152, 0.0722][index] * linear;
    }, 0);
    const button = document.activeElement;
    const ring = light(getComputedStyle(button).outlineColor);
    const field = light(getComputedStyle(button.closest("dialog")).backgroundColor);
    return (Math.max(ring, field) + 0.05) / (Math.min(ring, field) + 0.05);
  });
  assert(contrast >= 3, `keyboard focus contrast: ${contrast}`);
  await shot("news-winter-night-many-sheet");
  await page.evaluate(() => chooseLanguage("en"));
  await page.getByRole("dialog", { name: "Forest news" }).getByText("Waiting for you now").waitFor();
  assert.equal(await dialog.count(), 0);
}

export async function forestNewsProtectedAndWinterDay() {
  const { page, ok, shot } = await open({ ...defaults, forestTime: new Date("2026-12-26T12:00:00Z") });
  await page.evaluate(() => {
    localStorage.setItem("fixture.forest-news", '{"seen":0,"entries":[],"storage":"protected"}');
    newsChanged();
  });
  await ok("winter arrived", () => page.locator("#floor").getAttribute("data-season").then((season) => season === "winter"));
  await shot("news-winter-day-empty-board");
  await page.getByRole("button", { name: "Forest news", exact: true }).click();
  await page.getByText("The saved news could not be opened. The original file is intact.").waitFor();
  assert.equal(await page.locator("#forest-news-entries li").count(), 0);
}

export async function forestNewsSummerNight() {
  const { page, ok, shot } = await open({ ...defaults, forestTime: new Date("2026-07-26T00:00:00Z"), colorScheme: "dark" });
  await seed(page, 3);
  await ok("summer night paper", () => page.evaluate(() =>
    document.querySelector("#forest-news").classList.contains("has-paper") && document.querySelector("#placards").hasAttribute("data-lanterns")));
  await shot("news-summer-night-new-board");
  await page.locator("#forest-news").click();
  await page.locator("#forest-news-entries [data-new]").first().waitFor();
  await shot("news-summer-night-new-sheet");
}

export async function forestNewsFromThePath() {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const { page, ok } = await open({ ...defaults, controlledTime: "paused", reducedMotion, forestTime: new Date("2026-07-26T12:00:00Z") });
    const floor = page.locator("#floor");
    const dialog = page.getByRole("dialog", { name: "Forest news" });
    const resident = page.locator(".resident[data-desk=w0]");
    // Layout can show resident buttons before the renderer sizes the canvas and places the board.
    await ok("the clearing is drawn", async () => await resident.isVisible() &&
      await floor.evaluate((canvas) => canvas.width === canvas.clientWidth && canvas.height === canvas.clientHeight));
    const box = await floor.boundingBox();
    // The board face, then a point on the ground in front of its two posts.
    const at = (x, y) => page.mouse.click(box.x + x * box.width, box.y + y * box.height);
    await at(0.241, 0.4);
    await dialog.waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await at(0.242, 0.483);
    await ok("arrival opens the board", () => dialog.isVisible(), true, 5000);
    await page.keyboard.press("Escape");
    await ok("walking to the board hands keyboard focus back to the map", () =>
      page.evaluate(() => document.activeElement.id === "map"));
  }
}
