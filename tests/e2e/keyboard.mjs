// The forest works from the keyboard, and an ended session is restarted from where its resident sits.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

// Sessions that already exist when the window looks, each with the state the backend reports.
async function start(states) {
  // Residents take their places at once, so that nothing here waits for a walk.
  const p = await open({ reducedMotion: "reduce" });
  const { page } = p;
  await page.evaluate((states) => {
    fake.attach = null;
    for (const [i, state] of Object.entries(states)) {
      fake.sessions["w" + i] = { id: 20 + Number(i), state, queue: ["PTY w" + i], input: "" };
    }
  }, states);
  await page.click("#refresh");
  const desk = () => page.evaluate(() => document.activeElement.dataset.desk);
  const kind = () => page.evaluate(() => ["worksite", "resident"].find((one) => document.activeElement.classList.contains(one)));
  const resident = (i) => page.locator(`.resident[data-desk=w${i}]`);
  const seated = async (i) => (await resident(i).getAttribute("data-log-seat")) !== null;
  const status = () => page.locator("#robot-status").textContent();
  const output = () => page.locator("#terminal-output").textContent();
  return Object.assign(p, { desk, kind, resident, seated, status, output });
}

export async function keyboardWorksite() {
  const p = await start({});
  const { page } = p;
  await page.focus("#map");
  await page.keyboard.press("Tab");
  assert.deepEqual([await p.kind(), await p.desk()], ["worksite", "w0"]);
  await page.keyboard.press("Enter");
  await p.ok("bubble", () => page.locator("#robot-title").textContent(), "이끼");
  assert.equal(await p.focus(), "robot-open");
  await page.keyboard.press("Escape");
  await p.ok("closed", () => page.locator("#robot-bubble").isVisible(), false);
  assert.deepEqual([await p.kind(), await p.desk()], ["worksite", "w0"]);
}

// w0, w3 and w6 share the first worksite, so all of them are in view.
export async function keyboardSeated() {
  const p = await start({ 0: "exited", 3: "exited" });
  const { page } = p;
  await p.ok("first sits", () => p.seated(0));
  await p.ok("second sits", () => p.seated(3));
  assert.equal(await p.seated(6), false);
  // Two seated residents do not cover each other. Their names show only under the pointer or focus.
  const [a, b] = await Promise.all([0, 3].map((i) => p.resident(i).boundingBox()));
  assert(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, JSON.stringify([a, b]));
  const preview = page.locator("#sign-preview");
  const outline = () => p.resident(0).evaluate((button) => getComputedStyle(button).outlineStyle);
  await p.resident(0).hover();
  await p.ok("pointer shows the name", () => preview.isVisible());
  assert.equal(await preview.textContent(), "이끼");
  assert.equal(await outline(), "none");
  await page.mouse.move(0, 0);
  await page.focus(".worksite[data-desk=w0]");
  await page.keyboard.press("Tab");
  assert.deepEqual([await p.kind(), await p.desk()], ["resident", "w0"]);
  await p.ok("keyboard focus shows the outline", outline, "solid");
  await page.keyboard.press("Enter");
  await p.ok("ended", async () => (await p.status()).includes("프로세스 종료"));
  await p.ok("resident opens its own session", () => page.locator("#terminal-panel").isVisible());
  await p.ok("kept output", async () => (await p.output()).includes("PTY w0"));
  await p.ok("offered", () => page.locator("#terminal-start").textContent(), "Codex 다시 시작");
  await page.click("#terminal-start");
  // The ended session is the one that is replaced.
  await p.ok("restarted", () => page.evaluate(() => fake.starts), [{ worktreeId: "w0", previousId: 20, id: 2, resume: false }]);
  await p.ok("up again", () => p.seated(0), false);
  assert.equal(await p.seated(3), true);
}

export async function keyboardReadError() {
  const p = await start({ 0: "exited", 3: "unknown" });
  const { page } = p;
  await p.ok("ended one sits", () => p.seated(0));
  // Not knowing is not ending.
  assert.equal(await p.seated(3), false);
  await page.evaluate(() => { fake.readErrors.w3 = { code: "terminal", detail: "read failed" }; });
  await page.locator(".worksite[data-desk=w3]").click();
  await page.click("#robot-open");
  await p.ok("told", () => page.locator("#terminal-status").textContent(), "터미널에 오류가 생겼습니다. 자세히: read failed");
  assert.equal(await p.seated(3), false);
  assert.equal(await page.locator("#terminal-check").isVisible(), true);
}

