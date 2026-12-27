import { invoke } from "@tauri-apps/api/core";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { errorText, type Room, type Said } from "./model";
import { language, t } from "./text";
import "./changes.css";

type Scope = "pending" | "all";
type Status = "added" | "modified" | "deleted" | "renamed" | "untracked" | "conflict";
type Notice = "hidden" | "binaryOrLarge" | "link" | "submodule" | "unavailable";
interface ChangedFile {
  path: string;
  previous: string | null;
  status: Status;
  added: number | null;
  removed: number | null;
  notice: Notice | null;
}
interface Preview {
  path: string;
  patch: string;
  partial: boolean;
  notice: Notice | null;
  editorPath: string | null;
}
interface View {
  base: { branch: string; commit: string } | null;
  files: ChangedFile[];
  partial: boolean;
  submodules: boolean;
  preview: Preview | null;
}
interface Shown {
  room: Room;
  current: () => boolean;
  scope: Scope;
  path?: string;
  view?: View;
  viewScope?: Scope;
  error?: Said;
}

const interval = 3000;
const statuses = () => ({ added: t.changesAdded, modified: t.changesModified, deleted: t.changesDeleted,
  renamed: t.changesRenamed, untracked: t.changesUntracked, conflict: t.changesConflict });
const notices = () => ({ hidden: t.changesHidden, binaryOrLarge: t.changesBinary, link: t.changesLink,
  submodule: t.changesSubmodule, unavailable: t.changesUnavailable });

function byId<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

function say(element: HTMLElement, message: string) {
  if (element.textContent !== message) element.textContent = message;
}

function keepScroll(scroller: HTMLElement, label: (child: Element) => string | null) {
  const { scrollTop, scrollLeft } = scroller;
  const top = scroller.getBoundingClientRect().top;
  const first = scrollTop > 0 && [...scroller.children].find((child) => child.getBoundingClientRect().bottom > top);
  const name = first ? label(first) : null;
  const offset = first ? first.getBoundingClientRect().top - top : 0;
  return () => {
    scroller.scrollTop = scrollTop;
    scroller.scrollLeft = scrollLeft;
    if (name === null) return;
    const matches = [...scroller.children].filter((child) => label(child) === name);
    if (matches.length === 1) scroller.scrollTop += matches[0].getBoundingClientRect().top - top - offset;
  };
}

export class WorktreeChanges {
  private readonly dialog = byId<HTMLDialogElement>("changes-dialog");
  private readonly closeButton = byId<HTMLButtonElement>("changes-close");
  private readonly pending = byId<HTMLInputElement>("changes-pending");
  private readonly all = byId<HTMLInputElement>("changes-all");
  private readonly refresh = byId<HTMLButtonElement>("changes-refresh");
  private readonly list = byId<HTMLUListElement>("changes-list");
  private readonly edit = byId<HTMLButtonElement>("changes-edit");
  private readonly patch = byId("changes-patch");
  private shown?: Shown;
  private revision = 0;
  private timer?: number;
  private reading = false;
  private queued = false;
  private editorRoom?: Room;
  private rows = "";

  constructor(private readonly openFile: (room: Room, path: string, current: () => boolean) => Promise<void>,
    private readonly restoreFocus: () => void) {
    this.closeButton.addEventListener("click", () => this.close());
    this.dialog.addEventListener("cancel", (event) => { event.preventDefault(); this.close(); });
    this.pending.addEventListener("change", () => this.scope("pending"));
    this.all.addEventListener("change", () => this.scope("all"));
    this.refresh.addEventListener("click", () => this.request());
    this.list.addEventListener("keydown", (event) => this.moveFileFocus(event));
    this.edit.addEventListener("click", () => void this.editFile());
    document.addEventListener("visibilitychange", () => {
      if (!this.shown) return;
      if (document.hidden) {
        this.revision++;
        window.clearTimeout(this.timer);
      } else this.request();
    });
    onLanguage(() => this.render());
  }

