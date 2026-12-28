// Both languages: what is said, what a change keeps, and whether it fits.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";
import { sentences } from "../../src/text.ts";

const sizes = [[720, 560], [840, 600], [1280, 840], [1728, 1117]];
const english = { locale: "en-US", project: "garden", names: ["moss", "wheel", "ford", "fern", "rock", "creek", "needle", "cap", "mist", "acorn", "dock", "dew"] };

async function start(options) {
  const p = await open({ reducedMotion: "reduce", ...options });
  const { page } = p;
  p.choose = (choice) => page.evaluate((choice) => chooseLanguage(choice), choice);
  p.text = (selector) => page.locator(selector).textContent();
  // Whatever anybody can see or hear of the page, except what a terminal printed.
  p.hangul = () => page.evaluate(() => {
    const found = [];
    const check = (text) => { if (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/.test(text ?? "")) found.push(text.trim()); };
    for (const one of document.body.querySelectorAll("*")) {
      if (one.closest(".terminal-screen") && !one.matches("textarea")) continue;
      for (const { name, value } of one.attributes) if (/^(aria-|title$|placeholder$|data-waiting$|alt$)/.test(name)) check(value);
      for (const node of one.childNodes) if (node.nodeType === Node.TEXT_NODE) check(node.data);
      if (one.matches("input, textarea")) check(one.value);
    }
    return found;
  });
  return p;
}

// The core of a day in English: the first run, a session, an answer, a file, a worktree, a project and quitting.
export async function languageEnglishFirstRun() {
  const p = await start({ first: true, ...english });
  const { page } = p;
  await p.ok("ready", () => p.text("#setup-summary"), "All set. Add a Git project and its worktrees appear in the forest.");
  assert.equal(await page.evaluate(() => document.documentElement.lang), "en");
  assert.deepEqual(await p.hangul(), []);
  await page.evaluate(() => { fake.readiness = { git: { state: "missing" }, codex: { state: "broken", detail: { code: "toolTimeout" } } }; });
  await page.click("#setup-check");
  await p.ok("needs Git", () => p.text("#setup-summary"), "Set up Git first. Then you can add a project.");
  assert((await p.text("#setup-codex .setup-text")).endsWith("(It did not answer in time.)"));
  assert.deepEqual(await p.hangul(), []);
  await p.shot("english-setup");
  await page.click("#setup-register");
  await p.ok("the forest", () => p.text("#counts"), "1 project · 12 worktrees · 12 sessions");
  await p.ok("told", () => p.text("#notice-text"), "Git project added.");
  assert.deepEqual(await p.hangul(), []);
}

