import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { github, languages, route, routes } from "./config.mjs";
import { pageContext } from "./html.mjs";
import { preview } from "./preview.mjs";
import { resolvePlatforms } from "./releases.mjs";

const { chromium } = createRequire(join(resolve(process.env.MOSSBAND_PLAYWRIGHT ?? "."), "package.json"))("playwright-core");
const capture = process.env.MOSSBAND_SITE_SHOTS;
const only = process.env.MOSSBAND_SITE_SCENARIO;
const cpu = Number(process.env.MOSSBAND_E2E_CPU_RATE ?? 1);
const software = process.env.MOSSBAND_E2E_SOFTWARE_GPU === "1";
const angle = process.platform === "linux" ? "swiftshader-webgl" : "swiftshader";
const chromeArgs = software ? ["--use-gl=angle", "--use-angle=" + angle, "--enable-unsafe-swiftshader"] :
  ["--use-gl=angle", "--use-angle=metal", "--enable-gpu", "--enable-unsafe-swiftshader"];
const { server, origin } = await preview();
const browser = await chromium.launch({
  // The checks install full Chromium without the separate headless shell.
  channel: process.env.MOSSBAND_CHROMIUM ? undefined : "chromium",
  executablePath: process.env.MOSSBAND_CHROMIUM,
  args: chromeArgs,
});
console.log("Chromium " + browser.version() + ", CPU rate " + cpu + "x, " + (software ? "software WebGL" : "default WebGL"));
const home = origin + "/MossBand/";
const show = (page, lang, name) => page.goto(home + route(lang, name));
const mobileAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const browserProblems = [];
const requests = [];

async function open(options = {}) {
  const context = await browser.newContext({ locale: "en-US", ...options });
  context.setDefaultTimeout(20_000);
  await context.addInitScript(() => {
    window.policyErrors = [];
    window.addEventListener("securitypolicyviolation", event => {
      window.policyErrors.push([event.violatedDirective, event.blockedURI]);
    });
  });
  await context.route("**/*", async request => {
    const url = request.request().url();
    if (new URL(url).origin !== origin) {
      browserProblems.push("Third-party request: " + url);
      return request.abort();
    }
    requests.push(url);
    await request.continue();
  });
  const page = await context.newPage();
  page.on("pageerror", error => browserProblems.push(error.message));
  page.on("response", response => {
    if (!response.ok() && !response.url().includes("/unknown/")) browserProblems.push(response.status() + " " + response.url());
  });
  const session = await context.newCDPSession(page);
  if (cpu !== 1) await session.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  return { context, page, session };
}

async function renderAll() {
  const sizes = capture ? [
    ["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 960 }],
  ] : [["phone", { width: 360, height: 800 }], ["desktop", { width: 1920, height: 1050 }]];
  const combinations = capture ? new Set(["light", "dark"]) : new Set(["light"]);
  if (capture) await mkdir(capture, { recursive: true });
  for (const [device, viewport] of sizes) {
    for (const colorScheme of combinations) {
      const { context, page, session } = await open({
        viewport, colorScheme, reducedMotion: "reduce",
        ...(device === "phone" ? { userAgent: mobileAgent, isMobile: true, hasTouch: true } : {}),
      });
      try {
        for (const lang of languages) {
          for (const name of routes) {
            await show(page, lang, name);
            const data = await page.evaluate(() => ({
              lang: document.documentElement.lang,
              width: document.documentElement.scrollWidth,
              viewport: document.documentElement.clientWidth,
              error: window.policyErrors,
              heading: document.querySelector("h1")?.textContent,
            }));
            assert.equal(data.lang, lang);
            assert(data.heading, "Missing page heading");
            assert.deepEqual(data.error, []);
            assert(data.width <= data.viewport + 1, "Horizontal overflow: " + page.url() + " at " + device);
            const tree = await session.send("Accessibility.getFullAXTree");
            assert(tree.nodes.some(node => node.role.value === "heading" && node.name?.value === data.heading), "Unannounced title");
            assert(tree.nodes.some(node => node.role.value === "navigation"), "Missing navigation landmark");
            assert.deepEqual(await context.cookies(), []);
            if (capture) {
              await page.evaluate(async () => {
                for (const img of document.querySelectorAll("img[loading=lazy]")) {
                  if (img.getClientRects().length) img.loading = "eager";
                }
                await Promise.all(Array.from(document.images).filter(img => img.getClientRects().length && img.src).map(img => img.decode()));
              });
              await page.screenshot({ path: join(capture, [lang, name, device, colorScheme].join("-") + ".jpg"), fullPage: true, type: "jpeg", quality: 80 });
            }
          }
        }
      } finally {
        await context.close();
      }
    }
  }
  console.log("Rendered every page in both languages at phone and desktop widths" + (capture ? " with both colour schemes" : ""));
}

async function controls() {
  const { context, page } = await open({ viewport: { width: 720, height: 900 }, colorScheme: "dark", reducedMotion: "reduce" });
  try {
    await show(page, "ko", "home");
    const overflow = await page.evaluate(() => {
      document.documentElement.style.zoom = "2";
      return document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
    });
    assert.equal(overflow, false, "200% CSS zoom overflows");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.className), "skip");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "main");
    const first = page.locator("#demo-tab-forest");
    await first.focus();
    await first.press("ArrowRight");
    assert.equal(await page.locator("#demo-tab-terminal").getAttribute("aria-selected"), "true");
    assert.equal(await page.locator("#demo-terminal").isVisible(), true);
    await page.locator("#demo-tab-terminal").press("End");
    assert.equal(await page.locator("#demo-tab-news").getAttribute("aria-selected"), "true");
    const photo = page.locator("[data-photo-title]").first();
    await photo.click();
    await page.locator("#photo-view[open]").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#photo-view").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement === document.querySelector("[data-photo-title]"));
    assert.equal(await photo.evaluate(node => node === document.activeElement), true);
    await page.locator("summary").first().focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("details").first().getAttribute("open"), "");
    const lang = page.locator("header a[hreflang=en]");
    await lang.click();
    await page.waitForURL(home);
    const download = page.locator("[data-download]");
    assert.match(await download.textContent(), /download/i);
    await page.goto(origin + "/MossBand/unknown/path/");
    await page.locator("header a.brand").click();
    await page.waitForURL(home);
    await page.goto(origin + "/unknown/path/");
    await page.locator("header a.brand").click();
    await page.waitForURL(origin + "/");
  } finally {
    await context.close();
  }
  console.log("Keyboard tabs, screenshot dialog, FAQ, 200% CSS zoom, language switch and mounted 404 navigation passed");
}

