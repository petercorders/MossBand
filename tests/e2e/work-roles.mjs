import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const kinds = ["chop", "haul", "cook", "water", "gather", "fish"];

export async function workRolesFollowTheSession() {
  const seats = kinds.flatMap((kind, site) => Array.from({ length: 4 }, (_, seat) => ({
    id: `w${site * 4 + seat}`, project: "Grove", kind, site: site + 1, seat,
  })));
  const names = seats.map((_, index) => `Resident ${index + 1}`);
  const p = await open({ seats, names, project: "Grove", locale: "en-US", reducedMotion: "reduce" });
  const { page } = p;
  for (const index of [1, 5, 9, 13, 17, 21]) {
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

export async function worksiteSignsLeaveRoomForTheCrew() {
  const names = ["Fern", "Moss", "Hazel", "Alder"];
  const seats = kinds.flatMap((kind, site) => names.map((_, seat) => ({
    id: `w${site * names.length + seat}`, project: "Grove", kind, site: site + 1, seat,
  })));
  const { page } = await open({
    seats, names: seats.map(({ seat }) => names[seat]), project: "Grove", locale: "en-US", reducedMotion: "reduce",
    viewport: { width: 1440, height: 540 }, forestTime: new Date("2026-12-26T00:00:00Z"), timezoneId: "UTC",
  });
  for (const [site, kind] of kinds.entries()) {
    const first = site * names.length;
    await page.selectOption("#room-select", `w${first}`);
    const boxes = await page.evaluate(async ({ first, names }) => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return names.map((_, seat) => {
        const id = `[data-desk=w${first + seat}]`;
        const person = document.querySelector(".resident" + id);
        const sign = document.querySelector(".worksite" + id);
        return { sign: sign.getBoundingClientRect().toJSON(), person: person.getBoundingClientRect().toJSON(),
          name: sign.innerText, shown: !person.hidden && !sign.hidden && !sign.hasAttribute("data-sign-hidden") };
      });
    }, { first, names });
    for (const [seat, { name, shown, sign, person }] of boxes.entries()) {
      assert(shown && name.includes(names[seat]), `${kind} seat ${seat} keeps its name`);
      if (seat < 2 && kind !== "fish") {
        assert(sign.top >= person.bottom, `${kind} seat ${seat} leaves the resident above the plate`);
        const personCenter = (person.left + person.right) / 2;
        assert(personCenter >= sign.left && personCenter <= sign.right,
          `${kind} seat ${seat} stands above its own plate`);
      }
    }
  }
}
