import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function start(options) {
  const p = await open(options);
  const { page } = p;
  await page.evaluate(() => {
    fake.find = { stops: 0, calls: [], delivered: [], answers: {}, opens: [] };
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "editor_find_stop") return ++fake.find.stops;
      if (cmd === "editor_find") {
        fake.find.calls.push(args);
        const { text } = args.query;
        const answer = structuredClone(fake.find.answers[text] ?? { files: [], limited: false });
        await fake.held["find:" + text];
        // Deliberately deliver old replies so the view's cancellation guard is exercised.
        fake.find.delivered.push(text);
        return answer;
      }
      if (cmd === "editor_open") fake.find.opens.push(args);
      return invoke(cmd, args);
    };
  });
  const edit = async (id) => {
    await page.selectOption("#room-select", id);
    await page.locator(".worksite[data-desk=" + id + "]").click();
    await page.click("#robot-open");
    await page.click("#terminal-files");
    await page.waitForSelector("dialog.editor[open]");
    await page.waitForSelector("#editor-find-files:enabled");
  };
  const panel = page.locator("dialog.editor-find");
  const query = panel.getByRole("combobox");
  return { ...p, edit, panel, query, rows: panel.getByRole("option"), status: panel.getByRole("status") };
}

export async function editorFindFiles() {
  const p = await start({ viewport: { width: 630, height: 510 }, colorScheme: "dark" });
  const { page, panel, query, rows } = p;
  await p.edit("w1");
  await page.keyboard.press("Meta+f");
  assert.equal(await page.locator("#search-dialog").isVisible(), false);
  await page.keyboard.press("Meta+p");
  await p.ok("search owns keyboard", () => p.focus(), "editor-find-query");
  await page.evaluate(() => {
    fake.find.answers["한글"] = { files: [
      { path: "한글.md", version: "1", lines: [] },
      { path: "deep/folders/한글.txt", version: "1", lines: [] },
    ], limited: true };
  });
  await query.fill("한글");
  await p.ok("results shown", () => rows.count(), 2);
  assert.match(await p.status.textContent(), /일부 결과/);
  assert.equal(await query.getAttribute("aria-expanded"), "true");
  assert(await panel.locator("[data-mode]").evaluateAll(([files, contents]) =>
    getComputedStyle(files).backgroundColor !== getComputedStyle(contents).backgroundColor));
  await query.press("ArrowDown");
  assert.equal(await query.getAttribute("aria-activedescendant"), "editor-find-result-1");
  await p.shot("editor-find-files-ko-dark");
  await query.evaluate((input) => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
    if (!input.closest("dialog").open) throw new Error("IME Enter opened the file");
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
    if (!input.closest("dialog").open) throw new Error("composition opened the file");
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  await p.ok("list returns after composing", () => rows.count(), 2);
  await query.press("ArrowDown");
  await query.press("Enter");
  await p.ok("full path opens", () => page.locator("#editor-path").textContent(), "deep/folders/한글.txt");
  assert.equal(await panel.isVisible(), false);
  assert.equal(await page.evaluate(() => fake.find.opens[0].worktreeId), "w1");
}

export async function editorFindCancellation() {
  const p = await start();
  const { page, panel, query, rows } = p;
  await p.edit("w0");
  await page.click("#editor-find-files");
  await page.evaluate(() => {
    for (const text of ["old", "new", "hidden", "closed"]) {
      fake.find.answers[text] = { files: [{ path: text + ".txt", version: "1", lines: [] }], limited: false };
    }
    for (const text of ["old", "hidden", "closed"]) gate("find:" + text);
  });
  await query.fill("old");
  await p.ok("old search started", () => page.evaluate(() => fake.find.calls.length), 1);
  await query.fill("new");
  await p.ok("new results shown", () => rows.textContent(), "new.txt");
  await page.evaluate(() => fake.release["find:old"]());
  await p.ok("old reply arrived", () => page.evaluate(() => fake.find.delivered.includes("old")));
  assert.equal(await rows.textContent(), "new.txt");
  assert(await page.evaluate(() => fake.find.calls[0].ticket < fake.find.calls[1].ticket));

  await query.fill("hidden");
  await p.ok("hidden request started", () => page.evaluate(() => fake.find.calls.length), 3);
  await page.evaluate(() => {
    hiddenNow = true;
    document.dispatchEvent(new Event("visibilitychange"));
    fake.release["find:hidden"]();
  });
  await p.ok("paused", () => p.status.textContent(), "검색이 일시 중지되었습니다.");
  assert.equal(await rows.count(), 0);
  assert(await page.evaluate(() => fake.find.stops > fake.find.calls.at(-1).ticket));
  await page.evaluate(() => { hiddenNow = false; });
  await query.fill("closed");
  await p.ok("request before closing", () => page.evaluate(() => fake.find.calls.length), 4);
  await query.press("Escape");
  assert(await page.evaluate(() => fake.find.stops > fake.find.calls.at(-1).ticket));
  await page.click("#editor-close");
  await p.edit("w1");
  await page.evaluate(() => fake.release["find:closed"]());
  await page.click("#editor-find-files");
  assert.equal(await panel.isVisible(), true);
  assert.equal(await rows.count(), 0);
  assert.equal(await query.inputValue(), "");
}

export async function editorFindLinesAndEdits() {
  const p = await start({ locale: "en-US", colorScheme: "light", viewport: { width: 660, height: 550 } });
  const { page, panel, query, rows } = p;
  await p.edit("w0");
  await page.evaluate(() => {
    fake.files.w0 = "first line\n🙂 Needle here\nanother Needle\n";
    fake.find.answers.needle = { files: [{ path: "readme.txt", version: "1", lines: [
      { number: 2, start: 3, end: 9, before: "🙂 ", matched: "Needle", after: " here" },
      { number: 3, start: 8, end: 14, before: "another ", matched: "Needle", after: "" },
    ] }], limited: false };
  });
  await page.keyboard.press("Control+Shift+f");
  await query.fill("needle");
  await p.ok("two matches grouped under one file", () => panel.getByRole("group", { name: "readme.txt" }).getByRole("option").count(), 2);
  assert.equal(await panel.locator("mark").first().textContent(), "Needle");
  assert.match(await panel.locator(".editor-find-disk").textContent(), /disk/);
  await panel.getByRole("checkbox", { name: "Match case" }).check();
  await p.ok("the case option reaches search", () => page.evaluate(() => fake.find.calls.at(-1).query.matchCase));
  await p.shot("editor-find-contents-en-light");
  await rows.first().click();
  const selected = () => page.evaluate(() => getSelection()?.toString());
  await p.ok("matched text selected", selected, "Needle");
  assert.match(await page.locator(".cm-activeLine").textContent(), /🙂 Needle here/);

  await page.keyboard.press("Meta+ArrowUp");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.insertText("unsaved new line\n");
  await page.click("#editor-find-contents");
  await query.fill("needle");
  await rows.first().click();
  await p.ok("shifted line is reported", () => page.locator("#editor-status").textContent(),
    "The open text differs from disk at the match. The selection was kept.");
  assert.match(await page.locator(".cm-content").textContent(), /unsaved new line/);
  assert.equal(await page.evaluate(() => fake.find.opens.length), 1);
  await page.evaluate(() => {
    fake.find.answers.first = { files: [{ path: "readme.txt", version: "1", lines: [
      { number: 1, start: 0, end: 5, before: "", matched: "first", after: " line" },
    ] }], limited: false };
    fake.find.answers.unreadable = { files: [], limited: false, unreadable: true };
  });
  await page.click("#editor-find-contents");
  await query.fill("unreadable");
  await p.ok("read failure is distinct from no matches", () => p.status.textContent(), "Some files could not be read.");
  await query.fill("first");
  await rows.first().click();
  await p.ok("a match before the edit is still valid", selected, "first");
  assert.doesNotMatch(await page.locator("#editor-status").textContent(), /differs from disk/);

  const chooseOther = async () => {
    await page.click("#editor-find-contents");
    await query.fill("other");
    await rows.first().click();
    await page.waitForSelector("#editor-prompt-text:visible");
  };
  await page.evaluate(() => {
    fake.find.answers.other = structuredClone(fake.find.answers.needle);
    fake.find.answers.other.files[0].path = "src/other.txt";
  });
  await chooseOther();
  await page.keyboard.press("Escape");
  await p.ok("cancel keeps the old file", () => page.locator("#editor-path").textContent(), "readme.txt · Edited");
  assert.equal(await page.evaluate(() => fake.find.opens.length), 1);
  await chooseOther();
  await page.evaluate(() => { fake.editorMissing = true; });
  await page.click("#editor-discard");
  await p.ok("deleted result is reported", () => page.locator("#editor-status").textContent(), "The file or folder was moved or deleted.");
  assert.match(await page.locator(".cm-content").textContent(), /unsaved new line/);

  await chooseOther();
  await page.evaluate(() => { fake.editorMissing = false; });
  await page.click("#editor-prompt-save");
  await p.ok("latest file opens with stale match notice", () => page.locator("#editor-status").textContent(),
    "The file on disk changed after the search. Search again to find its current location.");
  assert.equal(await page.locator("#editor-path").textContent(), "src/other.txt");
  assert.deepEqual(await page.evaluate(() => fake.saves), [{ worktreeId: "w0", path: "readme.txt" }]);
}
