// The user's own resident: walked with the arrow keys or a click, and never by a key meant for something else.
import assert from "node:assert/strict";
import { advanceUntil, open, pauseClock } from "./harness.mjs";

const four = ["w0", "w1", "w2", "w3"].map((id, seat) => ({ id, project: "숲", kind: "chop", site: 0, seat }));

async function start(options = {}) {
  const p = await open({ names: ["이끼", "물레", "여울", "고사리"], seats: four, forestSeed: 3, ...options });
  const { page } = p;
  // Use the centered anchor when comparing a resident's position with a ground click.
  const at = ({ center = false } = {}) => page.evaluate((center) => {
    const sign = document.querySelector("#self-sign");
    const { e, f } = new DOMMatrix(getComputedStyle(sign).transform);
    const view = document.querySelector("#map").scrollLeft;
    const x = e + view + (center ? sign.getBoundingClientRect().width / 2 : 0);
    return { x, y: f, seen: !sign.hidden, view, sign: sign.hasAttribute("data-sign-hidden") ? "" : sign.textContent };
  }, center);
  await p.ok("the user's resident is there", async () => (await at()).seen);
  if (options.controlledTime === true) await pauseClock(page, options.forestTime);
  const advance = (ms) => options.controlledTime ? page.clock.runFor(ms) : page.waitForTimeout(ms);
  const rests = async (position = at) => {
    for (let before = await position(); ;) {
      await advance(200);
      const now = await position();
      if (now.x === before.x && now.y === before.y && now.view === before.view) return now;
      before = now;
    }
  };
  // What a press does within a moment.
  const pressed = async (key) => {
    const before = await rests();
    await page.keyboard.down(key);
    await advance(350);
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
  return Object.assign(p, { at, rests, pressed, ground, news, title, session, advance });
}

export async function strollKeys() {
  const p = await start({ controlledTime: true });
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
    if (key === "ㅈ") await page.keyboard.insertText(key);
    else {
      const chord = key.split("+");
      for (const part of chord) await page.keyboard.down(part);
      await p.advance(200);
      for (const part of chord.reverse()) await page.keyboard.up(part);
    }
    assert.deepEqual(await p.rests(), before, key);
  }
  // A key that is still down walks nobody once the focus is elsewhere.
  await page.keyboard.down("ArrowRight");
  await p.advance(150);
  await page.focus("#room-select");
  const leaving = await p.at();
  await p.advance(700);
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

export async function strollRepeatAcrossFocus() {
  const p = await start({ reducedMotion: "reduce", sessions: { w0: { id: 20, state: "running", queue: [], input: "" } } });
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("terminal focus", () => page.evaluate(() => document.activeElement?.matches(".xterm-helper-textarea")));
  await page.keyboard.down("ArrowRight");
  await page.focus("#map");
  const before = await p.rests();
  await page.keyboard.down("ArrowRight");
  assert.deepEqual(await p.rests(), before, "the terminal's repeat does not start walking");
  await page.keyboard.up("ArrowRight");
  await page.keyboard.down("ArrowRight");
  assert((await p.at()).x > before.x + 15, "a fresh press walks");
  await page.focus("#room-select");
  await page.focus("#map");
  const returned = await p.rests();
  await page.keyboard.down("ArrowRight");
  assert.deepEqual(await p.rests(), returned, "returning to the forest requires a fresh press");
  await page.keyboard.up("ArrowRight");
}

export async function strollClick() {
  const p = await start({ controlledTime: "paused", reducedMotion: "no-preference" });
  const { page } = p;
  await page.locator(".worksite[data-desk=w1]").click();
  assert.equal(await p.title(), "물레");
  const goal = await p.ground(0.42, 0.88);
  assert.equal(await p.title(), null, "a click on the ground still closes the bubble");
  const feetAt = () => p.at({ center: true });
  const path = [];
  const said = [];
  await p.ok("across the creek", async () => {
    const now = await feetAt();
    path.push(now);
    said.push(await p.news());
    return Math.abs(now.x - goal) < 3 && path.length > 3 && now.y > path[0].y + 100 || [path[0], now];
  }, true, 12000);
  assert(path.some((spot) => spot.x > path[0].x + 50 && spot.x < goal - 20), "walks there instead of jumping");
  assert.equal(new Set(said).size, 1, "nothing is said on the way");
  await p.ok("told once", async () => (await p.news()).split("개울 건너 숲길에 왔습니다.").length - 1, 1);
  await page.clock.runFor(700);
  assert.equal((await p.news()).split("왔습니다").length - 1, 1);
  assert(Math.abs((await p.rests(feetAt)).x - goal) < 20, "stays at the free place closest to the click");
  // Small steps at the same place are no news.
  await page.focus("#map");
  await page.keyboard.press("ArrowRight");
  await page.clock.runFor(900);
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
  await p.ground(0.34, 0.37);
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

export async function strollTalkToBasketWeaver() {
  const p = await start({ controlledTime: "paused", names: ["이끼"], seats: [{ ...four[0], kind: "basket", seat: 1 }] });
  const { page } = p;
  const height = async () => (await page.locator(".resident[data-desk=w0]").boundingBox())?.height ?? 0;
  const seated = await height();
  assert(seated > 0);
  await p.ground(0.66, 0.37);
  await p.ok("can greet the basket weaver", async () => (await p.at()).sign, "↵ 이끼에게 말 걸기");
  await page.keyboard.press("Enter");
  await p.ok("the basket weaver answers", p.title, "이끼");
  await p.ok("stands from the mat", async () => (await height()) > seated + 14);
  await page.keyboard.press("Escape");
  await p.ok("weaves on the mat again", async () => Math.abs(await height() - seated) < 4 && !(await p.see(0)).out);
}

// Whoever carries logs comes by and leaves again, while the user's resident stands and waits.
export async function strollOffer() {
  const p = await start({ controlledTime: "paused", names: ["이끼"], reducedMotion: "no-preference", seats: [{ ...four[0], kind: "haul" }] });
  await p.ground(0.33, 0.34);
  const position = () => p.at({ center: true });
  const signs = new Set();
  let previous = await position();
  for (let elapsed = 0; ; elapsed += 300) {
    assert(elapsed < 6000, "arrived");
    await p.advance(300);
    const next = await position();
    if (next.x === previous.x && next.y === previous.y && next.view === previous.view) break;
    previous = next;
  }
  const stands = Math.round(previous.x - previous.view);
  await p.ok("offers to talk only while they are near", async () => {
    signs.add((await p.at()).sign);
    return [...signs].sort();
  }, ["↵ 이끼에게 말 걸기", "나"], 20000);
  await p.ok("again", async () => (await p.at()).sign, "나", 10000);
  await p.ok("and again", async () => (await p.at()).sign, "↵ 이끼에게 말 걸기", 10000);
  const end = await position();
  assert(Math.abs(Math.round(end.x - end.view) - stands) <= 1, "nobody moved for it");
}

// Check the same waiting spot with each worker alone, then with both in reach.
export async function strollSteadyOffers() {
  const seats = [four[0], four[2]];
  const names = ["이끼", "여울"];
  const hints = names.map((name) => `↵ ${name}에게 말 걸기`);
  for (const present of [[0], [1], [0, 1]]) {
    const p = await start({ controlledTime: "paused", reducedMotion: "no-preference", names: present.map((index) => names[index]),
      seats: present.map((index, id) => ({ ...seats[index], id: `w${id}` })) });
    await p.ground(0.35, 0.315);
    const expected = present.map((index) => hints[index]);
    await p.ok("offers a nearby worker", async () => expected.includes((await p.at()).sign));
    const chosen = (await p.rests()).sign;
    assert(expected.includes(chosen));
    await p.page.evaluate(() => {
      window.seenOffers = new Promise((done) => {
        const node = document.querySelector("#self-sign");
        const read = () => node.hasAttribute("data-sign-hidden") ? "" : node.textContent;
        const signs = new Set([read()]);
        const observer = new MutationObserver(() => signs.add(read()));
        observer.observe(node, { childList: true, attributes: true, attributeFilter: ["data-sign-hidden"] });
        setTimeout(() => { observer.disconnect(); done([...signs]); }, 3400);
      });
    });
    await p.advance(3400);
    assert.deepEqual(await p.page.evaluate(() => seenOffers), [chosen]);
  }
}

// The view goes along, and stays where the user moves it until they walk again.
export async function strollView() {
  const names = Array.from({ length: 12 }, (_, i) => "숲" + i);
  const p = await start({ controlledTime: "paused", names, seats: names.map((_, i) => ({ id: "w" + i, project: "숲", kind: "chop", site: Math.floor(i / 4), seat: i % 4 })) });
  const { page } = p;
  const width = (await page.locator("#floor").boundingBox()).width;
  await page.focus("#map");
  await page.keyboard.down("ArrowRight");
  await p.ok("the view goes along", async () => (await p.at()).view > 60, true, 20000);
  const with1 = await p.at();
  assert(with1.seen && with1.x - with1.view < width * 0.9 && with1.x - with1.view > width / 2, JSON.stringify(with1));
  await page.mouse.move(400, 400);
  console.log("DIAG WHEEL", await page.evaluate(() => {
    const target = document.elementFromPoint(400, 400);
    return [target?.id, target?.tagName, target?.closest("#map")?.id, document.querySelector("#map").scrollLeft];
  }));
  await page.mouse.wheel(-3000, 0);
  // Chromium delivers the wheel scroll independently of the paused clock.
  await page.waitForFunction(() => document.querySelector("#map").scrollLeft === 0, undefined, { timeout: 6000 });
  // The key repeats while it is held.
  for (let i = 0; i < 7; i++) {
    await page.clock.runFor(100);
    await page.keyboard.down("ArrowRight");
  }
  assert.equal((await p.at()).view, 0, "a key that is still down does not take the view back");
  await page.keyboard.up("ArrowRight");
  await page.clock.runFor(700);
  assert.equal((await p.at()).view, 0);
  await page.keyboard.down("ArrowRight");
  await p.advance(100);
  await page.keyboard.up("ArrowRight");
  await p.ok("a new step does", async () => (await p.at()).view > 60);
  // Three evenly spaced worksites span the scroll range. Aim at the center of
  // the middle one so the camera can finish following after the key is released.
  const siteSpacing = await page.locator("#map").evaluate((map) => (map.scrollWidth - map.clientWidth) / 2);
  const count = () => page.locator("#map-position").textContent();
  assert.equal(await count(), "1 / 12");
  await page.keyboard.down("ArrowRight");
  await p.ok("follows to the middle worksite", async () => (await p.at()).view >= siteSpacing, true, 20000);
  await page.keyboard.up("ArrowRight");
  const { view } = await p.rests();
  assert(Math.abs(view - siteSpacing) < siteSpacing / 2, `stopped at ${view} with worksites ${siteSpacing}px apart`);
  await p.ok("counted the middle worksite", count, "5 / 12");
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
    const p = await start({ first: true, locale: "en-US", viewport, controlledTime: true });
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
    await advanceUntil(page, async () => (await p.news()).includes("You are at the forest path."), 1000, "told the user where they are");
  }
}

// The places on the first bench, and where the feet of whoever sits there are, whatever their sign says.
const seatX = (index) => 569 + index * 56;
const feet = (page) => page.evaluate(() => {
  const box = document.querySelector("#self-sign").getBoundingClientRect();
  return box.x + box.width / 2;
});
const countDraws = (page) => page.evaluate(() => {
  window.draws = 0;
  window.longestDrawGap = 0;
  window.lastDrawnAt = performance.now();
  const real = WebGL2RenderingContext.prototype.clear;
  WebGL2RenderingContext.prototype.clear = function (...args) {
    const now = performance.now();
    window.draws++;
    window.longestDrawGap = Math.max(window.longestDrawGap, now - window.lastDrawnAt);
    window.lastDrawnAt = now;
    return real.apply(this, args);
  };
});

// On a log bench by a click and by Enter, down slowly and then without another picture.
export async function strollSit() {
  const p = await start({
    controlledTime: "paused", reducedMotion: "no-preference", states: ["unknown", "unknown", "unknown", "unknown"],
    // At noon the light does not change either.
    forestTime: new Date("2026-07-26T12:00:00Z"), timezoneId: "UTC",
  });
  const { page } = p;
  await countDraws(page);
  // The live region removes old lines. Count the messages as they are announced.
  await page.evaluate(() => {
    window.benchAnnouncements = 0;
    new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.textContent.includes("의자에 앉았습니다")) window.benchAnnouncements++;
      }
    }).observe(document.querySelector("#announcements"), { childList: true });
  });
  await p.ground(0.48, 0.475);
  await p.ok("told", async () => (await p.news()).includes("통나무 의자에 앉았습니다. 방향키를 누르면 일어납니다."), true, 12000);
  const sits = await p.rests();
  assert(Math.abs(await feet(page) - seatX(1)) < 8, String(await feet(page)));
  assert.equal(sits.sign, "나");
  // A butterfly may come by, but in between the last picture stays.
  let last;
  let quiet = 0;
  for (let elapsed = 0; quiet < 8; elapsed += 150) {
    assert(elapsed < 12_000, "drawn while nothing moves");
    await page.clock.runFor(150);
    const now = await page.evaluate(() => window.draws);
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
  assert.equal(await p.at().then(({ x }) => x), sits.x);
  await p.shot("stroll-4-sits");
  // The forest changes around them, and they stay.
  await page.click("#refresh");
  await page.clock.runFor(300);
  assert.equal((await p.at()).x, sits.x);
  // Any key that walks gets them up, and Enter in front of the bench sits down again.
  await page.focus("#map");
  assert((await p.pressed("ArrowDown"))[1] > 10);
  // Long enough to push against the bench until the view has come to rest too: nothing is drawn any more.
  await page.keyboard.down("ArrowUp");
  await p.advance(2500);
  await page.keyboard.up("ArrowUp");
  await p.ok("offered", async () => (await p.at()).sign, "↵ 앉아서 쉬기");
  await p.ok("offer told", async () => (await p.news()).includes("통나무 의자 앞입니다. Enter로 앉습니다."));
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), null);
  await p.ok("sits again", async () => (await p.at()).sign, "나");
  await p.ok("told again", () => page.evaluate(() => window.benchAnnouncements), 2);
  assert.equal(await page.evaluate(() => fake.log.filter((name) => name.startsWith("terminal_")).length), 0, "no session was touched");
}

