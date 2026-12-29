// A window that is out of sight asks nothing, draws nothing and moves nobody, and catches up at once.
import assert from "node:assert/strict";
import { advanceUntil, floorDrawn, open } from "./harness.mjs";

async function start(options) {
  const p = await open(options);
  const { page } = p;
  await page.evaluate(() => {
    window.draws = 0;
    for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
      const real = WebGL2RenderingContext.prototype[name];
      WebGL2RenderingContext.prototype[name] = function (...args) { window.draws++; return real.apply(this, args); };
    }
  });
  const read = () => page.evaluate(() => ({ activity: fake.calls, snapshots: fake.snapshots, draws: window.draws }));
  const turn = (hidden) => page.evaluate((hidden) => {
    window.hiddenNow = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  const place = async () => { const { x, y } = await p.see(0); return [Math.round(x), Math.round(y)]; };
  // A finished answer sends the resident walking to the log, so there is movement to stop.
  const walking = async () => {
    await p.set(0, "done");
    await p.until(0, (seen) => seen.out && !seen.log);
  };
  return Object.assign(p, { read, turn, place, walking });
}

export async function hiddenStops() {
  const p = await start({ controlledTime: "paused" });
  const { page } = p;
  await p.walking();
  const before = await p.place();
  await p.ok("moving", async () => String(await p.place()) !== String(before));
  await p.turn(true);
  // Whatever had already left is let in.
  await page.clock.runFor(300);
  const at = await p.read();
  const where = await p.place();
  // Longer than both periods: activity every second and the workspace every four.
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.clock.runFor(5600);
  assert.deepEqual(await p.read(), at);
  assert.deepEqual(await p.place(), where);
  await p.turn(false);
  await p.ok("asks and draws again", async () => {
    const now = await p.read();
    return [now.activity > at.activity, now.snapshots > at.snapshots, now.draws > at.draws];
  }, [true, true, true]);
  await p.ok("moves on", async () => String(await p.place()) !== String(where));
  // A read that is still out when the window leaves sets no next one.
  await page.evaluate(() => gate("snapshot"));
  await page.click("#refresh");
  await p.turn(true);
  await page.evaluate(() => fake.release.snapshot());
  await page.clock.runFor(300);
  const after = (await p.read()).snapshots;
  await page.clock.runFor(5600);
  assert.equal((await p.read()).snapshots, after);
}

// Every picture with whose hand was up in it.
const watchPictures = (page) => page.evaluate(() => {
  window.pictures = [];
  window.firstPictureAt = null;
  let clock = 0;
  const real = WebGL2RenderingContext.prototype.clear;
  WebGL2RenderingContext.prototype.clear = function (...args) {
    // One picture clears more than once: its shadows first.
    const now = performance.now();
    if (now - clock > 5) {
      window.firstPictureAt ??= now;
      pictures.push([...document.querySelectorAll(".resident[data-waiting]:not([hidden])")].map((one) => one.dataset.desk));
    }
    clock = now;
    return real.apply(this, args);
  };
});

// Whoever stopped waiting while the window was out of sight does not raise a hand when it is back.
export async function hiddenWaits() {
  const p = await start({ controlledTime: "paused" });
  const { page } = p;
  const pictures = () => page.evaluate(() => {
    firstPictureAt = null;
    return pictures.splice(0);
  });
  await p.wait(0, "permission");
  await p.ok("raised", async () => (await p.see(0)).mark, "승인 필요");
  await p.turn(true);
  await page.clock.runFor(300);
  await p.wait(0, null);
  await p.wait(3, "question");
  await watchPictures(page);
  await page.evaluate(() => { fake.hold = new Promise((ok) => { fake.answer = () => { fake.hold = undefined; ok(); }; }); });
  // The focus comes first.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.runFor(100);
  assert.deepEqual(await pictures(), [], "drawn before the window was seen");
  await p.turn(false);
  await page.clock.runFor(120);
  assert.deepEqual(await pictures(), [], "drawn without an answer");
  await page.evaluate(() => fake.answer());
  await p.ok("drawn", () => page.evaluate(() => pictures.length > 3));
  for (const hands of await pictures()) assert.deepEqual(hands, ["w3"]);
  // Without an answer the forest does not stand still for long.
  await p.turn(true);
  await page.clock.runFor(300);
  await page.evaluate(() => { fake.hold = new Promise((ok) => { fake.answer = ok; }); });
  await pictures();
  // The forest's own clock: how long after the return its first picture came.
  const wait = async () => {
    const began = await page.evaluate(() => performance.now());
    await p.turn(false);
    await advanceUntil(page, () => page.evaluate(() => firstPictureAt !== null), 3000, "the forest draws on return");
    return page.evaluate((began) => firstPictureAt - began, began);
  };
  const without = await wait();
  assert(without > 200 && without < 700, `${without} ms without an answer`);
  await page.evaluate(() => { fake.hold = undefined; fake.answer(); });
  // The end of an earlier wait does not end a later one.
  await p.turn(true);
  await page.clock.runFor(300);
  await page.evaluate(() => { fake.hold = new Promise((ok) => { fake.answer = ok; }); });
  await pictures();
  await p.turn(false);
  await page.clock.runFor(200);
  await p.turn(true);
  const later = await wait();
  assert(later > 200 && later < 700, `${later} ms after an earlier wait`);
  await page.evaluate(() => { fake.hold = undefined; fake.answer(); });
  // Nor does it wait any longer when it hears that there is none.
  await p.turn(true);
  await page.clock.runFor(300);
  await page.evaluate(() => { fake.hold = Promise.reject("no"); fake.hold.catch(() => undefined); });
  await pictures();
  const refused = await wait();
  assert(refused < 200, `${refused} ms after a refusal`);
  await page.evaluate(() => { fake.hold = undefined; });
}

// In and out of sight again and again, with answers still on their way, and another size meanwhile.
export async function hiddenFlaps() {
  const p = await start({ controlledTime: "paused" });
  const { page } = p;
  await p.walking();
  await page.evaluate(() => { fake.hold = new Promise((ok) => { fake.answer = () => { fake.hold = undefined; ok(); }; }); });
  for (let i = 0; i < 10; i++) {
    await p.turn(i % 2 === 0);
    await page.clock.runFor(50);
  }
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.clock.runFor(50);
  await page.evaluate(() => fake.answer());
  await p.ok("fits the new size", () => floorDrawn(page));
  const before = await p.read();
  const where = await p.place();
  await p.ok("draws", async () => (await p.read()).draws > before.draws);
  await p.ok("moves on", async () => String(await p.place()) !== String(where));
}

// WebKit gives frame times in whole milliseconds, so two frames at 60 Hz may be 32 ms apart.
export async function evenFrames() {
  const p = await start();
  const { page } = p;
  // Somebody who walks is drawn all the time.
  await page.focus("#map");
  await page.keyboard.down("ArrowRight");
  const share = await page.evaluate(async () => {
    const real = requestAnimationFrame;
    let now = performance.now() + 1000;
    let drawn = 0;
    window.requestAnimationFrame = (call) => real(() => {
      window.draws = 0;
      call(now);
      if (window.draws) drawn++;
    });
    const sample = async (frames) => {
      for (let frame = 0; frame < frames; frame++) {
        now += 16;
        await new Promise(real);
      }
    };
    // Present the same 60 Hz stream even when the browser needs longer to render each frame.
    await sample(30);
    drawn = 0;
    const frames = 120;
    await sample(frames);
    return { frames, drawn };
  });
  console.log(`16 ms display cadence: ${share.drawn} forest pictures in ${share.frames} callbacks`);
  // Every second frame, neither every third nor every one.
  assert(share.frames > 20 && Math.abs(share.drawn / share.frames - 0.5) < 0.08, JSON.stringify(share));
}

// A change from outside is on the screen within five seconds, and only the button insists on Git.
export async function periodicRefresh() {
  const p = await start();
  const { page } = p;
  const asked = () => page.evaluate(() => fake.fresh.splice(0));
  const options = () => page.locator("#room-select option").count();
  await p.ok("an unforced list", async () => (await asked()).includes(false));
  const add = (id) => page.evaluate((id) => {
    fake.added.push({ id, projectId: "p0", name: id, project: "숲", branch: id, path: "/x/" + id, state: "idle" });
  }, id);
  const before = await options();
  await add("n1");
  await p.ok("within five seconds", options, before + 1, 5000);
  await asked();
  // Pressed while an earlier list is still on its way: that one is dropped and Git is asked.
  await page.evaluate(() => gate("snapshot"));
  await p.ok("on its way", () => page.evaluate(() => fake.fresh.length), 1);
  await page.click("#refresh");
  await page.evaluate(() => fake.release.snapshot());
  await p.ok("asked again", () => page.evaluate(() => fake.fresh), [false, true]);
  await p.ok("then as before", () => page.evaluate(() => fake.fresh), [false, true, false]);
}
