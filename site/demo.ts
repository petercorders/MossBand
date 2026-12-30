import type { Condition } from "../src/activity";
import type { Agent, Room, Snapshot } from "../src/model";
import "./demo.css";

const ko = new URL(location.href).searchParams.get("lang") === "ko";
const word = (en: string, kr: string) => ko ? kr : en;
const projects = [
  { id: "orchard", name: word("Orchard Almanac", "과수원 달력"), path: "/sample/orchard", problem: null, blocked: null },
  { id: "river", name: word("River Almanac", "강가 관찰 일지"), path: "/sample/river", problem: null, blocked: null },
  { id: "journal", name: word("Field journal", "들판 일지"), path: "/sample/journal", problem: null, blocked: null },
];
const names = [
  word("Orchard map", "과수원 지도"), word("Seed guide", "씨앗 안내"), word("Weather notes", "날씨 기록"),
  word("River trail", "강가 산책길"), word("Bird log", "새 관찰"), word("Field journal", "들판 일지"),
];
const branches = ["map", "seed-guide", "weather", "river-trail", "bird-log", "journal"];
const rooms: Room[] = names.map((name, i) => {
  const project = projects[i < 3 ? 0 : i < 5 ? 1 : 2];
  const git = project.id !== "journal";
  return { id: "sample-" + i, checkoutKey: "grove-" + i, projectId: project.id, name, project: project.name,
    branch: git ? branches[i] : null, path: git ? project.path + "/" + branches[i] : project.path,
    git, state: i === 5 ? "exited" : "running", liveSessions: i === 0 ? 3 : undefined,
    sessionId: i + 1, agent: i % 2 ? "claude-code" : "codex", main: !git || i % 3 === 0 };
});
const snapshot: Snapshot = { rooms, projects, projectCount: projects.length, warnings: [] };
const reports: Condition["report"][] = ["edit", "working", "test", "done", "done", "done"];
const tasks = [
  word("Update the walking route in the orchard map", "과수원 지도에 산책 경로 업데이트"),
  word("Review the planting dates in the seed guide", "씨앗 안내의 파종 시기 검토"),
  word("Check the rainfall totals", "강수량 합계 확인"),
];
const activity = Object.fromEntries(rooms.map((room, i) => [room.id, {
  sessionId: room.sessionId, report: reports[i], assignedWork: tasks[i],
  waiting: i === 1 ? { number: 1, kind: "question", seconds: 87 } : null,
}]));
const output = rooms.map((room, i) => word(
  "Mossband browser demo · " + room.name + "\r\n\r\n" +
  (tasks[i] ?? "Read the sample project notes") + "\r\n" +
  [ "I found two route descriptions in the sample guide.\r\nThe shorter route passes the old pear tree.",
    "Should the seed guide show the spring dates first?",
    "Checked the weekly totals against the sample rain log.",
    "The new trail description is ready to review.",
    "I finished checking the sample list.",
    "The sample journal session has ended." ][i] + "\r\n",
  "Mossband 브라우저 데모 · " + room.name + "\r\n\r\n" +
  (tasks[i] ?? "예시 프로젝트의 기록 살펴보기") + "\r\n" +
  [ "예시 안내에서 경로 설명 두 가지를 찾았습니다.\r\n짧은 산책길은 오래된 배나무를 지납니다.",
    "씨앗 안내에서 봄 파종 시기를 먼저 보여 줄까요?",
    "예시 강수 기록과 주간 합계를 대조했습니다.",
    "새 산책길 설명을 검토할 수 있습니다.",
    "예시 목록을 확인했습니다.",
    "예시 들판 일지 세션이 끝났습니다." ][i] + "\r\n",
));
const extraSessions: { key: string; agent: Agent; id: number; output: string }[] = [
  { key: "sample-0.1", agent: "codex", id: rooms.length + 1, output: word(
    "Check the trail markers against the orchard map.\r\nThe creek crossing is marked on both routes.\r\n",
    "과수원 지도에서 산책길 표지를 확인합니다.\r\n두 경로에 개울 건널목이 표시되어 있습니다.\r\n") },
  { key: "sample-0.2", agent: "shell", id: rooms.length + 2, output: "$ ls\r\ntrail.md  markers.csv\r\n$ " },
];
for (const session of extraSessions) {
  activity["@" + session.key] = {
    ...activity["sample-0"], sessionId: session.id, report: session.agent === "shell" ? "done" : "test",
    assignedWork: undefined, waiting: null,
  };
}
const file = "trail.md";
const fileText = "# Orchard trail\n\nStart at the pear tree and follow the stone path.\n\n## Trail markers\n\n- Pear tree\n- Creek crossing\n- Orchard gate\n";
const patch = "@@ -1,4 +1,5 @@\n # Orchard trail\n \n-Start at the gate.\n+Start at the pear tree and follow the stone path.\n+Pause at the creek crossing.\n";
const base = { branch: "map", commit: "fe1dc4b90eab".repeat(4).slice(0, 40) };
const now = Math.floor(Date.now() / 1000);
const news = [rooms[1], rooms[3], rooms[4]].map((room, i) => ({
  number: i + 1, kind: i === 0 ? "question" : "finished", at: now - (3 - i) * 115,
  resident: { id: room.id, checkout: room.checkoutKey, name: room.name, project: room.project },
}));
let seen = 0;

