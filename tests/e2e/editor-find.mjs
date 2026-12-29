import assert from "node:assert/strict";
import { open } from "./harness.mjs";

async function insideFile(files, options = {}) {
  const p = await start({ locale: "en-US", ...options });
  const { page } = p;
  await page.evaluate((files) => {
    fake.folders = { "": { entries: Object.keys(files).map((name) => ({ name, directory: false })) } };
    for (const [path, text] of Object.entries(files)) fake.files["w0/" + path] = text;
  }, files);
  await p.edit("w0");
  const file = async (name) => {
    await page.locator(".editor-entry.file").filter({ hasText: name }).click();
    await p.ok("opened file", () => page.locator("#editor-path").textContent(), name);
  };
  const panel = page.locator("#editor-search");
  const query = panel.locator("#editor-search-query");
  const replacement = panel.locator("#editor-search-replacement");
  const replaceOne = panel.locator("#editor-search-replace-one");
  const replaceAll = panel.locator("#editor-search-replace-all");
  const count = (text) => p.ok("match count", () => panel.locator("#editor-search-count").textContent(), text);
  const feedback = () => panel.locator("#editor-search-feedback").textContent();
  const content = () => page.locator(".cm-content").innerText();
  const openSearch = async () => {
    await page.keyboard.press("Meta+f");
    await p.ok("current-file query has focus", p.focus, "editor-search-query");
  };
  const showReplace = async () => {
    await page.click("#editor-search-toggle-replace");
    await p.ok("replacement has focus", p.focus, "editor-search-replacement");
  };
  return { ...p, file, panel, query, replacement, replaceOne, replaceAll, count, feedback, content, openSearch, showReplace };
}

export async function editorSearchCurrentFileNavigation() {
  const p = await insideFile({ "edit.txt": "Needle needle needlework\n🙂 한글 한글 한글책" },
    { viewport: { width: 720, height: 560 }, colorScheme: "dark" });
  const { page } = p;
  await p.file("edit.txt");
  const selected = () => page.evaluate(() => document.getSelection().toString());
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("Shift+ArrowRight");
  assert.equal(await selected(), "Needle");
  await p.openSearch();
  assert.equal(await p.query.inputValue(), "Needle");
  await p.count("1 of 3");
  assert.equal(await page.locator(".cm-file-search-current").textContent(), "Needle");
  await p.query.press("Enter");
  await p.count("2 of 3");
  assert.equal(await page.locator(".cm-file-search-current").textContent(), "needle");
  await p.query.press("Shift+Enter");
  await p.count("1 of 3");
  await p.query.press("Shift+Enter");
  await p.count("3 of 3");
  await p.panel.getByRole("checkbox", { name: "Whole word" }).check();
  await p.count("1 of 2");
  await p.panel.getByRole("checkbox", { name: "Match case" }).check();
  await p.count("1 of 1");
  await p.query.fill("");
  await p.count("");
  assert.equal(await page.locator(".cm-file-search-match").count(), 0);
  await p.query.fill("한글");
  await p.count("1 of 2");
  await p.query.press("Enter");
  await p.count("2 of 2");
  await p.query.fill("🙂");
  await p.count("1 of 1");
  await page.evaluate(() => window.chooseLanguage("ko"));
  await p.count("1개 중 1번째");
  assert.equal(await page.locator(".cm-file-search-current").textContent(), "🙂");
  assert.equal(await p.panel.getByRole("button", { name: "다음 일치" }).count(), 1);
  await p.query.press("Escape");
  assert.equal(await p.panel.isVisible(), false);
  await page.locator("dialog.editor").evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", repeat: true, bubbles: true, cancelable: true }));
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator("dialog.editor").isVisible(), true);
  assert(await page.locator(".cm-content").evaluate((element) => element === document.activeElement));
}

