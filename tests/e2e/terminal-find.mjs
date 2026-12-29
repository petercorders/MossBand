import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const rows = "#terminal-output .xterm-rows";
const textarea = "#terminal-output .xterm-helper-textarea";
const find = "#terminal-find";
const query = find + " input[type=search]";
const count = find + " [role=status]";
const preview = "#terminal-link-preview";

async function session(output, options = {}) {
  const p = await open({ names: ["이끼", "버섯"], reducedMotion: "reduce", ...options,
    ...(options.sessions ? {} : { sessions: { w0: { id: 20, state: "running", queue: [output], input: "" } } }),
  });
  const { page } = p;
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await page.locator("#terminal-path-open").waitFor();
  await p.ok("terminal fitted", () => page.evaluate(() => fake.resizes.some(({ worktreeId }) => worktreeId === "w0")));
  return {
    ...p,
    text: () => page.locator(rows).innerText(),
    add: (data) => page.evaluate((data) => fake.sessions.w0.queue.push(data), data),
    inTerminal: async () => { await page.locator(textarea).focus(); await page.keyboard.press("Meta+f"); },
  };
}

async function over(p, text) {
  const { page } = p;
  await p.ok("visible output contains " + text, async () => (await p.text()).includes(text));
  const point = await page.locator(rows).evaluate((root, find) => {
    for (const row of root.children) {
      const start = row.textContent.indexOf(find);
      if (start < 0) continue;
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let offset = 0;
      for (let node; (node = walker.nextNode());) {
        const end = offset + node.length;
        if (start < end) {
          const range = document.createRange();
          range.setStart(node, start - offset);
          range.setEnd(node, start - offset + 1);
          const { x, y, width, height } = range.getBoundingClientRect();
          return [x + width / 2, y + height / 2];
        }
        offset = end;
      }
    }
    throw new Error("could not place the pointer over " + find);
  }, text);
  await page.mouse.move(point[0], point[1]);
  return point;
}

export async function terminalFindOutput() {
  const p = await session("준비");
  const { page } = p;
  const cols = await page.evaluate(() => fake.sessions.w0.cols);
  // The first Hangul glyph leaves a blank pad at the end of a physical row.
  // The second occurrence straddles two rows after a wide glyph.
  await p.add("\r\n" + "x".repeat(cols - 1) + "한글합계 FIRST\r\n" + "x".repeat(cols - 2) + "한글합계 SECOND\r\n"
    + "step\r\n".repeat(120) + "한글합계 LATEST\r\nBird bird READY");
  await p.ok("end of output", async () => (await p.text()).includes("Bird bird READY"));
  await p.inTerminal();
  await page.locator(query).fill("한글합계");
  await p.ok("find wrapped scrollback, in Korean", () => page.locator(count).textContent(), "3개 중 3번째");
  await p.shot("terminal-ko-find-light");
  await page.keyboard.press("Enter");
  await p.ok("next wraps to the first match", () => page.locator(count).textContent(), "3개 중 1번째");
  await page.keyboard.press("Shift+Enter");
  await p.ok("previous wraps to the last match", () => page.locator(count).textContent(), "3개 중 3번째");
  await page.locator("#terminal-find-prev").click();
  await p.ok("focus stays in the find bar after clicking Previous", p.focus, "terminal-find-prev");
  await p.ok("previous match and scrollback", async () => (await p.text()).includes("SECOND"));
  await p.ok("selection changed", () => page.locator(count).textContent(), "3개 중 2번째");
  await p.shot("terminal-ko-find-scrollback");

  await p.add("\r\n한글합계 NEW END");
  await p.ok("live output updated the count without selecting a different match",
    () => page.locator(count).textContent(), "4개 중 2번째");
  assert((await p.text()).includes("SECOND"));
  await page.keyboard.press("Escape");
  await p.ok("find closed", () => page.locator(find).isVisible(), false);
  await p.ok("returned to latest output", async () => (await p.text()).includes("NEW END"));
  assert.equal(await p.focus(), "xterm-helper-textarea");

  await p.inTerminal();
  await page.locator(query).fill("Bird");
  await p.ok("ignores case", () => page.locator(count).textContent(), "2개 중 1번째");
  await page.locator(find + " input[type=checkbox]").check();
  await p.ok("matches case", () => page.locator(count).textContent(), "1개 중 1번째");
  await page.keyboard.press("Escape");
  await p.ok("Escape after changing case returns to the terminal", p.focus, "xterm-helper-textarea");
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await p.ok("session finished", () => page.locator("#terminal-start").isVisible());
  await page.locator("#terminal-start").focus();
  await page.keyboard.press("Meta+f");
  await page.locator(query).fill("한글합계");
  await p.ok("find in a finished session", () => page.locator(count).textContent(), "4개 중 3번째");
  await page.emulateMedia({ colorScheme: "dark" });
  await p.shot("terminal-ko-find-dark");

  await page.click("#terminal-close");
  await p.ok("panel close ends search", () => page.locator(find).isVisible(), false);
}

