// A page that starts over finds its sessions as they are: the kept output first, then what is new.
import assert from "node:assert/strict";
import { forest, open } from "./harness.mjs";

// A session that ran before this page was there. An earlier page was given `had`.
async function found({ had = "", more = "", ...session }) {
  const p = await open();
  const { page } = p;
  await page.evaluate(([had, more, session]) => {
    const bytes = (text) => [...new TextEncoder().encode(text)];
    fake.attach = null;
    fake.sessions.w0 = { id: 20, state: "running", queue: [], input: "", out: bytes(had + more), sent: bytes(had).length, ...session };
    gate("read w0");
  }, [had, more, session]);
  await page.click(".worksite[data-desk=w0]");
  await page.click("#robot-open");
  await page.waitForSelector("#terminal-output .xterm", { state: "attached" });
  return Object.assign(p, {
    text: () => page.locator("#terminal-output .xterm-rows").innerText(),
    status: () => page.locator("#terminal-status").textContent(),
    // What reached the session, without the size of the window.
    sent: () => page.evaluate(() => fake.writes.map(({ bytes }) => String.fromCharCode(...bytes)).join("")),
    sizes: () => page.evaluate(() => fake.resizes.map(({ cols, rows }) => [cols, rows])),
    release: () => page.evaluate(() => fake.release["read w0"]()),
  });
}

export async function outputFoundAgain() {
  // Both parts ask the terminal where its cursor is. Only the second one still waits for the answer.
  const p = await found({ had: "BEFORE\r\n\x1b[6n" + "=".repeat(150), more: "\r\nMISSED\x1b[6n", cols: 150, rows: 30 });
  const { page } = p;
  await page.keyboard.type("early");
  await page.waitForTimeout(300);
  // Nothing is known of the session yet: it gets no size and no keys.
  assert.deepEqual([await p.sent(), await p.sizes()], ["", []]);
  // It comes in parts, and one of them holds the end of the old and the start of the new.
  await page.evaluate(() => { fake.packet = 50; });
  await p.release();
  await p.ok("the kept output and the new one", async () => /BEFORE[^]*MISSED/.test(await p.text()));
  // It was shown at the size it was written for, where the long line is one line, before it was fitted.
  await p.ok("fitted once", async () => (await p.sizes()).length, 1);
  await p.ok("one answer", p.sent, "\x1b[3;7R");
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("go");
  await page.keyboard.press("Enter");
  await p.ok("goes on", async () => (await p.text()).includes("ECHO go"));
  assert.equal((await p.text()).split("BEFORE").length, 2, "it was repeated once");
  assert(!(await p.status()).includes("건너뛰었습니다"));
}

export async function outputEndedBefore() {
  const p = await found({ had: "LAST WORDS\x1b[6n", state: "exited" });
  const restart = p.page.locator("#terminal-start");
  await p.ok("checking finished", async () => !(await p.status()).includes("확인 중"));
  assert.equal(await restart.isVisible(), false, "the last read is still held");
  await p.release();
  await p.ok("its output", async () => (await p.text()).includes("LAST WORDS"));
  await p.ok("its end", async () => (await p.status()).includes("종료되었습니다"));
  await p.ok("restart is now available", () => restart.isVisible());
  assert((await p.text()).includes("LAST WORDS"));
  assert.equal(await p.sent(), "");
}

export async function outputSkipped() {
  const had = "x".repeat(40);
  const p = await found({ had, more: "GONE".repeat(5) + "KEPT", start: 60 });
  assert(!(await p.status()).includes("건너뛰었습니다"));
  await p.release();
  await p.ok("the rest", async () => (await p.text()).includes("KEPT"));
  assert(!(await p.text()).includes("GONE"));
  await p.ok("told", async () => (await p.status()).includes("오래된 일부를 건너뛰었습니다"));
  await p.shot("output-skipped");
  await p.page.setViewportSize({ width: 720, height: 560 });
  await p.page.waitForTimeout(300);
  await p.shot("output-skipped-narrow");
  // An earlier page had what is gone: that is no loss.
  const again = await found({ had: had + "KEPT", start: 40 });
  await again.release();
  await again.ok("the rest", async () => (await again.text()).includes("KEPT"));
  assert(!(await again.status()).includes("건너뛰었습니다"));
}

