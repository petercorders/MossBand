// Agents that other apps started are residents to look at. There is no session to open for them.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";
import { sentences } from "../../src/text.ts";

const id = (name) => "outside." + name;
const sign = (page, name) => page.locator(`.worksite[data-desk="${id(name)}"]`);
const resident = (page, name) => page.locator(`.resident[data-desk="${id(name)}"]`);
const agent = (name, folder, tool = "codex", minutes = 0) => ({ id: name, agent: tool, folder, minutes });
const inApp = agent("11-5", "/x/0/src", "claude-code", 192);
const recipes = agent("12-5", "/work/recipes", "codex", 7);

async function forest(locale, outside, options) {
  const p = await open({ locale, names: ["Oak Grove"], outside, reducedMotion: "reduce", viewport: { width: 1200, height: 840 }, ...options });
  const t = sentences[locale === "ko-KR" ? "ko" : "en"].outside;
  const { page } = p;
  const present = (count) => p.ok(`${count} residents from outside`, () => page.locator('.resident[data-desk^="outside."]').count(), count);
  const calls = () => page.evaluate(() => fake.outsideCalls);
  // The next question of the running clock, or the one of a window that is seen again.
  const asked = async (before) => p.ok("asked again", async () => await calls() > before);
  const seenAgain = () => page.evaluate(() => {
    hiddenNow = true;
    document.dispatchEvent(new Event("visibilitychange"));
    hiddenNow = false;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const run = (agents) => page.evaluate((agents) => { runOutside(agents); }, agents);
  // Whoever is chosen from the list is in view.
  const choose = async (name) => {
    await page.selectOption("#room-select", id(name));
    await sign(page, name).click();
    await p.ok("the bubble is open", () => page.locator("#robot-bubble").isVisible());
  };
  const viewOnly = async () => {
    assert.equal(await page.locator("#robot-open").isVisible(), false);
    assert.equal(await page.locator("#robot-lower").isVisible(), false);
    assert.equal(await page.locator("#terminal-panel").isVisible(), false);
    assert.equal(await page.locator("#add-desk").isVisible(), false);
  };
  return Object.assign(p, { t, present, calls, asked, seenAgain, run, choose, viewOnly });
}

const text = (page, selector) => page.locator(selector).textContent();
const signMark = (page, name) => sign(page, name).locator(".desk-label").getAttribute("data-outside");
const signName = (page, name) => sign(page, name).locator(".desk-label > :last-child").textContent();
const site = (page, name) => sign(page, name).evaluate((node) => node.style.left);

async function shown(locale) {
  const p = await forest(locale, [inApp, recipes]);
  const { page, t } = p;
  const ko = locale === "ko-KR";
  await p.present(2);
  assert.equal(t.mark, ko ? "밖에서 실행 중" : "Running elsewhere");
  assert.equal((await text(page, "#counts")).endsWith(ko ? "연결 세션 1개 · 밖에서 실행 중 2개" : "1 session · 2 running elsewhere"), true);

  await p.choose("11-5");
  assert.equal(await signMark(page, "11-5"), t.mark);
  assert.equal(await signName(page, "11-5"), "Claude Code");
  assert.equal(await text(page, "#robot-title"), "Oak Grove · Claude Code");
  assert.equal(await text(page, "#robot-place"), "0/src");
  assert.equal(await text(page, "#robot-status"), `Claude Code · ${t.mark}`);
  assert.equal(await text(page, "#robot-task-label"), ko ? "3시간 12분째 실행 중" : "Running for 3 hr 12 min");
  assert.equal(await text(page, "#robot-task-text"), t.note);
  assert.equal(await page.locator("#robot-bubble button:visible").count(), 0, "its folder is registered");
  await p.viewOnly();
  assert.equal(await page.locator('.worksite[data-desk="w0"] .desk-label').getAttribute("data-outside"), null);

  await page.keyboard.press("Escape");
  await p.choose("12-5");
  assert.equal(await signName(page, "12-5"), "recipes");
  assert.equal(await text(page, "#robot-title"), "recipes");
  assert.equal(await text(page, "#robot-place"), "work/recipes");
  assert.equal(await text(page, "#robot-task-label"), ko ? "7분째 실행 중" : "Running for 7 min");
  assert.deepEqual(await page.locator("#robot-bubble button:visible").allTextContents(), [ko ? "이 폴더 추가" : "Add this folder"]);
  await p.viewOnly();
  // Neither their activity nor the way to end them is claimed anywhere.
  assert.equal(await page.locator("#attention").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fake.log.filter((cmd) => cmd !== "terminal_attach")), []);
  assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes("recipes")), false);

  await page.click("#search-worktrees");
  await page.fill("#search-query", ko ? "밖에서 codex" : "elsewhere codex");
  await p.ok("search finds it", () => page.locator("#search-results [role=option]").allTextContents(), [`recipesCodex · ${t.mark}`]);
  await page.keyboard.press("Enter");
  await p.ok("search shows its card", () => text(page, "#robot-title"), "recipes");
  await p.ok("beside the resident", () => resident(page, "12-5").getAttribute("aria-expanded"), "true");
  assert.equal(await resident(page, "12-5").getAttribute("data-outing"), null);
  await p.shot(`outside-resident-${locale}`);
  await p.viewOnly();
}
export const outsideShownKorean = () => shown("ko-KR");
export const outsideShownEnglish = () => shown("en-US");

