import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Text, Transaction } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { invoke } from "@tauri-apps/api/core";
import { EditorFind, findShortcut, type FindTarget } from "./editor-find";
import { loadEditorLanguage } from "./editor-language";
import { fill, onLanguage } from "./language";
import { openModal } from "./modal";
import { errorText, isFault, type Fault, type Recovery, type RecoveryHistory, type Room, type Said } from "./model";
import { language as locale, t } from "./text";
import "./editor.css";

interface Entry { name: string; directory: boolean }
interface Listing { entries: Entry[]; limited: boolean }
interface DiskDocument { text: string; version: string; lineSeparator: string | null }
interface DraftOffer { id: string; revision: string; original: string; expired: boolean; written?: number }
interface DraftList {
  entries: DraftOffer[];
  unreadable: boolean;
  damaged?: { original: string; archive: string | null }[];
  discardIncomplete?: boolean;
}
interface DraftPreview { disk: DiskDocument | null; conflict: boolean; text: string }
interface RecoveryPreview {
  text: string;
  lineSeparator: string | null;
  disk: DiskDocument | null;
  matchesCheckout: boolean;
}
interface RecoverySelection { id: string; room?: Room; preview?: RecoveryPreview; error?: Said; firstChangedLine?: number }
interface Opened { disk: DiskDocument; ticket: number; offer: DraftOffer | null; unavailable: boolean; cleanupWarning: boolean; draftText: string | null }
interface Resumed { opened: Opened; room: Room; path: string }
interface Saved { version: string; draftWarning: boolean; durabilityWarning?: boolean; recoveryWarning?: boolean }
interface Stamp { ticket: number; sequence: number }
type DraftAction = { kind: "list" }
  | { kind: "write"; stamp: Stamp; version: string; text: string }
  | { kind: "discardBuffer" | "discardOnClose"; stamp: Stamp }
  | { kind: "cancelClose" }
  | { kind: "closeEditor"; ticket: number }
  | ({ kind: "review" | "discard" } & Pick<DraftOffer, "id" | "revision">)
  | ({ kind: "resume"; version: string; discard?: Stamp } & Pick<DraftOffer, "id" | "revision">);

const draft = <T>(action: DraftAction) => invoke<T>("editor_draft", { action });
const DRAFT_DELAY = 500;

interface Buffer {
  path: string;
  version: string;
  baseline: Text;
  baselineSeparator: string | null;
  view: EditorView;
  editable: boolean;
  offer: DraftOffer | null;
  ticket: number;
  sequence: number;
  draftFloor: number;
  checkpoint?: Text;
  unconfirmed?: boolean;
  hasDraft: boolean;
  draftWarning: Said | undefined;
}

const editorMarkup = `
  <header class="editor-header">
    <div class="editor-heading">
      <h2 id="editor-title"></h2>
      <p id="editor-path"></p>
    </div>
    <div class="editor-actions">
      <button type="button" id="editor-save" class="editor-primary" aria-keyshortcuts="Meta+S Control+S"><span data-t="editorSave"></span> <kbd>⌘S</kbd></button>
      <button type="button" id="editor-close" data-t="close"></button>
    </div>
  </header>
  <div class="editor-body">
    <nav class="editor-files" data-t-label="editorFiles">
      <div class="editor-file-tools">
        <div class="editor-find-launch">
          <button id="editor-find-files" type="button" data-t="editorFindFiles" aria-keyshortcuts="Meta+P Control+P"></button>
          <button id="editor-find-contents" type="button" data-t="editorFindContents" aria-keyshortcuts="Meta+Shift+F Control+Shift+F"></button>
        </div>
        <div class="editor-folder-row">
          <button id="editor-up" type="button" data-t-label="editorUp" data-t-title="editorUp">↑</button>
          <div id="editor-folder"></div>
          <button id="editor-refresh" type="button" data-t-label="editorRefresh" data-t-title="editorRefresh">↻</button>
        </div>
        <input id="editor-filter" type="search" data-t-label="editorFilterName" data-t-placeholder="editorFilter" autofocus>
        <p id="editor-list-note" role="status"></p>
        <p id="editor-list-limited" role="status" hidden></p>
      </div>
      <ul id="editor-list" data-t-label="editorEntries"></ul>
    </nav>
    <section class="editor-document" data-t-label="editFiles">
      <div id="editor-alert" class="editor-alert" hidden>
        <p id="editor-alert-text" role="status"></p>
        <div>
          <button id="editor-copy" type="button" data-t="editorCopy"></button>
          <button id="editor-reload" type="button" data-t="editorReload"></button>
        </div>
      </div>
      <div id="editor-content"></div>
      <p id="editor-empty" data-t="editorEmpty"></p>
    </section>
  </div>
  <footer class="editor-footer">
    <p id="editor-status" role="status"></p>
    <p id="editor-recovery-note" role="status" hidden></p>
    <button id="editor-drafts" type="button" data-t="editorDrafts"></button>
    <button id="editor-recovery" type="button" data-t="editorRecovery"></button>
    <button id="editor-check" type="button" data-t="editorCheck"></button>
  </footer>
  <div class="visually-hidden" role="log" data-t-label="news"></div>`;

function dialog(className: string, label: string, markup: string) {
  const element = document.createElement("dialog");
  element.className = className;
  element.setAttribute("aria-labelledby", label);
  element.innerHTML = markup;
  fill(element);
  document.body.append(element);
  return element;
}

function fileName(path: string | null) {
  return path?.split("/").at(-1) || t.editorHistoryUnknownFile;
}

function containingFolder(path: string | null) {
  if (!path) return "";
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash) || "/";
}

function historyMeta(reason: string, seconds?: number | null) {
  const kind = document.createElement("span");
  kind.textContent = reason;
  const time = document.createElement("time");
  const date = new Date((seconds ?? 0) * 1000);
  if (seconds && Number.isFinite(date.getTime())) {
    time.dateTime = date.toISOString();
    const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
    time.textContent = formatter.format(date);
  } else {
    time.textContent = t.editorHistoryUnknownTime;
  }
  return [kind, time];
}

function recoveryReason({ original, path, removed, interrupted, changed }: Recovery) {
  return !original ? t.editorRecoveryUnknown
    : removed ? t.editorRecoveryPruned
    : !path ? t.editorRecoveryExceeded(original)
    : interrupted ? t.editorRecoveryInterrupted
    : changed ? t.editorRecoverySeparate : t.editorRecoveryPrevious;
}

function historyRow(original: string | null, reason: string, seconds?: number | null) {
  const row = document.createElement("li");
  row.className = "editor-history-row";
  const title = document.createElement("strong");
  title.textContent = fileName(original);
  const path = document.createElement("p");
  path.className = "editor-history-path";
  path.textContent = containingFolder(original);
  path.title = original ?? "";
  path.hidden = !path.textContent;
  const details = document.createElement("div");
  details.className = "editor-history-meta";
  details.append(...historyMeta(reason, seconds));
  const actions = document.createElement("div");
  actions.className = "editor-history-actions";
  row.append(title, path, details, actions);
  return { row, actions };
}

function historyAction(label: string, item: string, action: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.setAttribute("aria-label", `${label} · ${item}`);
  button.addEventListener("click", action);
  return button;
}