const bytes = (text) => [...new TextEncoder().encode(text)];

async function worktreeAvailable(p, available) {
  await p.page.evaluate((available) => { fake.problem = available ? null : { code: "repositoryMissing" }; }, available);
  await p.page.click("#refresh");
  await p.ok("the snapshot changed", () => p.page.locator("#room-select option[value=w0]").count(), Number(available));
}

export async function outputWorktreeReturns() {
  const p = await forest();
  await p.run(0);
  await worktreeAvailable(p, false);
  await p.page.evaluate(() => {
    fake.sessions.w0.queue.push("\r\nBACK");
    fake.problem = null;
    fake.fresh = [];
  });
  await p.page.click("#terminal-check");
  await p.has("BACK");
  assert(await p.page.evaluate(() => fake.fresh.includes(true)), "the panel requested a fresh snapshot");
  const displayed = await p.page.locator("#terminal-output .xterm-rows").innerText();
  assert.equal(displayed.split("SESSION w0").length, 2);
  await p.page.locator(".xterm-helper-textarea").focus();
  await p.type("after returning");
}

export async function outputWorktreeReturnsBetweenSnapshots() {
  const p = await forest();
  await p.run(0);
  const { page } = p;
  await page.evaluate(() => { fake.readErrors.w0 = { code: "worktreeChanged" }; });
  await p.ok("the terminal lost its path", () => page.locator("#terminal-check").isVisible());
  await page.evaluate(() => {
    delete fake.readErrors.w0;
    fake.sessions.w0.queue.push("\r\nBACK BETWEEN SNAPSHOTS");
  });
  await page.click("#refresh");
  await p.has("BACK BETWEEN SNAPSHOTS");
}

export async function outputAttachWhileMissing() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => {
    fake.sessions.w0 = { id: 20, state: "running", queue: ["LATE"], input: "" };
    gate("attach w0");
  });
  await p.show(0);
  await p.ok("attach issued", () => page.evaluate(() => fake.log.includes("terminal_attach")));
  await worktreeAvailable(p, false);
  await page.evaluate(() => fake.release["attach w0"]());
  await page.waitForTimeout(250);
  assert.equal(await page.locator("#terminal-files").isVisible(), false);
  assert.equal(await page.locator("#terminal-output .xterm").count(), 0);
  assert.equal(await page.evaluate(() => fake.reads.some(({ worktreeId }) => worktreeId === "w0")), false);
  await worktreeAvailable(p, true);
  await p.has("LATE");
}

export async function outputBackgroundAttachWhileMissing() {
  const p = await open({ slow: true, sessions: { w0: { id: 20, state: "running", queue: ["BACKGROUND"], input: "" } } });
  const read = () => p.page.evaluate(() => fake.reads.some(({ worktreeId }) => worktreeId === "w0"));
  await worktreeAvailable(p, false);
  await p.page.evaluate(() => fake.release.first());
  await p.page.waitForTimeout(250);
  assert.equal(await read(), false);
  await worktreeAvailable(p, true);
  await p.ok("the restored background reader", read);
}

