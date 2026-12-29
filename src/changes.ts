import { invoke } from "@tauri-apps/api/core";
import { ChangeNotesPanel, lineLabel } from "./change-notes-panel";
import { ChangeCommit, type CommitFile } from "./change-commit";
import { ChangePush } from "./change-push";
import { compareRows } from "./change-diff";
import { copyPatch, patchElements } from "./change-patch";
import { ReadFiles } from "./change-read";
import { anchorLines, lineMatch, patchRows, type NoteTarget, type PatchRow, type Scope } from "./changes-notes";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { errorText, type Room, type Said } from "./model";
import { language, t } from "./text";
import type { ReviewConnection } from "./terminal-review";
import { bindWebLink } from "./web-link-button";
import "./changes.css";

type Status = "added" | "modified" | "deleted" | "renamed" | "untracked" | "conflict";
type Notice = "hidden" | "binaryOrLarge" | "link" | "submodule" | "unavailable";
interface ChangedFile {
  path: string;
  version: string | null;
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
  requestPage: string | null;
}
interface Shown {
  room: Room;
  current: () => boolean;
  scope: Scope;
  path?: string;
  view?: View;
  viewScope?: Scope;
  error?: Said;
  expanded?: boolean;
}

const interval = 3000;
const layoutKey = "mossband.changes.split";
const statuses = () => ({ added: t.changesAdded, modified: t.changesModified, deleted: t.changesDeleted,
  renamed: t.changesRenamed, untracked: t.changesUntracked, conflict: t.changesConflict });
const notices = () => ({ hidden: t.changesHidden, binaryOrLarge: t.changesBinary, link: t.changesLink,
  submodule: t.changesSubmodule, unavailable: t.changesUnavailable });

