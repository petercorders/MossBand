import assert from "node:assert/strict";
import path from "node:path";
import { open, shots } from "./harness.mjs";
import { recordWebLinks } from "./web-links-fixture.mjs";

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

const readyComposer = "\x1b[?2004h\x1b[2J\x1b[3;1H› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[3;3H";
const changedLines = "@@ -1,3 +1,4 @@\n context\n-old line\n+first new line\n+another new line\n tail\n";
const noteCards = "#changes-dialog .changes-note-card";
const reviewStatus = "#change-review-status";
const send = "#change-review-send";
const reviewText = "#change-review-text";

export async function changeNotesKnownQueueRejection() {
  const p = await notesFixture();
  const { page } = p;
  await writeNote(page, "복사할 메모", true);
  await page.evaluate(() => { fake.reviewReject = true; });
  await page.click("#changes-note-review");
  await p.ok("review ready", () => page.locator(send).isEnabled());
  await page.click(send);
  await expectReview(p, "요청을 거절해 메모를 보내지 않았습니다");
  assert.equal(await page.locator("#change-review-copy").isEnabled(), true);
  assert.match(await page.locator(reviewText).inputValue(), /복사할 메모/);
  assert.equal(await page.evaluate(() => fake.reviewSent.length), 0);
}

const commitDialog = "#changes-commit-dialog";
const commitMessage = "#commit-message";

async function committing(p, path = "a.txt") {
  const { page } = p;
  await page.click("#changes-commit");
  const dialog = page.locator(commitDialog);
  await dialog.locator(`input[data-commit-path="${path}"]`).check();
  return dialog;
}

export async function commitSelectionAndDoubleClick() {
  const p = await notesFixture();
  const { page } = p;
  await writeNote(page, "커밋 후에도 보관", true);
  const dialog = await committing(p);
  assert.match(await dialog.locator("#commit-risk").textContent(), /주민이 작업하는 동안/);
  assert.equal(await dialog.getByRole("checkbox", { name: "b.txt" }).isChecked(), false);
  await dialog.getByRole("textbox", { name: "커밋 메시지" }).fill("검토한 파일 저장");
  await page.evaluate(() => { gate("commit:prepare"); });
  await page.click("#commit-next");
  await p.ok("message stays fixed until preparation completes", () => dialog.locator(commitMessage).evaluate((field) => field.readOnly));
  await page.evaluate(() => fake.release["commit:prepare"]());
  await p.ok("branch on confirmation", () => dialog.locator("#commit-branch").textContent(), "topic 브랜치 · 현재 HEAD 123456789abc");
  assert.deepEqual(await dialog.locator("#commit-files summary").allTextContents(), ["a.txt 수정"]);
  assert.equal(await dialog.locator("#commit-files pre").textContent(), changedLines);
  const button = dialog.getByRole("button", { name: "선택한 파일 커밋" });
  await button.focus();
  assert.equal(await button.evaluate((element) => {
    const key = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
    return element.dispatchEvent(key);
  }), false);
  assert.equal(await page.evaluate(() => fake.commits.filter(({ action }) => action.kind === "commit").length), 0);
  await page.evaluate(() => { gate("commit:commit"); });
  await button.evaluate((element) => { element.click(); element.click(); });
  await p.ok("one commit request for two clicks", () => page.evaluate(() => fake.commits.filter(({ action }) => action.kind === "commit").length), 1);
  await page.keyboard.press("Escape");
  assert.equal(await dialog.isVisible(), true);
  await page.evaluate(() => fake.release["commit:commit"]());
  await p.ok("commit receipt", () => dialog.locator("#commit-receipt").textContent(), "커밋 bbbbbbbbbbbb을 만들었습니다.");
  assert.equal(await dialog.locator(commitMessage).inputValue(), "");
  assert.equal(await dialog.locator(commitMessage).isVisible(), false);
  assert.equal(await dialog.locator("#commit-select").isVisible(), false);
  await p.ok("success screen shows the number of remaining changes", () => dialog.locator("#commit-remaining").textContent(), "남은 변경 1개");
  assert.deepEqual(await page.locator(list).allTextContents().then((items) => items.map((item) => item.slice(0, 5))), ["b.txt"]);
  assert.equal(await dialog.getByRole("button", { name: "올리기…" }).isVisible(), true);
  await page.keyboard.press("Escape");
  await p.ok("focus returns to changes", p.focus, "changes-commit");
  await p.ok("list refreshed", () => page.locator(list).count(), 1);
  await page.click("#changes-note-review");
  assert.match(await page.locator("#change-review-notes").textContent(), /커밋 후에도 보관/);
}

