// What assistive technology finds and hears, whether the focus survives changes, and the user's
// tasks from beginning to end with the keyboard alone.
import assert from "node:assert/strict";
import { forest, open } from "./harness.mjs";

export async function accessTerminalOutput() {
  const p = await forest();
  const { page } = p;
  await p.run(0);
  const approval = "Review the command before approving.";
  await page.evaluate((approval) => fake.sessions.w0.queue.push("\r\n" + approval), approval);
  await p.has(approval);
  const tree = await page.context().newCDPSession(page);
  const readable = async () => {
    const { nodes } = await tree.send("Accessibility.getFullAXTree");
    const list = nodes.find(({ ignored, name, role }) => !ignored && role.value === "list" && name?.value === "터미널 출력");
    if (!list) return false;
    const entries = new Map(nodes.map((entry) => [entry.nodeId, entry]));
    return nodes.some((node) => {
      if (node.ignored || !node.name?.value?.includes(approval)) return false;
      for (let parent = node.parentId; parent; parent = entries.get(parent)?.parentId) {
        if (parent === list.nodeId) return true;
      }
      return false;
    });
  };
  await p.ok("approval context exposed in the accessibility tree", readable);
  await page.keyboard.press("Tab");
  await p.ok("Tab still goes to Codex", async () => (await p.written()).includes("w0:\t"));
  await p.ok("focus stays in the terminal", p.inTerminal);
  await page.keyboard.press("Meta+1");
  await p.ok("forest shortcut leaves the terminal", p.inTerminal, false);
  await p.ok("the approval remains readable after leaving the terminal input", readable);
}

export async function accessTerminalDirectInput() {
  const p = await forest();
  const { page } = p;
  await p.run(0);
  await p.type("latin");
  const sent = () => page.evaluate(() => new TextDecoder().decode(Uint8Array.from(fake.writes.flatMap(({ bytes }) => bytes))));
  await p.ok("a normal key is sent once", sent, "latin\r");
  await page.evaluate(() => {
    const input = document.activeElement;
    input.value += "🌿";
    input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "🌿", bubbles: true, composed: true }));
  });
  await p.ok("text inserted without a key reaches the PTY", sent, "latin\r🌿");
  await page.evaluate(() => {
    const input = document.activeElement;
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.value += "한";
    input.dispatchEvent(new CompositionEvent("compositionend", { data: "한", bubbles: true }));
    input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "한", bubbles: true, composed: true }));
  });
  await p.ok("composition and its input event reach the PTY only once", sent, "latin\r🌿한");
  await page.evaluate(() => {
    const input = document.activeElement;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", keyCode: 229, bubbles: true, cancelable: true }));
    input.value += "글";
    input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "글", bubbles: true, composed: true }));
  });
  await p.ok("an IME key without composition reaches the PTY once", sent, "latin\r🌿한글");
}

export async function accessMissingTerminalMessage() {
  const p = await forest();
  const { page } = p;
  await p.run(0);
  await page.evaluate(() => { fake.problem = { code: "repositoryMissing" }; });
  await page.click("#refresh");
  const status = () => page.locator("#terminal-status").textContent();
  await p.ok("the panel explains how to bring the worktree back", status,
    "워크트리 경로 또는 Git 정보가 변경되었습니다. 워크트리를 복구한 뒤 다시 확인해 주세요.");
  await page.evaluate(() => chooseLanguage("en"));
  await p.ok("the English message gives the same steps", status,
    "The worktree’s path or Git data has changed. Restore the worktree and check it again.");
}