// Mark the differing range while keeping the full text selectable on either side.
function compareRecovery(disk: string, recovery: string, fields: NodeListOf<HTMLPreElement>) {
  const lines = [disk, recovery].map((text) => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []);
  const [left, right] = lines;
  const shared = Math.min(left.length, right.length);
  let start = 0;
  while (start < shared && left[start] === right[start]) start++;
  let end = 0;
  while (end < shared - start && left[left.length - 1 - end] === right[right.length - 1 - end]) end++;
  lines.forEach((one, index) => {
    const mark = document.createElement("mark");
    mark.textContent = one.slice(start, one.length - end).join("");
    fields[index].replaceChildren(one.slice(0, start).join(""), mark, one.slice(one.length - end).join(""));
  });
  return start + 1;
}

// Whatever went wrong, the open text is still there.
const kept = (error: unknown): Said => () => `${errorText(error)} ${t.editorKept}`;

// The names CodeMirror gives its own parts.
const codeWords = () => [
  EditorView.contentAttributes.of({ "aria-label": t.editorCode }),
  EditorState.phrases.of({ "Control character": t.codeControl, "Selection deleted": t.codeDeleted }),
];

const codeColors = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: "var(--code-keyword)" },
  { tag: [tags.literal, tags.atom, tags.bool, tags.number], color: "var(--code-literal)" },
  { tag: [tags.string, tags.regexp, tags.escape, tags.url], color: "var(--code-string)" },
  { tag: [tags.comment, tags.meta], color: "var(--code-comment)" },
  { tag: [tags.name, tags.namespace, tags.typeName, tags.tagName, tags.attributeName], color: "var(--code-name)" },
  { tag: [tags.operator, tags.punctuation], color: "var(--code-symbol)" },
  { tag: [tags.heading, tags.strong], fontWeight: "bold", color: "var(--code-keyword)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, textDecoration: "underline" },
  { tag: tags.invalid, textDecoration: "underline wavy", color: "var(--code-string)" },
]));

export class WorktreeEditor {
  private readonly dialog = dialog("editor editor-owned", "editor-title", editorMarkup);
  private readonly confirm = dialog("editor-prompt", "editor-prompt-title", `
    <form method="dialog">
      <h2 id="editor-prompt-title" data-t="editorUnsavedTitle"></h2>
      <p id="editor-prompt-text"></p>
      <div class="editor-actions">
        <button value="cancel" data-t="cancel" autofocus></button>
        <button value="discard" id="editor-discard" data-t="editorDiscard"></button>
        <button value="keep" id="editor-prompt-keep" data-t="editorDraftKeepQuit" hidden></button>
        <button value="save" id="editor-prompt-save" class="editor-primary" data-t="editorSaveAndGo"></button>
      </div>
    </form>`);
  private readonly copyDialog = dialog("editor-prompt", "editor-copy-title", `
    <form method="dialog">
      <h2 id="editor-copy-title" data-t="editorBuffer"></h2>
      <p data-t="editorCopyHelp"></p>
      <textarea id="editor-copy-text" data-t-label="editorCopyText" readonly autofocus></textarea>
      <div class="editor-actions"><button data-t="close"></button></div>
    </form>`);
  private readonly recoveryDialog = dialog("editor-prompt editor-history editor-recovery-history", "editor-recovery-title", `
    <form method="dialog">
      <header class="editor-history-header">
        <h2 id="editor-recovery-title" data-t="editorRecovery"></h2>
        <div class="editor-actions">
          <button type="button" class="editor-history-back" data-t="editorRecoveryBack"></button>
          <button data-t="close" autofocus></button>
        </div>
      </header>
      <p class="editor-history-notice" role="status" hidden></p>
      <p class="editor-history-feedback" role="status" hidden></p>
      <div class="editor-history-body">
        <ul class="editor-history-list" data-t-label="editorRecovery"></ul>
        <section class="editor-history-detail" aria-labelledby="editor-recovery-file">
          <h3 id="editor-recovery-file" tabindex="-1"></h3>
          <p class="editor-history-path"></p>
          <div class="editor-history-meta editor-recovery-context" hidden></div>
          <p class="editor-history-comparison" role="status"></p>
          <div class="editor-draft-compare" hidden>
            <div>
              <span id="editor-recovery-disk-label" data-t="editorDraftDisk"></span>
              <pre id="editor-recovery-disk" aria-labelledby="editor-recovery-disk-label" tabindex="0"></pre>
            </div>
            <div>
              <span id="editor-recovery-text-label" data-t="editorRecoveryContents"></span>
              <pre id="editor-recovery-text" aria-labelledby="editor-recovery-text-label" tabindex="0"></pre>
            </div>
          </div>
          <div class="editor-history-load">
            <p></p>
            <button type="button" id="editor-recovery-load" class="editor-primary" data-t="editorRecoveryLoad" hidden></button>
          </div>
        </section>
      </div>
    </form>`);
  private readonly recoveryDelete = dialog("editor-prompt", "editor-recovery-delete-title", `
    <form method="dialog">
      <h2 id="editor-recovery-delete-title" data-t="editorRecoveryConfirm"></h2>
      <p></p>
      <div class="editor-actions">
        <button value="cancel" data-t="cancel" autofocus></button>
        <button value="delete" data-t="editorRecoveryRemove"></button>
      </div>
    </form>`);
  private readonly recoveryPath = dialog("editor-prompt", "editor-recovery-path-title", `
    <form method="dialog">
      <h2 id="editor-recovery-path-title" data-t="editorRecoveryCopy"></h2>
      <input type="text" data-t-label="editorRecoveryCopy" readonly autofocus>
      <div class="editor-actions"><button data-t="close"></button></div>
    </form>`);
  private readonly draftsDialog = dialog("editor-prompt editor-history editor-draft-history", "editor-drafts-title", `
    <form method="dialog">
      <header class="editor-history-header">
        <h2 id="editor-drafts-title" data-t="editorDrafts"></h2>
        <button data-t="close" autofocus></button>
      </header>
      <p class="editor-history-notice" role="status"></p>
      <ul class="editor-history-list editor-draft-list" data-t-label="editorDrafts"></ul>
    </form>`);
  private readonly draftDialog = dialog("editor-prompt editor-draft-review", "editor-draft-title", `
    <form method="dialog">
      <h2 id="editor-draft-title" data-t="editorDraftReview"></h2>
      <p class="editor-draft-path"></p>
      <p role="status"></p>
      <div class="editor-draft-compare">
        <label><span data-t="editorDraftDisk"></span><textarea readonly></textarea></label>
        <label><span data-t="editorDraftText"></span><textarea readonly></textarea></label>
      </div>
      <div class="editor-actions">
        <button data-t="editorDraftLater" autofocus></button>
        <button type="button" id="editor-draft-discard" data-t="editorDraftDiscard"></button>
        <button type="button" id="editor-draft-resume" class="editor-primary" data-t="editorDraftResume"></button>
      </div>
    </form>`);
  private readonly filter = this.get<HTMLInputElement>("editor-filter");
  private readonly find = new EditorFind((target) => void this.selectFile(target.path, false, target));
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
  private readonly wording = new Compartment();
  private readonly language = new Compartment();
  private room?: Room;
  private buffer?: Buffer;
  private folder = "";
  private listing?: Listing;
  private listError?: Said;
  private info?: Said;
  private conflict?: Said;
  private leaving?: Said;
  private checking = false;
  private listingNow = false;
  private listingRequest = 0;
  private findReady = false;
  private transitioning = false;
  private quitting = false;
  private quitDiscardFailed = false;
  private saving = false;
  private reported = false;
  private checkTimer?: number;
  private draftTimer?: number;
  private writingDraft?: { buffer: Buffer; sequence: number };
  private draftList?: DraftList;
  private draftListMessage?: Said;
  private draftListRequest = 0;
  private draftPreview?: { offer: DraftOffer; preview: DraftPreview };
  private draftReviewBusy = false;
  private recoveries: Recovery[] = [];
  private recoveryFault?: Fault | null;
  private recoveryProblem?: Said;
  private recoveryRemoving = false;
  private recoverySelection?: RecoverySelection;
  private recoveryDeleteId?: string;
  private recoveryRows = "";
  private recoveryLoading = false;

