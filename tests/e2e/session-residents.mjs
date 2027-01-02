import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const key = (i) => i ? `w0.${i}` : "w0";
const resident = (page, i) => page.locator(`.resident[data-desk="${key(i)}"]`);
const sign = (page, i) => page.locator(`.worksite[data-desk="${key(i)}"]`);
const roomName = "Oak Grove";

export const sessionForest = (count, locale = "en-US", mixed = false) => ({
  locale, names: [roomName], viewport: { width: 1200, height: 840 },
  forestTime: new Date("2026-07-26T03:00:00Z"), forestSeed: 19,
  residentSessions: Array.from({ length: count }, (_, i) => ({
    key: key(i), agent: mixed && i === 1 ? "claude-code" : "codex",
    report: mixed && i === 0 ? "done" : "working",
    waiting: mixed && i === 1 ? { number: 1, kind: "question", seconds: 27 } : null,
  })),
});

// The world seat is independent of any camera motion or posing. The rendered anchor and
// department color verify that the saved seat is used by the drawing after reload.
async function occupied(page, ids) {
  return page.evaluate((ids) => {
    const seats = JSON.parse(localStorage.getItem("agent-office.resident-seats"));
    return ids.map((id) => {
      const seat = seats.find((one) => one.id === id);
      const sign = document.querySelector(`.worksite[data-desk="${id}"]`);
      return {
        seat, color: sign.style.getPropertyValue("--department-color"),
        left: sign.style.left,
      };
    });
  }, ids);
}

async function ready(p, count) {
  await p.ok(`${count} forest residents`, () => p.page.locator(".resident").count(), count);
  await p.ok("original resident is visible", () => resident(p.page, 0).isVisible());
}

async function selected(p, index) {
  const tab = p.page.locator("#session-tabs [aria-selected=true]");
  await tab.waitFor();
  assert.equal(await tab.getAttribute("id"), `session-tab-${index}`);
}

async function differentStates(locale) {
  const p = await open({ ...sessionForest(2, locale, true), reducedMotion: "reduce" });
  const { page } = p;
  const ko = locale === "ko-KR";
  await ready(p, 2);
  await p.ok("first session rests", () => resident(page, 0).getAttribute("data-log-seat"), "");
  await p.ok("second session waves", () => resident(page, 1).getAttribute("data-waiting"), ko ? "답변 필요" : "Needs an answer");
  assert.equal(await resident(page, 0).getAttribute("data-waiting"), null);
  await sign(page, 0).click();
  await p.ok("first session's speech", () => page.locator("#robot-task-text").textContent(),
    ko ? "응답을 마치고 대기 중" : "Finished answering");
  await page.keyboard.press("Escape");
  await resident(page, 1).click();
  await selected(p, 1);
  await p.has("SESSION w0.1");
  assert.doesNotMatch(await p.output(), /SESSION w0\s*$/);
  await p.ok("second session's speech", () => page.locator("#robot-task-text").textContent(),
    ko ? "답변을 기다리는 중" : "Waiting for an answer");
  await page.click("#terminal-close");
  await page.keyboard.press("Escape");
  await sign(page, 0).press("Enter");
  await p.has("SESSION w0");
  await p.ok("Enter selected the original tab", () => page.locator("#session-tab-0").getAttribute("aria-selected"), "true");
  await page.click("#terminal-close");
  await page.keyboard.press("Escape");

  await page.click("#search-worktrees");
  await page.fill("#search-query", "Claude Code 2");
  await p.ok("localized search finds the second session", () => page.locator("#search-results [role=option]").count(), 1);
  await page.locator("#search-query").press("Enter");
  await p.ok("search brings the correct resident into view", () => page.locator("#robot-title").textContent(),
    `${roomName} · Claude Code 2`);
  await page.click("#robot-open");
  await p.has("SESSION w0.1");
}

export const sessionResidentsEnglish = () => differentStates("en-US");
export const sessionResidentsKorean = () => differentStates("ko-KR");