async function start(options = {}) {
  const p = await open({ reducedMotion: "reduce", ...options });
  const { page } = p;
  // Every sentence ever added to an announcing region, and whether a dialog hid it at that time.
  await page.evaluate(() => {
    window.said = [];
    new MutationObserver((all) => {
      for (const { target, addedNodes } of all) {
        if (!(target instanceof Element) || target.getAttribute("role") !== "log") continue;
        const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
        for (const one of addedNodes) said.push(one.textContent + (dialog && !dialog.contains(target) ? " (hidden)" : ""));
      }
    }).observe(document.body, { childList: true, subtree: true });
    // Worktrees that left, as after `git worktree remove`.
    window.left = new Set();
    const real = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const answer = await real(cmd, args);
      return cmd === "office_snapshot" ? { ...answer, rooms: answer.rooms.filter(({ id }) => !left.has(id) && !left.has("all")) } : answer;
    };
  });
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const leave = async (id) => {
    await page.evaluate((id) => { left.add(id); }, id);
    await refresh();
    await p.ok("left", () => page.locator("#room-select option").evaluateAll((all, id) => all.some((one) => id === "all" ? one.value : one.value === id), id), false);
  };
  // The control in focus, or "lost" when the page dropped it or it cannot be seen or used.
  const where = () => page.evaluate(() => {
    const a = document.activeElement;
    if (a === document.body || !a.getClientRects().length || a.matches(":disabled")) return "lost";
    return a.id || a.dataset.desk || (a.classList.contains("xterm-helper-textarea") ? "terminal" : a.className);
  });
  // Tab until the wanted control has the focus. Nothing here ever sets the focus by itself.
  const tab = async (what, key = "Tab") => {
    for (let press = 0; press < 60; press++) {
      const now = await where();
      if (typeof what === "string" ? now === what : await page.evaluate(what)) return;
      await page.keyboard.press(key);
    }
    throw new Error(`Tab never reached ${what}`);
  };
  const press = (key) => page.keyboard.press(key);
  const said = () => page.evaluate(() => said);
  const panel = async (id, name) => {
    await page.locator(`[data-desk=${id}]:not(.resident):visible`).click();
    await page.click("#robot-open");
    await p.ok("panel", () => page.locator("#terminal-title").textContent(), name);
    await p.ok("in the session", where, "terminal");
  };
  return Object.assign(p, { refresh, leave, where, tab, press, said, panel });
}

// Every control in every place has a role and a name, and no name sits on something without a role.
export async function accessNames() {
  const p = await start();
  const { page } = p;
  const check = async (place) => {
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    const outputLists = new Set(nodes.filter(({ role, name }) => role.value === "list" && name?.value === "터미널 출력").map(({ nodeId }) => nodeId));
    const controls = new Set(["button", "textbox", "searchbox", "combobox", "region", "group", "dialog", "alertdialog", "navigation", "list", "log", "complementary"]);
    const wrong = [];
    let found = 0;
    for (const { ignored, role, name, properties = [], backendDOMNodeId, parentId } of nodes) {
      if (ignored || role.value === "RootWebArea") continue;
      const focusable = properties.some((one) => one.name === "focusable" && one.value.value);
      if (!focusable && !controls.has(role.value)) continue;
      found++;
      if (name?.value && role.value !== "generic") continue;
      const { node } = await cdp.send("DOM.describeNode", { backendNodeId: backendDOMNodeId });
      const written = (node.attributes ?? []).join(" ");
      // CodeMirror's own scroller: a mouse can focus it, Tab cannot, and the text inside has its name.
      // xterm's list rows are programmatically focusable and expose their text and position.
      const outputRow = role.value === "listitem" && outputLists.has(parentId) && written.includes("tabindex -1");
      if (!written.includes("cm-scroller") && !outputRow) wrong.push(`${role.value} ${node.nodeName} ${written}`);
    }
    assert(found >= 3, `${place} ${found}`);
    const loose = await page.evaluate(() => [...document.querySelectorAll(":is(div, span, p)[aria-label]:not([role])")]
      .filter((one) => !one.closest(".xterm")).map((one) => one.id || one.className));
    assert.deepEqual([wrong, loose], [[], []], place);
  };
  await p.wait(1, "permission");
  await p.ok("somebody waits", p.count, "확인 필요 1");
  await page.click("#attention-toggle");
  await check("forest");
  await p.panel("w0", "이끼");
  await check("session");
  await page.click("#terminal-files");
  await page.click(".editor-entry");
  await p.ok("file", () => page.locator(".cm-content").isVisible());
  await check("editor");
  await page.keyboard.press("Escape");
  await page.click("#add-desk");
  await check("new worktree");
  await page.keyboard.press("Escape");
  await page.click("#projects");
  await check("projects");
  await page.click("#projects-list button:visible");
  await check("unregister");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { fake.ending = [{ id: 1, state: "running", waiting: false }]; requestClose(); });
  await p.ok("asked", () => page.locator("#quit-dialog").isVisible());
  await check("quit");
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("#floor").dispatchEvent(new Event("webglcontextlost", { cancelable: true })));
  await check("list without 3D");
}

