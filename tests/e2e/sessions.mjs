// Sessions stay with their own worktree while the user looks and moves elsewhere.
import assert from "node:assert/strict";
import { advanceUntil, forest, open, pauseClock } from "./harness.mjs";

async function idleHasNoAgent(p) {
  await p.ok("idle bubble has no agent", () => p.page.locator("#robot-status").textContent(), "시작 전");
  const desk = p.page.locator('[data-desk=w0]:visible').first();
  for (const attribute of ["title", "aria-label"]) {
    assert.doesNotMatch(await desk.getAttribute(attribute), /Codex|Claude Code/);
  }
}

export async function chooseClaudeForOneWorktree() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.codex = { state: "missing" };
    fake.readiness.claudeCode = { state: "ready", detail: "2.1.42 (Claude Code)" };
    fake.offers.w0 = "ready";
  });
  await p.show(0);
  const chooser = page.locator("#terminal-agent");
  const start = page.locator("#terminal-start");
  await p.ok("default stays Codex", () => chooser.inputValue(), "codex");
  await chooser.selectOption("claude-code");
  await p.ok("Claude launch", () => start.textContent(), "Claude Code 시작");
  await idleHasNoAgent(p);
  assert.equal(await page.locator("#terminal-resume").isVisible(), false);
  assert.equal(await page.locator("#terminal-task").isVisible(), true);
  await page.click("#terminal-close");
  await p.show(0);
  await p.ok("saved choice", () => chooser.inputValue(), "claude-code");
  await p.show(1);
  await p.ok("other worktree", () => chooser.inputValue(), "codex");
  await p.show(0);
  await p.ok("choice restored", () => chooser.inputValue(), "claude-code");
  await idleHasNoAgent(p);
  await start.click();
  await p.has("SESSION w0");
  await p.ok("honest panel status", () => page.locator("#terminal-status").textContent(), "Claude Code 실행 중 · 활동 상태를 확인할 수 없습니다.");
  assert.equal(await page.evaluate(() => fake.assignments.length), 0);
  await p.look(0);
  await p.ok("running bubble names Claude", () => page.locator("#robot-status").textContent(), "Claude Code · 프로세스 실행 중");
  await p.ok("honest resident status", () => page.locator("#robot-task-text").textContent(), "활동 상태를 확인할 수 없습니다.");
  assert.equal(await page.locator("#robot-task-label").textContent(), "");
  await p.run(1);
  await p.wait(1, "question", 20);
  await p.ok("Codex waits while Claude has no signal", p.count, "확인 필요 1");
  assert.equal((await p.see(0)).mark, undefined);
  assert.equal((await p.see(1)).mark, "답변 필요");
  await p.ok("Claude stands without working or resting", async () => {
    const pose = await p.see(0);
    return pose.out && !pose.log;
  });
}

export async function claudeActivityShowsConfirmedStates() {
  const p = await forest({ controlledTime: true });
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.claudeCode = { state: "ready", detail: "2.1.358 (Claude Code)" };
    fake.agentChoices.w0 = "claude-code";
  });
  await p.show(0);
  await page.locator("#terminal-start").click();
  await p.has("SESSION w0");
  await pauseClock(page);
  const text = () => page.locator("#terminal-status").textContent();
  const step = async (report, kind, expected) => {
    await p.set(0, report);
    await p.wait(0, kind, 0, false, true);
    await advanceUntil(page, async () => (await text()) === expected, 2500, expected);
  };
  await step("working", null, "Claude Code · 다음 단계 진행 중");
  await step("working", "permission", "Claude Code · 승인을 기다리는 중");
  await step("working", "question", "Claude Code · 답변을 기다리는 중");
  await step(null, "confirmation", "Claude Code · 사용자 확인을 기다리는 중");
  assert.equal(await p.count(), "확인 필요 1");
  await step("done", null, "Claude Code · 응답을 마치고 대기 중");
  assert.equal(await p.count(), null);
  await page.evaluate(() => chooseLanguage("en"));
  assert.equal(await text(), "Claude Code · Finished answering");
  await page.evaluate(() => chooseLanguage("ko"));
  await step(null, null, "Claude Code 실행 중 · 활동 상태를 확인할 수 없습니다.");
}

