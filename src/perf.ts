// Frame measurements and a load driver. Only builds made with VITE_MOSSBAND_PERF=1 reach this file:
// every call to it sits behind that constant, so other builds drop it.
import { invoke } from "@tauri-apps/api/core";
import type { Room, Snapshot } from "./model";

const warmupMs = 1000 * Number(import.meta.env.VITE_MOSSBAND_PERF_WARMUP ?? 60);
const reportMs = 5000;

const intervals: number[] = [];
const drawTimes: number[] = [];
const calls: number[] = [];
const triangles: number[] = [];
const models: number[] = [];
let draws = 0;

// With VITE_MOSSBAND_PERF_WINDOW=1, scripts/qa/forest_native.py makes up the residents and moves the real
// window. It reads what macOS told the page and what each picture showed: whose hand is up, and
// where the first few walkers are.
const windowed = import.meta.env.VITE_MOSSBAND_PERF_WINDOW === "1";
const told: { at: number; event: string }[] = [];
const pictures: { at: number; hands: string[]; walkers: Record<string, number[]> }[] = [];

function describePicture() {
  const shown = (kind: string) => [...document.querySelectorAll<HTMLElement>(`.resident${kind}:not([hidden])`)];
  return {
    at: Date.now(),
    hands: shown("[data-waiting]").map((button) => button.dataset.desk!),
    walkers: Object.fromEntries(shown("[data-outing]").map((button) =>
      [button.dataset.desk!, button.style.transform.match(/-?[\d.]+px/g)!.slice(0, 2).map(parseFloat)])),
  };
}
let since: number | undefined;

const measuring = () => since !== undefined && performance.now() - since >= warmupMs;

export function recordDraw(info: { calls: number; triangles: number }, count: number, milliseconds: number) {
  draws++;
  if (windowed) pictures.push(describePicture());
  if (!measuring()) return;
  drawTimes.push(milliseconds);
  calls.push(info.calls);
  triangles.push(info.triangles);
  models.push(count);
}

// The time since the drawing loop's last turn, for turns that drew.
export function recordInterval(milliseconds: number) {
  if (milliseconds > 0 && measuring()) intervals.push(milliseconds);
}

function spread(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  // Nearest rank, so every number was really measured.
  const at = (share: number) => sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
  const round = (value: number | null) => value === null ? null : Math.round(value * 10) / 10;
  return { n: sorted.length, p50: round(at(0.5)), p95: round(at(0.95)), p99: round(at(0.99)), max: round(at(1)) };
}

export function summary() {
  return {
    warmupMs,
    measuredMs: measuring() ? Math.round(performance.now() - since! - warmupMs) : 0,
    draws,
    intervalMs: spread(intervals),
    drawMs: spread(drawTimes),
    calls: spread(calls),
    triangles: spread(triangles),
    models: spread(models),
  };
}

// What each terminal was given: its length and CRC-32, to compare with what the stand-in wrote.
const outputs = new Map<string, { bytes: number; crc: number }>();
let crcs: Uint32Array | undefined;
// The stand-in answers a key with this byte and never writes it otherwise.
const echo = 0x7e;
let echoed: (() => void) | undefined;

export function recordOutput(roomId: string, bytes: Uint8Array) {
  const seen = outputs.get(roomId) ?? { bytes: 0, crc: 0 };
  crcs ??= Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value;
  });
  let crc = ~seen.crc;
  for (const byte of bytes) crc = crcs[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  outputs.set(roomId, { bytes: seen.bytes + bytes.length, crc: ~crc >>> 0 });
  if (echoed && bytes.includes(echo)) echoed();
}

const pause = (milliseconds: number) => new Promise((ok) => setTimeout(ok, milliseconds));
const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();

// Worktrees on a branch that starts with load- get a session through the same buttons a user presses.
async function startLoad() {
  const picker = document.querySelector<HTMLSelectElement>("#room-select")!;
  while (picker.disabled) await pause(100);
  const waiting = () => document.querySelector<HTMLButtonElement>('#waiting-list [aria-label*=", load-"]');
  const failed: string[] = [];
  for (let button; (button = waiting());) {
    const id = button.dataset.desk!;
    button.click();
    click("#robot-open");
    const start = document.querySelector<HTMLButtonElement>("#terminal-start")!;
    for (let tries = 0; tries < 100 && start.hidden; tries++) await pause(100);
    start.click();
    for (let tries = 0; tries < 100 && button.isConnected; tries++) await pause(100);
    click("#terminal-close");
    // Waiting for it again would never end.
    if (button.isConnected) { failed.push(id); break; }
  }
  return failed;
}

// Types one key at a time into the open terminal. A time ends with the frame after xterm has read the
// answer. A key without one in five seconds counts as that long.
async function type(count: number) {
  const times: number[] = [];
  for (let key = 0; key < count; key++) {
    const input = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    const began = performance.now();
    await new Promise<void>((done) => {
      const late = setTimeout(done, 5000);
      echoed = () => { clearTimeout(late); requestAnimationFrame(() => done()); };
      input.dispatchEvent(new InputEvent("input", { data: "k", inputType: "insertText" }));
    });
    echoed = undefined;
    times.push(performance.now() - began);
    await pause(15 + 20 * Math.random());
  }
  return spread(times);
}

