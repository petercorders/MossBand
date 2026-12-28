// Accessible display settings at the four supported sizes, in both languages.
import assert from "node:assert/strict";
import { open } from "./harness.mjs";
import { sentences } from "../../src/text.ts";

const sizes = [[720, 560], [840, 600], [1280, 840], [1728, 1117]];
const rootFont = (p, selector = "html") => p.page.locator(selector).evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
const pressed = (p) => p.page.locator("#large-text").getAttribute("aria-pressed");
const text = (p, selector) => p.page.locator(selector).textContent();

async function start(locale, viewport) {
  const options = locale === "ko"
    ? { locale: "ko-KR", project: "해안 정원", names: ["이끼", "물레", "여울", "고사리", "솔잎"] }
    : { locale: "en-US", project: "Coastal garden", names: ["Juniper Grove", "Creek", "Wheel", "Fern", "Moss"] };
  return open({
    ...options, viewport, reducedMotion: "reduce",
    sessions: { w0: { id: 20, state: "running", queue: ["Mossband PTY"], input: "" } },
  });
}

async function selectResident(p) {
  const worksite = p.page.locator(".worksite[data-desk=w0]");
  await p.page.evaluate(() => new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready))));
  if (await worksite.isVisible()) {
    await worksite.focus();
    await p.page.keyboard.press("Enter");
  } else {
    await p.page.click("#attention-toggle");
    await p.page.locator("[data-caller=w0]").click();
  }
  const name = await worksite.locator(".desk-label > :last-child").textContent();
  await p.ok("chosen name", () => text(p, "#robot-title"), name);
  await p.ok("chosen resident", () => p.page.locator("#robot-open").isVisible());
}

async function openSession(p) {
  await p.page.click("#robot-open");
  await p.ok("terminal output", async () => (await text(p, "#terminal-output")).includes("Mossband PTY"));
}

