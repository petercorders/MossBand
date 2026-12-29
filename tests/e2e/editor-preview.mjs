import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const headings = "# 이끼숲 작업 기록";
const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="660" viewBox="0 0 1100 660"><title>숲 산책로</title><rect width="1100" height="660" fill="#e9ecd2"/><circle cx="790" cy="198" r="97" fill="#e7b86c"/><path d="M0 498 Q180 194 370 400 T734 339 T1100 410 V660 H0Z" fill="#426752"/><path d="M0 582 Q354 399 586 540 T1100 486 V660 H0Z" fill="#668b71"/><path d="M467 660 Q405 600 622 545 Q676 527 648 512 Q700 529 641 552 Q497 615 609 660Z" fill="#ecdfad"/><text x="78" y="120" fill="#233e32" font-size="43">이끼숲 산책로</text><text x="81" y="164" fill="#375743" font-size="26">북쪽 능선에서 바라본 저녁</text></svg>';
const rich = [
  headings, "", "북쪽 능선에서 시작해 **물레방아**까지 이어지는 길입니다. [안내 문서](안내.txt)에서 일정을 확인하세요.", "",
  "## 출발 전 확인", "", "- [x] 지도와 표지판 확인", "- [ ] 하천 수위 기록", "",
  "> 안개가 짙으면 나루터에서 쉬었다가 다시 출발합니다.", "",
  "| 구간 | 시간 | 상태 |", "| --- | --- | --- |", "| 출발 → 능선 | 25분 | 확인 |", "| 능선 → 나루 | 40분 | 예정 |", "",
  "~~~typescript", 'const route = { name: "이끼숲", minutes: 65 };', 'console.log(route.name);', "~~~", "",
  "![북쪽 능선에서 본 이끼숲](산책로.svg)", "", "## 다음 기록", "",
  ...Array.from({ length: 34 }, (_, i) => "숲길 " + (i + 1) + "번째 구간을 기록합니다.\n"),
].join("\n");

const blocked = [
  '<script src="/preview-probe/script.js"></script>',
  '<img src="/preview-probe/raw.png" onerror="window.previewRan = true">',
  '<style>@import "/preview-probe/style.css"; @font-face { font-family: hostile; src: url(/preview-probe/font.woff) }</style>',
  '<iframe src="/preview-probe/frame"></iframe>',
  '<!-- 원문에 남는 주석 -->', "",
  "![](https://preview.invalid/remote.png) ![](//preview.invalid/remote.png)",
  "![](/preview-probe/root.png) ![](data:image/png;base64,AA==) ![](file:///tmp/bad.png)",
  "![](%2e%2e/secret.png) ![](inside/%2e%2e/%2e%2e/secret.png) ![](%252e%252e/secret.png)",
  "![](.env.svg) ![](linked.png) ![](foreign.svg) ![](stylesheet.svg) ![](entity.svg) ![](deep.svg) ![](oversize.svg)", "",
  "[스크립트](javascript:invalid) [파일](file:///tmp/private) [사용자](https://user@127.0.0.1/)",
  "[등록 주소](https://example.org/a?q=b) [안내](안내.txt) [missing][reference]",
].join("\n");