async function fiveAndLeave(locale) {
  const five = Array.from({ length: 5 }, (_, i) => agent(`2${i}-1`, "/work/recipes", i % 2 ? "claude-code" : "codex", i));
  const p = await forest(locale, five);
  const { page, t } = p;
  await p.present(5);
  const names = () => Promise.all(five.slice(1).map(({ id }) => signName(page, id)));
  assert.equal(await signName(page, "20-1"), "recipes");
  assert.deepEqual(await names(), ["recipes 2", "recipes 3", "recipes 4", "recipes 5"]);
  const colors = () => page.evaluate((ids) => ids.map((id) =>
    document.querySelector(`.worksite[data-desk="${id}"]`).style.getPropertyValue("--department-color")), five.slice(1).map((one) => id(one.id)));
  await page.selectOption("#room-select", id("20-1"));
  await p.shot(`outside-five-${locale}`);
  await p.choose("23-1");
  const before = [await site(page, "23-1"), await colors()];
  // One leaves between two questions of the running clock. The others stay where they are.
  const calls = await p.calls();
  await p.run(five.slice(1));
  await p.asked(calls);
  await p.present(4);
  assert.deepEqual(await names(), ["recipes 2", "recipes 3", "recipes 4", "recipes 5"]);
  await p.ok("they keep their seats", async () => [await site(page, "23-1"), await colors()], before);
  assert.equal(await text(page, "#robot-title"), "recipes 4", "the open card stays");
  assert.equal((await text(page, "#counts")).endsWith(t.count(4)), true);
  // The same process number with another start is somebody else.
  await p.run([...five.slice(1, 3), agent("23-2", "/work/notes"), five[4]]);
  await p.seenAgain();
  await p.ok("the chosen one is gone", () => page.locator("#robot-bubble").isVisible(), false);
  assert.equal(await sign(page, "23-1").count(), 0);
  assert.equal(await signName(page, "23-2"), "notes");
  assert.equal(await page.evaluate(() => fake.outsideMost), 1);
}
export const outsideFiveKorean = () => fiveAndLeave("ko-KR");
export const outsideFiveEnglish = () => fiveAndLeave("en-US");

