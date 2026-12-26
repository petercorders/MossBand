import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { t } from "./text";
import "./nudge.css";

type Authorization = "allowed" | "undecided" | "denied" | "unavailable";
interface View {
  badge: boolean;
  alerts: boolean;
  muted: boolean;
  authorization: Authorization;
}
type Setting = { kind: "badge" | "alerts"; on: boolean } | { kind: "hour" | "today" | "resume" };
interface Target { id: string; number: number }
interface Open { target: Target | null }

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const trigger = element<HTMLButtonElement>("nudge-settings");
const dialog = element<HTMLDialogElement>("nudge-dialog");
const title = element("nudge-title");
const status = element("nudge-status");
const badge = element<HTMLInputElement>("nudge-badge");
const alerts = element<HTMLInputElement>("nudge-alerts");
const pause = element<HTMLFieldSetElement>("nudge-pause");
const resume = element<HTMLButtonElement>("nudge-resume");
const retry = element<HTMLButtonElement>("nudge-retry");

let view: View | undefined;
let busy = false;
let failed = false;

function render() {
  badge.checked = view?.badge ?? false;
  alerts.checked = view?.alerts ?? false;
  badge.disabled = alerts.disabled = pause.disabled = busy || !view;
  dialog.setAttribute("aria-busy", String(busy));
  resume.hidden = !view?.muted;
  retry.hidden = !failed;
  const authorization = view?.authorization;
  status.textContent = failed ? t.nudgeFailed : busy ? t.nudgeChecking
    : authorization === "denied" ? t.nudgeDenied
    : authorization === "unavailable" ? t.nudgeUnavailable
    : authorization === "undecided" && view?.alerts ? t.nudgeUndecided
    : view?.muted ? t.nudgeMuted : "";
}

async function update(action?: Setting) {
  if (busy) return;
  const focus = dialog.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  busy = true;
  failed = false;
  render();
  try {
    view = await invoke<View>("nudge_settings", { action });
  } catch {
    failed = true;
  } finally {
    busy = false;
    render();
    if (dialog.open && focus && document.activeElement === document.body) {
      (focus.hidden ? element("nudge-hour") : focus).focus({ preventScroll: true });
    }
  }
}

function settings() {
  trigger.hidden = false;
  trigger.addEventListener("click", () => {
    openModal(dialog);
    title.focus({ preventScroll: true });
    void update();
  });
  dialog.addEventListener("close", () => { if (!dialog.open) trigger.focus({ preventScroll: true }); });
  element("nudge-close").addEventListener("click", () => dialog.close());
  badge.addEventListener("change", () => void update({ kind: "badge", on: badge.checked }));
  alerts.addEventListener("change", () => void update({ kind: "alerts", on: alerts.checked }));
  element("nudge-hour").addEventListener("click", () => void update({ kind: "hour" }));
  element("nudge-today").addEventListener("click", () => void update({ kind: "today" }));
  resume.addEventListener("click", () => void update({ kind: "resume" }));
  retry.addEventListener("click", () => void update());
  window.addEventListener("focus", () => { if (dialog.open) void update(); });
  onLanguage(render);
}

export function lowerOutside(worktreeId: string, number: number) {
  if (isTauri()) void invoke("nudge_lower", { worktreeId, number }).catch(() => { /* The forest can still lower its hand. */ });
}

export function canOpenNudge() {
  return !document.hidden && !document.querySelector("dialog[open]");
}

export function watchNudges(open: (target: Target | null) => Promise<boolean>) {
  if (!isTauri() || !navigator.platform.toLowerCase().includes("mac")) return;
  settings();
  let reading = false;
  let again = false;
  let queued: Open | null = null;
  async function read() {
    if (!canOpenNudge()) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        queued = await invoke<Open | null>("nudge_take_open") ?? queued;
        if (queued && canOpenNudge() && await open(queued.target)) queued = null;
      } while (again);
    } catch { /* A click does not change the session. */ }
    finally { reading = false; }
  }
  document.addEventListener("close", () => void read(), true);
  document.addEventListener("visibilitychange", () => void read());
  void listen("nudge-open", () => void read()).then(read, read);
}