export async function languageEnglishDay() {
  const p = await start(english);
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.states[1] = "idle"; fake.reports[2] = "done"; fake.sessions.w0 = { id: 20, state: "running", queue: ["한글 출력"], input: "" }; });
  await p.wait(0, "permission", 61);
  await page.click("#refresh");
  await p.ok("called", p.count, "Needs you · 1");
  await p.ok("the row", p.rows, ["mossWaiting for approval · 1 min"]);
  await p.ok("the sign", () => page.locator(".worksite[data-desk=w0]").getAttribute("aria-label"),
    "moss, b0, Codex, Process running, Needs approval, select spot");
  await page.locator(".worksite[data-desk=w0]").click();
  await p.ok("the bubble", () => p.text("#robot-task"), "Needs you · 1 minWaiting for approval");
  assert.deepEqual(await p.hangul(), []);
  await page.click("#robot-open");
  await p.ok("the session", () => p.text("#terminal-status"), "Codex process running · The session goes on when you close this panel.");
  // What a program prints stays as it is.
  await p.ok("printed", async () => (await p.text("#terminal-output")).includes("한글 출력"));
  assert.equal(await page.locator("#terminal-output textarea").getAttribute("aria-label"), "Terminal input");
  await page.click("#terminal-files");
  await page.locator(".editor-entry", { hasText: "readme.txt" }).click();
  await p.ok("the file", () => page.locator(".cm-content").getAttribute("aria-label"), "Code editor");
  await page.locator(".cm-content").click();
  await page.keyboard.type("more ");
  await p.ok("unsaved", () => p.text("#editor-status"), "You have unsaved changes.");
  assert.deepEqual(await p.hangul(), []);
  await p.shot("english-editor");
  await page.evaluate(() => { fake.versions.w0 = "9"; });
  await page.click("#editor-save");
  await p.ok("conflict", () => p.text("#editor-alert-text"), "The file on disk has changed. Your open buffer is kept.");
  await page.click("#editor-close");
  await p.ok("asked", () => p.text("#editor-prompt-text"), "readme.txt · Before closing the editor");
  assert.deepEqual(await p.hangul(), []);
  await page.click("#editor-discard");
  await page.evaluate(() => { fake.createErrors = [{ code: "worktreeExists" }]; });
  await page.click("#terminal-create");
  await p.ok("the base", () => p.text("#create-base"), "From commit 111111111111 on b0 in moss");
  assert.equal(await page.locator("#create-base").getAttribute("title"), "1".repeat(40));
  await page.fill("#create-name", "b0");
  await page.click("#create-submit");
  await p.ok("refused", () => p.text("#create-error"), "A worktree with this name already exists. Refresh the list or use another name.");
  await page.click("#create-cancel");
  await page.evaluate(() => { fake.blocked = { code: "sessionsRunning", value: "2" }; });
  await page.click("#projects");
  await page.click("[aria-label='Remove garden']");
  await p.ok("blocked", async () => (await p.text("#unregister-text")).startsWith("This project has 2 running sessions, so it cannot be removed."));
  assert.deepEqual(await p.hangul(), []);
  await page.click("#unregister-stay");
  await page.click("#projects-close");
  await page.evaluate(() => { fake.ending = [{ id: 1, state: "running", waiting: false }, { id: 2, state: "running", waiting: true }]; requestClose(); });
  await p.ok("quit", () => p.text("#quit-text"),
    "1 resident has a session running. 1 resident is waiting for you.\nQuitting ends all 2 sessions. Saved files stay as they are.");
  assert.deepEqual(await p.hangul(), []);
}

// Both languages come from what macOS is set to, and any other language gets English.
export async function languageOfMacOS() {
  for (const [locale, language, title] of [["ko-KR", "ko", "숲 마을"], ["en-GB", "en", "Forest village"], ["ja-JP", "en", "Forest village"]]) {
    const p = await start({ ...english, locale });
    assert.deepEqual([await p.text(".office h2"), await p.page.evaluate(() => document.documentElement.lang)], [title, language], locale);
    // The menu bar speaks it as well, and shows that nobody has chosen.
    const [menu] = await p.page.evaluate(() => fake.menus);
    assert.equal(menu.choice, "system");
    assert.deepEqual(menu.words, sentences[language].menu);
    await p.page.context().close();
  }
}

