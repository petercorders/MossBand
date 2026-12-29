import { invoke } from "@tauri-apps/api/core";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { showTaskDrafts } from "./task";
import { t } from "./text";
import { bindWebLink } from "./web-link-button";
import "./information.css";

type View = "about" | "preview" | "licenses";
type Message = () => string;
type Preview = { id: number; contents: string };
type Notices = typeof import("./third-party-notices.json");

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const trigger = element<HTMLButtonElement>("information");
const dialog = element<HTMLDialogElement>("information-dialog");
const title = element("information-title");
const scroller = dialog.querySelector<HTMLElement>(".information-body")!;
const back = element<HTMLButtonElement>("information-back");
const close = element<HTMLButtonElement>("information-close");
const diagnosticsButton = element<HTMLButtonElement>("information-diagnostics");
const releaseButton = element<HTMLButtonElement>("information-releases");
const version = element("information-version");
const runningVersion = (window as Window & { __MOSSBAND_VERSION__?: string }).__MOSSBAND_VERSION__;
const noticesButton = element<HTMLButtonElement>("information-notices");
const clearNews = element<HTMLButtonElement>("forest-news-clear");
const clearNotebook = element<HTMLButtonElement>("forest-notebook-clear");
const clearGarden = element<HTMLButtonElement>("garden-clear");
const retry = element<HTMLButtonElement>("diagnostics-retry");
const save = element<HTMLButtonElement>("diagnostics-save");
const status = element("information-status");
const taskDetails = element<HTMLDetailsElement>("information-task-details");
const contents = element("diagnostics-contents");
const entries = element<HTMLSelectElement>("notice-entry");
const available = element<HTMLOptGroupElement>("notice-available");
const unverified = element<HTMLOptGroupElement>("notice-unverified");
const license = element("notice-license");
const missing = element("notice-missing");
const licenseText = element("notice-contents");
const views = {
  about: element("information-about"),
  preview: element("information-preview"),
  licenses: element("information-licenses"),
};

let view: View = "about";
let message: Message | undefined;
let preview: Preview | undefined;
let preparing: Promise<Preview> | undefined;
let notices: Notices | undefined;
let saving = false;
let generation = 0;
let returnFocus: HTMLElement = trigger;

function showMessage(next?: Message) {
  message = next;
  status.textContent = next?.() ?? "";
}

function showTitle() {
  const titles = { about: t.informationTitle, preview: t.diagnosticsPreview, licenses: t.openSourceNotices };
  title.textContent = titles[view];
  version.hidden = !runningVersion;
  version.textContent = runningVersion ? t.informationVersion(runningVersion) : "";
}

function showAssignments() {
  const opened = generation;
  const root = element("information-task-drafts");
  const status = element("information-task-status");
  root.replaceChildren();
  status.textContent = "";
  if (taskDetails.open) void showTaskDrafts(root, status,
    () => dialog.open && taskDetails.open && view === "about" && generation === opened);
}

function show(viewToOpen: View) {
  view = viewToOpen;
  generation++;
  preview = undefined;
  contents.textContent = "";
  contents.hidden = true;
  retry.hidden = true;
  save.hidden = true;
  diagnosticsButton.hidden = noticesButton.hidden = clearNews.hidden = clearNotebook.hidden = clearGarden.hidden = view !== "about";
  back.hidden = view === "about";
  for (const [name, section] of Object.entries(views)) section.hidden = name !== view;
  showMessage();
  showTitle();
  scroller.scrollTop = 0;
  title.focus({ preventScroll: true });
  if (view === "about") showAssignments();
}

async function showPreview() {
  show("preview");
  const opened = generation;
  showMessage(() => t.diagnosticsPreparing);
  try {
    // A report still being prepared also serves a user who goes back and reopens it.
    // One request at a time keeps the backend's save slot aligned with the visible preview.
    const report = await (preparing ??= invoke<Preview>("diagnostics_preview").finally(() => { preparing = undefined; }));
    if (!dialog.open || opened !== generation) return;
    preview = report;
    contents.textContent = report.contents;
    contents.hidden = false;
    save.hidden = false;
    showMessage();
  } catch {
    if (!dialog.open || opened !== generation) return;
    retry.hidden = false;
    showMessage(() => t.diagnosticsUnavailable);
  }
}