function memory(initial: [string, string][] = []) {
  const data = new Map(initial);
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, String(value)),
    removeItem: (key: string) => data.delete(key),
  };
}
// Keep the desktop UI's preferences and draft data out of the website's storage.
Object.defineProperty(window, "localStorage", { value: memory([
  ["agent-office.language", ko ? "ko" : "en"],
  ["agent-office.always-day", "true"],
  ["agent-office.always-clear", "true"],
]) });
Object.defineProperty(window, "sessionStorage", { value: memory() });

let visible = true;
const nativeHidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden")?.get?.bind(document);
Object.defineProperty(document, "hidden", { get: () => !visible || nativeHidden?.() === true });

const callbacks = new Map<number, (event: unknown) => unknown>();
let sequence = 0;
const browser = Object.assign(window, {
  isTauri: true,
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: {
    metadata: { currentWindow: { label: "office" }, currentWebview: { windowLabel: "office", label: "office" } },
    transformCallback(callback: (event: unknown) => unknown) {
      callbacks.set(++sequence, callback);
      return sequence;
    },
    unregisterCallback(id: number) { callbacks.delete(id); },
    async invoke(command: string, args: Record<string, any> = {}) {
      const room = rooms.find(item => item.id === args.worktreeId);
      const extra = extraSessions.find(item => item.key === args.worktreeId);
      const opened = extra
        ? { id: extra.id, state: "running", agent: extra.agent, cols: 80, rows: 24, sent: 0, failed: false }
        : room && { id: room.sessionId, state: room.state, agent: room.agent, cols: 80, rows: 24, sent: 0, failed: false };
      switch (command) {
        case "plugin:event|listen": return args.handler;
        case "plugin:event|unlisten": callbacks.delete(args.eventId); return null;
        case "language_set": case "nudge_take_open": case "projects_damage": return null;
        case "display_preferences": return false;
        case "nudge_settings": return { badge: false, alerts: false, quietUntil: 0, authorization: "unavailable" };
        case "office_snapshot": return snapshot;
        case "terminal_activity": return activity;
        case "readiness": return Object.fromEntries(["git", "codex", "claudeCode"].map(tool => [tool, { state: "ready", detail: "Demo" }]));
        case "project_register": case "diagnostics_save": return false;
        case "task_drafts": return [];
        case "worktree_start": return base;
        case "worktree_suggest_branch": return String(args.name).match(/[\p{L}\p{N}]+/gu)?.join("-").toLowerCase() || "workspace";
        case "editor_draft": return { entries: [], unreadable: false };
        case "editor_recovery": return { entries: [] };
        case "session_agent": return { agent: extra?.agent ?? room?.agent ?? "codex", claudeAvailable: true };
        case "conversation_offer": return room?.state === "exited" ? "ready" : "none";
        case "forest_news":
          if (args.action.kind === "seen") seen = args.action.through;
          if (args.action.kind === "clear") news.length = 0;
          return { entries: news, seen, storage: "ready" };
        case "terminal_tabs":
          return room?.id === "sample-0" ? extraSessions.map(session => ({
            key: session.key, checkout: session.key, agent: session.agent,
            opened: { id: session.id, state: "running", agent: session.agent, cols: 80, rows: 24, sent: 0, failed: false },
          })) : [];
        case "terminal_attach": return opened;
        case "terminal_read": {
          if (!opened?.id) return null;
          const raw = new TextEncoder().encode(extra?.output ?? output[opened.id - 1]);
          const data = raw.slice(args.from);
          const packet = new Uint8Array(9 + data.length);
          packet[0] = opened.state === "exited" && !data.length ? 1 : 0;
          new DataView(packet.buffer).setBigUint64(1, BigInt(raw.length), true);
          packet.set(data, 9);
          return packet.buffer;
        }
        case "terminal_resize": return null;
        case "terminal_write": return args.bytes.length;
        case "worktree_changes":
          return {
            base, partial: false, submodules: false,
            files: [{ path: file, status: "modified", previous: null, added: 2, removed: 1, notice: null }],
            preview: args.selected === file ? { path: file, patch, editorPath: file, notice: null, partial: false } : null,
          };
        case "editor_list": return { entries: [{ name: file, directory: false }], limited: false };
        case "editor_read": return { text: fileText, version: "1", lineSeparator: "\n" };
        case "editor_version": return "1";
        case "editor_open":
          return { disk: { text: fileText, version: "1", lineSeparator: "\n" }, ticket: 1, offer: null,
            unavailable: false, draftText: null, writeBlocked: "draftLimit" };
        case "diagnostics_preview": return { id: 1, contents: JSON.stringify({
          demo: true, projects: projects.length, sessions: rooms.length + extraSessions.length,
        }, null, 2) };
        default: throw word("This action is unavailable in the browser demo.", "브라우저 데모에서는 이 작업을 실행할 수 없습니다.");
      }
    },
  },
});