export async function commitChangedAndReopeningUncertainResult() {
  const p = await notesFixture({ viewport: { width: 480, height: 690 }, colorScheme: "dark" });
  const { page } = p;
  const dialog = await committing(p);
  await dialog.locator(commitMessage).fill("실패해도 보관할 메시지");
  await page.click("#commit-next");
  await dialog.locator("#commit-confirm").waitFor();
  await dialog.screenshot({ path: path.join(shots, "commit-dark-narrow.png") });
  assert.equal(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  await page.evaluate(() => { fake.commitFaults.commit = { code: "commitChanged", value: "a.txt" }; });
  await page.click("#commit-confirm");
  await p.ok("changed file named", () => dialog.locator("#commit-problem").textContent(),
    "확인한 뒤 달라진 파일이 있습니다. 변경을 다시 확인하세요.\na.txt");
  await page.keyboard.press("Escape");
  await committing(p);
  assert.equal(await dialog.locator(commitMessage).inputValue(), "실패해도 보관할 메시지");
  await page.evaluate(() => {
    delete fake.commitFaults.commit;
    fake.commitReplyLost = true;
  });
  await page.click("#commit-next");
  await page.click("#commit-confirm");
  await p.ok("result needs checking", () => dialog.locator("#commit-check").isVisible());
  const receipt = await page.evaluate(() => fake.commitResults.w0);
  await page.reload();
  await install(page, { w0: { pending: view([file("b.txt")]) } });
  await page.evaluate((receipt) => {
    fake.commitResults.w0 = receipt;
    fake.commitFaults.status = { code: "commitSigning" };
  }, receipt);
  await show(page);
  await page.click("#terminal-changes");
  await page.click("#changes-commit");
  await p.ok("reopened confirmed result", () => dialog.locator("#commit-receipt").textContent(), "커밋 bbbbbbbbbbbb을 만들었습니다.");
  assert.equal(await dialog.locator(commitMessage).inputValue(), "");
  assert.match(await dialog.locator("#commit-problem").textContent(), /에이전트로 비대화형 서명/);
  await page.evaluate(() => { delete fake.commitFaults.status; });
  await dialog.locator("#commit-check").focus();
  await page.keyboard.press("Enter");
  await p.ok("focus after checking a recovered result", p.focus, "commit-close");
  assert.equal(await page.evaluate(() => fake.commits.filter(({ action }) => action.kind === "commit").length), 0);
}

export async function commitBlockedAndKeyboardReview() {
  const p = await open({ locale: "en-US", colorScheme: "light", viewport: { width: 820, height: 720 } });
  const { page } = p;
  const blocked = file(".env", "modified", { notice: "hidden" });
  const a = file(longName, "renamed", { previous: "src/before.ts" });
  await install(page, { w0: { pending: view([a, blocked], { [longName]: patch(longName, firstPatch) }, { partial: true }) } });
  await show(page);
  await page.click("#terminal-changes");
  await page.evaluate(() => { fake.commitFaults.status = { code: "commitLocked" }; });
  await page.locator("#changes-commit").focus();
  await page.keyboard.press("Enter");
  const dialog = page.locator(commitDialog);
  await p.ok("Git lock explained", () => dialog.locator("#commit-problem").textContent(),
    "Git has locked the index or HEAD. Check for a Git operation in the terminal.");
  assert.equal(await dialog.getByRole("checkbox", { name: ".env" }).isDisabled(), true);
  await page.evaluate(() => { delete fake.commitFaults.status; });
  await dialog.getByRole("button", { name: "Check Git again" }).click();
  const selectable = dialog.getByRole("checkbox", { name: /src\/before.ts/ });
  await selectable.focus();
  await page.keyboard.press("Space");
  assert.equal(await selectable.isChecked(), true);
  await dialog.getByRole("textbox", { name: "Commit message" }).fill("Review rename");
  await dialog.getByRole("button", { name: "Review selected changes" }).focus();
  await page.keyboard.press("Enter");
  await p.ok("branch focused following keyboard confirmation", p.focus, "commit-branch");
  assert.match(await dialog.locator("#commit-branch").textContent(), /Branch topic/);
  assert.match(await dialog.locator("#commit-files summary").textContent(), /src\/before.ts/);
  await dialog.screenshot({ path: path.join(shots, "commit-light.png") });
  await dialog.getByRole("button", { name: "Choose files" }).click();
  await page.keyboard.press("Escape");
  assert.equal(await p.focus(), "changes-commit");
  await page.evaluate(() => {
    fake.commitResults.w0 = { kind: "notCommitted", attempt: "previous", retainedStaging: ["new.txt"] };
    fake.commitFaults.status = { code: "commitStageRollback" };
  });
  await page.keyboard.press("Enter");
  await p.ok("staging recovery explained", async () => /could not verify that it removed its staging/.test(
    await dialog.locator("#commit-problem").textContent()));
  assert.match(await dialog.locator("#commit-problem").textContent(), /could not verify they were its own staging\. new\.txt/);
  assert.equal(await dialog.getByRole("button", { name: "Review selected changes" }).isDisabled(), true);
  await page.evaluate(() => {
    delete fake.commitFaults.status;
    delete fake.commitResults.w0.retainedStaging;
  });
  await page.click("#commit-check");
  await p.ok("staging recovery notice clears after recheck", () => dialog.locator("#commit-problem").textContent(), "");
  assert.equal(await page.evaluate(() => fake.commits.filter(({ action }) => action.kind === "commit").length), 0);
}

const pushDialog = "#changes-push-dialog";
const lastCheck = Date.UTC(2026, 11, 27, 6, 20, 11);
const remote = { name: "origin", address: "https://github.com/example/repo", branch: "topic/review", key: "1".repeat(64) };
const githubRequest = "https://github.com/example/repo/compare/main...topic%2Freview?quick_pull=1";
const gitlabRequest = "https://gitlab.com/forest/tools/example/-/merge_requests/new?merge_request%5Bsource_branch%5D=topic%2F%EB%B4%84%23review";
const outgoing = { oid: "b".repeat(40), title: "Review the fern patch" };
const remoteView = (state, options = {}) => ({ state, checkedAt: lastCheck, localBranch: "topic",
  head: outgoing.oid, remote, commits: [], behind: 0, review: null, observed: null, unresolved: false, requestPage: null, ...options });
const ahead = remoteView("ahead", { commits: [outgoing], review: 42 });

async function pushFixture(options) {
  const p = await open(options);
  const { page } = p;
  await recordWebLinks(page);
  await install(page, { w0: { pending: view([file("a.txt"), file("b.txt")]) } });
  await show(page);
  await page.click("#terminal-changes");
  return p;
}

async function checkRemote(page, answer) {
  await page.evaluate((answer) => { fake.pushView = answer; }, answer);
  const dialog = page.locator(pushDialog);
  await page.click(await dialog.isVisible() ? "#push-check" : "#changes-push");
  await dialog.locator("#push-time").filter({ hasText: /2026/ }).waitFor();
  return dialog;
}

export async function pushStatesAndTimeAreExplicit() {
  const p = await pushFixture();
  const { page } = p;
  await page.click("#changes-refresh");
  await page.click("#changes-all");
  await page.click("#changes-pending");
  assert.deepEqual(await page.evaluate(() => fake.pushes), []);
  assert.match(await page.locator("#changes-remote-status").textContent(), /아직 원격/);
  for (const [state, detail, answer] of [
    ["noRemote", /설정된 원격이 없습니다/, { remote: null }],
    ["chooseRemote", /원격이 여러 개/, { remote: null }],
    ["noBranch", /브랜치가 없습니다/, { remote: null, head: null }],
    ["noCommit", /아직 커밋이 없습니다/, { remote: null, head: null }],
    ["addresses", /주소가 다르거나 여러 개/, { remote: null }],
    ["tracking", /사용자 지정 원격 추적/, { remote: null }],
    ["signing", /올릴 때 서명/, { remote: null }],
    ["recursive", /서브모듈 재귀 확인 또는 전송/, { remote: null }],
    ["upstream", /브랜치의 이름이 로컬과 다릅니다/, { remote: null }],
    ["current", /원격 브랜치와 같습니다/, {}],
    ["behind", /원격이 2개 커밋 앞섭니다/, { behind: 2 }],
    ["diverged", /브랜치가 갈라졌습니다/, { commits: [outgoing], behind: 1 }],
    ["newBranch", /원격에 없는 브랜치/, { commits: [outgoing], review: 42 }],
  ]) {
    const dialog = await checkRemote(page, remoteView(state, answer));
    await p.ok(`remote state ${state}`, async () => detail.test(await dialog.locator("#push-status").textContent()));
    assert.equal(await dialog.locator("#push-confirm").isVisible(), state === "newBranch");
    assert.match(await dialog.locator("#push-time").textContent(), /마지막 확인/);
  }
  await page.keyboard.press("Escape");
  await p.ok("focus returns to the Changes remote control", p.focus, "changes-push");
  assert.match(await page.locator("#changes-remote-time").textContent(), /2026/);
  assert.match(await page.locator("#changes-remote-status").textContent(), /origin\/topic\/review.*새 커밋 1개/);
  assert.equal(await page.evaluate(() => fake.pushes.every(({ action }) => action.kind === "check")), true);
}

export async function remoteRequiresAppleGitVersion() {
  for (const [locale, text] of [
    ["ko-KR", /Apple Git\(\/usr\/bin\/git\) 2\.46 이상이 필요합니다/],
    ["en-US", /Apple Git \(\/usr\/bin\/git\) 2\.46 or later/],
  ]) {
    const { page, ok } = await pushFixture({ locale });
    await page.evaluate(() => { fake.pushFaults.check = { code: "pushGitVersion" }; });
    await page.click("#changes-push");
    const dialog = page.locator(pushDialog);
    await ok("the remote dialog explains the required Apple Git version", async () => text.test(await dialog.getByRole("alert").textContent()));
    assert.equal(await dialog.locator("#push-confirm").isVisible(), false);
    assert.equal(await dialog.locator("#push-check").isEnabled(), true);
  }
}

export async function pushReviewDoubleClickAndOpenComparison() {
  const p = await pushFixture({ locale: "en-US", viewport: { width: 450, height: 650 }, colorScheme: "dark" });
  const { page } = p;
  const dialog = await checkRemote(page, { ...ahead, remote: {
    ...remote, address: "https://fixture-user:fixture-password@github.com/example/repo?token=fixture-token",
  } });
  assert.equal(await dialog.getByRole("button", { name: "Push reviewed commits" }).isVisible(), true);
  assert.equal(await dialog.locator("#push-remote-name").textContent(), remote.name);
  assert.equal(await dialog.locator("#push-address").textContent(), remote.address);
  assert.doesNotMatch(await dialog.textContent(), /fixture-(user|password|token)/);
  assert.equal(await dialog.locator("#push-branch").textContent(), remote.branch);
  assert.match(await dialog.locator("#push-head").textContent(), /topic · bbbbbbbbbbbb/);
  assert.match(await dialog.locator("#push-commit-list").textContent(), /Review the fern patch/);
  assert.match(await dialog.locator("#push-hook").textContent(), /runs the repository’s pre-push hook/);
  assert.equal(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  await dialog.screenshot({ path: path.join(shots, "push-dark-narrow.png") });
  await page.evaluate((view) => { gate("push:push"); fake.pushedView = view; }, remoteView("current", { requestPage: githubRequest }));
  await page.locator("#push-confirm").evaluate((button) => { button.click(); button.click(); });
  await dialog.getByRole("progressbar", { name: "Remote operation in progress" }).waitFor();
  assert.equal(await page.evaluate(() => fake.pushes.filter(({ action }) => action.kind === "push").length), 1);
  assert.equal(await page.evaluate(() => fake.pushes[1].action.review), 42);
  await page.evaluate(() => fake.release["push:push"]());
  const compare = dialog.getByRole("button", { name: "Open pull request page" });
  await compare.waitFor();
  await p.ok("full URL beside the push result", () => dialog.locator("#push-request-address").textContent(), githubRequest);
  assert.deepEqual(await page.evaluate(() => fake.webLinks), []);
  await dialog.screenshot({ path: path.join(shots, "request-after-push-en-dark.png") });
  await compare.focus();
  await page.keyboard.press("Enter");
  await p.ok("browser opens only on request", () => page.evaluate(() => fake.webLinks), [githubRequest]);
  assert.match(await dialog.locator("#push-status").textContent(), /Pushed the reviewed commits/);
  await checkRemote(page, remoteView("behind", { behind: 1, incoming: incomingReview() }));
  await p.ok("the new remote read replaces the old receipt", () => dialog.locator("#push-status").textContent(),
    "The remote is 1 commit ahead.");
  assert.equal(await dialog.getByRole("button", { name: "Pull reviewed commits" }).isVisible(), true);
}

export async function pushStopsForChangedHeadRemoteAndHook() {
  const p = await pushFixture();
  const { page } = p;
  for (const [code, problem, detail] of [
    ["pushChanged", /HEAD.*바뀌었습니다/, undefined],
    ["pushRemoteChanged", /원격 브랜치의 이력이 바뀌었습니다/, undefined],
    ["pushNewBranchListChanged", /다른 브랜치의 끝점이 바뀌었습니다/, undefined],
    ["pushRejected", /올리기를 거절했습니다/, "hook failed\nsecond line \\u{7}"],
    ["pushAuthentication", /터미널에서 진행/, undefined],
  ]) {
    const view = code === "pushNewBranchListChanged"
      ? remoteView("newBranch", { commits: [outgoing], review: 42 }) : ahead;
    const dialog = await checkRemote(page, view);
    await page.evaluate(([code, detail]) => { fake.pushFaults.push = { code, detail }; }, [code, detail]);
    await page.click("#push-confirm");
    await p.ok(`shows ${code}`, async () => problem.test(await dialog.getByRole("alert").textContent()));
    if (detail) {
      assert.match(await dialog.getByRole("alert").textContent(), /\nhook failed\nsecond line \\u\{7\}/);
      await dialog.screenshot({ path: path.join(shots, "push-hook-failure.png") });
    }
    assert.equal(await dialog.locator("#push-confirm").isVisible(), false);
  }
  assert.equal(await page.evaluate(() => fake.pushes.filter(({ action }) => action.kind === "push").length), 5);
}

export async function pushCancelPersistsUnknownAndRechecksWithoutRetry() {
  const p = await pushFixture({ locale: "en-US" });
  const { page } = p;
  const dialog = await checkRemote(page, ahead);
  await page.evaluate(() => { gate("push:push"); fake.pushFaults.push = { code: "pushUnknown" }; });
  await page.locator("#push-confirm").focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await p.ok("escape requests cancellation", () => page.evaluate(() => fake.pushes.at(-1)?.action.kind), "cancel");
  await page.evaluate(() => fake.release["push:push"]());
  await p.ok("result is unknown", () => dialog.getByRole("alert").textContent(), "The push result is unknown. Check the remote again.");
  await page.reload();
  await install(page, { w0: { pending: view([file("b.txt")]) } });
  await show(page);
  await page.click("#terminal-changes");
  assert.match(await page.locator("#changes-remote-status").textContent(), /result is unknown/);
  assert.deepEqual(await page.evaluate(() => fake.pushes), []);
  await checkRemote(page, { ...ahead, remote: { ...remote, key: "2".repeat(64) }, unresolved: true });
  assert.match(await dialog.getByRole("alert").textContent(), /another destination is still unconfirmed/);
  assert.equal(await dialog.locator("#push-confirm").isVisible(), true);
  await checkRemote(page, remoteView("current", { observed: true, requestPage: githubRequest }));
  await p.ok("explicit recheck observed commit", () => dialog.locator("#push-status").textContent(), "The commit from the earlier attempt is on the remote branch.");
  const requests = await page.evaluate(() => fake.pushes.map(({ action }) => action));
  const check = { kind: "check", pending: { target: remote.key, head: outgoing.oid } };
  assert.deepEqual(requests, [check, check]);
  assert.equal(await dialog.locator("#push-confirm").isVisible(), false);
}

export async function pushReviewClosesWhenTheWorktreeDisappears() {
  const p = await pushFixture();
  const { page } = p;
  const dialog = await checkRemote(page, ahead);
  await page.evaluate(() => { fake.missingRooms = ["w0"]; });
  await dialog.waitFor({ state: "hidden" });
  await show(page, "w1");
  await page.click("#terminal-changes");
  await checkRemote(page, remoteView("noRemote", { remote: null }));
  assert.equal(await page.locator("#push-confirm").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fake.pushes.map(({ worktreeId, action }) => [worktreeId, action.kind])),
    [["w0", "check"], ["w1", "check"]]);
}


export async function commitHooksAndSigningAreReviewedAndCancelable() {
  const p = await notesFixture({ viewport: { width: 740, height: 620 }, colorScheme: "dark", locale: "en-US" });
  const { page } = p;
  await page.evaluate(() => {
    fake.commitExecution = { hooks: ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"], signing: "ssh" };
  });
  const dialog = await committing(p);
  await dialog.locator(commitMessage).fill("Reviewed message");
  await page.click("#commit-next");
  await p.ok("hooks listed before confirmation", () => dialog.locator("#commit-hooks").isVisible());
  assert.match(await dialog.locator("#commit-hooks").textContent(), /pre-commit, prepare-commit-msg, commit-msg, post-commit/);
  assert.match(await dialog.locator("#commit-signing").textContent(), /ssh|SSH/);
  assert.equal(await page.evaluate(() => fake.commits.filter(({ action }) => action.kind === "commit").length), 0);
  await dialog.screenshot({ path: path.join(shots, "commit-hook-review-dark-narrow.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await dialog.screenshot({ path: path.join(shots, "commit-hook-review-light-narrow.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => { gate("commit:commit"); });
  await dialog.getByRole("button", { name: "Commit selected files" }).click();
  await page.evaluate(() => { fake.commitProgress = { hook: "pre-commit", seconds: 17 }; });
  await p.ok("active hook is announced", () => dialog.locator("#commit-status").textContent(), "Running the pre-commit hook");
  await p.ok("elapsed seconds are visible", () => dialog.locator("#commit-elapsed").textContent(), "17 seconds elapsed");
  await dialog.screenshot({ path: path.join(shots, "commit-hook-progress-dark-narrow.png") });
  await page.click("#commit-close");
  await dialog.waitFor({ state: "hidden" });
  await page.click("#changes-commit");
  await p.ok("returning to the commit resumes progress", () => dialog.locator("#commit-elapsed").textContent(), "17 seconds elapsed");
  assert.equal(await page.evaluate(() => fake.commits.filter(({ action }) => action.kind === "commit").length), 1);
  const cancel = dialog.getByRole("button", { name: "Cancel commit" });
  await cancel.focus();
  await page.keyboard.press("Enter");
  await p.ok("cancel is sent", () => page.evaluate(() => fake.commits.filter(({ action }) => action.kind === "cancel").length), 1);
  assert.match(await dialog.locator("#commit-status").textContent(), /Stopping Git/);
  await page.click("#commit-close");
  await page.evaluate(() => {
    fake.commitFaults.commit = { code: "commitHookFailed", value: "pre-commit", detail: "node: command not found\nsecond line \\u{7}" };
    fake.release["commit:commit"]();
  });
  await p.ok("detached request has settled", () => page.evaluate(() =>
    Object.entries(localStorage).some(([key, value]) => key.startsWith("agent-office.commit-draft.") &&
      JSON.parse(value).message === "Reviewed message" && !JSON.parse(value).pending)));
  await page.click("#changes-commit");
  await p.ok("hook output announced", () => dialog.locator("#commit-problem").textContent()?.then((text) => text?.includes("node: command not found")));
  assert.match(await dialog.locator("#commit-problem").textContent(), /pre-commit/);
  assert.match(await dialog.locator("#commit-problem").textContent(), /\nnode: command not found\nsecond line \\u\{7\}/);
  assert.equal(await dialog.locator(commitMessage).inputValue(), "Reviewed message");
  await dialog.screenshot({ path: path.join(shots, "commit-hook-failure-dark-narrow.png") });

  await page.evaluate(() => {
    delete fake.commitFaults.commit;
    fake.commitEffects = { changedPaths: ["a.txt", "hook-added.txt"],
      actualPatch: "+formatted output", actualMessage: "Message from the hook", postCommitProblem: true,
      output: "post-commit failed" };
  });
  await dialog.getByRole("checkbox", { name: "a.txt" }).check();
  await page.click("#commit-next");
  await page.click("#commit-confirm");
  await p.ok("commit receipt after post-commit failure", () => dialog.locator("#commit-receipt").isVisible());
  assert.match(await dialog.locator("#commit-effects").textContent(), /differs from the reviewed patch or message/);
  assert.match(await dialog.locator("#commit-effects").textContent(), /Post-commit/);
  await dialog.getByText("Differences from the review").click();
  assert.match(await dialog.locator("#commit-effect-paths").textContent(), /hook-added.txt/);
  assert.equal(await dialog.locator("#commit-effect-message").textContent(), "Message from the hook");
  assert.equal(await dialog.locator("#commit-effect-patch").textContent(), "+formatted output");
  await dialog.getByText("Output from Git and hooks").click();
  assert.match(await dialog.locator("#commit-output").textContent(), /post-commit failed/);
  await dialog.screenshot({ path: path.join(shots, "commit-hook-success-dark-narrow.png") });
}

export async function commitResultCanContinueAndStartPush() {
  const p = await notesFixture({ locale: "en-US", colorScheme: "light" });
  const { page } = p;
  const dialog = await committing(p);
  await dialog.locator(commitMessage).fill("First commit");
  await page.click("#commit-next");
  await page.click("#commit-confirm");
  await p.ok("remaining change count", () => dialog.locator("#commit-remaining").textContent(), "1 remaining change");
  await dialog.screenshot({ path: path.join(shots, "commit-success-light.png") });
  await page.click("#commit-continue");
  assert.deepEqual(await dialog.locator("#commit-choices input").evaluateAll((inputs) => inputs.map((input) => input.dataset.commitPath)), ["b.txt"]);
  await dialog.getByRole("checkbox", { name: "b.txt" }).check();
  await dialog.locator(commitMessage).fill("Second commit");
  await page.click("#commit-next");
  await page.click("#commit-confirm");
  await p.ok("zero changes left", () => dialog.locator("#commit-remaining").textContent(), "0 remaining changes");
  assert.equal(await dialog.locator("#commit-continue").isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => fake.pushes), []);
  await page.evaluate((view) => { fake.pushView = view; }, ahead);
  await page.click("#commit-push");
  await p.ok("opens explicit remote review", () => page.locator("#push-status").textContent(), "1 commit to push");
  assert.equal(await dialog.isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fake.pushes.map(({ action }) => action.kind)), ["check"]);
}

export async function nativeCommitReceiptSurvivesMissingLocalDraft() {
  const p = await notesFixture();
  const { page } = p;
  await page.evaluate(() => {
    fake.commitResults.w0 = { kind: "committed", commit: "c".repeat(40), attempt: "native-record",
      effects: { changedPaths: [], actualMessage: null, postCommitProblem: true, output: "hook interrupted" } };
  });
  await page.click("#changes-commit");
  const dialog = page.locator(commitDialog);
  await p.ok("native receipt from Git without a browser draft", () => dialog.locator("#commit-receipt").textContent(),
    "커밋 cccccccccccc을 만들었습니다.");
  await page.click("#commit-close");
  await page.click("#changes-commit");
  await p.ok("seen native receipt allows another selection", () => dialog.locator("#commit-select").isVisible());
  assert.equal(await dialog.locator("#commit-result").isVisible(), false);
}

async function notesFixture(options) {
  const session = (id) => ({ id, state: "running", queue: [readyComposer], input: "" });
  const p = await open({ ...options, sessions: { w0: session(11), w1: session(22) } });
  const { page } = p;
  const repository = { pending: view([file("a.txt"), file("b.txt")], {
    "a.txt": patch("a.txt", changedLines), "b.txt": patch("b.txt", changedLines),
  }) };
  await install(page, { w0: repository, w1: repository });
  await show(page);
  await page.click("#terminal-changes");
  await page.locator(`${list}[data-path="a.txt"]`).click();
  await page.locator(`${preview} [data-line="3"]`).waitFor();
  return p;
}

async function writeNote(page, text, fileNote = false) {
  await page.click(fileNote ? "#changes-note-file" : `${preview} [data-line="3"]`);
  if (!fileNote) await page.click("#changes-note-add");
  await page.locator("#change-note-text").fill(text);
  await page.click("#change-note-close");
}

export async function changeNotesKeepAndDetach() {
  const p = await notesFixture();
  const { page } = p;
  await page.focus(preview);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Enter");
  await p.ok("keyboard opens a range", () => page.locator("#change-note-target").textContent(), "a.txt · 이전 2줄 · 현재 2–3줄");
  await page.locator("#change-note-text").evaluate((textarea) => {
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    textarea.value = "한글 메모";
    textarea.dispatchEvent(new InputEvent("input", { data: "메모", isComposing: true }));
    textarea.dispatchEvent(new CompositionEvent("compositionend", { data: "메모" }));
  });
  await page.evaluate(() => { fake.changes.w0.pending.patches["a.txt"].patch = fake.changes.w0.pending.patches["a.txt"].patch.replace("first new line", "updated line"); });
  await p.ok("editor keeps its original range during refresh", async () => (await page.locator("#change-note-target").textContent()).includes("작성 당시"));
  await page.click("#change-note-close");
  await p.ok("detached note remains", () => page.locator("#changes-file-notes .changes-note-content").textContent(), "한글 메모");
  assert.equal(await page.locator(`${preview} .changes-note-card`).count(), 0);
  await writeNote(page, "파일 전체를 개선", true);
  await page.locator(`${list}[data-path="b.txt"]`).click();
  await p.ok("other file has no notes", () => page.locator(noteCards).count(), 0);
  await page.keyboard.press("Escape");
  await show(page, "w1");
  await page.click("#terminal-changes");
  assert.equal(await page.locator("#changes-note-review").isDisabled(), true);
  await page.keyboard.press("Escape");
  await show(page);
  await page.click("#terminal-changes");
  await page.click("#changes-note-review");
  await p.ok("worktree retained original code", async () => (await page.locator(reviewText).inputValue()).includes("first new line"));
  await page.locator("#change-review-notes article").first().getByRole("button", { name: "메모 수정" }).click();
  await page.locator("#change-note-text").fill("수정함");
  await page.click("#change-note-close");
  await p.ok("generated message updates before editing it", async () => (await page.locator(reviewText).inputValue()).includes("수정함"));
  await page.locator("#change-review-notes article").last().getByRole("button", { name: "메모 삭제" }).click();
  await p.ok("one note left", () => page.locator("#change-review-notes article").count(), 1);
  await page.locator(reviewText).fill("편집한 글\n한글 그대로");
  await page.reload();
  await show(page);
  await page.click("#terminal-changes");
  await page.click("#changes-note-review");
  assert.equal(await page.locator(reviewText).inputValue(), "편집한 글\n한글 그대로");
}

async function expectReview(p, words) {
  await p.ok(words, async () => (await p.page.locator(reviewStatus).textContent()).includes(words));
}

export async function changeNotesSendOnce() {
  const p = await notesFixture();
  const { page } = p;
  await writeNote(page, "원래 메모");
  await page.click("#changes-note-review");
  await page.locator(reviewText).evaluate((textarea) => {
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    textarea.value = "전송문 조합 중";
    textarea.dispatchEvent(new InputEvent("input", { data: "중", isComposing: true }));
    fake.changes.w0.pending.patches["a.txt"].patch = fake.changes.w0.pending.patches["a.txt"].patch.replace("first new line", "updated line");
  });
  await p.ok("the note's lines changed while composing the message", () =>
    page.locator("#change-review-notes .changes-note-original").count(), 1);
  assert.equal(await page.locator(reviewText).inputValue(), "전송문 조합 중");
  assert.equal(await page.locator(send).isDisabled(), true);
  await page.locator(reviewText).evaluate((textarea) => textarea.dispatchEvent(new CompositionEvent("compositionend", { data: "중" })));
  const prompt = "수정 요청\n파일 a.txt\n메모 한글\n\u001b[201~\t\u0003";
  await page.locator(reviewText).evaluate((textarea, value) => {
    textarea.value = value;
    textarea.dispatchEvent(new InputEvent("input"));
  }, prompt);
  const cleaned = "수정 요청\n파일 a.txt\n메모 한글\n\\u001b[201~\\t\\u0003";
  assert.equal(await page.locator(reviewText).inputValue(), cleaned);
  const reads = await page.evaluate(() => { gate("read w0"); return fake.reads.length; });
  await p.ok("an unchanged output read is still pending", () => page.evaluate((count) => fake.reads.length > count, reads));
  await p.ok("send enabled", () => page.locator(send).isEnabled());
  await page.evaluate(() => { gate("review:w0:response"); });
  await page.locator(send).evaluate((button) => {
    button.click();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await p.ok("one submission", () => page.evaluate(() => fake.reviewSent.length), 1);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#change-review-dialog").isVisible(), true);
  assert.equal(await page.locator(send).isDisabled(), true);
  const calls = await page.evaluate(() => fake.reviews.filter(({ action }) => action.kind === "send"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action.message, cleaned);
  assert.equal(calls[0].id, 11);
  assert.equal(calls[0].worktreeId, "w0");
  await page.evaluate(() => {
    fake.release["review:w0:response"]();
    fake.release["read w0"]();
  });
  await expectReview(p, "요청을 받았습니다");
  await page.click("#change-review-close");
  await p.ok("sent note has a tag", () => page.locator(`${noteCards}[data-state="sent"]`).count(), 1);
  await page.click("#changes-note-review");
  assert.equal(await page.locator(send).isDisabled(), true);
}

export async function changeNotesRefuseAndLateResponse() {
  const p = await notesFixture();
  const { page } = p;
  await writeNote(page, "보내기 보류", true);
  await writeNote(page, "두 번째 메모", true);
  await page.click("#changes-note-review");
  for (const [kind, label] of [["waiting", "응답이나 승인을 기다립니다"], ["working", "일하는 중"], ["ended", "세션이 꺼져 있거나"], ["unavailable", "확인할 수 없습니다"]]) {
    await page.evaluate((kind) => { fake.reviewStatus.w0 = kind; }, kind);
    await expectReview(p, label);
    assert.equal(await page.locator(send).isDisabled(), true);
    assert.equal(await page.locator("#change-review-copy").isEnabled(), true);
  }
  await page.evaluate(() => {
    delete fake.reviewStatus.w0;
    fake.sessions.w0.queue.push("\x1b[2J\x1b[3;1H› Writing my own request");
  });
  await expectReview(p, "쓰던 글이 있습니다");
  assert.equal(await page.locator(send).isDisabled(), true);
  await page.evaluate((screen) => { fake.sessions.w0.queue.push(screen); }, readyComposer);
  await p.ok("empty composer becomes available", () => page.locator(send).isEnabled());
  await page.evaluate(() => { gate("review:w0:send"); });
  await page.click(send);
  await p.ok("send reaches the guard", () => page.evaluate(() => fake.reviews.filter(({ action }) => action.kind === "send").length), 1);
  await page.evaluate(() => {
    fake.reviewStatus.w0 = "waiting";
    fake.release["review:w0:send"]();
  });
  await expectReview(p, "메모를 보내지 않았습니다");
  assert.equal(await page.evaluate(() => fake.reviewSent.length), 0);
  await page.evaluate(() => {
    delete fake.reviewStatus.w0;
    fake.reviewLost = true;
  });
  await p.ok("retry available after a known refusal", () => page.locator(send).isEnabled());
  await page.click(send);
  await expectReview(p, "전송을 확인하지 못했습니다");
  assert.equal(await page.evaluate(() => fake.reviewSent.length), 1);
  assert.equal(await page.locator(send).isDisabled(), true);
  assert.equal(await page.locator("#change-review-copy").isEnabled(), true);
  await page.locator("#change-review-summary").click();
  await page.locator("#change-review-notes article").first().getByRole("button", { name: "보낼 메모로 되돌리기" }).click();
  assert.equal(await page.locator(send).isDisabled(), true);
  await page.click("#change-review-rebuild");
  const retry = await page.locator(reviewText).inputValue();
  assert(retry.includes("보내기 보류"));
  assert(!retry.includes("두 번째 메모"));
}

export async function changeNotesDropVanishedTarget() {
  const p = await notesFixture();
  const { page } = p;
  await writeNote(page, "대상이 없어지는 메모", true);
  await page.click("#changes-note-review");
  await p.ok("old target ready", () => page.locator(send).isEnabled());
  await page.evaluate(() => { gate("review:w0:status"); });
  await page.click(send);
  await expectReview(p, "Codex에 보내는 중");
  await page.evaluate(() => {
    fake.missingRooms = ["w0"];
    document.querySelector("#refresh").click();
  });
  await p.ok("worktree no longer displayed", () => page.locator("#changes-dialog").isVisible(), false);
  await page.evaluate(() => fake.release["review:w0:status"]());
  await expectReview(p, "메모를 보내지 않았습니다");
  assert.equal(await page.evaluate(() => fake.reviews.some(({ action }) => action.kind === "send")), false);
  await page.click("#change-review-close");
  await show(page, "w1");
  await page.click("#terminal-changes");
  assert.equal(await page.locator("#changes-note-review").isDisabled(), true);
}

async function noteTheme(colorScheme) {
  const p = await notesFixture({ colorScheme, viewport: { width: 485, height: 760 } });
  const { page } = p;
  await page.click(`${preview} [data-line="3"]`);
  await page.click("#changes-note-add");
  await page.locator("#change-note-text").fill("이 조건에서는 빈 경로를 먼저 확인해 주세요.\n오류 메시지도 같이 보여 주세요.");
  await page.screenshot({ path: path.join(shots, `notes-${colorScheme}-write.png`) });
  await page.click("#change-note-close");
  await page.click("#changes-note-review");
  await p.ok("ready to review", () => page.locator(send).isEnabled());
  await page.screenshot({ path: path.join(shots, `notes-${colorScheme}-review.png`) });
  await page.evaluate(() => { fake.reviewStatus.w0 = "waiting"; });
  await expectReview(p, "응답이나 승인을 기다립니다");
  await page.screenshot({ path: path.join(shots, `notes-${colorScheme}-blocked.png`) });
  await page.click("#change-review-close");
  await page.evaluate(() => { fake.changes.w0.pending.patches["a.txt"].patch = fake.changes.w0.pending.patches["a.txt"].patch.replace("first new line", "replacement"); });
  await page.click("#changes-refresh");
  await p.ok("stale note", async () => (await page.locator("#changes-file-notes").textContent()).includes("작성 당시 코드"));
  await page.screenshot({ path: path.join(shots, `notes-${colorScheme}-stale.png`) });
}

export const changeNotesLight = () => noteTheme("light");
export const changeNotesDark = () => noteTheme("dark");

const incomingCommit = { oid: "c".repeat(40), title: "Update the far bank" };
const incomingReview = (options = {}) => ({
  review: 81, tip: incomingCommit.oid, commits: [incomingCommit], files: ["a.txt", "src/작업-파일.ts"],
  blocks: [], previous: null, ...options,
});

export async function pullReviewShowsPathsAndRefreshesChanges() {
  const p = await pushFixture({ locale: "en-US", viewport: { width: 440, height: 630 }, colorScheme: "dark" });
  const { page } = p;
  const dialog = await checkRemote(page, remoteView("behind", { behind: 1, incoming: incomingReview() }));
  const button = dialog.getByRole("button", { name: "Pull reviewed commits" });
  assert.equal(await button.isVisible(), true);
  assert.match(await dialog.locator("#pull-commit-list").textContent(), /Update the far bank/);
  assert.match(await dialog.locator("#pull-file-list").textContent(), /src\/작업-파일\.ts/);
  assert.equal(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  await dialog.screenshot({ path: path.join(shots, "pull-review-dark-narrow.png") });
  await page.evaluate((view) => {
    fake.pushedView = view;
    gate("push:pull");
  }, remoteView("current", { head: incomingCommit.oid }));
  await button.focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("progressbar").waitFor();
  await p.ok("the review token was spent", () => page.evaluate(() => fake.pushes.find(({ action }) => action.kind === "pull")?.action.review), 81);
  await page.evaluate(() => fake.release["push:pull"]());
  await p.ok("the pull result is announced", () => dialog.locator("#push-status").textContent(), "Pulled the reviewed remote commits.");
  await page.keyboard.press("Escape");
  await p.ok("focus restored", p.focus, "changes-push");
  await p.ok("the pending list shows only the unrelated file", () => page.locator("#changes-list button[data-path]").count(), 1);
  assert.equal(await page.locator('#changes-dialog button[data-path="b.txt"]').isVisible(), true);
}

export async function pullBlockersAndDivergenceRequireSeparateReview() {
  const p = await notesFixture({ locale: "en-US" });
  const { page } = p;
  let dialog = await checkRemote(page, remoteView("behind", { behind: 1, incoming: incomingReview({
    review: null, blocks: [{ code: "pullDraft", value: "src/작업-파일.ts" }, { code: "pullEdited", value: "a.txt" }],
  }) }));
  assert.equal(await dialog.locator("#pull-confirm").isVisible(), false);
  assert.match(await dialog.locator("#pull-blocks").textContent(), /Saved editor draft · src\/작업-파일\.ts/);
  assert.match(await dialog.locator("#pull-blocks").textContent(), /Working file change · a\.txt/);
  dialog = await checkRemote(page, remoteView("diverged", { commits: [outgoing], behind: 1,
    incoming: incomingReview({ review: null, files: [] }) }));
  assert.match(await dialog.locator("#push-commit-list").textContent(), /Review the fern patch/);
  assert.match(await dialog.locator("#pull-commit-list").textContent(), /Update the far bank/);
  await dialog.getByRole("button", { name: "Ask resident to reconcile" }).click();
  const send = page.locator("#change-review-send");
  const text = await page.locator("#change-review-text").inputValue();
  assert.match(text, /suggest how to reconcile them/);
  assert.match(text, /Review the fern patch/);
  assert.match(text, /Update the far bank/);
  assert.equal(await page.evaluate(() => fake.reviewSent.length), 0);
  await send.click();
  await p.ok("only the confirmed request was sent", () => page.evaluate(() => fake.reviewSent.length), 1);
  assert.equal(await page.evaluate(() => fake.pushes.some(({ action }) => action.kind === "pull")), false);
}

export async function latePullReplyDoesNotReplaceANewerReview() {
  const p = await pushFixture({ locale: "en-US" });
  const { page } = p;
  const dialog = await checkRemote(page, remoteView("behind", { behind: 1, incoming: incomingReview() }));
  await page.evaluate((view) => {
    fake.pushedView = view;
    gate("push:pull");
  }, remoteView("current", { head: incomingCommit.oid }));
  await dialog.locator("#pull-confirm").click();
  await dialog.getByRole("progressbar").waitFor();
  await page.evaluate(() => {
    fake.missingRooms = ["w0"];
    document.querySelector("#refresh").click();
  });
  await dialog.waitFor({ state: "hidden" });
  await page.evaluate(() => {
    fake.missingRooms = [];
    document.querySelector("#refresh").click();
  });
  await page.locator('#room-select option[value="w0"]').waitFor({ state: "attached" });
  await show(page);
  await page.click("#terminal-changes");
  await checkRemote(page, remoteView("behind", { behind: 2, incoming: incomingReview({ review: 82 }) }));
  const count = await page.evaluate(() => fake.fresh.length);
  await page.evaluate(() => fake.release["push:pull"]());
  await p.ok("the old result refreshed the worktree", () => page.evaluate((previous) => fake.fresh.length > previous, count));
  await page.keyboard.press("Escape");
  assert.match(await page.locator("#changes-remote-status").textContent(), /2 commits ahead/);
}

export async function pullRecoveryShowsBackupsAndRequiresConfirmation() {
  const p = await pushFixture({ viewport: { width: 400, height: 570 } });
  const { page } = p;
  const folder = "/project/.git/mossband-pull-recovery-example";
  const attempt = "mossband-pull-recovery-example";
  const recovery = { previous: null, refreshed: false, retained: [
    { folder: folder + "-kept", attempt: attempt + "-kept", files: [], problem: null },
  ], manual: {
    folder, attempt, files: [{ original: "src/작업-파일.ts", saved: "old/0" },
      { original: "src/작업-파일.ts", saved: "new/src/작업-파일.ts" }],
    problem: { code: "pullUnknown" },
  } };
  const dialog = await checkRemote(page, remoteView("pullRecovery", { remote: null, recovery }));
  await dialog.getByRole("heading", { name: "받아오기 복구" }).waitFor();
  assert.match(await dialog.locator("#push-status").textContent(), /작업트리를 확인/);
  assert.equal(await page.evaluate(() => document.activeElement.id), "push-status");
  assert.match(await dialog.locator("#pull-recovery-current").innerText(), /작업-파일.ts → old\/0/);
  assert.match(await dialog.locator("#pull-recovery-kept").innerText(), /example-kept/);
  assert.equal(await dialog.locator("#pull-confirm").isVisible(), false);
  const button = dialog.locator("#pull-recovery-resume");
  assert.equal(await button.isEnabled(), false);
  await dialog.getByRole("checkbox").focus();
  await page.keyboard.press("Space");
  assert.equal(await button.isEnabled(), true);
  await page.evaluate(() => { fake.pushView = { ...fake.pushView, state: "behind", behind: 1,
    recovery: undefined, incoming: { review: 5, tip: "a".repeat(40), commits: [], files: ["a.txt"], blocks: [] } }; });
  await button.focus();
  await page.keyboard.press("Enter");
  await dialog.locator("#pull-confirm").waitFor();
  assert.deepEqual(await page.evaluate(() => fake.pushes.map(({ action }) => action.kind)),
    ["check", "acknowledgePull", "check"]);
  assert.equal(await page.evaluate(() => fake.pushes[1].action.attempt), attempt);
}

async function reviewExample(options) {
  const p = await open({ reducedMotion: "reduce", ...options });
  const { page } = p;
  const first = file("숲/인사.ts", "modified", { version: "one", added: 4, removed: 3 });
  const second = file("숲/색상.ts", "renamed", { previous: "숲/계절.ts", version: "two" });
  const code = "@@ -1,6 +1,7 @@\n export function greet(name: string) {\n-  const time = 'morning';\n-  const title = '좋은 아침';\n+  const time = 'evening';\n+  const title = '편안한 저녁';\n+  log(time);\n   return title + name;\n }\n-export const limit = 12;\n+export const limit = 24;\n";
  await install(page, { w0: { pending: view([first, second, file("나무.png", "added", { added: null, removed: null, notice: "binaryOrLarge" }),
    file(".env", "modified", { added: null, removed: null, notice: "hidden" })], {
    [first.path]: patch(first.path, code), [second.path]: patch(second.path, firstPatch),
  }) } });
  await show(page);
  await page.click("#terminal-changes");
  await p.ok("review files", () => page.locator(list).count(), 4);
  await page.keyboard.press("Alt+ArrowRight");
  await p.ok("first file", () => page.locator(preview).textContent(), code);
  return p;
}

async function copied(page, from, to) {
  return page.evaluate(([from, to]) => {
    const patch = document.querySelector("#changes-patch");
    const start = patch.querySelector(from), end = patch.querySelector(to);
    const selection = getSelection();
    selection.setBaseAndExtent(start, 0, end, end.childNodes.length);
    const clipboardData = new DataTransfer();
    patch.dispatchEvent(new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }));
    selection.removeAllRanges();
    return clipboardData.getData("text/plain");
  }, [from, to]);
}

export async function changesReading() {
  const p = await reviewExample();
  const { page } = p;
  const dialog = page.locator("#changes-dialog");
  const shot = (name) => dialog.screenshot({ path: path.join(shots, `diff-${name}.png`) });
  const line = (n) => `[data-line="${n}"]`;
  assert.deepEqual(await page.locator(`${preview} mark`).allTextContents(),
    ["morning", "좋은", "아침", "evening", "편안한", "저녁", "12", "24"]);
  assert.equal(await copied(page, line(2), line(3)), "  const time = 'morning';\n  const title = '좋은 아침';\n");
  await shot("light");
  await page.check("#changes-split");
  await page.locator(".changes-pair").first().waitFor();
  assert.equal(await copied(page, line(4), line(6)), "  const time = 'evening';\n  const title = '편안한 저녁';\n  log(time);\n");
  assert.equal(await copied(page, line(2), line(3)), "  const time = 'morning';\n  const title = '좋은 아침';\n");
  assert.equal(await copied(page, line(4) + " mark", line(4) + " mark"), "evening");
  const focus = () => page.evaluate(() => document.activeElement.dataset.line);
  await page.keyboard.press("Alt+ArrowDown");
  assert.equal(await focus(), "2");
  await page.keyboard.press("Alt+ArrowDown");
  assert.equal(await focus(), "9");
  await page.keyboard.press("Alt+ArrowUp");
  assert.equal(await focus(), "2");
  await shot("split");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("dark");
  await page.keyboard.press("Shift+ArrowDown");
  assert.equal(await focus(), "3");
  assert.equal(await page.locator(line(3)).getAttribute("role"), "button");
  await page.keyboard.press("Space");
  assert.match(await page.locator("#change-note-target").textContent(), /이전 2–3줄/);
  await page.fill("#change-note-text", "시간대 확인");
  await page.keyboard.press("Alt+ArrowRight");
  assert.equal(await p.focus(), "change-note-text");
  assert.equal(await page.locator("#changes-path").textContent(), "숲/인사.ts");
  await page.click("#change-note-close");
  const card = page.locator(".changes-pair").filter({ has: page.locator(line(3)) }).locator(".changes-note-content");
  await p.ok("inline on original side", () => card.textContent(), "시간대 확인");
  assert.equal(await card.evaluate((note) => getComputedStyle(note.closest(".changes-note-card")).gridColumn), "1");
  await page.setViewportSize({ width: 480, height: 780 });
  await p.ok("narrow", () => page.locator(".changes-pair").count(), 0);
  assert.equal(await page.isChecked("#changes-split"), true);
  assert.equal(await page.locator(line(3)).getAttribute("aria-pressed"), "true");
  assert.equal(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth), true);
  await shot("narrow");
  await page.setViewportSize({ width: 1280, height: 840 });
  await p.ok("split restored", () => card.isVisible());
  await page.evaluate(() => document.documentElement.toggleAttribute("data-large-text", true));
  await shot("large");
  await page.click("#changes-read");
  assert.equal(await page.isVisible(preview), false);
  assert.equal(await page.isVisible("#changes-expand"), true);
  await page.keyboard.press("Alt+ArrowRight");
  await p.ok("next file", () => page.locator("#changes-path").textContent(), "숲/색상.ts");
  await page.keyboard.press("Alt+ArrowLeft");
  await p.ok("still folded", () => page.isVisible("#changes-expand"));
  await page.click("#changes-expand");
  await p.ok("note visible again", () => card.isVisible());
  await page.evaluate(() => { fake.changes.w0.pending.files[0].version = "changed"; });
  await page.click("#changes-refresh");
  await p.ok("read mark cleared", () => page.locator("#changes-read").textContent(), "읽음 표시");
}

export async function changesCopyWithoutSourceLeavesClipboardAlone() {
  const { page } = await reviewExample();
  const copySelection = (selector) => page.locator(preview).evaluate((patch, selector) => {
    const selection = getSelection();
    selection.selectAllChildren(patch.querySelector(selector));
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "previous clipboard text");
    const unhandled = patch.dispatchEvent(new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }));
    selection.removeAllRanges();
    return { unhandled, text: clipboardData.getData("text/plain") };
  }, selector);
  const unchanged = { unhandled: true, text: "previous clipboard text" };
  assert.deepEqual(await copySelection(".changes-hunk"), unchanged);
  await page.check("#changes-split");
  await page.locator(".changes-pair").first().waitFor();
  assert.deepEqual(await copySelection(".changes-pair .changes-marker"), unchanged);
}

