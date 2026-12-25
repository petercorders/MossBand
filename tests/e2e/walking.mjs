// A resident who is on the move is the same worktree: the click, the card and the session follow them.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const names = { w0: "이끼", w3: "고사리", w6: "솔잎", w9: "도토리" };

async function start() {
  const p = await open();
  const { page } = p;
  // Aims and clicks in one step, so the resident cannot walk away in between. Nothing else may
  // be on top at that point.
  const hit = (id) => page.evaluate((id) => {
    const button = document.querySelector(`.resident[data-desk=${id}]`);
    const box = button.getBoundingClientRect();
    const target = document.elementFromPoint(box.x + box.width / 2, box.y + Math.min(box.height / 2, 13));
    if (!button.contains(target)) return false;
    target.click();
    return true;
  }, id);
  const x = (id) => page.evaluate((id) => document.querySelector(`.resident[data-desk=${id}]`).getBoundingClientRect().x, id);
  const title = () => page.locator("#robot-title").textContent();
  // Read in one frame: how far the tail is from the middle of the resident it is about.
  const tail = (id) => page.evaluate((id) => new Promise((ok) => requestAnimationFrame(() => {
    const card = document.querySelector("#robot-bubble");
    const to = document.querySelector(`.resident[data-desk=${id}]`).getBoundingClientRect();
    const from = card.getBoundingClientRect();
    const side = card.dataset.side === "left" || card.dataset.side === "right";
    ok({
      at: to.x,
      off: card.hidden ? null : Math.abs(side
        ? from.top + parseFloat(card.style.getPropertyValue("--tail-y")) - (to.top + to.height / 2)
        : from.left + parseFloat(card.style.getPropertyValue("--tail-x")) - (to.left + to.width / 2)),
    });
  })), id);
  return Object.assign(p, { hit, x, title, tail });
}

// Its process ends, and it walks to the log with the card following.
export async function walkingEnded() {
  const p = await start();
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.sessions.w0 = { id: 20, state: "running", queue: ["PTY w0"], input: "" }; });
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("output", async () => (await page.locator("#terminal-output").textContent()).includes("PTY w0"));
  await page.click("#terminal-close");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { fake.sessions.w0.state = "exited"; });
  await page.click("#refresh");
  await p.until(0, (seen) => seen.out && !seen.log);
  await p.ok("hit on the way", () => p.hit("w0"));
  assert.equal((await p.see(0)).log, false, "still walking");
  assert.equal(await p.title(), "이끼");
  const first = await p.tail("w0");
  assert(first.off !== null && first.off < 2, JSON.stringify(first));
  await p.ok("walked on", async () => Math.abs(await p.x("w0") - first.at) > 20);
  const later = await p.tail("w0");
  assert(later.off !== null && later.off < 2, JSON.stringify(later));
  await page.click("#robot-open");
  await p.ok("same output", async () => (await page.locator("#terminal-output").textContent()).includes("PTY w0"));
  // In the terminal it was in: what is kept outside the page may be less.
  assert.equal(await page.evaluate(() => fake.reads.filter((one) => one.worktreeId === "w0" && one.from === 0).length), 1);
  assert.equal(await page.locator("#terminal-title").textContent(), "이끼");
}

// A resident who is hauling is hit where they are, and opens their own session and files.
export async function walkingCarrier() {
  const p = await start();
  const { page } = p;
  await page.evaluate(() => {
    fake.attach = null;
    for (const [i, id] of ["w0", "w3", "w6", "w9"].entries()) fake.sessions[id] = { id: 20 + i, state: "running", queue: ["PTY " + id], input: "" };
  });
  const ids = ["w3", "w6", "w9"];
  const from = await Promise.all(ids.map(p.x));
  let carrier;
  await p.ok("someone carries", async () => {
    const now = await Promise.all(ids.map(p.x));
    carrier = ids.find((id, i) => Math.abs(now[i] - from[i]) > 15);
    return !!carrier;
  }, true, 15000);
  assert.equal((await p.see(Number(carrier.slice(1)))).out, false, "at work, not on an outing");
  await p.ok("hit while carrying", () => p.hit(carrier), true, 15000);
  assert.equal(await p.title(), names[carrier]);
  await page.click("#robot-open");
  await p.ok("own output", async () => (await page.locator("#terminal-output").textContent()).includes("PTY " + carrier));
  assert.equal(await page.locator("#terminal-cwd").textContent(), "/x/" + carrier.slice(1));
  await page.click("#terminal-files");
  await p.ok("own files", () => page.locator("#editor-title").textContent(), names[carrier]);
}

// Someone resting after an answer says so in their card.
export async function walkingRested() {
  const p = await start();
  const { page } = p;
  await p.set(0, "done");
  await p.until(0, (seen) => seen.log);
  await p.ok("hit", () => p.hit("w0"));
  await p.ok("sentence", () => page.locator("#robot-task-text").textContent(), "응답을 마치고 대기 중");
  assert.equal(await page.locator("#robot-task").isVisible(), true);
}
