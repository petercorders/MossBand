import assert from "node:assert/strict";
import { defaultOutfit, outfitKey } from "../../src/outfit.ts";
import { notebookKey } from "../../src/forest-finds.ts";
import { open } from "./harness.mjs";

const read = (page) => page.evaluate((key) => localStorage.getItem(key), outfitKey);
const settings = (page) => page.locator("#forest-settings-dialog");
const fitting = (page) => page.locator("#outfit-dialog");
const preview = (page) => page.locator("#outfit-preview").evaluate((canvas) => canvas.toDataURL());

async function dress(page) {
  await page.locator("#forest-settings").click();
  await page.locator("#outfit-open").click();
  await fitting(page).waitFor();
}

export async function dressingRoomRoundTrip() {
  const { page, ok, focus, shot } = await open({
    locale: "en-US", colorScheme: "dark", reducedMotion: "reduce", viewport: { width: 420, height: 520 },
    names: ["Alder"], states: ["unknown"],
    initPage: () => {
      const canvases = new Set();
      let reads = 0;
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
        const context = getContext.call(this, kind, ...options);
        if (kind.startsWith("webgl") && context) canvases.add(this.id);
        return context;
      };
      const readPixels = WebGL2RenderingContext.prototype.readPixels;
      WebGL2RenderingContext.prototype.readPixels = function (...options) {
        reads++;
        return readPixels.apply(this, options);
      };
      window.fittingWork = () => ({ canvases: [...canvases], reads });
    },
  });
  await page.locator("#self-sign").waitFor();
  await page.locator("#large-text").click();
  await page.getByRole("button", { name: "Forest settings" }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Dress your resident" }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await focus(), "outfit-title");
  const dialog = page.getByRole("dialog", { name: "Dress your resident" });
  const original = await preview(page);
  const work = await page.evaluate(() => fittingWork());
  assert.deepEqual(work.canvases, ["floor"]);
  assert(work.reads > 0);
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").getAttribute("value"), "straw");
  await page.keyboard.press("ArrowRight");
  assert(await dialog.getByRole("radio", { name: "Acorn cap" }).isChecked());
  assert.notEqual(await preview(page), original);
  assert.match(await dialog.getByRole("img").getAttribute("aria-label"), /Acorn cap/);
  assert.equal(await read(page), null);
  assert(await dialog.evaluate((node) => node.scrollWidth === node.clientWidth));
  assert(await dialog.locator("#outfit-options").evaluate((node) =>
    node.scrollWidth === node.clientWidth && node.scrollHeight > node.clientHeight));
  await shot("dressing-room-narrow-dark-large-en");
  await page.keyboard.press("Escape");
  await ok("Escape restores focus to the dressing room button", focus, "outfit-open");
  const closed = await page.evaluate(() => fittingWork());
  assert.deepEqual(closed.canvases, ["floor"]);
  await page.waitForTimeout(350);
  assert.deepEqual(await page.evaluate(() => fittingWork()), closed);
  await page.keyboard.press("Enter");
  assert.equal(await preview(page), original);
  await dialog.getByRole("radio", { name: "Fruit basket" }).check();
  await dialog.getByRole("radio", { name: "Lagoon" }).check();
  await dialog.getByRole("button", { name: "Wear", exact: true }).click();
  const { pin, ...base } = defaultOutfit;
  assert.deepEqual(JSON.parse(await read(page)), { version: 1, ...base, cloak: "lagoon", bag: "basket" });
  await page.reload();
  await dress(page);
  assert(await dialog.getByRole("radio", { name: "Fruit basket" }).isChecked());
  assert(await dialog.getByRole("radio", { name: "Lagoon" }).isChecked());
  await dialog.getByRole("button", { name: "Try defaults" }).click();
  assert.equal(await preview(page), original);
  assert(await read(page));
  await dialog.getByRole("button", { name: "Wear", exact: true }).click();
  assert.equal(await read(page), null);
  await settings(page).getByRole("button", { name: "Close", exact: true }).click();
  await ok("resident label stays visible", () => page.locator("#self-sign").innerText(), "You");
}

export async function dressingRoomNotebookAndProtectedRecord() {
  const names = ["이끼", "물레", "여울", "고사리"];
  const seats = names.map((_, seat) => ({ id: `w${seat}`, project: "숲", kind: "chop", site: 0, seat }));
  const p = await open({ names, seats, states: names.map(() => "unknown"), controlledTime: "paused",
    forestSeed: 3, reducedMotion: "reduce" });
  const { page, ok } = p;
  await page.locator("#self-sign").waitFor();
  await dress(page);
  const dialog = page.getByRole("dialog", { name: "내 주민 꾸미기" });
  const fish = dialog.getByRole("radio", { name: "물고기", exact: true });
  assert(await fish.isDisabled());
  assert.match(await dialog.getByRole("group", { name: "무늬" }).getAttribute("aria-describedby"), /outfit-hint/);
  assert(await dialog.getByText(/개울에서 첫 물고기를/).isVisible());
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const box = await page.locator("#floor").boundingBox();
  await page.mouse.click(box.x + box.width * 0.74, box.y + box.height * 0.65);
  await ok("resident starts fishing", async () => (await page.locator("#announcements").textContent()).includes("개울에 낚싯대를 드리웠습니다."));
  await page.focus("#map");
  await page.keyboard.press("Enter");
  await ok("catch is written to the notebook", () => page.evaluate((key) => !!localStorage.getItem(key), notebookKey));
  await dress(page);
  assert(await fish.isEnabled());
  const future = '{"version":9,"outfit":["a future wardrobe"]}';
  await page.evaluate(([key, future]) => localStorage.setItem(key, future), [outfitKey, future]);
  await fish.check();
  await dialog.getByRole("button", { name: "입기", exact: true }).click();
  assert.equal(await read(page), future);
  assert.match(await settings(page).locator("#outfit-status").innerText(), /기록은 그대로/);
  await page.locator("#outfit-open").click();
  assert(await fish.isChecked());
  await p.shot("dressing-room-fish-unlocked-ko");
  await dialog.getByRole("button", { name: "기본 옷차림" }).click();
  await dialog.getByRole("button", { name: "입기", exact: true }).click();
  assert.equal(await read(page), future);
}