// What stands closest ahead is what Enter means, and the sign says it before.
export async function strollOrder() {
  const p = await start({ reducedMotion: "reduce", seats: four.map((seat) => ({ ...seat, kind: "fish", site: 1 })) });
  const { page } = p;
  await page.selectOption("#room-select", "w1");
  await p.rests();
  // Between the signs that stand in front of the bench here.
  await p.ground(0.515, 0.475);
  for (const key of ["ArrowDown", "ArrowUp"]) await page.keyboard.press(key);
  await p.ok("the bench is ahead", async () => (await p.at()).sign, "↵ 앉아서 쉬기");
  await page.keyboard.press("ArrowDown");
  await p.ok("somebody who fishes is ahead", async () => (await p.at()).sign.endsWith("에게 말 걸기"));
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), null);
  await p.ok("sits", async () => (await p.news()).includes("통나무 의자에 앉았습니다."));
  for (const key of ["ArrowDown", "ArrowDown", "Enter"]) await page.keyboard.press(key);
  assert(["물레", "여울"].includes(await p.title()));
}

// The resident whose place it is comes to rest, and finds it free.
export async function strollYield() {
  const p = await start({ reducedMotion: "no-preference", controlledTime: true });
  const { page } = p;
  // The sign is centered on the feet. Its left edge moves when the offer changes its width.
  const position = () => page.evaluate(() => {
    const { x, y, width } = document.querySelector("#self-sign").getBoundingClientRect();
    const view = document.querySelector("#map").scrollLeft;
    return { x: x + width / 2 + view, y, view };
  });
  await p.ground(0.436, 0.475);
  await advanceUntil(page, async () => (await p.news()).includes("의자에 앉았습니다"), 12000, "sits");
  const sits = await p.rests(position);
  assert(Math.abs(sits.x - sits.view - seatX(0)) < 8, String(sits.x - sits.view));
  await p.set(0, "done");
  await advanceUntil(page, async () => (await p.news()).includes("통나무 의자에서 일어나 자리를 비켰습니다."),
    15000, "gets up for them");
  await advanceUntil(page, async () => (await p.see(0)).log, 15000, "the other resident sits");
  const gone = await p.rests(position);
  assert(Math.hypot(gone.x - sits.x, gone.y - sits.y) > 20, JSON.stringify([sits, gone]));
  const theirs = await page.evaluate(() => { const box = document.querySelector(".resident[data-desk=w0]").getBoundingClientRect(); return box.x + box.width / 2; });
  assert(Math.abs(theirs - seatX(0)) < 8, String(theirs));
  await p.shot("stroll-5-made-room");
}

