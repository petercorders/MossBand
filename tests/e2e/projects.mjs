// Ending the warning of a repository that was moved or deleted, and taking a project off the list.
import assert from "node:assert/strict";
import { sentences } from "../../src/text.ts";
import { forest, open } from "./harness.mjs";

export async function projectsForgetEndedTerminal() {
  const p = await forest();
  const { page } = p;
  await p.run(0);
  await p.type("hello");
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await p.has("BYE");
  await p.ok("session ended", () => page.locator("#terminal-start").isVisible());
  await page.evaluate(() => { window.endedTerminal = document.querySelector("#terminal-output .xterm"); });
  await page.click("#projects");
  await page.click("[aria-label='숲 등록 해제']");
  await page.click("#unregister-agree");
  await p.ok("the project has left", () => page.locator("#setup").isVisible());
  // A backend that already released the old PTY.
  await page.evaluate(() => { delete fake.sessions.w0; });
  assert.equal(await page.evaluate(() => endedTerminal.parentElement === null), true);
  await page.click("#register");
  await p.ok("the worktree is available again", () => page.locator("#room-select option[value=w0]").count(), 1);
  await p.run(0);
  assert.deepEqual(await page.evaluate(() => fake.starts.map(({ previousId }) => previousId)), [null, null]);
}

// A newer version wrote the list: its projects are there, and what would change it is refused with the reason.
export async function projectsOfANewerVersion() {
  const p = await forest();
  const { page } = p;
  const { storage, projectsNewer } = sentences.ko.faults;
  const text = () => page.locator("#notice-text").textContent();
  await page.evaluate(() => {
    fake.warnings = [{ project: null, worktree: null, fault: { code: "projectsNewer" } }];
    fake.registerErrors = [{ code: "storage", cause: { code: "projectsNewer" } }];
    fake.unregisterErrors = [{ code: "storage", cause: { code: "projectsNewer" } }];
  });
  await page.click("#refresh");
  await p.ok("says so", text, projectsNewer);
  await p.run(0);
  await page.click("#register");
  await p.ok("answers the button too", text, `${storage} ${projectsNewer}\n${projectsNewer}`);
  await page.click("#projects");
  await page.click("[aria-label='숲 등록 해제']");
  await page.click("#unregister-agree");
  await p.ok("answers the removal", () => page.locator("#unregister-error").textContent(), `${storage} ${projectsNewer}`);
  await p.shot("projects-newer");
}

