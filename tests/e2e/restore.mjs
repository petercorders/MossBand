// A damaged project list: what is said, what is shown before it is restored, and what is left alone.
import assert from "node:assert/strict";
import { sentences } from "../../src/text.ts";
import { open } from "./harness.mjs";

const ko = sentences.ko;
const saved = Date.UTC(2026, 11, 20, 6, 4);
const project = (name) => ({ name, path: `/work/${name}` });
const damaged = (stamp = "s1", projects = [project("숲"), project("옛집")], skipped = 0) =>
  ({ stamp, skipped, backup: projects && { saved, projects } });

async function start(damage, options = {}) {
  const p = await open({ reducedMotion: "reduce", timezoneId: "Asia/Seoul", damage, ...options });
  const { page } = p;
  p.text = (selector) => page.locator(selector).innerText();
  p.visible = (selector) => page.locator(selector).isVisible();
  p.names = () => page.$$eval("#restore-list li strong", (all) => all.map((one) => one.textContent));
  p.restores = () => page.evaluate(() => fake.restores);
  // The page asks by itself every few seconds. This is that, now.
  p.refresh = async () => {
    const before = await page.evaluate(() => fake.snapshots + fake.damages);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await p.ok("asked", () => page.evaluate((before) => fake.snapshots + fake.damages > before, before));
  };
  return p;
}

// From the start of the app to a forest, with the keyboard alone and without another start.
export async function restoreWithKeyboard() {
  const p = await start(damaged());
  const { page } = p;
  const said = await p.text("#notice-text");
  assert.equal(said, `${ko.faults.projectsDamaged} ${ko.details}: EOF while parsing\n${ko.restoreOffered}`);
  assert.equal(await p.visible("#setup"), false);
  assert.equal(await p.visible(".resident"), false);
  await p.shot("restore-notice");
  await page.focus("#notice-restore");
  await page.keyboard.press("Enter");
  await p.ok("asked", p.focus, "restore-stay");
  assert.equal(await p.text("#restore-saved"), "2026년 12월 20일 오후 3:04에 저장한 목록 · 프로젝트 2개");
  assert.deepEqual(await p.names(), ["숲", "옛집"]);
  assert((await p.text("#restore-list")).includes("/work/옛집"));
  assert.equal(await p.visible("#restore-skipped"), false);
  await p.shot("restore-question");
  // Neither Enter by itself nor Escape restores anything.
  await page.keyboard.press("Enter");
  await p.ok("given up", p.focus, "notice-restore");
  await page.keyboard.press("Enter");
  await p.ok("asked again", p.focus, "restore-stay");
  await page.keyboard.press("Escape");
  await p.ok("given up again", p.focus, "notice-restore");
  assert.deepEqual(await p.restores(), []);

  await page.keyboard.press("Enter");
  await p.ok("asked", p.focus, "restore-stay");
  await page.evaluate(() => {
    gate("restore");
    fake.more = [{ id: "p1", name: "옛집", path: "/work/옛집", problem: { code: "repositoryMissing" }, blocked: null }];
  });
  await page.keyboard.press("Shift+Tab");
  assert.equal(await p.focus(), "restore-agree");
  await page.keyboard.press("Enter");
  await p.ok("under way", () => p.text("#restore-status"), ko.restoring);
  // The browser takes the focus from a button that is off a moment later.
  await page.waitForFunction(() => document.activeElement?.id !== "restore-agree");
  await page.waitForTimeout(100);
  for (let press = 1; press <= 4; press++) await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  // Before Enter, which would open the question again.
  assert.equal(await p.visible("#restore-dialog"), true);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  assert.equal(await p.visible("#restore-dialog"), true);
  await page.evaluate(() => fake.release["restore"]());
  await p.ok("closed", () => p.visible("#restore-dialog"), false);
  await p.ok("the forest", () => page.locator("#room-select option").count(), 12);
  assert.deepEqual(await p.restores(), ["s1"]);
  // The answer comes from Git, and the project whose folder is gone does not hide the others.
  assert.equal(await page.evaluate(() => fake.fresh[0]), true);
  await p.ok("said", async () => (await p.text("#notice-text")).split("\n"),
    [ko.restored("/app/projects-damaged-x/projects.json"), `옛집 · ${ko.faults.repositoryMissing}`]);
  assert.equal(await p.visible("#notice-restore"), false);
  assert.equal(await p.visible("#notice-projects"), true);
  // Pressing once more must not do anything else.
  assert.equal(await p.focus(), "map");
  await p.shot("restore-done");
}

