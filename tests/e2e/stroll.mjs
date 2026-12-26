// The user's own resident: walked with the arrow keys or a click, and never by a key meant for something else.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const four = ["w0", "w1", "w2", "w3"].map((id, seat) => ({ id, project: "숲", kind: "chop", site: 0, seat }));

async function start(options = {}) {
  const p = await open({ names: ["이끼", "물레", "여울", "고사리"], seats: four, forestSeed: 3, ...options });
  const { page } = p;
  // Where the feet are in the forest, in pixels, and where the view is.
  const at = () => page.evaluate(() => {
    const sign = document.querySelector("#self-sign");
    const { e, f } = new DOMMatrix(getComputedStyle(sign).transform);
    const view = document.querySelector("#map").scrollLeft;
    return { x: e + view, y: f, seen: !sign.hidden, view, sign: sign.hasAttribute("data-sign-hidden") ? "" : sign.textContent };
  });
  await p.ok("the user's resident is there", async () => (await at()).seen);
  const rests = async () => {
    for (let before = await at(); ;) {
      await page.waitForTimeout(200);
      const now = await at();
      if (now.x === before.x && now.y === before.y && now.view === before.view) return now;
      before = now;
    }
  };
  // What a press does within a moment.
  const pressed = async (key) => {
    const before = await rests();
    await page.keyboard.down(key);
    await page.waitForTimeout(350);
    await page.keyboard.up(key);
    const after = await rests();
    return [Math.round(after.x - before.x), Math.round(after.y - before.y)];
  };
  // The bare ground at a place of the picture.
  const ground = async (x, y) => {
    const box = await page.locator("#floor").boundingBox();
    await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
    return x * box.width;
  };
  const news = () => page.locator("#announcements").innerText();
  const title = () => page.evaluate(() => document.querySelector("#robot-bubble").hidden ? null : document.querySelector("#robot-title").textContent);
  const session = () => page.locator("#terminal-panel").isVisible();
  return Object.assign(p, { at, rests, pressed, ground, news, title, session });
}

export async function strollKeys() {
  const p = await start();
  const { page } = p;
  await page.focus("#map");
  const [right, , left, , up] = [await p.pressed("ArrowRight"), 0, await p.pressed("ArrowLeft"), 0, await p.pressed("ArrowUp")];
  assert(right[0] > 25 && Math.abs(right[1]) < 6, `right ${right}`);
  assert(left[0] < -25, `left ${left}`);
  assert(up[1] < -10 && Math.abs(up[0]) < 6, `up ${up}`);
  const down = await p.pressed("ArrowDown");
  assert(down[1] > 10, `down ${down}`);
  for (const key of ["d", "w", "ㅈ", "Shift+ArrowRight", "Alt+ArrowRight", "Control+ArrowRight"]) {
    const before = await p.rests();
    await page.keyboard.press(key, { delay: 200 }).catch(() => page.keyboard.insertText(key));
    assert.deepEqual(await p.rests(), before, key);
  }
  // A key that is still down walks nobody once the focus is elsewhere.
  await page.keyboard.down("ArrowRight");
  await page.waitForTimeout(150);
  await page.focus("#room-select");
  const leaving = await p.at();
  await page.waitForTimeout(700);
  assert((await p.rests()).x - leaving.x < 40, "stops when the focus leaves");
  await page.keyboard.up("ArrowRight");
  // Without any focus the forest listens too.
  await page.evaluate(() => document.activeElement.blur());
  assert((await p.pressed("ArrowRight"))[0] > 25, "from the page itself");
  assert.equal(await p.focus(), "map");
}