// Whoever waits for the user is not made to nod, and calls as before.
export async function strollMeet() {
  const p = await start({ controlledTime: "paused", reducedMotion: "no-preference" });
  const { page } = p;
  await p.wait(0, "permission");
  await p.ground(0.34, 0.37);
  await p.ok("beside", async () => (await p.at()).sign, "↵ 이끼에게 말 걸기", 12000);
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), "이끼");
  await page.clock.runFor(600);
  assert(!(await p.news()).includes("끄덕입니다"));
  assert.equal((await p.see(0)).mark, "승인 필요");
  await page.keyboard.press("Escape");
  await p.wait(0, null);
  await p.ok("answered", async () => !(await p.see(0)).mark);
  await page.focus("#map");
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), "이끼");
  await p.ok("nods", async () => (await p.news()).includes("이끼: 나를 보고 고개를 끄덕입니다."));
  // From somewhere else a click on the sign is no talk between the two.
  await page.locator(".worksite[data-desk=w1]").click();
  assert.equal(await p.title(), "물레");
  await page.clock.runFor(200);
  assert(!(await p.news()).includes("물레: 나를"));
}

// The same without movement, and in English.
export async function strollSitStill() {
  const p = await start({ reducedMotion: "reduce", locale: "en-US" });
  const { page } = p;
  await countDraws(page);
  await p.ground(0.48, 0.475);
  const sits = await p.at();
  assert(Math.abs(await feet(page) - seatX(1)) < 8, String(await feet(page)));
  await p.ok("told", async () => (await p.news()).includes("You are sitting on the log bench. Press an arrow key to get up."));
  const before = await page.evaluate(() => window.draws);
  await page.waitForTimeout(1200);
  assert.equal(await page.evaluate(() => window.draws), before);
  await page.focus("#map");
  await page.keyboard.press("ArrowDown");
  const up = await p.at();
  assert(up.y - sits.y > 20, JSON.stringify([sits, up]));
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await p.ok("offered", async () => (await p.at()).sign, "↵ Sit down");
  await page.keyboard.press("Enter");
  assert.equal((await p.at()).x, sits.x);
  // Somebody who comes to rest takes their place at once here.
  await p.set(0, "done");
  await p.until(0, (seen) => seen.log);
  assert(Math.abs(await feet(page) - seatX(1)) < 8, "another place on the bench is no reason to get up");
  // From the bench Enter only talks, and nobody gets up for it.
  await p.ok("may talk", async () => (await p.at()).sign, "↵ Talk to 이끼");
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), "이끼");
  await p.ok("nods", async () => (await p.news()).includes("이끼 looks at you and nods."));
  assert(Math.abs(await feet(page) - seatX(1)) < 8);
  await page.keyboard.press("Escape");
  await p.ground(0.436, 0.475);
  assert(Math.abs(await feet(page) - seatX(0)) > 28, "their place is taken");
  // Back at work they leave it free, and coming again they get it at once.
  await p.set(0, "test");
  await p.until(0, (seen) => !seen.log);
  await p.ground(0.436, 0.475);
  assert(Math.abs(await feet(page) - seatX(0)) < 8, String(await feet(page)));
  await p.set(0, "done");
  await p.until(0, (seen) => seen.log);
  assert.equal((await p.at()).sign.endsWith("이끼"), true);
  assert((await p.at()).y > sits.y + 4, "stands in front of the bench");
  await p.ok("told to make room", async () => (await p.news()).includes("You got up from the log bench to make room."));
}

