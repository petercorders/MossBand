// Quitting asks once, says what would end, and ends nothing the user has not agreed to.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const running = (id) => ({ id, state: "running", waiting: false });
const asking = (id) => ({ id, state: "running", waiting: true });

async function start(options) {
  const p = await open(options);
  const { page } = p;
  return Object.assign(p, {
    sessions: (all) => page.evaluate((all) => { fake.ending = all; }, all),
    quit: () => page.evaluate(() => requestClose()),
    asked: () => page.locator("#quit-dialog").isVisible(),
    text: () => page.locator("#quit-text").innerText(),
    closed: () => page.evaluate(() => fake.closed),
    agreed: () => page.evaluate(() => fake.agreed),
    settle: () => page.waitForTimeout(300),
  });
}

export async function quitNothingRunning() {
  const p = await start();
  // The listener is there without the editor ever being opened, and there is only one.
  assert.equal(await p.quit(), 1);
  await p.ok("closed", p.closed, 1);
  assert.equal(await p.asked(), false);
}

export async function quitStay() {
  const p = await start();
  await p.sessions([running(1), running(2), running(3), asking(4)]);
  await p.page.focus("#room-select");
  await p.quit();
  await p.ok("asked", p.asked);
  assert.equal(await p.text(), "주민 3명의 세션이 실행 중입니다. 주민 1명이 답을 기다립니다.\n종료하면 세션 4개가 모두 끝납니다. 저장한 파일은 그대로 남습니다.");
  assert.equal(await p.focus(), "quit-stay");
  await p.shot("quit-1-ask");
  // Asking again while it asks neither closes nor stacks a second question.
  await p.quit();
  await p.settle();
  assert.equal(await p.closed(), 0);
  await p.page.keyboard.press("Enter");
  await p.ok("dismissed", p.asked, false);
  assert.equal(await p.focus(), "room-select");
  await p.quit();
  await p.ok("asked again", p.asked);
  await p.page.keyboard.press("Escape");
  await p.ok("escaped", p.asked, false);
  await p.settle();
  assert.equal(await p.closed(), 0);
  assert.equal(await p.agreed(), null);
  // Nothing keeps asking about sessions after the dialog is gone.
  const checks = await p.page.evaluate(() => fake.checks);
  await p.page.waitForTimeout(1500);
  assert.equal(await p.page.evaluate(() => fake.checks), checks);
}

// A request right after the answer, before the browser reports the dialog closed, asks again.
export async function quitAgain() {
  const p = await start();
  await p.sessions([running(1)]);
  for (const how of ["button", "escape"]) {
    await p.quit();
    await p.ok("asked", p.asked);
    const early = await p.page.evaluate(async (how) => {
      const dialog = document.getElementById("quit-dialog");
      let reported = false;
      dialog.addEventListener("close", () => { reported = true; }, { once: true });
      if (how === "button") document.getElementById("quit-stay").click(); else dialog.requestClose();
      for (let i = 0; i < 30; i++) await null;
      requestClose();
      return !reported;
    }, how);
    assert(early, "the request came before the close event");
    await p.settle();
    assert.equal(await p.asked(), true, how);
    await p.page.click("#quit-stay");
    await p.ok("dismissed", p.asked, false);
  }
}

export async function quitAgree() {
  const p = await start();
  await p.sessions([running(7), { id: 9, state: "unknown", waiting: false }]);
  await p.quit();
  await p.ok("asked", p.asked);
  assert.match(await p.text(), /1명의 세션은 상태를 확인할 수 없습니다/);
  // Asked twice, it is still one question and closes the window once.
  await p.quit();
  await p.settle();
  await p.page.keyboard.press("Shift+Tab");
  assert.equal(await p.focus(), "quit-agree");
  await p.page.keyboard.press("Enter");
  await p.ok("closed", p.closed, 1);
  await p.settle();
  assert.equal(await p.closed(), 1);
  assert.deepEqual(await p.agreed(), [7, 9]);
}