export async function claudeResumeNeedsAnExplicitChoice() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.claudeCode = { state: "ready", detail: "2.1.358 (Claude Code)" };
    fake.agentChoices.w0 = "claude-code";
    fake.claudeOffers.w0 = "ready";
  });
  await p.show(0);
  const resume = page.locator("#terminal-resume");
  const start = page.locator("#terminal-start");
  const status = () => page.locator("#terminal-status").textContent();
  await p.ok("new or resume", () => start.textContent(), "새로 시작");
  assert.equal(await resume.isVisible(), true);
  await p.ok("offer names the last saved copy", async () => (await status()).includes("Mossband가 마지막으로 저장한"));
  assert.deepEqual(await page.evaluate(() => fake.starts), []);
  await page.evaluate(() => { fake.failsToResume = true; });
  await resume.click();
  await p.has("No conversation found");
  await p.ok("resume failure", async () => /Claude Code가 알린 이유/.test(await status()));
  assert.deepEqual(await page.evaluate(() => fake.starts.map(start => start.resume)), [true]);
  await page.evaluate(() => { fake.failsToResume = false; });
  await resume.click();
  await p.has("RESUMED w0");
  assert.deepEqual(await page.evaluate(() => fake.starts.map(start => start.resume)), [true, true]);
  assert.equal(await page.locator("#terminal-task").isVisible(), false);
}

export async function claudeResumeExplainsAnUnwrittenConversation() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => {
    fake.readiness.claudeCode = { state: "ready", detail: "2.1.358 (Claude Code)" };
    fake.agentChoices.w0 = "claude-code";
    fake.claudeOffers.w0 = "unwritten";
  });
  await p.show(0);
  const status = () => page.locator("#terminal-status").textContent();
  await p.ok("failed save offers retry instructions", async () => (await status()).includes("최신 대화 ID를 저장하지 못했습니다"));
  assert.equal(await page.locator("#terminal-resume").isVisible(), false);
  assert.equal(await page.locator("#terminal-start").textContent(), "새로 시작");
  await page.evaluate(() => { fake.claudeOffers.w0 = "ready"; });
  await page.click("#terminal-close");
  await p.show(0);
  await page.evaluate(() => chooseLanguage("en"));
  await p.ok("reopen offers the verified saved copy", async () => (await status()).includes("last Claude Code conversation Mossband saved"));
  assert.equal(await page.locator("#terminal-resume").isVisible(), true);
}

export async function sessionAgentSettingsNeedAChoice() {
  const p = await forest();
  const { page } = p;
  await page.evaluate(() => {
    fake.agentChoices.w0 = null;
    fake.agentChoiceError = { code: "agentSettings" };
  });
  await p.show(0);
  await p.ok("storage fault", () => page.locator("#terminal-status").textContent(), "워크스페이스의 세션 도구 설정을 읽거나 저장할 수 없습니다. 다시 확인해 주세요.");
  await idleHasNoAgent(p);
  assert.equal(await page.locator("#terminal-start").isVisible(), false);
  await page.evaluate(() => { fake.agentChoiceError = null; });
  await page.click("#terminal-check");
  await p.ok("unknown agent prompts for a choice", () => page.locator("#terminal-agent").inputValue(), "");
  await idleHasNoAgent(p);
  assert.equal(await page.locator("#terminal-start").isVisible(), false);
  await page.locator("#terminal-agent").selectOption("codex");
  await p.ok("explicit recovery", () => page.locator("#terminal-start").isVisible());
  assert.deepEqual(await p.starts(), []);
}

