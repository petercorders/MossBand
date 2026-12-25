// The forest works from the keyboard, and an ended session is restarted from where its resident sits.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

// Sessions that already exist when the window looks, each with the state the backend reports.
async function start(states) {
  // Residents take their places at once, so that nothing here waits for a walk.
  const p = await open({ reducedMotion: "reduce" });
  const { page } = p;
  await page.evaluate((states) => {
    fake.attach = null;
    for (const [i, state] of Object.entries(states)) {
      fake.sessions["w" + i] = { id: 20 + Number(i), state, queue: ["PTY w" + i], input: "" };
    }
  }, states);
  await page.click("#refresh");
  const desk = () => page.evaluate(() => document.activeElement.dataset.desk);
  const kind = () => page.evaluate(() => ["worksite", "resident"].find((one) => document.activeElement.classList.contains(one)));
  const resident = (i) => page.locator(`.resident[data-desk=w${i}]`);
  const seated = async (i) => (await resident(i).getAttribute("data-log-seat")) !== null;
  const status = () => page.locator("#robot-status").textContent();
  const output = () => page.locator("#terminal-output").textContent();
  return Object.assign(p, { desk, kind, resident, seated, status, output });
}

export async function keyboardWorksite() {
  const p = await start({});
  const { page } = p;
  await page.focus("#map");
  await page.keyboard.press("Tab");
  assert.deepEqual([await p.kind(), await p.desk()], ["worksite", "w0"]);
  await page.keyboard.press("Enter");
  await p.ok("bubble", () => page.locator("#robot-title").textContent(), "이끼");
  assert.equal(await p.focus(), "robot-open");
  await page.keyboard.press("Escape");
  await p.ok("closed", () => page.locator("#robot-bubble").isVisible(), false);
  assert.deepEqual([await p.kind(), await p.desk()], ["worksite", "w0"]);
}

// w0, w3 and w6 share the first worksite, so all of them are in view.
export async function keyboardSeated() {
  const p = await start({ 0: "exited", 3: "exited" });
  const { page } = p;
  await p.ok("first sits", () => p.seated(0));
  await p.ok("second sits", () => p.seated(3));
  assert.equal(await p.seated(6), false);
  // Two seated residents do not cover each other. Their names show only under the pointer or focus.
  const [a, b] = await Promise.all([0, 3].map((i) => p.resident(i).boundingBox()));
  assert(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, JSON.stringify([a, b]));
  await page.focus(".worksite[data-desk=w0]");
  await page.keyboard.press("Tab");
  assert.deepEqual([await p.kind(), await p.desk()], ["resident", "w0"]);
  await page.keyboard.press("Enter");
  await p.ok("ended", async () => (await p.status()).includes("프로세스 종료"));
  await page.keyboard.press("Enter");
  await p.ok("kept output", async () => (await p.output()).includes("PTY w0"));
  await p.ok("offered", () => page.locator("#terminal-start").textContent(), "Codex 다시 시작");
  await page.click("#terminal-start");
  // The ended session is the one that is replaced.
  await p.ok("restarted", () => page.evaluate(() => fake.starts), [{ worktreeId: "w0", previousId: 20, id: 2 }]);
  await p.ok("up again", () => p.seated(0), false);
  assert.equal(await p.seated(3), true);
}

export async function keyboardReadError() {
  const p = await start({ 0: "exited", 3: "unknown" });
  const { page } = p;
  await p.ok("ended one sits", () => p.seated(0));
  // Not knowing is not ending.
  assert.equal(await p.seated(3), false);
  await page.evaluate(() => { fake.readErrors.w3 = "터미널 오류 · 읽지 못했습니다"; });
  await page.locator(".worksite[data-desk=w3]").click();
  await page.click("#robot-open");
  await p.ok("told", () => page.locator("#terminal-status").textContent(), "터미널 오류 · 읽지 못했습니다");
  assert.equal(await p.seated(3), false);
  assert.equal(await page.locator("#terminal-check").isVisible(), true);
}