const sessionCalls = (page) => page.evaluate(() => fake.log.filter((name) => name.startsWith("terminal_")).length);
const pictures = (page) => page.evaluate(() => window.draws);

export async function strollWorksiteDisappears() {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const p = await start({
      controlledTime: "paused", names: ["숲 입구", "숲 가장자리"], seats: [four[0], { ...four[1], site: 3 }],
      states: ["unknown", "unknown"], reducedMotion,
      forestTime: new Date("2026-07-26T12:00:00Z"), timezoneId: "UTC",
    });
    const { page } = p;
    await page.selectOption("#room-select", "w1");
    await p.ok("at the outer worksite", async () => (await p.at()).view > 1000);
    await p.ground(0.436, 0.475);
    await p.ok("sits at the outer worksite", async () => (await p.news()).includes("통나무 의자에 앉았습니다."), true, 18000);
    const sitting = await p.rests();
    await countDraws(page);
    for (let elapsed = 0; ; elapsed += 250) {
      assert(elapsed < 6000, "the forest is resting");
      const before = await pictures(page);
      await p.advance(250);
      if (await pictures(page) === before) break;
    }
    await page.evaluate(() => {
      window.draws = 0;
      fake.missingRooms = ["w0", "w1"];
      document.querySelector("#refresh").click();
    });
    await p.ok("returns to the shortened forest and draws", async () => {
      const at = await p.at();
      return at.view === 0 && at.seen && at.sign === "나" && at.x > 900 && at.x < 1280 && await pictures(page) > 0;
    });
    await p.ok("leaving the seat and the new location are announced", async () => {
      const news = await p.news();
      return news.includes("통나무 의자에서 일어나") && news.includes("숲길에 왔습니다.");
    });
    assert((await p.at()).x < sitting.x - 500);
    await p.shot(`stroll-worksite-gone-${reducedMotion}`);
  }
}

