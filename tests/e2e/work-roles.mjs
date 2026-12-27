import assert from "node:assert/strict";
import { open } from "./harness.mjs";

export async function workRolesFollowTheSession() {
  const seats = ["chop", "haul", "cook"].flatMap((kind, site) => Array.from({ length: 4 }, (_, seat) => ({
    id: `w${site * 4 + seat}`, project: "Grove", kind, site: site + 1, seat,
  })));
  const p = await open({ seats, project: "Grove", locale: "en-US", reducedMotion: "reduce" });
  const { page } = p;
  for (const index of [1, 5, 9]) {
    const id = `w${index}`;
    await page.selectOption("#room-select", id);
    await page.evaluate(() => new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready))));
    const before = await p.until(index, (one) => !one.hidden);
    await p.wait(index, "permission");
    await p.until(index, (one) => one.mark === "Needs approval" && !one.log);
    await page.locator(`.worksite[data-desk=${id}]`).click();
    assert.match(await page.locator("#robot-task").innerText(), /approval/i);
    await page.keyboard.press("Escape");
    await p.set(index, "done");
    await p.wait(index, null);
    await p.until(index, (one) => one.log && !one.mark);
    await p.set(index, "test");
    const back = await p.until(index, (one) => !one.log && !one.mark && !one.out);
    assert.deepEqual([back.x, back.y], [before.x, before.y]);
  }
}