// WebKit takes a dialog into its accessibility tree for sure only when the role comes some time after the
// opening (src/modal.ts). Chromium cannot show the defect, so this watches the role of every dialog.
export async function accessDialogRoles() {
  const p = await start();
  const { page } = p;
  await page.evaluate(() => {
    window.opened = [];
    const show = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
      show.call(this);
      const at = performance.now(), before = this.getAttribute("role");
      new MutationObserver((_, watch) => {
        watch.disconnect();
        opened.push([this.getAttribute("aria-labelledby"), before, this.getAttribute("role"), performance.now() - at > 150]);
      }).observe(this, { attributeFilter: ["role"] });
    };
  });
  const next = async (label, role) => {
    await p.ok(`${label} opened`, () => page.evaluate(() => opened.length > 0));
    assert.deepEqual(await page.evaluate(() => opened.shift()), [label, null, role, true]);
  };
  await page.click("#add-desk");
  await next("create-title", "dialog");
  await page.keyboard.press("Escape");
  for (let twice = 0; twice < 2; twice++) {
    await page.click("#projects");
    await next("projects-title", "dialog");
    await page.click("#projects-list button:visible");
    await next("unregister-title", "alertdialog");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }
  // Closed and opened again at once: the time counts from the second opening.
  await page.evaluate(() => {
    const [open, dialog] = [document.querySelector("#projects"), document.querySelector("#projects-dialog")];
    open.click();
    setTimeout(() => { dialog.close(); open.click(); }, 120);
  });
  await next("projects-title", "dialog");
  await next("projects-title", "dialog");
  await page.keyboard.press("Escape");
  await p.panel("w0", "이끼");
  await page.click("#terminal-files");
  await next("editor-title", "dialog");
  await page.click(".editor-entry");
  await page.locator(".cm-content").click();
  await page.keyboard.type("draft ");
  await page.click("#editor-close");
  await next("editor-prompt-title", "dialog");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { fake.versions.w0 = "2"; });
  await page.click("#editor-check");
  await page.click("#editor-copy");
  await next("editor-copy-title", "dialog");
  await page.keyboard.press("Escape");
  await page.click("#editor-close");
  await next("editor-prompt-title", "dialog");
  await page.click("#editor-discard");
  await page.evaluate(() => { fake.ending = [{ id: 1, state: "running", waiting: false }]; requestClose(); });
  await next("quit-title", "alertdialog");
  // The browser closed it while the agreement was on its way, and then also before a refusal arrived.
  await page.evaluate(() => { fake.holdApprove = new Promise((ok) => { window.answer = ok; }); });
  await page.click("#quit-agree");
  await page.evaluate(() => document.querySelector("#quit-dialog").close());
  await next("quit-title", "alertdialog");
  await page.evaluate(() => { fake.ending.push({ id: 2, state: "running", waiting: false }); document.querySelector("#quit-dialog").close(); answer(); });
  await next("quit-title", "alertdialog");
  assert.equal(await page.evaluate(() => fake.closed), 0);
}