async function downloadRecommendations() {
  const file = "Mossband-0.1.0-macos-arm64.zip";
  const release = { tag_name: "v0.1.0", assets: [{
    name: file, state: "uploaded", size: 12345678, digest: "sha256:" + "a".repeat(64),
    browser_download_url: github + "/releases/download/v0.1.0/" + file,
  }] };
  const visitors = [
    { name: "iPhone", agent: mobileAgent, platform: "iPhone" },
    { name: "Windows", platform: "Win32", hints: { platform: "Windows", architecture: "x86", bitness: "64" } },
    { name: "Mac Apple Silicon", platform: "MacIntel", hints: { platform: "macOS", architecture: "arm" } },
    { name: "Mac Intel", platform: "MacIntel", hints: { platform: "macOS", architecture: "x86" } },
    { name: "Mac without architecture hints", platform: "MacIntel" },
    { name: "Linux", platform: "Linux x86_64" },
    { name: "Android", agent: "Mozilla/5.0 (Linux; Android 15) Chrome/159.0.0.0 Mobile", platform: "Linux armv8l" },
    { name: "Mac Apple Silicon without JavaScript", platform: "MacIntel", hints: { platform: "macOS", architecture: "arm" }, noScript: true },
  ];
  for (const visitor of visitors) {
    const { context, page } = await open({ userAgent: visitor.agent, javaScriptEnabled: !visitor.noScript });
    try {
      await page.addInitScript(({ platform, hints }) => {
        Object.defineProperty(navigator, "platform", { value: platform });
        Object.defineProperty(navigator, "userAgentData", {
          value: hints ? { platform: hints.platform, getHighEntropyValues: async () => hints } : undefined,
        });
      }, visitor);
      for (const [ready, releases] of [[false, []], [true, [release]]]) {
        for (const lang of languages) {
          const html = pageContext(lang, "home", { stars: null }).home(resolvePlatforms(releases));
          const path = home + route(lang, "home");
          await page.route(path, request => request.fulfill({ contentType: "text/html", body: html }), { times: 1 });
          await show(page, lang, "home");
          const button = page.locator("[data-download]");
          const eligible = ready && !visitor.noScript && visitor.hints?.architecture === "arm" && visitor.hints.platform === "macOS";
          const fallback = lang === "ko" ? "다운로드 환경 보기" : "See available downloads";
          const label = lang === "ko" ? "macOS Apple Silicon용 다운로드" : "Download for macOS Apple Silicon";
          assert.equal(await button.textContent(), eligible ? label : fallback, visitor.name + " · " + lang + (ready ? " · v0.1.0" : " · no release"));
          assert.equal(await button.evaluate(node => node.href), home + route(lang, "download") + (eligible ? "#mac-arm64" : ""));
        }
      }
    } finally {
      await context.close();
    }
  }
  console.log("Home download labels and destinations passed in both locales with no release and mocked v0.1.0");
}

