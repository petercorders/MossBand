// Search chooses a worktree by id, keeps terminal input, and speaks its result count.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";
import { sentences } from "../../src/text.ts";

async function start(options) {
  const p = await open({ reducedMotion: "reduce", ...options });
  const { page } = p;
  const dialog = page.locator("#search-dialog");
  const query = dialog.getByRole("combobox");
  const results = dialog.getByRole("listbox");
  const optionsForQuery = results.getByRole("option");
  const status = dialog.getByRole("status");
  const visible = () => dialog.isVisible();
  const choice = () => page.locator("#room-select").inputValue();
  const show = async () => {
    await page.keyboard.press("Meta+f");
    await p.ok("search is open", visible);
    assert.equal(await p.focus(), "search-query");
  };
  const current = () => query.evaluate((input) => {
    const id = input.getAttribute("aria-activedescendant");
    return id && document.getElementById(id)?.textContent;
  });
  return Object.assign(p, { dialog, query, optionsForQuery, status, visible, choice, show, current });
}

export async function searchKeyboard() {
  const p = await start({ names: ["이끼", "이끼돌", "물레"] });
  const { page } = p;
  await page.evaluate(() => { fake.states[2] = "idle"; });
  await page.click("#refresh");
  await p.ok("the worktree has not started", () => page.locator("#waiting-list [data-desk=w2]").isVisible());

  await page.focus("#room-select");
  await page.keyboard.press("Tab");
  assert.equal(await p.focus(), "search-worktrees");
  await page.keyboard.press("Enter");
  await p.ok("search is open", p.visible);
  assert.equal(await p.focus(), "search-query");
  await p.query.fill("이끼".normalize("NFD"));
  await p.ok("two matches", () => p.optionsForQuery.count(), 2);
  assert.equal(await p.status.textContent(), sentences.ko.searchMatches(2));
  assert.equal(await p.query.getAttribute("aria-controls"), "search-results");
  assert.equal(await p.query.getAttribute("aria-expanded"), "true");
  const first = await p.current();
  assert(first?.includes("이끼"));
  await page.keyboard.press("ArrowDown");
  assert.notEqual(await p.current(), first);
  await page.keyboard.press("ArrowUp");
  assert.equal(await p.current(), first);
  assert.equal(await p.optionsForQuery.and(page.locator('[aria-selected="true"]')).count(), 1);
  assert.equal(await p.focus(), "search-query");
  await p.shot("search-ko");
  await page.keyboard.press("Escape");
  await p.ok("closed", p.visible, false);
  assert.equal(await p.focus(), "search-worktrees");

  // Opening from another control and closing with the button returns to that control.
  await page.focus("#map");
  await p.show();
  await page.locator("#search-close").click();
  await p.ok("closed", p.visible, false);
  assert.equal(await p.focus(), "map");

  await p.show();
  await p.query.fill("숲");
  await p.ok("project", () => p.optionsForQuery.count(), 3);
  await p.query.fill("nothing-matches");
  await p.ok("no options", () => p.optionsForQuery.count(), 0);
  assert.equal(await p.status.textContent(), sentences.ko.searchEmpty);
  assert.equal(await p.query.getAttribute("aria-expanded"), "false");
  assert.equal(await p.current(), null);
  await page.keyboard.press("Enter");
  assert(await p.visible());
  assert.equal(await p.choice(), "w0");

  await p.query.fill("B2");
  await p.ok("branch", () => p.optionsForQuery.count(), 1);
  assert.match(await p.optionsForQuery.first().textContent(), /물레.*숲.*b2/s);
  await page.keyboard.press("Enter");
  await p.ok("the worktree was chosen", p.choice, "w2");
  await p.ok("the worktree's bubble", () => page.locator("#robot-title").textContent(), "물레");
  assert.equal(await p.focus(), "robot-open");
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fake.starts), []);
}

export async function searchComposition() {
  const p = await start({ names: ["숲", "개울"] });
  const { page } = p;
  await page.focus("#map");
  await p.show();
  await p.query.fill("개울");
  await p.ok("the matching worktree", () => p.optionsForQuery.count(), 1);
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    // Chromium and WebKit can report different keyboard flags when an IME commits text.
    await p.query.evaluate((input, ime) => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...ime }));
    }, ime);
    assert(await p.visible());
    assert.equal(await p.choice(), "w0");
  }
  await p.query.dispatchEvent("compositionstart");
  await page.keyboard.press("Enter");
  assert(await p.visible(), "Enter during composition did not submit the search");
  assert.equal(await p.choice(), "w0");
  await p.query.dispatchEvent("compositionend");
  await page.keyboard.press("Enter");
  await p.ok("committed name", p.choice, "w1");
}