export async function sessionAgentSelectorFitsThePanel() {
  const p = await forest();
  const { page } = p;
  await page.setViewportSize({ width: 720, height: 560 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => { fake.readiness.claudeCode = { state: "ready", detail: "2.1.42 (Claude Code)" }; });
  await p.show(0);
  const chooser = page.locator("#terminal-panel").getByLabel("세션 도구");
  await chooser.selectOption("claude-code");
  await p.ok("ready after choice", () => page.locator("#terminal-start").isVisible());
  const style = await page.evaluate(() => {
    const select = document.querySelector("#terminal-agent");
    const button = document.querySelector("#terminal-start");
    const label = document.querySelector("#terminal-agent-choice");
    const box = select.getBoundingClientRect();
    const panel = document.querySelector("#terminal-panel").getBoundingClientRect();
    const sizes = [select, button, label].map((node) => getComputedStyle(node).fontSize);
    return {
      sizes, palette: [select, button].map((node) => getComputedStyle(node).backgroundColor),
      minimums: [select, button].map((node) => getComputedStyle(node).minHeight),
      inside: box.left >= panel.left && box.right <= panel.right,
    };
  });
  assert.deepEqual(style.sizes, Array(3).fill(style.sizes[1]));
  assert.equal(style.palette[0], style.palette[1]);
  assert.equal(style.minimums[0], style.minimums[1]);
  assert(style.inside);
  const media = await page.context().newCDPSession(page);
  await media.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: "dark" },
    { name: "prefers-contrast", value: "more" },
  ] });
  await chooser.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert(await chooser.evaluate((node) => node.matches(":focus-visible")));
  assert.equal(await chooser.evaluate((node) => getComputedStyle(node).borderColor), "rgb(255, 255, 255)");
  assert.equal(await chooser.evaluate((node) => getComputedStyle(node).outlineColor), "rgb(246, 207, 146)");
}

export async function sessionClaudeActivityFitsTheShortBubble() {
  const { page, ok } = await open({
    names: ["load-test-1", "Main"], states: ["idle", "idle"], project: "Fixture",
    viewport: { width: 720, height: 528 },
  });
  await page.evaluate(() => {
    fake.attach = null;
    fake.agentChoices.w0 = "claude-code";
    chooseLanguage("en");
  });
  await page.locator('#waiting-list [data-desk=w0]').click();
  await page.click("#robot-open");
  await page.getByRole("button", { name: "Start Claude Code" }).click();
  const layout = () => page.evaluate(() => {
    const details = document.querySelector("#robot-details").getBoundingClientRect();
    const task = document.querySelector("#robot-task-text");
    const box = task.getBoundingClientRect();
    const short = document.querySelector("#robot-bubble").hasAttribute("data-short");
    const complete = box.height > 0 && box.top >= details.top && box.bottom <= details.bottom + 1;
    return { short, text: task.textContent, complete };
  });
  await ok("short bubble shows the complete Claude activity line", layout,
    { short: true, text: "Activity status is unavailable.", complete: true });
}

