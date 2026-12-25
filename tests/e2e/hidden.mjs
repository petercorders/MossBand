// A window that is out of sight asks nothing, draws nothing and moves nobody, and catches up at once.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function start() {
  const p = await open();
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
  const p = await start();
  const { page } = p;
  await p.walking();
  const before = await p.place();
  await p.ok("moving", async () => String(await p.place()) !== String(before));
  await p.turn(true);
  // Whatever had already left is let in.
  await page.waitForTimeout(300);
  const at = await p.read();
  const where = await p.place();
  // Longer than both periods: activity every second and the workspace every four.
  await page.waitForTimeout(5600);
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
  await page.waitForTimeout(300);
  const after = (await p.read()).snapshots;
  await page.waitForTimeout(5600);
  assert.equal((await p.read()).snapshots, after);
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
