import { editorShortcutAria, mac } from "./platform";
import { invoke } from "@tauri-apps/api/core";
import { fill, onLanguage } from "./language";
import { openModal } from "./modal";
import { errorText, type Said } from "./model";
import { t } from "./text";

type Mode = "files" | "contents";
interface FoundLine { number: number; start: number; end: number; before: string; matched: string; after: string }
interface FoundFile { path: string; version: string; lines: FoundLine[] }
interface Results { files: FoundFile[]; limited: boolean; unreadable: boolean }
export interface FindTarget {
  path: string;
  version: string;
  line?: Pick<FoundLine, "number" | "start" | "end">;
}

export function findShortcut(event: KeyboardEvent): Mode | undefined {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey ||
      event.metaKey === event.ctrlKey || (!mac && event.metaKey)) return;
  if (event.code === "KeyP" && !event.shiftKey) return "files";
  if (event.code === "KeyF" && event.shiftKey) return "contents";
}

export class EditorFind {
  private readonly panel = document.createElement("dialog");
  private readonly input: HTMLInputElement;
  private readonly matchCase: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;
  private readonly modeButtons: NodeListOf<HTMLButtonElement>;
  private opener?: HTMLElement;
  private worktreeId?: string;
  private mode: Mode = "files";
  private request = 0;
  private timer?: number;
  private composing = false;
  private results?: Results;
  private message?: Said;
  private active = -1;
  private targets: FindTarget[] = [];
  private rows: HTMLElement[] = [];

