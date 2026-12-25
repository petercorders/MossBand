import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { bracketMatching, defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { openModal } from "./modal";
import type { Room } from "./model";
import "./editor.css";

interface Entry { name: string; directory: boolean }
interface Listing { entries: Entry[]; limited: boolean }
interface DiskDocument { text: string; version: string }
interface Buffer {
  path: string;
  version: string;
  baseline: Text;
  view: EditorView;
}

const editorMarkup = `
  <header class="editor-header">
    <div class="editor-heading">
      <h2 id="editor-title"></h2>
      <p id="editor-path"></p>
    </div>
    <div class="editor-actions">
      <button type="button" id="editor-save" class="editor-primary" aria-keyshortcuts="Meta+S Control+S">저장 <kbd>⌘S</kbd></button>
      <button type="button" id="editor-close">닫기</button>
    </div>
  </header>
  <div class="editor-body">
    <nav class="editor-files" aria-label="워크트리 파일">
      <div class="editor-file-tools">
        <div class="editor-folder-row">
          <button id="editor-up" type="button" aria-label="상위 폴더" title="상위 폴더">↑</button>
          <div id="editor-folder"></div>
          <button id="editor-refresh" type="button" aria-label="폴더 새로고침" title="폴더 새로고침">↻</button>
        </div>
        <input id="editor-filter" type="search" aria-label="현재 폴더 파일 이름 검색" placeholder="이름 검색" autofocus>
        <p id="editor-list-note" role="status"></p>
      </div>
      <ul id="editor-list" aria-label="폴더 안의 항목"></ul>
    </nav>
    <section class="editor-document" aria-label="파일 편집">
      <div id="editor-alert" class="editor-alert" hidden>
        <p id="editor-alert-text" role="status"></p>
        <div>
          <button id="editor-copy" type="button">버퍼 텍스트 복사</button>
          <button id="editor-reload" type="button">디스크 버전 열기</button>
        </div>
      </div>
      <div id="editor-content"></div>
      <p id="editor-empty">왼쪽에서 파일을 선택하세요.</p>
    </section>
  </div>
  <footer class="editor-footer">
    <p id="editor-status" role="status"></p>
    <button id="editor-check" type="button">디스크 확인</button>
  </footer>
  <div class="visually-hidden" role="log" aria-label="숲 소식"></div>`;

function dialog(className: string, label: string, markup: string) {
  const element = document.createElement("dialog");
  element.className = className;
  element.setAttribute("aria-labelledby", label);
  element.innerHTML = markup;
  document.body.append(element);
  return element;
}

function errorDetail(error: unknown) {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return { code: "code" in error ? error.code : "unknown", message: error.message };
  }
  return { code: "unknown", message: typeof error === "string" ? error : "작업 결과를 확인할 수 없습니다." };
}

function lineSeparator(text: string) {
  // CodeMirror uses the configured separator when serializing the buffer.
  if (text.includes("\r\n") && !text.replaceAll("\r\n", "").match(/[\r\n]/)) return "\r\n";
  if (text.includes("\r") && !text.includes("\n")) return "\r";
  return "\n";
}

export class WorktreeEditor {
  private readonly dialog = dialog("editor", "editor-title", editorMarkup);
  private readonly confirm = dialog("editor-prompt", "editor-prompt-title", `
    <form method="dialog">
      <h2 id="editor-prompt-title">저장하지 않은 변경</h2>
      <p id="editor-prompt-text"></p>
      <div class="editor-actions">
        <button value="cancel" autofocus>취소</button>
        <button value="discard" id="editor-discard">변경 버리기</button>
        <button value="save" id="editor-prompt-save" class="editor-primary">저장하고 계속</button>
      </div>
    </form>`);
  private readonly copyDialog = dialog("editor-prompt", "editor-copy-title", `
    <form method="dialog">
      <h2 id="editor-copy-title">편집 버퍼</h2>
      <p>선택된 텍스트를 ⌘C 또는 Ctrl+C로 복사하세요.</p>
      <textarea id="editor-copy-text" aria-label="복구할 텍스트" readonly autofocus></textarea>
      <div class="editor-actions"><button>닫기</button></div>
    </form>`);
  private readonly filter = this.get<HTMLInputElement>("editor-filter");
  private readonly saveButton = this.get<HTMLButtonElement>("editor-save");
  private readonly status = this.get("editor-status");
  private readonly content = this.get("editor-content");
  private readonly list = this.get("editor-list");
  private readonly up = this.get<HTMLButtonElement>("editor-up");
  private readonly refresh = this.get<HTMLButtonElement>("editor-refresh");
  private readonly check = this.get<HTMLButtonElement>("editor-check");
  private readonly reload = this.get<HTMLButtonElement>("editor-reload");
  private readonly copy = this.get<HTMLButtonElement>("editor-copy");
  private readonly readOnly = new Compartment();
  private room?: Room;
  private buffer?: Buffer;
  private folder = "";
  private listing?: Listing;
  private listError = "";
  private info = "";
  private conflict = "";
  private checking = false;
  private listingNow = false;
  private listingRequest = 0;
  private transitioning = false;
  private saving = false;
  private reported = false;
  private checkTimer?: number;