async function grow(locale) {
  const fixture = sessionForest(4, locale);
  fixture.residentSessions[2].agent = "shell";
  const p = await open({ ...fixture, reducedMotion: "reduce" });
  const { page } = p;
  await ready(p, 4);
  const ids = Array.from({ length: 4 }, (_, i) => key(i));
  const four = await occupied(page, ids);
  for (const [i, name] of [roomName, "Codex 2", locale === "ko-KR" ? "터미널 3" : "Terminal 3", "Codex 4"].entries()) {
    assert.equal(await sign(page, i).locator(".desk-label > :last-child").textContent(), name);
    assert.equal(await sign(page, i).locator(".desk-label").getAttribute("data-compact"), null);
  }
  const site = four[0].seat.site;
  assert.equal(new Set(four.map(({ seat }) => seat.site)).size, 1);
  assert.equal(new Set(four.map(({ seat }) => seat.seat)).size, 4);
  assert.equal(new Set(four.map(({ color }) => color)).size, 4);
  if (process.env.MOSSBAND_CAPTURE_RESIDENT_SESSIONS && locale === "en-US") await p.shot("four-session-residents");
  await resident(page, 0).click();
  await p.has("SESSION w0");
  await page.click("#session-add");
  await page.selectOption("#session-add-tool", "shell");
  await p.has("SESSION w0.5");
  await page.click("#terminal-close");
  await page.keyboard.press("Escape");
  await ready(p, 5);
  const five = await occupied(page, [...ids, "w0.5"]);
  assert.deepEqual(five.slice(0, 4), four);
  assert.equal(five[4].seat.site, site + 1);
  assert.equal(five[4].seat.kind, four[0].seat.kind);
  if (process.env.MOSSBAND_CAPTURE_RESIDENT_SESSIONS && locale === "en-US") await p.shot("five-session-residents");
}

export const sessionResidentsGrowEnglish = () => grow("en-US");
export const sessionResidentsGrowKorean = () => grow("ko-KR");

async function closeAndReload(locale) {
  const p = await open({ ...sessionForest(3, locale), reducedMotion: "reduce" });
  const { page } = p;
  await ready(p, 3);
  const ids = [key(0), key(2)];
  const width = () => page.locator("#floor").evaluate((canvas) => canvas.width);
  await page.selectOption("#room-select", key(0));
  await p.ok("full forest drawn", width, 1200);
  const before = await occupied(page, ids);
  const sameSeats = async () => {
    const identity = (residents) => residents.map(({ seat, color }) => ({ seat, color }));
    assert.deepEqual(identity(await occupied(page, ids)), identity(before));
    await page.selectOption("#room-select", key(0));
    await p.ok("full forest drawn again", width, 1200);
    await p.ok("the rendered signs keep their anchors", () => occupied(page, ids), before);
  };
  await resident(page, 1).click();
  await selected(p, 1);
  await p.has("SESSION w0.1");
  await page.click("#session-end");
  await page.locator('#session-end-dialog button[value="end"]').click();
  await p.ok("only the closed resident leaves", () => resident(page, 1).count(), 0);
  await page.click("#terminal-close");
  await page.keyboard.press("Escape");
  await sameSeats();
  await page.reload({ waitUntil: "commit" });
  await ready(p, 2);
  await sameSeats();
  await resident(page, 2).click();
  await p.has("SESSION w0.2");
}

export const sessionResidentsKeepSeatsEnglish = () => closeAndReload("en-US");
export const sessionResidentsKeepSeatsKorean = () => closeAndReload("ko-KR");