// A change keeps the session, what is typed into it, unsaved text, its undo steps and the focus.
export async function languageKeepsWork() {
  const p = await start(english);
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.sessions.w0 = { id: 20, state: "running", queue: ["PTY w0"], input: "" }; });
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await p.ok("printed", async () => (await p.text("#terminal-output")).includes("PTY w0"));
  await p.ok("in the terminal", () => page.evaluate(() => !!document.activeElement.closest(".terminal-screen")));
  await page.keyboard.type("one");
  const same = await page.evaluateHandle(() => ({ screen: document.querySelector(".terminal-screen"), focus: document.activeElement }));
  const kept = () => page.evaluate(({ screen, focus }) => screen === document.querySelector(".terminal-screen") && focus === document.activeElement, same);
  await p.choose("ko");
  await p.ok("Korean", () => p.text("#terminal-status"), sentences.ko.codexRunning);
  assert.equal(await kept(), true);
  assert.equal(await page.locator("#terminal-output textarea").getAttribute("aria-label"), "터미널 입력");
  assert.equal(await page.locator(".worksite[data-desk=w0]").getAttribute("aria-label"), "moss, b0, Codex, 프로세스 실행 중, 숲 자리 선택");
  await page.keyboard.type("two");
  await p.ok("one line", () => page.evaluate(() => fake.sessions.w0.input), "onetwo");
  assert.deepEqual(await page.evaluate(() => [fake.starts.length, new Set(fake.writes.map(({ id }) => id)).size]), [0, 1]);

  await page.click("#terminal-files");
  await page.locator(".editor-entry", { hasText: "readme.txt" }).click();
  await p.ok("opened", () => page.locator(".cm-content").isVisible());
  await page.locator(".cm-line").first().click();
  await page.keyboard.press("Home");
  await page.keyboard.type("draft ");
  const code = await page.evaluateHandle(() => ({ view: document.querySelector(".cm-content"), focus: document.activeElement, at: getSelection().focusOffset }));
  await p.choose("en");
  await p.ok("English", () => p.text("#editor-status"), "You have unsaved changes.");
  assert.equal(await page.locator(".cm-content").getAttribute("aria-label"), "Code editor");
  assert.equal(await page.evaluate(({ view, focus, at }) =>
    view === document.querySelector(".cm-content") && focus === document.activeElement && at === getSelection().focusOffset, code), true);
  await page.keyboard.type("more ");
  assert.equal(await page.locator(".cm-line").first().textContent(), "draft more hello");
  assert.deepEqual(await page.evaluate(() => fake.saved), []);
  // The list is written again, and the focus stays on its file.
  await page.locator(".editor-entry").focus();
  await p.choose("ko");
  await p.ok("the list in Korean", () => p.text("#editor-folder"), "워크트리 루트");
  assert.equal(await page.evaluate(() => document.activeElement.className), "editor-entry file");
  // A question that is open changes too, and keeps its answer.
  await page.click("#editor-close");
  await p.ok("asked", () => p.text("#editor-prompt-text"), "readme.txt · 편집기 닫기");
  await p.choose("en");
  await p.ok("asked in English", () => p.text("#editor-prompt-text"), "readme.txt · Before closing the editor");
  assert.deepEqual(await p.hangul(), []);
  await page.click("#editor-prompt-save");
  await p.ok("saved", () => page.evaluate(() => fake.saved), ["draft more hello\n"]);
}

// Everything that is on the screen when the language changes is said in the new one, and nothing of it is news.
export async function languageChangesAll() {
  const p = await start(english);
  const { page } = p;
  await page.evaluate(() => {
    fake.states[1] = "idle"; fake.reports[2] = "done"; fake.reports[3] = "edit";
    fake.warnings = [{ project: "garden", worktree: "old", fault: { code: "worktreeMissing" } }];
    fake.more = [{ id: "p1", name: "yard", path: "/yard", problem: { code: "repositoryMissing" }, blocked: null }];
  });
  await p.wait(0, "question", 3700);
  await page.click("#refresh");
  await p.ok("warned", () => p.page.locator("#notice").isVisible());
  await page.locator(".worksite[data-desk=w3]").click();
  await p.ok("called", p.count, "Needs you · 1");
  await page.waitForTimeout(300);
  await page.evaluate(() => { window.said = 0; new MutationObserver((all) => { said += all.filter(({ addedNodes }) => addedNodes.length).length; }).observe(document.querySelector("#announcements"), { childList: true }); });
  const lines = () => page.evaluate(() => {
    const texts = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) if (walk.currentNode.data.trim() && !walk.currentNode.parentElement.closest("#announcements, script, .terminal-screen")) texts.push(walk.currentNode.data.trim());
    for (const one of document.body.querySelectorAll("*")) for (const name of ["aria-label", "title", "placeholder", "data-waiting"]) if (one.getAttribute(name)) texts.push(one.getAttribute(name));
    return texts;
  });
  const before = await lines();
  await p.choose("ko");
  await p.ok("Korean", () => p.text("#counts"), "프로젝트 2개 · 워크트리 12개 · 연결 세션 11개");
  assert.equal(await p.count(), "확인 필요 1");
  assert.equal(await p.text("#waiting-title"), "시작 전 1");
  assert.equal(await p.text("#robot-task-text"), "파일 수정 중");
  assert((await p.text("#notice-text")).startsWith("garden / old · 워크트리 폴더가 없습니다."));
  await p.choose("en");
  await p.ok("English again", () => p.text("#counts"), "2 projects · 12 worktrees · 11 sessions");
  assert.deepEqual(await p.hangul(), []);
  assert.deepEqual(await lines(), before);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => said), 0, "news");
}

