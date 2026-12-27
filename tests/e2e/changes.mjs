import assert from "node:assert/strict";
import path from "node:path";
import { open, shots } from "./harness.mjs";

const list = "#changes-list button";
const preview = "#changes-patch";
const note = "#changes-notice";
const longName = "주민의_작업/오래된_숲의_기록과_새로_바뀐_워크트리/긴_경로를_가진_편집기_설정_파일.ts";
const base = { branch: "topic", commit: "123456789abc".repeat(4).slice(0, 40) };
const file = (path, status = "modified", values = {}) => ({ path, status, previous: null, added: 5, removed: 2, notice: null, ...values });
const view = (files, patches = {}, options = {}) => ({ base, files, patches, partial: false, submodules: false, ...options });
const patch = (path, body, editorPath = path) => ({ path, patch: body, editorPath, notice: null, partial: false });
const firstPatch = "@@ -1,3 +1,4 @@\n first line\n-previous value\n+new value\n+one more line\n last line\n";

async function show(page, name = "w0") {
  await page.selectOption("#room-select", name);
  await page.locator(`.worksite[data-desk=${name}]`).click();
  await page.click("#robot-open");
  await page.waitForSelector("#terminal-changes:visible");
}

async function install(page, changes) {
  await page.evaluate((changes) => { fake.changes = changes; }, changes);
}

export async function changesScopesAndEditor() {
  const p = await open();
  const { page } = p;
  const a = file("readme.txt");
  const b = file("committed.txt", "added");
  const blocked = file(".env", "modified", { added: null, removed: null, notice: "hidden" });
  await install(page, { w0: { pending: view([a, blocked], { "readme.txt": patch("readme.txt", firstPatch) }),
    all: view([a, b, blocked], { "readme.txt": patch("readme.txt", firstPatch) }) } });
  await page.evaluate(() => { fake.files.w0 = "open the correct file\n"; });
  await show(page);
  await page.locator("#terminal-changes").focus();
  await page.keyboard.press("Enter");
  await p.ok("uncommitted list", () => page.locator(list).count(), 2);
  assert.match(await page.locator("#changes-base").textContent(), /topic.*123456789abc/);
  await page.locator("#changes-pending").focus();
  await page.keyboard.press("ArrowRight");
  await p.ok("committed file", () => page.locator(list).count(), 3);
  await page.locator(list).first().focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await p.ok("secret note", () => page.locator("#changes-preview-note").textContent(), "앱의 편집기가 열 수 없는 경로라 내용을 숨겼습니다.");
  assert.equal(await page.locator("#changes-edit").isVisible(), false);
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await p.ok("changed text", () => page.locator(preview).textContent(), firstPatch);
  await page.click("#changes-edit");
  await p.ok("opened file", async () => (await page.locator(".cm-content").innerText()).trim(), "open the correct file");
  await page.click("#editor-close");
  await p.ok("back from editor", p.focus, "changes-edit");
  await page.keyboard.press("Escape");
  assert.equal(await p.focus(), "terminal-changes");
}

