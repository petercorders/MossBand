import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const examples = [
  ["main.rs", "fn main() { let value = 1; }", "fn"],
  ["test.PY", "def greet():\n    return 42", "def"],
  ["main.go", "package main\nfunc main() {}", "func"],
  ["Main.java", "class Main {}", "class"],
  ["build.gradle.kts", "val title: String = \"Mossband\"", "val"],
  ["App.swift", "let score = 42", "let"],
  ["example.c", "int main(void) { return 0; }", "return"],
  ["example.hpp", "namespace demo { int value = 1; }", "namespace"],
  ["page.html", "<main title=\"Forest\">hello</main>", "main"],
  ["theme.css", "main { color: red; }", "color"],
  ["data.json", "{\"active\": true}", "true"],
  ["README.md", "# Forest\n\nA **green** place.", "Forest"],
  ["config.yml", "active: true", "active"],
  ["Cargo.toml", "[package]\nversion = \"1.0\"", "version"],
  ["setup.sh", "export FOREST=green", "export"],
  ["query.sql", "SELECT color FROM trees;", "SELECT"],
  ["Dockerfile", "FROM scratch", "FROM"],
  ["Containerfile.dev", "FROM scratch", "FROM"],
  ["component.tsx", "const Root = <div />;", "const"],
  ["index.cjs", "const forest = true;", "const"],
  ["unknown.txt", "def greet():", null],
];

async function start(names, options) {
  const p = await open(options);
  const { page } = p;
  await page.evaluate((names) => {
    fake.listing = { entries: names.map((name) => ({ name, directory: false })), limited: false };
  }, names);
  await page.selectOption("#room-select", "w0");
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  const show = () => page.click("#terminal-files");
  const content = page.locator(".cm-content");
  const choose = async (name, source) => {
    await page.evaluate((source) => { fake.files.w0 = source; }, source);
    await page.getByRole("button", { name, exact: true }).click();
    await p.ok("opened " + name, () => page.locator("#editor-path").textContent(), name);
    await p.ok("loaded text", () => content.evaluate((dom) =>
      [...dom.children].map((line) => line.textContent).join("\n")), source);
  };
  const token = (sample) => content.locator("span").filter({ hasText: sample }).first();
  const colored = (sample) => token(sample).evaluate((span) =>
    getComputedStyle(span).color !== getComputedStyle(span.closest(".cm-content")).color);
  return { ...p, show, content, choose, token, colored };
}

export async function editorLanguageSyntax() {
  const p = await start([...examples.map(([name]) => name), "tag.tsx", ".zshrc", ".env.local"]);
  const scripts = [];
  p.page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  await p.show();
  await p.page.getByRole("button", { name: "setup.sh", exact: true }).waitFor();
  assert.equal(await p.page.getByRole("button", { name: ".zshrc", exact: true }).count(), 0);
  assert.equal(await p.page.getByRole("button", { name: ".env.local", exact: true }).count(), 0);
  await p.choose("unknown.txt", "def greet():");
  assert.equal(await p.content.locator("span").count(), 0);
  const shellScripts = scripts.length;
  for (const [name, source, sample] of examples) {
    if (!sample) continue;
    await p.choose(name, source);
    await p.token(sample).waitFor({ timeout: 6000 });
    assert.equal(await p.colored(sample), true, name);
    await p.page.getByRole("button", { name: `${name} 탭 닫기`, exact: true }).click();
    await p.page.getByRole("tab", { name, exact: true }).waitFor({ state: "detached" });
    await p.page.locator("#editor-find-files:enabled").waitFor();
  }
  assert(scripts.length > shellScripts, "language chunks were requested after opening source files");
  await p.choose("tag.tsx", "const Root = <main");
  await p.token("main").waitFor();
  await p.page.keyboard.press("Meta+ArrowDown");
  await p.page.keyboard.press(">");
  await p.ok("TSX still closes a tag", () => p.content.innerText(), "const Root = <main></main>");
}