// Fishing and watering by a click and by Enter. In between the last picture stays, and a step puts the tool away.
export async function strollPastimes() {
  for (const { at, begin, taken, away, back, lull } of [
    { at: [0.74, 0.65], begin: "↵ 낚시하기", taken: "개울에 낚싯대를 드리웠습니다. 방향키를 누르면 그만둡니다.", away: "ArrowUp", back: "ArrowDown", lull: 4000 },
    { at: [0.375, 0.42], begin: "↵ 꽃에 물 주기", taken: "길가 꽃에 물을 줍니다. 방향키를 누르면 그만둡니다.", away: "ArrowLeft", back: "ArrowRight", lull: 1300 },
  ]) {
    // Give each activity the same forest and wildlife schedule.
    const p = await start({
      reducedMotion: "no-preference", states: ["unknown", "unknown", "unknown", "unknown"],
      controlledTime: true,
      forestTime: new Date("2026-07-26T12:00:00Z"), timezoneId: "UTC",
    });
    const { page } = p;
    await countDraws(page);
    await p.ground(...at);
    const times = async () => (await p.news()).split(taken).length - 1;
    await advanceUntil(page, async () => await times() === 1, 12000, `${begin}: told`);
    const there = await p.rests();
    assert.equal(there.sign, "나", "no name of a session and nothing to press");
    await page.evaluate(() => { window.longestDrawGap = 0; window.lastDrawnAt = performance.now(); });
    // A butterfly may come by in one of the lulls.
    await advanceUntil(page, () => page.evaluate((ms) =>
      Math.max(window.longestDrawGap, performance.now() - window.lastDrawnAt) > ms, lull),
      20_000, `${begin}: the forest keeps the last picture`);
    const last = await pictures(page);
    await advanceUntil(page, async () => await pictures(page) > last + 15, 8000, `${begin}: goes on after it`);
    assert.equal((await p.at()).x, there.x);
    await page.focus("#map");
    const step = await p.pressed(away);
    assert(Math.hypot(...step) > 10, `${begin}: walks on`);
    await p.pressed(back);
    await advanceUntil(page, async () => (await p.at()).sign === begin, 2000, `${begin}: offered`);
    await page.keyboard.press("Enter");
    await advanceUntil(page, async () => (await p.at()).sign === "나", 12000, `${begin}: again`);
    await advanceUntil(page, async () => await times() > 0 && Math.abs((await p.at()).x - there.x) < 1, 12000, `${begin}: told again`);
    await p.shot(`stroll-6-${begin.includes("낚시") ? "fishes" : "waters"}`);
    assert.equal(await p.title(), null);
    assert.equal(await sessionCalls(page), 0);
  }
}