// ⌘1 leaves the session for the resident it belongs to and ⌘2 goes back. A hundred round trips, and
// in twenty of them the worktree is gone by the time the user leaves.
export async function keyboardRoundTrips() {
  const p = await start({});
  const { page } = p;
  await page.evaluate(() => {
    fake.attach = null;
    for (let i = 12; i < 36; i++) fake.added.push({ id: "w" + i, name: "숲" + i, project: "숲", branch: "b" + i, path: "/x/" + i, state: "idle" });
    window.removed = new Set();
    const real = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const answer = await real(cmd, args);
      return cmd === "office_snapshot" ? { ...answer, rooms: answer.rooms.filter(({ id }) => !window.removed.has(id)) } : answer;
    };
  });
  await page.click("#refresh");
  await p.ok("all listed", () => page.locator("#room-select option").count(), 36);
  const order = () => page.locator("#room-select option").evaluateAll((all) => all.map((one) => one.value));
  // Where the focus is, and whether anything lies over it.
  const where = () => page.evaluate(() => {
    const a = document.activeElement;
    const box = a.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return { desk: a.dataset.desk ?? null, terminal: a.classList.contains("xterm-helper-textarea"), covered: !a.contains(top) && !a.closest(".terminal-screen") };
  });
  const sign = (id) => page.locator(`[data-desk=${id}]:not(.resident):visible`);
  const inTerminal = () => p.ok("in the session", async () => (await where()).terminal);
  const enter = async (id) => {
    await page.selectOption("#room-select", id);
    await sign(id).focus();
    await page.keyboard.press("Meta+2");
    await p.ok("panel", () => page.locator("#terminal-title").textContent(), await page.evaluate((i) => document.querySelector(`[data-desk=w${i}]`).getAttribute("aria-label").split(",")[0], id.slice(1)));
    await p.ok("offered or running", async () => (await page.locator("#terminal-start").isVisible()) || (await where()).terminal);
    if (await page.locator("#terminal-start").isVisible()) {
      await page.locator("#terminal-start").focus();
      await page.keyboard.press("Enter");
    }
    await inTerminal();
  };
  const sent = () => page.evaluate(() => fake.writes.splice(0).map(({ worktreeId, bytes }) => [worktreeId, ...bytes]));

  for (let trip = 0; trip < 80; trip++) {
    const id = "w" + (trip % 3);
    if (trip < 3 || trip % 4 === 0) await enter(id);
    else {
      // Only the signs in view can take focus.
      await page.selectOption("#room-select", id);
      await sign(id).focus();
      await page.keyboard.press("Meta+2");
      await inTerminal();
    }
    await sent();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await p.ok("Codex has both", sent, [[id, 9], [id, 27]]);
    // Every fifth time the forest shows another worksite, so ⌘1 has to bring the view back.
    if (trip % 5 === 0) {
      await page.selectOption("#room-select", "w" + ((trip + 1) % 3));
      await p.ok("looking elsewhere", () => sign(id).count(), 0);
    }
    await page.keyboard.press("Meta+1");
    await p.ok(`back ${trip}`, where, { desk: id, terminal: false, covered: false });
  }
  // A worktree that has not started waits in the row under the map, which scrolls to it.
  await page.selectOption("#room-select", "w30");
  await sign("w30").focus();
  await page.keyboard.press("Meta+2");
  await p.ok("offered", () => page.locator("#terminal-start").isVisible());
  await page.selectOption("#room-select", "w12");
  await page.keyboard.press("Meta+1");
  await p.ok("back to the row", where, { desk: "w30", terminal: false, covered: false });
  assert.equal(await page.locator("#room-select").inputValue(), "w30");

  for (let trip = 0; trip < 20; trip++) {
    const id = (await order()).at(-3);
    await enter(id);
    const before = await order();
    const at = before.indexOf(id);
    await page.evaluate((id) => {
      window.removed.add(id);
      // Reads the workspace again without moving the focus.
      document.dispatchEvent(new Event("visibilitychange"));
    }, id);
    await p.ok("removed", async () => (await order()).includes(id), false);
    await page.keyboard.press("Meta+1");
    await p.ok(`next seat ${trip}`, where, { desk: before[at + 1] ?? before[at - 1], terminal: false, covered: false });
  }
  const remove = async (...ids) => {
    await page.evaluate((ids) => {
      for (const id of ids) window.removed.add(id);
      document.dispatchEvent(new Event("visibilitychange"));
    }, ids);
    await p.ok("removed", async () => (await order()).some((id) => ids.includes(id)), false);
    await page.keyboard.press("Meta+1");
  };
  // Starting a session seats the worktree, so the order is read after entering it.
  const seated = async () => {
    const id = (await order()).at(-6);
    await enter(id);
    const all = await order();
    return { id, all, at: all.indexOf(id) };
  };
  // A seat before theirs that leaves at the same time does not move the user further on.
  let { id, all, at } = await seated();
  await remove(all[at - 1], id);
  await p.ok("next seat past an earlier one", where, { desk: all[at + 1], terminal: false, covered: false });
  // Nothing comes after theirs any more, so the user gets the last seat left.
  ({ id, all, at } = await seated());
  await remove(...all.slice(at));
  await p.ok("last seat", where, { desk: all[at - 1], terminal: false, covered: false });
}