// Every place that needs its arrow keys itself.
export async function strollElsewhere() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.sessions.w0 = { id: 20, state: "running", queue: ["PTY w0"], input: "" }; });
  await page.click("#refresh");
  const home = await p.rests();
  const stays = async (where) => {
    for (const key of ["ArrowRight", "ArrowLeft", "ArrowLeft", "ArrowDown", "Enter"]) await page.keyboard.press(key);
    const now = await p.rests();
    assert.deepEqual([now.x - now.view, now.y], [where.x - where.view, where.y]);
  };
  for (const button of ["#room-select", "#still, #daylight", "#refresh"]) {
    await page.locator(button).last().focus();
    for (const key of ["ArrowRight", "ArrowDown"]) await page.keyboard.press(key);
    assert.deepEqual(await p.rests(), home, button);
  }
  await page.focus("#map");
  await page.keyboard.press("Meta+f");
  await p.ok("search", () => page.locator("#search-dialog").isVisible());
  await page.keyboard.type("물");
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft"]) await page.keyboard.press(key);
  assert.deepEqual(await p.rests(), home, "search");
  await page.focus("#search-close");
  await page.keyboard.press("ArrowRight");
  assert.deepEqual(await p.rests(), home, "a button of a dialog");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("ArrowRight");
  assert.deepEqual(await p.rests(), home, "nothing in focus behind a dialog");
  await page.focus("#search-query");
  await page.keyboard.press("Escape");

  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("terminal", () => page.evaluate(() => !!document.activeElement?.classList.contains("xterm-helper-textarea")));
  const beside = await p.rests();
  await stays(beside);
  // Beside a session a lost focus does not turn its keys into steps.
  await page.evaluate(() => document.activeElement.blur());
  await stays(beside);
  await page.click("#terminal-files");
  await p.ok("editor", () => page.locator("dialog.editor").isVisible());
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft"]) await page.keyboard.press(key);
  const now = await p.rests();
  assert.deepEqual([now.x, now.y], [beside.x, beside.y], "editor");
}

export async function strollClick() {
  const p = await start({ reducedMotion: "no-preference" });
  const { page } = p;
  await page.locator(".worksite[data-desk=w1]").click();
  assert.equal(await p.title(), "물레");
  const goal = await p.ground(0.42, 0.88);
  assert.equal(await p.title(), null, "a click on the ground still closes the bubble");
  const path = [];
  const said = [];
  await p.ok("across the creek", async () => {
    const now = await p.at();
    path.push(now);
    said.push(await p.news());
    return Math.abs(now.x - goal) < 3 && path.length > 3 && now.y > path[0].y + 100;
  }, true, 12000);
  assert(path.some((spot) => spot.x > path[0].x + 50 && spot.x < goal - 20), "walks there instead of jumping");
  assert.equal(new Set(said).size, 1, "nothing is said on the way");
  await p.ok("told once", async () => (await p.news()).split("개울 건너 숲길에 왔습니다.").length - 1, 1);
  await page.waitForTimeout(700);
  assert.equal((await p.news()).split("왔습니다").length - 1, 1);
  // Small steps at the same place are no news.
  await page.focus("#map");
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(900);
  assert.equal((await p.news()).split("왔습니다").length - 1, 1, "said again after a small step");
  await p.shot("stroll-1-across");
}

export async function strollTalk() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  await page.focus("#map");
  assert.equal((await p.at()).sign, "나");
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), null, "nobody is near");
  await p.ground(0.33, 0.41);
  await p.ok("offered", async () => (await p.at()).sign, "↵ 이끼에게 말 걸기");
  await p.ok("told", async () => (await p.news()).includes("이끼 옆입니다. Enter로 말을 겁니다."));
  await p.shot("stroll-2-beside");
  // A key that is held opens the bubble and nothing more.
  await page.keyboard.down("Enter");
  assert.equal(await p.title(), "이끼");
  assert.equal(await p.focus(), "robot-open");
  assert.equal((await p.at()).sign, "나", "Enter belongs to the bubble now");
  for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.equal(await p.session(), false);
  await p.shot("stroll-3-talk");
  // Walking on ends the talk, from the bubble too.
  await page.keyboard.press("ArrowLeft");
  assert.equal(await p.title(), null);
  assert.equal(await p.focus(), "map");
  await page.keyboard.press("ArrowRight");
  await p.ok("offered again", async () => (await p.at()).sign, "↵ 이끼에게 말 걸기");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await p.ok("session", p.session);
  assert.equal(await page.locator("#terminal-title").textContent(), "이끼");
}

// Whoever carries logs comes by and leaves again, while the user's resident stands and waits.
export async function strollOffer() {
  const p = await start({ reducedMotion: "no-preference", seats: four.map((seat) => ({ ...seat, kind: "haul" })) });
  await p.ground(0.32, 0.41);
  const middle = () => p.page.evaluate(() => { const box = document.querySelector("#self-sign").getBoundingClientRect(); return Math.round(box.x + box.width / 2); });
  const signs = new Set();
  await p.ok("arrived", async () => { const before = await middle(); await p.page.waitForTimeout(300); return before === await middle(); });
  const stands = await middle();
  await p.ok("offers to talk only while they are near", async () => {
    signs.add((await p.at()).sign);
    return [...signs].sort();
  }, ["↵ 이끼에게 말 걸기", "나"], 20000);
  await p.ok("again", async () => (await p.at()).sign, "나", 10000);
  await p.ok("and again", async () => (await p.at()).sign, "↵ 이끼에게 말 걸기", 10000);
  assert(Math.abs(await middle() - stands) <= 1, "nobody moved for it");
}