  open(room: Room, current: () => boolean) {
    if (this.shown) return;
    this.shown = { room, current, scope: "pending" };
    this.revision++;
    this.list.scrollTop = this.patch.scrollTop = this.patch.scrollLeft = 0;
    say(byId("changes-room"), room.name);
    this.render();
    openModal(this.dialog);
    this.request();
  }

  verify() {
    if (this.shown && !this.shown.current()) this.close();
  }

  returnFromEditor(room: Room) {
    if (this.editorRoom !== room) return false;
    this.editorRoom = undefined;
    if (!this.shown?.current() || this.shown.room !== room) return false;
    (this.edit.hidden ? this.closeButton : this.edit).focus({ preventScroll: true });
    this.request();
    return true;
  }

  private close() {
    if (!this.shown) return;
    this.shown = undefined;
    this.revision++;
    this.queued = false;
    window.clearTimeout(this.timer);
    this.dialog.close();
    say(byId("changes-room"), "");
    this.render();
    this.restoreFocus();
  }

  private scope(scope: Scope) {
    const shown = this.shown;
    if (!shown || shown.scope === scope) return;
    shown.scope = scope;
    shown.error = undefined;
    this.revision++;
    this.render();
    this.request();
  }

  private choose(path: string) {
    const shown = this.shown;
    if (!shown || shown.path === path) return;
    shown.path = path;
    this.revision++;
    this.patch.scrollTop = this.patch.scrollLeft = 0;
    this.render();
    this.request();
  }

  private request() {
    window.clearTimeout(this.timer);
    if (!this.shown || document.hidden) return;
    this.queued = true;
    void this.read();
  }

  private covered() {
    return !!this.editorRoom || [...document.querySelectorAll("dialog[open]")].some((dialog) => dialog !== this.dialog);
  }

  private later() {
    window.clearTimeout(this.timer);
    if (this.shown && !document.hidden) this.timer = window.setTimeout(() => this.request(), interval);
  }

  private async read() {
    this.verify();
    const shown = this.shown;
    if (this.reading || !shown || document.hidden) return;
    if (this.covered()) return this.later();
    this.reading = true;
    this.queued = false;
    const revision = this.revision;
    const current = () => this.revision === revision && shown.current() && !document.hidden;
    try {
      const view = await invoke<View>("worktree_changes", { worktreeId: shown.room.id, scope: shown.scope, selected: shown.path });
      if (!current()) return;
      if (!view.base) shown.scope = "pending";
      shown.viewScope = shown.scope;
      shown.view = view;
      shown.error = undefined;
      this.render();
    } catch (error) {
      if (!current()) return;
      if (shown.viewScope) shown.scope = shown.viewScope;
      shown.error = () => errorText(error);
      this.render();
    } finally {
      this.reading = false;
      if (this.queued) void this.read();
      else this.later();
    }
  }

  private fileButtons() {
    return [...this.list.querySelectorAll<HTMLButtonElement>("button")];
  }

