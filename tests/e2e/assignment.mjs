import assert from "node:assert/strict";
import { forest, open } from "./harness.mjs";

const task = `- 첫 줄 🌿 '작업' "말" $(literal) && |
  둘째 줄
a	b
`;

export async function claudeFirstTaskWaitsForReceipt() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.claudeCode = { state: "ready", detail: "2.1.358 (Claude Code)" };
    fake.agentChoices.w0 = "claude-code";
  });
  await p.show(0);
  await page.fill("#terminal-instruction", " /help");
  assert.equal(await page.locator("#terminal-start").isDisabled(), true);
  assert.match(await page.locator("#terminal-task-error").textContent(), /명령/);
  await page.fill("#terminal-instruction", task);
  await p.ok("approval names the selected tool", () => page.locator("#terminal-start").textContent(), "Claude Code에 일 맡기기");
  await page.click("#terminal-start");
  await p.has("SESSION w0");
  const status = () => page.locator("#terminal-status").textContent();
  await p.ok("terminal is running", async () => (await status()).includes("Claude Code 실행 중"));
  assert.doesNotMatch(await status(), /글이 도착했는지|다시 맡길지/);
  await page.evaluate(() => { fake.sessions.w0.taskUnconfirmed = true; });
  await p.ok("unconfirmed receipt points to the terminal", async () => (await status()).includes("글이 도착했는지 아직 확인하지 못했습니다"));
  assert.doesNotMatch(await status(), /다시 맡길지/);
  assert.deepEqual(await page.evaluate(() => fake.assignments.map(({ instruction }) => instruction.text)), [task]);
  assert.equal(await page.evaluate(() => fake.writes.length), 0);
  await page.evaluate(({text}) => {
    fake.sessions.w0.taskUnconfirmed = false;
    fake.assignedWork.w0 = text.trim().split("\n")[0];
    fake.reports[0] = "working";
  }, { text: task });
  await p.look(0);
  await p.ok("resident shows assigned text after receipt", () => page.locator("#robot-task-text").textContent(), task.split("\n")[0]);
  assert.doesNotMatch(await status(), /글이 도착했는지|활동 상태를 확인할 수 없습니다/);
  await page.evaluate(() => { fake.reports[0] = "done"; delete fake.assignedWork.w0; });
  await p.ok("the resident replaces the task with its resting status", () => page.locator("#robot-task-text").textContent(), "응답을 마치고 대기 중");
}

async function create(p, name, text) {
  const { page } = p;
  await page.click("#add-desk");
  await p.ok("confirmed starting point", () => page.locator("#create-submit").isEnabled());
  await page.fill("#create-name", name);
  await page.fill("#create-instruction", text);
}

export async function createWithClaudeFromForest() {
  const p = await open({ names: ["이끼"], viewport: { width: 720, height: 560 } });
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.claudeCode = { state: "ready", detail: "Claude Code" };
    gate("readiness");
  });
  await page.click("#add-desk");
  await page.fill("#create-name", "fern-claude");
  await page.fill("#create-instruction", task);
  await page.evaluate(() => document.querySelector("#create-form").requestSubmit());
  assert.equal(await page.locator("#create-submit").isDisabled(), true);
  assert.equal(await page.evaluate(() => fake.creates.length), 0);
  await page.evaluate(() => fake.release.readiness());
  const tool = page.getByRole("combobox", { name: "세션 도구" });
  await p.ok("both tools available", () => tool.isVisible());
  assert.equal(await tool.inputValue(), "codex");
  await page.focus("#create-name");
  await page.keyboard.press("Tab");
  assert.equal(await p.focus(), "create-agent");
  await page.keyboard.press("Tab");
  assert.equal(await p.focus(), "create-instruction");
  await tool.selectOption("claude-code");
  await page.fill("#create-instruction", "  /help");
  assert.equal(await page.locator("#create-submit").isDisabled(), true);
  assert.match(await page.locator("#create-error").textContent(), /Claude Code/);
  const bang = "! 글의 첫 글자";
  await page.fill("#create-instruction", bang);
  await p.ok("button identifies the approved tool", () => page.locator("#create-submit").textContent(), "자리 만들고 Claude Code에 일 맡기기");
  await p.shot("create-claude-narrow");
  await page.evaluate(() => {
    gate("create");
    const form = document.querySelector("#create-form");
    form.requestSubmit();
    form.requestSubmit();
  });
  await p.ok("one request to Claude", () => page.evaluate(() => fake.assignments.map(({ agent, instruction }) => [agent, instruction.text])), [["claude-code", bang]]);
  assert.match(await page.locator("#create-error").textContent(), /Claude Code/);
  await page.keyboard.press("Escape");
  assert.equal(await tool.isDisabled(), true);
  await page.evaluate(() => fake.release.create());
  await p.ok("Claude resident", () => page.locator('.resident[data-desk="w1"]').count(), 1);
  await p.ok("Claude is named in the notice", async () => (await page.locator("#notice-text").textContent()).includes("Claude Code"));
  assert.equal(await page.evaluate(() => fake.agentChoices["added-w1"]), "claude-code");
  assert.equal(await page.evaluate(() => fake.writes.length + fake.starts.length), 0);
}