// The same without movement, and in English: one picture, and then none.
export async function strollPastimesStill() {
  const p = await start({ reducedMotion: "reduce", locale: "en-US", controlledTime: true });
  const { page } = p;
  await countDraws(page);
  for (const { at, begin, taken, free, away } of [
    { at: [0.74, 0.65], begin: "↵ Fish here", taken: "Your line is in the creek. Press an arrow key to stop.", free: "On the bank of the creek. Press Enter to fish.", away: "ArrowUp" },
    { at: [0.41, 0.665], begin: "↵ Fish here", taken: "Your line is in the creek. Press an arrow key to stop.", free: "On the bank of the creek. Press Enter to fish.", away: "ArrowUp", across: true },
    { at: [0.62, 0.42], begin: "↵ Water the flowers", taken: "You are watering the flowers. Press an arrow key to stop.", free: "By the flowers along the path. Press Enter to water them.", away: "ArrowRight" },
  ]) {
    // From the other bank a click on the water means the bank they are on.
    if (at[0] === 0.41) await p.ground(0.42, 0.88);
    await p.ground(...at);
    const there = await p.at();
    assert.equal(there.sign, "You");
    await advanceUntil(page, async () => (await p.news()).includes(taken), 1000, `${begin}: told`);
    // The one picture of it.
    await p.advance(200);
    const before = await pictures(page);
    await p.advance(700);
    assert.equal(await pictures(page), before, `${begin}: nothing is drawn`);
    await page.focus("#map");
    await page.keyboard.press(at[0] === 0.41 ? "ArrowDown" : away);
    const gone = await p.at();
    assert(Math.hypot(gone.x - there.x, gone.y - there.y) > 10, begin);
    assert.equal(gone.sign, begin);
    await advanceUntil(page, async () => (await p.news()).includes(free), 1000, `${begin}: offer told`);
    await page.keyboard.press("Enter");
    assert.deepEqual(await p.at(), { ...there, view: (await p.at()).view });
  }
  assert.equal(await sessionCalls(page), 0);
  // The button that stops all movement does the same as the setting of the Mac.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.click("#still");
  await p.advance(300);
  const before = await pictures(page);
  await p.advance(900);
  assert.equal(await pictures(page), before);
}