export async function editorReplaceCurrentFileKeepsLineEndingsAndUndo() {
  const p = await insideFile({
    "windows.txt": "aaa\r\naa 🙂",
    "classic.txt": "한글\r한글\r🙂",
    "mixed.txt": "aa\r\naa\raa\n",
  });
  const { page } = p;
  await p.file("windows.txt");
  await page.keyboard.insertText("before ");
  await p.openSearch();
  await p.query.fill("aa");
  await p.count("1 of 2");
  await p.showReplace();
  await p.replacement.fill("aa+\n🙂");
  await p.replaceOne.click();
  await p.ok("one change reported", p.feedback, "Replaced 1 match in this file.");
  await p.ok("replacement containing the query changes one match", p.content, "before aa+\n🙂a\naa 🙂");
  await p.replacement.press("Escape");
  await page.keyboard.press("Meta+z");
  await p.ok("one undo preserves earlier edit", p.content, "before aaa\naa 🙂");

  await p.openSearch();
  await p.replaceAll.click();
  await p.ok("two changes reported", p.feedback, "Replaced 2 matches in this file.");
  await p.ok("local draft keeps CRLF and no matches are repeated", () => page.evaluate(() => fake.drafts["w0/windows.txt"]?.text),
    "before aa+\r\n🙂a\r\naa+\r\n🙂 🙂");
  assert.deepEqual(await page.evaluate(() => fake.saved), []);
  await p.replacement.press("Escape");
  await page.keyboard.press("Meta+z");
  await p.ok("one undo removes all replacements", p.content, "before aaa\naa 🙂");
  await page.keyboard.press("Meta+s");
  await p.ok("save keeps earlier edit and CRLF", () => page.evaluate(() => fake.saved.at(-1)), "before aaa\r\naa 🙂");

  await p.file("classic.txt");
  await p.openSearch();
  await p.query.fill("한글");
  await p.count("1 of 2");
  await p.replacement.fill("글\n끝");
  await p.replaceAll.click();
  await p.ok("classic file gets both changes", p.feedback, "Replaced 2 matches in this file.");
  await p.ok("classic CR draft", () => page.evaluate(() => fake.drafts["w0/classic.txt"]?.text), "글\r끝\r글\r끝\r🙂");

  await p.file("mixed.txt");
  await p.query.fill("aa");
  await p.count("1 of 3");
  assert.equal(await p.replaceAll.getAttribute("aria-disabled"), "true");
  await p.replaceAll.evaluate((button) => button.click());
  assert.deepEqual(await page.locator(".cm-line").allTextContents(), ["aa", "aa", "aa", ""]);
  assert.equal(await page.evaluate(() => fake.drafts["w0/mixed.txt"]), undefined);

  await page.evaluate(() => { fake.readOnlyFiles = ["windows.txt"]; });
  await p.file("windows.txt");
  await p.query.fill("aa");
  await p.count("1 of 2");
  await p.replaceOne.click();
  await p.ok("filesystem read-only message", () => page.locator("#editor-status").textContent(),
    "This file is read-only. Its text cannot be replaced.");
  assert.equal(await p.replaceAll.getAttribute("aria-disabled"), "true");
  assert.equal(await p.content(), "before aaa\naa 🙂");
  await page.evaluate(() => { fake.readOnlyFiles = []; });
  await page.click("#editor-check");
  await p.ok("checking restored write access enables replace", () => p.replaceAll.getAttribute("aria-disabled"), "false");
  assert.equal(await p.content(), "before aaa\naa 🙂");
}