// An ended resident is left for the log seat, not for the sign. Dialogs keep the keys to themselves.
export async function keyboardShortcutEdges() {
  const p = await start({ 0: "exited" });
  const { page } = p;
  await p.ok("sits", () => p.seated(0));
  await p.resident(0).focus();
  await page.keyboard.press("Meta+2");
  await p.ok("kept output", async () => (await p.output()).includes("PTY w0"));
  // The header says how to get back, in text that can be read.
  const contrast = await page.locator(".terminal-shortcut kbd").evaluate((key) => {
    const light = (color) => color.match(/[\d.]+/g).slice(0, 3).map((n) => n / 255)
      .map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const { color, backgroundColor } = getComputedStyle(key);
    const [dark, bright] = [light(color), light(backgroundColor)].sort((a, b) => a - b);
    return (bright + 0.05) / (dark + 0.05);
  });
  assert(contrast >= 4.5, `⌘1 contrast ${contrast}`);
  await page.keyboard.press("Meta+1");
  await p.ok("to the resident", async () => [await p.kind(), await p.desk()], ["resident", "w0"]);
  await page.click("#add-desk");
  await page.keyboard.press("Meta+1");
  await page.keyboard.press("Meta+2");
  assert.equal(await p.focus(), "create-name");
  await page.keyboard.press("Escape");
  // Nothing moves or opens behind a dialog either.
  await page.click("#terminal-close");
  await page.selectOption("#room-select", "w1");
  await page.click("#add-desk");
  await page.keyboard.press("Meta+1");
  await page.keyboard.press("Meta+2");
  assert.deepEqual([await page.locator("#terminal-panel").isVisible(), await page.locator("#room-select").inputValue()], [false, "w1"]);
  await page.keyboard.press("Escape");
  await page.selectOption("#room-select", "w0");
  await p.resident(0).focus();
  await page.keyboard.press("Meta+2");
  await p.ok("open again", () => page.locator("#terminal-panel").isVisible());

  const title = () => page.locator("#terminal-title").textContent();
  const open = () => page.locator("#terminal-panel").isVisible();
  // Another modifier with them is not ours.
  await p.resident(0).focus();
  for (const chord of ["Shift+Meta+1", "Control+Meta+1", "Alt+Meta+1"]) {
    await page.locator("#terminal-close").focus();
    await page.keyboard.press(chord);
    assert.equal(await p.focus(), "terminal-close", chord);
  }
  // With no desk in focus ⌘2 goes to the open panel, whatever the forest shows.
  await page.selectOption("#room-select", "w1");
  await page.keyboard.press("Meta+2");
  await p.ok("the open session", async () => [await title(), await page.evaluate(() => !!document.activeElement.closest("#terminal-panel"))], ["이끼", true]);
  // With no panel either it goes to the worktree in view, and it starts nothing.
  await page.click("#terminal-close");
  await page.selectOption("#room-select", "w1");
  await page.keyboard.press("Meta+2");
  await p.ok("the viewed worktree", title, "물레");
  assert.equal(await page.evaluate(() => fake.starts.length), 0);

  // The plain register, shown when 3D is lost, answers both keys.
  await page.click("#terminal-close");
  await page.evaluate(() => document.querySelector("#floor").dispatchEvent(new Event("webglcontextlost", { cancelable: true })));
  await page.locator("#desk-list [data-desk=w2]").focus();
  await page.keyboard.press("Meta+2");
  await p.ok("from the register", async () => [await open(), await title()], [true, "여울"]);
  await page.keyboard.press("Meta+1");
  await p.ok("to the register", () => page.evaluate(() => [document.activeElement.dataset.desk, !!document.activeElement.closest("#desk-list")]), ["w2", true]);
}