// The control in focus goes away by itself. Each line: what had the focus, what left, where it is now.
export async function accessFocusForest() {
  const cases = [
    ["#add-desk", "all", "register"], ["#room-select", "all", "register"], ["#next", "all", "register"],
    [".worksite[data-desk=w0]", "w0", "room-select"], [".worksite[data-desk=w0]", "all", "register"],
  ];
  for (const [selector, gone, now] of cases) {
    const p = await start();
    await p.page.focus(selector);
    await p.leave(gone);
    await p.ok(`${selector} without ${gone}`, p.where, now);
  }
  const p = await start();
  const { page } = p;
  // The last one leaves while the user stands on "next".
  await page.selectOption("#room-select", { index: 10 });
  await page.focus("#next");
  await p.leave(await page.locator("#room-select option").last().getAttribute("value"));
  await p.ok("next turned off", p.where, "previous");
  // A sign that only scrolled away leaves the user on the map.
  await page.selectOption("#room-select", "w0");
  await page.focus(".worksite[data-desk=w0]");
  await page.evaluate(() => { document.querySelector("#map").scrollLeft = 99999; });
  await p.ok("scrolled away", p.where, "map");
  // Nobody who left the controls on purpose is pulled back to them.
  await page.selectOption("#room-select", "w1");
  await page.focus(".worksite[data-desk=w1]");
  await page.evaluate(() => document.activeElement.blur());
  await p.leave("w1");
  await page.waitForTimeout(200);
  assert.equal(await p.where(), "lost");
  // Losing 3D takes the map itself.
  await page.focus("#map");
  await page.evaluate(() => document.querySelector("#floor").dispatchEvent(new Event("webglcontextlost", { cancelable: true })));
  await p.ok("map gone", () => page.evaluate(() => !!document.activeElement.closest("#desk-list")));
}

export async function accessFocusPanel() {
  for (const [selector, prepare] of [
    ["#terminal-files", null], ["#terminal-create", null], ["#terminal-start", () => { fake.attach = null; }],
  ]) {
    const p = await start();
    const { page } = p;
    if (prepare) await page.evaluate(prepare);
    await page.locator(".worksite[data-desk=w0]").click();
    await page.click("#robot-open");
    await p.ok("offered", () => page.locator(selector).isVisible());
    await page.focus(selector);
    await p.leave("w0");
    await p.ok(selector, p.where, "terminal-check");
  }
  // The button that opened a dialog is off by the time the dialog closes.
  const p = await start();
  const { page } = p;
  await page.focus("#add-desk");
  await page.keyboard.press("Enter");
  await p.ok("asked", p.where, "create-name");
  await p.leave("all");
  assert.equal(await p.where(), "create-name");
  // At once, not with the next refresh, which is held back here.
  await page.evaluate(() => gate("snapshot"));
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  await p.ok("after the dialog", p.where, "register", 400);
}

// Each wait is read once, whatever happens around it, and so are answers and endings.
export async function accessNews() {
  const p = await start();
  const { page } = p;
  await page.focus("#room-select");
  await page.waitForTimeout(1200);
  assert.deepEqual(await p.said(), []);
  await Promise.all([p.wait(0, "permission", 3), p.wait(2, "question", 70), p.wait(3, "permission", 5)]);
  const three = ["이끼, 승인을 기다리는 중", "여울, 답변을 기다리는 중", "고사리, 승인을 기다리는 중"];
  await p.ok("three at once", async () => (await p.said()).toSorted(), three.toSorted());
  // Time passes, reads fail and the list is opened: nothing is said again.
  await page.evaluate(() => { fake.fail = true; });
  await p.ok("unread", p.count, null);
  await page.evaluate(() => { fake.fail = false; });
  await p.ok("read again", p.count, "확인 필요 3");
  await page.waitForTimeout(1200);
  assert.equal((await p.said()).length, 3);
  assert.equal(await p.where(), "room-select");
  // One is answered while another asks: the number stays, and the news is still told.
  await Promise.all([p.wait(0, null), p.wait(1, "permission", 0)]);
  await p.ok("same number", p.said, [...(await p.said()), "물레, 승인을 기다리는 중"]);
  assert.equal(await p.count(), "확인 필요 3");
  // The same resident asks for the same thing again.
  await p.wait(1, null);
  await p.ok("released", p.count, "확인 필요 2");
  await p.wait(1, "permission", 0);
  await p.ok("asked twice", async () => (await p.said()).filter((one) => one.startsWith("물레")).length, 2);
  // The next request follows before anybody saw the first one end: only its time starts over.
  await p.wait(2, "question", 0);
  await p.ok("the next question", async () => (await p.said()).filter((one) => one.startsWith("여울")).length, 2);
  await p.set(4, "done");
  await p.ok("answered", async () => (await p.said()).at(-1), "바위, 응답을 마치고 대기 중");
  await page.evaluate(() => { fake.states[5] = "exited"; });
  await p.refresh();
  await p.ok("ended", async () => (await p.said()).at(-1), "개울, 프로세스 종료");
  // A state that could not be read for a while, and a worktree that was missing, come back as they were.
  const before = await p.said();
  await page.evaluate(() => { left.add("w4"); left.add("w3"); });
  await p.refresh();
  await p.ok("missing", () => page.locator("#room-select option").count(), 10);
  await page.evaluate(() => left.clear());
  await p.refresh();
  await p.ok("here again", p.count, "확인 필요 3");
  await page.waitForTimeout(1200);
  assert.deepEqual(await p.said(), before);
  // A warning is read as well, only the new line of it.
  await page.evaluate(() => { fake.warnings = [{ project: "숲", worktree: "옛가지", fault: { code: "worktreeChanged" } }]; });
  await p.refresh();
  await p.ok("warned", async () => (await p.said()).at(-1), "숲 / 옛가지 · 워크트리 경로나 Git 정보가 변경되었습니다. 새로고침해 주세요.");
  await page.evaluate(() => { fake.warnings = ["옛가지", "새가지"].map((worktree) => ({ project: "숲", worktree, fault: { code: "worktreeChanged" } })); });
  await p.refresh();
  await p.ok("warned again", async () => (await p.said()).at(-1), "숲 / 새가지 · 워크트리 경로나 Git 정보가 변경되었습니다. 새로고침해 주세요.");
  assert((await p.said()).every((one) => !one.endsWith("(hidden)")));
}

