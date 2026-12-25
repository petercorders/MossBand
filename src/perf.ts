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
let since: number | undefined;

const measuring = () => since !== undefined && performance.now() - since >= warmupMs;

export function recordDraw(info: { calls: number; triangles: number }, count: number, milliseconds: number) {
  draws++;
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

export async function run() {
  // The forest animates only for a focused window, and a measured one stays behind the others.
  document.hasFocus = () => true;
  window.addEventListener("blur", (event) => event.stopImmediatePropagation(), true);
  Object.assign(window, { mossbandPerf: summary });
  // Kept from an earlier run: every folder made by perf_build.sh shares one web storage.
  const still = document.querySelector<HTMLButtonElement>("#still")!;
  if (still.ariaPressed === "true") still.click();
  const failedStarts = await startLoad();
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