// With no worktree left there is nowhere to go back to but the map, and nothing for ⌘2 to open.
export async function keyboardShortcutEmpty() {
  const p = await start({});
  const { page } = p;
  await page.evaluate(() => {
    const real = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const answer = await real(cmd, args);
      return cmd === "office_snapshot" ? { ...answer, rooms: [] } : answer;
    };
  });
  await page.click("#refresh");
  await p.ok("empty", () => page.locator("#room-select option").first().textContent(), "워크스페이스 선택");
  await page.keyboard.press("Meta+2");
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  await page.keyboard.press("Meta+1");
  assert.equal(await p.focus(), "map");
}

const ringShown = (page) => page.evaluate(() => getComputedStyle(document.querySelector(".map-view"), "::after").content !== "none");
async function tabToForest(page) {
  await page.focus("#room-select");
  for (let i = 0; i < 12 && await page.evaluate(() => document.activeElement.id) !== "map"; i++) await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "map");
}

// Read from the pictures: the ring lies over the forest on all four sides, and one of its two lines
// stands out from whatever the forest shows beside it.
export async function keyboardRingStandsOut() {
  for (const [name, time] of [["day", "2026-07-26T12:00:00Z"], ["night", "2026-07-26T00:00:00Z"], ["snow", "2026-01-10T10:38:00Z"]]) {
    const { page, shot } = await open({ forestTime: new Date(time), timezoneId: "UTC", reducedMotion: "reduce" });
    // At each place along the four sides: the two lines of the ring, and the forest beside them.
    const edges = async () => {
      const picture = (await page.locator(".map-view").screenshot()).toString("base64");
      return page.evaluate(async (picture) => {
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(picture), (one) => one.charCodeAt(0))]));
        const { width, height } = image;
        const ink = new OffscreenCanvas(width, height).getContext("2d");
        ink.drawImage(image, 0, 0);
        const at = (x, y) => [...ink.getImageData(Math.floor(x), Math.floor(y), 1, 1).data].slice(0, 3);
        return Array.from({ length: 40 }, (_, i) => (i + 0.5) / 40).flatMap((share) => {
          const [x, y] = [8 + share * (width - 16), 8 + share * (height - 16)];
          const deep = [1, 4, 7];
          return [deep.map((d) => at(x, d)), deep.map((d) => at(x, height - 1 - d)),
            deep.map((d) => at(d, y)), deep.map((d) => at(width - 1 - d, y))];
        });
      }, picture);
    };
    await tabToForest(page);
    const ring = await edges();
    await shot(`forest-ring-${name}`);
    const luminance = (color) => color.reduce((sum, channel, i) => {
      const t = channel / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (t <= 0.04045 ? t / 12.92 : ((t + 0.055) / 1.055) ** 2.4);
    }, 0);
    const contrast = (a, b) => {
      const [high, low] = [luminance(a), luminance(b)].sort((a, b) => b - a);
      return (high + 0.05) / (low + 0.05);
    };
    for (const [i, [outer, inner, beside]] of ring.entries()) {
      assert.deepEqual([outer, inner], ring[0].slice(0, 2), `${name}: the ring is whole at ${i}`);
      assert(contrast(outer, inner) >= 7, `${name}: the two lines differ`);
      const best = Math.max(contrast(outer, beside), contrast(inner, beside));
      assert(best >= 3, `${name}: contrast ${best} at ${i}`);
    }
  }
}

