import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Waiting } from "./activity";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import type { WorkKind } from "./seats";
import { language, t } from "./text";
import "./forest-news.css";

export type NewsKind = "finished" | "permission" | "question" | "interrupted" | "ended" | "error" | "committed" | "pushed";

export interface NewsResident {
  id: string;
  checkout: string;
  name: string;
  project: string;
}

export interface NewsTarget extends NewsResident {
  kind?: NewsKind;
  wait?: number;
}

interface NewsEntry {
  number: number;
  resident: NewsResident;
  at: number;
  place?: WorkKind;
  kind: NewsKind;
}

interface CurrentWait {
  resident: NewsResident;
  place?: WorkKind;
  at: number;
  waiting: Pick<Waiting, "number" | "kind">;
}

type View = {
  entries: NewsEntry[];
  seen: number;
  storage: "ready" | "protected" | "unavailable";
};

type Action = { kind: "read" | "clear" } | { kind: "seen"; through: number } | { kind: "places"; places: Record<string, WorkKind> };
type Message = "gone" | "noLongerWaiting" | "checking" | "unavailable" | "cannotVisit" | "clearFailed" | "cleared";
type Visit = (target: NewsTarget, current: () => boolean) => Promise<(() => void) | Message>;

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const opener = element<HTMLButtonElement>("forest-news");
const dialog = element<HTMLDialogElement>("forest-news-dialog");
const title = element("forest-news-title");
const body = element("forest-news-body");
const waitingSection = element("forest-news-waiting");
const waitingRows = element("forest-news-waiting-rows");
const entries = element("forest-news-entries");
const empty = element("forest-news-empty");
const notice = element("forest-news-status");
const close = element<HTMLButtonElement>("forest-news-close");
const clear = element<HTMLButtonElement>("forest-news-clear");
const clearStatus = element("forest-news-clear-status");
const confirmation = element<HTMLDialogElement>("forest-news-confirm");
const confirm = element<HTMLButtonElement>("forest-news-confirm-clear");
const cancel = element<HTMLButtonElement>("forest-news-confirm-cancel");
const unavailable: View = { entries: [], seen: 0, storage: "unavailable" };

function text(tag: string, content: string, className?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = content;
  return node;
}

export class ForestNews {
  private view = unavailable;
  private waiting: CurrentWait[] = [];
  private serial = Promise.resolve();
  private pendingRead = false;
  private placeKey?: string;
  private initialSeen?: number;
  private through = 0;
  private returnTo?: HTMLElement;
  private generation = 0;
  private message?: Message;
  private clearMessage?: Message;
  private busy = false;
  private clearing = false;

