// A resident who is on the move is the same worktree: the click, the card and the session follow them.
import assert from "node:assert/strict";
import { advanceUntil, open, pauseClock } from "./harness.mjs";

const names = { w0: "이끼", w1: "물레", w7: "버섯" };

async function start(options) {
  const p = await open(options);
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
  // Read in one evaluation: how far the tail is from the middle of the resident it is about.
  const tail = (id) => page.evaluate((id) => {
    const card = document.querySelector("#robot-bubble");
    const to = document.querySelector(`.resident[data-desk=${id}]`).getBoundingClientRect();
    const from = card.getBoundingClientRect();
    const side = card.dataset.side === "left" || card.dataset.side === "right";
    return {
      at: to.x,
      off: card.hidden ? null : Math.abs(side
        ? from.top + parseFloat(card.style.getPropertyValue("--tail-y")) - (to.top + to.height / 2)
        : from.left + parseFloat(card.style.getPropertyValue("--tail-x")) - (to.left + to.width / 2)),
    };
  }, id);
  return Object.assign(p, { hit, x, title, tail });
}

// Its process ends, and it walks to the log with the card following.
export async function walkingEnded() {
  const p = await start({ controlledTime: "paused" });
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
  await page.clock.runFor(16);
  const first = await p.tail("w0");
  assert(first.off !== null && first.off < 2, JSON.stringify(first));
  await p.ok("walked on", async () => Math.abs(await p.x("w0") - first.at) > 20);
  await page.clock.runFor(16);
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
  const p = await start({ controlledTime: "paused" });
  const { page } = p;
  await page.evaluate(() => {
    fake.attach = null;
    for (const [i, id] of ["w1", "w7"].entries()) fake.sessions[id] = { id: 20 + i, state: "running", queue: ["PTY " + id], input: "" };
  });
  const ids = ["w1", "w7"];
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
  const p = await start({ controlledTime: true, forestSeed: 7 });
  const { page } = p;
  await pauseClock(page);
  await p.set(0, "done");
  await advanceUntil(page, async () => (await p.see(0)).log, 15000, "the resident reaches the log");
  await p.ok("hit", () => p.hit("w0"));
  await p.ok("sentence", () => page.locator("#robot-task-text").textContent(), "응답을 마치고 대기 중");
  assert.equal(await page.locator("#robot-task").isVisible(), true);
}

// Small movements on a seat come and go. In between, and always with reduced motion, nothing is drawn.
export async function restingDrawsOnlyWhatMoves() {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    // Residents with unknown sessions can go fishing or walking. Measure a single sitter.
    const p = await open({ controlledTime: "paused", names: ["이끼"], forestSeed: 7, reducedMotion });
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
      await page.clock.runFor(300);
      const before = await drawn();
      await page.clock.runFor(2500);
      assert.equal(await drawn(), before);
      return;
    }
    // Sits down while it is drawn, then the last picture stays for a while.
    let last = await drawn();
    let quiet = 0;
    for (let elapsed = 0; quiet < 6; elapsed += 150) {
      assert(elapsed < 20_000, "the picture never rests");
      await page.clock.runFor(150);
      const now = await drawn();
      quiet = now === last && (await p.see(0)).log ? quiet + 1 : 0;
      last = now;
    }
    // The rest goes on: they get up again without a call.
    await p.until(0, (seen) => seen.out && !seen.log, 25_000);
    assert((await drawn()) > last);
  }
}

const countDraws = (page) => page.evaluate(() => {
  window.draws = 0;
  const real = WebGL2RenderingContext.prototype.clear;
  WebGL2RenderingContext.prototype.clear = function (...args) { window.draws++; return real.apply(this, args); };
});
const quietNoon = { forestTime: new Date("2026-07-26T12:00:00Z"), timezoneId: "UTC", reducedMotion: "no-preference" };
const workFixture = (kind, options) => open({
  ...quietNoon, names: ["이끼", "물레"], states: ["running", "unknown"],
  seats: [{ id: "w0", project: "숲", kind, site: 0, seat: 1 }, { id: "w1", project: "숲", kind: "haul", site: 5, seat: 0 }],
  ...options,
});