export async function keyboardRingLeavesWithTheFirstStep() {
  const p = await open({ names: ["이끼", "물레"], forestTime: new Date("2026-07-26T12:00:00Z"), timezoneId: "UTC" });
  const { page } = p;
  const place = () => page.locator("#self-sign").evaluate((sign) => sign.style.transform);
  await p.ok("the user's resident is there", () => page.locator("#self-sign").isVisible());
  assert.equal(await ringShown(page), false);
  await tabToForest(page);
  assert.equal(await ringShown(page), true, "the keyboard came to the forest");
  await page.keyboard.press("Shift");
  assert.equal(await ringShown(page), true, "only walking hides it");
  const from = await place();
  await page.keyboard.down("ArrowRight");
  assert.equal(await ringShown(page), false, "the first step hides it");
  await p.ok("walks", async () => await place() !== from);
  await page.keyboard.up("ArrowRight");
  // Any frame with the ring counts, also a single one.
  const flashes = await page.evaluate(async () => {
    let shown = 0;
    const map = document.querySelector("#map");
    const view = document.querySelector(".map-view");
    for (const end = performance.now() + 1200; performance.now() < end;) {
      await new Promise(requestAnimationFrame);
      if (getComputedStyle(view, "::after").content !== "none") shown++;
    }
    // Another app came to the front and went again.
    map.dispatchEvent(new FocusEvent("blur"));
    map.dispatchEvent(new FocusEvent("focus"));
    if (getComputedStyle(view, "::after").content !== "none") shown++;
    return shown;
  });
  assert.equal(flashes, 0, "it stays away after the walk");
  // A sign keeps its own ring, and the way back is an entry from the keyboard again.
  await page.keyboard.press("Tab");
  assert.equal(await ringShown(page), false);
  assert.equal(await page.evaluate(() => {
    const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(document.activeElement);
    return `${document.activeElement.className} ${outlineStyle} ${outlineWidth} ${outlineColor}`;
  }), "desk worksite solid 3px rgb(40, 122, 99)");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await p.focus(), "map");
  assert.equal(await ringShown(page), true, "the keyboard came back");
  // A click takes it away too, and does not bring it.
  const box = await page.locator("#floor").boundingBox();
  const click = () => page.mouse.click(box.x + 0.3 * box.width, box.y + 0.93 * box.height);
  await click();
  assert.equal(await ringShown(page), false, "a click hides it");
  await page.focus("#room-select");
  await click();
  assert.equal(await p.focus(), "map");
  assert.equal(await ringShown(page), false, "a click does not show it");
  await tabToForest(page);
  assert.equal(await ringShown(page), true, "after clicks the keyboard still shows it");
}

export async function keyboardNextWaiting() {
  const p = await start({ 0: "running", 1: "running", 2: "running" });
  const { page } = p;
  const chosen = () => page.evaluate(() => document.querySelector("#robot-bubble").hidden
    ? null : document.querySelector("#robot-title").textContent);
  const notice = () => page.evaluate(() => document.querySelector("#notice").hidden
    ? "" : document.querySelector("#notice-text").textContent);
  const nobody = "기다리는 주민이 없습니다.";

  await page.locator("#room-select").focus();
  await page.keyboard.press("Meta+j");
  await p.ok("nobody is said", async () => (await notice()).includes(nobody));
  assert((await page.locator("#announcements").textContent()).includes(nobody));
  assert.deepEqual([await chosen(), await p.focus()], [null, "room-select"]);

  await p.wait(1, "question", 100);
  await p.wait(2, "permission", 300);
  await p.wait(3, "permission", 200);
  await p.ok("three wait", p.count, "확인 필요 3");
  await p.ok("the message leaves", async () => (await notice()).includes(nobody), false);
  const names = await page.locator("#attention-list .caller-name").allTextContents();
  assert.equal(await page.locator("#attention-toggle").getAttribute("aria-keyshortcuts"), "Meta+J");
  assert((await page.locator("#attention-toggle").getAttribute("title")).startsWith("⌘J"));

  // From the terminal, round the list and back to the first, and answered without the mouse.
  await p.resident(0).focus();
  await page.keyboard.press("Meta+2");
  const inTerminal = () => page.evaluate(() => !!document.activeElement.closest("#terminal-panel .xterm"));
  await p.ok("in the terminal", inTerminal);
  for (const [step, name] of [...names, names[0]].entries()) {
    await page.keyboard.press("Meta+j");
    await p.ok(`press ${step + 1}`, async () => [await chosen(), await p.focus()], [name, "robot-open"]);
  }
  await page.keyboard.press("Enter");
  await p.ok("their session", () => page.locator("#terminal-title").textContent(), names[0]);
  await p.ok("ready to answer", inTerminal);
  await p.shot("next-waiting-panel");

  // Held down it moves once.
  await page.keyboard.down("Meta");
  for (let n = 0; n < 3; n++) await page.keyboard.down("j");
  await page.keyboard.up("j");
  await page.keyboard.up("Meta");
  assert.equal(await chosen(), names[1]);

  // A syllable being put together in a name field stays there.
  await page.click("#session-rename");
  await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown",
    { key: "j", code: "KeyJ", metaKey: true, isComposing: true, bubbles: true })));
  assert.deepEqual([await chosen(), await page.evaluate(() => document.activeElement.tagName)], [names[1], "INPUT"]);
  await page.keyboard.press("Escape");

  await page.click("#information");
  await p.ok("dialog", () => page.locator("#information-dialog").isVisible());
  const before = await chosen();
  await page.keyboard.press("Meta+j");
  assert.equal(await chosen(), before);
  assert.equal(await page.locator("#information-dialog").isVisible(), true);
}
