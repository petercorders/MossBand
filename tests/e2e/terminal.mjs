// Opening a session is a choice: looking starts nothing, a failure can be retried, keys reach Codex.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function start() {
  const p = await open();
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.states.fill("idle"); });
  await page.click("#refresh");
  await page.waitForFunction(() => document.querySelector("#waiting-title").textContent === "시작 전 12");
  const panel = () => page.locator("#terminal-panel").isVisible();
  const bubble = () => page.locator("#robot-bubble").isVisible();
  const status = async (text) => p.ok("status " + text, async () => (await page.locator("#terminal-status").textContent()).includes(text));
  const desk = () => page.evaluate(() => document.activeElement.dataset.desk);
  const calls = (name) => page.evaluate((name) => fake.log.filter((c) => c === name).length, name);
  // From the worktree list with the keyboard alone, to the bubble that offers the session.
  const preview = async () => {
    await page.focus("#waiting-list [data-desk=w0]");
    await page.keyboard.press("Enter");
    await p.ok("bubble", bubble);
  };
  return Object.assign(p, { panel, bubble, status, desk, calls, preview });
}

export async function terminalOpen() {
  const p = await start();
  const { page } = p;
  const width = () => page.locator("#floor").evaluate((node) => node.getBoundingClientRect().width);
  const full = await width();
  // Tab reaches the worktree, without a pointer.
  await page.focus("#room-select");
  for (let i = 0; i < 20 && await p.desk() !== "w0"; i++) await page.keyboard.press("Tab");
  assert.equal(await p.desk(), "w0");
  await page.keyboard.press("Enter");
  await p.ok("bubble", p.bubble);
  assert.equal(await p.focus(), "robot-open");
  assert.equal(await p.panel(), false);
  assert.equal(await p.calls("terminal_attach"), 0);
  await page.keyboard.press("Enter");
  await p.ok("offered", () => page.locator("#terminal-start").isVisible());
  await p.ok("focus on start", p.focus, "terminal-start");
  // Beside the forest, not over it.
  assert.equal(await page.locator("dialog:modal").count(), 0);
  assert.equal(await page.getByRole("complementary", { name: "이끼" }).count(), 1);
  assert(await width() < full);
  assert.equal(await page.locator("#terminal-cwd").textContent(), "/x/0");
  await page.waitForTimeout(300);
  assert.equal(await p.calls("terminal_start"), 0);
  await page.keyboard.press("Escape");
  await p.ok("closed", p.panel, false);
  assert.equal(await p.focus(), "robot-open");
  assert.equal(await p.bubble(), true);
}

export async function terminalStartRetry() {
  const p = await start();
  const { page } = p;
  await page.evaluate(() => { fake.startErrors = ["Codex CLI를 찾을 수 없습니다. Codex CLI를 설치한 뒤 다시 시작 버튼을 눌러 주세요."]; });
  await p.preview();
  await page.keyboard.press("Enter");
  await p.ok("focus on start", p.focus, "terminal-start");
  await page.keyboard.press("Enter");
  await p.status("찾을 수 없습니다");
  assert.equal(await page.locator("#terminal-start").textContent(), "Codex 다시 시작");
  await p.ok("retry has focus", p.focus, "terminal-start");
  await page.keyboard.press("Enter");
  await p.status("실행 중");
  assert.equal(await p.calls("terminal_start"), 2);
}

export async function terminalKeys() {
  const p = await start();
  const { page } = p;
  await p.preview();
  await page.keyboard.press("Enter");
  await p.ok("focus on start", p.focus, "terminal-start");
  await page.keyboard.press("Enter");
  await p.ok("terminal has focus", p.focus, "xterm-helper-textarea");
  await page.keyboard.type("ready");
  await page.keyboard.press("Enter");
  await p.ok("echoed", async () => (await page.locator("#terminal-output").textContent()).includes("ECHO ready"));
  // Escape belongs to Codex here: it goes to the session, and nothing closes.
  await page.keyboard.press("Escape");
  await p.ok("sent", () => page.evaluate(() => fake.writes.filter((one) => one.bytes.length === 1 && one.bytes[0] === 27).length), 1);
  await page.waitForTimeout(200);
  assert.equal(await p.panel(), true);
  assert.equal(await p.bubble(), true);
}