export async function createWithTheOnlyReadyTool() {
  const p = await open({ names: ["이끼"] });
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.codex = { state: "missing" };
    fake.readiness.claudeCode = { state: "ready", detail: "Claude Code" };
    fake.attach = null;
  });
  await create(p, "claude-for-later", "");
  assert.equal(await page.locator("#create-agent").isVisible(), false);
  await page.click("#create-submit");
  await p.ok("idle Claude checkout", () => page.locator("#waiting-list [data-desk=w1]").count(), 1);
  assert.equal(await page.evaluate(() => fake.agentChoices["added-w1"]), "claude-code");
  assert.equal(await page.evaluate(() => fake.assignments.length + fake.starts.length), 0);
  await page.locator("#waiting-list [data-desk=w1]").press("Enter");
  await page.click("#robot-open");
  await p.ok("saved Claude choice in panel", () => page.locator("#terminal-agent").inputValue(), "claude-code");
}

export async function createIgnoresReadinessFromAClosedForm() {
  const p = await open({ names: ["이끼"] });
  const { page } = p;
  await page.evaluate(() => gate("readiness"));
  await page.click("#add-desk");
  await p.ok("first readiness check", () => page.evaluate(() => fake.checks_ready), 1);
  await page.click("#create-cancel");
  await page.evaluate(() => {
    window.releaseFirstReadiness = fake.release.readiness;
    delete fake.held.readiness;
    fake.readiness.codex = { state: "missing" };
    fake.readiness.claudeCode = { state: "ready", detail: "Claude Code" };
  });
  await create(p, "second", task);
  await page.evaluate(() => window.releaseFirstReadiness());
  assert.match(await page.locator("#create-submit").textContent(), /Claude Code/);
  await page.click("#create-submit");
  await p.ok("late Codex check did not replace Claude", () => page.evaluate(() => fake.assignments[0]?.agent), "claude-code");
}

export async function createWithClaudeKeepsTheDraftOnFailures() {
  const p = await open({ names: ["이끼"], locale: "en-US" });
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.claudeCode = { state: "ready", detail: "Claude Code" };
    fake.createErrors.push({ code: "branchExists", value: "already-a-branch" }, { code: "worktreePartlyCreated" });
  });
  const tool = page.getByRole("combobox", { name: "Session tool" });
  await create(p, "already-a-branch", task);
  await tool.selectOption("claude-code");
  await page.click("#create-submit");
  await p.ok("Git refusal names Claude", async () => (await page.locator("#create-error").textContent()).includes("Could not add a spot for Claude Code"));
  assert.equal(await tool.inputValue(), "claude-code");
  assert.equal(await page.inputValue("#create-instruction"), task);
  await page.fill("#create-name", "partly-created");
  await page.click("#create-submit");
  await p.ok("uncertain result names Claude", async () => (await page.locator("#create-error").textContent()).includes("Claude Code received the task"));
  assert.equal(await page.locator("#create-submit").isDisabled(), true);
  await page.click("#create-cancel");
  await page.evaluate(() => { fake.createAgentFault = { code: "agentSettings" }; fake.attach = null; });
  await create(p, "choice-not-saved", task);
  await tool.selectOption("claude-code");
  await page.click("#create-submit");
  await p.ok("choice error and recovery path", async () => (await page.locator("#notice-text").textContent()).includes("could not save Claude Code"));
  assert.deepEqual(await page.evaluate(() => fake.taskDrafts.map(({ agent, stage }) => [agent, stage])),
    [["claude-code", "failed"], ["claude-code", "creationUnknown"], ["claude-code", "ready"]]);
  await page.locator("#waiting-list [data-desk=w1]").press("Enter");
  await page.click("#robot-open");
  const sessionTool = page.locator("#terminal-agent");
  await p.ok("choice must be set", () => sessionTool.inputValue(), "");
  await sessionTool.selectOption("codex");
  await p.ok("Codex is ready", () => page.locator("#terminal-start").isVisible());
  assert.equal(await page.locator("#terminal-task-recover").isVisible(), false);
  await sessionTool.selectOption("claude-code");
  await page.click("#terminal-task-recover");
  assert.equal(await page.inputValue("#terminal-instruction"), task);
  assert.equal(await page.evaluate(() => fake.starts.length + fake.writes.length + Object.keys(fake.sessions).length), 0);
}