// scripts/qa/pty_native.py asks for a step by writing control.json, and reads terminals.json.
async function followPty(rooms: Room[], failedStarts: string[]) {
  const find = (path: string) => Promise.any(rooms.map(async ({ id: worktreeId }) =>
    ({ worktreeId, ...await invoke<{ text: string; version: string }>("editor_read", { worktreeId, path }) })));
  if (!await find("control.json").catch(() => undefined)) return;
  const branch = new Map(rooms.map((room) => [room.id, room.branch]));
  // Another page has another one.
  const boot = Math.random();
  let done = -1;
  let keys: object | undefined;
  for (;;) {
    try {
      const control = JSON.parse((await find("control.json")).text) as { n: number; open?: string; keys?: number };
      if (control.n !== done) {
        done = control.n;
        keys = undefined;
        if (control.open) {
          const id = rooms.find((room) => room.branch === control.open)!.id;
          const picker = document.querySelector<HTMLSelectElement>("#room-select")!;
          picker.value = id;
          picker.dispatchEvent(new Event("change"));
          await pause(300);
          document.querySelector<HTMLElement>(`[data-desk="${id}"]`)!.click();
          click("#robot-open");
          for (let tries = 0; tries < 50 && !document.querySelector(".xterm-helper-textarea"); tries++) await pause(100);
        }
        if (control.keys) void type(control.keys).then((times) => { keys = times; });
      }
      const conditions = await invoke<Record<string, { waiting: { kind: string } | null }>>("terminal_activity");
      const { worktreeId, version } = await find("terminals.json");
      const text = JSON.stringify({
        boot, at: Date.now(), done, keys, failedStarts, hidden: document.hidden, status: document.querySelector("#terminal-status")!.textContent,
        terminals: Object.fromEntries([...outputs].map(([id, seen]) => [branch.get(id), seen])),
        waits: Object.fromEntries(Object.entries(conditions).map(([id, one]) => [branch.get(id), one.waiting?.kind ?? null])),
      }) + "\n";
      await invoke("editor_save", { worktreeId, path: "terminals.json", version, text });
    } catch (error) {
      console.error(error);
    }
    await pause(300);
  }
}

// The window cannot write files of its own, so the report goes into the fixture's perf.json.
async function report(rooms: Room[], failedStarts: string[]) {
  for (const { id: worktreeId } of rooms) {
    try {
      const { version } = await invoke<{ version: string }>("editor_read", { worktreeId, path: "perf.json" });
      const running = (await invoke<Snapshot>("office_snapshot", { fresh: false })).rooms.filter(({ state }) => state === "running").length;
      const text = JSON.stringify({ ...summary(), running, failedStarts }) + "\n";
      await invoke("editor_save", { worktreeId, path: "perf.json", version, text });
      return;
    } catch { /* This worktree has no report file. */ }
  }
}

// From the click on a resident in view until the frame after the one that shows their bubble.
async function chooseResidents(count: number) {
  const times: number[] = [];
  const bubble = document.querySelector<HTMLElement>("#robot-bubble")!;
  const frame = () => new Promise((ok) => requestAnimationFrame(ok));
  for (let one = 0; one < count; one++) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await pause(100 + 50 * Math.random());
    const near = [...document.querySelectorAll<HTMLButtonElement>(".resident:not([hidden])")];
    const button = near[one % near.length];
    const name = button.querySelector(".desk-label > :last-child")!.textContent;
    const began = performance.now();
    button.click();
    do await frame(); while (performance.now() - began < 5000 &&
      (bubble.hidden || document.querySelector("#robot-title")!.textContent !== name));
    await frame();
    times.push(performance.now() - began);
  }
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  return times;
}

function followWindow() {
  const tell = (event: string) => told.push({ at: Date.now(), event });
  document.addEventListener("visibilitychange", () => tell(document.hidden ? "hidden" : "visible"), true);
  window.addEventListener("focus", () => tell("focus"), true);
  window.addEventListener("blur", () => tell("blur"), true);
  let chosen: number[] | undefined;
  Object.assign(window, {
    mossbandPerf: summary,
    mossbandWindow: () => ({ told, pictures, chosen, hidden: document.hidden, focus: document.hasFocus() }),
    mossbandChoose: (count: number) => { chosen = undefined; void chooseResidents(count).then((times) => { chosen = times; }); },
    mossbandReset: () => {
      for (const list of [intervals, drawTimes, calls, triangles, models, told, pictures]) list.length = 0;
      since = performance.now() - warmupMs;
      draws = 0;
    },
  });
}

export async function run() {
  if (windowed) return followWindow();
  // The forest animates only for a focused window, and a measured one stays behind the others.
  document.hasFocus = () => true;
  window.addEventListener("blur", (event) => event.stopImmediatePropagation(), true);
  Object.assign(window, { mossbandPerf: summary });
  // Kept from an earlier run: every folder made by perf_build.sh shares one web storage.
  const still = document.querySelector<HTMLButtonElement>("#still")!;
  if (still.ariaPressed === "true") still.click();
  const failedStarts = await startLoad();
  await followPty((await invoke<Snapshot>("office_snapshot", { fresh: false })).rooms, failedStarts);
  // Every run is measured from the same view: no bubble, the first worktree in sight.
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  const picker = document.querySelector<HTMLSelectElement>("#room-select")!;
  picker.selectedIndex = 0;
  picker.dispatchEvent(new Event("change"));
  since = performance.now();
  for (;;) {
    await pause(reportMs);
    if (measuring()) await report((await invoke<Snapshot>("office_snapshot", { fresh: false })).rooms, failedStarts);
  }
}