// The view goes along, and stays where the user moves it until they walk again.
export async function strollView() {
  const names = Array.from({ length: 12 }, (_, i) => "숲" + i);
  const p = await start({ names, seats: names.map((_, i) => ({ id: "w" + i, project: "숲", kind: "chop", site: Math.floor(i / 4), seat: i % 4 })) });
  const { page } = p;
  const width = (await page.locator("#floor").boundingBox()).width;
  await page.focus("#map");
  await page.keyboard.down("ArrowRight");
  await p.ok("the view goes along", async () => (await p.at()).view > 60, true, 20000);
  const with1 = await p.at();
  assert(with1.seen && with1.x - with1.view < width * 0.9 && with1.x - with1.view > width / 2, JSON.stringify(with1));
  await page.mouse.move(400, 400);
  await page.mouse.wheel(-3000, 0);
  await p.ok("moved by hand", async () => (await p.at()).view, 0);
  // The key repeats while it is held.
  for (let i = 0; i < 7; i++) {
    await page.waitForTimeout(100);
    await page.keyboard.down("ArrowRight");
  }
  assert.equal((await p.at()).view, 0, "a key that is still down does not take the view back");
  await page.keyboard.up("ArrowRight");
  await page.waitForTimeout(700);
  assert.equal((await p.at()).view, 0);
  await page.keyboard.press("ArrowRight", { delay: 100 });
  await p.ok("a new step does", async () => (await p.at()).view > 60);
  // The buttons under the forest know where that is.
  await page.keyboard.down("ArrowRight");
  await p.ok("at the next worksite", () => page.locator("#map-position").textContent().then((text) => text !== "1 / 12"), false, 100);
  await p.ok("far enough", async () => (await p.at()).view > 520, true, 20000);
  await page.keyboard.up("ArrowRight");
  await p.ok("counted", () => page.locator("#map-position").textContent(), "5 / 12");
}

export async function strollStill() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  const jumps = async (what, act) => {
    const before = await p.at();
    await act();
    const after = await p.at();
    assert(Math.hypot(after.x - before.x, after.y - before.y) > 20, what);
    await page.waitForTimeout(400);
    assert.deepEqual(await p.at(), { ...after, sign: (await p.at()).sign }, `${what}: nothing moves afterwards`);
  };
  await page.focus("#map");
  await jumps("key", () => page.keyboard.press("ArrowRight"));
  // Of two keys, letting go of one is no step.
  await page.keyboard.down("ArrowRight");
  await page.keyboard.down("ArrowUp");
  const before = await p.at();
  await page.keyboard.up("ArrowRight");
  assert.deepEqual(await p.at(), before);
  await page.keyboard.up("ArrowUp");
  await jumps("click", () => p.ground(0.42, 0.88));
  await p.ok("told", async () => (await p.news()).includes("개울 건너 숲길에 왔습니다."));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.click("#still");
  await page.focus("#map");
  await jumps("key while paused", () => page.keyboard.press("ArrowLeft"));
}

// Before the first project: beside the card, in every size of the window.
export async function strollFirst() {
  for (const viewport of [{ width: 1280, height: 840 }, { width: 720, height: 560 }]) {
    const p = await start({ first: true, locale: "en-US", viewport });
    const { page } = p;
    const [card, sign] = await Promise.all(["#setup", "#self-sign"].map((id) => page.locator(id).boundingBox()));
    const now = await p.at();
    assert.equal(now.sign, "You");
    assert(sign.x + sign.width < card.x, JSON.stringify({ card, sign }));
    assert.equal(await p.focus(), "BODY");
    assert((await p.pressed("ArrowRight"))[0] > 15);
    assert.equal(await page.locator("#setup").isVisible(), true);
    const help = await page.locator("#map").getAttribute("aria-describedby");
    assert((await page.locator("#" + help).textContent()).startsWith("Use the arrow keys"));
    await p.ok("told", async () => (await p.news()).includes("You are at the forest path."));
  }
}