async function addFolder(locale) {
  const p = await forest(locale, [recipes]);
  const { page, t } = p;
  await p.present(1);
  await p.choose("12-5");
  const place = () => sign(page, "12-5").evaluate((node) => node.style.getPropertyValue("--department-color"));
  const before = await place();
  await page.evaluate(() => { fake.registerErrors = [{ code: "folderTooBroad" }]; });
  await page.click("#robot-add");
  const { faults, registered } = sentences[locale === "ko-KR" ? "ko" : "en"];
  await p.ok("the reason is shown", async () => (await text(page, "#notice-text")).includes(faults.folderTooBroad));
  assert.equal(await page.locator("#robot-add").isVisible(), true);

  await page.evaluate(() => gate("outside register"));
  await page.focus("#robot-add");
  await page.keyboard.press("Enter");
  await p.ok("adding", () => text(page, "#robot-add"), t.adding);
  await page.keyboard.press("Enter");
  await page.evaluate(() => fake.release["outside register"]());
  await p.ok("added", async () => (await text(page, "#notice-text")).includes(registered));
  await p.ok("nothing is left to add", () => page.locator("#robot-add").isVisible(), false);
  assert.equal(await p.focus(), "robot-bubble");
  assert.deepEqual(await page.evaluate(() => fake.outsideRegisters), [{ id: "12-5" }, { id: "12-5" }], "an id and never a path");
  assert.equal(await text(page, "#robot-title"), "recipes · Codex");
  assert.equal(await place(), before);
  await p.ok("the workspace waits for its own session", () => page.locator('#waiting-list [data-desk="new-folder"]').isVisible());
  await p.viewOnly();
}
export const outsideAddFolderKorean = () => addFolder("ko-KR");
export const outsideAddFolderEnglish = () => addFolder("en-US");

async function lateAnswer(locale) {
  const p = await forest(locale, [recipes]);
  const { page } = p;
  await p.present(1);
  // Asked while "old" ran. The window was hidden meanwhile, and only "new" runs when it is seen again.
  const calls = await p.calls();
  await page.evaluate((next) => { gate("outside " + next); gate("outside " + (next + 1)); }, calls + 1);
  await p.run([agent("30-1", "/work/old")]);
  await p.seenAgain();
  await p.asked(calls);
  await p.run([agent("31-1", "/work/new")]);
  await p.seenAgain();
  assert.equal(await p.calls(), calls + 1, "one question at a time");
  await page.evaluate((call) => fake.release["outside " + call](), calls + 1);
  await p.asked(calls + 1);
  assert.equal(await sign(page, "30-1").count(), 0, "the old answer is not shown");
  assert.equal(await sign(page, "12-5").count(), 1);
  await page.evaluate((call) => fake.release["outside " + call](), calls + 2);
  await p.ok("the new answer", () => sign(page, "31-1").count(), 1);
  assert.equal(await sign(page, "30-1").count(), 0);
  assert.equal(await page.evaluate(() => fake.outsideMost), 1);
}
export const outsideLateAnswerKorean = () => lateAnswer("ko-KR");
export const outsideLateAnswerEnglish = () => lateAnswer("en-US");

async function hidden(locale) {
  const p = await forest(locale, [recipes], { controlledTime: true });
  const { page } = p;
  await p.present(1);
  const calls = await p.calls();
  await page.clock.runFor(5100);
  await p.asked(calls);
  await page.evaluate(() => { hiddenNow = true; document.dispatchEvent(new Event("visibilitychange")); });
  const before = await p.calls();
  await p.run([]);
  await page.clock.runFor(60_000);
  assert.equal(await p.calls(), before, "nobody looks");
  await p.present(1);
  await page.evaluate(() => { hiddenNow = false; document.dispatchEvent(new Event("visibilitychange")); });
  await p.present(0);
  assert.equal(await p.calls(), before + 1);
}
export const outsideHiddenKorean = () => hidden("ko-KR");
export const outsideHiddenEnglish = () => hidden("en-US");