// The list on the screen is the one that is agreed to, and another one takes another press.
export async function restoreChangedMeanwhile() {
  const p = await start(damaged());
  const { page } = p;
  await page.click("#notice-restore");
  await p.ok("asked", p.focus, "restore-stay");
  await page.evaluate((other) => damageList(other), damaged("s2", [project("새 목록")], 1));
  await p.refresh();
  await page.waitForTimeout(200);
  assert.deepEqual(await p.names(), ["숲", "옛집"]);
  await page.click("#restore-agree");
  await p.ok("refused", () => p.text("#restore-status"), ko.faults.projectsChanged);
  assert.deepEqual(await p.names(), ["새 목록"]);
  assert.equal(await p.visible("#restore-skipped"), true);
  assert.equal(await p.text("#restore-skipped"), ko.restoreSkipped(1));
  assert.equal(await p.focus(), "restore-stay");
  assert.deepEqual(await p.restores(), ["s1"]);

  // No room on the disk: the reason, and the same list to try again.
  await page.evaluate(() => fake.restoreErrors.push({ code: "storage", detail: "No space left on device" }));
  await page.click("#restore-agree");
  await p.ok("failed", () => p.text("#restore-status"), `${ko.faults.storage} ${ko.details}: No space left on device`);
  assert.deepEqual(await p.names(), ["새 목록"]);

  // Somebody mended the file. It is not replaced, and the forest is there behind the question.
  await page.evaluate(() => damageList(null));
  await page.click("#restore-agree");
  await p.ok("not needed", () => p.text("#restore-status"), `${ko.faults.projectsChanged} ${ko.restoreNothing}`);
  assert.equal(await page.locator("#restore-agree").isDisabled(), true);
  assert.equal(await p.visible("#restore-list"), false);
  assert.deepEqual(await p.restores(), ["s1", "s2", "s2"]);
  await page.keyboard.press("Escape");
  await p.ok("closed", () => p.visible("#restore-dialog"), false);
  assert.equal(await page.locator("#room-select option").count(), 12);
  assert.equal(await p.visible("#notice"), false);
  await p.ok("in the forest", p.focus, "map");
}

export async function restoreWithoutBackup() {
  for (const [skipped, said] of [[0, ko.restoreNone], [2, ko.restoreUnusable(2)]]) {
    const p = await start(damaged("s1", null, skipped));
    assert.equal((await p.text("#notice-text")).split("\n")[1], said);
    assert.equal(await p.visible("#notice-restore"), false);
    await p.shot(`restore-none-${skipped}`);
  }
}

// A list of a later version and one that cannot be read right now are no damage.
export async function restoreNotOffered() {
  for (const running of [false, true]) {
    const p = await start(running ? undefined : damaged());
    const { page } = p;
    for (const [code, said] of [["projectsNewer", ko.faults.projectsNewer], ["projectsUnreadable", `${ko.faults.projectsUnreadable} ${ko.tryRefresh}`]]) {
      await page.evaluate((damage) => damageList(damage), damaged());
      await p.refresh();
      await p.ok("offered", () => p.visible("#notice-restore"));
      await page.focus("#notice-restore");
      const asked = await page.evaluate((code) => { fake.lost = { code }; return fake.damages; }, code);
      // Not the refresh button: a click would take the focus along.
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await p.ok(code, () => p.text("#notice-text"), said);
      assert.equal(await p.visible("#notice-restore"), false);
      assert.equal(await page.evaluate(() => fake.damages), asked);
      await p.ok("focus", p.focus, running ? "projects" : "register");
    }
  }
}