export async function assignFromForest() {
  const p = await open({ names: ["이끼"], viewport: { width: 720, height: 560 } });
  const { page } = p;
  await create(p, "fern-task", task);
  assert.equal(await page.locator("#create-base").getAttribute("title"), "1".repeat(40));
  assert.equal(await page.locator("#create-dialog").getByLabel("맡길 일 (선택)").inputValue(), task);
  await p.shot("assignment-create-narrow");
  await page.evaluate(() => {
    gate("create");
    const form = document.querySelector("#create-form");
    form.requestSubmit();
    form.requestSubmit();
  });
  await page.waitForFunction(() => fake.assignments.length === 1);
  assert.equal(await page.locator("#create-cancel").isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => fake.assignments.map(({ name, instruction }) => [name, instruction.text])), [["fern-task", task]]);
  await page.evaluate(() => fake.release.create());
  await p.ok("resident arrives", () => page.locator('.resident[data-desk="w1"]').count(), 1);
  assert.equal(await page.locator("#terminal-panel").isVisible(), false);
  await p.ok("assigned first line", () => page.locator("#robot-task-text").textContent(), task.split("\n")[0]);
  assert.equal(await page.locator("#waiting-list [data-desk=w1]").count(), 0);
  assert.equal(await page.evaluate(() => fake.starts.length), 0, "the window did not also start the launched terminal");
  assert.equal(await page.evaluate(() => fake.writes.filter(({ bytes }) => bytes[0] === 45).length), 0);
  await p.shot("assignment-resident-narrow");
}

export async function assignAfterFailedLaunch() {
  const p = await open({ names: ["이끼"] });
  const { page } = p;
  await page.evaluate(() => { fake.taskLaunchError = { code: "codexMissing" }; fake.attach = null; });
  await create(p, "path-remains", task);
  await page.click("#create-submit");
  await p.ok("retained worktree", () => page.locator("#waiting-list [data-desk=w1]").count(), 1);
  assert.match(await page.locator("#notice-text").textContent(), /path-remains/);
  await page.locator("#waiting-list [data-desk=w1]").press("Enter");
  await page.click("#robot-open");
  await page.click("#terminal-task-recover");
  assert.equal(await page.locator("#terminal-instruction").inputValue(), task);
  assert.equal(await page.locator("#terminal-start").textContent(), "새 대화에 일 맡기기");
  const revised = `${task}살펴볼 나무를 한 그루 더 남겨 주세요.`;
  await page.fill("#terminal-instruction", revised);
  await page.evaluate(() => { fake.taskRetryError = { code: "codexMissing" }; });
  await page.click("#terminal-start");
  await p.ok("the edited replacement was saved", () => page.evaluate(() => fake.taskDrafts.map(({ text }) => text)), [revised]);
  assert.equal(await page.evaluate(() => fake.starts.length), 0);
  await p.ok("retry is ready in the same panel", () => page.locator("#terminal-start").isVisible());
  await page.evaluate(() => { fake.taskRetryError = null; });
  await page.click("#terminal-start");
  await p.ok("one start", () => page.evaluate(() => fake.starts.length), 1);
  const assigned = await page.evaluate(() => fake.assignments.map(({ instruction }) => instruction));
  assert.deepEqual(assigned.map((item) => item.text), [task, revised, revised]);
  assert.equal(assigned[1].replaces, assigned[0].id);
  assert.equal(assigned[2].replaces, assigned[1].id, "the retry uses the latest saved task");
  assert.deepEqual(await page.evaluate(() => fake.taskDrafts.map(({ id }) => id)), [assigned[2].id]);
}

export async function assignUnverifiedCheckoutStaysInInformation() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(({ text }) => {
    fake.taskDrafts = [{ id: "interrupted", worktree: "w0", name: "b0", plannedPath: "/x/0", text, stage: "creationUnknown" }];
  }, { text: task });
  await p.show(0);
  await p.ok("start is ready without binding the interrupted task", () => page.locator("#terminal-start").isVisible());
  assert.equal(await page.locator("#terminal-task-recover").isVisible(), false);
  assert.equal(await page.locator("#terminal-instruction").inputValue(), "");
  await page.click("#terminal-close");
  await page.click("#information");
  await page.click("#information-task-details summary");
  assert.equal(await page.getByRole("textbox", { name: "b0" }).inputValue(), task);
  assert.equal(await page.evaluate(() => fake.assignments.length), 0);
}