export async function quitChanges() {
  const p = await start();
  await p.sessions([running(1), running(2)]);
  await p.quit();
  await p.ok("asked", p.asked);
  await p.sessions([asking(2)]);
  await p.ok("one ended", async () => (await p.text()).startsWith("주민 1명이 답을 기다립니다."));
  // Another one starts right before the click: it is shown first and not ended.
  await p.page.evaluate(() => { fake.holdEnding = new Promise((ok) => { window.release = ok; }); });
  await p.page.waitForTimeout(1200);
  await p.sessions([asking(2), running(3)]);
  await p.page.click("#quit-agree");
  await p.settle();
  assert.equal(await p.closed(), 0);
  await p.page.evaluate(() => { fake.holdEnding = null; release(); });
  await p.ok("new one", async () => (await p.text()).includes("세션 2개가 모두 끝납니다"));
  assert.equal(await p.asked(), true);
  await p.sessions([]);
  await p.ok("all ended", async () => (await p.text()).startsWith("실행 중이던 세션이 모두 끝났습니다."));
  assert.equal(await p.closed(), 0, "it does not quit by itself");
  assert.equal(await p.page.locator("#quit-agree").innerText(), "종료");
  await p.page.click("#quit-agree");
  await p.ok("closed", p.closed, 1);
}

export async function quitUnreadable() {
  const p = await start();
  await p.page.evaluate(() => { fake.unreadable = true; });
  await p.quit();
  await p.ok("asked", p.asked);
  assert.match(await p.text(), /세션 상태를 확인할 수 없습니다/);
  assert.equal(await p.closed(), 0);
  await p.page.click("#quit-agree");
  await p.ok("closed", p.closed, 1);
}

export async function quitUnsaved() {
  const p = await start();
  const { page } = p;
  const prompt = () => page.locator("#editor-prompt-text").isVisible();
  const content = () => page.locator(".cm-content").innerText();
  await p.sessions([running(1)]);
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await page.click("#terminal-files");
  await page.click(".editor-entry.file");
  await page.locator(".cm-content").click();
  await page.keyboard.type("draft ");
  // The app hears of the change once, so that Quit from the Dock asks too.
  const unsaved = () => page.evaluate(() => fake.unsaved);
  await p.ok("reported", unsaved, ["p0"]);
  assert.equal(await p.quit(), 1);
  await p.ok("file first", prompt);
  assert.equal(await p.asked(), false);
  await p.quit();
  await p.settle();
  assert.equal(await p.asked(), false);
  await page.keyboard.press("Escape");
  await p.settle();
  assert.deepEqual([await prompt(), await p.asked(), await p.closed()], [false, false, 0]);
  // Dropping the change and then staying leaves the file open as it was.
  await p.quit();
  await p.ok("file again", prompt);
  await page.click("#editor-discard");
  await p.ok("then sessions", p.asked);
  await p.shot("quit-2-after-file");
  await page.keyboard.press("Enter");
  await p.ok("stayed", p.asked, false);
  assert.match(await content(), /draft/);
  await page.locator(".cm-content").click();
  await page.keyboard.type("more ");
  assert.match(await content(), /more/);
  await p.quit();
  await p.ok("file once more", prompt);
  await page.click("#editor-prompt-save");
  await p.ok("sessions once more", p.asked);
  const saved = await page.evaluate(() => fake.saved);
  assert.equal(saved.length, 1);
  assert.deepEqual(await unsaved(), ["p0", null]);
  assert(saved[0].includes("draft") && saved[0].includes("more"), saved[0]);
  await page.click("#quit-agree");
  await p.ok("closed", p.closed, 1);
}

