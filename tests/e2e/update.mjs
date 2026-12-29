import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const offer = { version: "1.2.3", english: "Forest paths are easier to read.", korean: "숲길을 더 쉽게 읽을 수 있습니다.", downloaded: false };
const counts = page => page.evaluate(() => window.fake.update);

export async function updateOfferAndQuit() {
  const p = await open({
    locale: "en-US", colorScheme: "dark", reducedMotion: "reduce",
    viewport: { width: 720, height: 560 }, updates: offer,
    initPage: () => localStorage.setItem("mossband.update.automatic", "off"),
  });
  const { page } = p;
  await page.click("#large-text");
  await p.wait(0, "question");
  await p.ok("waiting resident", () => page.locator("#attention").isVisible());
  await page.evaluate(() => window.updateEvent("check-for-updates", null));
  await page.getByRole("heading", { name: "App updates" }).waitFor();
  await p.ok("English release notes", () => page.locator("#update-notes").innerText(), offer.english);
  assert.equal((await counts(page)).downloads, 0, "an offer never starts a download");
  assert.equal(await p.focus(), "update-title");
  assert.equal(await page.locator("#information-dialog").evaluate(el => getComputedStyle(el).colorScheme), "dark",
    "the update dialog follows dark appearance");
  await p.shot("update-about-english-dark-large");

  await page.keyboard.press("Escape");
  await page.locator("#information-dialog").waitFor({ state: "hidden" });
  await page.locator("#update-notice-open").focus();
  assert.equal(await p.focus(), "update-notice-open");
  const rect = await page.evaluate(() => {
    const stage = document.querySelector("#stage").getBoundingClientRect();
    const notice = document.querySelector("#update-notice").getBoundingClientRect();
    return stage.bottom <= notice.top && notice.bottom <= innerHeight && notice.right <= innerWidth;
  });
  assert(rect, "the notice stays below the forest, within the narrow window");
  await p.shot("update-forest-waiting");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Update", exact: true }).waitFor();
  await page.evaluate(() => { window.chooseLanguage("ko"); window.gate("update_download"); });
  await p.ok("Korean release notes", () => page.locator("#update-notes").innerText(), offer.korean);
  await page.locator("#update-download").focus();
  await page.keyboard.press("Enter");
  await p.ok("download requested once", async () => (await counts(page)).downloads, 1);
  await page.evaluate(() => window.updateEvent("update-progress", { received: 4, total: 10 }));
  const progress = page.getByRole("progressbar", { name: "업데이트 다운로드 진행률" });
  await progress.waitFor();
  assert.equal(await progress.getAttribute("value"), "40", "progress reflects downloaded bytes");
  await p.shot("update-progress-korean");
  await page.getByRole("button", { name: "다운로드 취소" }).click();
  await p.ok("download cancelled", async () => (await counts(page)).cancellations, 1);
  await p.ok("cancellation visible", () => page.locator("#update-status").innerText(), "다운로드를 취소했습니다. 다시 업데이트를 선택할 수 있습니다.");
  await page.evaluate(() => { window.fake.update.fault = null; });
  await page.locator("#update-download").click();
  await page.getByRole("button", { name: "종료할 때 설치" }).click();
  assert.equal(await page.locator("#update-later").getAttribute("aria-pressed"), "true");
  await p.shot("update-install-on-quit-korean");
  await page.keyboard.press("Escape");
  await page.locator("#information-dialog").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await page.click("#terminal-files");
  await page.click(".editor-entry.file");
  await page.locator(".cm-content").click();
  await page.keyboard.type("update fixture draft ");
  await p.ok("unsaved edit registered", () => page.evaluate(() => window.fake.unsaved), ["p0"]);
  await page.evaluate(() => {
    window.fake.ending = [{ id: 7, state: "running", waiting: true }];
    window.requestClose();
  });
  await page.locator("#editor-prompt-text").waitFor();
  assert.equal(await page.locator("#quit-dialog").isVisible(), false);
  await page.click("#editor-discard");
  await page.locator("#quit-dialog").waitFor();
  assert.match(await page.locator("#quit-text").innerText(), /주민 1명이 답을 기다립니다/);
  assert.equal((await counts(page)).restarts, 0, "installation waits for quit approval");
  await page.keyboard.press("Escape");
  await page.locator("#quit-dialog").waitFor({ state: "hidden" });
  assert.equal((await counts(page)).restarts, 0);
  assert.match(await page.locator(".cm-content").innerText(), /update fixture draft/);
  await page.evaluate(() => window.requestClose());
  await page.locator("#editor-prompt-text").waitFor();
  await page.click("#editor-prompt-save");
  await page.getByRole("button", { name: "설치하고 종료", exact: true }).click();
  await p.ok("approved restart", async () => (await counts(page)).approved, [7]);
  assert.match(await page.evaluate(() => window.fake.saved[0]), /update fixture draft/);
}

export async function updateCadenceAndOptOut() {
  const p = await open({
    locale: "en-US", reducedMotion: "reduce", controlledTime: true, first: true, updates: offer,
    initPage: () => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...options) {
        return type === "webgl2" ? null : getContext.call(this, type, ...options);
      };
    },
  });
  const { page } = p;
  const day = 24 * 60 * 60 * 1000;
  await p.ok("automatic startup check", async () => (await counts(page)).checks, 1, 10000);
  await page.clock.fastForward(day - 5000);
  assert.equal((await counts(page)).checks, 1, "no second automatic check within the day");
  await page.clock.fastForward(5000);
  await p.ok("daily automatic check", async () => (await counts(page)).checks, 2);
  await page.click("#forest-settings");
  const auto = page.getByRole("checkbox", { name: "Check for updates automatically" });
  assert.equal(await page.locator("#always-day").isVisible(), false);
  await auto.uncheck();
  await page.keyboard.press("Escape");
  await page.clock.fastForward(2 * day);
  assert.equal((await counts(page)).checks, 2, "the opt-out stops automatic checks");
  assert.equal(await page.evaluate(() => localStorage.getItem("mossband.update.automatic")), "off");
  await page.locator("#information").click();
  await page.getByRole("button", { name: "Check for updates" }).click();
  await p.ok("manual check still works", async () => (await counts(page)).checks, 3);
  assert.equal((await counts(page)).downloads, 0);
}