// A software GPU can spend much of the wall-clock sample rendering a single picture.
// Measure the app's draw cadence there, and continue measuring delivered frames on Metal.
export async function workDrawsOnlyWhatMoves() {
  const software = process.env.MOSSBAND_E2E_SOFTWARE_GPU === "1";
  for (const [kind, wait, least, most] of [["gather", false, 6, 20], ["cook", false, 9, 20], ["chop", true, 10, 26]]) {
    const p = await workFixture(kind, { controlledTime: software ? "paused" : false });
    const { page } = p;
    if (wait) {
      await p.wait(0, "permission");
      await p.ok("raises a hand", async () => !!(await p.see(0)).mark);
    }
    await countDraws(page);
    // Before the first butterfly comes.
    let rate;
    if (software) {
      const draws = () => page.evaluate(() => window.draws);
      const before = await draws();
      await page.clock.runFor(3600);
      rate = (await draws() - before) / 3.6;
    } else {
      rate = await page.evaluate(async () => {
        const [from, began] = [window.draws, performance.now()];
        await new Promise((ok) => setTimeout(ok, 3600));
        return (window.draws - from) / (performance.now() - began) * 1000;
      });
    }
    console.log(`${kind}${wait ? " waits" : ""}: ${rate.toFixed(2)} pictures per ${software ? "simulated" : "wall-clock"} second`);
    assert(rate > least && rate < most, `${kind}${wait ? " waits" : ""}: ${rate} pictures a second`);
  }
}

export async function offscreenWorkStopsDrawing() {
  const { page, see } = await workFixture("cook", { controlledTime: true });
  await pauseClock(page);
  await countDraws(page);
  // Move just beyond the resident's reach while their model is still loaded.
  await page.evaluate(() => {
    const unit = parseFloat(document.querySelector(".worksite").style.getPropertyValue("--worksite-label-width")) / 3.85;
    const { left, width } = document.querySelector(".resident").getBoundingClientRect();
    const map = document.querySelector("#map");
    map.scrollLeft += left + width / 2 + 2.4 * unit;
    map.dispatchEvent(new Event("scroll"));
  });
  await advanceUntil(page, async () => (await see(0)).hidden, 2000, "the worker is out of view");
  await page.clock.runFor(100);
  const stoppedAt = await page.evaluate(() => window.draws);
  await page.clock.runFor(1200);
  assert.equal(await page.evaluate(() => window.draws), stoppedAt, "drawn although nobody is seen");
  await page.evaluate(() => {
    const map = document.querySelector("#map");
    map.scrollLeft = 0;
    map.dispatchEvent(new Event("scroll"));
  });
  await advanceUntil(page, async () => !(await see(0)).hidden, 2000, "the worker returns to view");
  await advanceUntil(page, () => page.evaluate((last) => window.draws > last + 10, stoppedAt), 6000, "work is drawn again");
}

