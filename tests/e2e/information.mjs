import assert from "node:assert/strict";
import path from "node:path";
import { windowSizes } from "./geometry.mjs";
import { open, shots } from "./harness.mjs";
import { recordWebLinks } from "./web-links-fixture.mjs";

const contents = JSON.stringify({
  versions: { mossband: "0.1.0", macos: "26.2", codex: null },
  codexVersionError: "toolFailed",
  operations: { worktreeCreate: { count: 3, latestMs: 7, longestMs: 16, errors: { gitFailed: 1 } } },
}, null, 2) + "\n";
const privateName = "fixture-봄&🌱-sk-fake-42";

function controlFits(button, smallest) {
  const bounds = button.getBoundingClientRect();
  const center = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  const peers = button.closest("dialog, .topbar").querySelectorAll("button");
  return bounds.width >= smallest && bounds.height >= smallest && bounds.left >= 0 && bounds.right <= innerWidth
    && bounds.top >= 0 && bounds.bottom <= innerHeight && button.contains(center)
    && [...peers].filter((peer) => peer !== button && peer.checkVisibility()).every((peer) => {
      const box = peer.getBoundingClientRect();
      return Math.min(bounds.right, box.right) <= Math.max(bounds.left, box.left)
        || Math.min(bounds.bottom, box.bottom) <= Math.max(bounds.top, box.top);
    });
}

async function start(locale = "ko-KR") {
  const app = await open({ locale, reducedMotion: "reduce", project: privateName, names: [privateName] });
  await app.page.evaluate((contents) => {
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    fake.diagnostics = { requests: [], saves: [], contents, outcome: true };
    ipc.invoke = async (command, args) => {
      if (command === "diagnostics_preview") {
        const id = fake.diagnostics.requests.push(command);
        const answer = { id, contents: fake.diagnostics.contents };
        await fake.held[command];
        if (fake.diagnostics.failPreview) throw "unavailable";
        return answer;
      }
      if (command === "diagnostics_save") {
        fake.diagnostics.saves.push(args);
        await fake.held[command];
        const { outcome } = fake.diagnostics;
        if (typeof outcome === "object") throw outcome;
        return outcome;
      }
      return invoke(command, args);
    };
  }, contents);
  return app;
}