// Text ratios are based on the rendered foreground and nearest painted backgrounds, including
// translucent colors. Layout assertions inspect text rectangles, control hit targets and siblings.
async function inspect(page, where, { controls = [], labels = [], boundaries = [], backdrop } = {}) {
  // Measure what is painted after the forest has repositioned its anchors for this size.
  await page.evaluate(() => new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready))));
  const problems = await page.evaluate(({ controls, labels, boundaries, backdrop }) => {
    const failures = [];
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const paint = canvas.getContext("2d", { willReadFrequently: true });
    const rgba = (color) => {
      paint.clearRect(0, 0, 1, 1);
      paint.fillStyle = color;
      paint.fillRect(0, 0, 1, 1);
      const values = [...paint.getImageData(0, 0, 1, 1).data];
      return [...values.slice(0, 3), values[3] / 255];
    };
    const mix = ([r, g, b, a], back) => [r, g, b].map((channel, i) => channel * a + back[i] * (1 - a));
    const background = (el) => {
      if (!el) return [255, 255, 255];
      const here = rgba(getComputedStyle(el).backgroundColor);
      return here[3] === 1 ? here.slice(0, 3) : mix(here, background(el.parentElement));
    };
    const luminance = (rgb) => rgb.map((v) => v / 255)
      .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (color, back) => {
      const a = luminance(mix(rgba(color), back)) + 0.05;
      const b = luminance(back) + 0.05;
      return Math.max(a, b) / Math.min(a, b);
    };
    const visible = (selector) => {
      const node = document.querySelector(selector);
      if (!node?.checkVisibility({ visibilityProperty: true })) failures.push(`${selector} missing`);
      return node?.checkVisibility({ visibilityProperty: true }) ? node : null;
    };
    const outside = (rect, outer) => rect.left < outer.left - 1 || rect.right > outer.right + 1 ||
      rect.top < outer.top - 1 || rect.bottom > outer.bottom + 1;
    const windowBox = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const positions = [];
    for (const selector of controls) {
      const node = visible(selector);
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      if (outside(rect, windowBox)) failures.push(`${selector} outside the window`);
      for (const y of [rect.top + 2, rect.top + rect.height / 2, rect.bottom - 2]) {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, y);
        if (hit && !node.contains(hit) && !hit.contains(node)) {
          failures.push(`${selector} covered by ${hit.id || hit.className || hit.tagName}`);
          break;
        }
      }
      if (node.matches("button") && node.scrollWidth > node.clientWidth + 1) failures.push(`${selector} cropped`);
      positions.push({ node, selector, rect });
    }
    for (const selector of labels) {
      const node = visible(selector);
      if (!node) continue;
      const contrast = ratio(getComputedStyle(node).color, background(node));
      if (contrast < 4.5) failures.push(`${selector} contrast ${contrast.toFixed(2)}:1`);
      if (!node.textContent.trim()) failures.push(`${selector} empty`);
      const range = document.createRange();
      range.selectNodeContents(node);
      const details = node.closest("#robot-details[tabindex='0']")?.getBoundingClientRect();
      for (const raw of range.getClientRects()) {
        const rect = { left: raw.left, right: raw.right, top: Math.max(raw.top, details?.top ?? raw.top),
          bottom: Math.min(raw.bottom, details?.bottom ?? raw.bottom) };
        if (!raw.width || rect.bottom <= rect.top) continue;
        const own = node.getBoundingClientRect();
        const blocks = node.closest(".topbar, .robot-card, .terminal-header, .terminal-toolbar, dialog");
        if (outside(rect, windowBox) || rect.left < own.left - 1 || rect.right > own.right + 1 ||
            (blocks && outside(rect, blocks.getBoundingClientRect()))) failures.push(`${selector} clipped`);
        positions.push({ node, selector, rect });
      }
    }
    positions.forEach(({ node, selector, rect }, i) => {
      for (const other of positions.slice(i + 1)) {
        if (node.contains(other.node) || other.node.contains(node)) continue;
        const box = other.rect;
        if (Math.min(rect.right, box.right) - Math.max(rect.left, box.left) > 1.5 &&
            Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top) > 3) {
          failures.push(`${selector} overlaps ${other.selector}`);
        }
      }
    });
    for (const selector of boundaries) {
      const node = visible(selector);
      if (!node) continue;
      const style = getComputedStyle(node);
      const exterior = background(node.parentElement);
      const border = parseFloat(style.borderTopWidth) > 0 ? ratio(style.borderTopColor, exterior) : 1;
      const outline = parseFloat(style.outlineWidth) > 0 ? ratio(style.outlineColor, exterior) : 1;
      if (Math.max(border, outline) < 3) failures.push(`${selector} boundary below 3:1`);
    }
    if (backdrop) {
      const dialog = visible(backdrop);
      if (dialog && rgba(getComputedStyle(dialog, "::backdrop").backgroundColor)[3] !== 1) {
        failures.push(`${backdrop} backdrop is transparent`);
      }
    }
    if (document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight) {
      failures.push("the page scrolls");
    }
    return [...new Set(failures)];
  }, { controls, labels, boundaries, backdrop });
  if (problems.length) console.log("DIAG DISPLAY", await page.evaluate(() => {
    const selectors = ["body", ".topbar", ".office", "#terminal-panel", ".terminal-header", "#terminal-task",
      "#terminal-toolbar", "#terminal-start", "#terminal-create", "#terminal-files", "#terminal-close"];
    return { scrollY, viewport: [innerWidth, innerHeight], boxes: selectors.map((selector) => {
      const node = document.querySelector(selector);
      if (!node) return [selector];
      const { y, height } = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return [selector, y, height, node.scrollTop, node.scrollHeight, style.gridTemplateRows, style.overflowY];
    }) };
  }));
  assert.deepEqual(problems, [], where);
}

const forest = {
  controls: ["#register", "#projects", "#refresh", "#large-text", "#room-select", "#add-desk", "#search-worktrees",
    "#previous", "#next", "#attention-toggle", "#robot-open", "#robot-lower", "#waiting-list [data-desk=w4]"],
  labels: [".brand h1", "#connection", ".office-toolbar h2", "#counts", ".room-picker > span", "#waiting-title",
    "#map-position", "#legend span", "#attention-toggle", "#robot-title", "#robot-place", "#robot-status",
    "#robot-task-label", "#robot-task-text", "#robot-open", "#robot-lower"],
};
const terminal = {
  controls: ["#terminal-create", "#terminal-files", "#terminal-close"],
  labels: ["#terminal-title", ".terminal-shortcut", "#terminal-status", "#terminal-files", "#terminal-create"],
};