export async function editorReplaceCurrentFileFencesTabImeSaveAndConflict() {
  const p = await insideFile({ "first.txt": "old old", "next.txt": "old" });
  const { page } = p;
  const tab = (name) => page.getByRole("tab", { name: new RegExp(name) });
  await p.file("first.txt");
  await p.file("next.txt");
  await tab("first.txt").click();
  await p.openSearch();
  await p.query.fill("old");
  await p.count("1 of 2");
  await p.showReplace();
  await p.replacement.fill("new");

  const pretendComposition = async (target) => target.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "한" }));
    document.querySelector("#editor-search-replace-all").click();
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "한" }));
  });
  await pretendComposition(p.replacement);
  await pretendComposition(page.locator(".cm-content"));
  assert.equal(await p.content(), "old old");

  await page.locator(".cm-content").focus();
  await page.keyboard.press("Home");
  await page.keyboard.insertText("unsaved ");
  await page.evaluate(() => gate("save:first.txt"));
  await page.click("#editor-save");
  await p.ok("save held", () => page.locator("#editor-status").textContent(), "Saving…");
  assert.equal(await p.replaceAll.getAttribute("aria-disabled"), "true");
  await p.replaceAll.evaluate((button) => button.click());
  await page.evaluate(() => fake.release["save:first.txt"]());
  await p.ok("save completed without replacement", () => page.evaluate(() => fake.saved.at(-1)), "unsaved old old");
  await p.ok("saving unlocks replace actions", () => p.replaceAll.getAttribute("aria-disabled"), "false");

  await page.evaluate(() => gate("version:first.txt"));
  await p.replaceAll.click();
  await p.ok("before the replacement reply", p.feedback, "Checking the file before replacing…");
  await tab("next.txt").click();
  await p.count("1 match");
  assert.equal(await p.replaceOne.getAttribute("aria-disabled"), "true");
  await p.replaceOne.evaluate((button) => button.click());
  assert.equal(await p.content(), "old");
  await tab("first.txt").click();
  await p.count("2 matches");
  await page.evaluate(() => fake.release["version:first.txt"]());
  await p.ok("returning to source keeps its text", p.content, "unsaved old old");
  assert.equal(await p.feedback(), "");

  await page.evaluate(() => {
    // Arm the held reply for the explicit click so a background disk poll cannot consume it.
    document.querySelector("#editor-check").addEventListener("click", () => { fake.holdEditorCheck = true; }, { capture: true, once: true });
    fake.holdReplacementCheck = true;
    gate("editor-check-reply");
    gate("replacement-version-read");
  });
  await p.replaceAll.click();
  await p.ok("replacement version read is held", () => page.evaluate(() => fake.waitingReplacementCheck), true);
  await page.click("#editor-check");
  await p.ok("a manual read captured the old version", () => page.evaluate(() => fake.capturedEditorCheck), "2");
  // The manual check started later, but its snapshot was taken before Replace's.
  await page.evaluate(() => {
    fake.versions["w0/first.txt"] = "99";
    fake.release["replacement-version-read"]();
  });
  await p.ok("replace reports the disk conflict", () => page.locator("#editor-alert").isVisible());
  assert.equal(await p.replaceAll.getAttribute("aria-disabled"), "true");
  assert.equal(await p.content(), "unsaved old old");
  await page.evaluate(() => fake.release["editor-check-reply"]());
  await p.ok("older check reply delivered", () => page.evaluate(() => fake.deliveredEditorCheck), true);
  assert.equal(await page.locator("#editor-alert").isVisible(), true);
  assert.equal(await p.replaceAll.getAttribute("aria-disabled"), "true");
  await tab("next.txt").click();
  await p.count("1 match");
  assert.equal(await p.content(), "old");
  assert.equal(await page.evaluate(() => fake.drafts["w0/next.txt"]), undefined);
}

