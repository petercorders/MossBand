// The first run: what an empty forest says about Git and Codex, and the way from it to a session.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function firstRun(options = {}) {
  const p = await open({ first: true, ...options });
  const { page } = p;
  const text = (selector) => page.locator(selector).innerText();
  const summary = () => text("#setup-summary");
  const asked = () => page.evaluate(() => fake.checks_ready);
  const row = (name) => text(`#setup-${name}`).then((all) => all.replace(/\s+/g, " "));
  await p.ok("answered", async () => (await summary()).includes("확인하는 중"), false);
  return Object.assign(p, { text, summary, asked, row });
}

const set = (page, readiness) => page.evaluate((readiness) => Object.assign(fake.readiness, readiness), readiness);

export async function setupReady() {
  const p = await firstRun();
  const { page } = p;
  assert.match(await p.row("git"), /^Git은 선택 사항입니다/);
  assert.equal(await p.row("codex"), "Codex 준비됨 codex-cli 0.180.0");
  assert((await p.summary()).startsWith("폴더를 고른 뒤"));
  assert.equal(await page.locator("#empty").isVisible(), false);
  assert.equal(await page.locator("#setup code:visible").count(), 0);
  assert.equal(await page.locator("#setup-claudeCode").isVisible(), false);
  // It does not take the focus, and the five-second refresh asks nothing again.
  assert.equal(await p.focus(), "BODY");
  await p.ok("refreshed", () => page.evaluate(() => fake.snapshots >= 2), true, 9000);
  assert.equal(await p.asked(), 1);
  await p.shot("setup-ready");
}

export async function setupClaudeOnly() {
  const p = await firstRun();
  const { page } = p;
  await set(page, { codex: { state: "missing" }, claudeCode: { state: "ready", detail: "2.1.42 (Claude Code)" } });
  await page.click("#setup-check");
  await p.ok("Claude can start sessions on its own", () => p.row("claudeCode"), "Claude Code 준비됨 2.1.42 (Claude Code)");
  assert((await p.summary()).startsWith("폴더를 고른 뒤"));
}

export async function setupMissing() {
  const p = await firstRun();
  const { page } = p;
  await set(page, { git: { state: "missing" }, codex: { state: "broken", detail: { code: "toolFailed", detail: "env: node: No such file or directory" } } });
  await page.click("#setup-check");
  await p.ok("only the session tool needs setup", p.summary,
    "폴더는 바로 추가할 수 있습니다. 세션을 시작하려면 Codex 또는 Claude Code를 준비하세요.");
  assert.match(await p.row("git"), /^Git은 선택 사항입니다/);
  assert.equal(await page.locator("#setup-register").isEnabled(), true);
  const codex = await p.row("codex");
  assert(codex.includes("실행 안 됨") && codex.includes("env: node") && codex.includes("npm install -g @openai/codex"), codex);
  await p.shot("setup-missing");

  await set(page, { git: { state: "ready", detail: "git version 2.50.1" }, codex: { state: "missing" } });
  await page.click("#setup-check");
  await p.ok("only codex", p.summary, "폴더는 바로 추가할 수 있습니다. 세션을 시작하려면 Codex 또는 Claude Code를 준비하세요.");
  assert((await p.row("codex")).includes("~/.volta/bin"));
  assert((await p.row("claudeCode")).includes("brew install --cask claude-code"));
  assert(!(await p.row("git")).includes("xcode-select"));

  // Another version works, and the card says which one was checked.
  await set(page, { codex: { state: "ready", detail: "codex-cli 10.180.0" } });
  await page.click("#setup-check");
  await p.ok("other version", async () => (await p.row("codex")).includes("0.180.0에서 확인"));

  await page.evaluate(() => { fake.readinessFails = true; });
  await page.click("#setup-check");
  await p.ok("unknown", p.summary, "확인하지 못했습니다. 다시 확인해 주세요.");
  assert.match(await p.row("git"), /^Git은 선택 사항입니다/);
  assert.equal(await page.locator("#setup code:visible").count(), 0);
}