export async function diagnosticsPreviewAndSave() {
  const p = await start();
  const { page } = p;
  const state = () => page.evaluate(() => window.fake.diagnostics);
  const status = () => page.locator("#information-status").textContent();
  const preview = () => page.locator("#diagnostics-contents").textContent();
  assert.deepEqual((await state()).requests, []);
  await page.click("#information");
  assert.deepEqual((await state()).requests, []);
  await page.evaluate(() => { gate("diagnostics_preview"); fake.diagnostics.failPreview = true; });
  await page.click("#information-diagnostics");
  await page.click("#information-back");
  await page.click("#information-diagnostics");
  assert.deepEqual((await state()).requests, ["diagnostics_preview"], "reuse the pending report after going back");
  assert.equal(await page.locator("#diagnostics-save").isVisible(), false);
  assert.deepEqual((await state()).saves, []);
  await page.evaluate(() => fake.release.diagnostics_preview());
  await p.ok("preview failed", status, "진단을 준비하지 못했습니다. 다시 시도해 주세요.");
  await page.evaluate(() => { fake.diagnostics.failPreview = false; });
  await page.click("#diagnostics-retry");
  await p.ok("preview appears", preview, contents);
  assert(!(await preview()).includes(privateName));
  await page.evaluate(() => {
    fake.diagnostics.contents += "A later report";
    fake.diagnostics.outcome = false;
    gate("diagnostics_save");
  });
  await page.click("#diagnostics-save");
  await page.locator("#diagnostics-save").evaluate((button) => button.click());
  assert.equal(await page.locator("#information-back").isDisabled(), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#information-dialog").isVisible(), true);
  assert.deepEqual((await state()).saves, [{ id: 2 }]);
  await page.evaluate(() => fake.release.diagnostics_save());
  await p.ok("cancelled", status, "저장을 취소했습니다.");
  assert.equal(await preview(), contents);
  await page.evaluate(() => { fake.diagnostics.outcome = { code: "disk", detail: "fixture-secret" }; });
  await page.click("#diagnostics-save");
  await p.ok("write error", status, "이 위치에 진단을 저장하지 못했습니다. 위치를 다시 선택해 주세요.");
  await page.evaluate(() => { fake.diagnostics.outcome = true; window.chooseLanguage("en"); });
  await page.click("#diagnostics-save");
  await p.ok("saved", status, "Diagnostics saved.");
  assert.deepEqual((await state()).saves, [{ id: 2 }, { id: 2 }, { id: 2 }]);
  await page.keyboard.press("Escape");
  await p.ok("focus restored", () => p.focus(), "information");
}

export async function diagnosticsLanguageAndSizes() {
  for (const locale of ["ko-KR", "en-US"]) {
    const p = await start(locale);
    const { page } = p;
    await page.click("#large-text");
    assert.equal(await page.locator("html").evaluate((node) => getComputedStyle(node).fontSize), "20px");
    const frame = async (width, height, view) => {
      assert(await page.locator("#information-dialog").evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const action = node.querySelector("#information-close").getBoundingClientRect();
        return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight
          && action.bottom <= bounds.bottom && node.scrollWidth <= node.clientWidth + 1;
      }), [locale, width, height, view].join(" "));
      const actions = page.locator("#information-dialog button:visible");
      for (const action of await actions.all()) {
        await action.scrollIntoViewIfNeeded();
        assert(await action.evaluate(controlFits, 28), [locale, width, height, view, await action.getAttribute("id")].join(" "));
      }
      await page.locator("#information-dialog .information-body").evaluate((body) => { body.scrollTop = 0; });
      await page.screenshot({ path: path.join(shots, ["information", locale, width, height, view].join("-") + ".png") });
    };
    for (const [width, height] of windowSizes) {
      await page.setViewportSize({ width, height });
      assert(await page.locator("#information").evaluate(controlFits, 24), [locale, width, height, "information"].join(" "));
      await page.click("#information");
      const stored = await page.locator("#information-about").textContent();
      for (const file of ["editor-drafts", "editor-draft-discard.pending", "projects-damaged-", "conversations-damaged-", "notifications-damaged-", "projects-saved-1.json", "projects-backup-1.json", "conversations-in-progress", "notifications.json", "commit-attempts", "push-attempts", "pull-attempts"]) {
        assert(stored.includes(file), `${locale} should list ${file}`);
      }
      const conversations = await page.locator("[data-t=informationConversations]").textContent();
      assert.match(conversations, /(?<![\w-])conversations\.json/);
      assert.match(conversations, /claude-conversations\.json/);
      for (const file of ["worktree-agents.json", "projects-cleared.json", "assignments", "forest-news.json", "forest-news-places.json"]) {
        assert(stored.includes(file), `${locale} should list ${file}`);
      }
      await frame(width, height, "about");
      await page.click("#information-diagnostics");
      await p.ok("preview content", () => page.locator("#diagnostics-contents").textContent(), contents);
      await frame(width, height, "diagnostics");
      await page.click("#information-back");
      await page.click("#information-notices");
      await p.ok("component choices loaded", () => page.locator("#notice-entry").isEnabled());
      const choose = async (name) => {
        const option = page.locator("#notice-entry option").filter({ hasText: name });
        await page.locator("#notice-entry").selectOption(await option.getAttribute("value"));
      };
      await choose("npm · @tauri-apps/api ·");
      assert.match(await page.locator("#notice-contents").textContent(), /END OF TERMS AND CONDITIONS/);
      assert.match(await page.locator("#notice-contents").textContent(), /THE SOFTWARE IS PROVIDED "AS IS"/);
      await frame(width, height, "notices");
      await choose("image · src-tauri/icons/icon.icns ·");
      assert.equal(await page.locator("#notice-license").textContent(), "MIT");
      assert.match(await page.locator("#notice-contents").textContent(), /Mossband contributors/);
      assert(stored.includes("io.github.petercorders.mossband"));
      assert(stored.includes(locale === "ko-KR" ? "받아오기는 원격 커밋을 내려받고" : "Pulling downloads remote commits"));
      await page.click("#information-close");
    }
  }
}