async function start(files, options = {}) {
  const p = await open({ previewPolicy: true, ...options });
  const { page } = p;
  await page.evaluate(({ files, drawing }) => {
    fake.folders = { "": { entries: Object.keys(files).map((name) => ({ name, directory: false })) } };
    for (const [name, text] of Object.entries(files)) fake.files["w0/" + name] = text;
    const fixture = document.createElement("canvas");
    fixture.width = 1100;
    fixture.height = 660;
    const context = fixture.getContext("2d");
    context.fillStyle = "#426752";
    context.fillRect(0, 0, 1100, 660);
    context.fillStyle = "#e7b86c";
    context.beginPath();
    context.arc(790, 218, 105, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = "#f2efdc";
    context.font = "58px sans-serif";
    context.fillText("이끼숲 저녁 기록", 90, 214);
    const png = Uint8Array.from(atob(fixture.toDataURL().split(",")[1]), (char) => char.charCodeAt(0));
    const svg = (fragment) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 110 66">' + fragment + "</svg>";
    const vectors = {
      "산책로.svg": drawing,
      "foreign.svg": svg('<image href="/preview-probe/vector.png"/><script>window.previewRan = true</script>'),
      "stylesheet.svg": svg('<style>@import "/preview-probe/vector.css";</style>'),
      "entity.svg": '<!DOCTYPE svg SYSTEM "/preview-probe/svg.dtd">' + svg(""),
      "deep.svg": svg("<g>".repeat(40) + "</g>".repeat(40)),
      "oversize.svg": '<svg width="32768" height="2"/>',
    };
    window.previewCalls = [];
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (name, data) => {
      if (name === "editor_web_link") {
        previewCalls.push(data.url);
        return;
      }
      if (name !== "editor_image") return original(name, data);
      previewCalls.push(data.path);
      await fake.held["image:" + data.path];
      const text = vectors[data.path];
      const bytes = text ? new TextEncoder().encode(text) : data.path === "저녁.png" ? png : undefined;
      if (!bytes) throw { code: "fileBlocked" };
      const message = new Uint8Array(8 + bytes.byteLength);
      const header = new DataView(message.buffer);
      header.setUint32(0, text ? 0 : window.fixtureDecodeCost ?? 1100 * 660, true);
      header.setUint32(4, bytes.byteLength, true);
      message.set(bytes, 8);
      return message.buffer;
    };
  }, { files, drawing });
  await page.selectOption("#room-select", "w0");
  await page.locator(".worksite[data-desk=w0]").click();
  await page.click("#robot-open");
  await page.click("#terminal-files");
  const file = async (name) => {
    await page.locator(".editor-entry").getByText(name, { exact: true }).click();
    await page.waitForFunction((name) => document.querySelector("#editor-path").title === name, name);
  };
  return { ...p, file, article: page.locator(".editor-reading"), preview: page.locator("#editor-read") };
}

export async function editorPreviewMarkdown() {
  const p = await start({ "기록.md": rich, "안내.txt": "출발 시간 09:30", "저녁.png": "" });
  const { page, file, article, preview } = p;
  await file("기록.md");
  await page.locator(".cm-content").press("Meta+ArrowDown");
  await page.keyboard.insertText("\n\n한글 수정");
  await page.keyboard.press("Meta+Shift+v");
  await article.getByRole("heading", { name: "이끼숲 작업 기록", exact: true }).waitFor();
  assert.match(await article.textContent(), /한글/);
  assert.equal(await article.locator("li input:disabled").count(), 2);
  assert.equal(await article.locator("li input").first().isChecked(), true);
  assert.equal(await article.locator("li input").last().isChecked(), false);
  assert.equal(await article.getByRole("columnheader").count(), 3);
  assert.equal(await article.locator("blockquote").count(), 1);
  assert.match(await article.locator("pre code").textContent(), /65 };\nconsole\.log/);
  assert(await article.locator("pre code span").count() > 1);
  await article.getByRole("img", { name: "북쪽 능선에서 본 이끼숲" }).waitFor();
  await article.evaluate((element) => {
    const image = element.querySelector("img").getBoundingClientRect();
    element.scrollTop += image.top - element.getBoundingClientRect().top + image.height * 0.75;
  });
  const scroll = async () => article.evaluate((element) => element.scrollTop);
  const before = await scroll();
  assert(await article.evaluate((element) => {
    const image = element.querySelector("img").getBoundingClientRect();
    const top = element.getBoundingClientRect().top;
    return image.top < top && top < image.bottom;
  }), "the leading edge of the reading view is inside the image");
  await preview.click();
  await page.locator(".cm-content:visible").waitFor();
  await preview.click();
  await article.getByRole("img").waitFor();
  assert(Math.abs(await scroll() - before) <= 3, "reading position across mode changes");
  await file("저녁.png");
  await file("기록.md");
  await article.getByRole("img").waitFor();
  assert(Math.abs(await scroll() - before) <= 3, "reading position across tabs");
  await article.getByRole("link", { name: "안내 문서" }).click();
  await page.locator(".cm-content:visible").getByText("출발 시간 09:30", { exact: true }).waitFor();
  await file("기록.md");
  await page.keyboard.press("Meta+f");
  await page.locator("#editor-search-query:focus").waitFor();
  await page.keyboard.press("Escape");
  await page.click("#editor-save");
  await page.waitForFunction(() => fake.saved[0]?.includes("한글"));
  await page.locator(".editor-tab[data-active] .editor-tab-close").click();
  await file("기록.md");
  assert.equal(await article.count(), 0, "a closed tab forgets its reading mode");
}