async function matrix(locale) {
  const [width, height] = sizes[0];
  const p = await start(locale, { width, height });
  const { page } = p;
  const media = await page.context().newCDPSession(page);
  await media.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-contrast", value: "more" },
    { name: "prefers-reduced-transparency", value: "reduce" },
    { name: "prefers-reduced-motion", value: "reduce" },
  ] });
  await p.ok("contrast preference", () => page.evaluate(() => matchMedia("(prefers-contrast: more)").matches));
  await p.ok("reduced transparency preference", () => page.locator("html").evaluate((node) => node.hasAttribute("data-reduce-transparency")));
  await page.click("#large-text");
  await p.ok("larger text", () => pressed(p), "true");
  assert.equal(await rootFont(p), 20);
  await page.evaluate(() => {
    fake.states[4] = "idle";
    fake.attach = null;
    fake.offers.w4 = "ready";
  });
  await page.click("#refresh");
  await p.ok("unstarted worktree", () => page.locator("#waiting-list [data-desk=w4]").isVisible());
  await p.wait(0, "permission", 61);
  await p.ok("wait signaled", () => page.locator("#attention-toggle").isVisible());

  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await selectResident(p);
    await p.ok("waiting includes words", () => text(p, "#robot-task-text"), sentences[locale].waits.permission.reason);
    await p.ok("focus is not under the waiting list",
      () => page.locator("#robot-open").evaluate((button) => document.activeElement === button));

    const name = `display-${locale}-${width}x${height}`;
    await inspect(page, `${name} forest`, forest);
    await p.shot(`${name}-forest`);
    // Read the wait from the list too. Opening it gives the bubble's area back.
    await page.click("#attention-toggle");
    await p.ok("list includes a waiting reason", async () => (await page.locator(".caller-reason").innerText()).includes(sentences[locale].waits.permission.reason));
    assert.equal(await page.locator("#robot-bubble").isVisible(), false);
    await inspect(page, `${name} waiting list`, {
      controls: ["#attention-toggle", "#attention-list button"], labels: [".caller-name", ".caller-reason"],
    });
    await selectResident(p);
    await openSession(p);
    await p.ok("bubble after panel opened", () => page.locator("#robot-open").isVisible());
    await inspect(page, `${name} with session`, {
      controls: [...forest.controls, ...terminal.controls], labels: [...forest.labels, ...terminal.labels],
    });
    const details = page.locator("#robot-details[tabindex='0']");
    if (await details.count()) {
      await details.focus();
      await page.keyboard.press("End");
      await p.ok("the end of the details can be read with the keyboard", () => details.evaluate((node) =>
        node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1));
      await page.keyboard.press("Home");
      await p.ok("the beginning can be read again", () => details.evaluate((node) => node.scrollTop), 0);
    }
    await p.shot(`${name}-session`);

    await page.click("#search-worktrees");
    await page.fill("#search-query", "b4");
    await p.ok("unstarted worktree is found", () => page.locator("#search-results [role=option]").count(), 1);
    await inspect(page, `${name} search`, {
      controls: ["#search-query", "#search-close"], labels: ["#search-title", "#search-status", "#search-results strong", "#search-results span"],
      boundaries: ["#search-query"], backdrop: "#search-dialog",
    });
    await p.shot(`${name}-search`);
    await page.keyboard.press("Escape");

    await page.click("#terminal-files");
    await page.locator(".editor-entry.file").click();
    await p.ok("editor is ready", () => page.locator(".cm-content").isVisible());
    await inspect(page, `${name} editor`, {
      controls: ["#editor-close", "#editor-save", "#editor-filter", "#editor-check"],
      labels: ["#editor-title", "#editor-folder", "#editor-save > span", "#editor-close", ".cm-line"],
      backdrop: ".editor[open]",
    });
    await p.shot(`${name}-editor`);
    await page.click("#editor-close");

    if (width === sizes[0][0]) {
      await page.click("#terminal-create");
      await inspect(page, `${name} create worktree`, {
        controls: ["#create-name", "#create-cancel", "#create-submit"],
        labels: ["#create-title", "#create-base", "#create-form label"], backdrop: "#create-dialog",
      });
      await p.shot(`${name}-create`);
      await page.click("#create-cancel");
    }
    await page.click("#terminal-close");

    // The idle worktree offers the conversation choices in the same display settings.
    await page.locator("#waiting-list [data-desk=w4]").focus();
    await page.keyboard.press("Enter");
    await page.click("#robot-open");
    await p.ok("idle worktree is open", () => text(p, "#terminal-cwd"), "/x/4");
    await p.ok("resume choice", () => text(p, "#terminal-resume"), sentences[locale].resumeCodex);
    await p.ok("new conversation choice", () => text(p, "#terminal-start"), sentences[locale].newCodex);
    await p.ok("usage hint", () => text(p, "#terminal-status"), sentences[locale].resumeReady);
    await p.ok("focus on start new", p.focus, "terminal-start");
    for (const [key, id] of [["Shift+Tab", "terminal-resume"], ["Tab", "terminal-start"]]) {
      await page.keyboard.press(key);
      await p.ok("conversation choice has keyboard focus", p.focus, id);
      const outline = await page.locator(`#${id}`).evaluate((button) => getComputedStyle(button).outlineColor);
      assert.equal(outline, "rgb(255, 229, 170)", `${name} ${id} focus contrast`);
    }
    const choices = ["#terminal-resume", "#terminal-start"];
    for (const selector of [...choices, "#terminal-status"]) {
      assert.equal(await rootFont(p, selector), 15, `${name} ${selector} text at 125%`);
    }
    await inspect(page, `${name} conversation choices`, {
      controls: [...terminal.controls, "#terminal-instruction", ...choices],
      labels: [...terminal.labels, "#terminal-task label", "#terminal-task-help", ...choices],
    });
    await p.shot(`${name}-resume`);
    assert.deepEqual(await page.evaluate(() => fake.starts), []);
    await page.click("#terminal-close");
  }
}

