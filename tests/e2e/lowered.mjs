// Taking down the raised hand of one wait, and stopping all movement in the forest.
import assert from "node:assert/strict";
import { open, waitForFloor } from "./harness.mjs";

const label = (p) => p.page.locator("#robot-task-label").textContent();
const lower = (p) => p.page.locator("#robot-lower");

async function start(options) {
  const p = await open(options);
  if (options?.controlledTime === "paused") await p.page.clock.runFor(600);
  else await p.page.waitForTimeout(600);
  return Object.assign(p, {
    choose: async (id) => {
      await p.page.locator(`.worksite[data-desk=${id}]`).click();
      await p.ok("bubble", () => p.page.locator("#robot-bubble").isVisible());
    },
    mark: (i) => async () => (await p.see(i)).mark,
    stage: () => p.page.locator("#stage").screenshot(),
    // The forest alone, without the signs and marks over it.
    forest: async () => {
      const style = await p.page.addStyleTag({ content: "#placards, #robot-bubble, #attention { visibility: hidden !important }" });
      await p.page.evaluate(() => new Promise(requestAnimationFrame));
      const picture = await p.page.locator("#stage").screenshot();
      await style.evaluate((one) => one.remove());
      return picture;
    },
  });
}

export async function loweredHand() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  await p.wait(3, "permission", 70, false, true);
  await p.ok("raised", p.mark(3), "승인 필요");
  await p.choose("w3");
  assert.equal(await lower(p).textContent(), "10분 내리기");
  const raised = await p.forest();
  // Hiding the bubble for the picture dropped the focus.
  await page.focus("#robot-open");
  await page.keyboard.press("Tab");
  assert.equal(await p.focus(), "robot-lower");
  // Held down, as is easy to do: none of it reaches the session.
  for (let n = 0; n < 4; n++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.equal(await p.focus(), "robot-lower");
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  // At once: the hand and its mark. The number, the list and the reason stay.
  assert.equal((await p.see(3)).mark, undefined);
  assert((await p.see(3)).label.includes("승인 필요, 잠시 내림"));
  assert.deepEqual([await lower(p).textContent(), await lower(p).getAttribute("aria-disabled")], ["잠시 내림", "true"]);
  assert.equal(await label(p), "확인 필요 · 1분째");
  assert(!raised.equals(await p.forest()), "the hand is still up");
  assert.equal(await p.count(), "확인 필요 1");
  await p.shot("lowered-1");
  await page.click("#attention-toggle");
  assert.deepEqual(await p.rows(), ["고사리 승인을 기다리는 중 · 1분째 · 잠시 내림"]);
  await p.shot("lowered-2-list");
  await page.keyboard.press("Escape");
  // The key goes to whoever the list shows, a lowered hand too.
  await page.keyboard.press("Meta+j");
  await p.ok("lowered, by key", async () => [await page.locator("#robot-title").textContent(), await p.focus()], ["고사리", "robot-open"]);
  await page.keyboard.press("Escape");
  // Neither a failed read nor a new list raises it.
  await page.evaluate(() => { fake.fail = true; });
  await p.ok("unread", p.count, null);
  await page.evaluate(() => { fake.fail = false; });
  await p.ok("read again", p.count, "확인 필요 1");
  await page.click("#refresh");
  await page.waitForTimeout(300);
  assert.equal((await p.see(3)).mark, undefined);
  // After ten minutes it comes back once. The second time it stays down.
  await p.wait(3, "permission", 669, true, true);
  await p.ok("confirmed wait is one second short", async () =>
    (await page.locator(".caller-reason").textContent()).includes("11분째"));
  assert.equal((await p.see(3)).mark, undefined);
  await p.wait(3, "permission", 670, true, true);
  await p.ok("back", p.mark(3), "승인 필요");
  await p.choose("w3");
  assert.equal(await lower(p).textContent(), "계속 내리기");
  await lower(p).dblclick();
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  await p.wait(3, "permission", 90_000, true);
  await p.ok("later", async () => (await label(p)).includes("25시간째"));
  assert.equal((await p.see(3)).mark, undefined);
  // The page loads again while the sessions live on.
  await page.evaluate(() => sessionStorage.setItem("test-waits", JSON.stringify([fake.waits, fake.waited])));
  await page.addInitScript(() => {
    const saved = sessionStorage.getItem("test-waits");
    if (saved) [fake.waits, fake.waited] = JSON.parse(saved);
  });
  await page.reload();
  await p.ok("counted again", p.count, "확인 필요 1");
  await page.waitForTimeout(300);
  assert.equal((await p.see(3)).mark, undefined);
  assert.equal(await page.locator("#announcements").textContent(), "");
  await p.choose("w3");
  // The next question of the same resident is shown at once.
  await p.wait(3, "permission", 0);
  await p.ok("next", p.mark(3), "승인 필요");
  assert.equal(await lower(p).textContent(), "10분 내리기");
}