export async function changesCopyPreservesMissingFinalNewline() {
  const p = await reviewExample();
  const { page } = p;
  const patch = "@@ -1,2 +1,2 @@\n context\n-before\n\\ No newline at end of file\n+after\n\\ No newline at end of file\n";
  await page.evaluate((patch) => {
    fake.changes.w0.pending.patches["숲/인사.ts"].patch = patch;
  }, patch);
  await page.click("#changes-refresh");
  await p.ok("diff without final newlines", () => page.locator(preview).textContent(), patch);
  assert.equal(await copied(page, '[data-line="4"]', '[data-line="4"]'), "after");

  await page.check("#changes-split");
  await page.locator(".changes-pair").first().waitFor();
  assert.equal(await copied(page, '[data-row="1"][data-side="old"]', '[data-line="2"]'), "context\nbefore");
  assert.equal(await copied(page, '[data-row="1"][data-side="next"]', '[data-line="4"]'), "context\nafter");
}

export async function changesPreferencesStayInTheWindow() {
  const p = await reviewExample({ locale: "en-US" });
  const { page } = p;
  const changes = await page.evaluate(() => fake.changes);
  await page.getByRole("checkbox", { name: "Side by side" }).check();
  await page.getByRole("button", { name: "Mark as read", exact: true }).click();
  await page.reload();
  await install(page, changes);
  await show(page);
  await page.click("#terminal-changes");
  await p.ok("list ready after reload", () => page.locator(list).count(), 4);
  await page.keyboard.press("Alt+ArrowRight");
  await p.ok("read mark persisted", () => page.getByRole("button", { name: /Read · Show changes/ }).isVisible());
  assert.equal(await page.getByRole("checkbox", { name: "Side by side" }).isChecked(), true);
  await page.getByRole("button", { name: /Read · Show changes/ }).click();
  await p.ok("split restored", () => page.getByText("Before", { exact: true }).isVisible());
}

