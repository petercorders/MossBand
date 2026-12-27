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
  assert.equal(await page.locator(".editor-prompt[open] textarea:visible").inputValue(), `별도로 변경된 버전 · ${original}\n${recovery}`);
  await page.evaluate(() => { fake.recoveries[0].path = null; });
  await p.ok("missing recovery explained", () =>
    page.locator(".editor-prompt[open] textarea:visible").inputValue().then((value) => value.includes("보관 한도")));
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

export async function editorDraftCoalescesWhileSavingIndependently() {
  const p = await start();
  const { page } = p;
  const writes = () => page.evaluate(() => fake.draftWrites.length);
  await p.show(1);
  await p.edit(1);
  await page.evaluate(() => gate("draftWrite"));
  await p.append("first");
  await p.ok("one checkpoint started", writes, 1);
  await p.append(" second");
  await p.append(" third");
  await page.waitForTimeout(600);
  assert.equal(await writes(), 1);
  await page.evaluate(() => fake.release.draftWrite());
  await p.ok("only newest checkpoint follows", writes, 2);
  assert.match(await page.evaluate(() => fake.draftWrites[1]), /first second third/);
  await page.evaluate(() => gate("draftWrite"));
  await p.append(" final");
  await p.ok("last write held", writes, 3);
  await page.click("#editor-save");
  await p.ok("save proceeds before draft write answers", async () => (await p.saves()).length, 1);
  await p.ok("save no longer needed", () => page.locator("#editor-save").isDisabled());
  await page.evaluate(() => fake.release.draftWrite());
  await p.ok("save and late write do not leave a draft", () => page.evaluate(() => Object.keys(fake.drafts).length), 0);
  assert.match(await page.evaluate(() => fake.files.w1), /first second third final/);
}

async function seedDraft(p) {
  await p.page.evaluate(() => {
    fake.drafts["w1/readme.txt"] = { id: "w1/readme.txt", original: "/x/1/readme.txt", worktreeId: "w1",
      path: "readme.txt", text: "preserved draft\n", revision: "r1", base: "0", expired: false };
  });
}

const review = "dialog.editor-draft-review";

export async function editorQuitDoesNotLoseAnUnconfirmedSaveWithoutADraft() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await p.edit(1);
  await page.evaluate(() => { fake.saveAndDraftUnconfirmed = true; fake.draftFault = "diskFull"; });
  await p.append("latest unconfirmed text");
  await page.evaluate(() => requestClose());
  await page.click("#editor-prompt-save");
  await p.ok("save result was handled", () => page.evaluate(() =>
    fake.destroyRequests > 0 || fake.saves.length > 0 && !document.querySelector("#editor-save").disabled));
  assert.equal(await page.locator("#editor-save").isEnabled(), true);
  assert.equal(await page.evaluate(() => fake.closed), 0);
  assert.match(await p.content(), /latest unconfirmed text/);
  await page.locator(".cm-content").press("Meta+z");
  await p.ok("undo restores the original editor text", async () => (await p.content()).trim(), "fixture w1");
  assert.equal(await page.locator("#editor-save").isEnabled(), true);
  await page.evaluate(() => { fake.saveAndDraftUnconfirmed = false; delete fake.draftFault; });
  await page.click("#editor-save");
  await p.ok("explicit retry is confirmed", () => page.locator("#editor-save").isDisabled());
}

export async function editorQuitKeepsWindowWhenDraftDiscardCannotBeScheduled() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await p.edit(1);
  await p.append("draft before Dock quit");
  await p.ok("draft written", () => page.evaluate(() => !!fake.drafts["w1/readme.txt"]));
  await page.evaluate(() => { fake.draftCloseFails = true; requestClose(); });
  await page.click("#editor-discard");
  await p.ok("discard request settled", () => page.evaluate(() =>
    fake.draftCloseAttempts > 0 && (fake.destroyRequests > 0 || !fake.shuttingDown)));
  assert.deepEqual(await page.evaluate(() => [fake.destroyRequests, fake.shuttingDown]), [0, false]);
  assert.match(await page.locator("#editor-status").innerText(), /초안 삭제를 예약할 수 없/);
  assert.match(await p.content(), /draft before Dock quit/);
  await page.evaluate(() => requestClose());
  await page.click("#editor-prompt-keep");
  await p.ok("kept the checkpoint and closed", () => page.evaluate(() => fake.closed), 1);
  assert.match(await page.evaluate(() => fake.drafts["w1/readme.txt"].text), /draft before Dock quit/);
}

export async function editorRecoveryWithoutProjects() {
  const p = await open({ first: true, storageLost: true });
  await reachDraftAndRecovery(p);
}