export async function sessionBrowse() {
  const p = await forest();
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
  const p = await forest();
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
  const p = await forest();
  const { page } = p;
  await p.run(0);
  await p.type("primary");
  await p.run(1);
  await p.show(0);
  await page.evaluate(() => gate("attach w1"));
  await p.show(1);
  await p.ok("checking", async () => (await page.locator("#terminal-status").textContent()), "폴더 확인 중…");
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
  const p = await forest();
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
  const p = await forest();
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

// The tab and process identities survive switching, including two agents using the same tool.
export async function sessionsShareOnePlace() {
  const p = await forest({ reducedMotion: "reduce", viewport: { width: 1200, height: 840 } });
  const { page } = p;
  await p.run(0);
  await p.type("first input");
  await page.locator("#session-add").click();
  await p.ok("shared file notice", () => page.locator("#session-shared").isVisible());
  await page.locator("#session-add-task").fill("Review the new change");
  await page.locator("#session-add-tool").selectOption("codex");
  await p.has("SESSION w0.1");
  // Choosing the same tool again must be a change, or the app hears nothing.
  assert.equal(await page.locator("#session-add-tool").inputValue(), "");
  await p.type("second input");
  await p.ok("two tabs with the same tool", () => page.locator("#session-tabs [role=tab]").count(), 2);
  const tab = (index) => page.locator("#session-tabs [role=tab]").nth(index);
  if (process.env.MOSSBAND_CAPTURE_SESSION_TABS) await p.shot("session-tabs-ko");
  assert.match(await tab(1).textContent(), /Codex.*Review the new change/);
  await tab(1).focus();
  await page.keyboard.press("ArrowLeft");
  await p.ok("first tab selected", () => tab(0).getAttribute("aria-selected"), "true");
  await p.has("ECHO first input");
  assert.doesNotMatch(await p.output(), /second input/);
  await page.keyboard.press("ArrowRight");
  await p.has("ECHO second input");
  assert.doesNotMatch(await p.output(), /first input/);

  await page.evaluate(() => chooseLanguage("en"));
  await p.ok("English controls", () => page.locator("#session-add").getAttribute("aria-label"), "Add session");
  await page.locator("#session-add").click();
  assert.equal(await page.locator("#session-shared").isVisible(), false);
  await page.locator("#session-add-tool").selectOption("shell");
  await p.has("SESSION w0.2");
  assert.match(await tab(2).textContent(), /Terminal/);
  await p.ok("all three running sessions are counted", async () => (await page.locator("#counts").textContent()).includes("3 sessions"));
  assert.equal(await page.locator("#terminal-task").isVisible(), false);
  if (process.env.MOSSBAND_CAPTURE_SESSION_TABS) await p.shot("session-tabs-en");

  const confirmation = page.locator("#session-end-dialog");
  await tab(1).click();
  await p.has("ECHO second input");
  await page.locator("#session-end").click();
  await p.ok("running tab asks before closing", () => confirmation.isVisible());
  await page.keyboard.press("Escape");
  await p.ok("cancel keeps the tab", () => page.locator("#session-end").isEnabled());
  assert.equal(await tab(1).getAttribute("aria-selected"), "true");
  await page.evaluate(() => {
    gate("read w0.1");
    fake.sessions["w0.1"].queue.push("CLOSED TAB OUTPUT");
  });
  await p.ok("the closing tab has an output reply in flight", () => page.evaluate(() =>
    !fake.sessions["w0.1"].queue.length));
  await page.locator("#session-end").click();
  await confirmation.getByRole("button", { name: "End session", exact: true }).click();
  await p.ok("closed only the second Codex tab", () => page.locator("#session-tabs [role=tab]").count(), 2);
  await page.evaluate(() => {
    fake.release["read w0.1"]();
    fake.sessions.w0.queue.push("FIRST TAB AFTER CLOSE");
  });
  await p.has("FIRST TAB AFTER CLOSE");
  await p.has("ECHO first input");
  assert.doesNotMatch(await p.output(), /CLOSED TAB OUTPUT/);
  const running = await page.evaluate(() => Object.keys(fake.sessions).sort());
  assert.deepEqual(running, ["w0", "w0.2"]);
  await page.locator("#session-add").click();
  await page.locator("#session-add-tool").selectOption("w0.1");
  await p.ok("saved conversation can resume", () => page.locator("#terminal-resume").isVisible());
  await page.locator("#terminal-resume").click();
  await p.has("RESUMED w0.1");
  assert.doesNotMatch(await p.output(), /CLOSED TAB OUTPUT/);
  const tasks = await page.evaluate(() => fake.assignments.map(({ worktreeId, instruction }) => [worktreeId, instruction.text]));
  assert.deepEqual(tasks, [["w0.1", "Review the new change"]]);
}

export async function sessionsResumeAfterRestart() {
  const p = await forest({ reducedMotion: "reduce" });
  const { page } = p;
  // Disk records as seen by a fresh app with no PTYs.
  await page.evaluate(() => {
    fake.slots = {
      "w0.1": { key: "w0.1", checkout: "w0.1", agent: "codex" },
      "w0.2": { key: "w0.2", checkout: "w0.2", agent: "claude-code" },
    };
    fake.agentChoices["w0.1"] = "codex";
    fake.agentChoices["w0.2"] = "claude-code";
    fake.offers = { w0: "ready", "w0.1": "ready" };
    fake.claudeOffers["w0.2"] = "ready";
  });
  await p.show(0);
  const tabs = page.locator("#session-tabs [role=tab]");
  await p.ok("the original and two saved tabs", () => tabs.count(), 3);
  for (const [index, key] of ["w0", "w0.1", "w0.2"].entries()) {
    await tabs.nth(index).click();
    await p.ok("resume is available for " + key, () => page.locator("#terminal-resume").isVisible());
    await page.locator("#terminal-resume").click();
    await p.has("RESUMED " + key);
  }
  assert.deepEqual(await page.evaluate(() => fake.starts.map(({ worktreeId, resume }) => [worktreeId, resume])),
    [["w0", true], ["w0.1", true], ["w0.2", true]]);
}

export async function closedTabsStayClosedAfterReload() {
  const p = await forest({
    reducedMotion: "reduce",
    states: Array(12).fill("idle"),
    initPage: () => {
      fake.saveSlots = () => localStorage.setItem("test-session-slots", JSON.stringify({
        slots: fake.slots, offers: fake.offers, agentChoices: fake.agentChoices,
      }));
      const saved = localStorage.getItem("test-session-slots");
      if (saved) Object.assign(fake, JSON.parse(saved));
      fake.states.fill("idle");
      fake.attach = null;
    },
  });
  const { page } = p;
  await p.run(0);
  const tabs = page.locator("#session-tabs [role=tab]");
  const picker = page.locator("#session-add-tool");
  const end = page.locator("#session-end");
  const modal = page.locator("#session-end-dialog");
  const doClose = async () => {
    await end.click();
    await modal.locator('button[value=end]').click();
  };

  await page.evaluate(() => { fake.closeError = { code: "storage" }; });
  await doClose();
  await p.ok("failed write leaves the original tab enabled", () => end.isEnabled());
  await page.locator("#terminal-output .xterm-helper-textarea").focus();
  await p.type("still running");
  await page.evaluate(() => { fake.closeError = null; });
  await doClose();
  await p.ok("the normal start screen returns", () => page.locator("#terminal-start").isVisible());
  await page.locator("#session-add").click();
  await picker.selectOption("shell");
  await p.has("SESSION w0.1");
  await doClose();
  await p.ok("the terminal tab disappears", () => tabs.count(), 0);

  await page.reload({ waitUntil: "commit" });
  await p.show(0);
  await p.ok("normal start after reload", () => page.locator("#terminal-start").isVisible());
  assert.equal(await tabs.count(), 0);
  assert.equal(await page.locator("#terminal-resume").isVisible(), false);
  await page.locator("#session-add").click();
  await p.ok("closed agent available", () => picker.locator('option[value=w0]').count(), 1);
  assert.equal(await picker.locator('option[value="w0.1"]').count(), 0);
  await picker.selectOption("w0");
  await p.ok("the saved thread is available", () => page.locator("#terminal-resume").isVisible());
  await page.locator("#terminal-resume").click();
  await p.has("RESUMED w0");
}

// A closed conversation that is opened again has the same ID as before.
export async function sessionForgetsName() {
  const p = await forest({ reducedMotion: "reduce" });
  const { page } = p;
  await p.run(0);
  const tab = page.locator("#session-tab-0");
  const heading = () => tab.locator("span").textContent();
  await tab.waitFor();
  const automatic = await heading();
  await tab.dblclick();
  await page.locator("#session-tabs input").fill("Fix login");
  await page.keyboard.press("Enter");
  await p.ok("named", heading, "Fix login");
  await page.locator("#session-end").click();
  await page.locator('#session-end-dialog button[value="end"]').click();
  await p.ok("the tab is gone", () => page.locator("#terminal-start").isVisible());
  await page.locator("#session-add").click();
  await page.locator("#session-add-tool").selectOption("w0");
  await p.ok("the tab is back without the old name", heading, automatic);
  assert.equal(await page.evaluate(() => localStorage.getItem("mossband-session-names")), "{}");
}