// The page loads again while sessions run. Each has a reader again before any panel is opened.
export async function outputTakenUp() {
  const running = (id, had, more, rest) => ({ id, state: "running", queue: [], input: "", out: bytes(had + more), sent: bytes(had).length, ...rest });
  const p = await open({ sessions: {
    w0: running(20, "ASKED\x1b[6n", "ASKS\x1b[6n"),
    w1: running(21, "GONE", "", { state: "exited" }),
    // Its oldest output is gone, so its screen may lack what was drawn there.
    w2: running(22, "x".repeat(30) + "KEPT", "", { start: 30 }),
    w3: running(23, "x".repeat(30) + "KEPT", "", { start: 30, cols: 80, rows: 2 }),
  } });
  const { page } = p;
  const taken = () => page.evaluate(() => ["w0", "w1", "w2"].map((id) => fake.reads.filter((one) => one.worktreeId === id).at(-1)?.from ?? null));
  await page.evaluate(() => { fake.attach = null; });
  await p.ok("read to the end", taken, [17, null, 34]);
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fake.writes.map((one) => [one.worktreeId, String.fromCharCode(...one.bytes)])), [["w0", "\x1b[1;10R"]]);
  // Codex draws a whole screen for a new size only, so it gets one and then its own again.
  const resizes = (id) => page.evaluate((id) => fake.resizes.filter((one) => one.worktreeId === id), id);
  // Two rows are the fewest there can be.
  await p.ok("drawn again with two rows", () => resizes("w3"), [{ worktreeId: "w3", cols: 80, rows: 3 }, { worktreeId: "w3", cols: 80, rows: 2 }]);
  await p.ok("drawn again", () => resizes("w2"), [{ worktreeId: "w2", cols: 80, rows: 23 }, { worktreeId: "w2", cols: 80, rows: 24 }]);
  // Reading goes on out of sight, and says so.
  const last = () => page.evaluate(() => fake.reads.at(-1).hidden);
  assert.equal(await last(), false);
  await page.evaluate(() => { window.hiddenNow = true; });
  await p.ok("out of sight", last, true);
  await page.evaluate(() => { window.hiddenNow = false; });
  await page.click(".worksite[data-desk=w0]");
  await page.click("#robot-open");
  await p.ok("shown", async () => (await page.locator("#terminal-output .xterm-rows").innerText()).includes("ASKEDASKS"));
  assert.equal(await page.evaluate(() => fake.reads.filter((one) => one.worktreeId === "w0" && one.from === 0).length), 1, "read once");
}

// A page that is alive falls too far behind in the middle of a sequence.
export async function outputGap() {
  const p = await found({ more: "FIRST\r\n\x1b]0;a title without its e" });
  const { page } = p;
  await p.release();
  await p.ok("before", async () => (await p.text()).includes("FIRST"));
  const before = (await p.sizes()).length;
  await page.evaluate(() => {
    const one = fake.sessions.w0;
    one.out.push(...new TextEncoder().encode("nd\x07" + "LOST".repeat(5) + "AFTER"));
    one.start = one.out.length - 5;
  });
  await p.ok("whole again, under what was there", async () => /FIRST\s+AFTER/.test(await p.text()));
  await p.ok("told", async () => (await p.status()).includes("오래된 일부를 건너뛰었습니다"));
  await p.ok("drawn again", async () => (await p.sizes()).length, before + 2);
}

// The page's first question about a session is answered when that one has ended and another one runs.
export async function outputLateFind() {
  const p = await open({ slow: true, sessions: { w0: { id: 20, state: "running", queue: [], input: "", out: bytes("OLD"), sent: 0 } } });
  const { page } = p;
  const status = () => page.locator("#terminal-status").textContent();
  await page.click(".worksite[data-desk=w0]");
  await page.click("#robot-open");
  await p.ok("found by the panel", status, "Codex 프로세스 실행 중 · 패널을 닫아도 세션은 유지됩니다.");
  await page.evaluate(() => { fake.sessions.w0.state = "exited"; });
  await p.ok("ended", async () => (await status()).includes("종료되었습니다"));
  await page.click("#terminal-start");
  await p.ok("another one", async () => (await page.locator("#terminal-output .xterm-rows").innerText()).includes("SESSION w0"));
  await page.evaluate(() => fake.release.first());
  await page.waitForTimeout(300);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("go");
  await page.keyboard.press("Enter");
  await p.ok("goes on", async () => (await page.locator("#terminal-output .xterm-rows").innerText()).includes("ECHO go"));
  assert((await status()).includes("실행 중"));
}

// Codex keeps the size of the window, also when the last change of it did not arrive.
export async function outputSizeAgain() {
  const p = await found({ had: "BEFORE" });
  const { page } = p;
  await p.release();
  await p.ok("fitted", async () => (await p.sizes()).length, 1);
  const [size] = await p.sizes();
  await page.evaluate(() => { fake.sessions.w0.rows -= 1; });
  await page.click("#terminal-close");
  await page.click("#robot-open");
  await p.ok("sent again", p.sizes, [size, size]);
}