// A browser closes a dialog on a repeated Escape whatever its cancel listener says.
export async function quitEditorEscape() {
  const p = await start();
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await page.click("#terminal-files");
  await page.click(".editor-entry.file");
  await page.locator(".cm-content").click();
  await page.keyboard.type("draft ");
  // WebKit ends a Korean composition with an Escape that only its key code tells apart.
  await page.locator(".cm-content").dispatchEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true });
  await p.settle();
  assert.equal(await page.locator("#editor-prompt-text").isVisible(), false, "Escape of a composition");
  for (let press = 1; press <= 6; press++) {
    await page.keyboard.press("Escape");
    await p.settle();
    assert.deepEqual(
      [await page.locator("dialog.editor").isVisible(), await page.locator("#editor-prompt-text").isVisible()],
      [true, press % 2 === 1], `Escape ${press}`);
  }
  assert.match(await page.locator(".cm-content").innerText(), /draft/);
  // While a save is on its way there is nothing to ask, and the editor still has to stay.
  await page.evaluate(() => { fake.holdSave = new Promise(() => {}); });
  await page.click("#editor-save");
  // The button turns off and the browser moves the focus a moment later. Pressing before that
  // would reach the editor's listener through the button and prove nothing.
  await page.waitForFunction(() => document.querySelector("#editor-save").disabled && document.activeElement?.id !== "editor-save");
  for (let press = 1; press <= 3; press++) await page.keyboard.press("Escape");
  await p.settle();
  assert.equal(await page.locator("dialog.editor").isVisible(), true, "Escape while saving");
}

// Holds the answer to the agreement, so that the user can act while it is on its way.
async function agreeLate(p) {
  await p.page.evaluate(() => { fake.holdApprove = new Promise((ok) => { window.answer = () => { fake.holdApprove = null; ok(); }; }); });
  await p.page.click("#quit-agree");
}

// A new session really starts: the backend does not refuse it.
async function startsSession(p) {
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; });
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await page.click("#terminal-start");
  await p.ok("started", () => page.locator("#terminal-status").innerText(), "Codex 프로세스 실행 중 · 패널을 닫아도 세션은 유지됩니다.");
}

// Once the agreement is on its way, staying would leave an app that had agreed to quit.
export async function quitLateStay() {
  // Command-period and the like ask to close without a key the page sees.
  for (const how of ["button", "escape", "escape twice", "cancel", "cancel twice", "closed"]) {
    const p = await start();
    await p.sessions([running(1)]);
    await p.quit();
    await p.ok("asked", p.asked);
    await agreeLate(p);
    for (const id of ["#quit-stay", "#quit-agree"]) assert.equal(await p.page.locator(id).isDisabled(), true, id);
    await p.page.evaluate(() => {
      window.closes = 0;
      document.getElementById("quit-dialog").addEventListener("close", () => closes++);
    });
    if (how === "button") await p.page.click("#quit-stay", { force: true });
    // The disabled buttons drop the focus at a time of the browser's choosing. On the dialog, the
    // Escape reaches its key listener; the cancels below take the other way.
    if (how.startsWith("escape")) await p.page.locator("#quit-dialog").focus();
    if (how !== "button") for (let i = how.endsWith("twice") ? 2 : 1; i; i--) {
      if (how === "closed") await p.page.evaluate(() => document.getElementById("quit-dialog").close());
      else if (how.startsWith("escape")) await p.page.keyboard.press("Escape");
      else await p.page.evaluate(() => document.getElementById("quit-dialog").requestClose());
    }
    await p.quit();
    await p.settle();
    assert.equal(await p.closed(), 0, how);
    if (how === "closed") {
      // The native close event is delivered on a browser frame, even though close() returned.
      await p.page.waitForFunction(() => closes > 0);
    }
    // A browser closes a dialog on a second Escape; it comes back, so nothing can be edited meanwhile.
    assert.equal(await p.asked(), true, how);
    if (how !== "cancel twice" && how !== "closed") assert.equal(await p.page.evaluate(() => closes), 0, `the question never left: ${how}`);
    await p.page.evaluate(() => answer());
    await p.ok(`closed after ${how}`, p.closed, 1);
    assert.equal(await p.asked(), false, how);
  }
}