export async function displayKorean() {
  await matrix("ko");
}

export async function displayEnglish() {
  await matrix("en");
}

export async function displayPreferences() {
  const p = await start("en", { width: 1280, height: 840 });
  const { page } = p;
  const media = await page.context().newCDPSession(page);
  const set = (contrast, transparency) => media.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-contrast", value: contrast },
    { name: "prefers-reduced-transparency", value: transparency },
    { name: "prefers-reduced-motion", value: "reduce" },
  ] });
  const palette = () => page.evaluate(() => [".topbar", "#connection", "#register", ".room-picker", "#search-worktrees"].map((selector) => {
    const style = getComputedStyle(document.querySelector(selector));
    return [style.color, style.backgroundColor, style.borderTopColor, style.outlineColor];
  }));
  await set("no-preference", "no-preference");
  const usual = await palette();
  await set("more", "no-preference");
  assert.notDeepEqual(await palette(), usual, "increasing contrast changes the rendered palette");
  assert.equal(await rootFont(p), 16);
  assert.equal(await pressed(p), "false");
  await set("no-preference", "no-preference");
  assert.deepEqual(await palette(), usual, "restoring the system setting restores the palette");

  await page.click("#search-worktrees");
  const translucent = () => page.locator("#search-dialog").evaluate((dialog) => getComputedStyle(dialog, "::backdrop").backgroundColor);
  const ordinaryBackdrop = await translucent();
  await set("no-preference", "reduce");
  await p.ok("reduced transparency applies while the dialog is open", () => page.locator("html").evaluate((node) => node.hasAttribute("data-reduce-transparency")));
  await inspect(page, "reduced transparency alone", { backdrop: "#search-dialog" });
  assert.notEqual(await translucent(), ordinaryBackdrop);
  await set("no-preference", "no-preference");
  await p.ok("the original backdrop comes back", translucent, ordinaryBackdrop);
  assert.equal(await p.focus(), "search-query");
  await page.evaluate(() => { fake.reduceTransparency = true; window.dispatchEvent(new FocusEvent("focus")); });
  await p.ok("the Mac setting comes through the app", () =>
    page.locator("html").evaluate((node) => node.hasAttribute("data-reduce-transparency")));
  await inspect(page, "macOS transparency preference", { backdrop: "#search-dialog" });
  await page.evaluate(() => changeDisplay(false));
  await p.ok("the Mac notification restores the backdrop", translucent, ordinaryBackdrop);
  await page.evaluate(() => changeDisplay(true));
  await p.ok("the Mac notification changes the backdrop", async () => await translucent() !== ordinaryBackdrop);
  await inspect(page, "transparency changed with the Mac notification", { backdrop: "#search-dialog" });
  const startup = await open({ reducedMotion: "reduce", reduceTransparency: true });
  await startup.ok("Mac preference was enabled before opening", () =>
    startup.page.locator("html").evaluate((node) => node.hasAttribute("data-reduce-transparency")));
}

