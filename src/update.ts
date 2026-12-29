import { invoke, isTauri } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { showAbout } from "./information";
import { onLanguage } from "./language";
import { language, t } from "./text";
import "./update.css";

type Offer = { version: string; english: string; korean: string; downloaded: boolean };
type Progress = { received: number; total: number | null };
type Stage = "idle" | "checking" | "offered" | "downloading" | "ready" | "installing";

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const notice = element("update-notice");
const noticeText = element("update-notice-text");
const noticeOpen = element<HTMLButtonElement>("update-notice-open");
const about = element<HTMLDialogElement>("information-dialog");
const heading = element("update-title");
const check = element<HTMLButtonElement>("update-check");
const download = element<HTMLButtonElement>("update-download");
const cancel = element<HTMLButtonElement>("update-cancel");
const restart = element<HTMLButtonElement>("update-restart");
const later = element<HTMLButtonElement>("update-later");
const auto = element<HTMLInputElement>("update-auto");
const progress = element<HTMLProgressElement>("update-progress");
const status = element("update-status");
const version = element("update-version");
const installed = element("update-installed");
const notes = element("update-notes");

const preference = "mossband.update.automatic";
const checkedAt = "mossband.update.checked";
const day = 24 * 60 * 60 * 1000;
let next = 0;
let lastCheck = 0;
let stage: Stage = "idle";
let offer: Offer | undefined;
let installedVersion = "";
let message: (() => string) | undefined;
let queued = false;
let restartRequested = false;
let transfer: Promise<void> | undefined;
let canCancel = false;

try {
  auto.checked = localStorage.getItem(preference) !== "off";
  const time = Number(localStorage.getItem(checkedAt));
  if (Number.isFinite(time) && time <= Date.now()) lastCheck = time;
} catch { /* Settings remain available for this run. */ }

function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

function render() {
  notice.hidden = !offer;
  const title = offer ? t.updateVersion(offer.version) : "";
  setText(noticeText, title);
  setText(version, title);
  installed.hidden = !installedVersion;
  setText(installed, installedVersion ? t.updateInstalled(installedVersion) : "");
  version.hidden = !offer;
  notes.hidden = !offer;
  const localizedNotes = language === "ko" ? offer?.korean : offer?.english;
  setText(notes, localizedNotes || t.updateNotesUnavailable);
  setText(status, message?.() ?? "");
  check.disabled = !["idle", "offered"].includes(stage);
  download.hidden = stage !== "offered";
  cancel.hidden = stage !== "downloading";
  cancel.disabled = !canCancel;
  progress.hidden = cancel.hidden;
  restart.hidden = later.hidden = stage !== "ready";
  later.setAttribute("aria-pressed", String(queued));
}

function code(failure: unknown) {
  return typeof failure === "string" ? failure : "";
}

function failed(failure: unknown) {
  const name = code(failure);
  return () => t.updateFailures[name as keyof typeof t.updateFailures] ?? t.updateFailures.install;
}

export function showUpdates(opener?: HTMLElement) {
  showAbout(opener);
  heading.scrollIntoView({ block: "start" });
  heading.focus({ preventScroll: true });
}

function schedule() {
  window.clearTimeout(next);
  if (!auto.checked || !isTauri()) return;
  next = window.setTimeout(() => {
    if (stage === "idle" || stage === "offered") void checkNow(false);
    else next = window.setTimeout(schedule, 60_000);
  }, Math.max(5000, lastCheck + day - Date.now()));
}

async function checkNow(manual: boolean) {
  if (stage !== "idle" && stage !== "offered") return;
  stage = "checking";
  message = manual ? () => t.updateChecking : undefined;
  if (document.activeElement === check) heading.focus({ preventScroll: true });
  render();
  lastCheck = Date.now();
  try { localStorage.setItem(checkedAt, String(lastCheck)); } catch { /* Use the in-memory timestamp. */ }
  try {
    offer = (await invoke<Offer | null>("update_check")) ?? undefined;
    stage = offer?.downloaded ? "ready" : offer ? "offered" : "idle";
    message = offer?.downloaded ? () => t.updateReady : manual && !offer ? () => t.updateCurrent : undefined;
  } catch (error) {
    offer = undefined;
    stage = "idle";
    message = manual ? failed(error) : undefined;
  }
  render();
  schedule();
}

async function fetchUpdate() {
  canCancel = false;
  stage = "downloading";
  message = () => t.updateDownloading;
  progress.removeAttribute("value");
  if (document.activeElement === download) heading.focus({ preventScroll: true });
  render();
  try {
    await invoke("update_download");
    stage = "ready";
    message = () => t.updateReady;
  } catch (error) {
    stage = "offered";
    message = failed(error);
  }
  const moveFocus = document.activeElement === cancel;
  render();
  if (moveFocus && about.open) (stage === "ready" ? restart : download).focus();
}

async function cancelDownload() {
  if (!transfer) return;
  canCancel = false;
  message = () => t.updateCancelling;
  if (document.activeElement === cancel) heading.focus({ preventScroll: true });
  render();
  try {
    await invoke("update_cancel");
  } catch (error) {
    canCancel = true;
    message = failed(error);
    render();
    return;
  }
  await transfer;
}

export function willInstallOnQuit() {
  return stage === "ready" && (restartRequested || queued);
}

export function updateQuitWarning() {
  if (!willInstallOnQuit()) return "";
  return restartRequested ? t.updateQuitWarning : t.updateQuitAndInstall;
}

export function updateQuitAction() {
  if (!willInstallOnQuit()) return "";
  return restartRequested ? t.updateRestart : t.updateInstallAndQuit;
}

export function finishUpdateQuit() {
  restartRequested = false;
}

export async function stopUpdateDownload() {
  if (transfer) await cancelDownload();
}

export async function installUpdate() {
  stage = "installing";
  message = () => t.updateInstalling;
  render();
  try {
    await invoke("update_restart", { relaunch: restartRequested });
  } catch (error) {
    stage = "ready";
    queued = false;
    message = failed(error);
    render();
    throw error;
  }
}

noticeOpen.addEventListener("click", () => showUpdates(noticeOpen));
check.addEventListener("click", () => void checkNow(true));
download.addEventListener("click", () => {
  if (stage !== "offered") return;
  transfer = fetchUpdate().finally(() => { transfer = undefined; });
});
cancel.addEventListener("click", () => void cancelDownload());
restart.addEventListener("click", async () => {
  if (stage !== "ready" || restartRequested) return;
  restartRequested = true;
  about.close();
  try {
    await getCurrentWindow().close();
  } catch (error) {
    restartRequested = false;
    message = failed(error);
    render();
    showUpdates();
  }
});
later.addEventListener("click", () => {
  queued = !queued;
  message = () => queued ? t.updateQueued : t.updateReady;
  render();
});
auto.addEventListener("change", () => {
  try { localStorage.setItem(preference, auto.checked ? "on" : "off"); }
  catch { /* The choice still applies in this window. */ }
  schedule();
});
onLanguage(render);
if (isTauri()) {
  void getVersion().then((version) => {
    if (version) installedVersion = version;
    render();
  }).catch(() => {});
  void listen("check-for-updates", () => {
    showUpdates();
    void checkNow(true);
  }).catch(() => {});
  void listen<Progress>("update-progress", ({ payload }) => {
    if (stage !== "downloading") return;
    if (payload.total && payload.total > 0) progress.value = 100 * payload.received / payload.total;
    else progress.removeAttribute("value");
    if (payload.received === 0) {
      canCancel = true;
      render();
    }
  }).catch(() => {});
}
schedule();
render();
