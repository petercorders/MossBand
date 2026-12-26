// A resident who is on the move is the same worktree: the click, the card and the session follow them.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const names = { w0: "이끼", w1: "물레", w5: "개울", w9: "도토리" };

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
    for (const [i, id] of ["w1", "w5", "w9"].entries()) fake.sessions[id] = { id: 20 + i, state: "running", queue: ["PTY " + id], input: "" };
  });
  const ids = ["w1", "w5", "w9"];
  await page.selectOption("#room-select", "w1");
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

// Small movements on a seat come and go. In between, and always with reduced motion, nothing is drawn.
export async function restingDrawsOnlyWhatMoves() {
  const names = ["이끼", "물레", "여울", "고사리"];
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const p = await open({ names, states: ["running", "unknown", "unknown", "unknown"], forestSeed: 7, reducedMotion });
    const { page } = p;
    await page.evaluate(() => {
      window.draws = 0;
      const real = WebGL2RenderingContext.prototype.clear;
      WebGL2RenderingContext.prototype.clear = function (...args) { window.draws++; return real.apply(this, args); };
    });
    await p.set(0, "done");
    await p.until(0, (seen) => seen.log);
    const drawn = () => page.evaluate(() => window.draws);
    if (reducedMotion === "reduce") {
      await page.waitForTimeout(300);
      const before = await drawn();
      await page.waitForTimeout(2500);
      assert.equal(await drawn(), before);
      return;
    }
    // Sits down while it is drawn, then the last picture stays for a while.
    let last = await drawn();
    let quiet = 0;
    for (const end = Date.now() + 20_000; quiet < 6;) {
      assert(Date.now() < end, "the picture never rests");
      await page.waitForTimeout(150);
      const now = await drawn();
      quiet = now === last && (await p.see(0)).log ? quiet + 1 : 0;
      last = now;
    }
    // The rest goes on: they get up again without a call.
    await p.until(0, (seen) => seen.out && !seen.log, 25_000);
    assert((await drawn()) > last);
  }
}

export async function fishingKeepsOldAndNewSeatsAfterRestart() {
  const key = "agent-office.resident-seats";
  const old = ["chop", "haul", "water"].map((kind, i) => ({ id: `w${i}`, project: "숲", kind, site: 2 * i, seat: 0 }));
  const names = ["이끼", "물레", "여울", "고사리"];
  const first = await open({ names, reducedMotion: "reduce" });
  await first.page.addInitScript(([key, old]) => {
    localStorage.removeItem(key);
    sessionStorage.setItem(key, JSON.stringify(old));
  }, [key, old]);
  await first.page.reload();
  const saved = () => first.page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);
  await first.ok("old reservation and a fishing spot", saved,
    [old[0], { id: "w3", project: "숲", kind: "fish", site: 1, seat: 0 }, old[1], old[2]]);
  const seats = await saved();
  const storageState = await first.page.context().storageState();

  // A new browser context has local storage but no old session storage or running PTYs.
  const { page, ok, see, wait } = await open({ names, storageState, states: names.map(() => "idle"), reducedMotion: "reduce" });
  assert.equal(await page.locator(".resident").count(), 0);
  for (const id of ["w3", "w2", "w1", "w0"]) {
    await page.evaluate((id) => { fake.states[Number(id.slice(1))] = "running"; }, id);
    await page.click("#refresh");
    await page.waitForSelector(`.resident[data-desk=${id}]`, { state: "attached" });
  }
  assert.deepEqual(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key), seats);
  await page.selectOption("#room-select", "w3");
  await ok("fishing resident in view", async () => (await see(3)).hidden, false);
  const position = await see(3);
  await wait(3, "permission");
  await ok("fishing resident asks for attention", async () => !!(await see(3)).mark);
  const waiting = await see(3);
  // A turn can move the projected head slightly while the resident stays at the same spot.
  assert(Math.abs(waiting.x - position.x) < 3);
  assert.equal(waiting.log, false);
  await page.setViewportSize({ width: 640, height: 540 });
  await page.locator(".worksite[data-desk=w3]").click();
  await page.click("#robot-open");
  await ok("raised hand stays visible above the terminal", async () => (await see(3)).hidden, false);
  await page.locator("#robot-lower").click();
  await ok("hand lowered", async () => !(await see(3)).mark);
  await wait(3, null);
  await ok("back at work", async () => (await see(3)).out, false);
}

export async function fishingKeepsSeatsWhenPersistentStorageCannotWrite() {
  const { page, ok } = await open({ names: ["이끼", "물레", "여울", "고사리"], states: ["running", "running", "running", "idle"] });
  const key = "agent-office.resident-seats";
  await page.addInitScript((key) => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === localStorage && name === key) throw new DOMException("storage full", "QuotaExceededError");
      return write.call(this, name, value);
    };
  }, key);
  await page.reload();
  await page.evaluate(() => { fake.states[3] = "running"; });
  await page.click("#refresh");
  const counts = () => page.evaluate((key) => [localStorage, sessionStorage].map((storage) => JSON.parse(storage.getItem(key) ?? "[]").length), key);
  await ok("session storage has the extra fishing seat", counts, [3, 4]);
  await page.reload();
  await ok("the reopened page uses the newer reservation", counts, [3, 4]);
}