export async function searchLeavesTerminalKeys() {
  const p = await start({ sessions: { w0: { id: 20, state: "running", queue: ["PTY"], input: "" } } });
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("typing in xterm", () => page.evaluate(() => document.activeElement.classList.contains("xterm-helper-textarea")));
  await page.locator("#terminal-panel").evaluate((panel) => {
    window.terminalShortcut = false;
    panel.addEventListener("keydown", (event) => {
      if (event.code === "KeyF" && event.metaKey) window.terminalShortcut = true;
    }, { capture: true });
  });
  await page.keyboard.type("one");
  await page.keyboard.press("Meta+f");
  await p.ok("terminal Find opens instead of forest search", () => page.locator("#terminal-find").isVisible());
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  await page.keyboard.type("two");
  await p.ok("search stayed closed", p.visible, false);
  assert(await page.evaluate(() => window.terminalShortcut), "⌘F reached the terminal panel");
  await p.ok("the session kept the text, Tab, and Escape", () => page.evaluate(() => {
    const decode = new TextDecoder();
    return fake.writes.map(({ bytes }) => decode.decode(Uint8Array.from(bytes))).join("");
  }), "one\t\u001btwo");
  await page.keyboard.press("Meta+1");
  await p.show();
}

export async function searchRechecksId() {
  const p = await start({ locale: "en-US", project: "Forest" });
  const { page } = p;
  await page.evaluate(() => {
    fake.added.push(
      { id: "rename", projectId: "p0", name: "Old name", project: "Forest", branch: "old-branch", path: "/x/old", state: "idle" },
      { id: "gone", projectId: "p0", name: "Same name", project: "Forest", branch: "same-branch", path: "/x/same", state: "idle" },
    );
  });
  await page.click("#refresh");
  await p.ok("new worktrees came in", () => page.locator("#room-select option").count(), 14);
  await page.focus("#room-select");
  await p.show();
  await p.query.fill("old-branch");
  await p.ok("old information", () => p.optionsForQuery.count(), 1);
  await page.evaluate(() => {
    Object.assign(fake.added.find(({ id }) => id === "rename"), { name: "New name", branch: "new-branch" });
  });
  await p.optionsForQuery.first().click();
  await p.ok("the existing id was chosen", p.choice, "rename");
  assert.equal(await page.locator("#robot-title").textContent(), "New name");
  assert.match(await page.locator("#robot-place").textContent(), /new-branch/);

  await p.show();
  await p.query.fill("same-branch");
  await p.ok("one result", () => p.optionsForQuery.count(), 1);
  const freshBefore = await page.evaluate(() => {
    const original = fake.added.find(({ id }) => id === "gone");
    fake.added = fake.added.filter(({ id }) => id !== "gone");
    fake.added.push({ ...original, id: "replacement" });
    gate("snapshot");
    return fake.fresh.filter(Boolean).length;
  });
  await page.keyboard.press("Enter");
  await p.ok("asked Git for a fresh list", () => page.evaluate(() => fake.fresh.filter(Boolean).length), freshBefore + 1);
  await page.evaluate(() => fake.release.snapshot());
  await p.ok("the old result closed", p.visible, false);
  assert.equal(await p.choice(), "rename");
  assert.equal(await page.locator("#robot-title").textContent(), "New name");
  assert.equal(await p.focus(), "robot-open");
  await p.ok("a vanished result was announced", () =>
    page.locator("#announcements").getByText(sentences.en.searchGone, { exact: true }).count(), 1);

  await p.show();
  await p.query.fill("same-branch");
  assert.match(await p.current(), /Same name/);
  await page.evaluate(() => {
    fake.added = fake.added.map((room) => room.id === "replacement" ? { ...room, id: "another" } : room);
    document.getElementById("refresh").click();
  });
  await p.ok("a new result with the same name", () => p.optionsForQuery.first().getAttribute("data-worktree"), "another");
  assert.equal(await p.current(), null);
  await page.keyboard.press("Enter");
  assert(await p.visible());
  assert.equal(await p.choice(), "rename");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await p.ok("explicitly chose the new worktree", p.choice, "another");
}

export async function searchFailedOrCancelledCheck() {
  const p = await start({ locale: "en-US", names: ["moss", "creek", "fern"] });
  const { page } = p;
  await page.focus("#room-select");
  await p.show();
  await p.query.fill("creek");
  await p.ok("a matching worktree", () => p.optionsForQuery.count(), 1);
  await page.evaluate(() => { fake.lost = { code: "noAnswer" }; });
  await page.keyboard.press("Enter");
  await p.ok("could not check", () => p.status.textContent(), sentences.en.searchUnavailable);
  assert.equal(await p.query.inputValue(), "creek");
  assert.equal(await p.choice(), "w0");
  assert.equal(await p.focus(), "search-query");

  const freshBefore = await page.evaluate(() => {
    fake.lost = null;
    gate("snapshot");
    return fake.fresh.filter(Boolean).length;
  });
  await page.keyboard.press("Enter");
  await p.ok("retrying the check", () => page.evaluate(() => fake.fresh.filter(Boolean).length), freshBefore + 1);
  await page.keyboard.press("Escape");
  await p.ok("closed during check", p.visible, false);
  assert.equal(await p.focus(), "room-select");
  await p.show();
  await p.query.fill("fern");
  await page.evaluate(() => fake.release.snapshot());
  await p.ok("the backend answered", () => page.locator("#refresh").getAttribute("aria-busy"), "false");
  assert.equal(await p.choice(), "w0");
  assert(await p.visible());
  assert.match(await p.optionsForQuery.first().textContent(), /fern/);
  await page.keyboard.press("Enter");
  await p.ok("chose from the new search", p.choice, "w2");
}