// Between the flowers and somebody at work the one ahead is meant. Whoever waters flowers only talks.
export async function strollBetween() {
  const p = await start({ reducedMotion: "reduce" });
  const { page } = p;
  await p.ground(0.33, 0.41);
  assert.equal((await p.at()).sign, "↵ 꽃에 물 주기");
  await page.focus("#map");
  await page.keyboard.press("ArrowUp");
  assert.equal((await p.at()).sign, "↵ 이끼에게 말 걸기");
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), "이끼");
  await page.keyboard.press("Escape");
  await page.focus("#map");
  await page.keyboard.press("ArrowDown");
  assert.equal((await p.at()).sign, "↵ 꽃에 물 주기");
  await page.keyboard.press("Enter");
  assert.equal(await p.title(), null);
  const waters = await p.at();
  await page.keyboard.press("Enter");
  assert.deepEqual([await p.title(), (await p.at()).x], [null, waters.x], "too far away to talk, and nothing else happens");
}

const boxes = (page) => page.evaluate(() => {
  const box = (selector) => { const { left, top, right, bottom } = document.querySelector(selector).getBoundingClientRect(); return { left, top, right, bottom }; };
  const sign = box("#self-sign");
  const middle = (sign.left + sign.right) / 2;
  // The body above the feet, as tall as the residents beside it.
  const other = box(".resident[aria-expanded=true]");
  const tall = other.bottom - other.top;
  return {
    card: box("#robot-bubble"), other, stage: box("#floor"), feet: { x: middle, y: sign.top - 8 },
    self: { left: middle - tall * 0.27, right: middle + tall * 0.27, top: sign.top - 8 - tall * 0.95, bottom: sign.top - 8 },
    side: document.querySelector("#robot-bubble").dataset.side,
  };
});
const cover = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