// The wait ends, or cannot be read, while the button that is about to be pressed has the focus.
export async function loweredFocus() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  await p.wait(3, "permission", 70);
  await p.ok("raised", p.mark(3), "승인 필요");
  await p.choose("w3");
  await lower(p).focus();
  await page.evaluate(() => { fake.fail = true; });
  await p.ok("gone", () => lower(p).isVisible(), false);
  assert.equal(await p.focus(), "robot-bubble");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  await page.keyboard.press("Tab");
  assert.equal(await p.focus(), "robot-open");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#robot-bubble").isVisible(), false);
}

// News held back by a dialog is not lost when its wait is out of reach for a moment.
export async function loweredNews() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  await page.click("#add-desk");
  await p.wait(3, "permission", 5);
  await p.ok("waits", p.count, "확인 필요 1");
  const wait = await page.evaluate(() => { const wait = fake.waits[3]; fake.waits[3] = null; return wait; });
  await p.ok("out of reach", p.count, null);
  await page.evaluate((wait) => { fake.waits[3] = wait; }, wait);
  await p.ok("the same again", p.count, "확인 필요 1");
  await page.click("#create-cancel");
  await p.ok("told", () => page.locator("#announcements").textContent(), "고사리, 승인을 기다리는 중");
  // Once told it stays told, although the news held back meanwhile was of something else.
  await page.click("#add-desk");
  await page.evaluate(() => { fake.states[3] = "unknown"; });
  await p.ok("unknown", async () => { await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); return (await p.see(3)).label.includes("상태 미확인"); });
  await page.evaluate(() => { fake.states[3] = "running"; document.dispatchEvent(new Event("visibilitychange")); });
  await p.ok("the same wait", p.mark(3), "승인 필요");
  await page.click("#create-cancel");
  await page.waitForTimeout(400);
  assert.equal(await page.locator("#announcements").textContent(), "고사리, 승인을 기다리는 중");
  // An answer is left from before the question. Failing to read says nothing about either.
  await p.set(3, "done");
  for (let n = 0; n < 2; n++) {
    await page.evaluate(() => { fake.fail = true; });
    await p.ok("unread", p.count, null);
    await page.evaluate(() => { fake.fail = false; });
    await p.ok("read", p.count, "확인 필요 1");
  }
  assert(!(await page.locator("#announcements").textContent()).includes("응답을 마치고"));
}