async function keyboard(locale) {
  const p = await forest(locale, [recipes]);
  const { page } = p;
  await p.present(1);
  await page.selectOption("#room-select", id("12-5"));
  await sign(page, "12-5").focus();
  await page.keyboard.press("Enter");
  await p.ok("the card has the focus", p.focus, "robot-bubble");
  // The key for a session has none to open.
  await page.keyboard.press("Meta+2");
  await p.viewOnly();
  await page.keyboard.press("Tab");
  assert.equal(await p.focus(), "robot-add");
  await page.keyboard.press("Escape");
  await p.ok("closed", () => page.locator("#robot-bubble").isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.desk), id("12-5"));
  assert.equal(await page.evaluate(() => fake.starts.length), 0);
}
export const outsideKeyboardKorean = () => keyboard("ko-KR");
export const outsideKeyboardEnglish = () => keyboard("en-US");

// Before the first folder is added, they are in view beside the card that asks for it.
export async function outsideFirstRun() {
  const p = await forest("en-US", [recipes], { first: true });
  const { page } = p;
  await p.present(1);
  const [card, person] = await Promise.all([page.locator("#setup").boundingBox(), sign(page, "12-5").boundingBox()]);
  assert(card.x + card.width < person.x, "the card leaves room for the resident");
  await p.choose("12-5");
  await page.click("#robot-add");
  await p.ok("the first folder", () => page.locator("#setup").isVisible(), false);
}

// The list for a window without 3D.
export async function outsideWithout3D() {
  const p = await forest("en-US", [recipes], {});
  const { page, t } = p;
  await p.present(1);
  await page.evaluate(() => document.querySelector("#floor").dispatchEvent(new Event("webglcontextlost", { cancelable: true })));
  const row = page.locator(`#desk-list [data-desk="${id("12-5")}"]`);
  await p.ok("listed", async () => (await row.textContent()) === t.mark);
  await row.click();
  await p.ok("its card", () => text(page, "#robot-title"), "recipes");
  await p.viewOnly();
}

// A window that the keyboard has left draws nothing by itself, but still goes to whoever is chosen.
export async function outsideChosenWithoutFocus() {
  const p = await forest("en-US", [recipes], { reducedMotion: "no-preference" });
  const { page } = p;
  await p.present(1);
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
  });
  assert.equal(await resident(page, "12-5").isVisible(), false, "out of view at first");
  await resident(page, "12-5").evaluate((button) => button.click());
  await p.ok("the bubble", () => page.locator("#robot-bubble").isVisible());
  assert.equal(await text(page, "#robot-title"), "recipes");
}

// They work while their process runs. Whoever runs here with an unknown activity still stands.
export async function outsideResidentsWork() {
  const p = await forest("en-US", [recipes], { controlledTime: "paused", reducedMotion: "no-preference", forestSeed: 7 });
  const { page, t } = p;
  await page.evaluate(() => {
    fake.sessions.w0 = { id: 900, state: "running", agent: "claude-code", queue: [], input: "" };
    fake.reports[0] = null;
  });
  await p.seenAgain();
  await p.present(1);
  const inside = page.locator('.resident[data-desk="w0"]');
  await p.ok("unknown inside", async () => (await inside.getAttribute("aria-label")).includes(sentences.en.activityUnknown));
  assert((await resident(page, "12-5").getAttribute("aria-label")).includes(t.mark));
  assert(!(await resident(page, "12-5").getAttribute("aria-label")).includes(sentences.en.states.running));
  await page.addStyleTag({ content: "#placards { visibility: hidden !important; }" });
  // Whether the figure changes over a few moments, once the view and the resident have come to rest.
  const moves = async (room) => {
    await page.selectOption("#room-select", room);
    await page.clock.runFor(8000);
    // Signs are hidden, and the box of the figure holds little of the trees around it.
    const clip = await page.locator(`.resident[data-desk="${room}"]`).boundingBox();
    const picture = async () => (await page.screenshot({ clip })).toString("base64");
    const before = await picture();
    for (let moment = 0; moment < 5; moment++) {
      await page.clock.runFor(330);
      if (await picture() !== before) return true;
    }
    return false;
  };
  assert.equal(await moves("w0"), false, "the unknown one inside stands");
  assert.equal(await moves(id("12-5")), true, "the one outside works");
  await page.locator("#floor").screenshot({ path: `${process.env.MOSSBAND_SHOTS}/outside-at-work.png` });
}
