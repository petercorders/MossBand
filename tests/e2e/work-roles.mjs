import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const kinds = ["chop", "haul", "cook", "water", "gather", "fish", "mushroom", "basket"];

export async function workRolesFollowTheSession() {
  const seats = kinds.flatMap((kind, site) => Array.from({ length: 4 }, (_, seat) => ({
    id: `w${site * 4 + seat}`, project: "Grove", kind, site: site + 1, seat,
  })));
  const names = seats.map((_, index) => `Resident ${index + 1}`);
  const p = await open({ seats, names, project: "Grove", locale: "en-US", reducedMotion: "reduce" });
  const { page } = p;
  for (const index of kinds.map((_, site) => site * 4 + 1)) {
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
    viewport: { width: 1440, height: 540 }, forestTime: new Date("2026-07-26T00:00:00Z"), timezoneId: "UTC",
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

export async function newCraftSeatsSurviveSixKindSave() {
  const p = await open({ project: "Grove", locale: "en-US", reducedMotion: "reduce" });
  const { page } = p;
  const keys = ["agent-office.resident-seats", "agent-office.resident-seat-notes", "agent-office.resident-craft-notes"];
  const read = () => page.evaluate((keys) => keys.map((key) => JSON.parse(localStorage.getItem(key))), keys);
  await p.ok("all twelve residents have seats", async () => (await read())[0]?.length, 12);
  const [seats, , craftNotes] = await read();
  assert.deepEqual(craftNotes.map(({ id, kind }) => [id, kind]), [["w6", "mushroom"], ["w7", "basket"]]);
  const places = () => page.evaluate(() => fake.newsActions?.findLast(({ kind }) => kind === "places")?.places);
  await p.ok("mushroom and basket places reach the news board", async () => {
    const current = await places();
    return [current?.w6, current?.w7];
  }, ["mushroom", "basket"]);

  // The previous release keeps the seats as water and haul and rewrites only its own kind notes.
  const standIns = ["chop", "haul", "water", "fish"];
  assert(seats.every(({ kind }) => standIns.includes(kind)));
  await page.addInitScript((legacyNotes) => localStorage.setItem(legacyNotes, "[]"), keys[1]);
  await page.reload();
  await p.ok("new kinds restored after reload", async () => {
    const current = await places();
    return [current?.w6, current?.w7];
  }, ["mushroom", "basket"]);
  const [kept, , recoveredNotes] = await read();
  assert.deepEqual(kept, seats);
  assert.deepEqual(recoveredNotes, craftNotes);

  // The old fallback writes its seats and notes to this window and leaves the newer notes on disk.
  await page.evaluate((keys) => {
    sessionStorage.setItem(keys[0], localStorage.getItem(keys[0]));
    sessionStorage.setItem(keys[1], "[]");
    sessionStorage.removeItem(keys[2]);
  }, keys);
  await page.reload();
  await p.ok("the fallback uses the craft notes too", async () => {
    const current = await places();
    return [current?.w6, current?.w7];
  }, ["mushroom", "basket"]);
}

export async function craftWaitsInRainAndKeepsItsNameInBothLanguages() {
  const names = ["Fern", "Willow"];
  const project = "Grove";
  const seats = ["mushroom", "basket"].map((kind, i) => ({ id: `w${i}`, kind, site: i, seat: 0, project }));
  const p = await open({ controlledTime: "paused", seats, names, project, locale: "en-US", forestSeed: 41,
    forestTime: new Date("2026-07-22T10:30:00Z") });
  const { page } = p;
  await page.locator("#forest-rain").waitFor({ state: "visible" });
  await page.evaluate(() => {
    localStorage.setItem("fixture.forest-news", JSON.stringify({ seen: 0, storage: "ready", entries: [
      { number: 1, kind: "finished", place: "mushroom", at: Date.now(), resident: { id: "w0", checkout: "0", name: "Fern", project: "Grove" } },
      { number: 2, kind: "finished", place: "basket", at: Date.now(), resident: { id: "w1", checkout: "1", name: "Willow", project: "Grove" } },
    ] }));
    newsChanged();
  });
  await page.locator("#forest-news").click();
  const news = page.locator("#forest-news-entries");
  await news.getByText(/the mushroom logs/).waitFor();
  await news.getByText(/the basketry clearing/).waitFor();
  await page.evaluate(() => chooseLanguage("ko"));
  await news.getByText(/버섯 통나무/).waitFor();
  await news.getByText(/바구니 공방/).waitFor();
  await page.keyboard.press("Escape");
  await page.evaluate(() => chooseLanguage("en"));

  for (const [i, name] of names.entries()) {
    await p.wait(i, "permission");
    await p.until(i, ({ mark, hidden, out }) => mark === "Needs approval" && !hidden && !out);
    const sign = page.locator(`.worksite[data-desk=w${i}]`);
    assert.match(await sign.innerText(), new RegExp(name));
    await sign.click();
    await page.locator("#robot-task-text").getByText("Waiting for approval").waitFor();
    await page.keyboard.press("Escape");
    await p.wait(i, null);
    await p.until(i, ({ mark, out }) => !mark && !out);
  }
}

export async function basketWeaversRiseAndReturnToTheirMats() {
  const names = ["Willow", "Rowan"];
  const project = "Grove";
  const seats = names.map((_, i) => ({ id: `w${i}`, kind: "basket", site: 0, seat: i + 1, project }));
  const p = await open({ controlledTime: "paused", seats, names, project, locale: "en-US", forestSeed: 41,
    forestTime: new Date("2026-07-22T10:30:00Z") });
  const { page } = p;
  await page.locator("#forest-rain").waitFor({ state: "visible" });
  const height = async (i) => (await page.locator(`.resident[data-desk=w${i}]`).boundingBox())?.height ?? 0;
  const seated = await Promise.all(names.map((_, i) => height(i)));
  assert(seated.every((value) => value > 0));
  for (const steady of [false, true]) {
    if (steady) await page.emulateMedia({ reducedMotion: "reduce" });
    for (const [i, low] of seated.entries()) {
      await p.wait(i, "permission");
      await p.ok("stands to call in the rain", async () => {
        const { out, mark } = await p.see(i);
        return !out && mark === "Needs approval" && (await height(i)) > low + 14;
      });
      if (!steady && i === 0) await p.shot("basket-weaver-calling-in-rain");
      await p.wait(i, null);
      await p.ok("returns to the mat", async () => Math.abs(await height(i) - low) < 4 && !(await p.see(i)).mark);
    }
  }
}