export async function setupOneAtATime() {
  const p = await firstRun();
  const { page } = p;
  await page.evaluate(() => gate("readiness"));
  await page.focus("#setup-check");
  await page.keyboard.press("Enter");
  await set(page, { codex: { state: "missing" } });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.equal(await p.asked(), 2);
  assert.equal(await page.locator("#setup-check").getAttribute("aria-disabled"), "true");
  assert.equal(await p.focus(), "setup-check");
  // The held answer was taken before the change, so the presses during it are answered once more.
  await page.evaluate(() => fake.release["readiness"]());
  await p.ok("asked again", async () => (await p.row("codex")).includes("없음"));
  assert.equal(await p.asked(), 3);
  assert.equal(await page.locator("#setup-check").getAttribute("aria-disabled"), null);
}

export async function setupReturn() {
  const p = await firstRun();
  const { page } = p;
  const visibility = (hidden) => page.evaluate((hidden) => {
    window.hiddenNow = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await visibility(true);
  assert.equal(await p.asked(), 1);
  await set(page, { codex: { state: "missing" } });
  await visibility(false);
  await p.ok("read again", async () => (await p.row("codex")).includes("없음"));
  assert.equal(await p.asked(), 2);
  // A terminal beside the window hides nothing: coming back is only a focus.
  await set(page, { codex: { state: "ready", detail: "codex-cli 0.180.0" } });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await p.ok("read on focus", async () => (await p.row("codex")).includes("준비됨"));
  assert.equal(await p.asked(), 3);
}

export async function setupKeyboardToSession() {
  const p = await firstRun();
  const { page } = p;
  const reached = [];
  for (let presses = 0; presses < 8 && reached.at(-1) !== "setup-register"; presses++) {
    await page.keyboard.press("Tab");
    reached.push(await p.focus());
  }
  assert.equal(reached.at(-1), "setup-register");
  assert(!reached.includes("setup-check"), reached.join(" "));
  // Closing the folder picker leaves the card and the focus where they were.
  await page.evaluate(() => { fake.pickCancels = true; gate("register"); });
  await page.keyboard.press("Enter");
  // The disabled button drops the focus; answering before that would hide whether it comes back.
  await p.ok("dropped", p.focus, "BODY");
  await page.evaluate(() => fake.release["register"]());
  await p.ok("back", p.focus, "setup-register");
  await page.evaluate(() => { fake.pickCancels = false; fake.attach = null; fake.states.fill("idle"); });
  await page.keyboard.press("Enter");
  await p.ok("card gone", () => page.locator("#setup").isVisible(), false);
  await p.ok("focus moved", p.focus, "room-select");
  assert.equal(await page.evaluate(() => fake.registered), 1);
  // And the first session starts from there.
  const worktree = () => page.evaluate(() => document.activeElement.dataset.desk);
  for (let presses = 0; presses < 12 && await worktree() !== "w0"; presses++) await page.keyboard.press("Tab");
  assert.equal(await worktree(), "w0");
  await page.keyboard.press("Enter");
  await p.ok("bubble", p.focus, "robot-open");
  await page.keyboard.press("Enter");
  await p.ok("offered", () => page.locator("#terminal-start").textContent(), "Codex 시작");
  assert.equal(await page.locator("#terminal-agent").isVisible(), false);
  await page.focus("#terminal-start");
  await page.keyboard.press("Enter");
  await p.ok("started", () => page.evaluate(() => fake.starts.length), 1);
}

// Registering from the header while the focus is on the card moves it off the card that goes away.
export async function setupRegisteredElsewhere() {
  const p = await firstRun();
  const { page } = p;
  await page.focus("#setup-check");
  await page.evaluate(() => { fake.projects = 1; document.querySelector("#refresh").click(); });
  await p.ok("card gone", () => page.locator("#setup").isVisible(), false);
  await p.ok("focus moved", p.focus, "room-select");
}

export async function setupNarrow() {
  for (const [width, height] of [[720, 560], [1280, 840]]) {
    const p = await firstRun({ viewport: { width, height } });
    const { page } = p;
    await set(page, { git: { state: "missing" }, codex: { state: "broken", detail: { code: "toolFailed", detail: "x".repeat(180) } } });
    await page.click("#setup-check");
    await p.ok("shown", async () => (await p.row("codex")).includes("실행 안 됨"));
    const layout = await page.evaluate(() => {
      const card = document.querySelector("#setup");
      const box = (one) => one.getBoundingClientRect();
      const stage = box(document.querySelector("#stage"));
      const own = box(card);
      return {
        inside: own.top >= stage.top && own.bottom <= stage.bottom && own.left >= stage.left && own.right <= stage.right,
        sideways: card.scrollWidth > card.clientWidth,
        page: document.documentElement.scrollWidth > innerWidth,
      };
    });
    assert.deepEqual(layout, { inside: true, sideways: false, page: false }, `${width}`);
    await p.shot(`setup-${width}`);
    // The first action appears at the top of the card. Both actions can be reached by keyboard.
    await page.focus("#setup-register");
    const seen = await page.evaluate(() => {
      const button = document.activeElement.getBoundingClientRect();
      const top = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2);
      return [document.activeElement.id, top === document.activeElement, button.height >= 28];
    });
    assert.deepEqual(seen, ["setup-register", true, true], `${width}`);
    await page.keyboard.press("Tab");
    assert.equal(await p.focus(), "setup-check");
  }
}

export async function plainFolderFirstSessionAndConnectGit() {
  for (const locale of ["ko-KR", "en-US"]) {
    const en = locale === "en-US";
    const folder = en ? "Field notes" : "숲 기록";
    const task = en ? "Organize the notes" : "기록 정리하기";
    const p = await firstRun({
      locale, names: [folder], project: folder, states: ["idle"], reducedMotion: "reduce",
    });
    const { page } = p;
    await page.evaluate(() => {
      fake.plainPlace = true;
      fake.roomPaths = { w0: "/field-notes" };
      fake.checkoutKeys = ["folder-checkout"];
      fake.attach = null;
      fake.readiness.git = { state: "missing" };
      fake.readiness.claudeCode = { state: "ready", detail: "2.1.358 (Claude Code)" };
    });
    await page.click("#setup-check");
    await p.ok("the tool check finished", () => page.locator("#setup-check").getAttribute("aria-disabled"), null);
    assert.match(await p.row("git"), en ? /^Git is optional/ : /^Git은 선택 사항입니다/);
    assert.doesNotMatch(await p.row("git"), /not found|없음|--install/);
    await p.shot(en ? "plain-first-run-en" : "plain-first-run-ko");

    for (let presses = 0; presses < 16 && await p.focus() !== "setup-register"; presses++) {
      await page.keyboard.press(presses === 0 ? "Shift+Tab" : "Tab");
    }
    assert.equal(await p.focus(), "setup-register");
    await page.keyboard.press("Enter");
    await p.ok("opens straight into the folder's task", p.focus, "terminal-instruction");
    assert.equal(await p.text("#terminal-cwd"), "/field-notes");
    assert.equal(await page.locator("#terminal-files").isVisible(), true);
    assert.equal(await page.locator("#terminal-changes").isVisible(), true);
    assert.equal(await page.locator("#terminal-create").isVisible(), true);
    assert.equal(await page.locator("#add-desk").isVisible(), true);
    assert.equal(await page.locator("#terminal-git-help").isVisible(), false);
    await page.focus("#terminal-changes");
    await page.keyboard.press("Enter");
    await p.ok("changes reveal the hint", () => page.locator("#terminal-git-help").isVisible());
    assert.match(await p.text("#terminal-git-help"), /git init/);
    await page.keyboard.press("Enter");
    await p.ok("changes hide the hint again", () => page.locator("#terminal-git-help").isVisible(), false);
    await page.focus("#terminal-create");
    await page.keyboard.press("Enter");
    await p.ok("folder picker action focused", p.focus, "create-pick-folder");
    assert.equal(await p.text("#create-title"), en ? "New workspace" : "새 워크스페이스");
    assert.doesNotMatch(await p.text("#create-folder-help"), /Git|branch|브랜치/);
    assert.equal(await page.locator("#create-name").isVisible(), false);
    await page.evaluate(() => { fake.pickCancels = true; });
    await page.keyboard.press("Enter");
    await p.ok("cancelled folder picker returns focus", p.focus, "create-pick-folder");
    assert.doesNotMatch(await p.text("#create-error"), /git init/);
    await page.evaluate(() => { fake.pickCancels = false; });
    await page.keyboard.press("Enter");
    await p.ok("same folder reveals the hint", async () => (await p.text("#create-error")).includes("git init"));
    await page.keyboard.press("Escape");
    await p.ok("back to the session panel", p.focus, "terminal-create");
    await page.focus("#terminal-instruction");
    await p.shot(en ? "plain-session-panel-en" : "plain-session-panel-ko");

    await page.keyboard.insertText(task);
    await page.keyboard.press("Tab");
    assert.equal(await p.focus(), "terminal-agent");
    // Chromium uses an OS popup for this select on macOS. Exercise its change event directly.
    if (en) await page.selectOption("#terminal-agent", "claude-code");
    const agent = en ? "claude-code" : "codex";
    await p.ok("uses the chosen tool", () => page.locator("#terminal-agent").inputValue(), agent);
    await p.ok("start is available", () => page.locator("#terminal-start").isVisible());
    await page.keyboard.press("Tab");
    assert.equal(await p.focus(), "terminal-start");
    await page.keyboard.press("Enter");
    await p.ok("task submitted", () => page.evaluate(() => fake.assignments[0]?.instruction.text), task);
    await p.ok("the tool started in the place", () => page.evaluate(() => fake.sessions.w0?.agent), agent);
    await p.ok("terminal output", async () => (await page.locator("#terminal-output").textContent()).includes("SESSION w0"));
    const session = () => page.evaluate(() => fake.sessions.w0.id);
    const original = await session();
    await page.focus("#terminal-close");
    await page.keyboard.press("Enter");
    await p.ok("forest resident", () => page.locator(".worksite[data-desk=w0]").count(), 1);
    await p.shot(en ? "plain-forest-en" : "plain-forest-ko");
    await page.locator(".worksite[data-desk=w0]").focus();
    await page.keyboard.press("Enter");
    await p.ok("speech bubble", p.focus, "robot-open");
    await page.keyboard.press("Enter");
    await p.ok("same terminal reopened", () => page.locator("#terminal-output").isVisible());

    await page.evaluate(() => { fake.plainPlace = false; });
    await page.focus("#refresh");
    await page.keyboard.press("Enter");
    await p.ok("Git controls appear in the open panel", () => page.locator("#terminal-changes").isVisible());
    assert.equal(await page.locator("#terminal-create").isVisible(), true);
    assert.equal(await page.locator("#terminal-git-help").isVisible(), false);
    assert.equal(await session(), original);
    assert.equal(await page.evaluate(() => fake.starts.length), 1);

    await page.evaluate(() => { fake.plainPlace = true; });
    await page.focus("#refresh");
    await page.keyboard.press("Enter");
    await p.ok("plain folder changes control can reveal help", () => page.locator("#terminal-changes").getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator("#terminal-files").isVisible(), true);
    assert.equal(await session(), original);
    await page.evaluate(() => { fake.pickedFolder = { name: "Garden notes", path: "/garden-notes" }; });
    await page.focus("#terminal-create");
    await page.keyboard.press("Enter");
    await p.ok("pick a different folder", p.focus, "create-pick-folder");
    await page.keyboard.press("Enter");
    await p.ok("new folder selected as a workspace", () => page.inputValue("#room-select"), "new-folder");
    assert.equal(await page.evaluate(() => fake.creates.length), 0);

  }
}