// The list is in a form only a newer version reads. Refreshing would not help, so it is not advised.
export async function editorRecoveryWithProjectsOfANewerVersion() {
  const p = await open({ first: true, storageLost: true });
  const { page } = p;
  await page.evaluate(() => { fake.lost = { code: "projectsNewer" }; });
  await page.click("#refresh");
  const text = () => page.locator("#notice-text").textContent();
  await p.ok("says what helps", async () => (await text()).includes("Mossband를 업데이트하세요"));
  assert(!(await text()).includes("새로고침"));
  await reachDraftAndRecovery(p);
}

async function reachDraftAndRecovery({ page }) {
  assert.equal(await page.locator("#notice-drafts").isVisible(), true);
  await page.click("#notice-drafts");
  await page.locator(".editor-draft-list button:visible").click();
  assert.equal(await page.locator(`${review} textarea`).nth(1).inputValue(), "draft kept on disk");
  assert.equal(await page.locator("#editor-draft-resume").isDisabled(), true);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.click("#notice-recovery");
  assert.match(await page.locator("dialog[open] textarea:visible").inputValue(), /\/app\/recovery\/previous/);
}

export async function editorInterruptedRecoveryCanBeReadAndDeleted() {
  const p = await start({ locale: "en-US" });
  const { page } = p;
  await page.evaluate(() => {
    fake.recoveries = [{
      original: "/x/0/readme.txt", path: "/app/recovery/first/previous", remove: "first",
      interrupted: true, text: "first interrupted edit",
    }, {
      original: "/x/0/readme.txt", path: "/app/recovery/second/previous", remove: "second",
      interrupted: true, text: "second interrupted edit",
    }];
    fake.recoveryFault = { code: "recoveryProtectionFull" };
  });
  await page.click("#refresh");
  await page.locator("#notice-recovery").click();
  const history = page.locator("dialog[open]").filter({ has: page.locator("#editor-recovery-title") });
  assert.match(await history.locator("[role=status]").textContent(), /storage for interrupted saves is full/);
  await history.getByRole("button", { name: /View recovery file.*\/second\/previous/ }).click();
  await p.ok("matching recovery body", () => history.locator("#editor-recovery-text").inputValue(), "second interrupted edit");
  page.once("dialog", (confirmation) => confirmation.accept());
  await history.getByRole("button", { name: /Delete recovery file.*\/second\/previous/ }).click();
  await p.ok("only the reviewed entry is removed", () => history.getByRole("button", { name: /\/second\/previous/ }).count(), 0);
  assert.equal(await history.getByRole("button", { name: /View recovery file.*\/first\/previous/ }).count(), 1);
  assert.equal(await history.locator("#editor-recovery-text").isVisible(), false);
}

export async function editorDamagedDraftShowsTheOriginalAndArchive() {
  const p = await start({ locale: "en-US" });
  const { page } = p;
  await page.evaluate(() => {
    fake.draftCorrupt = true;
    fake.draftDamaged = [{
      original: "/x/0/readme.txt",
      archive: "/app/editor-drafts/damaged-test/draft",
    }];
  });
  await page.click("#refresh");
  await page.click("#notice-drafts");
  const drafts = page.locator("dialog[open]").filter({ has: page.locator("#editor-drafts-title") });
  await drafts.getByText(/Unreadable draft.*\/x\/0\/readme\.txt.*\/app\/editor-drafts\/damaged-test\/draft/).waitFor();
}

export async function editorDraftComparesAndNeverWritesUntilSave() {
  const p = await start();
  const { page } = p;
  await seedDraft(p);
  await p.show(1);
  await p.edit(1);
  const modal = page.locator(review);
  await p.ok("automatic draft review", () => modal.isVisible());
  assert.match(await modal.innerText(), /디스크 파일이 바뀌었습니다/);
  assert.equal(await modal.locator("textarea").nth(0).inputValue(), "fixture w1\n");
  assert.equal(await modal.locator("textarea").nth(1).inputValue(), "preserved draft\n");
  await p.shot("draft-compare-conflict");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => Object.keys(fake.drafts).length), 1);
  await page.click(".editor-entry.file");
  await page.click("#editor-draft-resume");
  await p.ok("draft in editor", async () => (await p.content()).trim(), "preserved draft");
  assert.equal(await page.evaluate(() => fake.files.w1), "fixture w1\n");
  assert.equal(await page.evaluate(() => Object.keys(fake.drafts).length), 1);
  await p.shot("draft-continued");
  await page.click("#editor-save");
  await p.ok("explicit save applies recovered text", () => page.evaluate(() => fake.files.w1), "preserved draft\n");
  assert.equal(await page.evaluate(() => Object.keys(fake.drafts).length), 0);
}