const params = new URL(location.href).searchParams;
const embedded = parent !== browser;
const send = (mossband: string) => { if (embedded) parent.postMessage({ mossband }, location.origin); };
let revision = 0;

function waitFor<T extends Element>(selector: string, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => done(null), 8000);
    function done(result: T | null) {
      observer.disconnect();
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      if (result) resolve(result);
      else reject(new Error("Demo view unavailable: " + selector));
    }
    function cancel() { done(null); }
    function check() {
      const element = document.querySelector<T>(selector);
      if (element) done(element);
    }
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener("abort", cancel, { once: true });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    check();
  });
}

let transition = new AbortController();
async function show(view: string) {
  if (!["forest", "terminal", "wait", "search", "changes", "news"].includes(view)) return;
  const id = ++revision;
  transition.abort();
  transition = new AbortController();
  const signal = transition.signal;
  const click = async (selector: string) => (await waitFor<HTMLElement>(selector, signal)).click();
  document.documentElement.dataset.demoView = "";
  // Use the desktop controls so these views go through the app's ordinary entry points.
  try {
    for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) dialog.close();
    if (document.querySelector("#terminal-panel:not([hidden])")) await click("#terminal-close");
    if (document.querySelector("#robot-bubble:not([hidden])")) document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    if (view === "search") await click("#search-worktrees:not(:disabled)");
    if (view === "news") {
      await click("#forest-news");
      await waitFor("#forest-news-entries > *", signal);
    }
    if (view === "terminal" || view === "changes" || view === "wait") {
      const target = view === "wait" ? "sample-1" : "sample-0";
      const picker = await waitFor<HTMLSelectElement>("#room-select:not(:disabled)", signal);
      picker.value = target;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      await click('.worksite[data-desk="' + target + '"]');
      if (view !== "wait") await click("#robot-open");
      if (view === "changes") {
        await click("#terminal-changes:not([hidden])");
        await click("#changes-list button");
        await waitFor("#changes-patch > *", signal);
      }
      if (view === "terminal") {
        await waitFor("#terminal-panel .xterm", signal);
        await waitFor("#session-tab-2", signal);
      }
    }
    if (id === revision) document.documentElement.dataset.demoView = view;
  } catch {
    if (id === revision) document.documentElement.dataset.demoView = "error";
  }
}

window.addEventListener("message", event => {
  if (!embedded || event.source !== parent || event.origin !== location.origin) return;
  if (event.data?.mossband === "visible") {
    const next = event.data.visible === true;
    if (visible === next) return;
    visible = next;
    document.dispatchEvent(new Event("visibilitychange"));
  } else if (event.data?.mossband === "show") {
    void show(event.data.view);
  }
});

const label = document.createElement("span");
label.className = "demo-label";
label.textContent = word("Browser demo", "브라우저 데모");
document.querySelector(".brand")?.append(label);
document.title = word("Mossband browser demo", "Mossband 브라우저 데모");

try {
  await import("../src/main");
  await waitFor("#room-select option[value=sample-0]");
  const canvas = document.querySelector<HTMLCanvasElement>("#floor");
  const gl = canvas?.getContext("webgl2");
  if (!gl || gl.isContextLost()) send("unavailable");
  else {
    canvas?.addEventListener("webglcontextlost", () => send("unavailable"), { once: true });
    document.documentElement.dataset.demoReady = "true";
    send("ready");
    if (!embedded) void show(params.get("view") ?? "forest");
  }
} catch {
  send("unavailable");
}
