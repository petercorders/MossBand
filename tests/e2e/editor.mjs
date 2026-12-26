// The file editor belongs to the worktree it was opened for, and closing it loses nothing unasked.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function start(options) {
  const p = await open(options);
  const { page } = p;
  await page.evaluate(() => { fake.files = { w0: "fixture w0\n", w1: "fixture w1\n" }; });
  const show = async (i) => {
    await page.selectOption("#room-select", "w" + i);
    await page.locator(`.worksite[data-desk=w${i}]`).click();
    await page.click("#robot-open");
    await page.waitForSelector("#terminal-files:visible");
  };
  const content = () => page.locator(".cm-content").innerText();
  const editor = () => page.locator("dialog.editor").isVisible();
  const prompt = () => page.locator("#editor-prompt-text").isVisible();
  const edit = async (i) => {
    await page.click("#terminal-files");
    await page.click(".editor-entry.file");
    await p.ok("own file", async () => (await content()).trim(), "fixture w" + i);
  };
  const append = async (text) => {
    await page.locator(".cm-content").click();
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.type(text);
  };
  const saves = () => page.evaluate(() => fake.saves);
  return Object.assign(p, { show, content, editor, prompt, edit, append, saves });
}

// The editor's code arrives after the user has gone to another worktree.
export async function editorLateLoad() {
  const p = await start();
  const { page } = p;
  let asked, release;
  const requested = new Promise((ok) => { asked = ok; });
  const held = new Promise((ok) => { release = ok; });
  await page.route("**/assets/editor-*.js", async (route) => {
    asked();
    await held;
    await route.continue();
  }, { times: 1 });
  await p.show(1);
  await page.click("#terminal-files");
  await requested;
  await p.show(0);
  await p.show(1);
  const loaded = page.waitForResponse(/assets\/editor-.*\.js/);
  release();
  await loaded;
  await page.waitForTimeout(300);
  // The request was for the panel that was open then, so nothing opens now.
  assert.equal(await page.locator("dialog.editor[open]").count(), 0);
  await p.edit(1);
  assert.equal(await page.locator("#editor-title").textContent(), "물레");
}

export async function editorCloseChoices() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await p.edit(1);
  await p.append("unsaved");
  // Escape on the question keeps the file as it was.
  await page.click("#editor-close");
  await p.ok("asked", p.prompt);
  await page.keyboard.press("Escape");
  await p.ok("kept", p.prompt, false);
  assert.equal(await p.editor(), true);
  assert.match(await p.content(), /unsaved/);
  assert.deepEqual(await p.saves(), []);
  // Saving writes to this worktree, closes and leads back to where the editor was opened.
  await page.click("#editor-close");
  await page.click("#editor-prompt-save");
  await p.ok("closed", p.editor, false);
  assert.equal(await p.focus(), "terminal-files");
  assert.deepEqual(await p.saves(), [{ worktreeId: "w1", path: "readme.txt" }]);
  assert.match(await page.evaluate(() => fake.files.w1), /unsaved/);
  // Another worktree shows its own file, and dropping the change writes nothing.
  await p.show(0);
  await p.edit(0);
  assert(!(await p.content()).includes("unsaved"));
  await p.append("discard this");
  await page.click("#editor-close");
  await page.click("#editor-discard");
  await p.ok("closed again", p.editor, false);
  assert.equal(await p.focus(), "terminal-files");
  assert.equal((await p.saves()).length, 1);
  assert.equal(await page.evaluate(() => fake.files.w0), "fixture w0\n");
}

export async function editorSaveTarget() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await p.edit(1);
  await p.append("from w1");
  await page.click("#editor-save");
  await p.ok("saved", async () => (await p.saves()).length, 1);
  assert.deepEqual(await p.saves(), [{ worktreeId: "w1", path: "readme.txt" }]);
  assert.equal(await page.evaluate(() => fake.files.w0), "fixture w0\n");
}