export async function displayLargeTextStays() {
  const p = await start("en", { width: 1280, height: 840 });
  const { page } = p;
  const baseline = await rootFont(p, "#counts");
  const toggle = page.locator("#large-text");
  assert.equal(await pressed(p), "false");
  assert((await toggle.getAttribute("aria-label")) || (await toggle.innerText()).trim());
  await selectResident(p);
  await openSession(p);
  const rows = "#terminal-output .xterm-rows";
  assert.equal(await rootFont(p, rows), 13);
  await p.ok("terminal input focused", () => page.evaluate(() => document.activeElement.classList.contains("xterm-helper-textarea")));
  await page.keyboard.type("before-");
  const before = await page.evaluateHandle(() => ({ screen: document.querySelector(".terminal-screen"), focus: document.activeElement }));
  // Toggle without clicking away from the input. Enlarging must preserve the current terminal and caret.
  await toggle.evaluate((button) => button.click());
  await p.ok("larger preference enabled", () => pressed(p), "true");
  await p.ok("PTY type enlarged", () => rootFont(p, rows), 16);
  assert.equal(await rootFont(p, "#counts"), baseline * 1.25);
  assert.equal(await page.evaluate(({ screen, focus }) =>
    screen === document.querySelector(".terminal-screen") && focus === document.activeElement, before), true);
  await page.keyboard.type("after");
  await p.ok("same session received both inputs", () => page.evaluate(() => fake.sessions.w0.input), "before-after");

  await page.click("#terminal-files");
  await page.locator(".editor-entry.file").click();
  assert.equal(await rootFont(p, ".cm-editor"), 13 * 1.25);
  await page.click("#editor-close");
  await page.reload();
  await p.ok("larger preference restored", () => pressed(p), "true");
  assert.equal(await rootFont(p, "#counts"), baseline * 1.25);
  await toggle.focus();
  await page.keyboard.press("Space");
  await p.ok("larger preference disabled", () => pressed(p), "false");
  assert.equal(await p.focus(), "large-text");
  assert.equal(await rootFont(p, "#counts"), baseline);
  await page.reload();
  await p.ok("default size restored", () => pressed(p), "false");
}

export async function displayLongWorktree() {
  const p = await start("en", { width: 720, height: 560 });
  const { page } = p;
  await selectResident(p);
  await openSession(p);
  await page.click("#large-text");
  const name = "Preparing the coast garden for the next growing season ".repeat(4).trim();
  await page.evaluate((name) => {
    fake.added.push({ id: "long", projectId: "p0", name, branch: "long-worktree", project: "Garden", path: "/x/long", state: "idle" });
  }, name);
  await page.click("#refresh");
  await page.click("#search-worktrees");
  await page.fill("#search-query", "long-worktree");
  await page.keyboard.press("Enter");
  await p.ok("full worktree name in the details", () => text(p, "#robot-title"), name);
  await p.ok("focus on the action outside the scrolling details", p.focus, "robot-open");
  await inspect(page, "long name with session", {
    controls: ["#robot-open", "#waiting-list [data-desk=long]", ...terminal.controls],
  });
  await p.ok("long details are a keyboard stop", () => page.locator("#robot-details").getAttribute("tabindex"), "0");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await p.focus(), "robot-details");
  const details = page.locator("#robot-details");
  await page.keyboard.press("End");
  await p.ok("details can be scrolled using only the keyboard", () => details.evaluate((el) => el.scrollTop > 0));
}

export async function displayLongTerminalPath() {
  const p = await start("en", { width: 720, height: 528 });
  const { page } = p;
  const path = `/projects/${"folder-with-a-long-name/".repeat(8)}coastal-garden`;
  await page.evaluate((path) => { fake.roomPaths = { w0: path }; }, path);
  await page.click("#refresh");
  await page.click("#large-text");
  await selectResident(p);
  await openSession(p);
  await p.ok("full path available", () => page.locator("#terminal-cwd").getAttribute("title"), path);
  await p.ok("the running console has room for prompts", () => page.evaluate(() => fake.resizes.at(-1)?.rows >= 5));
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), 528);
}