async function feedback() {
  const { context, page } = await open();
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const singlePage = process.env.MOSSBAND_SITE_SINGLE_PAGE === "1";
    if (singlePage) {
      await page.addInitScript(() => {
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (!this.href.startsWith("https://github.com/petercorders/MossBand/issues/new?")) return click.call(this);
          window.issueDestination = { url: this.href, target: this.target, rel: this.rel };
        };
      });
    } else {
      await context.route("https://github.com/petercorders/MossBand/issues/new?**", request =>
        request.fulfill({ status: 200, contentType: "text/html", body: "<title>Mock GitHub destination</title>" }));
    }
    await show(page, "ko", "report");
    await page.locator("#bug-title").fill("예시 & suggestion?");
    await page.locator("#bug-versions").fill("Mossband 0.1.0");
    await page.locator("#bug-reproduce").fill("Open orchard\nSelect a worktree");
    await page.locator("#bug-result").fill("Expected 꽃\nActual 🌱");
    const destination = singlePage ? null : context.waitForEvent("page");
    await page.locator('button[type="submit"]').click();
    let to;
    if (singlePage) {
      const handoff = await page.waitForFunction(() => window.issueDestination);
      const target = await handoff.jsonValue();
      assert.equal(target.target, "_blank");
      assert.match(target.rel, /noopener/);
      to = new URL(target.url);
    } else {
      const popup = await destination;
      await popup.waitForURL(/issues\/new/);
      assert.equal(await popup.evaluate(() => window.opener === null), true);
      to = new URL(popup.url());
      await popup.close();
    }
    assert.equal(to.searchParams.get("template"), "bug_report.yml");
    assert.equal(to.searchParams.get("title"), "예시 & suggestion?");
    assert.equal(to.searchParams.get("reproduce"), "Open orchard\nSelect a worktree");
    assert.equal(await page.locator("#bug-result").inputValue(), "Expected 꽃\nActual 🌱");
    await page.locator('input[name=kind][value=proposal]').check();
    await page.locator("#proposal-title").fill("Suggest a grove");
    const long = "숲🌱".repeat(1200);
    await page.locator("#proposal-problem").fill(long);
    await page.locator("#proposal-proposal").fill("Improve wayfinding");
    await page.locator('button[type="submit"]').click();
    await page.locator("#report-fallback").waitFor();
    assert((await page.locator("#report-text").inputValue()).includes(long));
    await page.locator("#report-copy").click();
    await page.locator("#report-status").getByText("복사했습니다.").waitFor();
    assert((await page.evaluate(() => navigator.clipboard.readText())).includes(long));
    assert.equal(new URL(await page.locator("#report-blank").getAttribute("href")).searchParams.get("template"), "feature_request.yml");
    assert.equal(await page.evaluate(() => [localStorage.length, sessionStorage.length].join(",")), "0,0");
    await page.locator('input[name=kind][value=bug]').check();
    assert.equal(await page.locator("#bug-title").inputValue(), "예시 & suggestion?");
  } finally {
    await context.close();
  }
  console.log("Feedback field prefill, new tab isolation, long-text fallback and draft retention passed");
}