// A dialog hides the page from assistive technology, so its news is told inside it or after it.
export async function accessNewsInDialogs() {
  const p = await start();
  const { page } = p;
  await p.panel("w0", "이끼");
  await page.click("#terminal-files");
  await p.ok("editor", () => page.locator(".editor").isVisible());
  await p.wait(1, "permission", 0);
  await p.ok("in the editor", p.said, ["물레, 승인을 기다리는 중"]);
  await page.keyboard.press("Escape");
  await page.click("#add-desk");
  await p.wait(2, "question", 0);
  for (const i of [3, 4, 5, 6, 7, 8]) await p.wait(i, "permission", 0);
  await p.ok("noticed", p.count, "확인 필요 8");
  // One of them is answered before the dialog closes.
  await p.wait(8, null);
  await p.ok("answered", p.count, "확인 필요 7");
  assert.equal((await p.said()).length, 1);
  await page.keyboard.press("Escape");
  // Nobody else is missing, and whoever was answered meanwhile is not named.
  await p.ok("after the question", async () => (await p.said()).toSorted(), ["여울, 답변을 기다리는 중",
    ...["물레", "고사리", "바위", "개울", "솔잎", "버섯"].map((name) => `${name}, 승인을 기다리는 중`)].toSorted());
}

// The open panel says itself that its session ended, unless it had stopped reading it.
export async function accessEndedInPanel() {
  for (const lost of [false, true]) {
    const p = await start();
    const { page } = p;
    await page.evaluate(() => {
      fake.attach = null;
      for (const i of [0, 9]) fake.sessions["w" + i] = { id: 20 + i, state: "running", queue: [], input: "" };
    });
    await p.panel("w0", "이끼");
    if (lost) {
      await page.evaluate(() => { fake.readErrors.w0 = { code: "terminal" }; });
      await p.ok("stopped", () => page.locator("#terminal-status").textContent(), "터미널에 오류가 생겼습니다.");
    }
    await page.evaluate(() => { fake.sessions.w0.state = "exited"; });
    if (!lost) await p.ok("in the panel", () => page.locator("#terminal-status").textContent(), "Codex 프로세스가 종료되었습니다.");
    await page.evaluate(() => { fake.sessions.w9.state = "exited"; });
    await p.refresh();
    await p.ok("the other one", async () => (await p.said()).includes("도토리, 프로세스 종료"));
    assert.equal((await p.said()).includes("이끼, 프로세스 종료"), lost);
  }
}