export async function assignAfterBlankStartPreservesSavedText() {
  const p = await open({ names: ["이끼"] });
  const { page } = p;
  await page.evaluate(() => { fake.taskLaunchError = { code: "codexMissing" }; fake.attach = null; });
  await create(p, "saved-for-later", task);
  await page.click("#create-submit");
  await page.locator("#waiting-list [data-desk=w1]").press("Enter");
  await page.click("#robot-open");
  await page.click("#terminal-task-recover");
  assert.equal(await page.locator("#terminal-instruction").inputValue(), task);
  await page.fill("#terminal-instruction", "");
  await page.click("#terminal-start");
  await p.ok("the blank session started", async () => (await page.locator("#terminal-output").textContent()).includes("SESSION w1"));
  await page.evaluate(() => { fake.sessions.w1.state = "exited"; });
  await p.ok("the blank session has ended", () => page.locator("#terminal-start").isVisible());
  await page.fill("#terminal-instruction", "새 일");
  await page.click("#terminal-start");
  await p.ok("the new task leaves the saved original", () => page.evaluate(() => fake.taskDrafts.map(({ text }) => text)), [task, "새 일"]);
  assert.equal(await page.evaluate(() => fake.assignments.at(-1).instruction.replaces), undefined);
}

export async function assignedResumeChoice() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => { fake.offers.w0 = "ready"; });
  await p.show(0);
  await page.fill("#terminal-instruction", task);
  assert.equal(await page.locator("#terminal-resume").textContent(), "이어서 일 맡기기");
  assert.equal(await page.locator("#terminal-start").textContent(), "새 대화에 일 맡기기");
  assert.equal(await page.evaluate(() => fake.starts.length), 0);
  await page.click("#terminal-resume");
  await p.has("RESUMED w0");
  assert.deepEqual(await page.evaluate(() => fake.assignments.map(({ worktreeId, resume, instruction }) => [worktreeId, resume, instruction.text])),
    [["w0", true, task]]);
}

export async function assignWithoutReceipt() {
  const p = await open({ names: ["이끼"], locale: "en-US", colorScheme: "dark", viewport: { width: 720, height: 560 } });
  const { page } = p;
  await page.evaluate(() => { fake.taskResponseLost = true; });
  await create(p, "check-before-retry", task);
  await page.click("#create-submit");
  await p.ok("tells of lost reply", async () => (await page.locator("#create-error").textContent()).includes("before trying again"));
  assert.equal(await page.locator("#create-instruction").inputValue(), task);
  assert.equal(await page.locator("#create-submit").isDisabled(), true);
  assert.equal(await page.evaluate(() => fake.assignments.length), 1);
  await p.shot("assignment-response-lost-dark");
  await page.click("#create-cancel");
  await page.click("#information");
  await page.click("#information-task-details summary");
  assert.equal(await page.getByRole("textbox", { name: "check-before-retry" }).inputValue(), task);
  await page.getByRole("button", { name: "Delete saved text for check-before-retry" }).click();
  await p.ok("draft removed", () => page.locator("#information-task-drafts li").count(), 0);
  assert.equal(await page.evaluate(() => fake.assignments.length), 1);
}

export async function assignLongAndComposing() {
  const p = await open({ names: ["이끼"] });
  const { page } = p;
  await create(p, "composition", "🍃".repeat(8193));
  assert.equal(await page.locator("#create-submit").isDisabled(), true);
  assert.match(await page.locator("#create-error").textContent(), /32KiB/);
  await page.fill("#create-instruction", "!shell command");
  assert.equal(await page.locator("#create-submit").isDisabled(), true);
  assert.match(await page.locator("#create-error").textContent(), /셸 명령/);
  await page.fill("#create-instruction", task);
  await page.evaluate(() => {
    const input = document.querySelector("#create-instruction");
    input.dispatchEvent(new CompositionEvent("compositionstart", { data: "하" }));
    document.querySelector("#create-form").requestSubmit();
    input.dispatchEvent(new CompositionEvent("compositionend", { data: "할" }));
    document.querySelector("#create-form").requestSubmit();
  });
  assert.equal(await page.evaluate(() => fake.assignments.length), 0);
  await page.click("#create-cancel");
  await create(p, "ordinary", "");
  await page.click("#create-submit");
  await p.ok("blank task took the existing route", () => page.locator("#waiting-list [data-desk=w1]").count(), 1);
  assert.equal(await page.evaluate(() => fake.assignments.length), 0);
}

export async function assignExistingWithoutReceipt() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => { fake.taskResponseLost = true; });
  await p.show(0);
  await page.fill("#terminal-instruction", task);
  await page.click("#terminal-start");
  await p.has("SESSION w0");
  await p.ok("uncertain even after the process reconnects", async () =>
    (await page.locator("#terminal-status").textContent()).includes("도착했는지 확인할 수 없습니다"));
  assert.equal(await page.evaluate(() => fake.assignments.length), 1);
  assert.equal(await page.locator("#terminal-start").isVisible(), false);
  await page.click("#terminal-close");
  await page.click("#information");
  await page.click("#information-task-details summary");
  assert.equal(await page.getByRole("textbox", { name: "이끼" }).inputValue(), task);
  assert.equal(await page.evaluate(() => fake.assignments.length), 1);
}