  constructor(private readonly visit: Visit, private readonly paper: (unread: boolean) => void) {
    opener.addEventListener("click", () => this.open());
    close.addEventListener("click", () => this.dismiss());
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.dismiss();
    });
    clear.addEventListener("click", () => {
      openModal(confirmation, "alertdialog");
      cancel.focus();
    });
    cancel.addEventListener("click", () => confirmation.close());
    confirmation.addEventListener("cancel", (event) => {
      if (this.clearing) event.preventDefault();
    });
    confirmation.addEventListener("close", () => {
      if (!confirmation.open) clear.focus({ preventScroll: true });
    });
    confirm.addEventListener("click", () => void this.clear());
    onLanguage(() => this.render());
    void listen("forest-news-changed", () => this.refresh()).then(() => this.refresh(), () => this.refresh());
    document.addEventListener("visibilitychange", () => { if (!document.hidden) this.refresh(); });
    window.addEventListener("focus", () => this.refresh());
  }

  open(from: HTMLElement = opener) {
    if (document.querySelector("dialog[open]")) return false;
    this.generation++;
    this.returnTo = from;
    this.message = this.view === unavailable ? "checking" : undefined;
    this.busy = false;
    this.initialSeen = this.view === unavailable ? undefined : this.view.seen;
    this.through = 0;
    body.scrollTop = 0;
    openModal(dialog);
    this.render();
    title.focus({ preventScroll: true });
    this.refresh();
    return true;
  }

  showPlaces(places: Record<string, WorkKind>) {
    const key = JSON.stringify(places);
    if (this.placeKey === key) return;
    this.placeKey = key;
    void this.request({ kind: "places", places }).then((view) => {
      if (view === unavailable && this.placeKey === key) this.placeKey = undefined;
    });
  }

  showWaiting(current: (Omit<CurrentWait, "at" | "waiting"> & { waiting: Waiting })[]) {
    const old = new Map(this.waiting.map((entry) => [entry.resident.id, entry]));
    const next = current.map(({ resident, place, waiting }) => {
      const previous = old.get(resident.id);
      const at = previous?.waiting.number === waiting.number ? previous.at : Date.now() - waiting.seconds * 1000;
      return { resident, place, at, waiting: { number: waiting.number, kind: waiting.kind } };
    });
    if (JSON.stringify(next) === JSON.stringify(this.waiting)) return;
    this.waiting = next;
    if (dialog.open) this.render();
  }

  private refresh() {
    if (this.pendingRead) return;
    this.pendingRead = true;
    void this.request({ kind: "read" }, () => { this.pendingRead = false; });
  }

  private request(action: Action, starting?: () => void) {
    // A read cannot paint a view from before a clear or reverse a seen marker.
    const answer = this.serial.then(async () => {
      starting?.();
      let view: View;
      try {
        view = await invoke<View>("forest_news", { action }) ?? unavailable;
      } catch {
        view = unavailable;
      }
      this.receive(view);
      return view;
    });
    this.serial = answer.then(() => undefined, () => undefined);
    return answer;
  }

  private receive(view: View) {
    this.view = view;
    if (this.message === "checking" && !this.busy) this.message = undefined;
    const hasNew = view.entries.some(({ number }) => number > view.seen);
    opener.classList.toggle("has-paper", hasNew);
    this.paper(hasNew);
    if (dialog.open) this.initialSeen ??= view.seen;
    this.render();
  }

  private dismiss(restoreFocus = true) {
    dialog.close();
    if (this.through > this.view.seen) {
      // A second visit can start before the save reply reaches the WebView.
      this.receive({ ...this.view, seen: this.through });
      void this.request({ kind: "seen", through: this.through });
    }
    if (restoreFocus) this.returnTo?.focus({ preventScroll: true });
    this.returnTo = undefined;
  }

  private async clear() {
    if (this.clearing) return;
    this.clearing = confirm.disabled = cancel.disabled = true;
    confirmation.focus();
    const view = await this.request({ kind: "clear" });
    this.clearing = confirm.disabled = cancel.disabled = false;
    this.clearMessage = view.storage === "ready" ? "cleared" : "clearFailed";
    clearStatus.textContent = t.forestNewsMessages[this.clearMessage];
    confirmation.close();
  }

  private async visitRow(target: NewsTarget) {
    if (this.busy) return;
    const generation = this.generation;
    const current = () => dialog.open && generation === this.generation;
    this.busy = true;
    this.message = "checking";
    this.showMessage();
    const result = await this.visit(target, current).catch(() => "cannotVisit" as const);
    if (!current()) return;
    this.busy = false;
    if (typeof result === "string") {
      this.message = result;
      this.showMessage();
      return;
    }
    this.dismiss(false);
    result();
  }

  private showMessage() {
    notice.textContent = this.message ? t.forestNewsMessages[this.message] :
      this.view.storage === "protected" ? t.forestNewsProtected :
      this.view.storage === "unavailable" ? t.forestNewsMessages.unavailable : "";
  }

  private render() {
    const hasNew = opener.classList.contains("has-paper");
    opener.setAttribute("aria-description", hasNew ? t.forestNewsUnread : "");
    if (this.clearMessage) clearStatus.textContent = t.forestNewsMessages[this.clearMessage];
    if (!dialog.open) return;
    this.showMessage();
    waitingSection.hidden = !this.waiting.length;
    empty.hidden = this.view.entries.length > 0 || this.view === unavailable && this.message === "checking";
    const date = new Intl.DateTimeFormat(language, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const row = (target: NewsTarget, at: number, place: WorkKind | undefined, key: string, unread: boolean) => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.newsRow = key;
      button.toggleAttribute("data-new", unread);
      const name = text("strong", target.name, "forest-news-name");
      const detail = text("span", place ? [target.project, t.places[place]].join(" · ") : target.project, "forest-news-place");
      const phrase = target.wait !== undefined && (target.kind === "permission" || target.kind === "question")
        ? t.waits[target.kind].reason : t.forestNewsKinds[target.kind!];
      const summary = text("span", phrase, "forest-news-summary");
      if (unread) summary.append(text("span", " · " + t.forestNewsUnread, "visually-hidden"));
      const time = text("time", date.format(at), "forest-news-time") as HTMLTimeElement;
      time.dateTime = new Date(at).toISOString();
      button.append(name, detail, summary, time);
      button.addEventListener("click", () => void this.visitRow(target));
      li.append(button);
      return li;
    };
    const active = document.activeElement as HTMLElement | null;
    const focused = active?.dataset.newsRow;
    const scroll = body.scrollTop;
    const top = focused ? active?.getBoundingClientRect().top : undefined;
    waitingRows.replaceChildren(...this.waiting.map(({ resident, waiting, at, place }) =>
      row({ ...resident, kind: waiting.kind, wait: waiting.number }, at, place, `waiting/${resident.id}`, false)));
    entries.replaceChildren(...this.view.entries.map(({ resident, kind, at, place, number }) =>
      row({ ...resident, kind }, at, place, String(number), number > (this.initialSeen ?? this.view.seen))));
    this.through = Math.max(this.through, ...this.view.entries.map(({ number }) => number));
    if (focused) {
      const keep = Array.from(dialog.querySelectorAll<HTMLElement>("[data-news-row]")).find((item) => item.dataset.newsRow === focused);
      (keep ?? title).focus({ preventScroll: true });
      if (keep && top !== undefined) {
        body.scrollTop += keep.getBoundingClientRect().top - top;
        return;
      }
    }
    body.scrollTop = scroll;
  }
}