export async function editorLanguageIndentAndBrackets() {
  const cases = [
    ["app.py", "if True:", "    ", "python"],
    ["main.go", "package main\nfunc main() {", "\t", "go"],
    ["Main.kt", "fun main() {", "    ", "kotlin"],
    ["App.swift", "func main() {", "    ", "swift"],
    ["object.json", "{", "  ", "json"],
    ["page.html", "<main>", "  ", "html"],
    ["README.md", "- Forest", "- ", "markdown"],
    ["Cargo.toml", "items = [", "  ", "toml"],
    ["setup.sh", "if true; then", "  ", "shell"],
  ];
  const p = await start([...cases.map(([name]) => name), "paired.rs", "script.sh", "literal.toml"]);
  const { page } = p;
  await p.show();
  for (const [name, source, indent, language] of cases) {
    await p.choose(name, source);
    await p.ok("grammar loaded", () => p.content.getAttribute("data-language"), language);
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.press("Enter");
    await p.ok("indent " + name, () => p.content.locator(".cm-line").last().textContent(), indent);
    await page.click("#editor-save");
    await p.ok("saved " + name, () => page.locator("#editor-path").textContent(), name);
  }
  for (const [name, language, source, suffix] of [
    ["script.sh", "shell", "cat <<EOF\n    text\n    ", "done"],
    ["literal.toml", "toml", 'text = """\n    text\n    ', "]"],
  ]) {
    await p.choose(name, source);
    await p.ok("grammar loaded", () => p.content.getAttribute("data-language"), language);
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.insertText(suffix);
    await p.ok("kept the whitespace inside " + name, () => p.content.locator(".cm-line").last().textContent(), "    " + suffix);
    await page.click("#editor-save");
    await p.ok("saved " + name, () => page.locator("#editor-path").textContent(), name);
  }

  const source = 'fn f() { let s = "}"; }';
  const opening = source.indexOf("{");
  const held = await holdLanguage(page);
  try {
    await p.choose("paired.rs", source);
    await held.wait();
    for (let n = 0; n < opening; n++) await page.keyboard.press("ArrowRight");
    const positions = () => p.content.locator(".cm-matchingBracket").evaluateAll((brackets) => brackets.map((span) => {
      const range = document.createRange();
      range.selectNodeContents(span.closest(".cm-line"));
      range.setEnd(span, 0);
      return range.toString().length;
    }));
    await p.ok("plain-text brace pairing", positions, [opening, source.indexOf("}")]);
    held.release();
    await p.ok("brace pairing uses the grammar at the same cursor", positions, [opening, source.lastIndexOf("}")]);
  } finally {
    held.release();
  }
}

// Hold the first language chunk, then let that same import settle before checking the buffer.
async function holdLanguage(page) {
  let requested, release;
  const held = new Promise((ok) => { release = ok; });
  const request = new Promise((ok) => { requested = ok; });
  await page.route((url) => /\/assets\/.*\.js$/.test(url.pathname), async (route) => {
    requested(route.request().url());
    if (await held) await route.abort();
    else await route.continue();
  }, { times: 1 });
  const wait = async () => {
    const timeout = AbortSignal.timeout(5000);
    return Promise.race([request, new Promise((_, reject) =>
      timeout.addEventListener("abort", () => reject(new Error("No language chunk was requested")), { once: true }))]);
  };
  return { wait, release };
}

export async function editorLanguageStale() {
  for (const next of ["another file", "closed editor", "recovered draft"]) {
    const p = await start(["slow.py", "plain.txt"]);
    const { page } = p;
    await p.show();
    await page.locator(".editor-entry.file").first().waitFor();
    const held = await holdLanguage(page);
    await p.choose("slow.py", "def tree(): pass");
    const chunk = await held.wait();
    try {
      if (next === "closed editor") {
        await page.click("#editor-close");
        await p.ok("closed while loading", () => page.locator("dialog.editor").isVisible(), false);
      } else if (next === "recovered draft") {
        await page.evaluate(() => {
          fake.drafts["w0/plain.txt"] = { id: "w0/plain.txt", original: "/x/0/plain.txt", worktreeId: "w0",
            path: "plain.txt", text: "def plain(): pass", revision: "r1", base: "1", expired: false };
        });
        await page.click("#editor-drafts");
        await page.locator(".editor-draft-list").getByRole("button", { name: /\/x\/0\/plain\.txt$/ }).click();
        await page.click("#editor-draft-resume");
        await p.ok("recovered draft", () => p.content.innerText(), "def plain(): pass");
      } else {
        await p.choose("plain.txt", "def plain(): pass");
      }
      held.release();
      await page.evaluate(async (chunk) => {
        await import(chunk);
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      }, chunk);
      if (next === "closed editor") {
        assert.equal(await page.locator("dialog.editor[open]").count(), 0);
        await p.show();
        await p.choose("plain.txt", "def plain(): pass");
      }
      assert.equal(await p.content.locator("span").count(), 0);
      assert.equal(await p.content.innerText(), "def plain(): pass");
    } finally {
      held.release();
    }
  }
}