export async function daylightSettingInInformation() {
  for (const [locale, name, help, hemisphere, settings] of [
    ["ko-KR", "늘 낮으로 보기", "Mac의 시각에 관계없이 숲의 낮빛을 유지합니다.", "남반구 계절", "숲 설정"],
    ["en-US", "Always show daylight", "Keep the forest in daylight at any local time.", "Southern Hemisphere seasons", "Forest settings"],
  ]) {
    const { page } = await start(locale);
    await page.getByRole("button", { name: settings }).click();
    const sun = page.getByRole("checkbox", { name, exact: true });
    assert.equal(await page.locator(`#${await sun.getAttribute("aria-describedby")}`).textContent(), help);
    await sun.check();
    await page.keyboard.press("Escape");
    await page.click("#information");
    const storage = await page.locator("#information-about [data-t=informationWebkit]").textContent();
    assert(storage.includes(name), `${locale} lists the setting in WebKit storage`);
    assert(storage.includes(hemisphere), `${locale} lists the hemisphere setting in WebKit storage`);
    assert(storage.includes(locale === "ko-KR" ? "숲의 소리와 크기" : "Forest sounds and volume"), `${locale} lists audio preferences`);
    const notifications = await page.locator("#information-about [data-t=informationNudges]").textContent();
    assert(notifications.includes("notifications.json"), `${locale} lists the local notification settings`);
  }
}

export async function releaseNoticesShowLicenseChoiceAndStandardMit() {
  for (const locale of ["ko-KR", "en-US"]) {
    const p = await start(locale);
    const { page } = p;
    await page.click("#information");
    await page.click("#information-notices");
    const select = page.locator("#notice-entry");
    await p.ok("component choices loaded", () => select.isEnabled());
    const choose = async (name) => {
      const option = page.locator("#notice-available option").filter({ hasText: name });
      await select.selectOption(await option.getAttribute("value"));
    };
    await choose("cargo · dispatch2 ·");
    const chosen = await page.locator("#notice-license").textContent();
    assert.match(chosen, locale === "ko-KR" ? /사용 라이선스 Apache-2.0/ : /License used: Apache-2.0/);
    assert.match(chosen, /Zlib OR Apache-2.0 OR MIT/);
    assert.equal(await page.locator("#notice-missing").textContent(), "");
    await choose("cargo · objc2 ·");
    assert.equal(await page.locator("#notice-license").textContent(), "MIT");
    assert.match(await page.locator("#notice-missing").textContent(), /SPDX/);
    const texts = await page.locator("#notice-contents").textContent();
    assert.match(texts, /Copyright \(c\) <year> <copyright holders>/);
    assert.match(texts, /## Apple SDKs/);
  }
}

export async function informationReleaseLink() {
  for (const [locale, colorScheme, name, version, description, desktopPlatform] of [
    ["ko-KR", "light", "릴리스 보기", "현재 버전 0.4.2", "브라우저에서 릴리스 목록을 엽니다."],
    ["en-US", "dark", "See releases", "Running version 0.4.2", "Opens the release list in your browser."],
    ["ko-KR", "dark", "릴리스 보기", "현재 버전 0.4.2", "브라우저에서 릴리스 목록을 엽니다."],
    ["en-US", "light", "See releases", "Running version 0.4.2", "Opens the release list in your browser.", "Linux x86_64"],
  ]) {
    const p = await open({ locale, colorScheme, desktopPlatform, viewport: { width: 520, height: 650 },
      initPage: () => { window.__MOSSBAND_VERSION__ = "0.4.2"; } });
    const { page } = p;
    await recordWebLinks(page);
    const requests = [];
    page.on("request", (request) => { if (request.url().includes("github.com")) requests.push(request.url()); });
    await page.focus("#information");
    await page.keyboard.press("Enter");
    const dialog = page.locator("#information-dialog");
    const release = dialog.getByRole("link", { name, exact: true });
    assert.deepEqual(await dialog.getByText("0.4.2").allTextContents(), [version]);
    assert.equal(await release.getAttribute("aria-describedby"), "information-release-note");
    assert.equal(await dialog.locator("#information-release-note").textContent(), description);
    assert.equal(await release.isVisible(), true);
    if (desktopPlatform) {
      assert.equal(await page.locator("#app-updates").isVisible(), false);
      await page.locator("#information-close").click();
      await page.locator("#forest-settings").click();
      await page.locator("#forest-settings-dialog").waitFor({ state: "visible" });
      assert.equal(await page.locator("#update-auto").isVisible(), false);
      await page.keyboard.press("Escape");
      await page.locator("#information").click();
    }
    if (colorScheme === "dark") {
      assert.equal(await dialog.evaluate((node) => getComputedStyle(node).colorScheme), "dark");
    }
    await p.shot(`about-releases-${locale}-${colorScheme}`);
    assert.deepEqual(await page.evaluate(() => fake.webLinks), []);
    assert.deepEqual(requests, []);
    await release.focus();
    await page.keyboard.press("Enter");
    await p.ok("the native browser opener receives the release list", () => page.evaluate(() => fake.webLinks),
      ["https://github.com/petercorders/MossBand/releases"]);
    assert.deepEqual(requests, []);
  }
}