async function naming(locale) {
  const p = await open({ ...sessionForest(2, locale), reducedMotion: "reduce" });
  const { page } = p;
  const ko = locale === "ko-KR";
  const given = ko ? "로그인 고치기" : "Fix login";
  const tab = (i) => page.locator(`#session-tab-${i}`);
  const heading = (i) => tab(i).locator("span").textContent();
  const field = page.locator("#session-tabs input");
  const plate = (i) => sign(page, i).locator(".desk-label > :last-child").textContent();
  await ready(p, 2);
  await resident(page, 1).click();
  await selected(p, 1);
  await p.has("SESSION w0.1");

  await tab(1).focus();
  await page.keyboard.press("F2");
  await p.ok("the field holds the current name", () => field.inputValue(), "Codex · 2");
  assert.equal(await field.evaluate((input) => input.value.slice(input.selectionStart, input.selectionEnd)), "Codex · 2");
  await page.keyboard.type(`  ${given}  `);
  await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await field.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  assert.equal(await field.count(), 1, "Enter that ends a composition does not save");
  await page.keyboard.press("Enter");
  await p.ok("the tab has the name", () => heading(1), given);
  assert.equal(await field.count(), 0);
  await p.ok("the nameplate has the name", () => plate(1), given);
  assert.match(await tab(1).getAttribute("aria-label"), new RegExp(`^${given} · Codex · `));
  assert.match(await sign(page, 1).getAttribute("title"), new RegExp(`${roomName} · ${given}`));
  assert.doesNotMatch(await p.output(), new RegExp(given));

  await tab(1).dblclick();
  await field.fill("Something else");
  await page.keyboard.press("Escape");
  assert.equal(await field.count(), 0);
  assert.equal(await heading(1), given);
  assert.equal(await page.locator("#terminal-close").isVisible(), true, "Escape closes only the field");

  // The first session, from a tab that is not selected. Leaving the field saves.
  const long = "W".repeat(60);
  await tab(0).dblclick();
  await field.fill(long);
  await page.click("#session-content");
  await p.ok("cut to 40", () => heading(0), "W".repeat(40));
  await p.ok("first nameplate", () => plate(0), "W".repeat(40));
  // Saving a shorter name moves the buttons while the pointer is pressing one.
  await tab(0).dblclick();
  await field.fill("A");
  const add = await page.locator("#session-add").boundingBox();
  await page.mouse.move(add.x + add.width / 2, add.y + add.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  await p.ok("one click opens the picker", () => page.locator("#session-picker").isVisible());
  await p.ok("and saves the name", () => heading(0), "A");
  await page.click("#session-add");
  await tab(0).click();
  await page.click("#session-rename");
  await field.fill(ko ? "결제 확인" : "Check payment");
  // A click on another tab while the field is open still arrives.
  await tab(1).click();
  await selected(p, 1);
  await p.ok("saved on the way", () => heading(0), ko ? "결제 확인" : "Check payment");
  if (process.env.MOSSBAND_CAPTURE_RESIDENT_SESSIONS) await p.shot(`renamed-session-${locale}`);

  await page.click("#terminal-close");
  await page.keyboard.press("Escape");
  // The header is still making room for the longer name, so a pointer could miss the button.
  await page.locator("#search-worktrees").press("Enter");
  await page.fill("#search-query", given);
  await p.ok("search finds the given name", () => page.locator("#search-results [role=option]").count(), 1);
  await page.locator("#search-query").press("Enter");
  await p.ok("the speech bubble has the name", () => page.locator("#robot-title").textContent(), `${roomName} · ${given}`);

  await page.reload({ waitUntil: "commit" });
  await ready(p, 2);
  await p.ok("the name is back after a restart", () => plate(1), given);
  await resident(page, 1).click();
  await selected(p, 1);
  await page.click("#session-rename");
  await field.fill("   ");
  await page.keyboard.press("Enter");
  await p.ok("an empty name is the automatic one", () => heading(1), "Codex · 2");
  await p.ok("automatic nameplate", () => plate(1), "Codex 2");

  // The tab goes while its field is open.
  await page.click("#session-rename");
  await page.evaluate(() => document.querySelector("#session-end").click());
  await page.locator('#session-end-dialog button[value="end"]').click();
  await p.ok("no field is left", () => field.count(), 0);
  await p.ok("one tab is left", () => page.locator("#session-tabs [role=tab]").count(), 1);
}

export const sessionResidentsNamesEnglish = () => naming("en-US");
export const sessionResidentsNamesKorean = () => naming("ko-KR");

async function ageing(locale) {
  const p = await open({ ...sessionForest(2, locale), reducedMotion: "reduce", controlledTime: true });
  const { page } = p;
  const ko = locale === "ko-KR";
  const ages = () => Promise.all([0, 1].map((i) => resident(page, i).getAttribute("data-age")));
  await ready(p, 2);
  await p.ok("both are new", ages, ["0", "0"]);
  // The light of a later hour would draw a new picture by itself.
  await page.evaluate(() => document.querySelector("#always-day").click());
  // Nothing happens but the clock, and nothing moves in this forest.
  await page.clock.fastForward("04:00:00");
  await p.ok("both look older", ages, ["1", "1"]);
  await page.reload({ waitUntil: "commit" });
  await ready(p, 2);
  await p.ok("a restart keeps their ages", ages, ["1", "1"]);
  await resident(page, 1).click();
  await p.ok("the bubble says the age", () => page.locator("#robot-status").textContent(),
    `Codex · ${ko ? "4시간째 실행 중" : "Running for 4 hr"}`);
  const again = async (button) => {
    await page.click("#robot-open");
    await p.has("w0.1");
    await page.keyboard.type("exit");
    await page.keyboard.press("Enter");
    await page.locator(button).click();
    await p.has(button === "#terminal-resume" ? "RESUMED w0.1" : "SESSION w0.1");
    await page.click("#terminal-close");
    await page.keyboard.press("Escape");
  };
  await page.evaluate(() => { fake.offers["w0.1"] = "ready"; });
  await again("#terminal-resume");
  await p.ok("resuming keeps the age", ages, ["1", "1"]);
  await resident(page, 1).click();
  await again("#terminal-start");
  await p.ok("a new conversation begins again", ages, ["1", "0"]);
}

export const sessionResidentsAgeEnglish = () => ageing("en-US");
export const sessionResidentsAgeKorean = () => ageing("ko-KR");