export async function editorPreviewHostileContent() {
  const p = await start({ "fixture.md": blocked });
  const { page, file, article, preview } = p;
  const requests = [];
  await page.route(/preview-probe|preview\.invalid/, (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  await file("fixture.md");
  await preview.click();
  const permitted = article.getByRole("link", { name: "등록 주소" });
  await permitted.waitFor();
  await article.and(page.locator(":not([aria-busy])")).waitFor();
  assert(await page.evaluate(() => previewCalls.includes("oversize.svg")));
  assert.equal(await article.locator("img, svg, iframe, script, style").count(), 0);
  const contents = await article.textContent();
  for (const literal of ["<script", "<style>", "<iframe", "<!-- 원문", "[스크립트](javascript", "[missing][reference]", "%2e%2e/secret.png"]) {
    assert(contents.includes(literal), literal);
  }
  assert.equal(await page.evaluate(() => window.previewRan), undefined);
  assert.equal(await permitted.getAttribute("title"), "https://example.org/a?q=b");
  await permitted.evaluate((link) => link.click());
  assert(!(await page.evaluate(() => previewCalls.some((call) => call.startsWith("https:")))));
  await permitted.press("Enter");
  await page.waitForFunction(() => previewCalls.at(-1) === "https://example.org/a?q=b");
  const calls = await page.evaluate(() => previewCalls);
  assert(!calls.some((call) => call === "secret.png" || call.startsWith("../")));
  assert.deepEqual(requests, []);
}

export async function editorPreviewKeepsPositionWhileAnImageReloads() {
  const { page, article, file, preview } = await start({ "기록.md": rich, "안내.txt": "다른 파일" });
  const image = article.getByRole("img", { name: "북쪽 능선에서 본 이끼숲" });
  await file("기록.md");
  await preview.click();
  await image.waitFor();
  const before = await article.evaluate((element) => {
    const picture = element.querySelector("img").getBoundingClientRect();
    element.scrollTop += picture.top - element.getBoundingClientRect().top + picture.height * 0.75;
    return element.scrollTop;
  });
  await file("안내.txt");
  await page.evaluate(() => gate("image:산책로.svg"));
  await file("기록.md");
  await page.waitForFunction(() => previewCalls.length === 2);
  assert.equal(await image.count(), 0);
  await file("안내.txt");
  await page.evaluate(() => fake.release["image:산책로.svg"]());
  await file("기록.md");
  await image.waitFor();
  const after = await article.evaluate((element) => element.scrollTop);
  assert(Math.abs(after - before) <= 3, `expected restored scroll ${before}, got ${after}`);
}

export async function editorPreviewPictureAndCancellation() {
  const p = await start({
    "기록.md": "# 기록\n\n![느린 사진](저녁.png)", "저녁.png": "", "산책로.svg": drawing,
    "닫기.md": "![첫 사진](저녁.png) ![다음 사진](산책로.svg)",
  });
  const { page, article, file, preview } = p;
  await page.evaluate(() => { fake.held["image:저녁.png"] = new Promise((done) => { window.finishPicture = done; }); });
  await file("기록.md");
  await preview.click();
  await page.waitForFunction(() => previewCalls.includes("저녁.png"));
  await preview.click();
  await page.keyboard.insertText("새 기록 ");
  await preview.click();
  await page.waitForFunction(() => previewCalls.length === 2);
  await page.evaluate(() => finishPicture());
  await article.getByRole("img").waitFor();
  assert.equal(await article.getByRole("img").count(), 1);
  assert.match(await article.textContent(), /새 기록/);
  await file("저녁.png");
  const frame = page.locator(".editor-picture-frame");
  const info = page.locator(".editor-picture-bar [role=status]");
  const image = frame.locator("img");
  await image.waitFor();
  assert.match(await info.textContent(), /1100 × 660 픽셀/);
  assert.equal(await page.locator("#editor-save").isVisible(), false);
  assert(await image.evaluate((img) => img.getBoundingClientRect().width < img.naturalWidth));
  await page.getByRole("button", { name: "실제 크기" }).click();
  assert.equal(await image.evaluate((img) => img.getBoundingClientRect().width), 1100);
  assert(await frame.evaluate((el) => el.scrollWidth > el.clientWidth));
  await p.shot("preview-raster-actual");
  await page.evaluate(() => window.chooseLanguage("en"));
  await page.getByRole("button", { name: "Fit to window" }).click();
  assert(await image.evaluate((img) => img.getBoundingClientRect().width < img.naturalWidth));
  await file("산책로.svg");
  await frame.locator("img").waitFor();
  await page.getByRole("button", { name: "Source", exact: true }).click();
  assert.match(await page.locator(".cm-content:visible").textContent(), /<svg/);

  await page.evaluate(() => {
    previewCalls.length = 0;
    fake.held["image:저녁.png"] = new Promise((done) => { window.finishPicture = done; });
  });
  await file("닫기.md");
  await preview.click();
  await page.waitForFunction(() => previewCalls.at(-1) === "저녁.png");
  const closing = await article.elementHandle();
  await page.locator(".editor-tab[data-active] .editor-tab-close").click();
  await page.evaluate(() => finishPicture());
  await page.waitForFunction((preview) => !preview.hasAttribute("aria-busy"), closing);
  await closing.dispose();
  assert.deepEqual(await page.evaluate(() => previewCalls), ["저녁.png"], "closed previews cannot start another image");
}

export async function editorPreviewLargeDocument() {
  const structured = "# 긴 문서\n\n" + "### 구간\n\n**기록**과 `코드`가 있는 문단입니다.\n\n".repeat(1200);
  const plain = Array.from({ length: 5600 }, () => "한글과 English, 🙂. ".repeat(5) + "\n").join("");
  const p = await start({ "긴.md": structured, "매우 긴.md": plain, "다른.txt": "다른 파일" });
  const { page, file, article, preview } = p;
  const results = [];
  for (const [name, source] of [["긴.md", structured], ["매우 긴.md", plain]]) {
    await file(name);
    await page.evaluate(() => {
      const measurement = window.previewFrames = { began: performance.now(), last: performance.now(), max: 0, running: true };
      const sample = (at) => {
        measurement.max = Math.max(measurement.max, at - measurement.last);
        measurement.last = at;
        if (measurement.running) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await preview.click();
    await page.locator(".editor-reading:not([aria-busy])").waitFor();
    if (source === structured) assert.equal(await article.getByRole("heading").count(), 1201);
    else assert.equal(await article.textContent(), source);
    const timing = await page.evaluate(() => {
      previewFrames.running = false;
      return { renderMs: Math.round(performance.now() - previewFrames.began), maxFrameGapMs: Math.round(previewFrames.max) };
    });
    const sourceStart = performance.now();
    await preview.click();
    await page.locator(".cm-content:visible").waitFor();
    timing.sourceMs = Math.round(performance.now() - sourceStart);
    const started = performance.now();
    await page.keyboard.insertText("측정");
    assert.match(await page.locator(".cm-content:visible").textContent(), /측정/);
    timing.inputMs = Math.round(performance.now() - started);
    results.push({ name, bytes: Buffer.byteLength(source), ...timing });
    if (source === structured) {
      // Give the renderer one expired slice after 128 blocks, even on a fast
      // machine. Its next task must yield to work already waiting in the queue.
      await page.evaluate(() => {
        const append = Element.prototype.append;
        const now = performance.now;
        let built = 0;
        let firstTurn;
        Element.prototype.append = function (...nodes) {
          if (this.classList.contains("md-chunk") && nodes[0] instanceof HTMLElement && nodes[0].hasAttribute("data-from")) {
            if (++built === 1) setTimeout(() => { firstTurn = built; }, 0);
          }
          return append.apply(this, nodes);
        };
        performance.now = () => now.call(performance) + (built >= 128 ? 9 : 0);
        window.finishPreviewSlice = () => {
          Element.prototype.append = append;
          performance.now = now;
          return { firstTurn, built };
        };
      });
      await preview.click();
      await article.and(page.locator(":not([aria-busy])")).waitFor();
      const slice = await page.evaluate(() => finishPreviewSlice());
      assert.equal(slice.built, 2401);
      assert(slice.firstTurn > 0 && slice.firstTurn <= 128, JSON.stringify(slice));
    }
    await file("다른.txt");
  }
  console.log("Preview timings", JSON.stringify(results));
}

export async function editorPreviewImageBudgets() {
  const picture = "![숲 사진](저녁.png)";
  const p = await start({ "목록.md": picture.repeat(25), "한도.md": picture.repeat(6), "저녁.png": "" });
  const { page, article, file, preview } = p;
  await file("목록.md");
  await preview.click();
  await article.and(page.locator(":not([aria-busy])")).waitFor();
  assert.equal(await article.getByRole("img").count(), 16);
  assert.equal(await page.evaluate(() => previewCalls.length), 16);
  assert.match(await article.textContent(), /!\[숲 사진\]\(저녁.png\)/);
  await page.evaluate(() => {
    window.fixtureDecodeCost = 16 * 1024 * 1024;
    previewCalls.length = 0;
  });
  await file("한도.md");
  await preview.click();
  await article.and(page.locator(":not([aria-busy])")).waitFor();
  assert.equal(await article.getByRole("img").count(), 2);
  assert.equal(await page.evaluate(() => previewCalls.length), 2);
}

export async function editorPreviewPictures() {
  for (const [label, colorScheme, viewport] of [
    ["light", "light", { width: 1280, height: 840 }],
    ["dark", "dark", { width: 1280, height: 840 }],
    ["narrow", "light", { width: 720, height: 560 }],
  ]) {
    const p = await start({ "기록.md": rich, "산책로.svg": drawing, "안내.txt": "09:30" }, { colorScheme, viewport });
    const { page, file, article, preview } = p;
    if (label === "narrow") await page.evaluate(() => document.documentElement.toggleAttribute("data-large-text", true));
    await file("기록.md");
    await preview.click();
    await article.getByRole("img").waitFor();
    assert(await article.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await p.shot("preview-markdown-" + label);
    if (label === "narrow") {
      await article.locator(".md-table").evaluate((table) => table.scrollIntoView({ block: "start" }));
      await p.shot("preview-markdown-narrow-table");
    }
    await file("산책로.svg");
    await page.locator(".editor-picture-frame img").waitFor();
    await p.shot("preview-picture-" + label);
  }
}