export async function projectsEventuallyReleaseMissingEndedTerminal() {
  const p = await forest();
  const { page } = p;
  await p.run(0);
  await p.type("history to keep");
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await p.has("BYE");
  await p.ok("session ended", () => page.locator("#terminal-start").isVisible());
  await page.evaluate(() => {
    window.endedTerminal = document.querySelector("#terminal-output .xterm");
    fake.retainedMissingSessions = [fake.sessions.w0.id];
    fake.missingRooms = ["w0"];
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await p.ok("room missing", () => page.locator("#room-select option[value=w0]").count(), 0);
  assert.equal(await page.evaluate(() => endedTerminal.parentElement !== null), true);
  await page.evaluate(() => {
    fake.missingRooms = [];
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await p.ok("room returned", () => page.locator("#room-select option[value=w0]").count(), 1);
  await p.has("history to keep");
  assert.equal(await page.evaluate(() => endedTerminal === document.querySelector("#terminal-output .xterm")), true);
  await page.evaluate(() => {
    fake.missingRooms = ["w0"];
    fake.retainedMissingSessions = [];
    delete fake.sessions.w0;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await p.ok("the removed worktree left the list", () => page.locator("#room-select option[value=w0]").count(), 0);
  assert.equal(await page.evaluate(() => endedTerminal.parentElement === null), true);
}

const gone = "저장소가 등록한 경로에 없습니다.";
const busy = { code: "sessionsRunning", value: "1" };
const lost = { id: "p1", name: "옛집", path: "/old/옛집", problem: { code: "repositoryMissing" }, blocked: null };

async function start(options = {}) {
  const p = await open({ reducedMotion: "reduce", ...options });
  const { page } = p;
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const text = (selector) => page.locator(selector).innerText();
  const visible = (selector) => page.locator(selector).isVisible();
  const label = () => page.evaluate(() => document.activeElement.getAttribute("aria-label") ?? document.activeElement.id);
  const calls = () => page.evaluate(() => [fake.registers, fake.unregisters]);
  const more = async (...list) => {
    await page.evaluate((list) => { fake.more = list; }, list);
    await refresh();
  };
  return Object.assign(p, { refresh, text, visible, label, calls, more });
}

// The whole way from the warning to its end, with the keyboard alone.
export async function projectsMovedAgain() {
  const p = await start();
  const { page } = p;
  assert.equal(await p.visible("#notice"), false);
  await p.more(lost);
  await p.ok("warned", () => p.visible("#notice-projects"));
  assert((await p.text("#notice-text")).includes(gone));
  await page.focus("#notice-projects");
  await page.keyboard.press("Enter");
  await p.ok("at the broken one", p.label, "옛집 다시 등록");
  assert((await p.text("#projects-list")).includes(gone) && (await p.text("#projects-list")).includes("/old/옛집"));
  // The healthy project offers no registering again.
  assert.equal(await page.locator("#projects-list button:visible").count(), 3);
  await p.shot("projects-moved");

  // Closing the picker changes nothing and keeps the place.
  await page.evaluate(() => { fake.pickCancels = true; });
  await page.keyboard.press("Enter");
  assert.equal(await p.label(), "옛집 다시 등록");
  assert.deepEqual(await p.calls(), [[], []]);
  await page.evaluate(() => { fake.pickCancels = false; gate("register"); });
  // One picker at a time, and no question over it.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.locator("#projects-list button:visible").last().press("Enter");
  assert.equal(await p.visible("#unregister-dialog"), false);
  await page.locator("[aria-label='옛집 다시 등록']").focus();
  await page.evaluate(() => fake.release["register"]());
  await p.ok("said", () => p.text("#projects-status"), "다시 등록했습니다.");
  assert.deepEqual(await p.calls(), [["p1"], []]);
  // Its button is gone, so the focus moves to the one beside it.
  await p.ok("kept the row", p.label, "옛집 등록 해제");
  await page.keyboard.press("Escape");
  await p.ok("no warning", () => p.visible("#notice"), false);
  await p.ok("focus kept", p.focus, "projects");
}

export async function projectsUnregister() {
  const p = await start();
  const { page } = p;
  await p.more(lost);
  await p.ok("warned", () => p.visible("#notice-projects"));
  await page.focus("#projects");
  await page.keyboard.press("Enter");
  await p.ok("opened", p.label, "옛집 다시 등록");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  // Enter by itself does not agree.
  await p.ok("asked", p.focus, "unregister-stay");
  assert((await p.text("#unregister-target")).includes("/old/옛집"));
  assert((await p.text("#unregister-text")).includes("바꾸거나 지우지 않습니다"));
  await p.shot("projects-question");
  await page.keyboard.press("Enter");
  await p.ok("back", p.label, "옛집 등록 해제");
  await page.keyboard.press("Enter");
  await p.ok("asked", p.focus, "unregister-stay");
  await page.keyboard.press("Escape");
  await p.ok("back after Escape", p.label, "옛집 등록 해제");
  assert.equal(await p.visible("#projects-dialog"), true);
  assert.deepEqual(await p.calls(), [[], []]);

  await page.keyboard.press("Enter");
  await p.ok("asked", p.focus, "unregister-stay");
  await page.evaluate(() => gate("unregister"));
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  // While it is under way neither Escape nor another press does anything.
  // The browser moves the focus off the disabled button a moment later.
  await page.waitForFunction(() => document.activeElement?.id !== "unregister-agree");
  await page.waitForTimeout(100);
  for (let press = 1; press <= 4; press++) await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  assert.equal(await p.visible("#unregister-dialog"), true);
  await page.evaluate(() => fake.release["unregister"]());
  await p.ok("closed", () => p.visible("#unregister-dialog"), false);
  assert.deepEqual(await p.calls(), [[], ["p1"]]);
  assert((await p.text("#projects-status")).startsWith("옛집 등록을 해제했습니다."));
  assert.equal(await page.locator("#projects-list li").count(), 1);
  await p.ok("a place left", p.focus, "projects-close");
  await page.keyboard.press("Enter");
  await p.ok("no warning", () => p.visible("#notice"), false);
  await p.ok("where it began", p.focus, "projects");
}

// Keys typed while the window is busy arrive together, before the page hears that a question was closed.
export async function projectsTypedAhead() {
  const p = await start();
  const { page } = p;
  await p.more(lost);
  await p.ok("warned", () => p.visible("#notice-projects"));
  const ahead = async (...keys) => {
    await page.evaluate(() => {
      window.heard = 0;
      document.querySelector("#unregister-dialog").addEventListener("close", () => { heard++; }, { once: true });
      setTimeout(() => { for (const end = performance.now() + 300; performance.now() < end;); });
    });
    await page.waitForTimeout(50);
    await Promise.all(keys.map((key) => page.keyboard.press(key)));
    await p.ok("heard", () => page.evaluate(() => heard), 1);
    await page.waitForTimeout(100);
  };
  await page.click("#projects");
  await p.ok("opened", p.label, "옛집 다시 등록");
  await page.keyboard.press("Tab");
  // Two questions, both given up. The next Enter must ask again and not close the list.
  await ahead("Enter", "Enter", "Enter", "Escape");
  assert.equal(await p.label(), "옛집 등록 해제");
  // Given up and moved on: the focus stays where the user took it.
  await ahead("Enter", "Escape", "Tab");
  assert.equal(await p.focus(), "projects-close");
  // WebKit does not focus a button that is clicked, and the question still leads back to it.
  await page.evaluate(() => document.querySelector("[aria-label='숲 등록 해제']").click());
  await p.ok("asked", p.focus, "unregister-stay");
  await page.keyboard.press("Escape");
  await p.ok("back at the one clicked", p.label, "숲 등록 해제");
  assert.deepEqual(await p.calls(), [[], []]);
}

// The question follows the project by its id, and the app has the last word.
export async function projectsBlocked() {
  const p = await start();
  const { page } = p;
  const reason = "실행 중인 세션이 1개 있어 등록을 해제할 수 없습니다. 터미널에서 각 세션을 끝내 주세요. 세션을 열 수 없으면 앱을 종료했다가 다시 열어 주세요.";
  await page.evaluate((reason) => { fake.blocked = reason; }, busy);
  await p.more({ ...lost, problem: null });
  await page.click("#projects");
  await p.ok("listed", () => page.locator("#projects-list li").count(), 2);
  await page.click("[aria-label='숲 등록 해제']");
  await p.ok("told why", () => p.text("#unregister-text"), reason);
  assert.equal(await page.locator("#unregister-agree").isDisabled(), true);
  await p.shot("projects-blocked");
  await page.keyboard.press("Escape");
  await p.ok("closed", () => p.visible("#unregister-dialog"), false);

  await page.click("[aria-label='옛집 등록 해제']");
  await p.ok("allowed", () => page.locator("#unregister-agree").isDisabled(), false);
  // The list turns around under the question, and a session starts in the project it is about.
  await page.focus("#unregister-agree");
  await page.evaluate((reason) => { fake.more = [{ id: "p2", name: "새집", path: "/new", problem: null, blocked: null }, { ...fake.more[0], blocked: reason }]; }, busy);
  await p.refresh();
  await p.ok("told meanwhile", () => p.text("#unregister-text"), reason);
  assert((await p.text("#unregister-target")).startsWith("옛집"));
  assert.equal(await p.focus(), "unregister-stay");

  // It ended again, but one starts between the last look and the agreement.
  await page.evaluate(() => { fake.more[1].blocked = null; });
  await p.refresh();
  await p.ok("allowed again", () => page.locator("#unregister-agree").isDisabled(), false);
  await page.evaluate((reason) => { fake.unregisterErrors.push(reason); }, busy);
  await page.click("#unregister-agree");
  await p.ok("refused", () => p.text("#unregister-error"), reason);
  assert.equal(await p.focus(), "unregister-stay");
  assert.deepEqual(await p.calls(), [[], ["p1"]]);

  // Gone from the list by other means: there is nothing left to agree to.
  await p.more({ id: "p2", name: "새집", path: "/new", problem: null, blocked: null });
  await p.ok("nothing left", () => p.text("#unregister-text"), "이미 목록에 없는 프로젝트입니다.");
  assert.equal(await page.locator("#unregister-agree").isDisabled(), true);
}

// The last project takes its panel, bubble and residents along, and the first-run card comes back.
export async function projectsLast() {
  const p = await start();
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("panel", () => p.visible("#terminal-panel"));
  await page.click("#projects");
  await page.click("[aria-label='숲 등록 해제']");
  // A slow answer leaves the focus on the button that opened the list until the button goes too.
  await page.evaluate(() => gate("snapshot"));
  await page.click("#unregister-agree");
  await p.ok("closed", () => p.visible("#projects-dialog"), false);
  await p.ok("back for now", p.focus, "projects");
  // The close event comes a moment after the dialog is gone, and would move the focus itself.
  await page.waitForTimeout(150);
  await page.evaluate(() => fake.release["snapshot"]());
  assert.equal(await p.visible("#terminal-panel"), false);
  await p.ok("card", () => p.visible("#setup"));
  assert.equal(await p.visible("#projects"), false);
  assert.equal(await p.visible("#robot-bubble"), false);
  // The button that opened the list is gone as well.
  await p.ok("focus moved", p.focus, "register");
}

// An answer that was taken before the project left the list must not put it back.
export async function projectsStaleAnswer() {
  const p = await start();
  const { page } = p;
  await p.more(lost);
  await p.ok("warned", () => p.visible("#notice-projects"));
  await page.evaluate(() => {
    window.late = [];
    const real = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const answer = await real(cmd, args);
      if (cmd === "office_snapshot") await new Promise((ok) => window.late.push(ok));
      return answer;
    };
  });
  await page.click("#projects");
  await p.ok("taken before", () => page.evaluate(() => late.length), 1);
  await page.click("[aria-label='옛집 등록 해제']");
  await page.click("#unregister-agree");
  await p.ok("left", () => page.locator("#projects-list li").count(), 1);
  await page.evaluate(() => late[0]());
  await p.ok("asked again", () => page.evaluate(() => late.length), 2);
  assert.equal(await page.locator("#projects-list li").count(), 1);
}

// Another repository was chosen, and the old entry had a reason to stay.
export async function projectsReplacedKept() {
  const p = await start();
  const { page } = p;
  await p.more(lost);
  await p.ok("warned", () => p.visible("#notice-projects"));
  await page.click("#notice-projects");
  await page.evaluate(() => { fake.pickedOther = fake.keepsOld = true; });
  await page.focus("[aria-label='옛집 다시 등록']");
  await page.keyboard.press("Enter");
  await p.ok("said", async () => (await p.text("#projects-status")).includes("이전 항목은 남아 있습니다"));
  // The new row beside it does not take the focus away.
  assert.equal(await page.locator("#projects-list li").count(), 3);
  assert.equal(await p.label(), "옛집 다시 등록");
  // The warning ends by itself, as when a disk is connected again, while the focus is on its button.
  await page.click("#projects-close");
  await p.ok("back", p.focus, "notice-projects");
  await p.more({ ...lost, problem: null });
  await p.ok("no warning", () => p.visible("#notice"), false);
  assert.equal(await p.focus(), "projects");
}

// The entry that was replaced is named, and a failure is told even when the list is closed by then.
export async function projectsReplaced() {
  const p = await start();
  const { page } = p;
  await p.more(lost);
  await p.ok("warned", () => p.visible("#notice-projects"));
  await page.click("#notice-projects");
  await page.evaluate(() => { fake.registerErrors.push({ code: "notGitFolder" }); gate("register"); });
  await page.click("[aria-label='옛집 다시 등록']");
  await page.keyboard.press("Escape");
  await p.ok("closed", () => p.visible("#projects-dialog"), false);
  await page.evaluate(() => fake.release["register"]());
  await p.ok("told outside", async () => (await p.text("#notice-text")).includes("Git 작업 폴더를 확인해 주세요."));
  await page.click("#notice-projects");
  await page.evaluate(() => { fake.pickedOther = true; });
  await page.click("[aria-label='옛집 다시 등록']");
  await p.ok("named", async () => (await p.text("#projects-status")).includes("이전 옛집 항목은 목록에서 뺐습니다"));
  await page.click("#projects-close");
  await p.ok("the old failure is gone", () => p.visible("#notice"), false);
}

export async function projectsNarrow() {
  for (const [width, height] of [[720, 560], [1280, 840]]) {
    const p = await start({ viewport: { width, height } });
    const { page } = p;
    await p.more(...Array.from({ length: 9 }, (_, i) => ({ ...lost, id: "q" + i, path: "/old/" + "아주긴폴더이름".repeat(9) + i })));
    await p.ok("warned", () => p.visible("#notice-projects"));
    await p.shot(`projects-notice-${width}`);
    await page.click("#projects");
    await p.ok("listed", () => page.locator("#projects-list li").count(), 10);
    const { barBoxes, ...layout } = await page.evaluate(() => {
      const box = document.querySelector("#projects-dialog").getBoundingClientRect();
      const close = document.querySelector("#projects-close").getBoundingClientRect();
      const bar = [...document.querySelectorAll(".topbar button")].map((one) => one.getBoundingClientRect());
      return {
        barBoxes: bar.map((one) => [one.left, one.right, one.height]),
        inside: box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth,
        close: close.bottom <= box.bottom,
        sideways: document.querySelector("#projects-list").scrollWidth > document.querySelector("#projects-list").clientWidth,
        bar: bar.every((one, i) => one.right <= innerWidth && one.height <= 34 && (!i || one.left >= bar[i - 1].right)),
        small: [...document.querySelectorAll("#projects-dialog button, #notice-projects")].filter((one) => one.offsetParent && one.offsetHeight < 28).length,
      };
    });
    console.log("DIAG PROJECTS", barBoxes);
    assert.deepEqual(layout, { inside: true, close: true, sideways: false, bar: true, small: 0 }, `${width}`);
    await p.shot(`projects-${width}`);
    await page.locator("#projects-list button:visible").last().click();
    await p.shot(`projects-question-${width}`);
  }
}