// A removal that is on its way: its question is in the new language as a whole.
export async function languageWhileRemoving() {
  const p = await start(english);
  const { page } = p;
  await page.click("#projects");
  await page.click("[aria-label='Remove garden']");
  await page.evaluate(() => { gate("unregister"); });
  await page.click("#unregister-agree");
  await p.choose("ko");
  await p.ok("the title", () => p.text("#unregister-title"), sentences.ko.unregisterTitle);
  assert.equal(await p.text("#unregister-text"), sentences.ko.unregisterText);
  await page.evaluate(() => fake.release.unregister());
}

// How to go on is said once, also when the error itself says it.
export async function languageOfFailedRefresh() {
  const p = await start(english);
  const { page } = p;
  for (const [code, said] of [["storage", `${sentences.en.faults.storage} ${sentences.en.tryRefresh}`], ["noAnswer", sentences.en.faults.noAnswer], ["projectsNewer", sentences.en.faults.projectsNewer]]) {
    await page.evaluate((code) => { fake.lost = { code }; }, code);
    await page.click("#refresh");
    await p.ok(code, () => p.text("#notice-text"), said);
  }
}

// The choice is there again after the next start, and following macOS can be chosen again.
export async function languageStays() {
  const p = await start(english);
  const { page } = p;
  await p.choose("ko");
  await p.ok("Korean", () => p.text(".office h2"), "숲 마을");
  await page.reload();
  await p.ok("still Korean", () => p.text(".office h2"), "숲 마을");
  await p.ok("told the menu", () => page.evaluate(() => fake.menus.at(-1)?.choice), "ko");
  await p.choose("system");
  await p.ok("as macOS", () => p.text(".office h2"), "Forest village");
  // Choosing it once more changes nothing here, but macOS has moved the check mark.
  const menus = await page.evaluate(() => fake.menus.length);
  await p.choose("system");
  await p.ok("the check mark", () => page.evaluate(() => fake.menus.length), menus + 1);
  await page.reload();
  await p.ok("after a start", () => p.text(".office h2"), "Forest village");
}