  constructor(private readonly restoreFocus: (room: Room) => void) {
    this.get("editor-close").addEventListener("click", () => void this.leave());
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      void this.leave();
    });
    this.dialog.addEventListener("keydown", (event) => {
      // Taken here: a browser closes a dialog on a repeated Escape even if its cancel is prevented.
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented) {
        event.preventDefault();
        void this.leave();
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (!event.repeat && !this.transitioning) void this.save();
      }
    });
    this.saveButton.addEventListener("click", () => void this.save());
    this.up.addEventListener("click", () => void this.browse(this.folder.split("/").slice(0, -1).join("/")));
    this.refresh.addEventListener("click", () => void this.browse(this.folder));
    this.filter.addEventListener("input", () => this.renderList());
    this.check.addEventListener("click", () => void this.inspectDisk(true));
    this.reload.addEventListener("click", () => {
      if (this.buffer) void this.selectFile(this.buffer.path, true);
    });
    this.copy.addEventListener("click", () => this.copyBuffer());
    this.copyDialog.addEventListener("close", () => {
      this.copyDialog.querySelector("textarea")!.value = "";
    });
  }

  open(room: Room) {
    if (this.room) return;
    this.room = room;
    this.info = "";
    this.get("editor-title").textContent = room.name;
    openModal(this.dialog);
    this.render();
    void this.browse("");
    this.checkTimer = window.setInterval(() => {
      if (!document.hidden && document.hasFocus()) void this.inspectDisk();
    }, 6000);
  }

  verify(worktreeIds: ReadonlySet<string>) {
    if (!this.room || worktreeIds.has(this.room.id)) return;
    const message = "워크트리 경로 또는 Git 정보가 변경되었습니다.";
    if (this.buffer) this.conflict ||= message + " 열린 버퍼를 보존했습니다.";
    else this.info = message;
    this.render();
  }

  private get<T extends HTMLElement = HTMLElement>(id: string) {
    return this.dialog.querySelector<T>(`#${id}`)!;
  }

  get unsaved() {
    return this.dirty || this.saving;
  }

  private get dirty() {
    return !!this.buffer && !this.buffer.baseline.eq(this.buffer.view.state.doc);
  }

  private render() {
    const dirty = this.dirty;
    if (this.reported !== this.unsaved) {
      // Quit from the Dock never reaches this window unless the app knows there is something to lose.
      this.reported = this.unsaved;
      void invoke("quit_unsaved", { projectId: this.reported ? this.room!.projectId : null }).catch(() => { this.reported = !this.reported; });
    }
    const buffer = this.buffer;
    const held = document.activeElement;
    this.saveButton.disabled = !dirty || this.saving || this.transitioning || !!this.conflict;
    this.check.disabled = !buffer || this.checking || this.saving || this.transitioning;
    this.reload.disabled = this.saving || this.transitioning;
    // A button that turns off drops the focus, and then Escape would not reach the key listener.
    if (held instanceof HTMLButtonElement && held.disabled && this.dialog.contains(held)) this.dialog.focus();
    this.get("editor-alert").hidden = !this.conflict;
    this.get("editor-alert-text").textContent = this.conflict;
    this.get("editor-empty").hidden = !!buffer;
    const path = this.get("editor-path");
    path.textContent = buffer ? `${buffer.path}${dirty ? " · 수정됨" : ""}` : "파일 편집기";
    path.title = buffer?.path ?? "";
    this.status.textContent = this.saving ? "저장하는 중…" : this.info || (dirty ? "저장하지 않은 변경이 있습니다." : "");
  }

  private async browse(path: string) {
    const room = this.room;
    if (!room || this.listingNow) return;
    const request = ++this.listingRequest;
    this.listingNow = true;
    this.folder = path;
    this.filter.value = "";
    this.listing = undefined;
    this.listError = "";
    this.renderList();
    try {
      const listing = await invoke<Listing>("editor_list", { worktreeId: room.id, path });
      if (this.listingRequest === request) this.listing = listing;
    } catch (error) {
      if (this.listingRequest === request) this.listError = errorDetail(error).message;
    } finally {
      if (this.listingRequest === request) {
        this.listingNow = false;
        this.renderList();
      }
    }
  }

  private renderList() {
    const label = this.get("editor-folder");
    label.textContent = this.folder || "워크트리 루트";
    label.title = this.folder;
    this.up.disabled = !this.folder || this.listingNow;
    this.refresh.disabled = this.listingNow;
    const filter = this.filter.value.toLocaleLowerCase();
    const entries = this.listing?.entries.filter(({ name }) => name.toLocaleLowerCase().includes(filter)) ?? [];
    this.get("editor-list-note").textContent = this.listingNow ? "폴더를 읽는 중…"
      : this.listError || (!entries.length ? (filter ? "검색 결과가 없습니다." : "표시할 파일이 없습니다.")
        : this.listing?.limited ? "이 폴더의 일부 항목을 표시합니다." : "");
    this.list.replaceChildren(...entries.map(({ name, directory }) => {
      const path = this.folder ? `${this.folder}/${name}` : name;
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = directory ? "editor-entry folder" : "editor-entry file";
      if (this.buffer?.path === path) button.setAttribute("aria-current", "true");
      const icon = document.createElement("span");
      icon.className = "editor-entry-icon";
      icon.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.textContent = name;
      button.append(icon, label);
      button.title = name;
      button.setAttribute("aria-label", directory ? `${name} 폴더` : name);
      button.addEventListener("click", () => {
        if (directory) {
          this.filter.focus();
          void this.browse(path);
        } else {
          void this.selectFile(path);
        }
      });
      item.append(button);
      return item;
    }));
  }

  private async selectFile(path: string, reload = false) {
    if (this.transitioning || this.saving) return;
    if (this.buffer?.path === path && !reload) {
      this.buffer.view.focus();
      return;
    }
    const room = this.room;
    if (!room) return;
    this.transitioning = true;
    this.lockEditor();
    try {
      if (this.dirty && !(await this.confirmLeave(reload ? "디스크 버전을 열기" : `${path} 열기`, reload))) return;
      this.info = `${path} 읽는 중…`;
      this.render();
      const disk = await invoke<DiskDocument>("editor_read", { worktreeId: room.id, path });
      this.buffer?.view.destroy();
      const isTypeScript = /\.[cm]?tsx?$/i.test(path);
      const language = isTypeScript || /\.[cm]?jsx?$/i.test(path)
        ? javascript({ typescript: isTypeScript, jsx: /x$/i.test(path) }) : [];
      const view = new EditorView({
        parent: this.content,
        state: EditorState.create({ doc: disk.text, extensions: [
          EditorState.lineSeparator.of(lineSeparator(disk.text)), this.readOnly.of(EditorState.readOnly.of(false)),
          lineNumbers(), highlightActiveLine(), highlightSpecialChars(), drawSelection(), bracketMatching(),
          history(), keymap.of([...defaultKeymap, ...historyKeymap]), syntaxHighlighting(defaultHighlightStyle), language,
          EditorView.contentAttributes.of({ "aria-label": "코드 편집기", spellcheck: "false", autocapitalize: "off" }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            this.info = "";
            this.render();
          }),
        ] }),
      });
      this.buffer = { path, version: disk.version, baseline: view.state.doc, view };
      this.info = "";
      this.conflict = "";
      this.renderList();
      view.focus();
    } catch (error) {
      const detail = errorDetail(error);
      this.info = detail.message;
      if (reload) this.conflict = `${detail.message} 열린 버퍼를 보존했습니다.`;
    } finally {
      this.transitioning = false;
      this.lockEditor();
    }
  }

  private async save() {
    const { room, buffer } = this;
    if (!room || !buffer || this.saving || this.conflict) return false;
    if (!this.dirty) return true;
    this.saving = true;
    this.lockEditor();
    const state = buffer.view.state;
    try {
      buffer.version = await invoke<string>("editor_save", {
        worktreeId: room.id, path: buffer.path, version: buffer.version, text: state.sliceDoc(),
      });
      buffer.baseline = state.doc;
      this.info = "저장했습니다.";
      return true;
    } catch (error) {
      const detail = errorDetail(error);
      if (["conflict", "missing", "blocked", "worktree", "recovery", "unknown"].includes(String(detail.code))) {
        this.conflict = `${detail.message} 열린 버퍼를 보존했습니다.`;
      } else {
        this.info = `${detail.message} 열린 버퍼를 보존했습니다.`;
      }
      return false;
    } finally {
      this.saving = false;
      this.lockEditor();
    }
  }

  private async inspectDisk(manual = false) {
    const { room, buffer } = this;
    if (!room || !buffer || this.checking || this.transitioning || this.saving) return;
    const version = buffer.version;
    const current = () => this.room === room && this.buffer === buffer && buffer.version === version && !this.saving && !this.transitioning;
    this.checking = true;
    this.render();
    try {
      const diskVersion = await invoke<string>("editor_version", { worktreeId: room.id, path: buffer.path });
      if (!current()) return;
      if (diskVersion !== version) this.conflict ||= "디스크의 파일이 변경되었습니다. 열린 버퍼를 보존했습니다.";
      else if (manual) {
        this.conflict = "";
        this.info = "디스크의 파일이 열린 버전과 일치합니다.";
      }
    } catch (error) {
      if (current()) this.conflict ||= `${errorDetail(error).message} 열린 버퍼를 보존했습니다.`;
    } finally {
      this.checking = false;
      this.render();
    }
  }

  private copyBuffer() {
    if (!this.buffer) return;
    const text = this.copyDialog.querySelector("textarea")!;
    text.value = this.buffer.view.state.sliceDoc();
    openModal(this.copyDialog);
    text.select();
  }

  private async confirmLeave(action: string, reload = false) {
    this.confirm.querySelector("p")!.textContent = `${this.buffer?.path} · ${action}`;
    const save = this.confirm.querySelector<HTMLButtonElement>("#editor-prompt-save")!;
    save.hidden = reload;
    save.disabled = !!this.conflict;
    const answer = new Promise<string>((resolve) => {
      const pending = new AbortController();
      const finish = (choice: string) => {
        pending.abort();
        this.confirm.close();
        resolve(choice);
      };
      this.confirm.addEventListener("submit", (event: SubmitEvent) => {
        event.preventDefault();
        finish((event.submitter as HTMLButtonElement | null)?.value ?? "cancel");
      }, { signal: pending.signal });
      this.confirm.addEventListener("cancel", (event) => {
        event.preventDefault();
        finish("cancel");
      }, { signal: pending.signal });
      this.confirm.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        finish("cancel");
      }, { signal: pending.signal });
    });
    openModal(this.confirm);
    const choice = await answer;
    if (choice === "save") return this.save();
    return choice === "discard";
  }

  // Asks about unsaved changes before the next question. The buffer stays locked and open until
  // then, so nothing is lost if the user decides to stay.
  async beforeQuit(proceed: () => Promise<boolean>) {
    if (!this.room) return proceed();
    if (this.transitioning || this.saving) return false;
    this.transitioning = true;
    this.lockEditor();
    try {
      if (this.dirty && !(await this.confirmLeave("앱 종료"))) return false;
      return await proceed();
    } finally {
      this.transitioning = false;
      this.lockEditor();
    }
  }

  private async leave() {
    const room = this.room;
    if (!room) return true;
    if (this.transitioning || this.saving) return false;
    this.transitioning = true;
    this.lockEditor();
    try {
      if (this.dirty && !(await this.confirmLeave("편집기 닫기"))) return false;
      if (this.copyDialog.open) this.copyDialog.close();
      this.room = undefined;
      this.listingRequest++;
      this.listingNow = false;
      this.buffer?.view.destroy();
      this.buffer = undefined;
      this.conflict = "";
      this.info = "";
      window.clearInterval(this.checkTimer);
      this.dialog.close();
      this.restoreFocus(room);
      return true;
    } finally {
      this.transitioning = false;
      this.lockEditor();
    }
  }

  private lockEditor() {
    this.buffer?.view.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(this.saving || this.transitioning)) });
    this.render();
  }
}