export async function changesRefreshAndLateAnswer() {
  const p = await open();
  const { page } = p;
  const path = "readme.txt";
  const content = ["@@ -1,1 +1,90 @@\n", ...Array.from({ length: 90 }, (_, i) => `+line ${i}\n`)].join("");
  const files = Array.from({ length: 45 }, (_, i) => file(`a${String(i).padStart(2, "0")}.txt`)).concat(file(path));
  await install(page, { w0: { pending: view(files, { [path]: patch(path, content) }) },
    w1: { pending: view([file("second.txt")], {}, { base: null }) } });
  await show(page);
  await page.click("#terminal-changes");
  await page.locator(`${list}[data-path="${path}"]`).click();
  await p.ok("first preview", () => page.locator(preview).textContent(), content);
  const scroll = () => page.evaluate(() => [document.querySelector("#changes-list").scrollTop, document.querySelector("#changes-patch").scrollTop]);
  await page.locator(preview).evaluate((element) => { element.scrollTop = 460; });
  const before = await scroll();
  assert(before.every((value) => value > 0));
  await page.evaluate((changed) => { fake.changes.w0.pending.patches["readme.txt"].patch = changed; }, content.replace("line 1\n", "new line\n"));
  await p.ok("automatic refresh", () => page.locator(preview).textContent(), content.replace("line 1\n", "new line\n"));
  assert.deepEqual(await scroll(), before);
  assert.equal(await page.locator(`${list}[aria-current]`).getAttribute("data-path"), path);
  const visibleLine = () => page.locator(preview).evaluate((element) => [...element.children]
    .find((line) => line.getBoundingClientRect().bottom > element.getBoundingClientRect().top)?.textContent);
  const anchor = await visibleLine();
  const longer = content.replace("+line 0\n", "+inserted line\n+line 0\n");
  await page.evaluate((changed) => { fake.changes.w0.pending.patches["readme.txt"].patch = changed; }, longer);
  await page.click("#changes-refresh");
  await p.ok("lines inserted above", () => page.locator(preview).textContent(), longer);
  assert.equal(await visibleLine(), anchor);
  assert((await scroll())[1] > before[1]);

  await page.evaluate(() => { gate("changes:w0"); });
  const count = () => page.evaluate(() => fake.changeReads.length);
  const sent = await count();
  await page.click("#changes-refresh");
  await p.ok("refresh sent", count, sent + 1);
  await page.click("#changes-refresh");
  await page.evaluate(() => { window.hiddenNow = true; document.dispatchEvent(new Event("visibilitychange")); });
  await page.waitForTimeout(3200);
  assert.equal(await count(), sent + 1);
  await page.evaluate(() => { window.hiddenNow = false; document.dispatchEvent(new Event("visibilitychange")); });
  await page.keyboard.press("Escape");
  await show(page, "w1");
  await page.click("#terminal-changes");
  assert.equal(await count(), sent + 1);
  await page.evaluate(() => fake.release["changes:w0"]());
  await p.ok("second resident", () => page.locator(list).first().getAttribute("data-path"), "second.txt");
  assert.equal(await page.locator("#changes-all").isDisabled(), true);
  assert.equal(await page.locator(preview).isVisible(), false);
  await page.keyboard.press("Escape");
  const closed = await count();
  await page.waitForTimeout(3200);
  assert.equal(await count(), closed);
}

async function theme(palette) {
  const p = await open({ colorScheme: palette, viewport: { width: 1040, height: 740 } });
  const { page } = p;
  const rows = [file(longName), file("notes/작업 순서.md", "added", { added: 8, removed: 0 }),
    file("docs/이전_기록.md", "deleted", { added: 0, removed: 16 }),
    file("설정/공용.json", "renamed", { previous: "옛설정/공용.json", added: 0, removed: 0 }),
    file("출력/확인.txt", "untracked", { added: 3, removed: 0 }),
    file("src/작업계획.ts", "conflict"),
    file(".env.local", "modified", { added: null, removed: null, notice: "hidden" })];
  await install(page, { w0: { pending: view(rows, { [longName]: patch(longName, firstPatch) }) } });
  await show(page);
  await page.click("#terminal-changes");
  await p.ok("list ready", () => page.locator(list).count(), rows.length);
  const dialog = page.locator("#changes-dialog");
  await dialog.screenshot({ path: path.join(shots, `changes-${palette}-list.png`) });
  await page.locator(list).first().click();
  await p.ok("preview ready", () => page.locator(preview).textContent(), firstPatch);
  await dialog.screenshot({ path: path.join(shots, `changes-${palette}-preview.png`) });
  await page.keyboard.press("Escape");
  await install(page, {});
  await page.click("#terminal-changes");
  await p.ok("empty", () => page.locator("#changes-list-note").textContent(), "바뀐 파일이 없습니다.");
  await dialog.screenshot({ path: path.join(shots, `changes-${palette}-empty.png`) });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 480, height: 720 });
  const many = rows.concat(Array.from({ length: 193 }, (_, i) => file(`docs/보고서/보고서-${i}.md`, "added")));
  await install(page, { w0: { pending: view(many, { [longName]: patch(longName, firstPatch) }, { partial: true }) } });
  await page.click("#terminal-changes");
  await page.locator(list).first().click();
  await p.ok("partial shown", () => page.locator(note).textContent(), "파일 목록의 일부만 표시합니다.");
  await p.ok("narrow preview", () => page.locator(preview).textContent(), firstPatch);
  assert.equal(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
  assert.equal(await page.locator("#changes-list").evaluate((element) => element.scrollHeight > element.clientHeight), true);
  await dialog.screenshot({ path: path.join(shots, `changes-${palette}-many.png`) });
}

export const changesLight = () => theme("light");
export const changesDark = () => theme("dark");