async function live() {
  const { context, page, session } = await open({ viewport: { width: 1440, height: 1000 }, locale: "ko-KR" });
  try {
    await context.addInitScript(() => {
      window.draws = 0;
      const clear = WebGL2RenderingContext.prototype.clear;
      WebGL2RenderingContext.prototype.clear = function (...args) {
        if (this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) === null) window.draws++;
        return clear.apply(this, args);
      };
    });
    const { gpu } = await session.send("SystemInfo.getInfo").catch(() => ({ gpu: null }));
    const since = requests.length;
    await show(page, "en", "home");
    assert(!requests.slice(since).some(url => url.includes("/demo/")), "Demo loaded before visitor requested it");
    await page.locator("#demo-live").click();
    const frame = page.frameLocator(".demo-live-stage iframe");
    await frame.locator("html[data-demo-ready=true]").waitFor({ state: "attached" });
    assert.equal(await frame.locator("html").getAttribute("lang"), "en");
    for (const view of ["terminal", "wait", "search", "changes", "news", "forest"]) {
      await page.locator("#demo-tab-" + view).click();
      await frame.locator('html[data-demo-view="' + view + '"]').waitFor({ state: "attached" });
      if (view === "terminal") await frame.locator(".xterm").waitFor();
      if (view === "wait") await frame.locator("#robot-bubble:not([hidden])").waitFor();
      if (view === "changes") await frame.locator("#changes-patch").getByText(/pear tree/).first().waitFor();
    }
    const gl = await frame.locator("#floor").evaluate(canvas => {
      const context = canvas.getContext("webgl2");
      const extension = context?.getExtension("WEBGL_debug_renderer_info");
      return extension && context.getParameter(extension.UNMASKED_RENDERER_WEBGL);
    });
    if (software) assert.match(gl ?? "", /SwiftShader|llvmpipe/i);
    await page.locator(".demo-live-stage").scrollIntoViewIfNeeded();
    const child = page.frames().find(item => item.url().includes("/demo/"));
    await child.waitForFunction(() => !document.hidden && window.draws > 0);
    await page.locator("footer").scrollIntoViewIfNeeded();
    await child.waitForFunction(() => document.hidden);
    const stop = await page.evaluate(async () => {
      const frame = document.querySelector(".demo-live-stage iframe").contentWindow;
      await new Promise(requestAnimationFrame);
      const start = frame.draws;
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      return frame.draws - start;
    });
    assert.equal(stop, 0, "Forest kept rendering off screen");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator(".demo-live-stage").scrollIntoViewIfNeeded();
    await frame.locator("#still").waitFor({ state: "hidden" });
    assert.equal(await child.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches), true);
    assert.deepEqual(await child.evaluate(() => window.policyErrors), []);
    await page.locator("#demo-live").click();
    assert.equal(await page.locator("iframe").count(), 0);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.locator("#demo-live").waitFor({ state: "hidden" });
    console.log("Six app views, deferred loading, reduced motion, narrow fallback and zero offscreen draws passed. Renderer " + (gl ?? gpu?.auxAttributes?.glRenderer));
    await context.close();
    const { context: noGL, page: fallback } = await open({ viewport: { width: 1300, height: 900 } });
    try {
      await noGL.addInitScript(() => {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
          if (type.startsWith("webgl")) return null;
          return get.call(this, type, ...args);
        };
        // The app intentionally logs a Three.js WebGL error in this configuration.
      });
      await show(fallback, "en", "home");
      await fallback.locator("#demo-live").click();
      await fallback.getByText("The live forest needs WebGL", { exact: false }).waitFor();
      assert.equal(await fallback.locator("iframe").count(), 0);
      await fallback.locator("#demo-forest img").waitFor();
    } finally {
      await noGL.close();
    }
    console.log("No-WebGL screenshot fallback passed");
  } finally {
    await context.close();
  }
}

async function measurement() {
  const { context, page, session } = await open({ viewport: { width: 390, height: 844 }, userAgent: mobileAgent,
    isMobile: true, hasTouch: true, reducedMotion: "reduce" });
  try {
    await session.send("Network.enable");
    await session.send("Network.setCacheDisabled", { cacheDisabled: true });
    await session.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 200000, uploadThroughput: 93750 });
    await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await context.addInitScript(() => {
      window.vitals = { lcp: 0, cls: 0, blocking: 0 };
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) window.vitals.lcp = entry.startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.vitals.cls += entry.value;
      }).observe({ type: "layout-shift", buffered: true });
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) window.vitals.blocking += Math.max(0, entry.duration - 50);
      }).observe({ type: "longtask", buffered: true });
    });
    const measurements = [];
    for (const lang of languages) {
      for (let trial = 1; trial <= 3; trial++) {
        await show(page, lang, "home");
        await page.locator("#demo-forest img").evaluate(img => img.decode());
        await page.waitForFunction(() => window.vitals.lcp > 0 && performance.getEntriesByName("first-contentful-paint").length > 0);
        const sample = await page.evaluate(() => {
          const nav = performance.getEntriesByType("navigation")[0];
          const resources = performance.getEntriesByType("resource");
          const all = [nav, ...resources];
          return {
            language: document.documentElement.lang,
            ttfbMs: nav.responseStart, fcpMs: performance.getEntriesByName("first-contentful-paint")[0].startTime,
            lcpMs: window.vitals.lcp, cls: window.vitals.cls, longTaskBlockingMs: window.vitals.blocking,
            resourceCount: all.length, transferBytes: all.reduce((sum, timing) => sum + timing.transferSize, 0),
            compressedBodyBytes: all.reduce((sum, timing) => sum + timing.encodedBodySize, 0),
            decodedBodyBytes: all.reduce((sum, timing) => sum + timing.decodedBodySize, 0),
            resources: all.map(({ name, encodedBodySize }) => [new URL(name).pathname, encodedBodySize]),
          };
        });
        measurements.push({ trial, ...sample });
      }
    }
    if (capture) await writeFile(join(capture, "timings.json"), JSON.stringify(measurements, null, 2) + "\n");
    console.log(JSON.stringify(measurements, null, 2));
  } finally {
    await context.close();
  }
}
try {
  for (const scenario of [renderAll, controls, downloadRecommendations, feedback, live, measurement]) {
    if (only ? only === scenario.name : scenario !== measurement || capture) await scenario();
  }
  assert.deepEqual(browserProblems, []);
} finally {
  await browser.close();
  server.close();
}