function commitFiles(view: View): CommitFile[] {
  return view.files.map(({ path, previous, notice, status }) => ({ path, previous,
    status: () => statuses()[status],
    unavailable: notice ? () => notices()[notice] : status === "conflict" ? () => t.faults.commitConflict : undefined,
  }));
}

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
  private readonly split = byId<HTMLInputElement>("changes-split");
  private readonly mark = byId<HTMLButtonElement>("changes-read");
  private readonly expand = byId<HTMLButtonElement>("changes-expand");
  private readonly marks = new ReadFiles();
  private wide = false;
  private comparison = compareRows([]);
  private readonly fileNote = byId<HTMLButtonElement>("changes-note-file");
  private readonly addNote = byId<HTMLButtonElement>("changes-note-add");
  private readonly reviewNotes = byId<HTMLButtonElement>("changes-note-review");
  private readonly requestButton = byId<HTMLButtonElement>("changes-request");
  private readonly requestAddress = byId("changes-request-address");
  private readonly commitButton = byId<HTMLButtonElement>("changes-commit");
  private readonly commit: ChangeCommit;
  private readonly push: ChangePush;
  private readonly noteCards = byId("changes-file-notes");
  private readonly notes = new ChangeNotesPanel(() => { this.verifyNotes(); this.render(); });
  private shown?: Shown;
  private revision = 0;
  private timer?: number;
  private reading = false;
  private queued = false;
  private commitRefresh = false;
  private pullRefresh = false;
  private editorRoom?: Room;
  private rows = "";
  private patchKey = "";
  private noteKey = "";
  private patchText = "";
  private patchRows: PatchRow[] = [];
  private picked?: { first: number; last: number };
  private patchLanguage = language;

  constructor(private readonly openFile: (room: Room, path: string, current: () => boolean) => Promise<void>,
    private readonly restoreFocus: () => void, private readonly reviewSession: (room: Room) => ReviewConnection,
    residentMayWrite: (room: Room) => boolean, afterPull: () => void) {
    this.push = new ChangePush((room) => {
      if (this.shown?.room.id === room.id) {
        this.revision++;
        this.shown.view = undefined;
        this.picked = undefined;
        this.pullRefresh = true;
        this.render();
        this.request();
      }
      afterPull();
    }, (room, key, text) => this.notes.propose(key, `${room.name} · ${room.project}`, this.reviewSession(room), text));
    this.commit = new ChangeCommit((committed) => {
      if (committed) {
        this.revision++;
        this.commitRefresh = true;
        this.push.invalidate();
      }
      this.request();
    }, () => this.commitButton.focus(), residentMayWrite, () => this.push.open());
    bindWebLink(this.requestButton, () => {
      const shown = this.shown;
      const url = shown?.view?.requestPage;
      if (!shown || !url) return;
      return { url, current: () => this.shown === shown && shown.current() && !this.covered() && shown.view?.requestPage === url };
    }, () => {
      if (!this.shown) return;
      this.shown.error = () => t.editorLinkFailed;
      this.render();
    });
    this.commitButton.addEventListener("click", () => {
      const shown = this.shown;
      if (!shown?.view || shown.scope !== "pending" || shown.viewScope !== "pending") return;
      this.commit.open(shown.room, commitFiles(shown.view), shown.view.partial, () => this.shown === shown && shown.current());
    });
    this.closeButton.addEventListener("click", () => this.close());
    this.dialog.addEventListener("cancel", (event) => { event.preventDefault(); this.close(); });
    this.pending.addEventListener("change", () => this.scope("pending"));
    this.all.addEventListener("change", () => this.scope("all"));
    this.refresh.addEventListener("click", () => {
      this.revision++;
      this.request();
    });
    this.list.addEventListener("keydown", (event) => this.moveFileFocus(event));
    this.dialog.addEventListener("keydown", (event) => this.navigate(event));
    try { this.split.checked = localStorage.getItem(layoutKey) === "true"; } catch { /* Use one column. */ }
    this.split.addEventListener("change", () => {
      try { localStorage.setItem(layoutKey, String(this.split.checked)); } catch { /* Window only. */ }
      this.render();
    });
    const size = new ResizeObserver(() => {
      const wide = this.patch.parentElement!.clientWidth >= 50 * parseFloat(getComputedStyle(this.patch).fontSize);
      if (this.wide !== wide) {
        this.wide = wide;
        if (this.shown && this.split.checked) this.render();
      }
    });
    size.observe(this.patch.parentElement!);
    size.observe(byId("changes-columns"));
    this.mark.addEventListener("click", () => {
      const shown = this.shown;
      const file = shown?.view?.files.find((file) => file.path === shown.path);
      if (!shown || !file || shown.scope !== shown.viewScope) return;
      this.marks.toggle(shown.room.checkoutKey ?? shown.room.id, shown.scope, file);
      shown.expanded = false;
      if (this.marks.has(shown.room.checkoutKey ?? shown.room.id, shown.scope, file)) this.picked = undefined;
      this.render();
    });
    this.expand.addEventListener("click", () => {
      if (!this.shown) return;
      this.shown.expanded = true;
      this.render();
      this.patch.focus();
    });
    this.edit.addEventListener("click", () => void this.editFile());
    this.patch.addEventListener("keydown", (event) => this.moveLineFocus(event));
    const activateLine = (event: KeyboardEvent) => {
      const line = event.target as HTMLElement;
      if (!line.matches("[data-line]") || event.isComposing || event.altKey || event.metaKey || event.ctrlKey
        || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      if (!event.repeat && event.type === (event.key === "Enter" ? "keydown" : "keyup")) line.click();
    };
    this.patch.addEventListener("keydown", activateLine);
    this.patch.addEventListener("keyup", activateLine);
    this.dialog.addEventListener("copy", (event) => copyPatch(event, this.patch));
    let press: { x: number; y: number } | undefined;
    this.patch.addEventListener("pointerdown", (event) => { press = { x: event.clientX, y: event.clientY }; });
    this.patch.addEventListener("click", (event) => {
      const code = (event.target as Element).closest<HTMLElement>("[data-line]");
      const moved = press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 3;
      press = undefined;
      if (!code || event.detail > 1 || (event.detail === 1 && moved)) return;
      const index = Number(code.dataset.line);
      if (event.detail === 1) window.getSelection()?.removeAllRanges();
      code.focus({ preventScroll: true });
      if (event.detail !== 0 || this.picked?.last !== index) this.pick(index, event.shiftKey);
      if (event.detail === 0) this.openNote(code, true);
    });
    this.fileNote.addEventListener("click", () => this.openNote(this.fileNote));
    this.addNote.addEventListener("click", () => this.openNote(this.addNote, true));
    this.reviewNotes.addEventListener("click", () => {
      const shown = this.shown;
      if (!shown) return;
      this.reviewNotes.focus();
      const room = shown.room;
      this.notes.review(this.notes.book(room.checkoutKey ?? room.id), `${room.name} · ${room.project}`, this.reviewSession(room));
    });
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
    this.push.bind(room, current);
    this.revision++;
    this.list.scrollTop = this.patch.scrollTop = this.patch.scrollLeft = 0;
    say(byId("changes-room"), room.name);
    this.render();
    openModal(this.dialog);
    this.request();
  }

  verify() {
    if (this.shown && !this.shown.current()) this.close();
    else this.commit.verify();
  }

  quitWarning() {
    return this.notes.quitWarning();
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
    this.commit.close(true);
    this.push.detach();
    this.notes.close();
    this.pullRefresh = false;
    this.picked = undefined;
    this.revision++;
    this.queued = false;
    this.commitRefresh = false;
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
    shown.expanded = false;
    this.picked = undefined;
    shown.error = undefined;
    this.revision++;
    this.render();
    this.request();
  }

  private choose(path: string) {
    const shown = this.shown;
    if (!shown || shown.path === path) return;
    shown.path = path;
    shown.expanded = false;
    this.picked = undefined;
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
    return !!this.editorRoom || [...document.querySelectorAll("dialog[open]")]
      .some((dialog) => dialog !== this.dialog && !this.notes.covers(dialog));
  }

  private later() {
    window.clearTimeout(this.timer);
    if (this.shown && !document.hidden) this.timer = window.setTimeout(() => this.request(), interval);
  }

  private async read() {
    this.verify();
    const shown = this.shown;
    if (this.reading || !shown || document.hidden) return;
    if (this.covered() && !this.commitRefresh && !this.pullRefresh) return this.later();
    const afterCommit = this.commitRefresh;
    this.commitRefresh = false;
    this.pullRefresh = false;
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
      this.marks.refresh(shown.room.checkoutKey ?? shown.room.id, shown.scope, view.files, view.partial);
      shown.error = undefined;
      if (afterCommit) this.commit.remainingChanges(shown.room, commitFiles(view), view.partial);
      if (this.verifyNotes()) this.notes.refresh();
      this.render();
    } catch (error) {
      if (!current()) return;
      if (shown.viewScope) shown.scope = shown.viewScope;
      shown.error = () => errorText(error);
      if (afterCommit) this.commit.changesFailed(shown.room, error);
      this.render();
    } finally {
      this.reading = false;
      if (afterCommit && !current() && this.shown === shown) this.commitRefresh = true;
      if (this.queued) void this.read();
      else this.later();
    }
  }

  private fileButtons() {
    return [...this.list.querySelectorAll<HTMLButtonElement>("button")];
  }

  private navigate(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing
      || !this.shown || target.isContentEditable || target.matches("textarea, select, input:not([type=radio], [type=checkbox])")) return;
    const files = event.key === "ArrowLeft" || event.key === "ArrowRight";
    if (!files && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
    const move = (at: number, count: number) => at < 0 ? (step > 0 ? 0 : count - 1) : (at + step + count) % count;
    if (files) {
      const buttons = this.fileButtons();
      if (!buttons.length) return;
      const at = buttons.findIndex((button) => button.dataset.path === this.shown?.path);
      const button = buttons[move(at, buttons.length)];
      button.focus();
      button.click();
    } else if (!this.patch.hidden && this.comparison.starts.length) {
      const starts = this.comparison.starts;
      const line = Number(target.dataset.line ?? -1);
      const at = starts.findIndex((index) => step > 0 ? index > line : index >= line);
      const index = step > 0 ? starts[at < 0 ? 0 : at] : starts[at < 1 ? starts.length - 1 : at - 1];
      const button = this.patch.querySelector<HTMLElement>(`[data-line="${index}"]`);
      this.picked = undefined;
      this.updateSelection();
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }

  private moveFileFocus(event: KeyboardEvent) {
    if (event.altKey) return;
    const buttons = this.fileButtons();
    const at = buttons.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    const next = ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 } as Record<string, number>)[event.key];
    if (next === undefined) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(next, buttons.length - 1))]?.focus();
  }

  private renderFiles(files: ChangedFile[], read: Set<string>, selected?: string) {
    const key = JSON.stringify([language, files, [...read]]);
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
        if (read.has(path)) {
          button.className = "changes-read";
          name.prepend(`✓ ${t.changesRead} · `);
        }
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
    this.commitButton.hidden = !view || switching || shown?.scope !== "pending";
    say(byId("changes-base"), view?.base ? t.changesBase(view.base.branch, view.base.commit.slice(0, 12))
      : view ? t.changesNoBase : "");
    byId("changes-base").title = view?.base?.commit ?? "";
    say(byId("changes-count"), files.length ? t.changesCount(files.length) : "");
    say(byId("changes-list-note"), switching && !shown?.error ? t.changesReading
      : view && !files.length && !view.partial ? t.changesEmpty : "");
    const read = new Set(files.filter((file) => shown && this.marks.has(shown.room.checkoutKey ?? shown.room.id,
      shown.viewScope ?? shown.scope, file)).map((file) => file.path));
    this.renderFiles(files, read, shown?.path);
    const file = files.find(({ path }) => path === shown?.path);
    const preview = !switching && view?.preview?.path === shown?.path ? view?.preview : undefined;
    const marked = !!file && read.has(file.path);
    const folded = marked && !shown?.expanded && !!preview?.patch;
    this.mark.hidden = switching || !file?.version || !preview || !!shown?.error;
    say(this.mark, this.mark.hidden ? "" : marked ? t.changesUnmark : t.changesMark);
    const expandFocused = document.activeElement === this.expand;
    this.expand.hidden = !folded;
    say(byId("changes-narrow"), this.split.checked && !this.wide ? t.changesNarrow : "");
    say(byId("changes-path"), shown ? file?.path ?? shown.path ?? t.changesPreview : "");
    const editFocused = document.activeElement === this.edit;
    this.edit.hidden = switching || !preview?.editorPath;
    if (editFocused && this.edit.hidden) (this.patch.hidden ? this.closeButton : this.patch).focus({ preventScroll: true });
    const notice = preview?.notice ?? file?.notice;
    say(byId("changes-preview-note"), !shown ? "" : notice ? notices()[notice] : preview?.partial ? t.changesPartialPatch
      : preview?.patch ? "" : preview ? t.changesNoLines : file ? t.changesReading
        : shown?.path && view ? t.changesGone : t.changesChoose);
    const target = shown && !switching && file ? this.target(shown, file) : undefined;
    this.fileNote.hidden = !target;
    const book = shown && this.notes.book(shown.room.checkoutKey ?? shown.room.id);
    const notes = book ? book.notes : [];
    this.reviewNotes.disabled = !notes.length;
    say(this.reviewNotes, notes.length ? `${t.noteReview} · ${notes.length}` : t.noteReview);
    this.renderPatch(preview?.patch ?? "", folded, switching ? undefined : target);
    if (expandFocused && !folded) (this.patch.hidden ? this.closeButton : this.patch).focus({ preventScroll: true });
    const address = shown?.view?.requestPage;
    if (!address && [this.requestButton, this.requestAddress].includes(document.activeElement as HTMLElement)) {
      byId("changes-push").focus({ preventScroll: true });
    }
    this.requestButton.hidden = this.requestAddress.hidden = !address;
    say(this.requestAddress, address ?? "");
    const status = [shown?.error?.(), view?.partial && t.changesPartialFiles,
      view?.submodules && t.changesSubmoduleScope, book && book.unsaved && t.noteStorage].filter(Boolean).join(" ");
    say(byId("changes-notice"), status);
    byId("changes-notice").hidden = !status;
  }

  private target(shown: Shown, file: ChangedFile): NoteTarget {
    return { path: file.path, previous: file.previous, scope: shown.scope,
      base: shown.scope === "all" ? shown.view?.base?.commit ?? null : null };
  }

  private verifyNotes() {
    const shown = this.shown;
    if (!shown?.view || shown.scope !== shown.viewScope) return false;
    const { view } = shown;
    const book = this.notes.book(shown.room.checkoutKey ?? shown.room.id);
    const files = new Map(view.files.map((file) => [file.path, file]));
    const rows = view.preview && book.notes.some((note) => note.anchor && note.path === view.preview?.path)
      ? patchRows(view.preview.patch) : [];
    let changed = false;
    for (const note of book.notes) {
      if (note.stale) continue;
      const baseChanged = note.scope === "all" && note.base !== (view.base?.commit ?? null);
      if (!baseChanged && note.scope !== shown.scope) continue;
      const file = files.get(note.path);
      const compared = view.preview?.path === note.path && !view.preview.notice && !view.preview.partial;
      if (baseChanged || (!file && !view.partial) || (file && file.previous !== note.previous)
        || (note.anchor && compared && lineMatch(rows, note.anchor) < 0)) {
        note.stale = changed = true;
      }
    }
    if (changed) this.notes.save(book);
    return changed;
  }

  private renderPatch(patch: string, folded: boolean, target?: NoteTarget) {
    const shown = this.shown;
    const book = shown && this.notes.book(shown.room.checkoutKey ?? shown.room.id);
    const notes = book && shown.path ? book.notes.filter((note) => note.path === shown.path) : [];
    const key = JSON.stringify([patch, target, shown?.room.id]);
    const patchChanged = this.patchKey !== key;
    const split = this.wide && this.split.checked;
    const redraw = patchChanged || this.patchLanguage !== language || this.patch.classList.contains("split") !== split;
    if (patchChanged) {
      this.patchKey = key;
      this.patchText = patch;
      this.patchRows = patchRows(patch);
      this.comparison = compareRows(this.patchRows);
      this.picked = undefined;
    }
    this.patchLanguage = language;
    const hadFocus = this.patch.contains(document.activeElement);
    this.patch.hidden = !patch || folded;
    byId("changes-columns").hidden = !split || this.patch.hidden;
    if (!patch && hadFocus) this.closeButton.focus({ preventScroll: true });
    const notesKey = JSON.stringify([key, language, notes, split, folded]);
    if (this.noteKey === notesKey) return;
    this.noteKey = notesKey;
    const restore = keepScroll(this.patch, (child) => child.firstElementChild?.textContent ?? null);
    const active = document.activeElement as HTMLElement | null;
    const focusedRow = active?.dataset.line;
    const focusedCard = active?.closest<HTMLElement>("[data-note]")?.dataset.note;
    const focusedAction = active?.textContent;
    const inline = new Map<number, HTMLElement[]>();
    if (book) for (const note of notes) {
      const here = target && note.scope === target.scope && note.base === target.base && note.previous === target.previous;
      const row = here && !note.stale && note.anchor ? lineMatch(this.patchRows, note.anchor) : -1;
      const cards = inline.get(row) ?? [];
      cards.push(this.notes.noteCard(book, note, !here || row < 0 && !!note.anchor));
      inline.set(row, cards);
    }
    if (redraw) {
      this.patch.classList.toggle("split", split);
      this.patch.replaceChildren(...patchElements(this.patchRows, this.comparison, split, target));
    }
    for (const card of this.patch.querySelectorAll(".changes-note-card")) card.remove();
    for (const [row, cards] of inline) {
      if (row < 0) continue;
      const code = this.patch.querySelector<HTMLElement>(`[data-row="${row}"]`);
      for (const card of cards) {
        if (code?.dataset.side) card.dataset.side = code.dataset.side;
        code?.parentElement?.append(card);
      }
    }
    this.noteCards.replaceChildren(...inline.get(-1) ?? []);
    this.noteCards.hidden = !this.noteCards.childElementCount;
    this.updateSelection();
    restore();
    if (focusedCard && (hadFocus || !active?.isConnected)) {
      const next = [...this.dialog.querySelectorAll<HTMLButtonElement>("[data-note] button")].find((button) =>
        button.closest<HTMLElement>("[data-note]")?.dataset.note === focusedCard && button.textContent === focusedAction);
      (next ?? this.reviewNotes).focus({ preventScroll: true });
    } else if (focusedRow && hadFocus) {
      (this.patch.querySelector<HTMLElement>(`[data-line="${focusedRow}"]`) ?? this.patch).focus({ preventScroll: true });
    }
  }

  private moveLineFocus(event: KeyboardEvent) {
    if (event.altKey) return;
    const keys = ["ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key) || !(event.target === this.patch || (event.target as HTMLElement).dataset.line)) return;
    const buttons = [...this.patch.querySelectorAll<HTMLElement>("[data-line]")]
      .sort((a, b) => Number(a.dataset.line) - Number(b.dataset.line));
    const at = buttons.indexOf(event.target as HTMLElement);
    if (!buttons.length || at < 0 && event.key === "ArrowUp") return;
    let index = at + (event.key === "ArrowUp" ? -1 : 1);
    if (event.key === "Home") index = 0;
    if (event.key === "End") index = buttons.length - 1;
    const to = buttons[Math.max(0, Math.min(index, buttons.length - 1))];
    event.preventDefault();
    to.focus();
    if (event.shiftKey) {
      if (!this.picked && at >= 0) this.pick(Number(buttons[at].dataset.line), false);
      this.pick(Number(to.dataset.line), true);
    } else {
      this.picked = undefined;
      this.updateSelection();
    }
  }

  private pick(index: number, extend: boolean) {
    const first = extend && this.picked ? this.picked.first : index;
    this.picked = { first: this.patchRows[first]?.hunk === this.patchRows[index]?.hunk ? first : index, last: index };
    this.updateSelection();
  }

  private updateSelection() {
    const picked = this.picked;
    const anchor = picked && anchorLines(this.patchRows, picked.first, picked.last);
    for (const button of this.patch.querySelectorAll<HTMLElement>("[data-line]")) {
      const at = Number(button.dataset.line);
      const selected = picked && at >= Math.min(picked.first, picked.last) && at <= Math.max(picked.first, picked.last);
      if (button.ariaPressed !== String(!!selected)) button.ariaPressed = String(!!selected);
    }
    this.addNote.hidden = !anchor;
    say(byId("changes-note-hint"), anchor ? t.noteSelection(lineLabel({ anchor } as NoteTarget))
      : this.patchText && !this.patch.hidden ? t.noteSelect : "");
  }

  private openNote(from: HTMLElement, lines = false) {
    const shown = this.shown;
    const file = shown?.view?.files.find(({ path }) => path === shown.path);
    if (!shown || !file || shown.scope !== shown.viewScope) return;
    const target = this.target(shown, file);
    if (lines) {
      const picked = this.picked;
      if (!picked || !(target.anchor = anchorLines(this.patchRows, picked.first, picked.last))) return;
    }
    from.focus({ preventScroll: true });
    this.notes.edit(this.notes.book(shown.room.checkoutKey ?? shown.room.id), target);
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