// The float lies still for seconds, and the picture with it. Whatever happens then starts at that moment
// and from the place where everybody is, not from when the picture came to rest.
export async function restEndsAtOnce() {
  const p = await open({ ...quietNoon, controlledTime: "paused", names: ["이끼"], seats: [{ id: "w0", project: "숲", kind: "fish", site: 1, seat: 0 }] });
  const { page } = p;
  await countDraws(page);
  await page.evaluate(() => {
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) {
      window.firstDrawAt ??= performance.now();
      return clear.apply(this, args);
    };
    const place = (node) => { const { e, f } = new DOMMatrix(getComputedStyle(node).transform); return [e + document.querySelector("#map").scrollLeft, f]; };
    window.steps = [];
    // What everybody has gone from one picture to the next.
    const watch = (node, name) => {
      let last = place(node);
      new MutationObserver(() => {
        const now = place(node);
        const step = Math.hypot(now[0] - last[0], now[1] - last[1]);
        if (step > 0.4) steps.push([name, step, performance.now()]);
        last = now;
      }).observe(node, { attributeFilter: ["style"] });
    };
    watch(document.querySelector("#self-sign"), "self");
    watch(document.querySelector(".resident"), "resident");
  });
  const draws = () => page.evaluate(() => window.draws);
  const rests = async () => {
    for (let elapsed = 0; elapsed < 14_000; elapsed += 500) {
      const before = await draws();
      await page.clock.runFor(500);
      if (await draws() === before) return;
    }
    assert.fail("the picture never rests");
  };
  await page.focus("#map");
  await rests();
  const began = await page.evaluate(() => {
    steps.length = 0;
    window.firstDrawAt = null;
    const began = performance.now();
    document.querySelector("#map").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", bubbles: true, cancelable: true }));
    return began;
  });
  await page.clock.runFor(120);
  const took = await page.evaluate((began) => firstDrawAt === null ? null : firstDrawAt - began, began);
  assert(took !== null && took < 120, took === null ? "no picture within 120 ms" : `${took} ms until the first picture`);
  await p.ok("walks", () => page.evaluate(() => steps.filter(([name]) => name === "self").length > 6));
  await page.evaluate(() => document.querySelector("#map").dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", code: "ArrowRight", bubbles: true })));
  const walked = await page.evaluate(() => steps.filter(([name]) => name === "self").map(([, step]) => step));
  assert(Math.max(...walked) < 22, `steps of ${walked.map(Math.round)}`);
  // A finished answer sends the resident off the same way.
  await rests();
  await page.evaluate(() => { steps.length = 0; fake.reports[0] = "done"; });
  await p.ok("sets off", () => page.evaluate(() => steps.filter(([name]) => name === "resident").length > 12));
  const left = await page.evaluate(() => steps.filter(([name]) => name === "resident").map(([, step]) => step));
  assert(Math.max(...left) < 12, `steps of ${left.map(Math.round)}`);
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

// Versions before the berries and the pot give up a seat whose kind they do not know.
export async function newWorkKeepsSeatsForOlderVersions() {
  const keys = ["agent-office.resident-seats", "agent-office.resident-seat-notes"];
  const known = ["chop", "haul", "water", "fish"];
  const { page, ok } = await open({ reducedMotion: "reduce" });
  const read = () => page.evaluate((keys) => keys.map((key) => JSON.parse(localStorage.getItem(key))), keys);
  await ok("everybody has a seat", async () => (await read())[0]?.length, 12);
  const [seats, notes] = await read();
  assert(seats.every(({ kind }) => known.includes(kind)));
  assert.deepEqual(notes.map(({ kind }) => kind).sort(), ["cook", "gather"]);
  for (const { id, site } of notes) assert(seats.some((one) => one.id === id && one.site === site));
  await page.reload();
  await page.waitForSelector(".worksite:not([hidden])");
  assert.deepEqual(await read(), [seats, notes]);
  // The older version seated somebody beside a berry picker. They pick berries now, and nobody moved.
  const picker = notes.find(({ kind }) => kind === "gather");
  const moved = seats.find(({ id }) => id === "w11");
  const beside = { ...seats.find(({ id }) => id === picker.id), id: "w11", seat: 3 };
  const older = [...seats.filter((one) => one !== moved), beside];
  await page.addInitScript(([key, older]) => localStorage.setItem(key, JSON.stringify(older)), [keys[0], older]);
  await page.reload();
  await ok("picks berries too", async () => (await read())[1].find(({ id }) => id === "w11"), { id: "w11", site: picker.site, kind: "gather" });
  const by = (all) => Object.fromEntries(all.map((one) => [one.id, one]));
  assert.deepEqual(by((await read())[0]), by(older));
}

// Both new kinds of work move while their sessions run, and stand still as soon as the user stops the forest.
export async function newWorkMovesAndStops() {
  const seats = ["gather", "cook"].map((kind, i) => ({ id: `w${i}`, project: "숲", kind, site: i, seat: 0 }));
  const { page, ok, wait, see } = await open({ controlledTime: "paused", names: ["이끼", "물레"], seats, forestSeed: 7 });
  await page.addStyleTag({ content: "#placards { visibility: hidden !important; }" });
  const box = await page.locator("#floor").boundingBox();
  const spots = [[0.38, 0.66], [0.76, 0.97]].map(([left, right]) => ({
    x: box.x + box.width * left, y: box.y + box.height * 0.10, width: box.width * (right - left), height: box.height * 0.30,
  }));
  const pictures = () => Promise.all(spots.map(async (clip) => (await page.screenshot({ clip })).toString("base64")));
  const before = await pictures();
  await ok("both are at work", async () => (await pictures()).map((picture, i) => picture !== before[i]), [true, true]);
  await page.click("#still");
  await page.clock.runFor(300);
  const still = await pictures();
  await page.clock.runFor(900);
  assert.deepEqual((await pictures()).map((picture, i) => picture === still[i]), [true, true]);
  // The tools are put down for a raised hand.
  await wait(1, "permission");
  await ok("the cook asks", async () => !!(await see(1)).mark);
  assert.notEqual((await pictures())[1], still[1]);
  await wait(1, null);
  await ok("back at the pot", async () => (await pictures())[1] === still[1]);
}
