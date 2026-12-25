// Sessions stay with their own worktree while the user looks and moves elsewhere.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

// A forest where nothing has been started yet, so that every session is one the scenario starts.
async function start(options) {
  const p = await open(options);
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.states.fill("idle"); });
  await page.click("#refresh");
  await page.waitForFunction(() => document.querySelector("#waiting-title").textContent === "시작 전 12");
  const desk = (i) => page.locator(`#waiting-list [data-desk=w${i}], .worksite[data-desk=w${i}]`);
  const look = async (i) => {
    await page.selectOption("#room-select", "w" + i);
    await desk(i).click();
  };
  const show = async (i) => {
    await look(i);
    await page.click("#robot-open");
  };
  const title = () => page.locator("#terminal-title").textContent();
  const output = () => page.locator("#terminal-output").textContent();
  const has = (what) => p.ok(`output has ${what}`, async () => (await output()).includes(what));
  const inTerminal = () => page.evaluate(() => !!document.activeElement?.classList.contains("xterm-helper-textarea"));
  const type = async (entry) => {
    await p.ok("typing goes to the terminal", inTerminal);
    await page.keyboard.type(entry);
    await page.keyboard.press("Enter");
    await has("ECHO " + entry);
  };
  const run = async (i) => {
    await show(i);
    await page.click("#terminal-start");
    await has("SESSION w" + i);
  };
  const written = () => page.evaluate(() => fake.writes.map((one) => one.worktreeId + ":" + new TextDecoder().decode(Uint8Array.from(one.bytes))));
  const starts = () => page.evaluate(() => fake.starts.map((one) => one.worktreeId));
  return Object.assign(p, { desk, look, show, run, title, output, has, type, inTerminal, written, starts });
}

export async function sessionBrowse() {
  const p = await start();
  const { page } = p;
  await p.run(0);
  await p.type("first");
  // The forest scrolls only once there is a further site to go to.
  await page.evaluate(() => { fake.states.fill("running", 4); });
  await page.click("#refresh");
  await p.ok("further sites", () => page.locator("#waiting-title").textContent(), "시작 전 3");
  const box = await page.locator("#map").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 240);
  await p.ok("wheel moves the forest sideways", async () => (await page.locator("#map").evaluate((node) => node.scrollLeft)) > 0);
  assert.equal(await p.title(), "이끼");
  // Looking at another worktree keeps the open session.
  await p.look(1);
  await p.ok("bubble", () => page.locator("#robot-title").textContent(), "물레");
  assert.equal(await p.title(), "이끼");
  assert((await p.output()).includes("ECHO first"));
  // Switching is its own act, and starts nothing.
  await page.click("#robot-open");
  await p.ok("switched", p.title, "물레");
  await p.ok("offered", () => page.locator("#terminal-start").isVisible());
  assert(!(await p.output()).includes("first"));
  assert.deepEqual(await p.starts(), ["w0"]);
}

export async function sessionLateStart() {
  const p = await start();
  const { page } = p;
  await p.run(0);
  await p.type("primary");
  await p.show(1);
  await page.evaluate(() => gate("start w1"));
  await page.click("#terminal-start");
  await p.ok("starting", async () => (await page.locator("#terminal-status").textContent()), "Codex 시작 중…");
  await p.show(0);
  await p.has("ECHO primary");
  await page.evaluate(() => fake.release["start w1"]());
  // It runs in the background: its output is read without being shown.
  await p.ok("read in the background", () => page.evaluate(() => fake.sessions.w1.queue.length), 0);
  await page.waitForTimeout(200);
  assert.equal(await p.title(), "이끼");
  assert(!(await p.output()).includes("SESSION w1"));
  await p.type("after");
  assert.equal((await p.written()).filter((one) => one.startsWith("w1:")).length, 0);
  // Output produced while another worktree is shown is there on return.
  await page.evaluate(() => fake.sessions.w1.queue.push("\r\nWHILE AWAY"));
  await p.ok("read while away", () => page.evaluate(() => fake.sessions.w1.queue.length), 0);
  await p.show(1);
  await p.has("WHILE AWAY");
  await p.has("SESSION w1");
  // It is the same terminal as before: the output is not asked for once more.
  assert.equal(await page.evaluate(() => fake.reads.filter((one) => one.worktreeId === "w1" && one.from === 0).length), 1);
}

export async function sessionLateAttach() {
  const p = await start();
  const { page } = p;
  await p.run(0);
  await p.type("primary");
  await p.run(1);
  await p.show(0);
  await page.evaluate(() => gate("attach w1"));
  await p.show(1);
  await p.ok("checking", async () => (await page.locator("#terminal-status").textContent()), "로컬 워크트리 확인 중…");
  await p.show(0);
  await p.has("ECHO primary");
  await page.evaluate(() => fake.release["attach w1"]());
  await page.waitForTimeout(300);
  assert.equal(await p.title(), "이끼");
  assert(!(await p.output()).includes("SESSION w1"));
  await p.type("still-primary");
  assert.equal((await p.written()).filter((one) => one.startsWith("w1:")).length, 0);
}

export async function sessionReattach() {
  const p = await start();
  const { page } = p;
  await p.run(0);
  await p.type("kept");
  await page.click("#terminal-close");
  await p.ok("closed", () => page.locator("#terminal-panel").isVisible(), false);
  assert.equal(await p.focus(), "robot-open");
  await page.keyboard.press("Enter");
  await p.has("ECHO kept");
  await p.type("again");
  assert.deepEqual(await p.starts(), ["w0"]);
}

export async function sessionNewSite() {
  const p = await start();
  const { page } = p;
  await p.run(0);
  await page.click("#terminal-create");
  await page.fill("#create-name", "fern");
  await page.click("#create-submit");
  await p.ok("new one chosen", () => page.locator("#room-select").inputValue(), "w12");
  await page.click("#robot-open");
  await p.ok("offered", () => page.locator("#terminal-start").isVisible());
  assert.equal(await page.locator("#terminal-cwd").textContent(), "/x/fern");
  assert.deepEqual(await p.starts(), ["w0"]);
  await page.click("#terminal-start");
  await p.has("SESSION w12");
  await p.type("in-fern");
  assert((await p.written()).at(-1).startsWith("w12:"));
  await p.ok("resident of the new worktree", () => page.locator(".resident[data-desk=w12]").count(), 1);
  await page.click("#terminal-close");
  await page.click("#robot-open");
  await p.has("ECHO in-fern");
  assert.deepEqual(await p.starts(), ["w0", "w12"]);
}