// Both residents are seen from wherever the user talks to somebody.
export async function strollBubble() {
  for (const [viewport, session] of [[{ width: 1280, height: 840 }], [{ width: 720, height: 560 }], [{ width: 1100, height: 700 }, true], [{ width: 720, height: 560 }, true]]) {
    const p = await start({ reducedMotion: "reduce", viewport });
    const { page } = p;
    if (session) {
      await page.evaluate(() => { fake.attach = null; fake.sessions.w3 = { id: 20, state: "running", queue: [], input: "" }; });
      await page.locator(".worksite[data-desk=w3]").evaluate((button) => button.click());
      await page.click("#robot-open");
      await p.ok("session", p.session);
      await p.rests();
    }
    const scale = await page.locator(".resident[data-desk=w0]").evaluate((node) => node.getBoundingClientRect().width / 1.02);
    const sides = new Set();
    for (const id of ["w0", "w2"]) {
      for (const [dx, dy] of [[0, -1.0], [0, 0.8], [-1.3, 0], [1.3, 0], [-0.9, 0.6], [0.9, -0.6]]) {
        const where = `${viewport.width}${session ? " beside a session" : ""} ${id} ${dx},${dy}`;
        await page.evaluate(([id, x, y]) => {
          const box = document.querySelector(`.resident[data-desk=${id}]`).getBoundingClientRect();
          document.querySelector("#floor").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: box.x + box.width / 2 + x, clientY: box.bottom + y }));
        }, [id, dx * scale, dy * scale]);
        await page.focus("#map");
        if (!(await p.at()).sign.endsWith("에게 말 걸기")) continue;
        await page.keyboard.press("Enter");
        const { card, self, other, stage, side } = await boxes(page);
        const seen = JSON.stringify({ where, side, card, self, other });
        assert(!cover(card, self), `covers the user's resident: ${seen}`);
        assert(!cover(card, { left: other.left + 4, right: other.right - 4, top: other.top + 4, bottom: other.bottom - 4 }), `covers whom they talk to: ${seen}`);
        assert(card.left >= stage.left && card.right <= stage.right && card.top >= stage.top && card.bottom <= stage.bottom, `out of the forest: ${seen}`);
        sides.add(side);
        await page.keyboard.press("Escape");
      }
    }
    assert(sides.size > 1, `${viewport.width}: ${[...sides]}`);
    await page.close();
  }
}

// The card does not nod along with the work, and follows nobody who carries logs a few steps.
export async function strollBubbleRests() {
  for (const kind of ["chop", "haul"]) {
    const p = await start({ controlledTime: "paused", reducedMotion: "no-preference", seats: four.map((seat) => ({ ...seat, kind })) });
    const { page } = p;
    await page.evaluate(() => document.querySelector(".resident[data-desk=w0]").click());
    await p.rests();
    await page.evaluate(() => {
      window.bubbleFrames = new Promise((resolve) => {
        const all = [];
        const end = performance.now() + 5000;
        const look = () => {
          const card = document.querySelector("#robot-bubble").getBoundingClientRect();
          const who = document.querySelector(".resident[data-desk=w0]").getBoundingClientRect();
          all.push([card.x, card.y, who.x, who.y]);
          if (performance.now() < end) requestAnimationFrame(look); else resolve(all);
        };
        look();
      });
    });
    await p.advance(5016);
    const seen = await page.evaluate(() => bubbleFrames);
    const span = (index) => Math.max(...seen.map((one) => one[index])) - Math.min(...seen.map((one) => one[index]));
    assert(span(2) > 5 || span(3) > 5, `${kind}: the resident moves`);
    assert(span(0) < 1 && span(1) < 1, `${kind}: the card moved ${span(0)}, ${span(1)}`);
    await page.close();
  }
}