// An answer about the damaged list that is still on its way must not bring the offer back.
export async function restoreLateAnswer() {
  const p = await start(damaged());
  const { page } = p;
  await page.click("#notice-restore");
  await page.evaluate(() => { gate("damage"); window.late = fake.release["damage"]; });
  await p.refresh();
  await page.click("#restore-agree");
  await p.ok("restored", () => p.visible("#restore-dialog"), false);
  assert.equal(await p.visible("#notice-restore"), false);
  assert.equal(await p.text("#notice-text"), ko.restored("/app/projects-damaged-x/projects.json"));
  await page.evaluate(() => late());
  await page.waitForTimeout(150);
  assert.equal(await p.visible("#notice-restore"), false);
  await p.ok("the forest", () => page.locator("#room-select option").count(), 12);
  assert.equal(await p.visible("#notice-restore"), false);
  assert.equal(await p.text("#notice-text"), ko.restored("/app/projects-damaged-x/projects.json"));
}

// The app was running when the list was damaged: its residents stay in sight.
export async function restoreWhileRunning() {
  const p = await start();
  const { page } = p;
  await page.evaluate((damage) => damageList(damage), damaged());
  await p.refresh();
  await p.ok("offered", () => p.visible("#notice-restore"));
  assert.equal(await page.locator("#room-select option").count(), 12);
  await page.click("#notice-restore");
  await page.click("#restore-agree");
  await p.ok("restored", () => p.text("#notice-text"), ko.restored("/app/projects-damaged-x/projects.json"));
  await p.ok("connected", () => p.text("#connection"), ko.workspaceReady);
}

export async function restoreNarrow() {
  const long = "아주긴폴더이름".repeat(9);
  const many = Array.from({ length: 30 }, (_, i) => ({ name: `project ${i}`, path: `/old/${long}/${i}` }));
  for (const locale of ["ko-KR", "en-US"]) {
    const p = await start(damaged("s1", many, 2), { viewport: { width: 720, height: 560 }, locale });
    const { page } = p;
    for (const large of [false, true]) {
      if (large) await page.click("#large-text");
      const name = `${locale.slice(0, 2)}${large ? "-large" : ""}`;
      await p.shot(`restore-notice-720-${name}`);
      const button = await page.locator("#notice-restore").boundingBox();
      const notice = await page.locator("#notice").boundingBox();
      assert(button.height >= 28 && button.y >= notice.y && button.y + button.height <= notice.y + notice.height, `${name}: the button is in sight`);
      await page.focus("#notice-restore");
      await page.keyboard.press("Enter");
      await p.ok("asked", p.focus, "restore-stay");
      const layout = await page.evaluate(() => {
        const at = (id) => document.getElementById(id).getBoundingClientRect();
        const box = at("restore-dialog");
        const list = document.getElementById("restore-list");
        return {
          inside: box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth,
          buttons: at("restore-agree").bottom <= box.bottom && at("restore-stay").bottom <= box.bottom && at("restore-stay").height >= 28,
          list: list.clientHeight >= 80 && list.scrollHeight > list.clientHeight && list.scrollWidth <= list.clientWidth,
        };
      });
      assert.deepEqual(layout, { inside: true, buttons: true, list: true }, name);
      await p.shot(`restore-720-${name}`);
      // The end of the list can be read without a mouse.
      await page.focus("#restore-list");
      await page.keyboard.press("End");
      await p.ok("the end", () => page.evaluate(() => {
        const list = document.getElementById("restore-list");
        return list.scrollTop + list.clientHeight >= list.scrollHeight - 2;
      }));
      if (locale === "en-US") {
        const words = await page.locator("#restore-dialog").innerText();
        assert.equal(words.replaceAll(long, "").match(/[\uac00-\ud7a3]/), null);
        assert((await p.text("#restore-saved")).startsWith("List saved December 20, 2026"));
      }
      await page.keyboard.press("Escape");
      await p.ok("closed", p.focus, "notice-restore");
    }
  }
}

export async function restoreMissingList() {
  const p = await start({ ...damaged(), missing: true });
  const { page } = p;
  await p.ok("noticed a missing list", () => p.text("#notice-text"), `${ko.faults.projectsMissing}\n${ko.restoreOffered}`);
  assert.equal(await p.visible("#setup"), false);
  await page.click("#notice-restore");
  await p.ok("described restoring without an original", () => p.text("#restore-text"), ko.restoreMissingText);
  await page.click("#restore-agree");
  await p.ok("back to the forest", () => p.text("#notice-text"), ko.restoredMissing);
}