// What is cut off, covered or outside of the window. `within` limits it to the open dialog.
const misfits = (page, within = "body") => page.evaluate((within) => {
  const root = [...document.querySelectorAll(within)].at(-1);
  const found = [];
  const name = (one) => `${one.id || one.className || one.tagName} "${one.textContent.trim().slice(0, 30)}"`;
  const seen = (one) => one.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !one.closest(".visually-hidden, #placards, .xterm, .cm-editor");
  const controls = [...root.querySelectorAll("button, select, input, a")].filter(seen);
  const scrolled = (one) => one.closest("#waiting-list, #desk-list, #projects-list, #editor-list, #attention-list, #notice, #setup");
  for (const one of controls) {
    const box = one.getBoundingClientRect();
    if (one.scrollWidth > one.clientWidth + 1 && !one.matches("select, input") && getComputedStyle(one).textOverflow !== "ellipsis" && !one.closest("#editor-list")) found.push(`cut: ${name(one)}`);
    const card = one.closest(".robot-card, dialog, .setup, .notice");
    if (card) {
      const edge = card.getBoundingClientRect();
      const { paddingLeft, paddingRight } = getComputedStyle(card);
      if (box.left < edge.left + parseFloat(paddingLeft) - 0.5 || box.right > edge.right - parseFloat(paddingRight) + 0.5) found.push(`past its card: ${name(one)}`);
    }
    if (scrolled(one)) continue;
    if (box.left < -0.5 || box.top < -0.5 || box.right > innerWidth + 0.5 || box.bottom > innerHeight + 0.5) { found.push(`outside: ${name(one)}`); continue; }
    for (const y of [box.top + 2, box.top + box.height / 2, box.bottom - 2]) {
      const over = document.elementFromPoint(box.left + box.width / 2, y);
      if (over && !one.contains(over) && !over.contains(one)) found.push(`covered: ${name(one)} by ${name(over)}`);
    }
  }
  // No sentence is cut short or runs out of the window. Names that somebody chose may be.
  for (const one of [...root.querySelectorAll("[data-t], #connection, #counts, #robot-task-text, #robot-task-label, #robot-status, #terminal-status, #waiting-title, #legend span")].filter(seen)) {
    if (scrolled(one)) continue;
    if (getComputedStyle(one).textOverflow === "ellipsis" && one.scrollWidth > one.clientWidth) found.push(`shortened: ${name(one)}`);
    const { left, right, top, bottom } = box(one);
    const bar = one.closest(".topbar")?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
    if (left < -0.5 || right > innerWidth + 0.5 || top < bar.top - 0.5 || bottom > bar.bottom + 0.5) found.push(`runs out: ${name(one)}`);
  }
  // Text beside text: neighbors in one row or column never share a place.
  const texts = [...root.querySelectorAll("h1, h2, h3, p, span, button, select, input, label, code")].filter((one) => seen(one) && !scrolled(one) &&
    (one.matches("button, select, input") || [...one.childNodes].some((node) => node.nodeType === 3 && node.data.trim())));
  function box(one) {
    if (one.matches("button, select, input")) return one.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(one);
    const raw = range.getBoundingClientRect();
    const own = one.getBoundingClientRect();
    const text = getComputedStyle(one).overflow === "visible" ? raw : own;
    const scrollport = one.closest("#robot-details");
    const details = scrollport && getComputedStyle(scrollport).overflowY === "auto" ? scrollport.getBoundingClientRect() : null;
    return { left: text.left, right: text.right, top: Math.max(text.top, details?.top ?? text.top),
      bottom: Math.min(text.bottom, details?.bottom ?? text.bottom) };
  }
  const floating = (one) => one.closest("#robot-bubble, #attention, #waiting, #setup, #empty, dialog, #terminal-panel") ?? null;
  texts.forEach((a, index) => {
    for (const b of texts.slice(index + 1)) {
      if (a.contains(b) || b.contains(a) || floating(a) !== floating(b)) continue;
      const [x, y] = [box(a), box(b)];
      if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1.5 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 3) found.push(`overlap: ${name(a)} and ${name(b)}`);
    }
  });
  if (document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight) found.push("the page scrolls");
  return found;
}, within);

// Forty percent more of every sentence: what a longer language or a later wording would need.
const stretch = (page) => page.evaluate(() => {
  const longer = () => { for (const one of document.querySelectorAll("[data-t], #counts, #connection, #robot-lower, #robot-task-text, #robot-task-label, #robot-status, #terminal-start, #terminal-status, #quit-agree, #waiting-title, #attention-toggle, #legend span, #projects-list button")) {
    const node = [...one.childNodes].reverse().find((child) => child.nodeType === 3 && child.data.trim());
    if (!node || node.data.includes("\u200b")) continue;
    const text = node.data.trim(), more = Math.ceil(text.length * 0.4);
    node.data += `\u200b ${`${text} `.repeat(2).slice(0, more - 1).trim()}`;
  } };
  longer();
  // The page writes some of them again every second.
  window.stretched ??= new MutationObserver(longer);
  stretched.observe(document.body, { subtree: true, childList: true, characterData: true });
});