// A late refusal leaves the question open, and staying then works as before.
export async function quitLateRefusal() {
  for (const how of ["stay", "escape twice", "closed as the answer comes"]) {
    const p = await start();
    await p.sessions([running(1)]);
    await p.quit();
    await p.ok("asked", p.asked);
    await agreeLate(p);
    if (how === "escape twice") for (let i = 0; i < 2; i++) await p.page.keyboard.press("Escape");
    await p.sessions([running(1), running(3)]);
    // The browser reports a closed dialog late, so the refusal can arrive first.
    await p.page.evaluate((how) => {
      if (how === "closed as the answer comes") document.getElementById("quit-dialog").close();
      answer();
    }, how);
    await p.ok("new one", async () => (await p.text()).includes("세션 2개가 모두 끝납니다"));
    await p.ok("still asked", p.asked);
    await p.page.click("#quit-stay");
    await p.ok("stayed", p.asked, false);
    await startsSession(p);
    await p.quit();
    await p.ok("asked again", p.asked);
    assert.equal(await p.closed(), 0, how);
  }
}

// A window that stays after the agreement takes it back.
export async function quitCloseFails() {
  for (const sessions of [[running(1)], []]) {
    const p = await start();
    await p.sessions(sessions);
    await p.page.evaluate(() => { fake.destroyFails = true; gate("destroy"); });
    await p.quit();
    if (sessions.length) {
      await p.ok("asked", p.asked);
      await p.page.click("#quit-agree");
    }
    await p.ok("close pending", () => p.page.evaluate(() => fake.destroyRequests), 1);
    await p.quit();
    assert.equal(await p.page.evaluate(() => fake.destroyRequests), 1);
    await p.page.evaluate(() => fake.release.destroy());
    await p.ok("told", async () => (await p.page.locator("#notice").innerText()).includes("창을 닫지 못했습니다"));
    await p.ok("taken back", () => p.page.evaluate(() => fake.shuttingDown), false);
    await startsSession(p);
    await p.sessions([running(2)]);
    await p.page.evaluate(() => { fake.destroyFails = false; });
    await p.quit();
    await p.ok("asked again", p.asked);
    assert.equal(await p.closed(), 0);
    await p.page.click("#quit-agree");
    await p.ok("closed", p.closed, 1);
  }
}

export async function quitNarrow() {
  const p = await start({ viewport: { width: 720, height: 560 } });
  await p.sessions([running(1), asking(2), { id: 3, state: "unknown", waiting: false }]);
  await p.quit();
  await p.ok("asked", p.asked);
  const box = await p.page.locator("#quit-dialog").boundingBox();
  assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 720 && box.y + box.height <= 560, JSON.stringify(box));
  for (const id of ["#quit-agree", "#quit-stay"]) assert((await p.page.locator(id).boundingBox()).height >= 24);
  await p.shot("quit-3-narrow");
}

export async function quitAgainAfterTheFirstRequestExpired() {
  const p = await start();
  await p.sessions([running(1)]);
  await p.quit();
  await p.ok("asked the first time", p.asked);
  await p.page.evaluate(() => expireQuit());
  await p.ok("the expired question closed", p.asked, false);
  await p.ok("the old request cleared", () => p.page.evaluate(() => !fake.quitExpired));
  assert.equal(await p.closed(), 0);
  await p.quit();
  await p.ok("asked again", p.asked);
  await p.page.click("#quit-agree");
  await p.ok("the new request ended the app", p.closed, 1);
}

export async function quitExpiredDuringSessionLookup() {
  const p = await start();
  await p.sessions([running(1)]);
  await p.page.evaluate(() => { gate("quitCheck"); fake.holdEnding = fake.held.quitCheck; });
  await p.quit();
  await p.ok("looking up sessions", () => p.page.evaluate(() => fake.checks), 1);
  await p.page.evaluate(() => { expireQuit(); fake.release.quitCheck(); });
  await p.ok("cleared the old request", () => p.page.evaluate(() => !fake.quitExpired));
  assert.equal(await p.asked(), false);
  assert.equal(await p.closed(), 0);
}
