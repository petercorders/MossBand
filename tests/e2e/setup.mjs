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
  assert.equal(await p.row("git"), "Git 준비됨 git version 2.50.1");
  assert.equal(await p.row("codex"), "Codex 준비됨 codex-cli 0.180.0");
  assert((await p.summary()).startsWith("준비됐습니다."));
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
  assert((await p.summary()).startsWith("준비됐습니다."));
}

export async function setupMissing() {
  const p = await firstRun();
  const { page } = p;
  await set(page, { git: { state: "missing" }, codex: { state: "broken", detail: { code: "toolFailed", detail: "env: node: No such file or directory" } } });
  await page.click("#setup-check");
  await p.ok("named", p.summary, "Git을 먼저 준비해야 프로젝트를 등록할 수 있습니다.");
  assert((await p.row("git")).includes("없음") && (await p.row("git")).includes("xcode-select --install"));
  const codex = await p.row("codex");
  assert(codex.includes("실행 안 됨") && codex.includes("env: node") && codex.includes("npm install -g @openai/codex"), codex);
  await p.shot("setup-missing");

  await set(page, { git: { state: "ready", detail: "git version 2.50.1" }, codex: { state: "missing" } });
  await page.click("#setup-check");
  await p.ok("only codex", p.summary, "프로젝트는 등록할 수 있습니다. 세션을 시작하려면 Codex 또는 Claude Code를 준비하세요.");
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
  assert.equal(await p.row("git"), "Git 확인 못 함");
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
  assert.deepEqual(reached.slice(-2), ["setup-check", "setup-register"], reached.join(" "));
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
    await p.ok("shown", async () => (await p.row("git")).includes("없음"));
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
    // Both buttons are in view without scrolling, however long the reason above them is.
    for (const id of ["setup-check", "setup-register"]) {
      assert(await page.evaluate((id) => {
        const button = document.getElementById(id).getBoundingClientRect();
        const card = document.getElementById("setup").getBoundingClientRect();
        return button.top >= card.top && button.bottom <= card.bottom;
      }, id), `${width} ${id}`);
    }
    await page.focus("#setup-check");
    await page.keyboard.press("Tab");
    const seen = await page.evaluate(() => {
      const button = document.activeElement.getBoundingClientRect();
      const top = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2);
      return [document.activeElement.id, top === document.activeElement, button.height >= 28];
    });
    assert.deepEqual(seen, ["setup-register", true, true], `${width}`);
  }
}