export async function loweredRaces() {
  const p = await start({ reducedMotion: "reduce", controlledTime: "paused" });
  const { page } = p;
  const hold = () => page.evaluate(() => {
    fake.heldActivityCall = null;
    fake.hold = new Promise((ok) => { window.release = () => { fake.hold = null; ok(); }; });
  });
  const held = () => page.evaluate(() => Number.isInteger(fake.heldActivityCall));
  await p.wait(3, "permission", 70);
  await p.ok("raised", p.mark(3), "승인 필요");
  await p.choose("w3");
  // The new question's reply is in flight while the displayed hand goes down.
  await hold();
  const previous = await page.evaluate(() => fake.waits[3][3]);
  await p.wait(3, "permission", 0);
  await p.ok("new activity reply held", held);
  await lower(p).evaluate((button) => button.click());
  assert.equal((await p.see(3)).mark, undefined);
  assert.deepEqual(await page.evaluate(() => fake.nudgeLowered), [{ worktreeId: "w3", number: previous }]);
  await page.evaluate(() => release());
  await p.ok("the new one wins", async () => [await p.mark(3)(), await label(p)], ["승인 필요", "확인 필요 · 방금"]);
  // The next question comes while the key is still held down.
  await lower(p).focus();
  await page.keyboard.down("Enter");
  assert.equal((await p.see(3)).mark, undefined);
  await p.wait(3, "question", 0);
  await p.ok("next question", p.mark(3), "답변 필요");
  await lower(p).focus();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.equal((await p.see(3)).mark, "답변 필요");
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  // The ten minutes end while no answer arrives, and by then it is over.
  await lower(p).click();
  assert.equal((await p.see(3)).mark, undefined);
  await p.wait(3, "question", 595, true);
  await p.ok("almost", async () => (await label(p)).includes("9분째"));
  await hold();
  await p.ok("old activity reply held", held);
  await p.wait(3, null);
  for (let n = 0; n < 50; n++) {
    assert.equal((await p.see(3)).mark, undefined, "raised without asking");
    if (n === 40) await page.click("#refresh");
    await page.clock.runFor(100);
  }
  await page.evaluate(() => release());
  await p.ok("over", p.count, null);
  assert.equal((await p.see(3)).mark, undefined);

  // The row that calls for the user makes the forest lower. Who stands there, and the card with them,
  // move at the next picture, which the paused clock may not have reached yet.
  const pictured = async () => {
    await page.evaluate(() => {
      window.pictured = false;
      // Observers hear in the order they were made, so the forest has asked for its picture first.
      new ResizeObserver((_, observer) => {
        observer.disconnect();
        requestAnimationFrame(() => { window.pictured = true; });
      }).observe(document.querySelector("#floor"));
    });
    await p.ok("the forest is drawn at its size", () => page.evaluate(() => window.pictured));
  };

  // Start an activation on one displayed request and release it over its replacement.
  for (const input of ["pointer", "Space"]) {
    await p.wait(3, "permission", 70);
    await p.ok("old request shown", () => label(p), "확인 필요 · 1분째");
    await pictured();
    await lower(p).focus();
    const before = await page.evaluate(() => fake.nudgeLowered.length);
    if (input === "pointer") {
      const { x, y, width, height } = await lower(p).boundingBox();
      const point = { x: x + width / 2, y: y + height / 2 };
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await p.wait(3, "permission", 0);
      await p.ok("new request under the pointer", () => label(p), "확인 필요 · 방금");
      assert(await lower(p).evaluate((button, { x, y }) => button.contains(document.elementFromPoint(x, y)), point));
      await page.mouse.up();
    } else {
      await page.keyboard.down(input);
      await p.wait(3, "permission", 0);
      await p.ok("new request during Space", () => label(p), "확인 필요 · 방금");
      await page.keyboard.up(input);
    }
    assert.equal((await p.see(3)).mark, "승인 필요", input);
    assert.equal(await page.evaluate(() => fake.nudgeLowered.length), before, input);
    assert.equal(await p.focus(), "robot-bubble", input);

    // A fresh activation on the new button is still accepted.
    if (input === "pointer") await lower(p).click();
    else await lower(p).press(input);
    assert.equal((await p.see(3)).mark, undefined, input);
  }
}

export async function stoppedMovement() {
  const p = await start({ controlledTime: "paused", seats: [
    { id: "w0", project: "숲", kind: "mushroom", site: 0, seat: 0 },
    { id: "w6", project: "숲", kind: "mushroom", site: 0, seat: 1 },
    { id: "w3", project: "숲", kind: "fish", site: 1, seat: 0 },
  ] });
  const { page } = p;
  const still = page.locator("#still");
  const moves = async () => {
    // Run the next virtual animation frame so the picture reflects the last change.
    await page.clock.runFor(16);
    const a = await p.stage();
    await page.clock.runFor(700);
    return !a.equals(await p.stage());
  };
  await p.wait(0, "permission", 5);
  await p.wait(6, "question", 5);
  await p.ok("raised", p.mark(6), "답변 필요");
  await page.mouse.move(0, 0);
  assert.equal(await moves(), true);
  await still.click();
  await page.mouse.move(0, 0);
  assert.equal(await still.getAttribute("aria-pressed"), "true");
  assert.equal(await moves(), false);
  assert.deepEqual([await p.mark(0)(), await p.mark(6)()], ["승인 필요", "답변 필요"]);
  // New states are still shown, and nobody walks to a seat.
  await p.set(3, "done");
  await p.until(3, (seen) => seen.log && !seen.out);
  assert.equal(await moves(), false);
  await p.shot("still-1");
  await page.reload();
  await page.waitForSelector(".resident:not([hidden])", { state: "attached" });
  await waitForFloor(page, true);
  await page.clock.runFor(800);
  assert.equal(await still.getAttribute("aria-pressed"), "true");
  assert.equal(await moves(), false);
  await still.click();
  assert.equal(await moves(), true);
  // The system setting stops movement. Once it is off, the button can pause movement again.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await still.waitFor({ state: "hidden" });
  assert.equal(await moves(), false);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await still.click();
  assert.equal(await moves(), false);
}

// The button leaves while it has the focus.
export async function stoppedFocus() {
  const p = await start();
  await p.page.click("#still");
  await p.page.waitForTimeout(500);
  await p.page.focus("#still");
  await p.page.emulateMedia({ reducedMotion: "reduce" });
  await p.ok("the focus went on", p.focus, "room-select", 1000);
}