export async function terminalOutputLinks() {
  const esc = "\x1b]8;;";
  const p = await session("src/main.ts:2:3\r\nhttps://example.test/plain\r\n"
    + esc + "https://destination.test/path\x1b\\safe.example\x1b]8;;\x1b\\\r\n"
    + esc + "file:///outside\x1b\\https://label.test/\x1b]8;;\x1b\\\r\n"
    + "../outside.txt\r\n.env\r\nmissing.txt\r\nlate.txt\r\nREADY");
  const { page } = p;
  const seen = () => page.evaluate(() => ({ files: fake.editorVersions, urls: fake.editorWebLinks }));
  // Keep the modifier down across both mouse events.
  const openLink = async (point) => {
    await page.keyboard.down("Meta");
    try { await page.mouse.click(...point); } finally { await page.keyboard.up("Meta"); }
  };
  await page.evaluate(() => {
    fake.files["w0/src/main.ts"] = "first\nsecond\nthird\n";
    fake.files["w0/late.txt"] = "late\n";
    fake.requireEditorFile = true;
    gate("version:late.txt");
  });
  await p.ok("links printed", async () => (await p.text()).includes("READY"));
  assert.deepEqual(await seen(), { files: [], urls: [] });

  const file = await over(p, "src/main.ts:2:3");
  await p.ok("existing file preview", () => page.locator(preview + " bdi").textContent(), "src/main.ts:2:3");
  await p.shot("terminal-ko-file-preview");
  await page.mouse.click(...file);
  assert.equal(await page.locator("dialog.editor[open]").isVisible(), false);
  await openLink(file);
  await p.ok("opens source at line and column", () => page.evaluate(() => {
    const s = getSelection();
    return [s?.anchorNode?.parentElement?.closest(".cm-line")?.textContent, s?.anchorOffset];
  }), ["second", 2]);
  await page.keyboard.press("Meta+f");
  await p.ok("the editor keeps its own Find", () => page.locator("#editor-search").isVisible());
  await page.click("#editor-close");

  const plain = await over(p, "https://example.test/plain");
  await p.ok("plain destination visible", () => page.locator(preview + " bdi").textContent(), "https://example.test/plain");
  await page.mouse.click(...plain);
  assert.deepEqual((await seen()).urls, []);
  await openLink(plain);
  await p.ok("plain URL route", async () => (await seen()).urls, ["https://example.test/plain"]);

  const osc = await over(p, "safe.example");
  await p.ok("OSC displays true destination", () => page.locator(preview + " bdi").textContent(), "https://destination.test/path");
  await p.shot("terminal-ko-web-preview");
  await openLink(osc);
  const visited = ["https://example.test/plain", "https://destination.test/path"];
  await p.ok("OSC URL route", async () => (await seen()).urls, visited);

  await openLink(await over(p, "https://label.test/"));
  await openLink(await over(p, "../outside.txt"));
  await openLink(await over(p, ".env"));
  await openLink(await over(p, "missing.txt"));
  await p.ok("the missing path was checked", async () => (await seen()).files.includes("missing.txt"));
  assert(!(await seen()).files.includes("../outside.txt"));
  assert.deepEqual((await seen()).urls, visited);
  assert.equal(await page.locator("dialog.editor[open]").isVisible(), false);

  await p.add("\r\n\x1b[?1000h\x1b[?1006hhttps://mouse-mode.test/ REPORTING");
  const reporting = await over(p, "https://mouse-mode.test/");
  await page.mouse.click(...reporting);
  await p.ok("mouse events still reach the CLI", () => page.evaluate(() => {
    const decode = new TextDecoder();
    return fake.writes.some(({ bytes }) => /^\x1b\[<0;\d+;\d+M$/.test(decode.decode(Uint8Array.from(bytes))));
  }));
  await openLink(reporting);
  assert.deepEqual((await seen()).urls, visited);
  await p.add("\x1b[?1000l\x1b[?1006l\r\nlate.txt RESTORED");
  await p.ok("mouse mode reset", async () => (await p.text()).includes("RESTORED"));

  await openLink(await over(p, "late.txt RESTORED"));
  await p.ok("path check is pending", async () => (await seen()).files.includes("late.txt"));
  await page.click("#terminal-close");
  await page.evaluate(async () => {
    fake.release["version:late.txt"]();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator("dialog.editor[open]").isVisible(), false);
}

export async function terminalFindNarrowAndKeyboardPath() {
  const p = await session("찾아보기\r\nsrc/main.ts:3\r\nREADY", {
    viewport: { width: 610, height: 580 }, colorScheme: "dark",
  });
  const { page } = p;
  await page.click("#large-text");
  await p.ok("output appears", async () => (await p.text()).includes("READY"));
  await page.locator("#terminal-find-open").focus();
  await page.keyboard.press("Meta+f");
  await page.locator(query).evaluate((field) => {
    field.dispatchEvent(new CompositionEvent("compositionstart"));
    field.value = "찾아";
    field.dispatchEvent(new InputEvent("input", { data: "찾아", isComposing: true }));
  });
  assert.equal(await page.locator(count).textContent(), "");
  await page.locator(query).evaluate((field) => {
    field.value = "찾아보기";
    field.dispatchEvent(new CompositionEvent("compositionend", { data: field.value }));
  });
  await p.ok("composed Korean matches", () => page.locator(count).textContent(), "1개 중 1번째");
  await p.shot("terminal-ko-find-narrow-dark-large");
  await page.keyboard.press("Escape");

  await page.evaluate(() => { fake.files["w0/src/main.ts"] = "first\nsecond\nthird\n"; });
  await page.keyboard.press("Meta+Shift+o");
  await page.locator("#terminal-path input").fill("./src/main.ts:3");
  await page.keyboard.press("Enter");
  await p.ok("keyboard path opens at line", () => page.locator("#editor-content .cm-activeLine").textContent(), "third");
}