export async function searchPaint24() {
  const names = Array.from({ length: 24 }, (_, i) => `Worktree-${String(i + 1).padStart(2, "0")}`);
  const p = await start({ locale: "en-US", project: "Forest", names });
  const { page } = p;
  await page.focus("#map");
  await p.show();
  await p.ok("24 results before typing", () => p.optionsForQuery.count(), 24);
  await p.query.evaluate((input) => {
    // Measure from the actual browser key event and end on the frame after the result appears.
    // This includes filtering and browser rendering, with no Playwright wait in the sample.
    input.addEventListener("keydown", (event) => {
      if (!/^\d$/.test(event.key)) return;
      const name = input.value + event.key;
      window.searchPaint = null;
      const check = () => {
        const results = document.querySelector("#search-results");
        const options = results.querySelectorAll('[role="option"]');
        if (options.length === 1 && options[0].textContent.includes(name) && options[0].getClientRects().length) {
          requestAnimationFrame(() => { window.searchPaint = { name, ms: performance.now() - event.timeStamp }; });
        } else if (performance.now() - event.timeStamp < 5500) requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }, { capture: true });
  });
  const times = [];
  for (const name of names) {
    await p.query.fill(name.slice(0, -1));
    await page.keyboard.press(name.at(-1));
    await page.waitForFunction((name) => window.searchPaint?.name === name, name, { timeout: 6000 });
    times.push(await page.evaluate(() => window.searchPaint.ms));
  }
  times.sort((a, b) => a - b);
  const p50 = (times[11] + times[12]) / 2;
  console.log(`24 worktrees, 24 keys to result paint: p50 ${p50.toFixed(1)} ms, max ${times.at(-1).toFixed(1)} ms`);
  assert(p50 <= 5000, `search result paint p50 ${p50} ms`);
  await p.shot("search-en");
  await page.keyboard.press("Enter");
  await p.ok("chose a resident across the forest", p.choice, "w23");
  await p.ok("visible bubble", () => page.locator("#robot-bubble").isVisible());
  assert.equal(await p.focus(), "robot-open");
}

export async function linuxShortcutsPreserveTerminalInput() {
  const p = await start({
    desktopPlatform: "Linux x86_64",
    sessions: { w0: { id: 20, state: "running", queue: ["PTY"], input: "" } },
  });
  const { page } = p;
  const button = page.locator("#search-worktrees");
  const terminal = page.locator("#terminal-panel");
  const typing = () => page.evaluate(() => document.activeElement.classList.contains("xterm-helper-textarea"));
  assert.equal(await button.getAttribute("aria-keyshortcuts"), "Control+F");
  assert.match(await button.getAttribute("title"), /Ctrl\+F/);
  await button.focus();
  await page.keyboard.press("Control+f");
  await p.ok("Ctrl+F opens search outside the terminal", p.visible);
  await page.keyboard.press("Escape");
  await p.ok("search closed", p.visible, false);
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("typing in xterm", typing);
  await page.keyboard.press("Control+f");
  await page.keyboard.press("Control+q");
  await page.keyboard.press("Control+1");
  assert.equal(await p.visible(), false);
  assert.equal(await typing(), true, "Ctrl+1 keeps terminal focus");
  assert.equal(await terminal.isVisible(), true);
  assert.equal(await terminal.locator(".terminal-shortcut kbd").textContent(), "Ctrl+1");
  await p.ok("the PTY received Ctrl+F and Ctrl+Q", () => page.evaluate(() =>
    fake.writes.flatMap(({ bytes }) => bytes).filter((byte) => byte === 6 || byte === 17)), [6, 17]);
  const find = page.locator("#terminal-find");
  assert.equal(await find.isVisible(), false);
  await page.keyboard.press("Control+Shift+f");
  await p.ok("Ctrl+Shift+F opens terminal search", () => find.isVisible());
  await page.keyboard.press("Escape");
  await p.ok("terminal search closes", () => find.isVisible(), false);
  await page.locator("#terminal-close").focus();
  await page.keyboard.press("Control+1");
  await p.ok("Ctrl+1 returns focus to the forest outside xterm", () => page.evaluate(() =>
    document.activeElement.getAttribute("data-desk")), "w0");
}