// The folder picker is open for longer than a refresh, and is then closed without a choice.
export async function accessPicker() {
  const p = await start();
  const { page } = p;
  await page.focus("#register");
  await page.evaluate(() => { fake.pickCancels = true; gate("register"); });
  await page.keyboard.press("Enter");
  await p.ok("off", () => page.locator("#register").isDisabled());
  await p.leave("w5");
  await page.waitForTimeout(200);
  await page.evaluate(() => fake.release["register"]());
  await p.ok("back", p.where, "register");
}

const starts = (page) => page.evaluate(() => fake.starts.map(({ worktreeId }) => worktreeId));

// U2: a new branch for another task. U6: the next day nothing runs, and a session starts again.
export async function accessTaskStart() {
  const p = await start();
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.states.fill("idle"); });
  await p.refresh();
  await p.ok("nothing runs", () => page.locator("#waiting-title").textContent(), "시작 전 12");
  await p.tab("add-desk");
  await p.press("Enter");
  await page.keyboard.type("fern");
  await p.press("Enter");
  await p.ok("made", p.where, "robot-open");
  await p.press("Enter");
  await p.ok("offered", p.where, "terminal-start");
  await p.press("Enter");
  await p.ok("in the new session", p.where, "terminal");
  await page.keyboard.type("first task\r");
  await p.press("Meta+1");
  await p.ok("back", p.where, "w12");
  // A worktree of yesterday, from the row below the map.
  await p.tab(() => document.activeElement.dataset.desk === "w1");
  await p.press("Enter");
  await p.ok("bubble", p.where, "robot-open");
  await p.press("Enter");
  await p.ok("offered", p.where, "terminal-start");
  await p.press("Enter");
  await p.ok("in the old worktree", p.where, "terminal");
  await page.keyboard.type("second task\r");
  assert.deepEqual(await starts(page), ["w12", "w1"]);
  const typed = await page.evaluate(() => fake.writes.reduce((all, { worktreeId, bytes }) => ({ ...all, [worktreeId]: (all[worktreeId] ?? "") + String.fromCharCode(...bytes) }), {}));
  assert.deepEqual(typed, { w12: "first task\r", w1: "second task\r" });
}

// U5: a resident who rests gets the next request. U3 and U4: somebody waits, and is answered.
export async function accessTaskAnswer() {
  const p = await start();
  const { page } = p;
  await p.set(0, "done");
  await p.until(0, (seen) => seen.log);
  await p.tab(() => document.activeElement.matches(".resident[data-desk=w0]"));
  await p.press("Enter");
  await p.press("Enter");
  await p.ok("same session", () => page.locator("#terminal-title").textContent(), "이끼");
  await p.ok("in it", p.where, "terminal");
  await p.press("n");
  assert.deepEqual(await page.evaluate(() => fake.writes.map(({ worktreeId }) => worktreeId)), ["w0"]);
  await page.evaluate(() => { fake.writes = []; });
  await p.press("Meta+1");
  await p.ok("back", p.where, "w0");

  await p.wait(7, "permission", 5);
  await p.ok("somebody waits", p.count, "확인 필요 1");
  // Backwards: an open session after the forest keeps Tab for Codex.
  await p.tab("attention-toggle", "Shift+Tab");
  await p.press("Enter");
  await p.press("ArrowDown");
  await p.press("Enter");
  await p.ok("found", p.where, "robot-open");
  await p.press("Enter");
  await p.ok("in the session", p.where, "terminal");
  assert.equal(await page.locator("#terminal-title").textContent(), "버섯");
  assert.equal(await page.evaluate(() => fake.writes.length), 0, "nothing is answered by itself");
  await p.press("y");
  await p.wait(7, null);
  await p.ok("answered", p.count, null);
  assert.equal(await p.where(), "terminal");
  assert.deepEqual(await page.evaluate(() => fake.writes.map(({ worktreeId, bytes }) => [worktreeId, ...bytes])), [["w7", 121]]);
  assert.deepEqual(await starts(page), []);
}
