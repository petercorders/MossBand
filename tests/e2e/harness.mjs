// Drives the built window code with a fake backend in headless Chromium.
//   npm run build && MOSSBAND_PLAYWRIGHT=<folder with node_modules/playwright-core> node tests/e2e/run.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dist = process.env.MOSSBAND_DIST ?? path.join(root, "dist");
export const shots = process.env.MOSSBAND_SHOTS ?? path.join(root, "src-tauri/target/qa/e2e");
const { chromium } = createRequire(path.join(process.env.MOSSBAND_PLAYWRIGHT ?? root, "/"))("playwright-core");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

fs.mkdirSync(shots, { recursive: true });
const server = http.createServer((request, response) => {
  const file = path.join(dist, request.url === "/" ? "index.html" : request.url);
  if (!fs.existsSync(file)) return response.writeHead(404).end();
  response.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" }).end(fs.readFileSync(file));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({
  executablePath: process.env.MOSSBAND_CHROMIUM, args: ["--use-angle=metal", "--enable-gpu"],
});
const names = ["이끼", "물레", "여울", "고사리", "바위", "개울", "솔잎", "버섯", "안개", "도토리", "나루", "이슬"];

export async function open(options = {}) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 840 }, ...options })).newPage();
  page.on("pageerror", (error) => { console.log("PAGE ERROR", error.message); process.exitCode = 1; });
  await page.addInitScript((names) => {
    const fake = window.fake = {
      calls: 0, fail: false, states: names.map(() => "running"), reports: names.map(() => "test"), waits: names.map(() => null),
      log: [], hold: null,
      // What the app would do on quit. `ending` lists the sessions, `agreed` what the user accepted.
      ending: [], unreadable: false, holdEnding: null, agreed: null, checks: 0, closed: 0, saved: [], unsaved: [],
      // Like terminal.rs: an approval lists nothing and starts nothing until it is taken back.
      shuttingDown: false, holdApprove: null, destroyFails: false, attach: { id: 1, state: "running" },
    };
    window.hiddenNow = false;
    Object.defineProperty(document, "hidden", { get: () => window.hiddenNow });
    document.hasFocus = () => true;
    window.isTauri = true;
    const callbacks = [];
    const closing = [];
    window.requestClose = () => { for (const id of closing) callbacks[id]({ event: "tauri://close-requested", id, payload: null }); return closing.length; };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "office" }, currentWebview: { windowLabel: "office", label: "office" } },
      transformCallback: (callback) => callbacks.push(callback) - 1,
      invoke: async (cmd, args) => {
        if (cmd === "plugin:event|listen") { if (args.event === "tauri://close-requested") closing.push(args.handler); return args.handler; }
        if (cmd === "plugin:window|destroy") { if (fake.destroyFails) throw "destroy failed"; fake.closed++; return null; }
        if (cmd === "quit_check") {
          fake.checks++;
          if (fake.unreadable) throw "lost";
          const now = fake.shuttingDown ? [] : structuredClone(fake.ending);
          if (fake.holdEnding) await fake.holdEnding;
          return now;
        }
        if (cmd === "quit_unsaved") { fake.unsaved.push(args.unsaved); return null; }
        if (cmd === "quit_approve") {
          if (fake.unreadable) throw "lost";
          if (args.ids.length && fake.holdApprove) await fake.holdApprove;
          const approved = fake.shuttingDown || fake.ending.every(({ id }) => args.ids.includes(id));
          if (approved) { fake.agreed = args.ids; fake.shuttingDown = true; }
          return approved;
        }
        if (cmd === "quit_cancel") { fake.shuttingDown = false; return null; }
        if (cmd === "editor_list") return { entries: [{ name: "readme.txt", directory: false }], limited: false };
        if (cmd === "editor_read") return { text: "hello\n", version: "1" };
        if (cmd === "editor_version") return "1";
        if (cmd === "editor_save") { if (fake.holdSave) await fake.holdSave; fake.saved.push(args.text); return "1"; }
        if (cmd === "office_snapshot") return { projectCount: 1, warnings: [], rooms: names.map((name, i) => ({ id: "w" + i, name, project: "숲", branch: "b" + i, path: "/x/" + i, state: fake.states[i] })) };
        if (cmd === "terminal_activity") {
          fake.calls++;
          if (fake.fail) throw "lost";
          const now = Object.fromEntries(names.map((_, i) => ["w" + i, { report: fake.reports[i], waiting: fake.waits[i] && { kind: fake.waits[i][0], seconds: Math.floor(fake.waits[i][1] + (performance.now() - fake.waits[i][2]) / 1000) } }]));
          if (fake.hold) await fake.hold;
          return now;
        }
        fake.log.push(cmd);
        if (cmd === "terminal_attach") return fake.attach;
        if (cmd === "terminal_start") {
          if (fake.shuttingDown) throw "앱을 종료하는 중입니다.";
          return { id: 2, state: "running" };
        }
        if (cmd === "terminal_read") return new Uint8Array([0]).buffer;
        return null;
      },
    };
  }, names);
  await page.goto(url);
  await page.waitForSelector(".resident:not([hidden])", { state: "attached" });
  const p = {
    page,
    set: (i, r) => page.evaluate(([i, r]) => { fake.reports[i] = r; }, [i, r]),
    see: (i) => page.evaluate((i) => {
      const b = document.querySelector(`.resident[data-desk=w${i}]`);
      const m = new DOMMatrix(getComputedStyle(b).transform);
      return { x: m.e, y: m.f, out: b.hasAttribute("data-outing"), log: b.hasAttribute("data-log-seat"), label: b.getAttribute("aria-label"), mark: b.dataset.waiting, hidden: b.hidden };
    }, i),
    wait: (i, kind, seconds = 0) => page.evaluate(([i, k, s]) => { fake.waits[i] = k && [k, s, performance.now()]; }, [i, kind, seconds]),
    rows: () => page.$$eval("#attention-list li", (all) => all.map((li) => li.innerText.replace(/\s+/g, " "))),
    focus: () => page.evaluate(() => { const a = document.activeElement; return a.id || a.dataset.caller || a.className || a.tagName; }),
    count: () => page.evaluate(() => document.querySelector("#attention").hidden ? null : document.querySelector("#attention-toggle").textContent),
    ok: async (what, test, want = true, ms = 6000) => {
      const end = Date.now() + ms;
      for (;;) {
        const got = await test();
        try { assert.deepEqual(got, want); return; } catch { if (Date.now() > end) throw new Error(`${what}: ${JSON.stringify(got)}`); }
        await page.waitForTimeout(60);
      }
    },
    until: async (i, want, ms = 15000) => {
      const end = Date.now() + ms;
      for (;;) {
        const s = await p.see(i);
        if (want(s)) return s;
        assert(Date.now() < end, JSON.stringify(s));
        await page.waitForTimeout(100);
      }
    },
    shot: (name) => page.screenshot({ path: path.join(shots, `${name}.png`) }),
  };
  return p;
}

export async function close() {
  await browser.close();
  server.close();
}