  private moveFileFocus(event: KeyboardEvent) {
    const buttons = this.fileButtons();
    const at = buttons.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    const next = ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 } as Record<string, number>)[event.key];
    if (next === undefined) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(next, buttons.length - 1))]?.focus();
  }

  private renderFiles(files: ChangedFile[], selected?: string) {
    const key = JSON.stringify([language, files]);
    if (this.rows !== key) {
      this.rows = key;
      const focused = this.list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.path : undefined;
      const restore = keepScroll(this.list, (item) => item.firstElementChild?.getAttribute("data-path") ?? null);
      const labels = statuses();
      this.list.replaceChildren(...files.map(({ path, previous, status, added, removed, notice }) => {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.path = path;
        button.dataset.status = status;
        button.addEventListener("click", () => this.choose(path));
        const name = document.createElement("span");
        name.className = "changes-filename";
        name.textContent = previous ? t.changesMove(previous, path) : path;
        const meta = document.createElement("span");
        meta.className = "changes-meta";
        const label = document.createElement("span");
        label.textContent = labels[status];
        const count = document.createElement("span");
        count.className = "changes-delta";
        if (added !== null && removed !== null) {
          const plus = document.createElement("span");
          plus.className = "changes-plus";
          plus.textContent = `+${added}`;
          const minus = document.createElement("span");
          minus.className = "changes-minus";
          minus.textContent = `−${removed}`;
          count.append(plus, minus);
          count.setAttribute("aria-label", t.changesLineCount(added, removed));
        } else if (notice) count.textContent = t.changesNoCounts;
        meta.append(label, count);
        button.append(name, meta);
        item.append(button);
        return item;
      }));
      restore();
      if (focused) (this.fileButtons().find((button) => button.dataset.path === focused) ?? this.refresh).focus({ preventScroll: true });
    }
    const buttons = this.fileButtons();
    const current = buttons.find((button) => button.dataset.path === selected);
    for (const button of buttons) {
      if (button === current) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
      button.tabIndex = button === (current ?? buttons[0]) ? 0 : -1;
    }
  }

  private render() {
    const shown = this.shown;
    const view = shown?.view;
    const files = view?.files ?? [];
    const switching = !!shown && shown.viewScope !== shown.scope;
    this.pending.checked = shown?.scope !== "all";
    this.all.checked = shown?.scope === "all";
    this.all.disabled = !view?.base;
    say(byId("changes-base"), view?.base ? t.changesBase(view.base.branch, view.base.commit.slice(0, 12))
      : view ? t.changesNoBase : "");
    byId("changes-base").title = view?.base?.commit ?? "";
    say(byId("changes-count"), files.length ? t.changesCount(files.length) : "");
    say(byId("changes-list-note"), switching && !shown?.error ? t.changesReading
      : view && !files.length && !view.partial ? t.changesEmpty : "");
    this.renderFiles(files, shown?.path);
    const file = files.find(({ path }) => path === shown?.path);
    const preview = view?.preview?.path === shown?.path ? view?.preview : undefined;
    say(byId("changes-path"), shown ? file?.path ?? shown.path ?? t.changesPreview : "");
    const editFocused = document.activeElement === this.edit;
    this.edit.hidden = switching || !preview?.editorPath;
    if (editFocused && this.edit.hidden) (this.patch.hidden ? this.closeButton : this.patch).focus({ preventScroll: true });
    const notice = preview?.notice ?? file?.notice;
    say(byId("changes-preview-note"), !shown ? "" : notice ? notices()[notice] : preview?.partial ? t.changesPartialPatch
      : preview?.patch ? "" : preview ? t.changesNoLines : file ? t.changesReading
        : shown?.path && view ? t.changesGone : t.changesChoose);
    this.renderPatch(preview?.patch ?? "");
    const status = [shown?.error?.(), view?.partial && t.changesPartialFiles,
      view?.submodules && t.changesSubmoduleScope].filter(Boolean).join(" ");
    say(byId("changes-notice"), status);
    byId("changes-notice").hidden = !status;
  }

  private renderPatch(patch: string) {
    const hadFocus = document.activeElement === this.patch;
    this.patch.hidden = !patch;
    if (!patch && hadFocus) this.closeButton.focus({ preventScroll: true });
    if (this.patch.textContent === patch) return;
    const restore = keepScroll(this.patch, (child) => child.textContent);
    this.patch.replaceChildren(...(patch.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((line) => {
      const part = document.createElement("span");
      if (line.startsWith("+")) part.className = "changes-plus";
      if (line.startsWith("-")) part.className = "changes-minus";
      if (line.startsWith("@@")) part.className = "changes-hunk";
      part.textContent = line;
      return part;
    }));
    restore();
  }

  private async editFile() {
    const shown = this.shown;
    const preview = shown?.view?.preview;
    const path = preview?.editorPath;
    if (!shown || shown.viewScope !== shown.scope || !path || preview.path !== shown.path || this.editorRoom) return;
    const revision = this.revision;
    const current = () => this.shown === shown && this.revision === revision && shown.current()
      && shown.view?.preview?.editorPath === path;
    this.editorRoom = shown.room;
    try {
      await this.openFile(shown.room, path, current);
    } catch (error) {
      if (current()) {
        shown.error = () => errorText(error);
        this.render();
      }
    } finally {
      if (!document.querySelector("dialog.editor[open]")) this.returnFromEditor(shown.room);
    }
  }
}