export async function changesReadIgnoresSupersededRefresh() {
  const p = await reviewExample();
  const { page } = p;
  await page.click("#changes-read");
  await page.evaluate(() => {
    const pending = fake.changes.w0.pending;
    pending.files[0].version = "old-edit";
    pending.patches["숲/인사.ts"].patch = "@@ -1 +1 @@\n-previous\n+outdated\n";
    gate("changes:w0");
  });
  const count = () => page.evaluate(() => fake.changeReads.length);
  const before = await count();
  await page.click("#changes-refresh");
  await p.ok("older refresh started", count, before + 1);
  await page.evaluate(() => {
    const pending = fake.changes.w0.pending;
    pending.files[0].version = "one";
    pending.patches["숲/인사.ts"].patch = "@@ -1 +1 @@\n-before\n+current\n";
  });
  await page.click("#changes-refresh");
  await page.evaluate(() => fake.release["changes:w0"]());
  await p.ok("queued refresh won", () => page.locator(preview).textContent(), "@@ -1 +1 @@\n-before\n+current\n");
  assert.equal(await page.isVisible("#changes-expand"), true);
}

export async function requestPageFromChanges() {
  for (const [locale, colorScheme, name, destination] of [
    ["ko-KR", "light", "풀 리퀘스트 페이지 열기", gitlabRequest],
    ["en-US", "light", "Open pull request page", githubRequest],
  ]) {
    const p = await pushFixture({ locale, colorScheme, viewport: { width: 460, height: 650 } });
    const { page } = p;
    const dialog = page.locator("#changes-dialog");
    const button = dialog.getByRole("button", { name, exact: true });
    const address = dialog.locator("#changes-request-address");
    await p.ok("Changes has loaded", () => page.locator(list).count(), 2);
    assert.equal(await button.isVisible(), false);
    assert.equal(await address.isVisible(), false);
    assert.deepEqual(await page.evaluate(() => fake.pushes), []);
    await page.evaluate((url) => {
      fake.changes.w0.pending.requestPage = url;
      gate("editor_web_link");
      document.documentElement.style.fontSize = "20px";
    }, destination);
    await page.click("#changes-refresh");
    await button.waitFor();
    assert.equal(await address.textContent(), destination);
    assert.equal(await button.getAttribute("aria-describedby"), "changes-request-address");
    assert.equal(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    assert.deepEqual(await page.evaluate(() => fake.webLinks), []);
    await page.focus("#changes-push");
    await page.keyboard.press("Tab");
    await p.ok("the next tab is the request button", p.focus, "changes-request");
    await p.shot(`request-changes-${locale}-${colorScheme}`);
    await page.keyboard.press("Enter");
    await p.ok("the browser receives the visible URL", () => page.evaluate(() => fake.webLinks), [destination]);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    assert.deepEqual(await page.evaluate(() => fake.webLinks), [destination]);
    await page.evaluate(() => { fake.release.editor_web_link(); delete fake.changes.w0.pending.requestPage; });
    await page.click("#changes-refresh");
    await button.waitFor({ state: "hidden" });
    assert.equal(await address.textContent(), "");
  }
}

export async function requestPageDiscardsLateWorktreeAnswer() {
  const p = await pushFixture();
  const { page } = p;
  await p.ok("first view loaded", () => page.locator(list).count(), 2);
  const before = await page.evaluate((url) => {
    fake.changes.w0.pending.requestPage = url;
    fake.changes.w1 = { pending: { ...fake.changes.w0.pending, requestPage: null, files: [] } };
    gate("changes:w0");
    gate("changes:w1");
    return fake.changeReads.length;
  }, gitlabRequest);
  await page.click("#changes-refresh");
  await p.ok("old worktree asked", () => page.evaluate((before) => fake.changeReads.length > before, before));
  await page.keyboard.press("Escape");
  await show(page, "w1");
  await page.click("#terminal-changes");
  await page.evaluate(() => fake.release["changes:w0"]());
  await p.ok("replacement worktree asked", () => page.evaluate(() => fake.changeReads.some((read) => read.worktreeId === "w1")));
  assert.equal(await page.locator("#changes-request").isVisible(), false);
  assert.equal(await page.locator("#changes-request-address").textContent(), "");
  assert.deepEqual(await page.evaluate(() => fake.webLinks), []);
  await page.evaluate(() => fake.release["changes:w1"]());
  await p.ok("replacement view loaded", () => page.locator("#changes-base").textContent().then(Boolean));
  assert.equal(await page.locator("#changes-request").isVisible(), false);

  await page.evaluate((url) => {
    fake.changes.w1.pending.requestPage = url;
    fake.webLinkFailure = true;
    gate("editor_web_link");
  }, gitlabRequest);
  await page.click("#changes-refresh");
  await page.click("#changes-request");
  await p.ok("only the explicit click asked to open", () => page.evaluate(() => fake.webLinks), [gitlabRequest]);
  await page.keyboard.press("Escape");
  await show(page, "w0");
  await page.click("#terminal-changes");
  await p.ok("the new checkout can have the same destination", () => page.locator("#changes-request-address").textContent(), gitlabRequest);
  await page.evaluate(() => fake.release.editor_web_link());
  await p.ok("the old browser request settled", () => page.locator("#changes-request").getAttribute("aria-disabled"), null);
  assert.equal(await page.locator("#changes-notice").textContent(), "");
}