function showLicense() {
  const entry = notices?.entries[Number(entries.value)];
  if (!entry || !notices) return;
  license.textContent = entry.selectedLicense && entry.selectedLicense !== entry.license
    ? t.noticesSelected(entry.selectedLicense, entry.license ?? "")
    : entry.license ?? t.noticesUnknown;
  missing.textContent = entry.missing.length ? t.noticesMissing(entry.missing.join(", "))
    : "standardMit" in entry && entry.standardMit ? t.noticesStandardMit : "";
  const texts = notices.texts as Record<string, string>;
  licenseText.textContent = [...entry.sources, ...entry.documents.map(({ name, id }) => name + "\n\n" + texts[id])].join("\n\n");
  licenseText.hidden = !licenseText.textContent;
  licenseText.scrollTop = 0;
}

function labelGroups() {
  available.label = t.noticesAvailable;
  unverified.label = t.noticesUnverified;
}

async function showNotices() {
  show("licenses");
  const opened = generation;
  showMessage(() => t.noticesLoading);
  try {
    if (!notices) notices = await import("./third-party-notices.json");
    if (!dialog.open || opened !== generation) return;
    if (!entries.options.length) {
      for (const [index, { kind, name, version, selectedLicense, documents }] of notices.entries.entries()) {
        const option = document.createElement("option");
        option.value = String(index);
        option.textContent = [kind, name, version].join(" · ");
        const group = selectedLicense && documents.length ? available : unverified;
        group.append(option);
      }
      labelGroups();
      entries.disabled = false;
    }
    showMessage();
    showLicense();
  } catch {
    if (!dialog.open || opened !== generation) return;
    retry.hidden = false;
    showMessage(() => t.noticesUnavailable);
  }
}

taskDetails.addEventListener("toggle", () => {
  if (dialog.open && view === "about") showAssignments();
});
export function showAbout(opener: HTMLElement = trigger) {
  if (!dialog.open) {
    returnFocus = opener;
    openModal(dialog);
  }
  show("about");
}
trigger.addEventListener("click", () => showAbout());
dialog.addEventListener("cancel", (event) => { if (saving) event.preventDefault(); });
dialog.addEventListener("keydown", (event) => {
  if (saving && event.key === "Escape") event.preventDefault();
});
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  generation++;
  preview = undefined;
  contents.textContent = "";
  taskDetails.open = false;
  element("information-task-drafts").replaceChildren();
  if (returnFocus.getClientRects().length) returnFocus.focus({ preventScroll: true });
  else trigger.focus({ preventScroll: true });
});
close.addEventListener("click", () => dialog.close());
bindWebLink(releaseButton, () => {
  const opened = generation;
  return { url: "https://github.com/petercorders/MossBand/releases",
    current: () => dialog.open && view === "about" && opened === generation };
}, () => showMessage(() => t.editorLinkFailed));
back.addEventListener("click", () => show("about"));
diagnosticsButton.addEventListener("click", () => void showPreview());
noticesButton.addEventListener("click", () => void showNotices());
entries.addEventListener("change", showLicense);
retry.addEventListener("click", () => void (view === "preview" ? showPreview() : showNotices()));
save.addEventListener("click", async () => {
  if (saving || !preview) return;
  saving = save.disabled = back.disabled = close.disabled = true;
  status.tabIndex = -1;
  status.focus({ preventScroll: true });
  let focus = close;
  showMessage(() => t.diagnosticsChoosing);
  try {
    const written = await invoke<boolean>("diagnostics_save", { id: preview.id });
    if (!written) focus = save;
    showMessage(() => written ? t.diagnosticsSaved : t.diagnosticsCancelled);
  } catch (error) {
    focus = save;
    const known = typeof error === "object" && error !== null && "code" in error && error.code === "disk";
    showMessage(() => known ? t.diagnosticsWriteFailed : t.diagnosticsWriteUnknown);
  } finally {
    saving = save.disabled = back.disabled = close.disabled = false;
    focus.focus({ preventScroll: true });
  }
});
onLanguage(() => {
  showTitle();
  showMessage(message);
  labelGroups();
  if (view === "licenses") showLicense();
});
showTitle();