export async function editorSearchCurrentFileAtByteLimit() {
  const text = "old ".repeat(256) + "\n";
  const fixture = ("HEAD" + text).padEnd(1024 * 1024, "x");
  const p = await insideFile({ "large.txt": fixture, "small.txt": "old old" });
  const { page } = p;
  await p.file("large.txt");
  await p.openSearch();
  await p.query.fill("x");
  await p.showReplace();
  const count = p.panel.locator("#editor-search-count");
  // The scan yields to the UI between batches. Check its result after the busy state ends.
  await count.filter({ hasText: "Searching this file…" }).waitFor({ state: "hidden" });
  assert.equal(await count.textContent(),
    "1 of " + (1024 * 1024 - text.length - 4).toLocaleString("en"));
  await p.query.fill("HEAD");
  await p.count("1 of 1");
  await p.replacement.fill("🙂🙂");
  await p.replaceAll.click();
  await p.ok("limit rejects the complete operation", async () => /1 MiB|too large|size limit/i.test(await p.feedback()));
  assert.equal(await page.locator("#editor-path").textContent(), "large.txt");
  assert.equal(await page.evaluate(() => fake.draftWrites.length), 0);
  await p.query.fill("x");
  await p.file("small.txt");
  await p.count("No matches found.");
  assert.equal(await p.replaceAll.getAttribute("aria-disabled"), "true");
  await p.query.fill("old");
  await p.count("1 of 2");
  await p.replacement.fill("");
  await p.replaceAll.click();
  await p.ok("only the small file gets the new operation", p.feedback, "Replaced 2 matches in this file.");
  assert.equal(await p.content(), " ");
  assert.equal(await page.evaluate(() => fake.drafts["w0/large.txt"]), undefined);
}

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
      if (cmd === "editor_version" && args.forReplacement && fake.readOnlyFiles?.includes(args.path)) {
        throw { code: "fileReadOnly" };
      }
      if (cmd === "editor_version" && args.forReplacement && fake.holdReplacementCheck) {
        fake.holdReplacementCheck = false;
        fake.waitingReplacementCheck = true;
        await fake.held["replacement-version-read"];
      }
      if (cmd === "editor_version" && !args.forReplacement && fake.holdEditorCheck) {
        fake.holdEditorCheck = false;
        const version = await invoke(cmd, args);
        fake.capturedEditorCheck = version;
        await fake.held["editor-check-reply"];
        fake.deliveredEditorCheck = true;
        return version;
      }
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
  };
  await page.evaluate(() => {
    fake.find.answers.other = structuredClone(fake.find.answers.needle);
    fake.find.answers.other.files[0].path = "src/other.txt";
  });
  await page.evaluate(() => { fake.editorMissing = true; });
  await chooseOther();
  await p.ok("deleted result is reported", () => page.locator("#editor-status").textContent(), "The file or folder was moved or deleted.");
  assert.match(await page.locator(".cm-content").textContent(), /unsaved new line/);

  await page.evaluate(() => {
    fake.editorMissing = false;
    fake.files["w0/src/other.txt"] = "first line\n🙂 Needle here\n";
    fake.versions["w0/src/other.txt"] = "2";
  });
  await chooseOther();
  await p.ok("latest file opens with stale match notice", () => page.locator("#editor-status").textContent(),
    "The file on disk changed after the search. Search again to find its current location.");
  assert.equal(await page.locator("#editor-path").textContent(), "src/other.txt");
  assert.equal(await page.locator("#editor-prompt-text").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fake.saves), []);
  await page.getByRole("tab", { name: /readme.txt.*Unsaved/ }).click();
  assert.match(await page.locator(".cm-content").textContent(), /unsaved new line/);
}

export async function editorFindReusesAndPromotesPreviewTabs() {
  const p = await start({ locale: "en-US" });
  const { page, query, rows } = p;
  await p.edit("w0");
  await page.evaluate(() => {
    for (const path of ["one.txt", "two.txt", "three.txt"]) {
      fake.files[`w0/${path}`] = `first\nNeedle in ${path}\n`;
      fake.find.answers[path] = { files: [{ path, version: "1", lines: [
        { number: 2, start: 0, end: 6, before: "", matched: "Needle", after: ` in ${path}` },
      ] }], limited: false };
    }
  });
  const find = async (path) => {
    await page.click("#editor-find-contents");
    await query.fill(path);
    await rows.first().click();
    await p.ok(path, () => page.locator("#editor-path").textContent(), path);
    await p.ok("find selected the match", () => page.evaluate(() => getSelection().toString()), "Needle");
  };
  await find("one.txt");
  await find("two.txt");
  assert.equal(await page.getByRole("tab", { name: /one.txt/ }).count(), 0);
  await page.keyboard.insertText("Edited");
  await find("three.txt");
  await page.getByRole("tab", { name: /two.txt.*Unsaved/ }).click();
  assert.match(await page.locator(".cm-content").textContent(), /Edited in two.txt/);
  assert.equal(await page.locator(".editor-tab[data-preview]").count(), 1);
}