  constructor(private readonly choose: (target: FindTarget) => void) {
    this.panel.className = "editor-prompt editor-owned editor-find";
    this.panel.setAttribute("aria-labelledby", "editor-find-title");
    this.panel.innerHTML = `
      <header class="editor-find-header">
        <h2 id="editor-find-title" data-t="editorFindTitle"></h2>
        <button type="button" data-t="close" id="editor-find-close"></button>
      </header>
      <div class="editor-find-tools">
        <div class="editor-find-modes">
          <button type="button" data-mode="files" data-t="editorFindFiles" aria-keyshortcuts="${editorShortcutAria("P")}"></button>
          <button type="button" data-mode="contents" data-t="editorFindContents" aria-keyshortcuts="${editorShortcutAria("Shift+F")}"></button>
        </div>
        <input id="editor-find-query" type="search" role="combobox" aria-autocomplete="list"
          aria-expanded="false" aria-controls="editor-find-results" maxlength="256" autocomplete="off" spellcheck="false" autofocus>
        <div class="editor-find-disk">
          <label><input type="checkbox" id="editor-find-case"> <span data-t="editorFindCase"></span></label>
          <span id="editor-find-disk-note" data-t="editorFindDisk"></span>
        </div>
      </div>
      <p id="editor-find-status" role="status"></p>
      <div id="editor-find-results" role="listbox" data-t-label="editorFindResults" hidden></div>
    `;
    fill(this.panel);
    document.body.append(this.panel);
    this.input = this.panel.querySelector("#editor-find-query")!;
    this.matchCase = this.panel.querySelector("#editor-find-case")!;
    this.list = this.panel.querySelector("#editor-find-results")!;
    this.status = this.panel.querySelector("#editor-find-status")!;
    this.modeButtons = this.panel.querySelectorAll("[data-mode]");
    for (const button of this.modeButtons) {
      button.addEventListener("click", () => this.changeMode(button.dataset.mode as Mode));
    }
    this.panel.querySelector("#editor-find-close")!.addEventListener("click", () => this.close());
    this.panel.addEventListener("keydown", (event) => this.key(event));
    this.panel.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (!this.composing) this.close();
    });
    this.input.addEventListener("input", () => { if (!this.composing) this.schedule(); });
    this.input.addEventListener("compositionstart", () => {
      this.composing = true;
      void this.stop();
      this.reset();
    });
    this.input.addEventListener("compositionend", () => {
      this.composing = false;
      if (this.panel.open) this.schedule();
    });
    this.matchCase.addEventListener("change", () => this.schedule());
    this.list.addEventListener("click", (event) => {
      const row = (event.target as Element).closest<HTMLElement>("[data-index]");
      if (row) this.openTarget(Number(row.dataset.index));
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.pause();
      else if (this.panel.open && document.hasFocus()) this.schedule();
    });
    window.addEventListener("blur", () => this.pause());
    window.addEventListener("focus", () => {
      if (this.panel.open && !document.hidden) this.schedule();
    });
    onLanguage(() => {
      if (!this.panel.open) return;
      this.label();
      this.render();
    });
  }

  open(worktreeId: string, mode: Mode, opener: HTMLElement) {
    if (!this.panel.open) {
      this.worktreeId = worktreeId;
      this.opener = opener;
      this.input.value = "";
    }
    this.changeMode(mode);
  }

  close() {
    if (!this.panel.open) return;
    void this.stop();
    this.panel.close();
    this.worktreeId = undefined;
    this.composing = false;
    this.input.value = "";
    this.reset();
    this.opener?.focus({ preventScroll: true });
    this.opener = undefined;
  }

  private key(event: KeyboardEvent) {
    if (this.composing || event.isComposing || event.keyCode === 229) return;
    const mode = findShortcut(event);
    if (mode) {
      event.preventDefault();
      if (!event.repeat) this.changeMode(mode);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      return;
    }
    if (event.target !== this.input || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) this.openTarget(this.active);
    } else if (this.rows.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.select((this.active + step + this.rows.length) % this.rows.length, true);
    }
  }

  private openTarget(index: number) {
    const target = this.targets[index];
    if (!target || this.composing) return;
    this.close();
    this.choose(target);
  }

  private changeMode(mode: Mode) {
    this.mode = mode;
    this.label();
    if (!this.panel.open) openModal(this.panel);
    this.input.focus();
    this.input.select();
    this.schedule();
  }

  private label() {
    const contents = this.mode === "contents";
    this.input.setAttribute("aria-label", contents ? t.editorFindTextLabel : t.editorFindNameLabel);
    this.input.placeholder = contents ? t.editorFindTextLabel : t.editorFindNameLabel;
    this.panel.querySelector<HTMLElement>(".editor-find-disk")!.hidden = !contents;
    if (contents) this.input.setAttribute("aria-describedby", "editor-find-disk-note");
    else this.input.removeAttribute("aria-describedby");
    for (const button of this.modeButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.mode === this.mode));
    }
  }

  private stop() {
    this.request++;
    window.clearTimeout(this.timer);
    return invoke<number>("editor_find_stop").catch(() => undefined);
  }

  private pause() {
    if (!this.panel.open) return;
    void this.stop();
    this.reset(() => t.editorFindPaused);
  }

  private reset(message?: Said) {
    this.results = undefined;
    this.message = message;
    this.active = -1;
    this.render();
  }

  private schedule() {
    const worktreeId = this.worktreeId;
    const ticket = this.stop();
    const request = this.request;
    const text = this.mode === "files" ? this.input.value.trim() : this.input.value;
    const query = this.mode === "files" ? { kind: "files", text }
      : { kind: "contents", text, matchCase: this.matchCase.checked };
    const paused = document.hidden || !document.hasFocus();
    this.reset(paused ? () => t.editorFindPaused : text ? () => t.editorFinding : undefined);
    if (!worktreeId || !text || paused || this.composing) return;
    const current = () => this.panel.open && request === this.request && document.hasFocus() && !document.hidden;
    this.timer = window.setTimeout(async () => {
      try {
        const id = await ticket;
        if (!current()) return;
        if (id === undefined) {
          this.message = () => t.editorFindUnavailable;
        } else {
          const results = await invoke<Results | null>("editor_find", { worktreeId, ticket: id, query });
          if (!current()) return;
          this.results = results ?? undefined;
          this.message = results ? undefined : () => t.editorFindPaused;
        }
      } catch (error) {
        if (!current()) return;
        this.message = () => errorText(error);
      }
      this.render();
    }, 140);
  }

  private render() {
    this.targets = [];
    this.rows = [];
    this.list.replaceChildren();
    for (const { path, version, lines } of this.results?.files ?? []) {
      if (!lines.length) {
        const row = this.option(this.list, { path, version });
        const slash = path.lastIndexOf("/");
        const name = document.createElement("strong");
        name.textContent = path.slice(slash + 1);
        row.append(name);
        if (slash >= 0) {
          const folder = document.createElement("span");
          folder.textContent = path.slice(0, slash);
          row.append(folder);
        }
        row.title = path;
      } else {
        const group = document.createElement("div");
        group.className = "editor-find-group";
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", path);
        const heading = document.createElement("h3");
        heading.textContent = heading.title = path;
        heading.setAttribute("aria-hidden", "true");
        group.append(heading);
        for (const line of lines) {
          const row = this.option(group, { path, version, line });
          const number = document.createElement("span");
          number.className = "editor-find-line-number";
          number.textContent = String(line.number);
          row.setAttribute("aria-label", t.editorFindLine(line.number) + " · " + line.before + line.matched + line.after);
          const excerpt = document.createElement("code");
          const mark = document.createElement("mark");
          mark.textContent = line.matched;
          excerpt.append(line.before, mark, line.after);
          row.append(number, excerpt);
        }
        this.list.append(group);
      }
    }
    const count = this.rows.length;
    this.list.hidden = !count;
    this.input.setAttribute("aria-expanded", String(count > 0));
    this.select(count ? Math.max(0, this.active) : -1, this.active >= 0);
    const result = this.results;
    this.status.textContent = this.message?.() ?? (result
      ? [count ? t.editorFindCount(count) : result.limited || result.unreadable ? "" : t.editorFindNone,
        result.limited ? t.editorFindLimited : "", result.unreadable ? t.editorFindUnreadable : ""].filter(Boolean).join(" · ") : "");
  }

  private option(container: HTMLElement, target: FindTarget) {
    const row = document.createElement("div");
    const index = this.targets.push(target) - 1;
    row.id = "editor-find-result-" + index;
    row.dataset.index = String(index);
    row.setAttribute("role", "option");
    this.rows.push(row);
    container.append(row);
    return row;
  }

  private select(index: number, scroll = false) {
    this.active = index;
    for (const [number, row] of this.rows.entries()) {
      row.setAttribute("aria-selected", String(index === number));
    }
    const row = this.rows[index];
    if (row) {
      this.input.setAttribute("aria-activedescendant", row.id);
      if (scroll) row.scrollIntoView({ block: "nearest" });
    } else this.input.removeAttribute("aria-activedescendant");
  }
}