async function fits(locale, long = false) {
  const language = locale.slice(0, 2);
  for (const [width, height] of sizes) {
    const p = await start({ ...(language === "en" ? english : {}), locale, viewport: { width, height } });
    const { page } = p;
    const where = (what) => `${language} ${width}x${height} ${what}`;
    const check = async (what, within) => {
      if (long) await stretch(page);
      await page.waitForTimeout(80);
      assert.deepEqual(await misfits(page, within), [], where(what));
      await p.shot(`language-${language}${long ? "-long" : ""}-${width}-${what}`);
    };
    await page.evaluate(() => { fake.states[1] = fake.states[4] = "idle"; });
    await page.click("#refresh");
    for (const panel of [false, true]) {
      if (panel) {
        await page.locator(".worksite[data-desk=w0]").click();
        await page.click("#robot-open");
        await p.ok("panel", () => page.locator("#terminal-files").isVisible());
      }
      const side = panel ? "panel" : "forest";
      await check(side);
      await p.wait(3, "permission", 3700);
      await p.ok("called", async () => !!(await p.count()));
      await page.evaluate(() => new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready))));
      // This worktree's nameplate may have given way to the first worktree's bubble.
      const worksite = page.locator(".worksite[data-desk=w3]");
      if (await worksite.isVisible()) {
        await worksite.focus();
        await page.keyboard.press("Enter");
      } else {
        await page.click("#attention-toggle");
        await page.locator("[data-caller=w3]").click();
      }
      await p.ok("the waiting resident was opened", () => page.locator("#robot-title").textContent(),
        await worksite.locator(".desk-label > :last-child").textContent());
      await p.ok("bubble", () => page.locator("#robot-lower").isVisible());
      if (panel && width <= 840) {
        const details = await page.locator("#robot-details").evaluate((node) => node.clientHeight);
        if (details < 16) console.log("DIAG BUBBLE", await page.evaluate(async (before) => {
          await new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready)));
          return { before, boxes: [".stage", "#robot-bubble", ".robot-card", "#robot-details", ".robot-actions"].map((selector) => {
            const node = document.querySelector(selector);
            const { y, height } = node.getBoundingClientRect();
            return [selector, y, height, getComputedStyle(node).getPropertyValue("--bubble-space")];
          }) };
        }, details));
        assert(details >= 16, `${where(`${side}-bubble`)} has room for the first line of details`);
      }
      await check(`${side}-bubble`);
      await p.wait(3, null);
      await p.ok("not called", p.count, null);
      await page.keyboard.press("Escape");
    }
    await page.click("#terminal-create");
    await check("create", "dialog[open]");
    await page.click("#create-cancel");
    await page.click("#terminal-files");
    await page.locator(".editor-entry").first().click();
    await p.ok("file", () => page.locator(".cm-content").isVisible());
    await page.locator(".cm-content").click();
    await page.keyboard.type("x");
    await page.evaluate(() => { fake.versions.w0 = "9"; });
    await page.click("#editor-save");
    await p.ok("conflict", () => page.locator("#editor-alert").isVisible());
    await check("editor", "dialog[open]");
    await page.click("#editor-close");
    await check("editor-prompt", "dialog[open]");
    await page.click("#editor-discard");
    await page.evaluate(() => { fake.more = [{ id: "p1", name: "yard", path: "/yard", problem: { code: "repositoryMissing" }, blocked: { code: "sessionsRunning", value: "2" } }]; });
    await page.click("#refresh");
    await p.ok("notice", () => page.locator("#notice-projects").isVisible());
    await check("notice");
    await page.click("#projects");
    await check("projects", "dialog[open]");
    await page.locator("#projects-list button:not([hidden])").last().click();
    await check("unregister", "dialog[open]");
    await page.click("#unregister-stay");
    await page.click("#projects-close");
    await page.evaluate(() => { fake.ending = [{ id: 1, state: "running", waiting: true }, { id: 2, state: "unknown", waiting: false }]; requestClose(); });
    await p.ok("quit", () => page.locator("#quit-dialog").isVisible());
    await check("quit", "dialog[open]");
    await page.context().close();
    const first = await start({ first: true, locale, viewport: { width, height } });
    await first.page.evaluate(() => { fake.readiness = { git: { state: "missing" }, codex: { state: "missing" } }; });
    await first.page.click("#setup-check");
    await first.ok("missing", () => first.page.locator("#setup-codex code").isVisible());
    if (long) await stretch(first.page);
    assert.deepEqual(await misfits(first.page), [], where("setup"));
    await first.shot(`language-${language}${long ? "-long" : ""}-${width}-setup`);
    await first.page.context().close();
  }
}

export async function languageFitsKorean() {
  await fits("ko-KR");
}

export async function languageFitsEnglish() {
  await fits("en-US");
}

export async function languageFitsLonger() {
  await fits("en-US", true);
}
