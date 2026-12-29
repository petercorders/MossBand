// Residents that wait for the user: the raised hand, the list, the bubble and the panel.
import assert from "node:assert/strict";
import { advanceUntil, open, waitForFloor } from "./harness.mjs";

const nothingOpened = async (p) => assert.deepEqual(await p.page.evaluate(() => fake.log.filter((c) => c.startsWith("terminal_"))), []);
export async function list() {
  // Keep the caller tested by Home offscreen as the order of new jobs changes.
  const sites = [[0, "chop"], [2, "haul"], [4, "water"], [1, "fish"], [6, "gather"], [8, "cook"], [10, "mushroom"], [12, "basket"]];
  const seats = Array.from({ length: 12 }, (_, index) => {
    const [site, kind] = sites[index % sites.length];
    return { id: `w${index}`, project: "숲", kind, site, seat: Math.floor(index / sites.length) };
  });
  const p = await open({ seats }); await p.page.waitForTimeout(800);
  assert.equal(await p.count(), null); await p.page.focus("#room-select");
  await p.wait(3, "permission", 10); await p.wait(10, "question", 7500); await p.wait(2, "permission", 200);
  await p.ok("count", p.count, "확인 필요 3"); assert.equal(await p.focus(), "room-select", "focus was taken");
  assert.equal(await p.page.locator("#attention-list").isVisible(), false);
  assert.equal((await p.see(3)).mark, "승인 필요"); assert((await p.see(3)).label.includes("프로세스 실행 중, 승인 필요"));
  await p.page.waitForTimeout(400); await p.shot("wave-1-two-wave");
  await p.page.focus("#attention-toggle"); await p.page.keyboard.press("ArrowDown");
  assert.deepEqual(await p.rows(), ["나루 답변을 기다리는 중 · 2시간 5분째", "여울 승인을 기다리는 중 · 3분째", "고사리 승인을 기다리는 중 · 방금"]);
  assert.equal(await p.focus(), "w10"); await p.page.keyboard.press("End"); assert.equal(await p.focus(), "w3");
  await p.page.keyboard.press("ArrowDown"); assert.equal(await p.focus(), "w3"); await p.page.keyboard.press("ArrowUp"); assert.equal(await p.focus(), "w2"); await p.shot("wave-2-list");
  // A longer waiter appears: the order changes under the focus, which stays on its row.
  await p.wait(5, "question", 300); await p.ok("sorted", async () => (await p.rows()).map((r) => r.split(" ")[0]), ["나루", "개울", "여울", "고사리"]); assert.equal(await p.focus(), "w2");
  // The focused one is answered: focus goes to its neighbour, never elsewhere.
  await p.wait(2, null); await p.ok("gone", async () => (await p.rows()).length, 3); assert.equal(await p.focus(), "w3");
  await p.page.keyboard.press("Home"); assert((await p.see(10)).hidden, "far one is out of view first"); await p.page.keyboard.press("Enter");
  await p.ok("bubble", () => p.page.locator("#robot-bubble").isVisible()); assert.equal((await p.see(10)).hidden, false); assert.equal(await p.focus(), "robot-open");
  assert.equal(await p.page.locator("#attention-list").isVisible(), false); const card = await p.page.locator("#robot-bubble").innerText();
  assert(card.includes("나루") && card.includes("확인 필요 · 2시간 5분째") && card.includes("답변을 기다리는 중") && !card.includes("테스트"), card); await p.page.waitForTimeout(300); await p.shot("wave-3-found-far");
  await p.page.keyboard.press("Escape"); assert.equal(await p.focus(), "attention-toggle"); assert.equal(await p.page.locator("#robot-bubble").isVisible(), false);
  await nothingOpened(p); await p.page.keyboard.press("Enter"); assert.equal(await p.page.locator("#attention-list").isVisible(), true); await p.page.keyboard.press("Escape"); assert.equal(await p.page.locator("#attention-list").isVisible(), false);
  // Everything is answered while the list has focus.
  await p.page.keyboard.press("ArrowDown"); for (const i of [3, 5, 10]) await p.wait(i, null); await p.ok("empty", p.count, null); assert.equal(await p.focus(), "room-select"); assert.equal((await p.see(10)).mark, undefined);

}
export async function panel() {
  const p = await open(); await p.page.waitForTimeout(600);
  await p.page.locator(".worksite[data-desk=w0]").click(); await p.page.click("#robot-open"); await p.page.waitForSelector(".xterm-helper-textarea", { state: "attached" });
  await p.page.locator(".xterm-helper-textarea").focus(); const typing = await p.focus();
  await p.wait(1, "permission", 70); await p.wait(3, "question", 5); await p.ok("count", p.count, "확인 필요 2"); await p.page.waitForTimeout(1200); assert.equal(await p.focus(), typing);
  assert.equal(await p.page.locator("#terminal-title").textContent(), "이끼"); assert.equal(await p.page.evaluate(() => fake.log.filter((c) => c === "terminal_attach").length), 1);
  await p.shot("wave-4-panel"); await p.page.click("#attention-toggle"); await p.page.click("[data-caller=w3]"); assert.equal(await p.page.locator("#terminal-title").textContent(), "이끼");
  await p.wait(1, null); await p.wait(3, null); await p.ok("cleared", p.count, null); assert.equal(await p.focus(), "robot-open"); await p.ok("bubble text", async () => (await p.page.locator("#robot-bubble").innerText()).includes("테스트 실행 중"));
  await p.wait(3, "permission", 5); await p.ok("bubble wait", async () => (await p.page.locator("#robot-bubble").innerText()).includes("승인을 기다리는 중"));
  await p.page.click("#robot-open"); assert.equal(await p.page.locator("#terminal-title").textContent(), "고사리"); assert(!(await p.page.evaluate(() => fake.log)).some((c) => c === "terminal_write" || c === "terminal_start"));

}
export async function signals() {
  const p = await open({ controlledTime: "paused" });
  const { page } = p;
  const resident = (i, match, description) => advanceUntil(page, async () => match(await p.see(i)), 15000, description);
  // Rest after an answer, called back by a question, then rest again.
  await p.set(3, "done"); await resident(3, (s) => s.log, "rests after answering");
  await p.wait(3, "question", 0);
  await resident(3, (s) => s.mark === "답변 필요", "raises a hand for the question");
  assert(!(await p.see(3)).label.includes("응답 완료"));
  await resident(3, (s) => !s.out && !s.log, "returns to work for the question");
  await p.wait(3, null);
  await resident(3, (s) => s.log && !s.mark && s.label.includes("응답 완료"), "rests when the wait ends");
  for (const r of ["interrupted", "quiet", "none", null, "done", "request"]) { await p.set(6, r); await page.clock.runFor(1150); assert.equal((await p.see(6)).mark, undefined, String(r)); assert.equal(await p.count(), null); }
  await p.wait(6, "auth", 3); await page.clock.runFor(1200); assert.equal(await p.count(), null);
  await p.wait(6, "permission", 3); await p.ok("one", p.count, "확인 필요 1");
  await p.page.evaluate(() => { fake.fail = true; }); await p.ok("failed read", p.count, null); await p.page.evaluate(() => { fake.fail = false; }); await p.ok("again", p.count, "확인 필요 1");
  // The process ends while its wait is still in a late answer.
  await p.page.evaluate(() => { fake.heldActivityCall = null; fake.hold = new Promise((ok) => { window.release = ok; }); });
  await p.ok("the old answer is pending", () => page.evaluate(() => Number.isInteger(fake.heldActivityCall)));
  await p.page.evaluate(() => { fake.states[6] = "exited"; }); await p.page.click("#refresh"); await p.ok("ended", p.count, null);
  await p.page.evaluate(() => { fake.states[6] = "running"; fake.reports[6] = "none"; fake.waits[6] = null; }); await p.page.click("#refresh"); await page.clock.runFor(200);
  await p.page.evaluate(() => { fake.hold = null; release(); }); await page.clock.runFor(500); assert.equal(await p.count(), null, "late answer");

}
// The next question follows without a release, reads fail around the answer, and an old answer is late.
export async function sequences() {
  const p = await open(); await p.page.waitForTimeout(600);
  const reasons = async () => (await p.rows()).map((r) => r.split(" · ")[0]);
  await p.wait(2, "permission", 200); await p.ok("first", p.count, "확인 필요 1"); await p.page.click("#attention-toggle");
  await p.wait(2, "question", 0); await p.ok("next question", reasons, ["여울 답변을 기다리는 중"]); assert.equal(await p.count(), "확인 필요 1");
  await p.page.evaluate(() => { fake.fail = true; }); await p.ok("unread", p.count, null);
  await p.wait(2, null); const before = await p.page.evaluate(() => fake.calls); await p.ok("read while failing", async () => (await p.page.evaluate(() => fake.calls)) > before);
  await p.page.evaluate(() => { fake.fail = false; }); const failed = await p.page.evaluate(() => fake.calls); await p.ok("recovered", async () => (await p.page.evaluate(() => fake.calls)) > failed + 1); assert.equal(await p.count(), null);
  // A read that left before the answer is shown until the next one, and no other read overtakes it.
  await p.wait(4, "question", 0); await p.ok("asks", p.count, "확인 필요 1");
  await p.page.evaluate(() => { fake.heldActivityCall = null; fake.hold = new Promise((ok) => { window.release = ok; }); });
  await p.ok("a read is waiting for its reply", () => p.page.evaluate(() => Number.isInteger(fake.heldActivityCall)));
  const held = await p.page.evaluate(() => fake.heldActivityCall);
  await p.wait(4, null);
  await p.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await p.page.waitForTimeout(1300);
  assert.equal(await p.page.evaluate(() => fake.calls), held, "a second read while one is out");
  await p.page.evaluate(() => { fake.hold = null; release(); }); await p.ok("answered", p.count, null);
}
// A forest that is out of view draws nothing, and draws again when it is back.
export async function offscreen() {
  const p = await open({ controlledTime: "paused" });
  await p.page.evaluate(() => { window.draws = 0; for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) { const real = WebGL2RenderingContext.prototype[name]; WebGL2RenderingContext.prototype[name] = function (...args) { window.draws++; return real.apply(this, args); }; } });
  const draws = () => p.page.evaluate(() => window.draws);
  await p.ok("drawing", async () => (await draws()) > 0);
  await p.page.evaluate(() => { document.querySelector("#floor").style.transform = "translateX(-10000px)"; });
  await waitForFloor(p.page, false);
  const before = await draws();
  await p.page.clock.runFor(500);
  assert.equal(await draws(), before, "still");
  await p.page.evaluate(() => { document.querySelector("#floor").style.transform = ""; });
  await waitForFloor(p.page, true);
  await p.ok("again", async () => (await draws()) > before);
}
export async function reduced() {
  const p = await open({ reducedMotion: "reduce", seats: [
    { id: "w0", project: "숲", kind: "chop", site: 0, seat: 0 },
    { id: "w8", project: "숲", kind: "chop", site: 0, seat: 1 },
    { id: "w3", project: "숲", kind: "fish", site: 1, seat: 0 },
  ] });
  await p.page.waitForTimeout(600);
  await p.wait(1, "permission", 65);
  await p.wait(3, "question", 5);
  await p.until(3, (s) => !s.hidden && s.mark === "답변 필요");
  await p.wait(8, "permission", 5);
  await p.until(8, (s) => !s.hidden && s.mark === "승인 필요");
  await p.wait(0, "permission", 5);
  await p.until(0, (s) => !s.hidden && s.mark === "승인 필요");
  await p.page.waitForTimeout(400);
  const stage = p.page.locator("#stage");
  const before = await stage.screenshot();
  await p.page.waitForTimeout(1500);
  assert(before.equals(await stage.screenshot()), "moved");
  await p.shot("wave-5-reduced");
}
export async function motion() {
  const p = await open({ controlledTime: "paused" }); await p.page.clock.runFor(600); for (const i of [0, 3, 6, 9]) await p.wait(i, i % 2 ? "question" : "permission", i * 60); await p.until(3, (s) => s.mark === "답변 필요"); await p.page.clock.runFor(300);
  for (let n = 0; n < 6; n++) { await p.shot(`motion-${n}`); await p.page.clock.runFor(160); }
}
export async function narrow() {
  const p = await open({ viewport: { width: 720, height: 560 } }); for (const i of [0, 1, 5, 11]) await p.wait(i, i % 2 ? "question" : "permission", 100 * i); await p.ok("count", p.count, "확인 필요 4");
  const inside = async (what) => { const o = await p.page.evaluate(() => { const w = document.querySelector(".office").getBoundingClientRect(), l = document.querySelector("#attention-list").getBoundingClientRect(), h = document.querySelector(".office-toolbar").getBoundingClientRect(), t = document.querySelector("#attention-toggle").getBoundingClientRect(); return { ok: l.bottom <= w.bottom && l.right <= w.right && l.height >= 60 && t.top >= h.bottom, l: [l.top, l.bottom, l.height], w: [w.top, w.bottom] }; }); assert(o.ok, what + JSON.stringify(o)); };
  await p.page.click("#attention-toggle"); await inside("closed panel"); await p.shot("wave-6-narrow-list"); await p.page.click("[data-caller=w11]"); await p.ok("bubble", () => p.page.locator("#robot-bubble").isVisible()); await p.shot("wave-7-narrow-bubble");
  await p.page.click("#robot-open"); await p.page.waitForTimeout(500); await p.page.click("#attention-toggle"); await inside("stacked"); await p.shot("wave-8-stacked-list"); await p.page.click("[data-caller=w0]"); await p.ok("bubble", () => p.page.locator("#robot-bubble").isVisible()); await p.shot("wave-9-stacked-bubble");
  await p.page.setViewportSize({ width: 860, height: 560 }); await p.page.waitForTimeout(300); await p.page.click("#attention-toggle"); await inside("side by side"); await p.shot("wave-10-side");
}
export async function flat() {
  const p = await open(); await p.page.waitForTimeout(500); await p.page.evaluate(() => document.querySelector("#floor").dispatchEvent(new Event("webglcontextlost", { cancelable: true })));
  await p.wait(11, "permission", 5); await p.ok("count", p.count, "확인 필요 1"); await p.page.click("#attention-toggle"); await p.page.click("[data-caller=w11]"); await p.ok("bubble", () => p.page.locator("#robot-bubble").isVisible());
  assert((await p.page.locator("#desk-list [data-desk=w11]").innerText()).includes("승인 필요")); await p.shot("wave-11-flat");
}