export async function editorDraftReviewTargetDisappears() {
  const p = await start();
  const { page } = p;
  await seedDraft(p);
  await page.click("#notice-drafts");
  await page.click(".editor-draft-list button");
  await page.evaluate(() => { fake.editorMissing = true; });
  await page.click("#editor-draft-resume");
  await p.ok("changed target returns to the list", () => page.locator(review).isVisible(), false);
  assert.equal(await p.editor(), false);
  assert.equal(await page.evaluate(() => Object.keys(fake.drafts).length), 1);
  await page.click(".editor-draft-list button");
  assert(await page.locator("#editor-draft-resume").isDisabled());
  assert.equal(await page.locator(`${review} textarea`).nth(1).inputValue(), "preserved draft\n");
  await page.evaluate(() => { fake.drafts["w1/readme.txt"].revision = "r2"; });
  await page.click("#editor-draft-discard");
  await p.ok("changed draft returns to list", () => page.locator(review).isVisible(), false);
  assert.equal(await page.evaluate(() => Object.keys(fake.drafts).length), 1);
  await page.click(".editor-draft-list button");
  await page.click("#editor-draft-discard");
  await p.ok("confirmed discard clears only the chosen version", () => page.evaluate(() => Object.keys(fake.drafts).length), 0);
}

export async function editorDraftWriteFailureKeepsEditingAndSaving() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await p.edit(1);
  await page.evaluate(() => { fake.draftFault = "diskFull"; });
  await p.append("draft with no space");
  await p.ok("checkpoint failure is shown", async () => (await page.locator("#editor-status").textContent()).includes("편집 초안을 남기지 못했습니다"));
  await p.append(" and more");
  await page.click("#editor-save");
  await p.ok("the save uses the complete buffer", async () => (await page.evaluate(() => fake.files.w1)).includes("draft with no space and more"));
}

export async function editorDraftUndoAndCloseRequiresAnExplicitChoice() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await p.edit(1);
  await p.append("undo this");
  await p.ok("a checkpoint is on disk", () => page.evaluate(() => Object.keys(fake.drafts).length), 1);
  await page.keyboard.press("Meta+z");
  await p.ok("undo matches the file", async () => (await p.content()).trim(), "fixture w1");
  await page.click("#editor-close");
  await p.ok("the checkpoint is still subject to a choice", p.prompt);
  await page.click("#editor-discard");
  await p.ok("closed", p.editor, false);
  assert.equal(await page.evaluate(() => Object.keys(fake.drafts).length), 0);
}

export async function editorDraftFailedResumeKeepsTheOtherBuffer() {
  const p = await start();
  const { page } = p;
  await seedDraft(p);
  await p.show(0);
  await p.edit(0);
  await p.append("keep the other buffer");
  await p.ok("other checkpoint is on disk", () => page.evaluate(() => Object.keys(fake.drafts).length), 2);
  await page.click("#editor-drafts");
  assert.equal(await page.locator(".editor-draft-list button").count(), 1);
  await page.click(".editor-draft-list button");
  await page.click("#editor-draft-resume");
  await page.evaluate(() => { fake.editorMissing = true; });
  await page.click("#editor-discard");
  await p.ok("failed resumption returned to the draft list", () => page.locator(review).isVisible(), false);
  await p.ok("failed resumption kept both drafts", () => page.evaluate(() => Object.keys(fake.drafts).length), 2);
  await p.ok("the old buffer is intact", async () => (await p.content()).includes("keep the other buffer"));
}

export async function editorDraftSurvivesFailedWindowClose() {
  const p = await start();
  const { page } = p;
  await p.show(1);
  await p.edit(1);
  await p.append("keep through failed close");
  await p.ok("checkpointed", () => page.evaluate(() => Object.keys(fake.drafts).length), 1);
  await page.evaluate(() => { fake.destroyFails = true; gate("destroy"); requestClose(); });
  await p.ok("quit asks first", p.prompt);
  await page.click("#editor-discard");
  await p.ok("window destroy is pending", () => page.evaluate(() => fake.destroyRequests), 1);
  await p.append(" must not edit yet");
  assert.doesNotMatch(await p.content(), /must not edit yet/);
  await page.evaluate(() => fake.release.destroy());
  await p.ok("failed quit has been cancelled", () => page.evaluate(() => fake.draftClosing === undefined && !fake.shuttingDown));
  assert.equal(await page.evaluate(() => Object.keys(fake.drafts).length), 1);
  assert.match(await p.content(), /keep through failed close/);
  await p.append(" can edit again");
  assert.match(await p.content(), /can edit again/);
  await page.evaluate(() => { fake.destroyFails = false; requestClose(); });
  await p.ok("quit asks again", p.prompt);
  await page.click("#editor-discard");
  await p.ok("actual window close clears the draft", () => page.evaluate(() => fake.closed === 1 && Object.keys(fake.drafts).length === 0));
}