  constructor(private readonly restoreFocus: (room: Room) => void, private readonly draftsChanged: () => void,
    private readonly rooms: () => Room[]) {
    onLanguage(() => this.relabel());
    this.get("editor-close").addEventListener("click", () => void this.leave());
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      void this.leave();
    });
    this.dialog.addEventListener("keydown", (event) => {
      const mode = findShortcut(event);
      if (mode) {
        event.preventDefault();
        if (!event.repeat) this.openFind(mode, document.activeElement as HTMLElement);
        return;
      }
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
    for (const mode of ["files", "contents"] as const) {
      const button = this.get<HTMLButtonElement>("editor-find-" + mode);
      button.addEventListener("click", () => this.openFind(mode, button));
    }
    this.up.addEventListener("click", () => void this.browse(this.folder.split("/").slice(0, -1).join("/")));
    this.refresh.addEventListener("click", () => void this.browse(this.folder));
    this.filter.addEventListener("input", () => this.renderList());
    this.check.addEventListener("click", () => void this.inspectDisk(true));
    this.reload.addEventListener("click", () => {
      if (this.buffer) void this.selectFile(this.buffer.path, true);
    });
    this.copy.addEventListener("click", () => this.copyBuffer());
    this.get("editor-recovery").addEventListener("click", () => {
      this.openRecoveries();
    });
    this.get("editor-drafts").addEventListener("click", () => void this.openDrafts());
    this.recoveryDialog.addEventListener("close", () => {
      if (!this.recoveryDialog.open) {
        this.recoverySelection = undefined;
        for (const field of this.recoveryDialog.querySelectorAll("pre")) field.replaceChildren();
      }
    });
    this.recoveryDialog.addEventListener("submit", (event) => {
      if (this.recoveryLoading) event.preventDefault();
    });
    this.recoveryDialog.addEventListener("cancel", (event) => {
      if (this.recoveryLoading) event.preventDefault();
    });
    this.recoveryDelete.addEventListener("close", () => {
      const id = this.recoveryDeleteId;
      this.recoveryDeleteId = undefined;
      if (id && this.recoveryDelete.returnValue === "delete") void this.removeRecovery(id);
    });
    this.recoveryPath.addEventListener("close", () => {
      this.recoveryPath.querySelector("input")!.value = "";
    });
    this.recoveryDialog.querySelector("#editor-recovery-load")!.addEventListener("click", () => void this.loadRecovery());
    this.recoveryDialog.querySelector(".editor-history-back")!.addEventListener("click", () => {
      const id = this.recoverySelection?.id;
      this.recoverySelection = undefined;
      this.renderRecoveries();
      this.recoveryDialog.querySelector<HTMLElement>(`button[data-preview="${CSS.escape(id ?? "")}"]`)?.focus();
    });
    this.draftDialog.querySelector("#editor-draft-resume")!.addEventListener("click", () => void this.resumeDraft());
    this.draftDialog.querySelector("#editor-draft-discard")!.addEventListener("click", () => void this.discardDraft());
    this.draftDialog.addEventListener("submit", (event) => {
      if (this.draftReviewBusy) event.preventDefault();
    });
    this.draftDialog.addEventListener("cancel", (event) => {
      if (this.draftReviewBusy) event.preventDefault();
    });
    this.draftDialog.addEventListener("close", () => {
      if (this.draftDialog.open) return;
      this.draftPreview = undefined;
      for (const field of this.draftDialog.querySelectorAll("textarea")) field.value = "";
    });
    const draftField = this.draftDialog.querySelectorAll("textarea")[1];
    draftField.addEventListener("copy", (event) => {
      const separator = this.draftPreview?.preview.text.match(/\r\n?|\n/)?.[0];
      if (!event.clipboardData || !separator || separator === "\n" || draftField.selectionStart === draftField.selectionEnd) return;
      const selected = draftField.value.slice(draftField.selectionStart, draftField.selectionEnd);
      event.clipboardData.setData("text/plain", selected.replaceAll("\n", separator));
      event.preventDefault();
    });
    this.copyDialog.addEventListener("close", () => {
      this.copyDialog.querySelector("textarea")!.value = "";
    });
  }

  open(room: Room, path?: string) {
    if (this.room) return;
    this.room = room;
    this.findReady = false;
    this.info = undefined;
    this.get("editor-title").textContent = room.name;
    openModal(this.dialog);
    this.render();
    this.renderRecoveries();
    void this.browse(containingFolder(path ?? null));
    if (path) void this.selectFile(path);
    this.checkTimer = window.setInterval(() => {
      if (!document.hidden && document.hasFocus()) void this.inspectDisk();
    }, 6000);
  }

  private openFind(mode: Parameters<EditorFind["open"]>[1], opener: HTMLElement) {
    if (this.room && this.findReady && !this.transitioning && !this.saving && !this.buffer?.view.compositionStarted) {
      this.find.open(this.room.id, mode, opener);
    }
  }

  async openDrafts() {
    if (this.transitioning || this.saving || this.draftReviewBusy || this.draftsDialog.open || this.draftDialog.open) return;
    this.draftList = undefined;
    this.draftListMessage = undefined;
    this.renderDraftList();
    this.openPrompt(this.draftsDialog);
    await this.refreshDraftList();
  }

  private async refreshDraftList(message?: Said) {
    const request = ++this.draftListRequest;
    this.draftListMessage = message;
    try {
      const list = await draft<DraftList>({ kind: "list" });
      if (request !== this.draftListRequest) return;
      this.draftList = list;
    } catch {
      if (request !== this.draftListRequest) return;
      this.draftList = undefined;
      this.draftListMessage = () => t.faults.draftUnavailable;
    }
    this.renderDraftList();
  }

  private renderDraftList() {
    const list = this.draftList;
    const status = this.draftsDialog.querySelector("p")!;
    const message = this.draftListMessage?.() ?? (!list ? t.editorReadingDraft
      : list.entries.length || list.damaged?.length || list.unreadable ? "" : t.editorDraftNone);
    status.textContent = [list?.discardIncomplete ? t.editorDraftDiscardIncomplete : "",
      list?.unreadable ? t.editorDraftSomeUnreadable : "", message].filter(Boolean).join(" ");
    status.hidden = !status.textContent;
    const entries = this.draftsDialog.querySelector("ul")!;
    const focus = entries.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.id : undefined;
    entries.replaceChildren(...(list?.entries ?? []).map((offer) => {
      const { row, actions } = historyRow(offer.original, offer.expired ? t.editorDraftOlder : t.editorDraftText, offer.written);
      const button = historyAction(t.editorDraftReview, offer.original, () => void this.reviewDraft(offer));
      button.dataset.id = offer.id;
      actions.append(button);
      return row;
    }), ...(list?.damaged ?? []).map(({ original, archive }) => {
      const { row, actions } = historyRow(original, t.editorDraftUnreadable);
      if (archive) {
        const location = document.createElement("p");
        location.className = "editor-history-path";
        location.textContent = archive;
        row.insertBefore(location, actions);
        actions.append(historyAction(t.editorRecoveryCopy, archive, () => void this.copyRecoveryPath(archive)));
      }
      return row;
    }));
    if (focus) (entries.querySelector<HTMLElement>(`[data-id="${CSS.escape(focus)}"]`) ?? this.draftsDialog.querySelector<HTMLElement>("[autofocus]"))?.focus({ preventScroll: true });
  }

  private async reviewDraft(offer: DraftOffer) {
    if (this.draftReviewBusy) return;
    const buffer = this.buffer;
    const fromList = this.draftsDialog.open;
    this.draftReviewBusy = true;
    try {
      const preview = await draft<DraftPreview>({ kind: "review", id: offer.id, revision: offer.revision });
      if (fromList ? !this.draftsDialog.open : this.buffer !== buffer || !this.dialog.open) return;
      this.draftPreview = { offer, preview };
      const [disk, text] = this.draftDialog.querySelectorAll("textarea");
      disk.value = preview.disk?.text ?? "";
      text.value = preview.text;
      this.openPrompt(this.draftDialog);
    } catch (error) {
      if (fromList && this.draftsDialog.open) await this.refreshDraftList(() => errorText(error));
      else if (this.buffer === buffer && buffer) buffer.draftWarning = () => errorText(error);
    } finally {
      this.draftReviewBusy = false;
      this.renderDraftReview();
      this.render();
    }
  }

  private renderDraftReview() {
    const current = this.draftPreview;
    if (!current) return;
    const { offer, preview } = current;
    const message = !preview.disk ? t.editorDraftTargetMissing
      : preview.disk.lineSeparator === null ? t.faults.mixedLineEndings
      : preview.conflict ? t.editorDraftConflict : t.editorDraftReady;
    this.draftDialog.querySelector(".editor-draft-path")!.textContent = offer.original;
    this.draftDialog.querySelector<HTMLElement>("[role=status]")!.textContent = message;
    this.draftDialog.querySelector<HTMLButtonElement>("#editor-draft-resume")!.disabled = this.draftReviewBusy || !preview.disk?.lineSeparator;
    this.draftDialog.querySelector<HTMLButtonElement>("#editor-draft-discard")!.disabled = this.draftReviewBusy;
  }

  private async draftChoice(work: (offer: DraftOffer, preview: DraftPreview) => Promise<void>) {
    const current = this.draftPreview;
    if (!current || this.draftReviewBusy || this.saving || this.transitioning) return;
    this.draftReviewBusy = true;
    this.renderDraftReview();
    try {
      await work(current.offer, current.preview);
    } catch (error) {
      this.draftDialog.close();
      if (!this.draftsDialog.open) this.openPrompt(this.draftsDialog);
      await this.refreshDraftList(() => errorText(error));
      this.draftsChanged();
    } finally {
      this.draftReviewBusy = false;
      this.renderDraftReview();
      this.lockEditor();
    }
  }

  private discardDraft() {
    return this.draftChoice(async ({ id, revision }) => {
      await draft({ kind: "discard", id, revision });
      if (this.buffer?.offer?.id === id) this.buffer.offer = null;
      this.draftDialog.close();
      if (this.draftsDialog.open) await this.refreshDraftList();
      this.draftsChanged();
    });
  }

  private resumeDraft() {
    return this.draftChoice(async ({ id, revision }, preview) => {
      if (!preview.disk?.lineSeparator) return;
      this.transitioning = true;
      this.lockEditor();
      try {
        const choice = this.needsChoice ? await this.confirmLeave((path) => t.leaveOpen(path, t.editorDraftText)) : "go";
        if (choice === "cancel") return;
        const discard = choice === "discard" ? this.stamp(this.buffer!) : undefined;
        const { opened, room, path } = await draft<Resumed>({ kind: "resume", id, revision, version: preview.disk.version, discard });
        this.draftDialog.close();
        this.draftsDialog.close();
        if (!this.room) this.open(room);
        else if (this.room.id !== room.id) {
          this.find.close();
          this.room = room;
          this.findReady = false;
          this.get("editor-title").textContent = room.name;
          this.listingRequest++;
          this.listingNow = false;
          void this.browse("");
        }
        this.install(path, opened);
        this.draftsChanged();
      } finally {
        this.transitioning = false;
      }
    });
  }

  showRecoveries(recoveries: Recovery[], fault?: Fault | null) {
    this.recoveries = recoveries;
    this.recoveryFault = fault;
    if (this.recoverySelection && !recoveries.some(({ preview }) => preview === this.recoverySelection?.id)) {
      this.recoverySelection = undefined;
      if (this.recoveryDialog.querySelector(".editor-history-detail")!.contains(document.activeElement)) {
        this.recoveryDialog.querySelector<HTMLElement>("[autofocus]")!.focus();
      }
    }
    if (this.room || this.recoveryDialog.open) this.renderRecoveries();
  }

  openRecoveries() {
    if (this.recoveryDialog.open || this.transitioning || this.saving) return;
    this.recoverySelection = undefined;
    this.recoveryProblem = undefined;
    this.renderRecoveries();
    this.openPrompt(this.recoveryDialog);
  }

  private async previewRecovery(record: Recovery) {
    if (!record.preview || this.recoveryLoading) return;
    const rooms = this.rooms()
      .filter(({ id }) => id !== this.room?.id)
      .sort((a, b) => b.path.length - a.path.length);
    const candidates = [...(this.room ? [this.room] : []), ...rooms]
      .filter(({ path }) => record.original?.startsWith(`${path}/`));
    const selection: RecoverySelection = { id: record.preview };
    this.recoverySelection = selection;
    this.recoveryProblem = undefined;
    this.renderRecoveries();
    this.recoveryDialog.querySelector<HTMLElement>("#editor-recovery-file")!.focus();
    try {
      for (const room of candidates.length ? candidates : [undefined]) {
        const preview = await invoke<RecoveryPreview>("editor_recovery_preview", { id: record.preview, worktreeId: room?.id });
        if (!this.recoveryDialog.open || this.recoverySelection !== selection) return;
        if (!selection.preview || preview.matchesCheckout || (!selection.preview.disk && preview.disk)) {
          selection.preview = preview;
          selection.room = room;
        }
        if (preview.matchesCheckout) break;
      }
    } catch (error) {
      if (!this.recoveryDialog.open || this.recoverySelection !== selection) return;
      selection.error = () => errorText(error);
    }
    this.renderRecoveryPreview();
  }

  private confirmRecoveryRemoval(record: Recovery) {
    if (!record.remove || !record.path || this.recoveryRemoving || this.recoveryLoading) return;
    this.recoveryDeleteId = record.remove;
    this.recoveryDelete.returnValue = "";
    this.recoveryDelete.querySelector("p")!.textContent = [record.original, record.path].filter(Boolean).join("\n");
    this.openPrompt(this.recoveryDelete);
  }

  private async removeRecovery(id: string) {
    if (this.recoveryRemoving || !this.recoveryDialog.open) return;
    if (!this.recoveries.some(({ remove }) => remove === id)) {
      this.recoveryProblem = () => t.editorRecoveryGone;
      this.renderRecoveries();
      return;
    }
    const before = this.recoveries;
    this.recoveryRemoving = true;
    this.recoveryProblem = undefined;
    try {
      const { entries, fault } = await invoke<RecoveryHistory>("editor_recovery", { remove: id });
      if (this.recoveries === before) this.showRecoveries(entries, fault);
      else this.showRecoveries(this.recoveries.filter(({ remove }) => remove !== id), this.recoveryFault);
      this.draftsChanged();
      this.recoveryProblem = () => t.editorRecoveryDeleted;
    } catch (error) {
      this.recoveryProblem = () => errorText(error);
      this.draftsChanged();
    } finally {
      this.recoveryRemoving = false;
      this.renderRecoveries();
    }
  }

  private async copyRecoveryPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      if (this.recoveryDialog.open) {
        this.recoveryProblem = () => t.editorRecoveryCopied;
        this.renderRecoveries();
      }
    } catch {
      if (!this.recoveryDialog.open && !this.draftsDialog.open) return;
      const input = this.recoveryPath.querySelector("input")!;
      input.value = path;
      this.openPrompt(this.recoveryPath);
      input.select();
    }
  }

  private async loadRecovery() {
    const selection = this.recoverySelection;
    const preview = selection?.preview;
    const room = selection?.room;
    if (!selection || !preview?.disk?.lineSeparator || !preview.lineSeparator || !preview.matchesCheckout || !room
      || (this.room && this.room.id !== room.id) || this.recoveryLoading || this.recoveryRemoving || this.transitioning || this.saving) return;
    this.transitioning = this.recoveryLoading = true;
    this.lockEditor();
    this.renderRecoveryPreview();
    try {
      const buffer = this.buffer;
      const previousVersion = buffer?.version;
      const choice = this.needsChoice ? await this.confirmLeave((path) => t.leaveOpen(path, t.editorRecoveryContents)) : "go";
      if (choice === "cancel") return;
      if (this.recoverySelection !== selection) {
        this.recoveryProblem = () => t.editorRecoveryGone;
        return;
      }
      const discard = choice === "discard" ? this.stamp(this.buffer!) : undefined;
      const sameFile = buffer && this.room?.id === room.id && this.recoveries.some(({ preview, original }) =>
        preview === selection.id && original === `${room.path}/${buffer.path}`);
      const version = sameFile && buffer.version !== previousVersion ? buffer.version : preview.disk.version;
      const [path, opened] = await invoke<[string, Opened]>("editor_recovery_open", {
        id: selection.id, worktreeId: room.id, version, discard,
      });
      this.recoveryDialog.close();
      if (!this.room) this.open(room);
      this.install(path, opened, true);
      this.draftsChanged();
    } catch (error) {
      this.recoveryProblem = () => errorText(error);
    } finally {
      this.transitioning = this.recoveryLoading = false;
      this.lockEditor();
      if (this.recoveryDialog.open) {
        this.renderRecoveries();
        this.recoveryDialog.querySelector<HTMLElement>("#editor-recovery-file")!.focus();
      }
    }
  }

  private renderRecoveryPreview() {
    const pane = this.recoveryDialog.querySelector<HTMLElement>(".editor-history-detail")!;
    const selection = this.recoverySelection;
    const record = selection && this.recoveries.find(({ preview }) => preview === selection.id);
    const preview = selection?.preview;
    const title = pane.querySelector("h3")!;
    const path = pane.querySelector<HTMLElement>(".editor-history-path")!;
    const meta = pane.querySelector<HTMLElement>(".editor-history-meta")!;
    const status = pane.querySelector<HTMLElement>("[role=status]")!;
    const compare = pane.querySelector<HTMLElement>(".editor-draft-compare")!;
    const fields = compare.querySelectorAll("pre");
    const load = pane.querySelector<HTMLButtonElement>("button")!;
    const hint = pane.querySelector<HTMLElement>(".editor-history-load p")!;
    pane.hidden = !this.recoveries.length;
    this.recoveryDialog.toggleAttribute("data-selected", !!record);
    title.textContent = record ? fileName(record.original) : t.editorRecoverySelect;
    path.textContent = containingFolder(record?.original ?? null);
    path.title = record?.original ?? "";
    path.hidden = !path.textContent;
    meta.hidden = !record;
    if (record) meta.replaceChildren(...historyMeta(recoveryReason(record), record.created));
    compare.hidden = !preview;
    load.hidden = hint.hidden = !preview;
    if (!selection || !preview) {
      status.textContent = selection ? selection.error?.() ?? t.editorRecoveryReading : "";
      for (const field of fields) field.replaceChildren();
      return;
    }
    const disk = preview.disk;
    fields[0].parentElement!.hidden = !disk;
    compare.classList.toggle("editor-compare-single", !disk);
    let difference = disk ? t.editorRecoverySame : "";
    if (fields[0].textContent !== (disk?.text ?? "") || fields[1].textContent !== preview.text) {
      if (disk && disk.text !== preview.text) selection.firstChangedLine = compareRecovery(disk.text, preview.text, fields);
      else {
        fields[0].textContent = disk?.text ?? "";
        fields[1].textContent = preview.text;
      }
      for (const field of fields) field.scrollTop = 0;
    }
    if (disk && disk.text !== preview.text) {
      difference = disk.text.replace(/\r\n?/g, "\n") === preview.text.replace(/\r\n?/g, "\n")
        ? t.editorRecoveryLineEndings : t.editorRecoveryDifferences(selection.firstChangedLine ?? 1);
    }
    status.textContent = difference;
    const blocked = !disk ? t.editorRecoveryMissing
      : !preview.matchesCheckout ? t.editorRecoveryTargetChanged
      : this.room && this.room.id !== selection.room?.id ? t.editorRecoveryOtherWorktree
      : !disk.lineSeparator || !preview.lineSeparator ? t.faults.mixedLineEndings : "";
    hint.textContent = this.recoveryLoading ? t.editorRecoveryLoading : blocked || t.editorRecoverySaveToApply;
    load.disabled = !!blocked || this.recoveryRemoving || this.recoveryLoading;
  }

  private renderRecoveries() {
    const note = this.get("editor-recovery-note");
    const changed = this.recoveries.filter((record) => record.changed).length;
    const message = this.recoveries.some(({ path }) => path === null)
      ? t.editorRecoveryNeedsCheck
      : changed ? t.editorRecoveryChanged(changed) : "";
    if (note.textContent !== message) note.textContent = message;
    note.hidden = !message;
    const status = this.recoveryDialog.querySelector<HTMLElement>(".editor-history-notice")!;
    status.textContent = this.recoveryFault ? errorText(this.recoveryFault)
      : this.recoveries.length ? "" : t.editorRecoveryNone;
    status.hidden = !status.textContent;
    const feedback = this.recoveryDialog.querySelector<HTMLElement>(".editor-history-feedback")!;
    feedback.textContent = this.recoveryProblem?.() ?? "";
    feedback.hidden = !feedback.textContent;
    this.renderRecoveryPreview();
    const list = this.recoveryDialog.querySelector("ul")!;
    const key = JSON.stringify([locale, this.recoveries]);
    if (this.recoveryRows !== key) {
      this.recoveryRows = key;
      const focus = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.id : undefined;
      list.replaceChildren(...[...this.recoveries].sort((a, b) => (b.created ?? 0) - (a.created ?? 0)).map((record) => {
        const { original, path, preview, remove, created } = record;
        const { row, actions } = historyRow(original, recoveryReason(record), created);
        const item = [original, path].filter(Boolean).join(" · ");
        if (record.unreadable) {
          const warning = document.createElement("p");
          warning.textContent = t.editorRecoveryUnreadable;
          row.insertBefore(warning, actions);
        }
        if (path && this.recoveries.some((entry) => entry !== record && entry.original === original && entry.created === created)) {
          const location = document.createElement("p");
          location.className = "editor-history-path";
          location.textContent = path;
          row.insertBefore(location, actions);
        }
        if (preview) {
          const button = historyAction(t.editorRecoveryPreview, item, () => void this.previewRecovery(record));
          button.dataset.id = `view:${preview}`;
          button.dataset.preview = preview;
          actions.append(button);
        }
        if (path) {
          const button = historyAction(t.editorRecoveryCopy, item, () => void this.copyRecoveryPath(path));
          button.dataset.id = `copy:${path}`;
          actions.append(button);
        }
        if (path && remove) {
          const button = historyAction(t.editorRecoveryRemove, item, () => this.confirmRecoveryRemoval(record));
          button.dataset.id = `delete:${remove}`;
          button.dataset.remove = remove;
          actions.append(button);
        }
        return row;
      }));
      if (focus) (list.querySelector<HTMLElement>(`[data-id="${CSS.escape(focus)}"]`) ?? this.recoveryDialog.querySelector<HTMLElement>("[autofocus]"))?.focus();
    }
    for (const button of list.querySelectorAll<HTMLButtonElement>("button[data-preview]")) {
      button.setAttribute("aria-current", String(button.dataset.preview === this.recoverySelection?.id));
    }
    for (const button of list.querySelectorAll<HTMLButtonElement>("button[data-remove]")) {
      button.disabled = this.recoveryRemoving;
    }
  }

  verify(worktreeIds: ReadonlySet<string>) {
    if (!this.room || worktreeIds.has(this.room.id)) return;
    this.find.close();
    if (this.buffer) this.conflict ||= () => `${t.editorWorktree} ${t.editorKept}`;
    else this.info = () => t.editorWorktree;
    this.render();
  }

  private get<T extends HTMLElement = HTMLElement>(id: string) {
    return this.dialog.querySelector<T>(`#${id}`)!;
  }

  private openPrompt(prompt: HTMLDialogElement) {
    // The forest can open the same draft and recovery dialogs from its notices.
    prompt.classList.toggle("editor-owned", this.dialog.open);
    openModal(prompt);
  }

  private relabel() {
    if (this.draftsDialog.open) this.renderDraftList();
    if (this.draftDialog.open) this.renderDraftReview();
    if (this.recoveryDialog.open) this.renderRecoveries();
    if (!this.room) return;
    this.buffer?.view.dispatch({ effects: this.wording.reconfigure(codeWords()) });
    this.confirm.querySelector("p")!.textContent = this.leaving?.() ?? "";
    this.confirm.querySelector("h2")!.textContent = this.dirty ? t.editorUnsavedTitle : t.editorDrafts;
    this.render();
    this.renderRecoveries();
    const entries = () => [...this.list.querySelectorAll("button")];
    const focused = entries().indexOf(document.activeElement as HTMLButtonElement);
    this.renderList();
    entries()[focused]?.focus({ preventScroll: true });
  }

  get unsaved() {
    return this.needsChoice || this.saving;
  }

  private get needsChoice() {
    const buffer = this.buffer;
    const writing = this.writingDraft;
    return this.dirty || !!buffer && (buffer.unconfirmed || buffer.hasDraft ||
      writing?.buffer === buffer && writing.sequence > buffer.draftFloor);
  }

  private get dirty() {
    const buffer = this.buffer;
    return !!buffer?.editable && (buffer.baselineSeparator !== buffer.view.state.lineBreak || !buffer.baseline.eq(buffer.view.state.doc));
  }

  private render() {
    const dirty = this.dirty;
    if (this.reported !== this.unsaved) {
      // A project with unsaved edits cannot be taken off the list.
      this.reported = this.unsaved;
      void invoke("quit_unsaved", { projectId: this.reported ? this.room!.projectId : null }).catch(() => { this.reported = !this.reported; });
    }
    const buffer = this.buffer;
    const held = document.activeElement;
    this.saveButton.disabled = !this.needsChoice || this.saving || this.transitioning || !!this.conflict;
    this.check.disabled = !buffer || this.checking || this.saving || this.transitioning;
    this.reload.disabled = this.saving || this.transitioning;
    this.get<HTMLButtonElement>("editor-drafts").disabled = this.saving || this.transitioning;
    this.get<HTMLButtonElement>("editor-find-files").disabled = !this.findReady || this.saving || this.transitioning;
    this.get<HTMLButtonElement>("editor-find-contents").disabled = !this.findReady || this.saving || this.transitioning;
    // A button that turns off drops the focus, and then Escape would not reach the key listener.
    if (held instanceof HTMLButtonElement && held.disabled && this.dialog.contains(held)) this.dialog.focus();
    this.get("editor-alert").hidden = !this.conflict;
    this.get("editor-alert-text").textContent = this.conflict?.() ?? "";
    this.get("editor-empty").hidden = !!buffer;
    const path = this.get("editor-path");
    path.textContent = buffer ? (dirty ? t.editorDirty(buffer.path) : buffer.path) : t.editor;
    path.title = buffer?.path ?? "";
    const info = this.info?.();
    const status = [this.saving ? t.editorSaving : info ?? (dirty ? t.editorUnsaved : ""),
      buffer?.editable === false ? t.faults.mixedLineEndings : "",
      buffer?.offer ? t.editorDraftFile : "", buffer?.draftWarning?.()].filter(Boolean).join(" ");
    if (this.status.textContent !== status) this.status.textContent = status;
  }

  private async browse(path: string) {
    const room = this.room;
    if (!room || this.listingNow) return;
    const request = ++this.listingRequest;
    this.listingNow = true;
    this.folder = path;
    this.filter.value = "";
    this.listing = undefined;
    this.listError = undefined;
    this.renderList();
    try {
      const listing = await invoke<Listing>("editor_list", { worktreeId: room.id, path });
      if (this.listingRequest === request) this.listing = listing;
    } catch (error) {
      if (this.listingRequest === request) this.listError = () => errorText(error);
    } finally {
      if (this.listingRequest === request) {
        this.listingNow = false;
        this.findReady = true;
        this.renderList();
        this.render();
      }
    }
  }

  private renderList() {
    const label = this.get("editor-folder");
    label.textContent = this.folder || t.editorRoot;
    label.title = this.folder;
    this.up.disabled = !this.folder || this.listingNow;
    this.refresh.disabled = this.listingNow;
    const filter = this.filter.value.normalize().toLowerCase();
    const entries = this.listing?.entries.filter(({ name }) => name.normalize().toLowerCase().includes(filter)) ?? [];
    const limited = this.listing?.limited ?? false;
    const limit = this.get("editor-list-limited");
    if (limit.textContent !== t.editorLimited) limit.textContent = t.editorLimited;
    limit.hidden = !limited;
    const noEntries = filter ? (limited ? t.editorLimitedNoMatch : t.editorNoMatch) : limited ? "" : t.editorNoFiles;
    this.get("editor-list-note").textContent = this.listingNow ? t.editorListing
      : this.listError?.() ?? (entries.length ? "" : noEntries);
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
      button.setAttribute("aria-label", directory ? t.editorFolder(name) : name);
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

  private async selectFile(path: string, reload = false, target?: FindTarget) {
    if (this.transitioning || this.saving) return;
    const here = !reload && this.buffer?.path === path ? this.buffer : undefined;
    if (here && !target) {
      if (here.offer) void this.reviewDraft(here.offer);
      else here.view.focus();
      return;
    }
    const room = this.room;
    if (!room) return;
    this.transitioning = true;
    this.lockEditor();
    try {
      if (target && here) {
        const live = await invoke<string>("editor_version", { worktreeId: room.id, path });
        if (live !== target.version || live === here.version || this.needsChoice || here.offer) {
          this.revealFind(target, here, live);
          if (here.offer && live === target.version) void this.reviewDraft(here.offer);
          return;
        }
        // The search saw the current disk version and the clean buffer holds an older one.
      }
      const choice = this.needsChoice ? await this.confirmLeave((open) => reload ? t.leaveReload(open) : t.leaveOpen(open, path), reload) : "go";
      if (choice === "cancel") return;
      const discard = choice === "discard" ? this.stamp(this.buffer!) : undefined;
      this.info = () => t.editorReading(path);
      this.render();
      const opened = await invoke<Opened>("editor_open", { worktreeId: room.id, path, discard });
      this.install(path, opened);
      if (target && this.buffer) this.revealFind(target, this.buffer, opened.disk.version);
      if (opened.offer && !opened.offer.expired) void this.reviewDraft(opened.offer);
    } catch (error) {
      this.info = () => errorText(error);
      if (reload) this.conflict = kept(error);
    } finally {
      this.transitioning = false;
      this.lockEditor();
    }
  }

  private revealFind(target: FindTarget, buffer: Buffer, live: string) {
    const { version, line } = target;
    const { baseline, view } = buffer;
    view.focus();
    if (version !== live) {
      this.info = () => t.editorFindDiskChanged;
      return;
    }
    if (!line) {
      this.info = undefined;
      return;
    }
    const doc = view.state.doc;
    if (version !== buffer.version || line.number > Math.min(baseline.lines, doc.lines)) {
      this.info = () => t.editorFindBufferChanged;
      return;
    }
    const diskLine = baseline.line(line.number);
    const openLine = doc.line(line.number);
    if (line.end > Math.min(diskLine.length, openLine.length) ||
        !baseline.slice(0, diskLine.from + line.end).eq(doc.slice(0, openLine.from + line.end))) {
      this.info = () => t.editorFindBufferChanged;
      return;
    }
    view.dispatch({
      selection: { anchor: openLine.from + line.start, head: openLine.from + line.end },
      scrollIntoView: true,
    });
    this.info = undefined;
  }

  private install(path: string, { disk, ticket, offer, unavailable, cleanupWarning, draftText }: Opened, recovery = false) {
    this.clearDraftTimer();
    this.buffer?.view.destroy();
    const separator = draftText === null ? disk.lineSeparator
      : draftText.match(/\r\n?|\n/)?.[0] ?? disk.lineSeparator;
    const editable = disk.lineSeparator !== null;
    const view = new EditorView({
      parent: this.content,
      state: EditorState.create({ doc: draftText ?? disk.text, extensions: [
        // CodeMirror recognizes LF, CRLF and CR when there is no explicit separator.
        separator === null ? [] : [
          EditorState.lineSeparator.of(separator),
          EditorView.clipboardInputFilter.of((text) => text.replace(/\r\n?|\n/g, separator)),
        ],
        this.readOnly.of(EditorState.readOnly.of(!editable || !!offer)),
        lineNumbers(), highlightActiveLine(), highlightSpecialChars(), drawSelection(), bracketMatching(), indentOnInput(),
        history(), keymap.of([...defaultKeymap, ...historyKeymap]), codeColors, this.language.of([]),
        EditorView.contentAttributes.of({ spellcheck: "false", autocapitalize: "off" }), this.wording.of(codeWords()),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          this.info = undefined;
          this.render();
          this.queueDraft();
        }),
      ] }),
    });
    this.buffer = {
      path, version: disk.version, baseline: draftText === null ? view.state.doc : Text.of(disk.text.split(/\r\n?|\n/)),
      baselineSeparator: disk.lineSeparator, view, editable, offer, ticket, sequence: 0, draftFloor: 0,
      checkpoint: recovery && draftText !== disk.text ? undefined : view.state.doc, hasDraft: !recovery && draftText !== null,
      draftWarning: cleanupWarning ? () => t.editorDraftCleanup : unavailable ? () => t.editorDraftExistingUnreadable : undefined,
    };
    this.info = recovery ? () => t.editorRecoveryOpened : draftText === null ? undefined : () => t.editorDraftContinued;
    this.conflict = undefined;
    this.renderList();
    view.focus();
    if (recovery) this.queueDraft();
    void this.applyLanguage(this.buffer);
  }

  private async applyLanguage(buffer: Buffer) {
    const language = await loadEditorLanguage(buffer.path)?.catch(() => undefined);
    if (!language) return;
    const apply = () => {
      const view = this.buffer?.view;
      if (this.buffer !== buffer || !this.room || !view) return;
      if (view.compositionStarted) {
        // Give CodeMirror and the browser a turn to commit the final IME input.
        view.contentDOM.addEventListener("compositionend", () => requestAnimationFrame(apply), { once: true });
        return;
      }
      // Recheck the bracket at the existing cursor against the new syntax tree.
      view.dispatch({
        effects: this.language.reconfigure(language),
        selection: view.state.selection,
        annotations: Transaction.addToHistory.of(false),
      });
    };
    apply();
  }

  private clearDraftTimer() {
    window.clearTimeout(this.draftTimer);
    this.draftTimer = undefined;
  }

  private queueDraft(delay = DRAFT_DELAY) {
    const buffer = this.buffer;
    if (this.quitting || this.draftTimer !== undefined || this.writingDraft || !buffer?.editable || buffer.offer
      || buffer.checkpoint === buffer.view.state.doc) return;
    this.draftTimer = window.setTimeout(() => {
      this.draftTimer = undefined;
      void this.checkpointDraft();
    }, delay);
  }

  private stamp(buffer: Buffer): Stamp {
    return { ticket: buffer.ticket, sequence: ++buffer.sequence };
  }

  private async checkpointDraft() {
    const buffer = this.buffer;
    if (this.writingDraft || !buffer?.editable || buffer.offer) return;
    const state = buffer.view.state;
    if (state.doc === buffer.checkpoint) return;
    const stamp = this.stamp(buffer);
    const version = buffer.version;
    const current = () => this.buffer === buffer && buffer.version === version && stamp.sequence > buffer.draftFloor;
    this.writingDraft = { buffer, sequence: stamp.sequence };
    let failed = false;
    try {
      await draft({ kind: "write", stamp, version, text: state.sliceDoc() });
      if (current()) {
        buffer.checkpoint = state.doc;
        buffer.hasDraft = true;
        buffer.draftWarning = undefined;
      }
    } catch (error) {
      failed = true;
      if (current()) buffer.draftWarning = () => t.editorDraftWriteFailed(errorText(error));
    } finally {
      this.writingDraft = undefined;
      if (this.buffer === buffer) this.render();
      // Input received during the write is already waiting in CodeMirror's current document.
      this.queueDraft(failed ? DRAFT_DELAY * 2 : 0);
    }
  }

  private async discardCheckpoint() {
    const buffer = this.buffer;
    if (!buffer) return;
    this.clearDraftTimer();
    const stamp = this.stamp(buffer);
    buffer.draftFloor = stamp.sequence;
    buffer.checkpoint = buffer.view.state.doc;
    try {
      await draft({ kind: "discardBuffer", stamp });
      buffer.hasDraft = false;
      buffer.draftWarning = undefined;
    } catch {
      buffer.draftWarning = () => t.editorDraftCleanup;
      this.draftsChanged();
      this.render();
    }
  }

  private async save() {
    const { room, buffer } = this;
    if (!room || !buffer || this.saving || this.conflict) return false;
    if (!this.needsChoice) return true;
    this.saving = true;
    this.lockEditor();
    const state = buffer.view.state;
    const stamp = this.stamp(buffer);
    try {
      const saved = await invoke<Saved>("editor_save", {
        worktreeId: room.id, path: buffer.path, version: buffer.version, text: state.sliceDoc(), draft: stamp,
      });
      this.clearDraftTimer();
      buffer.version = saved.version;
      buffer.draftFloor = buffer.sequence;
      buffer.baseline = state.doc;
      buffer.baselineSeparator = state.lineBreak;
      buffer.unconfirmed = !!(saved.durabilityWarning && saved.draftWarning);
      if (buffer.unconfirmed) {
        if (!buffer.hasDraft) buffer.checkpoint = undefined;
        buffer.draftWarning = () => t.editorDraftKeepFailed;
        this.queueDraft();
        return false;
      }
      buffer.checkpoint = state.doc;
      buffer.hasDraft = false;
      buffer.draftWarning = saved.draftWarning ? () => t.editorDraftCleanup : undefined;
      this.info = () => [saved.durabilityWarning ? t.editorSaveDurability : t.editorSaved,
        saved.recoveryWarning ? t.faults.recoveryProtectionFull : ""].filter(Boolean).join(" ");
      if (saved.draftWarning || saved.durabilityWarning || saved.recoveryWarning) this.draftsChanged();
      return true;
    } catch (error) {
      // Saving again can help with these. With anything else the file may not be what was opened.
      if (isFault(error) && ["disk", "diskFull", "fileExchangeUnsupported", "recoveryUnavailable", "fileTooLarge", "notText"].includes(error.code)) this.info = kept(error);
      else this.conflict = kept(error);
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
      if (diskVersion !== version) this.conflict ||= kept({ code: "fileChanged" });
      else if (manual) {
        this.conflict = undefined;
        this.info = () => t.editorSame;
      }
    } catch (error) {
      if (current()) this.conflict ||= kept(error);
    } finally {
      this.checking = false;
      this.render();
    }
  }

  private copyBuffer() {
    if (!this.buffer) return;
    const text = this.copyDialog.querySelector("textarea")!;
    text.value = this.buffer.view.state.sliceDoc();
    this.openPrompt(this.copyDialog);
    text.select();
  }

  private async confirmLeave(question: (path: string) => string, reload = false, keepDraft = false): Promise<"go" | "discard" | "cancel" | "keep"> {
    const path = this.buffer!.path;
    this.leaving = () => question(path);
    this.confirm.querySelector("h2")!.textContent = this.dirty ? t.editorUnsavedTitle : t.editorDrafts;
    this.confirm.querySelector("p")!.textContent = this.leaving();
    const save = this.confirm.querySelector<HTMLButtonElement>("#editor-prompt-save")!;
    save.hidden = reload;
    save.disabled = !!this.conflict;
    this.confirm.querySelector<HTMLButtonElement>("#editor-prompt-keep")!.hidden = !keepDraft;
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
    this.openPrompt(this.confirm);
    const choice = await answer;
    if (choice === "save") return await this.save() ? "go" : "cancel";
    if (choice === "keep" && keepDraft) return "keep";
    return choice === "discard" ? "discard" : "cancel";
  }

  // Asks about unsaved changes before the next question. The buffer stays locked and open until
  // then, so nothing is lost if the user decides to stay.
  async beforeQuit(proceed: () => Promise<boolean>) {
    if (!this.room) return proceed();
    if (this.transitioning || this.saving) return false;
    this.find.close();
    this.transitioning = true;
    this.lockEditor();
    try {
      const choice = this.needsChoice ? await this.confirmLeave((path) => t.leaveQuit(path), false, this.quitDiscardFailed) : "go";
      if (choice === "cancel") return false;
      if (choice === "keep" && this.buffer) {
        this.clearDraftTimer();
        await this.checkpointDraft();
        if (!this.buffer.hasDraft || this.buffer.checkpoint !== this.buffer.view.state.doc) {
          this.info = () => t.editorDraftKeepFailed;
          this.queueDraft();
          return false;
        }
      }
      const leaving = await proceed();
      this.quitting = leaving;
      if (leaving) this.clearDraftTimer();
      if (leaving && choice === "discard" && this.buffer) {
        try {
          await draft({ kind: "discardOnClose", stamp: this.stamp(this.buffer) });
        } catch (error) {
          const cancelError = await invoke("quit_cancel").then(() => undefined, (failure: unknown) => failure);
          this.quitting = false;
          this.quitDiscardFailed = true;
          this.info = () => [t.editorDraftQuitRetry, errorText(error), cancelError ? errorText(cancelError) : ""].filter(Boolean).join(" ");
          this.queueDraft();
          return false;
        }
      }
      return leaving;
    } finally {
      if (!this.quitting) {
        this.transitioning = false;
        this.lockEditor();
      }
    }
  }

  async cancelQuitDiscard() {
    await draft({ kind: "cancelClose" }).catch(() => {});
    if (this.quitting) {
      this.quitting = false;
      this.transitioning = false;
      this.lockEditor();
      this.queueDraft();
    }
  }

  private async leave() {
    const room = this.room;
    if (!room) return true;
    if (this.transitioning || this.saving) return false;
    this.find.close();
    this.transitioning = true;
    this.lockEditor();
    try {
      const choice = this.needsChoice ? await this.confirmLeave((path) => t.leaveClose(path)) : "go";
      if (choice === "cancel") return false;
      if (choice === "discard") await this.discardCheckpoint();
      if (this.copyDialog.open) this.copyDialog.close();
      if (this.recoveryDialog.open) this.recoveryDialog.close();
      this.room = undefined;
      this.listingRequest++;
      this.listingNow = false;
      this.clearDraftTimer();
      if (this.buffer) {
        const { ticket, view } = this.buffer;
        view.destroy();
        await draft({ kind: "closeEditor", ticket }).catch(() => {});
        this.draftsChanged();
      }
      this.buffer = undefined;
      this.conflict = undefined;
      this.info = undefined;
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
    if (this.buffer) {
      this.buffer.view.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(
        !this.buffer.editable || !!this.buffer.offer || this.saving || this.transitioning,
      )) });
    }
    this.render();
  }
}