export async function editorLateWriteRecovery() {
  const p = await start();
  const { page } = p;
  const original = "/checkout/readme.txt";
  const recovery = "/app/editor-recovery/save-1-0/previous";
  const before = await page.evaluate(() => fake.snapshots);
  await page.evaluate(([original, path]) => { fake.recoveries = [{ original, path, changed: true }]; }, [original, recovery]);
  await page.click("#refresh");
  await p.ok("snapshot returns the existing recovery", () => page.evaluate((before) => fake.snapshots > before, before));
  await p.ok("snapshot was applied", () => page.locator("#refresh").getAttribute("aria-busy"), "false");
  await page.evaluate(() => gate("snapshot"));
  await p.show(1);
  await p.edit(1);
  assert.equal(await page.locator("#editor-recovery-note").isVisible(), true);
  await page.evaluate(() => {
    fake.recoveries = [];
    fake.release.snapshot();
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await p.ok("old recovery cleared", () => page.locator("#editor-recovery").isVisible(), false);
  await p.append("saved in Mossband");
  await page.click("#editor-save");
  await p.ok("save written", async () => (await p.saves()).length, 1);
  await page.evaluate(([original, path]) => { fake.recoveries = [{ original, path, changed: false }]; }, [original, recovery]);
  await p.ok("recovery available", () => page.locator("#editor-recovery").isVisible());
  assert.equal(await page.locator("#editor-recovery-note").isVisible(), false);
  await page.evaluate(() => { fake.recoveries[0].changed = true; });
  await p.ok("late write shown", () => page.locator("#editor-recovery-note").isVisible());
  assert.match(await p.content(), /saved in Mossband/);
  await page.click("#editor-recovery");
  assert.equal(await page.locator(".editor-prompt[open] textarea").inputValue(), `별도로 변경된 버전 · ${original}\n${recovery}`);
  await page.evaluate(() => { fake.recoveries[0].path = null; });
  await p.ok("missing recovery explained", () =>
    page.locator(".editor-prompt[open] textarea").inputValue().then((value) => value.includes("보관 한도")));
  assert.match(await page.locator("#editor-recovery-note").textContent(), /이전 파일의 상태를 확인/);
}

export async function editorMixedLineEndings() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await page.evaluate(() => { fake.files.w1 = "first\r\nsecond\rthird\n"; });
  await page.click("#terminal-files");
  await page.click(".editor-entry.file");
  await p.ok("line breaks visible", () => page.locator(".cm-line").allTextContents(), ["first", "second", "third", ""]);
  assert.match(await page.locator("#editor-status").textContent(), /줄 끝/);
  await p.append("cannot edit");
  assert(!(await p.content()).includes("cannot edit"));
  assert.equal(await page.locator("#editor-save").isDisabled(), true);
  assert.deepEqual(await p.saves(), []);
}

export async function editorPasteKeepsLineEndings() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await page.evaluate(() => { fake.files.w1 = "existing\r\n"; });
  await page.click("#terminal-files");
  await page.click(".editor-entry.file");
  const content = page.locator(".cm-content");
  await content.evaluate((node) => {
    const data = new DataTransfer();
    data.setData("text/plain", "first\nsecond\rthird\r\n");
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.click("#editor-save");
  await p.ok("pasted text written", () => page.evaluate(() => fake.files.w1), "first\r\nsecond\r\nthird\r\nexisting\r\n");
}

export async function editorLimitedFolderFilter() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await page.evaluate(() => { fake.listing = { entries: [{ name: "readme.txt", directory: false }], limited: true }; });
  await page.click("#terminal-files");
  await page.waitForSelector(".editor-entry.file");
  assert.match(await page.locator(".editor-file-tools").innerText(), /이 폴더의 일부 항목을 표시합니다/);
  await page.fill("#editor-filter", "missing");
  assert.match(await page.locator("#editor-list-note").textContent(), /표시한 항목/);
  assert.equal(await page.locator("#editor-list-limited").isVisible(), true);
  await page.fill("#editor-filter", "readme");
  assert.equal(await page.locator(".editor-entry.file").count(), 1);
  assert.equal(await page.locator("#editor-list-limited").isVisible(), true);
}
