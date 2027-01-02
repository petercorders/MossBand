// Drives the built window code with a fake backend in headless Chromium.
//   npm run build && MOSSBAND_PLAYWRIGHT=<folder with node_modules/playwright-core> node tests/e2e/run.mjs
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dist = process.env.MOSSBAND_DIST ?? path.join(root, "dist");
export const shots = process.env.MOSSBAND_SHOTS ?? path.join(root, "src-tauri/target/qa/e2e");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

let server, url, browser, macIdentity;
export async function launch({ reportRenderer = false } = {}) {
  const { chromium } = createRequire(path.join(process.env.MOSSBAND_PLAYWRIGHT ?? root, "/"))("playwright-core");
  fs.mkdirSync(shots, { recursive: true });
  const software = process.env.MOSSBAND_E2E_SOFTWARE_GPU === "1";
  // Use SwiftShader for WebGL without putting Chromium's compositor on the same ANGLE driver.
  const softwareAngle = process.platform === "linux" ? "swiftshader-webgl" : "swiftshader";
  browser = await chromium.launch({
    channel: process.env.MOSSBAND_CHROMIUM ? undefined : "chromium",
    executablePath: process.env.MOSSBAND_CHROMIUM,
    args: software
      ? ["--use-gl=angle", `--use-angle=${softwareAngle}`, "--enable-unsafe-swiftshader"]
      : ["--use-gl=angle", "--use-angle=metal", "--enable-gpu", "--enable-unsafe-swiftshader"],
  });
  if (process.platform === "linux") {
    const version = browser.version();
    const major = version.split(".")[0];
    macIdentity = {
      userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
      platform: "MacIntel",
      userAgentMetadata: {
        brands: [{ brand: "Chromium", version: major }],
        fullVersionList: [{ brand: "Chromium", version }],
        platform: "macOS", platformVersion: "10.15.7", architecture: "x86", bitness: "64", model: "", mobile: false,
      },
    };
  }
  server = http.createServer((request, response) => {
    const previewPolicy = request.url === "/?editor-preview-csp";
    const file = path.join(dist, request.url === "/" || previewPolicy ? "index.html" : request.url);
    if (!fs.existsSync(file)) return response.writeHead(404).end();
    if (previewPolicy) {
      const config = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"));
      response.setHeader("content-security-policy", config.app.security.csp);
    }
    response.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" }).end(fs.readFileSync(file));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  url = `http://127.0.0.1:${server.address().port}/`;
  if (reportRenderer) await alone(async function rendererProbe() {
    const cdp = await browser.newBrowserCDPSession();
    const { gpu } = await cdp.send("SystemInfo.getInfo");
    await cdp.detach();
    console.log(`Chromium GPU: ${gpu.auxAttributes?.glRenderer ?? "unavailable"} (${gpu.featureStatus?.webgl2 ?? "WebGL 2 unreported"})`);
    const { page } = await open({ first: true, reducedMotion: "reduce" });
    await page.locator("#self-sign:not([hidden])").waitFor({ state: "attached" });
    const measured = await page.evaluate(async () => {
      const canvas = document.querySelector("#floor");
      const gl = canvas.getContext("webgl2");
      if (!gl || gl.isContextLost()) return null;
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      const clear = gl.clear;
      let pictures = 0;
      gl.clear = function (...args) {
        if (this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) === null) pictures++;
        return clear.apply(this, args);
      };
      const began = performance.now();
      let narrow = false;
      // The empty forest normally stops drawing. Request a fresh layout on each frame.
      while (performance.now() - began < 2000) {
        await new Promise(requestAnimationFrame);
        narrow = !narrow;
        canvas.style.width = narrow ? "calc(100% - 1px)" : "100%";
      }
      return { renderer, fps: pictures * 1000 / (performance.now() - began) };
    });
    const requested = software ? "SwiftShader" : "ANGLE Metal";
    if (!measured) throw new Error(`Requested ${requested}, but the empty forest has no WebGL 2 context`);
    console.log(`Renderer (${requested} requested): ${measured.renderer}. Empty forest redraws: ${measured.fps.toFixed(1)} fps.`);
    if (/swiftshader|llvmpipe|software/i.test(measured.renderer)) console.log("WebGL is using software rendering.");
    else if (!software && !/Metal/i.test(measured.renderer)) console.log("ANGLE Metal was requested but is not reported by WebGL.");
  });
}
const korean = ["이끼", "물레", "여울", "고사리", "바위", "개울", "솔잎", "버섯", "안개", "도토리", "나루", "이슬"];

// A browser keeps only so many 3D views alive and drops the oldest, so a scenario holds one page at
// a time: opening the next one closes it, and so does ending the scenario.
const running = new AsyncLocalStorage();
export function alone(scenario) {
  const own = {};
  return running.run(own, async () => {
    try {
      await scenario();
    } catch (error) {
      // What the window looked like then, for a failure that does not come back.
      const page = own.context?.pages()[0];
      await page?.screenshot({ path: path.join(shots, `failed-${scenario.name}.png`), timeout: 5000 }).catch(() => {});
      const state = await page?.evaluate(() => JSON.stringify({
        focus: document.activeElement?.outerHTML.slice(0, 300), size: [innerWidth, innerHeight], fake, html: document.body.outerHTML,
      })).catch(String);
      if (state) fs.writeFileSync(path.join(shots, `failed-${scenario.name}.json`), state);
      throw error;
    } finally {
      await own.context?.close();
    }
  });
}

// `first` opens a forest with no project yet, as on the first run. `sessions` were there before the page.
// The window speaks Korean unless `locale` says otherwise, and `names` are what its worktrees are called.
// With `slow`, the page's own first question about one of them is answered when `fake.release.first` is called.
// `damage` is what `projects_damage` says about a list that was damaged before the start.
export async function open({ desktopPlatform, first, sessions, slow, states, seats, storageLost, damage, names = korean, project = "숲", reduceTransparency = false, previewPolicy,
  forestTime, forestSeed, initPage, controlledTime = false, updates, keptRemovals, residentSessions, outside, ...options } = {}) {
  const own = running.getStore();
  await own?.context?.close();
  const context = await browser.newContext({ locale: "ko-KR", timezoneId: "UTC", viewport: { width: 1280, height: 840 }, ...options });
  if (own) own.context = context;
  const page = await context.newPage();
  const cpuRate = process.env.MOSSBAND_E2E_CPU_RATE;
  if (desktopPlatform) {
    await page.addInitScript((platform) => Object.defineProperty(navigator, "platform", { get: () => platform }), desktopPlatform);
  }
  if (macIdentity || cpuRate) {
    const session = await context.newCDPSession(page);
    // Set the Mac key map before the app, CodeMirror and xterm read the browser identity.
    if (macIdentity && !desktopPlatform) await session.send("Emulation.setUserAgentOverride", macIdentity);
    if (cpuRate) {
      const rate = Number(cpuRate);
      if (!Number.isFinite(rate) || rate < 1) throw new Error("MOSSBAND_E2E_CPU_RATE must be at least 1");
      await session.send("Emulation.setCPUThrottlingRate", { rate });
    }
  }
  if (controlledTime) {
    await page.clock.install({ time: forestTime ?? new Date("2026-07-26T12:00:00Z") });
    await page.addInitScript(() => {
      const NativeIntersectionObserver = window.IntersectionObserver;
      const floorObservers = new Map();
      window.floorInView = (visible) => floorObservers.size > 0 &&
        Array.from(floorObservers.values()).every((state) => state === visible);
      window.IntersectionObserver = class extends NativeIntersectionObserver {
        constructor(callback, options) {
          super((entries, observer) => {
            callback(entries, observer);
            for (const entry of entries) {
              if (entry.target.id === "floor") floorObservers.set(observer, entry.isIntersecting);
            }
          }, options);
        }
        observe(target) {
          super.observe(target);
          if (target.id === "floor") floorObservers.set(this, undefined);
        }
        unobserve(target) {
          super.unobserve(target);
          if (target.id === "floor") floorObservers.delete(this);
        }
        disconnect() {
          super.disconnect();
          floorObservers.delete(this);
        }
      };
    });
  } else if (forestTime) await page.clock.setFixedTime(forestTime);
  else await page.addInitScript(() => {
    // Default to a clear forest, while epoch timestamps (for example notification expiry) use the real clock.
    window.Date = new Proxy(Date, {
      construct(LocalDate, args, derived) {
        return Reflect.construct(LocalDate, args.length ? args : ["2026-07-26T12:00:00Z"], derived);
      },
    });
  });
  if (forestSeed !== undefined) {
    await page.addInitScript((seed) => {
      Math.random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) | 0) >>> 0) / 2 ** 32;
    }, forestSeed);
  }
  page.on("pageerror", (error) => { console.log("PAGE ERROR", error.message); process.exitCode = 1; });
  await page.addInitScript(([names, project, first, sessions, slow, reduceTransparency, states, seats, storageLost, damage, updates, keptRemovals, residentSessions, outside]) => {
    if (seats) localStorage.setItem("agent-office.resident-seats", JSON.stringify(seats));
    const residents = residentSessions && (JSON.parse(sessionStorage.getItem("fixture-resident-sessions")) ?? residentSessions);
    const fake = window.fake = {
      slots: {},
      reduceTransparency,
      calls: 0, fail: false, states: states ?? names.map(() => "running"), reports: names.map(() => "test"), waits: names.map(() => null), waited: 0,
      log: [], hold: null,
      // What the app would do on quit. `ending` lists the sessions, `agreed` what the user accepted.
      ending: [], unreadable: false, holdEnding: null, agreed: null, checks: 0, closed: 0, destroyRequests: 0, saved: [], unsaved: [],
      // Like terminal.rs: an approval lists nothing and starts nothing until it is taken back.
      shuttingDown: false, holdApprove: null, destroyFails: false, attach: { id: 1, state: "running", cols: 80, rows: 24, sent: 0 },
      // Sessions, files and worktrees per id, as terminal.rs and editor.rs keep them. `attach` answers
      // for a worktree with no session here; scenarios that start their own set it to null.
      sessions: sessions ?? {}, nextId: 1, starts: [], reads: [], writes: [], startErrors: [], held: {}, release: {},
      // What conversation.rs knows, by worktree: "ready" or "unsure", or a list of answers in turn. `failsToResume` ends Codex at once.
      offers: {}, claudeOffers: {}, asked: [], failsToResume: false,
      files: {}, versions: {}, saves: [], recoveries: [], recoveryReads: [], recoveryReplies: [],
      changes: {}, changeReads: [], reviews: [], reviewStatus: {}, reviewSent: [], reviewLost: false,
      commits: [], commitResults: {}, commitFaults: {}, commitEffects: undefined, commitExecution: undefined,
      pushes: [], pushView: null, pushedView: null, pushFaults: {},
      recoveryDeletes: [], recoveryLoads: [], added: [], bases: {}, createErrors: [], creates: [],
      assignments: [], assignedWork: {}, createAgentFault: null, taskLaunchError: null, taskResponseLost: false, taskDrafts: [],
      // What removal.rs finds per worktree, and what the removal ends with.
      keptRemovals, removals: {}, lookErrors: [], looks: [], removeErrors: [], removes: [], unclearedConversations: [],
      drafts: {}, draftWrites: [], draftTicket: 0, draftActive: {}, editorMissing: false, editorVersions: [], editorWebLinks: [],
      // What the page told the menu bar.
      menus: [],
      nudges: { badge: true, alerts: false, quietUntil: 0, authorization: "undecided" },
      nudgeActions: [], nudgeLowered: [], nudgeOpen: null,
      readErrors: {}, resizes: [], warnings: [], snapshots: 0, fresh: [],
      // The first run: how many projects there are, what Git and Codex answer, and the folder picker.
      projects: first ? 0 : 1, more: [], problem: null, blocked: null, pickedOther: false, keepsOld: false, registerErrors: [], registers: [], unregisters: [], unregisterErrors: [], checks_ready: 0, readinessFails: false, pickCancels: false, registered: 0,
      readiness: { git: { state: "ready", detail: "git version 2.50.1" }, codex: { state: "ready", detail: "codex-cli 0.180.0" }, claudeCode: { state: "missing" } },
      agentChoices: {},
      // Agents that other apps started. `minutes` is how long each has been running.
      outside: [], outsideCalls: 0, outsideOpen: 0, outsideMost: 0, outsideRegisters: [], tokenCalls: 0,
    };
    window.runOutside = (agents) => {
      fake.outside = agents.map(({ minutes = 0, ...one }) => ({ ...one, started: fake.outside.find(({ id }) => id === one.id)?.started
        ?? Date.now() - minutes * 60_000 - 5_000 }));
    };
    if (outside) runOutside(outside);
    if (residents) {
      fake.residentReports = Object.fromEntries(residents.map(({ key, report, waiting }) => [key, { report, waiting }]));
      fake.slotNumber = residents.length;
      for (const { key, agent } of residents) {
        fake.sessions[key] = { id: ++fake.nextId, state: "running", agent, queue: ["SESSION " + key], input: "" };
        if (key.includes(".")) fake.slots[key] = { key, checkout: key, agent };
        fake.agentChoices[key] = agent;
      }
    }
    if (storageLost) {
      fake.lost = { code: "storage" };
      fake.drafts["w0/readme.txt"] = { id: "w0/readme.txt", original: "/x/0/readme.txt", worktreeId: "w0",
        path: "readme.txt", text: "draft kept on disk", revision: "r1", base: "0", expired: false };
      fake.recoveries = [{ original: "/x/0/readme.txt", path: "/app/recovery/previous", changed: true, preview: "fallback",
        text: "recovery kept on disk" }];
    }
    fake.damages = 0;
    fake.restores = [];
    fake.restoreErrors = [];
    window.damageList = (damage) => {
      fake.damage = damage;
      fake.lost = damage && (damage.missing ? { code: "projectsMissing" } : { code: "projectsDamaged", detail: "EOF while parsing" });
    };
    if (damage) damageList(damage);
    // Holds the next answers of one command for one worktree until it is released.
    window.gate = (name) => { fake.held[name] = new Promise((ok) => { fake.release[name] = () => { delete fake.held[name]; ok(); }; }); };
    if (slow) gate("first");
    window.hiddenNow = false;
    Object.defineProperty(document, "hidden", { get: () => window.hiddenNow });
    document.hasFocus = () => true;
    window.isTauri = true;
    const callbacks = [];
    const closing = [];
    const choosing = [];
    const forestNews = [];
    window.newsChanged = () => { for (const id of forestNews) callbacks[id]({ event: "forest-news-changed", id, payload: null }); };
    const expiring = [];
    const display = [];
    const nudges = [];
    const updateEvents = {};
    if (updates) {
      fake.update = { offer: updates, checks: 0, downloads: 0, cancellations: 0, restarts: 0, approved: null };
      window.updateEvent = (event, payload) => {
        const id = updateEvents[event];
        if (id !== undefined) callbacks[id]({ event, id, payload });
      };
    }
    // What the menu bar does when a language is chosen there.
    window.chooseLanguage = (choice) => { for (const id of choosing) callbacks[id]({ event: "language", id, payload: choice }); };
    window.changeDisplay = (reduced) => {
      fake.reduceTransparency = reduced;
      for (const id of display) callbacks[id]({ event: "display-preferences", id, payload: reduced });
    };
    window.requestClose = () => { for (const id of closing) callbacks[id]({ event: "tauri://close-requested", id, payload: null }); return closing.length; };
    window.expireQuit = () => {
      fake.quitExpired = true;
      for (const id of expiring) callbacks[id]({ event: "quit-expired", id, payload: null });
    };
    window.clickNudge = (target) => {
      fake.nudgeOpen = { target };
      for (const id of nudges) callbacks[id]({ event: "nudge-open", id, payload: null });
    };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "office" }, currentWebview: { windowLabel: "office", label: "office" } },
      transformCallback: (callback) => callbacks.push(callback) - 1,
      invoke: async (cmd, args) => {
        if (fake.update && cmd.startsWith("update_")) {
          if (cmd === "update_check") {
            fake.update.checks++;
            return fake.update.offer;
          }
          if (cmd === "update_download") {
            fake.update.downloads++;
            window.updateEvent("update-progress", { received: 0, total: null });
            await fake.held.update_download;
            if (fake.update.fault) throw fake.update.fault;
            return null;
          }
          if (cmd === "update_cancel") {
            fake.update.cancellations++;
            fake.update.fault = "cancelled";
            fake.release.update_download?.();
            return null;
          }
          if (cmd === "update_restart") {
            fake.update.restarts++;
            fake.update.approved = fake.agreed;
            return null;
          }
        }
        if (cmd === "worktree_changes") {
          fake.changeReads.push({ ...args });
          const view = structuredClone(fake.changes[args.worktreeId]?.[args.scope]
            ?? { base: null, files: [], partial: false, submodules: false, patches: {} });
          await fake.held[`changes:${args.worktreeId}`];
          const { patches, ...data } = view;
          return { ...data, preview: patches?.[args.selected] ?? null };
        }
        if (cmd === "worktree_commit") {
          const { worktreeId, action } = args;
          fake.commits.push(structuredClone(args));
          await fake.held[`commit:${action.kind}`];
          const fault = fake.commitFaults[action.kind];
          const receipt = fake.commitResults[worktreeId];
          if (fault && receipt && action.kind === "status") return { kind: "blocked", problem: fault, receipt };
          if (fault) throw fault;
          const pending = fake.changes[worktreeId]?.pending;
          if (action.kind === "status") return receipt ?? { kind: "ready" };
          if (action.kind === "cancel") return { kind: "done" };
          if (action.kind === "progress") return { kind: "progress", active: true, hook: null, seconds: 0, ...fake.commitProgress };
          if (action.kind === "prepare") return {
            kind: "prepared", review: { branch: `refs/heads/${pending.base.branch}`, branchLabel: pending.base.branch, head: pending.base.commit,
              files: action.files.map((selection) => ({ selection, version: selection.path })), execution: fake.commitExecution },
            files: action.files.map(({ path }) => ({ patch: pending.patches?.[path]?.patch ?? "", oldMode: "100644", newMode: "100644" })),
          };
          const selected = new Set(action.review.files.map(({ selection }) => selection.path));
          pending.files = pending.files.filter(({ path }) => !selected.has(path));
          const result = { kind: "committed", commit: "b".repeat(40), attempt: action.attempt, effects: fake.commitEffects };
          fake.commitResults[worktreeId] = result;
          if (fake.commitReplyLost) throw new Error("commit reply lost");
          return result;
        }
        if (cmd === "worktree_push") {
          const { action } = args;
          fake.pushes.push(structuredClone(args));
          await fake.held[`push:${action.kind}`];
          if (fake.pushFaults[action.kind]) throw fake.pushFaults[action.kind];
          if (action.kind === "check") return { kind: "checked", view: structuredClone(fake.pushView) };
          if (action.kind === "push") return { kind: "pushed", view: structuredClone(fake.pushedView), trackingWarning: false };
          if (action.kind === "pull") {
            const pending = fake.changes[args.worktreeId]?.pending;
            if (pending) pending.files = pending.files.filter(({ path }) => !fake.pushView.incoming.files.includes(path));
            return { kind: "pulled", view: structuredClone(fake.pushedView) };
          }
          return { kind: "done" };
        }
        if (cmd === "forest_news") {
          const { action } = args;
          fake.newsActions ??= [];
          fake.newsActions.push(action);
          const key = "fixture.forest-news";
          const view = JSON.parse(localStorage.getItem(key) ?? '{"seen":0,"entries":[],"storage":"ready"}');
          if (view.storage === "ready") {
            if (action.kind === "seen") view.seen = Math.max(view.seen, action.through);
            if (action.kind === "clear") view.entries = [];
            if (action.kind === "seen" || action.kind === "clear") localStorage.setItem(key, JSON.stringify(view));
          }
          return view;
        }
        if (cmd === "plugin:event|listen") {
          if (fake.update && ["check-for-updates", "update-progress"].includes(args.event)) updateEvents[args.event] = args.handler;
          if (args.event === "forest-news-changed") forestNews.push(args.handler);
          if (args.event === "tauri://close-requested") closing.push(args.handler);
          if (args.event === "quit-expired") expiring.push(args.handler);
          if (args.event === "language") choosing.push(args.handler);
          if (args.event === "display-preferences") display.push(args.handler);
          if (args.event === "nudge-open") nudges.push(args.handler);
          return args.handler;
        }
        if (cmd === "language_set") { fake.menus.push(structuredClone(args)); return null; }
        if (cmd === "display_preferences") return !!fake.reduceTransparency;
        if (cmd === "nudge_settings") {
          const action = args.action;
          if (action) {
            fake.nudgeActions.push(action);
            if (fake.nudgeFault) throw { code: fake.nudgeFault };
            if (action.kind === "badge" || action.kind === "alerts") fake.nudges[action.kind] = action.on;
            else fake.nudges.quietUntil = action.kind === "resume" ? 0 : Math.floor(Date.now() / 1000) + 3600;
          }
          await fake.held.nudgeSettings;
          if (fake.nudges.authorization === "unavailable") fake.nudges.alerts = false;
          return structuredClone(fake.nudges);
        }
        if (cmd === "nudge_take_open") {
          const open = fake.nudgeOpen;
          fake.nudgeOpen = null;
          return open;
        }
        if (cmd === "nudge_lower") { fake.nudgeLowered.push(args); return null; }
        if (cmd === "quit_destroy") {
          fake.destroyRequests++;
          await fake.held["destroy"];
          if (fake.destroyFails) throw "destroy failed";
          for (const stamp of fake.draftClosing ?? []) {
            const active = fake.draftActive[stamp.ticket];
            if (active?.claimed && active.sequence <= stamp.sequence) delete fake.drafts[active.id];
          }
          fake.draftActive = {};
          fake.closed++;
          return null;
        }
        if (cmd === "quit_check") {
          fake.checks++;
          if (fake.unreadable) throw "lost";
          const now = fake.shuttingDown ? [] : structuredClone(fake.ending);
          if (fake.holdEnding) await fake.holdEnding;
          return now;
        }
        if (cmd === "quit_unsaved") {
          fake.unsaved.push(args.projectId);
          fake.unsavedFiles = { worktreeId: args.worktreeId, paths: args.files ?? [] };
          return null;
        }
        if (cmd === "quit_approve") {
          if (fake.quitExpired) return null;
          if (args.ids === null) { fake.shuttingDown = true; return true; }
          if (fake.unreadable) throw "lost";
          if (args.ids.length && fake.holdApprove) await fake.holdApprove;
          const approved = fake.shuttingDown || fake.ending.every(({ id }) => args.ids.includes(id));
          if (approved) { fake.agreed = args.ids; fake.shuttingDown = true; }
          return approved;
        }
        if (cmd === "quit_cancel") { fake.shuttingDown = fake.quitExpired = false; return null; }
        if (cmd === "readiness") {
          fake.checks_ready++;
          const answer = structuredClone(fake.readiness);
          await fake.held["readiness"];
          if (fake.readinessFails) throw "lost";
          return answer;
        }
        if (cmd === "project_register") {
          await fake.held["register"];
          if (fake.pickCancels) return null;
          if (fake.registerErrors.length) throw fake.registerErrors.shift();
          if (args.fromFolder) {
            fake.folderPicks = (fake.folderPicks ?? 0) + 1;
            if (!fake.pickedFolder) throw { code: "folderGitOptional" };
            const { name, path } = fake.pickedFolder;
            fake.added.push({ id: "new-folder", projectId: "new-project", name, project: name, path, git: false, state: "idle" });
            return "new-project";
          }
          fake.projects = 1;
          fake.registered++;
          fake.registers.push(args.replacing ?? null);
          // The picker chose the moved repository, or one that is new to the list.
          if (args.replacing === "p0" && !fake.pickedOther) fake.problem = null;
          fake.more = fake.more.map((one) => one.id === args.replacing && !fake.pickedOther ? { ...one, problem: null } : one);
          if (fake.pickedOther) {
            if (!fake.keepsOld) fake.more = fake.more.filter(({ id }) => id !== args.replacing);
            fake.more.push({ id: "p9", name: "새집", path: "/new", problem: null, blocked: null });
          }
          return fake.pickedOther ? "p9" : "p0";
        }
        // Like outside.rs: what runs outside is listed when it is asked, and a folder is found by its agent.
        if (cmd === "outside_agents") {
          const now = structuredClone(fake.outside);
          const call = ++fake.outsideCalls;
          fake.outsideOpen++;
          fake.outsideMost = Math.max(fake.outsideMost, fake.outsideOpen);
          await fake.held["outside"];
          await fake.held["outside " + call];
          fake.outsideOpen--;
          return now;
        }
        // Like load.rs: processor time that only grows, here by the cores a scenario says are in use.
        if (cmd === "session_load") {
          fake.loadCalls = (fake.loadCalls ?? 0) + 1;
          const at = performance.now();
          const passed = at - (fake.loadAt ?? at);
          fake.loadAt = at;
          const used = (fake.loadTimes ??= { sessions: {}, outside: {} });
          for (const of of ["sessions", "outside"])
            for (const [key, cores] of Object.entries(fake.cores?.[of] ?? {})) used[of][key] = (used[of][key] ?? 0) + cores * passed;
          return { at, ...structuredClone(used) };
        }
        if (cmd === "session_tokens") {
          fake.tokenCalls = (fake.tokenCalls ?? 0) + 1;
          const now = structuredClone(fake.tokens ?? {});
          await fake.held.tokens;
          return now;
        }
        if (cmd === "outside_register") {
          fake.outsideRegisters.push(structuredClone(args));
          await fake.held["outside register"];
          if (fake.registerErrors.length) throw fake.registerErrors.shift();
          const agent = fake.outside.find(({ id }) => id === args.id);
          if (!agent) throw { code: "outsideGone" };
          const name = agent.folder.split("/").at(-1);
          if (!fake.projects) { fake.projects = 1; fake.missingRooms = names.map((_, i) => "w" + i); }
          fake.added.push({ id: "new-folder", projectId: "new-project", name, project: name, path: agent.folder, git: false, state: "idle" });
          return "new-project";
        }
        if (cmd === "project_unregister") {
          fake.unregisters.push(args.projectId);
          await fake.held["unregister"];
          if (fake.unregisterErrors.length) throw fake.unregisterErrors.shift();
          if (args.projectId === "p0") fake.projects = 0;
          else fake.more = fake.more.filter(({ id }) => id !== args.projectId);
          return null;
        }
        // Like workspace.rs: only what was shown is restored, and a list that can be read has no damage.
        if (cmd === "projects_damage") {
          fake.damages++;
          const answer = structuredClone(fake.damage ?? null);
          await fake.held["damage"];
          return answer;
        }
        if (cmd === "projects_restore") {
          fake.restores.push(args.stamp);
          await fake.held["restore"];
          if (fake.restoreErrors.length) throw fake.restoreErrors.shift();
          if (!fake.damage?.backup || fake.damage.stamp !== args.stamp) throw { code: "projectsChanged" };
          const missing = fake.damage.missing;
          damageList(null);
          return missing ? null : "/app/projects-damaged-x/projects.json";
        }
        // Mirrors the editor's name rules. The fake has no file metadata or links.
        const allowedEditorName = (name) => {
          const lower = name.toLowerCase();
          return name.length && new TextEncoder().encode(name).length <= 255 && !/[/:\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)
            && (!name.startsWith(".") || [".gitignore", ".gitattributes", ".editorconfig", ".github"].includes(lower))
            && !["node_modules", "target", "secrets", "credentials", "keychains", "shadow", "service-account.json"].includes(lower)
            && ![".env", "id_rsa", "id_ed25519", "id_ecdsa", "credentials.", "secrets.", "token."].some((prefix) => lower.startsWith(prefix))
            && ![".pem", ".key", ".p12", ".pfx", ".kdbx", ".jks", ".keystore", ".secret"].some((suffix) => lower.endsWith(suffix));
        };
        if (cmd === "editor_list") {
          if (args.path && !args.path.split("/").every(allowedEditorName)) throw { code: "fileBlocked" };
          const listing = fake.folders?.[args.path] ?? fake.listing ?? { entries: [{ name: "readme.txt", directory: false }], limited: false };
          return { ...listing, entries: listing.entries.filter(({ name }) => allowedEditorName(name)) };
        }
        if (["editor_read", "editor_open", "editor_version", "editor_save"].includes(cmd)
            && !args.path.split("/").every(allowedEditorName)) throw { code: "fileBlocked" };
        const fileKey = (id, path) => `${id}/${path}`;
        const version = (id = args.worktreeId, path = args.path) => fake.versions[fileKey(id, path)] ?? fake.versions[id] ?? "1";
        const disk = (id, path = args.path) => {
          const text = fake.files[fileKey(id, path)] ?? fake.files[id] ?? "hello\n";
          const breaks = [...new Set(text.match(/\r\n|\r|\n/g))];
          return { text, version: version(id, path), lineSeparator: breaks.length > 1 ? null : breaks[0] ?? "\n" };
        };
        const room = (name, i) => ({ id: "w" + i, checkoutKey: fake.checkoutKeys?.[i], projectId: "p0", name, project,
          git: !fake.plainPlace, branch: fake.plainPlace ? null : "b" + i, path: fake.roomPaths?.[`w${i}`] ?? `/x/${i}`, main: i === 0, state: fake.states[i] });
        const offer = ({ id, revision, original, expired, written }) => ({ id, revision, original, expired, written });
        const activeTabs = () => Object.values(fake.draftActive);
        const owned = (record) => activeTabs().some((active) => active.id === record.id && active.claimed === record.revision);
        const openFile = (id, path, taken = null) => {
          const key = `${id}/${path}`;
          const current = disk(id, path);
          for (const active of activeTabs()) if (active.id === key) delete fake.draftActive[active.ticket];
          const reserved = new Set([...Object.keys(fake.drafts), ...activeTabs().filter((active) => !active.writeBlocked).map((active) => active.id)]);
          const writeBlocked = !current.lineSeparator ? "mixedLineEndings" : !reserved.has(key) && reserved.size >= 16 ? "draftLimit" : null;
          const ticket = ++fake.draftTicket;
          fake.draftActive[ticket] = { id: key, version: current.version, ticket, sequence: 0, claimed: taken?.revision, writeBlocked };
          return { disk: current, ticket, offer: !taken && fake.drafts[key] ? offer(fake.drafts[key]) : null,
            unavailable: false, draftText: taken?.text ?? null, writeBlocked };
        };
        const getActive = (stamp) => fake.draftActive[stamp.ticket];
        const clear = (active, stamp) => {
          active.sequence = Math.max(active.sequence, stamp.sequence);
          if (active.claimed && fake.drafts[active.id]?.revision === active.claimed) delete fake.drafts[active.id];
          active.claimed = undefined;
        };
        if (cmd === "editor_read") {
          // The native PTY measurement has its own control file. Browser fixtures only simulate the forest.
          if (args.path === "control.json" && !(args.worktreeId in fake.files)) throw { code: "fileMissing" };
          return disk(args.worktreeId);
        }
        if (cmd === "editor_open") {
          if (fake.editorMissing) throw { code: "fileMissing" };
          const active = args.discard && getActive(args.discard);
          if (active) clear(active, args.discard);
          return openFile(args.worktreeId, args.path);
        }
        if (cmd === "editor_web_link") {
          fake.editorWebLinks.push(args.url);
          return;
        }
        if (cmd === "editor_version") {
          fake.editorVersions.push(args.path);
          if (fake.requireEditorFile && !(fileKey(args.worktreeId, args.path) in fake.files)) throw { code: "fileMissing" };
          const live = version();
          await fake.held[`version:${args.path}`];
          return live;
        }
        if (cmd === "editor_save") {
          if (fake.holdSave) await fake.holdSave;
          await fake.held[`save:${args.path}`];
          if (fake.editorSaveFault) throw { code: fake.editorSaveFault };
          if (args.version !== version()) throw { code: "fileChanged" };
          fake.saved.push(args.text);
          fake.saves.push({ worktreeId: args.worktreeId, path: args.path });
          const key = fileKey(args.worktreeId, args.path);
          const saved = String(Number(version()) + 1);
          fake.versions[key in fake.files ? key : args.worktreeId] = saved;
          fake.files[key in fake.files ? key : args.worktreeId] = args.text;
          if (!args.draft) return saved;
          const active = getActive(args.draft);
          if (active?.version === args.version) {
            active.version = saved;
            if (fake.saveAndDraftUnconfirmed) return { version: saved, draftWarning: true, durabilityWarning: true };
            clear(active, args.draft);
          }
          return { version: saved, draftWarning: false, recoveryWarning: fake.recoveryFault?.code === "recoveryProtectionFull" };
        }
        if (cmd === "editor_draft") {
          const action = args.action;
          if (action.kind === "list") return {
            entries: Object.values(fake.drafts).filter((record) => !owned(record)).map(offer),
            unreadable: !!fake.draftCorrupt,
            damaged: fake.draftDamaged,
          };
          if (action.kind === "discardOnClose") {
            fake.draftCloseAttempts = (fake.draftCloseAttempts ?? 0) + 1;
            if (fake.draftCloseFails) throw { code: "draftUnavailable" };
            fake.draftClosing = action.stamps;
            return null;
          }
          if (action.kind === "cancelClose") {
            fake.cancelCloseAttempts = (fake.cancelCloseAttempts ?? 0) + 1;
            if (fake.cancelCloseFailures > 0) {
              fake.cancelCloseFailures--;
              throw { code: "draftUnavailable" };
            }
            fake.draftClosing = undefined;
            return null;
          }
          if (action.kind === "closeEditor") {
            delete fake.draftActive[action.ticket];
            return null;
          }
          if (action.kind === "write") {
            fake.draftWrites.push(action.text);
            await fake.held["draftWrite"];
            const active = getActive(action.stamp);
            if (!active || active.version !== action.version || active.sequence >= action.stamp.sequence) return null;
            active.sequence = action.stamp.sequence;
            if (fake.draftFault || active.writeBlocked) {
              fake.draftFailures = (fake.draftFailures ?? 0) + 1;
              throw { code: fake.draftFault ?? active.writeBlocked };
            }
            if (fake.drafts[active.id]?.revision !== active.claimed) throw { code: "draftChanged" };
            const [worktreeId, ...parts] = active.id.split("/");
            const path = parts.join("/");
            const revision = `${active.ticket}:${active.sequence}`;
            fake.drafts[active.id] = { id: active.id, revision, original: `/x/${worktreeId.slice(1)}/${path}`,
              worktreeId, path, base: active.version, text: action.text, expired: false };
            active.claimed = revision;
            return null;
          }
          if (action.kind === "discardBuffer") {
            const active = getActive(action.stamp);
            if (active) clear(active, action.stamp);
            return null;
          }
          const record = fake.drafts[action.id];
          if (!record || record.revision !== action.revision) throw { code: "draftChanged" };
          if (action.kind === "discard") {
            if (owned(record)) throw { code: "draftChanged" };
            delete fake.drafts[action.id];
            for (const active of activeTabs()) if (active.id === action.id) active.claimed = undefined;
            return null;
          }
          const index = Number(record.worktreeId.slice(1));
          const live = fake.projects && names[index] && !fake.editorMissing ? disk(record.worktreeId, record.path) : null;
          if (action.kind === "review") return { disk: live, text: record.text, conflict: live?.version !== record.base,
            room: live ? room(names[index], index) : null, path: record.path };
          if (action.kind === "resume") {
            if (!live?.lineSeparator || live.version !== action.version) throw { code: "draftChanged" };
            const active = action.discard && getActive(action.discard);
            if (active && active.id !== action.id) clear(active, action.discard);
            return { opened: openFile(record.worktreeId, record.path, record), room: room(names[index], index), path: record.path };
          }
          throw new Error("unknown draft action");
        }
        if (cmd === "editor_recovery") {
          if (args.remove) {
            fake.recoveryDeletes.push(args.remove);
            const index = fake.recoveries.findIndex((entry) => entry.remove === args.remove);
            if (index < 0) throw { code: "fileChanged" };
            fake.recoveries.splice(index, 1);
            fake.recoveryFault = null;
          }
          return { entries: structuredClone(fake.recoveries), fault: fake.recoveryFault };
        }
        if (cmd === "editor_recovery_preview" || cmd === "editor_recovery_open") {
          const record = fake.recoveries.find((entry) => entry.preview === args.id);
          if (!record) throw { code: "fileChanged" };
          if (record.unreadable) throw { code: "notText" };
          const index = Number(args.worktreeId?.slice(1));
          const root = names[index] && `${room(names[index], index).path}/`;
          const path = root && record.original?.startsWith(root) ? record.original.slice(root.length) : null;
          const live = fake.projects && names[index] && path && !fake.editorMissing ? disk(args.worktreeId, path) : null;
          const matchesCheckout = !!live && (!record.checkout || record.checkout === args.worktreeId);
          const breaks = [...new Set(record.text.match(/\r\n|\r|\n/g))];
          const lineSeparator = breaks.length > 1 ? null : breaks[0] ?? "\n";
          if (cmd === "editor_recovery_preview") {
            fake.recoveryReads.push(args.id);
            await fake.held[`recovery:${args.id}`];
            fake.recoveryReplies.push(args.id);
            return { disk: live, text: record.text, matchesCheckout, lineSeparator };
          }
          fake.recoveryLoads.push(args.id);
          if (!live) throw { code: "fileMissing" };
          if (!matchesCheckout) throw { code: "worktreeChanged" };
          if (live.version !== args.version) throw { code: "fileChanged" };
          if (!live.lineSeparator || !lineSeparator) throw { code: "mixedLineEndings" };
          const active = args.discard && getActive(args.discard);
          const key = `${args.worktreeId}/${path}`;
          const existing = fake.drafts[key];
          if (existing && !(active?.id === key && active.claimed === existing.revision)) throw { code: "recoveryDraftExists" };
          if (active) clear(active, args.discard);
          return [path, { ...openFile(args.worktreeId, path), draftText: record.text }];
        }
        const sessionId = (id, i) => fake.sessions[id]?.id ?? i + 1;
        if (cmd === "office_snapshot") { if (fake.lost) throw fake.lost; if (typeof args.fresh !== "boolean") throw "fresh"; fake.fresh.push(args.fresh); await fake.held["snapshot"]; }
        if (cmd === "office_snapshot") {
          fake.snapshots++;
          // `p0` holds the usual worktrees and `more` lists projects without any.
          const listed = [...(fake.projects ? [{ id: "p0", name: project, path: "/x", problem: fake.problem, blocked: fake.blocked }] : []), ...fake.more];
          return { projects: structuredClone(listed), projectCount: listed.length,
            retainedMissingSessions: fake.retainedMissingSessions,
            keptRemovals: structuredClone(fake.keptRemovals ?? []),
            recoveries: structuredClone(fake.recoveries),
            recoveryFault: fake.recoveryFault,
            draftNotice: !!fake.draftCorrupt || Object.values(fake.drafts).some((record) => !owned(record)),
            warnings: [...(fake.projects ? fake.warnings : []), ...listed.filter(({ problem }) => problem).map(({ name, problem }) => ({ project: name, worktree: null, fault: problem }))],
            rooms: (!fake.projects || fake.problem ? [] : [...names.map(room), ...fake.added].filter((one) => !fake.missingRooms?.includes(one.id))).map((one, i) => {
              const sessions = [one.id, ...Object.keys(fake.slots).filter((key) => key.startsWith(one.id + "."))]
                .map((key) => fake.sessions[key]).filter(Boolean)
                .sort((first, second) => (first.state === "exited") - (second.state === "exited") || second.id - first.id);
              const joined = sessions[0];
              const liveSessions = joined ? sessions.filter((session) => session.state !== "exited").length : undefined;
              const state = joined?.state ?? one.state;
              const agent = state === "idle" ? undefined : joined?.agent ?? "codex";
              return { ...one, state, agent, liveSessions, sessionId: state === "idle" ? null : joined?.id ?? sessionId(one.id, i) };
            }) };
        }
        const suggestedBranch = (name) => {
          const stem = name.match(/[\p{L}\p{N}]+/gu)?.join("-") || "workspace";
          const taken = new Set([...names.map((_, i) => "b" + i), ...fake.added.map((room) => room.branch)]);
          let branch = stem;
          for (let n = 2; taken.has(branch); n++) branch = stem + "-" + n;
          return branch;
        };
        if (cmd === "worktree_suggest_branch") return suggestedBranch(args.name);
        if (cmd === "worktree_start") {
          const index = Number(args.worktreeId.slice(1));
          return fake.bases[args.worktreeId] ?? { branch: "b" + index, commit: (index + 1).toString(16).slice(-1).repeat(40) };
        }
        if (cmd === "task_drafts") return structuredClone(fake.taskDrafts);
        if (cmd === "task_discard") {
          fake.taskDrafts = fake.taskDrafts.filter((draft) => draft.id !== args.id);
          return null;
        }
        if (cmd === "worktree_create" || cmd === "task_create") {
          const instruction = args.instruction;
          const agent = args.agent ?? "codex";
          const draft = instruction && { ...instruction, agent, name: args.name, checkout: null, stage: "creating" };
          if (draft) {
            fake.assignments.push({ name: args.name, agent, instruction: structuredClone(instruction) });
            fake.taskDrafts.push(draft);
          }
          fake.creates.push({ worktreeId: args.worktreeId, name: args.name, branch: args.branch, expected: args.expected });
          await fake.held["create"];
          if (fake.createErrors.length) {
            const fault = fake.createErrors.shift();
            if (draft) draft.stage = fault.code === "worktreePartlyCreated" ? "creationUnknown" : "failed";
            throw fault;
          }
          const id = "w" + (names.length + fake.added.length);
          const checkoutKey = "added-" + id;
          const branch = args.branch ?? suggestedBranch(args.name);
          const added = { id, checkoutKey, projectId: "p0", name: args.name, project, branch, path: "/x/" + branch.replaceAll("/", "-"), state: "idle" };
          fake.added.push(added);
          const agentFault = fake.createAgentFault;
          fake.agentChoices[checkoutKey] = agentFault ? null : agent;
          const room = agentFault ? { ...added, agentFault } : added;
          if (!draft) return room;
          const err = agentFault ?? fake.taskLaunchError;
          Object.assign(draft, { checkout: checkoutKey, stage: agentFault ? "ready" : err ? "failed" : "uncertain" });
          if (err) return { room, launch: { Err: err } };
          const active = fake.sessions[id] = { id: ++fake.nextId, state: "running", agent, queue: ["SESSION " + id], input: "" };
          fake.assignedWork[id] = instruction.text.trim().split("\n")[0];
          if (agent === "claude-code") fake.reports[Number(id.slice(1))] = "working";
          if (fake.taskResponseLost) throw "lost";
          return { room: added, launch: { Ok: { id: active.id, state: active.state } } };
        }
        const removal = (id) => {
          const result = structuredClone({ branch: "b" + id.slice(1), commit: "abcdef0123456789".repeat(3).slice(0, 40), blocks: [], ignored: [], commits: [], stamp: "s1", ...fake.removals[id] });
          if (fake.unsavedFiles?.worktreeId === id) result.blocks.push({ code: "worktreeUnsaved", detail: fake.unsavedFiles.paths.join(", ") });
          return result;
        };
        if (cmd === "worktree_removal") {
          const answer = removal(args.worktreeId);
          const error = fake.lookErrors.shift();
          await fake.held["look " + fake.looks.push(args.worktreeId)];
          if (error) throw error;
          return answer;
        }
        // Like workspace.rs: only what was shown is removed, and nothing that something keeps.
        if (cmd === "worktree_remove") {
          fake.removes.push([args.worktreeId, args.expected]);
          await fake.held["remove"];
          if (fake.removeErrors.length) throw fake.removeErrors.shift();
          const now = removal(args.worktreeId);
          if (now.stamp !== args.expected) throw { code: "worktreeRemovalChanged" };
          if (now.blocks.length) throw now.blocks[0];
          fake.missingRooms = [...fake.missingRooms ?? [], args.worktreeId];
          delete fake.sessions[args.worktreeId];
          return { trashed: fake.trashed ?? true, uncleared: fake.unclearedConversations };
        }
        if (cmd === "terminal_activity") {
          fake.calls++;
          if (fake.fail) throw "lost";
          const now = Object.fromEntries([...names, ...fake.added].flatMap((_, i) => {
            const id = "w" + i;
            const wait = fake.waits[i];
            if (i >= names.length && !wait && !fake.assignedWork[id]) return [];
            return [[id, { sessionId: sessionId(id, i), report: fake.reports[i], assignedWork: fake.assignedWork[id],
              taskUnconfirmed: fake.sessions[id]?.taskUnconfirmed,
              waiting: wait && { number: wait[3], kind: wait[0], seconds: wait[2] === null
                ? wait[1] : Math.floor(wait[1] + (performance.now() - wait[2]) / 1000) } }]];
          }));
          if (residents) {
            for (const [key, session] of Object.entries(fake.sessions)) {
              const signal = fake.residentReports[key];
              now["@" + key] = { sessionId: session.id, sessionKey: key, report: signal?.report ?? "working",
                waiting: signal?.waiting ?? null };
            }
          }
          if (fake.hold) {
            fake.heldActivityCall = fake.calls;
            await fake.hold;
          }
          return now;
        }
        const id = args.worktreeId;
        const session = fake.sessions[id];
        if (cmd === "session_agent") {
          if (fake.agentChoiceError) throw fake.agentChoiceError;
          const checkout = fake.slots[id]?.checkout ?? fake.added.find((room) => room.id === id)?.checkoutKey
            ?? fake.checkoutKeys?.[Number(id.slice(1))] ?? id;
          if (args.selected) fake.agentChoices[checkout] = args.selected;
          return {
            agent: Object.hasOwn(fake.agentChoices, checkout) ? fake.agentChoices[checkout] : "codex",
            claudeAvailable: fake.readiness.claudeCode.state !== "missing",
          };
        }
        // A page takes up what it finds running. `attach` only answers for a panel that is opened.
        if (cmd === "terminal_attach" && !session && !fake.found) return null;
        if (cmd !== "conversation_offer" && cmd !== "terminal_tabs") fake.log.push(cmd);
        // Like output.rs: what was written stays, and a page asks from a position. A scenario puts text
        // into `queue`. `sent` is what a page was given, and `start` where the kept output begins.
        const opened = (one) => ({ id: one.id, state: one.state, agent: one.agent, cols: one.cols ?? 80, rows: one.rows ?? 24, sent: one.sent ?? 0, failed: !!one.failed });
        if (cmd === "terminal_tabs") {
          return Object.values(fake.slots).filter(({ key }) => key === id || key.startsWith(id + ".")).map((slot) => ({
            ...slot, opened: fake.sessions[slot.key] ? opened(fake.sessions[slot.key]) : null,
          }));
        }
        if (cmd === "terminal_add") {
          const key = id + "." + (fake.slotNumber = (fake.slotNumber ?? 0) + 1);
          const added = fake.slots[key] = { key, checkout: key, agent: args.agent };
          fake.agentChoices[key] = args.agent;
          return { ...added, opened: null };
        }
        if (cmd === "terminal_end") {
          if ((session?.id ?? null) !== args.id) throw { code: "sessionGone" };
          if (session && session.state !== "exited" && !args.confirmed) return false;
          if (fake.closeError) throw fake.closeError;
          const agent = session?.agent ?? fake.agentChoices[id] ?? "codex";
          if (agent === "claude-code") fake.claudeOffers[id] = "ready";
          if (agent === "codex") fake.offers[id] = "ready";
          if (agent === "shell") delete fake.slots[id];
          else fake.slots[id] = { key: id, checkout: id, agent, closed: true, recoverable: true };
          delete fake.sessions[id];
          if (residents) {
            const remaining = residents.filter(({ key }) => key !== id && fake.sessions[key]);
            sessionStorage.setItem("fixture-resident-sessions", JSON.stringify(remaining));
          }
          fake.saveSlots?.();
          return true;
        }
        if (cmd === "terminal_reopen") {
          if (!fake.slots[id]?.closed) throw { code: "sessionGone" };
          if (!id.includes(".")) delete fake.slots[id];
          else fake.slots[id].closed = false;
          fake.saveSlots?.();
          return null;
        }
        if (cmd === "terminal_attach") {
          // The answer is what was true when the request arrived, however late it leaves.
          const answer = session ? opened(session) : fake.attach;
          if (!fake.found) await fake.held["first"];
          await fake.held["attach " + id];
          return answer;
        }
        if (cmd === "conversation_offer") {
          fake.asked.push(id);
          const known = (args.expectedAgent === "claude-code" ? fake.claudeOffers : fake.offers)[id] ?? "none";
          const next = Array.isArray(known) ? (known.length > 1 ? known.shift() : known[0]) : known;
          const answer = session && session.state !== "exited" ? "none" : next;
          await fake.held["offer " + id + " " + fake.asked.filter((one) => one === id).length];
          if (fake.offerFails) throw "lost";
          return answer;
        }
        if (cmd === "terminal_start") {
          if (typeof args.resume !== "boolean") throw "resume";
          if (fake.shuttingDown) throw { code: "quitting" };
          if (fake.startErrors.length) throw fake.startErrors.shift();
          let one = session;
          // An exited session remains until the window confirms its last output.
          const drained = !session?.queue?.length && (session?.taken ?? 0) >= (session?.out?.length ?? 0);
          if (!session || (session.id === args.previousId && session.state === "exited" && drained)) {
            const offer = (args.expectedAgent === "claude-code" ? fake.claudeOffers : fake.offers)[id];
            if (args.resume && offer !== "ready" && !offer?.interrupted) throw { code: "conversationUnsure" };
            if (args.assignment) {
              const instruction = structuredClone(args.assignment);
              const checkout = fake.slots[id]?.checkout ?? fake.added.find((room) => room.id === id)?.checkoutKey ?? fake.checkoutKeys?.[Number(id.slice(1))];
              const replaced = fake.taskDrafts.find((draft) => draft.id === instruction.replaces);
              if (instruction.replaces && (!replaced || checkout !== replaced.checkout)) throw { code: "taskUnavailable" };
              fake.assignments.push({ worktreeId: id, resume: args.resume, instruction });
              fake.taskDrafts = fake.taskDrafts.filter((draft) => draft.id !== instruction.replaces);
              const stage = fake.taskRetryError && replaced?.stage !== "uncertain" ? "failed" : "uncertain";
              fake.taskDrafts.push({ ...instruction, name: names[Number(id.slice(1))] ?? id, checkout, stage, agent: args.expectedAgent });
              if (fake.taskRetryError) throw fake.taskRetryError;
            }
            one = fake.sessions[id] = { id: ++fake.nextId, state: "running", agent: args.expectedAgent, queue: [(args.resume ? "RESUMED " : "SESSION ") + id], input: "" };
            if (args.expectedAgent === "claude-code" && args.assignment) one.taskUnconfirmed = false;
            // It is started before it fails.
            if (args.resume && fake.failsToResume) {
              one.queue = [args.expectedAgent === "claude-code"
                ? "No conversation found with session ID: fixture" : "Error: no rollout found"];
              const started = one;
              setTimeout(() => Object.assign(started, { state: "exited", failed: true }), 100);
            }
            fake.starts.push({ worktreeId: id, previousId: args.previousId, id: one.id, resume: args.resume });
          }
          const answer = opened(one);
          await fake.held["start " + id];
          if (args.assignment && fake.taskResponseLost) throw "lost";
          return answer;
        }
        // Like Terminals::get: a session is reached only by its own worktree and number.
        const missing = session ? session.id !== args.id : fake.attach?.id !== args.id;
        if (cmd === "terminal_review") {
          if (!session || missing || session.state !== "running") return { kind: "ended" };
          const { action } = args;
          fake.reviews.push(structuredClone(args));
          await fake.held[`review:${id}:${action.kind}`];
          if (fake.missingRooms?.includes(id) || fake.sessions[id]?.id !== args.id) return { kind: "ended" };
          const blocked = fake.reviewStatus[id];
          if (blocked) return { kind: blocked };
          if (action.kind === "status") return { kind: "ready" };
          if (fake.reviewReject) return { kind: "rejected" };
          fake.reviewSent.push(structuredClone(args));
          const index = Number(id.slice(1));
          fake.reports[index] = "request";
          await fake.held[`review:${id}:response`];
          if (fake.reviewLost) throw new Error("reply lost");
          return { kind: "sent" };
        }
        if (["terminal_read", "terminal_write", "terminal_resize"].includes(cmd) && missing) throw { code: "sessionGone" };
        if (cmd === "terminal_resize") {
          fake.resizes.push({ worktreeId: id, cols: args.cols, rows: args.rows });
          if (session) Object.assign(session, { cols: args.cols, rows: args.rows });
        }
        if (cmd === "terminal_read") {
          if (fake.readErrors[id]) throw fake.readErrors[id];
          if (!Number.isSafeInteger(args.from) || args.from < 0 || args.from > (session?.sent ?? fake.attach?.sent ?? 0)) throw { code: "outputPosition" };
          fake.reads.push({ worktreeId: id, from: args.from, hidden: args.hidden });
          const one = session ?? { state: fake.attach?.state };
          one.taken = Math.max(one.taken ?? 0, args.from);
          one.out = [...one.out ?? [], ...new TextEncoder().encode(one.queue?.shift() ?? "")];
          const begin = Math.max(args.from, one.start ?? 0);
          // Where output is missing, output.rs ends whatever sequence the terminal was in.
          const cut = begin > args.from;
          // `packet` makes one answer as small as output.rs makes it for much output.
          const next = Math.min(one.out.length, begin + (fake.packet ?? Infinity));
          const data = [...cut ? [0x18, 0x1b, 0x5b, 0x6d] : [], ...one.out.slice(begin, next)];
          const packet = new Uint8Array(9 + data.length);
          packet[0] = (one.state === "exited" && !one.queue?.length && !data.length ? 1 | (one.failed ? 8 : 0) : 0) | (begin > Math.max(args.from, one.sent ?? 0) ? 2 : 0) | (cut ? 4 : 0);
          new DataView(packet.buffer).setBigUint64(1, BigInt(next), true);
          packet.set(data, 9);
          one.sent = Math.max(one.sent ?? 0, next);
          await fake.held["read " + id];
          return packet.buffer;
        }
        if (cmd === "terminal_write") {
          fake.writes.push({ worktreeId: id, id: args.id, bytes: args.bytes });
          if (session && args.bytes[0] !== 27) {
            session.input += new TextDecoder().decode(Uint8Array.from(args.bytes));
            if (session.input.includes("\r")) {
              const line = session.input.trim();
              session.input = "";
              if (line === "exit") { session.state = "exited"; session.queue.push("\r\nBYE"); }
              else session.queue.push("\r\nECHO " + line);
            }
          }
          return args.bytes.length;
        }
        return null;
      },
    };
  }, [names, project, !!first, sessions, slow, reduceTransparency, states, seats, storageLost, damage, updates, keptRemovals, residentSessions, outside]);
  if (initPage) await page.addInitScript(initPage);
  // The selectors below define readiness. Navigation need only deliver the document.
  await page.goto(previewPolicy ? url + "?editor-preview-csp" : url, { waitUntil: "commit" });
  const ready = storageLost || damage ? "#notice:not([hidden])" : first ? "#setup:not([hidden])" : states?.every((state) => state === "idle")
    ? "#waiting-list [data-desk]" : ".resident:not([hidden])";
  await page.waitForSelector(ready, { state: "attached" });
  if (desktopPlatform) {
    assert.equal(await page.evaluate(() => navigator.platform), desktopPlatform);
  } else if (macIdentity) {
    assert.deepEqual(await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      clientPlatform: navigator.userAgentData?.platform,
    })), {
      userAgent: macIdentity.userAgent,
      platform: macIdentity.platform,
      clientPlatform: macIdentity.userAgentMetadata.platform,
    }, "Chromium must expose the Mac identity to the page");
  }
  await page.evaluate(() => { fake.found = true; });
  // Scenes that wait for animation can advance the browser clock while polling their assertions.
  const paused = controlledTime === "paused";
  if (paused) await pauseClock(page, forestTime);
  const p = {
    page,
    output: () => page.locator("#terminal-output").textContent(),
    has: (what) => p.ok(`output has ${what}`, async () => (await p.output()).includes(what)),
    set: (i, r) => page.evaluate(([i, r]) => { fake.reports[i] = r; }, [i, r]),
    see: (i) => page.evaluate((i) => {
      const b = document.querySelector(`.resident[data-desk=w${i}]`);
      const m = new DOMMatrix(getComputedStyle(b).transform);
      return { x: m.e, y: m.f, out: b.hasAttribute("data-outing"), log: b.hasAttribute("data-log-seat"), label: b.getAttribute("aria-label"), mark: b.dataset.waiting, hidden: b.hidden };
    }, i),
    // Like attention.rs, every wait has a number of its own. `same` only moves the time of one.
    wait: (i, kind, seconds = 0, same = false, fixed = false) => page.evaluate(([i, k, s, same, fixed]) => {
      fake.waits[i] = k && [k, s, fixed ? null : performance.now(), same ? fake.waits[i][3] : ++fake.waited];
    }, [i, kind, seconds, same, fixed]),
    rows: () => page.$$eval("#attention-list li", (all) => all.map((li) => li.innerText.replace(/\s+/g, " "))),
    focus: () => page.evaluate(() => { const a = document.activeElement; return a.id || a.dataset.caller || a.className || a.tagName; }),
    count: () => page.evaluate(() => document.querySelector("#attention").hidden ? null : document.querySelector("#attention-toggle").textContent),
    ok: async (what, test, want = true, ms = 6000) => {
      if (paused) {
        let got;
        await advanceUntil(page, async () => isDeepStrictEqual(got = await test(), want), ms, () => `${what}: ${JSON.stringify(got)}`);
        return;
      }
      const end = Date.now() + ms;
      for (;;) {
        const got = await test();
        try { assert.deepEqual(got, want); return; } catch { if (Date.now() > end) throw new Error(`${what}: ${JSON.stringify(got)}`); }
        await page.waitForTimeout(60);
      }
    },
    until: async (i, want, ms = 15000) => {
      if (paused) {
        let seen;
        await advanceUntil(page, async () => want(seen = await p.see(i)), ms, () => JSON.stringify(seen));
        return seen;
      }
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

export async function pauseClock(page, time = new Date("2026-07-26T12:00:00Z")) {
  // Anchor the clock explicitly so the transport delay cannot make the pause time past.
  await page.clock.setSystemTime(time);
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
  await waitForFloor(page, true);
}

// Playwright polls on native frames. Wait for the app's observers before driving
// the paused scene or measuring that it stays still.
export async function waitForFloor(page, visible) {
  await page.waitForFunction((visible) => window.floorInView(visible), visible, { timeout: 6000 });
}

export const floorDrawn = (page) => page.locator("#floor").evaluate((canvas) => {
  const scale = Math.min(devicePixelRatio, 1.75);
  return canvas.width === Math.floor(canvas.clientWidth * scale) &&
    canvas.height === Math.floor(canvas.clientHeight * scale);
});

export async function advanceUntil(page, predicate, ms, description) {
  let previousPoll = -Infinity;
  for (let elapsed = 0; ; elapsed += 100) {
    // Give the browser time to deliver native work between virtual steps.
    const remaining = 10 - (performance.now() - previousPoll);
    if (remaining > 0) await wait(remaining);
    previousPoll = performance.now();
    if (await predicate()) return;
    if (elapsed >= ms) break;
    await page.clock.runFor(Math.min(100, ms - elapsed));
  }
  assert.fail(typeof description === "function" ? description() : description);
}

// A forest where nothing has been started yet, so that every session is one the scenario starts.
export async function forest(options) {
  const p = await open(options);
  const { page } = p;
  await page.evaluate(() => { fake.attach = null; fake.states.fill("idle"); });
  await page.click("#refresh");
  await page.waitForFunction(() => document.querySelector("#waiting-title").textContent === "시작 전 12");
  const desk = (i) => page.locator(`#waiting-list [data-desk=w${i}], .worksite[data-desk=w${i}]`);
  const look = async (i) => {
    await page.selectOption("#room-select", "w" + i);
    await desk(i).click();
  };
  const show = async (i) => {
    await look(i);
    await page.click("#robot-open");
  };
  const title = () => page.locator("#terminal-title").textContent();
  const { has } = p;
  const inTerminal = () => page.evaluate(() => !!document.activeElement?.classList.contains("xterm-helper-textarea"));
  const type = async (entry) => {
    await p.ok("typing goes to the terminal", inTerminal);
    await page.keyboard.type(entry);
    await page.keyboard.press("Enter");
    await has("ECHO " + entry);
  };
  const run = async (i) => {
    await show(i);
    await page.click("#terminal-start");
    await has("SESSION w" + i);
  };
  const written = () => page.evaluate(() => fake.writes.map((one) => one.worktreeId + ":" + new TextDecoder().decode(Uint8Array.from(one.bytes))));
  const starts = () => page.evaluate(() => fake.starts.map((one) => one.worktreeId));
  return Object.assign(p, { desk, look, show, run, title, type, inTerminal, written, starts });
}

export async function close() {
  await browser?.close();
  server?.close();
}
