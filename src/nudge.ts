import { mac } from "./platform";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { onLanguage } from "./language";
import { focusIfLost, openModal } from "./modal";
import { errorText, isFault, type Said } from "./model";
import { t } from "./text";
import "./nudge.css";

type Authorization = "allowed" | "undecided" | "denied" | "unavailable" | "unreadable";
interface View {
  badge: boolean;
  alerts: boolean;
  quietUntil: number;
  authorization: Authorization;
}
type Setting = { kind: "badge" | "alerts"; on: boolean } | { kind: "hour" | "today" | "resume" };
interface Target { id: string; session?: string; number: number }
interface Open { target: Target | null }

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const trigger = element<HTMLButtonElement>("nudge-settings");
const dialog = element<HTMLDialogElement>("nudge-dialog");
const title = element("nudge-title");
const status = element("nudge-status");
const badge = element<HTMLInputElement>("nudge-badge");
const alerts = element<HTMLInputElement>("nudge-alerts");
const pause = element<HTMLFieldSetElement>("nudge-pause");
const paused = element("nudge-paused");
const hour = element<HTMLButtonElement>("nudge-hour");
const today = element<HTMLButtonElement>("nudge-today");
const resume = element<HTMLButtonElement>("nudge-resume");
const retry = element<HTMLButtonElement>("nudge-retry");

let view: View | undefined;
let busy = false;
let failure: Said | undefined;
let expiry: number | undefined;

function render() {
  badge.checked = view?.badge ?? false;
  alerts.checked = view?.alerts ?? false;
  const authorization = view?.authorization;
  badge.disabled = pause.disabled = busy || !view;
  alerts.disabled = badge.disabled || authorization === "unavailable";
  dialog.setAttribute("aria-busy", String(busy));
  const remaining = (view?.quietUntil ?? 0) * 1000 - Date.now();
  const muted = remaining > 0;
  paused.hidden = resume.hidden = !muted;
  hour.hidden = today.hidden = muted;
  clearTimeout(expiry);
  if (dialog.open && muted) {
    expiry = window.setTimeout(() => { if (busy) render(); else void update(); }, remaining);
  }
  retry.hidden = !failure && authorization !== "unreadable";
  status.textContent = failure ? failure() : busy ? t.nudgeChecking
    : authorization === "denied" ? t.nudgeDenied
    : authorization === "unavailable" ? t.nudgeUnavailable
    : authorization === "unreadable" ? t.nudgeUnreadable
    : authorization === "undecided" && view?.alerts ? t.nudgeUndecided : "";
}

async function update(action?: Setting) {
  if (busy) return;
  const focus = dialog.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  busy = true;
  failure = undefined;
  render();
  try {
    view = await invoke<View>("nudge_settings", { action });
  } catch (error) {
    failure = () => isFault(error) && error.code === "notificationsNewer" ? errorText(error) : t.nudgeFailed;
  } finally {
    busy = false;
    render();
    const active = document.activeElement;
    if (dialog.open && focus && (active === focus || active === dialog || !dialog.contains(active))) {
      const replacement = pause.contains(focus) ? (resume.hidden ? hour : resume) : alerts;
      const restored = focus.hidden ? replacement : focus;
      (restored.matches(":disabled") ? badge : restored).focus({ preventScroll: true });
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
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    clearTimeout(expiry);
    focusIfLost(trigger);
  });
  element("nudge-close").addEventListener("click", () => dialog.close());
  badge.addEventListener("change", () => void update({ kind: "badge", on: badge.checked }));
  alerts.addEventListener("change", () => void update({ kind: "alerts", on: alerts.checked }));
  hour.addEventListener("click", () => void update({ kind: "hour" }));
  today.addEventListener("click", () => void update({ kind: "today" }));
  resume.addEventListener("click", () => void update({ kind: "resume" }));
  retry.addEventListener("click", () => void update());
  window.addEventListener("focus", () => { if (dialog.open) void update(); });
  onLanguage(render);
}

export function lowerOutside(worktreeId: string, number: number) {
  if (isTauri() && mac) void invoke("nudge_lower", { worktreeId, number }).catch(() => { /* The forest can still lower its hand. */ });
}

export function canOpenNudge() {
  return !document.hidden && !document.querySelector("dialog[open]");
}

export function watchNudges(open: (target: Target | null) => Promise<boolean>) {
  if (!isTauri() || !mac) return;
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
