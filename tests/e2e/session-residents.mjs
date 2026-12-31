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