export async function editorLanguageImportFailure() {
  const p = await start(["broken.py"]);
  const { page } = p;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await p.show();
  await page.locator(".editor-entry.file").waitFor();
  const held = await holdLanguage(page);
  await p.choose("broken.py", "return");
  const chunk = await held.wait();
  try {
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.insertText(" 42");
    await page.click("#editor-save");
    await p.ok("saved while the grammar was loading", () => page.evaluate(() => fake.saved[0]), "return 42");
    const failed = page.waitForEvent("requestfailed", (request) => request.url() === chunk);
    held.release(true);
    await failed;
    await p.content.focus();
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.insertText(" + 1");
    await page.click("#editor-save");
    await p.ok("saved after the grammar failed", () => page.evaluate(() => fake.saved[1]), "return 42 + 1");
    assert.equal(await p.content.locator("span").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    held.release();
  }
}

export async function editorLanguagePreservesInput() {
  const p = await start(["slow.py"]);
  const { page } = p;
  const cdp = await page.context().newCDPSession(page);
  await p.show();
  await page.locator(".editor-entry.file").waitFor();
  const held = await holdLanguage(page);
  await p.choose("slow.py", "return");
  const chunk = await held.wait();
  try {
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.insertText(" ");
    await p.ok("draft while the grammar is still downloading", () => page.evaluate(() => fake.drafts["w0/slow.py"]?.text), "return ");
    await cdp.send("Input.imeSetComposition", { text: "ㅎ", selectionStart: 1, selectionEnd: 1 });
    await p.ok("starting Hangul composition", () => p.content.innerText(), "return ㅎ");
    const editor = await p.content.elementHandle();
    held.release();
    await page.evaluate(async (chunk) => {
      await import(chunk);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, chunk);
    assert.equal(await p.token("return").count(), 0, "highlighting waits for the IME");
    await cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 });
    await cdp.send("Input.insertText", { text: "한" });
    await p.token("return").waitFor();
    assert(await editor.evaluate((dom) => dom === document.activeElement));
    assert.equal(await p.content.innerText(), "return 한");
    await page.keyboard.insertText("!");
    assert.equal(await p.content.innerText(), "return 한!");
    let undos = 0;
    while (undos < 3 && await p.content.innerText() !== "return") {
      await page.keyboard.press("Meta+z");
      undos++;
    }
    assert.equal(await p.content.innerText(), "return", "undo reaches the original document");
    for (let i = 0; i < undos; i++) await page.keyboard.press("Meta+Shift+z");
    await p.ok("redo history survived", () => p.content.innerText(), "return 한!");
    await p.ok("dirty indicator survived", () => page.locator("#editor-save").isEnabled());
    await p.ok("latest draft survived", () => page.evaluate(() => fake.drafts["w0/slow.py"]?.text), "return 한!");
    await page.click("#editor-save");
    await p.ok("saved exact Korean text", () => page.evaluate(() => fake.saved[0]), "return 한!");
  } finally {
    held.release();
  }
}

export async function editorLanguageContrast() {
  for (const colorScheme of ["light", "dark"]) {
    const p = await start(["colors.py"], { colorScheme });
    await p.show();
    await p.choose("colors.py", 'return "forest", True, 42 # note');
    await p.token("return").waitFor();
    for (const contrast of ["no-preference", "more"]) {
      await p.page.emulateMedia({ contrast });
      const ratios = await p.content.evaluate((dom) => {
        const luminance = (color) => color.match(/\d+/g).slice(0, 3)
          .map((channel) => Number(channel) / 255)
          .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
          .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
        const background = luminance(getComputedStyle(dom.querySelector(".cm-activeLine")).backgroundColor);
        return [...dom.querySelectorAll(".cm-line span")].map((span) => {
          const foreground = luminance(getComputedStyle(span).color);
          return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
        });
      });
      assert(ratios.length >= 5 && ratios.every((ratio) => ratio >= (contrast === "more" ? 7 : 4.5)),
        `${colorScheme} ${contrast} ${ratios.join(", ")}`);
      assert(await p.colored("return"), `syntax color remains visible in ${colorScheme} ${contrast}`);
      await p.shot(`editor-language-${colorScheme}-${contrast}`);
    }
  }
}
