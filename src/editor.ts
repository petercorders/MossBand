import { editorShortcutAria, mac, primaryShortcut, shortcutLabel } from "./platform";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Text, Transaction } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { invoke } from "@tauri-apps/api/core";
import { EditorFileSearch, fileSearchHighlights } from "./editor-file-search";
import { EditorFind, findShortcut, type FindTarget } from "./editor-find";
import { raster, vector } from "./editor-picture";
import { markdown, Reading } from "./editor-reading";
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
interface DraftPreview { disk: DiskDocument | null; conflict: boolean; text: string; room: Room | null; path: string }
interface RecoveryPreview {
  text: string;
  lineSeparator: string | null;
  disk: DiskDocument | null;
  matchesCheckout: boolean;
}
interface RecoverySelection { id: string; room?: Room; preview?: RecoveryPreview; error?: Said; firstChangedLine?: number }
interface Opened {
  disk: DiskDocument;
  ticket: number;
  offer: DraftOffer | null;
  unavailable: boolean;
  cleanupWarning: boolean;
  draftText: string | null;
  writeBlocked?: Fault["code"] | null;
}
interface Resumed { opened: Opened; room: Room; path: string }
interface Saved { version: string; draftWarning: boolean; durabilityWarning?: boolean; recoveryWarning?: boolean }
interface Stamp { ticket: number; sequence: number }
type DraftAction = { kind: "list" }
  | { kind: "write"; stamp: Stamp; version: string; text: string }
  | { kind: "discardBuffer"; stamp: Stamp }
  | { kind: "discardOnClose"; stamps: Stamp[] }
  | { kind: "cancelClose" }
  | { kind: "closeEditor"; ticket: number }
  | ({ kind: "review" | "discard" } & Pick<DraftOffer, "id" | "revision">)
  | ({ kind: "resume"; version: string; discard?: Stamp } & Pick<DraftOffer, "id" | "revision">);

const draft = <T>(action: DraftAction) => invoke<T>("editor_draft", { action });
const DRAFT_RETRY = 1000;
const TAB_LIMIT = 16;
// Matches validate_text in the desktop editor.
const MAX_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const unsupported = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u;

interface Buffer {
  path: string;
  panel: HTMLElement;
  version: string;
  baseline: Text;
  baselineSeparator: string | null;
  state: EditorState;
  scroll?: { top: number; left: number };
  languageReady?: boolean;
  editable: boolean;
  writeBlocked?: Fault["code"] | null;
  replaceBlocked?: boolean;
  offer: DraftOffer | null;
  ticket: number;
  sequence: number;
  draftFloor: number;
  checkpoint?: Text;
  unconfirmed?: boolean;
  hasDraft: boolean;
  draftWarning: Said | undefined;
  writingDraft?: Promise<boolean>;
  draftWritingSequence?: number;
  draftPaused?: boolean;
  saving?: boolean;
  checkRequest?: object;
  conflict?: Said;
  info?: Said;
  preview: boolean;
  reading?: Reading;
  picture?: boolean;
}

function dirty(buffer?: Buffer) {
  return !!buffer?.editable && (buffer.baselineSeparator !== buffer.state.lineBreak || !buffer.baseline.eq(buffer.state.doc));
}

function needsChoice(buffer?: Buffer) {
  return dirty(buffer) || !!buffer && !!(buffer.unconfirmed || buffer.hasDraft ||
    (buffer.draftWritingSequence ?? 0) > buffer.draftFloor);
}

const editorMarkup = `
  <header class="editor-header">
    <div class="editor-heading">
      <h2 id="editor-title"></h2>
      <p id="editor-path"></p>
    </div>
    <div class="editor-actions">
      <button type="button" id="editor-read" hidden aria-controls="editor-content" aria-keyshortcuts="${editorShortcutAria("Shift+V")}"></button>
      <button type="button" id="editor-save" class="editor-primary" aria-keyshortcuts="${editorShortcutAria("S")}"><span data-t="editorSave"></span> <kbd>${shortcutLabel("S")}</kbd></button>
      <button type="button" id="editor-close" data-t="close"></button>
    </div>
  </header>
  <div class="editor-body">
    <nav class="editor-files" data-t-label="editorFiles">
      <div class="editor-file-tools">
        <div class="editor-find-launch">
          <button id="editor-find-files" type="button" data-t="editorFindFiles" aria-keyshortcuts="${editorShortcutAria("P")}"></button>
          <button id="editor-find-contents" type="button" data-t="editorFindContents" aria-keyshortcuts="${editorShortcutAria("Shift+F")}"></button>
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
      <div id="editor-tab-strip" hidden>
        <button id="editor-tabs-back" class="editor-tabs-scroll" type="button" data-t-label="editorTabsBack" hidden>‹</button>
        <div id="editor-tabs" role="tablist" data-t-label="editorTabs" aria-orientation="horizontal"></div>
        <button id="editor-tabs-forward" class="editor-tabs-scroll" type="button" data-t-label="editorTabsForward" hidden>›</button>
        <button id="editor-search-open" type="button" data-t="editorSearchFile" aria-controls="editor-search" aria-keyshortcuts="${editorShortcutAria("F")}"></button>
        <button id="editor-line" type="button" data-t="editorGoLine" aria-keyshortcuts="Control+G"></button>
      </div>
      <div id="editor-alert" class="editor-alert" hidden>
        <p id="editor-alert-text" role="status"></p>
        <div>
          <button id="editor-copy" type="button" data-t="editorCopy"></button>
          <button id="editor-reload" type="button" data-t="editorReload"></button>
        </div>
      </div>
      <div id="editor-search" role="search" data-t-label="editorSearchFile" hidden>
        <div class="editor-search-row">
          <textarea id="editor-search-query" rows="1" data-t-label="editorSearchQuery" data-t-placeholder="editorSearchQuery"
            aria-describedby="editor-search-count" aria-controls="editor-content" spellcheck="false" autocapitalize="off"></textarea>
          <button id="editor-search-prev" type="button" data-t-label="editorSearchPrev" data-t-title="editorSearchPrev" aria-keyshortcuts="Shift+Enter">↑</button>
          <button id="editor-search-next" type="button" data-t-label="editorSearchNext" data-t-title="editorSearchNext" aria-keyshortcuts="Enter">↓</button>
          <button id="editor-search-toggle-replace" type="button" data-t="editorSearchReplace" aria-expanded="false" aria-controls="editor-search-replace-row"></button>
          <button id="editor-search-close" type="button" data-t-label="editorSearchClose" data-t-title="editorSearchClose">×</button>
        </div>
        <div class="editor-search-options">
          <label><input id="editor-search-case" type="checkbox"><span data-t="editorFindCase"></span></label>
          <label><input id="editor-search-word" type="checkbox"><span data-t="editorSearchWord"></span></label>
          <span id="editor-search-count" role="status" aria-atomic="true"></span>
        </div>
        <div id="editor-search-replace-row" class="editor-search-row" hidden>
          <textarea id="editor-search-replacement" rows="1" data-t-label="editorSearchReplacement" data-t-placeholder="editorSearchReplacement"
            aria-controls="editor-content" spellcheck="false" autocapitalize="off"></textarea>
          <button id="editor-search-replace-one" type="button" data-t="editorSearchReplaceOne"></button>
          <button id="editor-search-replace-all" type="button" data-t="editorSearchReplaceAll"></button>
        </div>
        <p id="editor-search-feedback" role="status" aria-atomic="true"></p>
      </div>
      <div id="editor-content" hidden></div>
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

const codeStyle = HighlightStyle.define([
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
]);
const codeColors = syntaxHighlighting(codeStyle);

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
  private readonly lineDialog = dialog("editor-prompt", "editor-line-title", `
    <form method="dialog">
      <h2 id="editor-line-title" data-t="editorGoLine"></h2>
      <label for="editor-line-number" id="editor-line-range"></label>
      <input id="editor-line-number" type="text" inputmode="numeric" required pattern="[0-9]+" autofocus>
      <p id="editor-line-error" role="status"></p>
      <div class="editor-actions">
        <button type="button" id="editor-line-cancel" data-t="cancel"></button>
        <button class="editor-primary" data-t="editorGo"></button>
      </div>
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
  private readonly fileSearch = new EditorFileSearch(this.get("editor-search"), MAX_BYTES,
    (view) => this.canReplace(view), (view, current) => this.checkReplacementDisk(view, current));
  private readonly readButton = this.get<HTMLButtonElement>("editor-read");
  private pictureTicket = 0;
  private readonly saveButton = this.get<HTMLButtonElement>("editor-save");
  private readonly status = this.get("editor-status");
  private readonly content = this.get("editor-content");
  private readonly tabList = this.get("editor-tabs");
  private readonly tabBack = this.get<HTMLButtonElement>("editor-tabs-back");
  private readonly tabForward = this.get<HTMLButtonElement>("editor-tabs-forward");
  private readonly tabButtons = new Map<Buffer, { item: HTMLElement; tab: HTMLButtonElement; close: HTMLButtonElement }>();
  private tabPresentation = "";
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
  private readonly tabs = new Map<string, Buffer>();
  private view?: EditorView;
  private composing = false;
  private worktreeMissing = false;
  private folder = "";
  private listing?: Listing;
  private listError?: Said;
  private info?: Said;
  private leaving?: Said;
  private leaveBuffers: Buffer[] = [];
  private listingNow = false;
  private listingRequest = 0;
  private findReady = false;
  private transitioning = false;
  private quitting = false;
  private quitDiscardFailed = false;
  private reported = JSON.stringify([null, []]);
  private checkTimer?: number;
  private draftRetry?: number;
  private lineBuffer?: Buffer;
  private lineInvalid = false;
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
    this.readButton.addEventListener("click", () => this.toggleReading());
    this.get("editor-close").addEventListener("click", () => void this.leave());
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (!this.inComposition && !this.fileSearch.inComposition && !this.fileSearch.close()) void this.leave();
    });
    this.dialog.addEventListener("pointerdown", (event) => {
      if (this.inComposition && !this.content.contains(event.target as Node)) event.preventDefault();
    }, true);
    this.dialog.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || this.inComposition ||
          this.fileSearch.inComposition) return;
      const shortcut = event.metaKey !== event.ctrlKey && (mac || event.ctrlKey);
      if (shortcut && event.shiftKey && !event.altKey && event.code === "KeyV" &&
          !this.readButton.hidden && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault();
        if (!event.repeat) this.toggleReading();
        return;
      }
      const mode = findShortcut(event);
      if (mode) {
        event.preventDefault();
        if (!event.repeat) this.openFind(mode, document.activeElement as HTMLElement);
        return;
      }
      if (shortcut && !event.altKey && !event.shiftKey && event.code === "KeyF") {
        event.preventDefault();
        if (!event.repeat && !this.transitioning) this.openSearch();
        return;
      }
      // Taken here: a browser closes a dialog on a repeated Escape even if its cancel is prevented.
      if (event.key === "Escape") {
        event.preventDefault();
        if (!event.repeat && !this.fileSearch.close()) void this.leave();
        return;
      }
      if (this.tabShortcut(event)) return;
      if (shortcut && !event.altKey && !event.shiftKey && event.code === "KeyS") {
        event.preventDefault();
        if (!event.repeat && !this.transitioning) void this.save();
      }
    });
    this.get("editor-search-open").addEventListener("click", () => {
      if (!this.transitioning && !this.inComposition && !this.fileSearch.inComposition) this.openSearch();
    });
    this.get("editor-line").addEventListener("click", () => this.openLine());
    this.tabBack.addEventListener("click", () => this.tabList.scrollBy(-this.tabList.clientWidth * 0.8, 0));
    this.tabForward.addEventListener("click", () => this.tabList.scrollBy(this.tabList.clientWidth * 0.8, 0));
    this.tabList.addEventListener("scroll", () => this.renderTabOverflow());
    new ResizeObserver(() => this.renderTabOverflow()).observe(this.get("editor-tab-strip"));
    this.lineDialog.querySelector("#editor-line-cancel")!.addEventListener("click", () => this.lineDialog.close());
    this.lineDialog.addEventListener("close", () => {
      if (!this.lineDialog.open) this.lineBuffer = undefined;
    });
    this.lineDialog.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = this.lineDialog.querySelector("input")!;
      const number = Number(input.value);
      const { lineBuffer, view } = this;
      if (!view || this.buffer !== lineBuffer) return;
      this.lineInvalid = !Number.isSafeInteger(number) || number < 1 || number > view.state.doc.lines;
      this.renderLine();
      if (this.lineInvalid) return;
      this.lineDialog.close();
      this.revealLocation({ line: number });
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.buffer && this.dialog.open) {
        void this.inspectDisk();
        void this.checkpointDraft(this.buffer);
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

  open(room: Room, path?: string, location?: { line: number; column?: number }) {
    if (this.room) {
      if (this.room.id === room.id && path) void this.selectFile(path, false, undefined, location);
      return;
    }
    this.room = room;
    this.worktreeMissing = false;
    this.findReady = false;
    this.info = undefined;
    this.get("editor-title").textContent = room.name;
    openModal(this.dialog);
    this.render();
    this.renderRecoveries();
    void this.browse(containingFolder(path ?? null));
    if (path) void this.selectFile(path, false, undefined, location);
    this.checkTimer = window.setInterval(() => {
      if (!document.hidden && document.hasFocus()) void this.inspectDisk();
    }, 6000);
  }

  private openFind(mode: Parameters<EditorFind["open"]>[1], opener: HTMLElement) {
    if (this.room && this.findReady && !this.transitioning && !this.inComposition) {
      this.find.open(this.room.id, mode, opener);
    }
  }

  async openDrafts() {
    if (this.transitioning || this.draftReviewBusy || this.inComposition || this.draftsDialog.open || this.draftDialog.open) return;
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
    if (!current || this.draftReviewBusy || this.transitioning) return;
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
      for (const buffer of this.tabs.values()) {
        if (buffer.offer?.id === id) buffer.offer = null;
      }
      this.draftDialog.close();
      if (this.draftsDialog.open) await this.refreshDraftList();
      this.draftsChanged();
    });
  }

  private resumeDraft() {
    return this.draftChoice(async ({ id, revision }, preview) => {
      if (!preview.disk?.lineSeparator || !preview.room) return;
      const otherRoom = this.room && this.room.id !== preview.room.id;
      const target = otherRoom ? undefined : this.tabs.get(preview.path);
      const retiring = otherRoom ? [...this.tabs.values()] : target ? [target] : [];
      if (retiring.some((buffer) => buffer.saving)) throw t.editorTabSaving;
      this.transitioning = true;
      this.lockEditor();
      try {
        if (!otherRoom && !target && !await this.makeRoom()) throw t.editorTabLimit(TAB_LIMIT);
        const choice = await this.confirmLeave(retiring.filter(needsChoice), (paths) => t.leaveOpen(paths, t.editorDraftText));
        if (choice === "cancel") return;
        const { opened, room, path } = await draft<Resumed>({
          kind: "resume", id, revision, version: preview.disk.version,
        });
        if (otherRoom && !await this.closeBuffers(retiring, choice === "discard")) {
          await draft({ kind: "closeEditor", ticket: opened.ticket }).catch(() => {});
          return;
        }
        this.draftDialog.close();
        this.draftsDialog.close();
        if (!this.room) this.open(room);
        else if (otherRoom) {
          this.find.close();
          this.room = room;
          this.worktreeMissing = false;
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
    if (this.recoveryDialog.open || this.transitioning || this.inComposition) return;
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
      || (this.room && this.room.id !== room.id) || this.recoveryLoading || this.recoveryRemoving || this.transitioning) return;
    const original = this.recoveries.find(({ preview }) => preview === selection.id)?.original;
    const path = original?.slice(room.path.length + 1);
    if (!path) return;
    const buffer = this.tabs.get(path);
    if (buffer?.saving) {
      this.recoveryProblem = () => t.editorTabSaving;
      this.renderRecoveries();
      return;
    }
    this.transitioning = this.recoveryLoading = true;
    this.lockEditor();
    this.renderRecoveryPreview();
    try {
      const previousVersion = buffer?.version;
      if (!buffer && !await this.makeRoom()) {
        this.recoveryProblem = () => t.editorTabLimit(TAB_LIMIT);
        return;
      }
      const choice = await this.confirmLeave(buffer && needsChoice(buffer) ? [buffer] : [],
        (paths) => t.leaveOpen(paths, t.editorRecoveryContents));
      if (choice === "cancel") return;
      if (buffer) await buffer.writingDraft;
      if (this.recoverySelection !== selection) {
        this.recoveryProblem = () => t.editorRecoveryGone;
        return;
      }
      const discard = choice === "discard" && buffer ? this.stamp(buffer) : undefined;
      const version = buffer && buffer.version !== previousVersion ? buffer.version : preview.disk.version;
      const [loadedPath, opened] = await invoke<[string, Opened]>("editor_recovery_open", {
        id: selection.id, worktreeId: room.id, version, discard,
      });
      this.recoveryDialog.close();
      if (!this.room) this.open(room);
      this.install(loadedPath, opened, { recovery: true });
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
    this.worktreeMissing = true;
    this.find.close();
    if (this.buffer?.picture) this.buffer.reading?.hide();
    else this.showSource();
    for (const buffer of this.tabs.values()) {
      buffer.conflict ||= () => `${t.editorWorktree} ${t.editorKept}`;
    }
    if (!this.buffer) this.info = () => t.editorWorktree;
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
    if (this.lineDialog.open) this.renderLine();
    if (!this.room) return;
    if (!this.inComposition) this.view?.dispatch({ effects: this.wording.reconfigure(codeWords()) });
    this.buffer?.reading?.relabel(this.buffer.path);
    this.renderLeave();
    this.render();
    this.renderRecoveries();
    const entries = () => [...this.list.querySelectorAll("button")];
    const focused = entries().indexOf(document.activeElement as HTMLButtonElement);
    this.renderList();
    entries()[focused]?.focus({ preventScroll: true });
  }

  get unsaved() {
    return [...this.tabs.values()].some((buffer) => buffer.saving || needsChoice(buffer));
  }

  private get saving() {
    return [...this.tabs.values()].some((buffer) => buffer.saving);
  }

  private get inComposition() {
    return this.composing || this.view?.compositionStarted === true;
  }

  private reportUnsaved() {
    const files = [...this.tabs.values()]
      .filter((buffer) => buffer.saving || needsChoice(buffer))
      .map(({ path }) => path);
    const projectId = files.length ? this.room?.projectId : null;
    const worktreeId = files.length ? this.room?.id : null;
    const key = JSON.stringify([worktreeId, files]);
    if (key === this.reported) return;
    this.reported = key;
    void invoke("quit_unsaved", { projectId, worktreeId, files }).catch(() => {
      if (this.reported === key) this.reported = "";
    });
  }

  private render() {
    if (this.room) this.reportUnsaved();
    const buffer = this.buffer;
    const edited = dirty(buffer);
    const held = document.activeElement;
    this.readButton.hidden = !buffer?.reading || !!buffer.picture;
    this.readButton.disabled = this.transitioning || this.worktreeMissing;
    this.readButton.textContent = buffer?.reading?.active ? t.editorSource : t.editorRead;
    this.readButton.title = this.readButton.textContent + ` (${shortcutLabel("V", true)})`;
    this.saveButton.hidden = !!buffer?.picture;
    this.check.hidden = !!buffer?.picture;
    this.copy.hidden = !!buffer?.picture;
    this.get("editor-line").hidden = this.get("editor-search-open").hidden = !!buffer?.picture;
    this.saveButton.disabled = !needsChoice(buffer) || !!buffer?.saving || this.transitioning || !!buffer?.conflict;
    this.check.disabled = !buffer || !!buffer.checkRequest || !!buffer.saving || this.transitioning;
    this.reload.disabled = !!buffer?.saving || this.transitioning;
    this.get<HTMLButtonElement>("editor-drafts").disabled = this.transitioning;
    this.get<HTMLButtonElement>("editor-line").disabled = !buffer || this.transitioning;
    this.get<HTMLButtonElement>("editor-search-open").disabled = !buffer || this.transitioning || this.inComposition;
    this.get<HTMLButtonElement>("editor-find-files").disabled = !this.findReady || this.transitioning;
    this.get<HTMLButtonElement>("editor-find-contents").disabled = !this.findReady || this.transitioning;
    // A button that turns off drops the focus, and then Escape would not reach the key listener.
    if (held instanceof HTMLButtonElement && held.disabled && this.dialog.contains(held)) this.dialog.focus();
    this.get("editor-alert").hidden = !buffer?.conflict && (!buffer?.writeBlocked || buffer.writeBlocked === "mixedLineEndings");
    this.get("editor-alert-text").textContent = buffer?.conflict?.() ??
      (buffer?.writeBlocked === "draftLimit" ? t.editorDraftSlots : buffer?.writeBlocked
        ? errorText({ code: buffer.writeBlocked }) : "");
    this.get("editor-empty").hidden = !!buffer;
    this.content.hidden = !buffer;
    const path = this.get("editor-path");
    path.textContent = buffer ? (edited ? t.editorDirty(buffer.path) : buffer.path) : t.editor;
    path.title = buffer?.path ?? "";
    const otherDrafts = [...this.tabs.values()].filter((tab) => tab !== buffer && tab.draftWarning &&
      tab.checkpoint !== tab.state.doc).map(({ path }) => path);
    const status = [this.info?.() ?? (buffer?.saving ? t.editorSaving : buffer?.info?.() ?? (edited ? t.editorUnsaved : "")),
      buffer?.editable === false && !buffer.picture && (!buffer.writeBlocked || buffer.writeBlocked === "mixedLineEndings") ? t.faults.mixedLineEndings : "",
      buffer?.offer ? t.editorDraftFile : "", buffer?.draftWarning?.(),
      otherDrafts.length ? t.editorDraftOtherFailed(otherDrafts.join(", ")) : ""].filter(Boolean).join(" ");
    if (this.status.textContent !== status) this.status.textContent = status;
    this.fileSearch.render();
    this.renderTabs();
  }

  private renderTabs() {
    const presentation = JSON.stringify([locale, this.buffer?.ticket, [...this.tabs.values()]
      .map((buffer) => [buffer.ticket, needsChoice(buffer), buffer.preview, !!buffer.conflict])]);
    if (this.tabPresentation === presentation) return;
    this.tabPresentation = presentation;
    this.get("editor-tab-strip").hidden = !this.tabs.size;
    for (const [buffer, { item }] of this.tabButtons) {
      if (this.tabs.get(buffer.path) === buffer) continue;
      item.remove();
      this.tabButtons.delete(buffer);
    }
    let next = this.tabList.firstElementChild;
    for (const buffer of this.tabs.values()) {
      let buttons = this.tabButtons.get(buffer);
      if (!buttons) {
        const item = document.createElement("div");
        item.className = "editor-tab";
        item.setAttribute("role", "presentation");
        const tab = document.createElement("button");
        tab.type = "button";
        tab.id = `editor-tab-${buffer.ticket}`;
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-controls", buffer.panel.id);
        tab.innerHTML = '<span class="editor-tab-state" aria-hidden="true"></span><span class="editor-tab-name"></span><span class="editor-tab-folder"></span>';
        tab.addEventListener("click", (event) => this.switchTab(buffer, event.detail !== 0));
        const close = document.createElement("button");
        close.type = "button";
        close.className = "editor-tab-close";
        close.textContent = "×";
        close.setAttribute("aria-keyshortcuts", "Control+Shift+W");
        close.addEventListener("click", () => void this.closeTab(buffer));
        item.append(tab, close);
        buttons = { item, tab, close };
        this.tabButtons.set(buffer, buttons);
      }
      const { item, tab, close } = buttons;
      if (item !== next) this.tabList.insertBefore(item, next);
      next = item.nextElementSibling;
      const active = buffer === this.buffer;
      const edited = needsChoice(buffer);
      const label = [buffer.path, edited ? t.editorUnsavedTitle : "", buffer.preview ? t.editorTabPreview : "",
        buffer.conflict ? t.editorTabConflict : ""].filter(Boolean).join(" · ");
      tab.setAttribute("aria-label", label);
      tab.title = label;
      tab.querySelector(".editor-tab-name")!.textContent = fileName(buffer.path);
      const folder = tab.querySelector<HTMLElement>(".editor-tab-folder")!;
      const duplicate = [...this.tabs.values()].some((other) => other !== buffer && fileName(other.path) === fileName(buffer.path));
      folder.hidden = !duplicate;
      folder.textContent = duplicate ? containingFolder(buffer.path) || t.editorRoot : "";
      item.toggleAttribute("data-dirty", edited);
      item.toggleAttribute("data-preview", buffer.preview);
      item.toggleAttribute("data-active", active);
      item.toggleAttribute("data-conflict", !!buffer.conflict);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      close.setAttribute("aria-label", t.editorTabClose(buffer.path));
      close.title = t.editorTabClose(buffer.path);
      close.tabIndex = active ? 0 : -1;
    }
    this.renderTabOverflow();
  }

  private renderTabOverflow() {
    // Measure against the space available without the scroll buttons.
    const gap = parseFloat(getComputedStyle(this.get("editor-tab-strip")).columnGap) || 0;
    const controls = this.tabBack.hidden ? 0 : this.tabBack.offsetWidth + this.tabForward.offsetWidth + 2 * gap;
    const tabs = this.tabList;
    this.tabBack.hidden = this.tabForward.hidden = tabs.scrollWidth <= tabs.clientWidth + controls;
    this.tabBack.setAttribute("aria-disabled", String(tabs.scrollLeft < 1));
    this.tabForward.setAttribute("aria-disabled", String(tabs.scrollLeft + tabs.clientWidth >= tabs.scrollWidth - 1));
  }

  private tabShortcut(event: KeyboardEvent) {
    const tabs = [...this.tabs.values()];
    if (!tabs.length) return false;
    const index = tabs.indexOf(this.buffer!);
    const onTab = event.target instanceof Element && event.target.matches('[role="tab"]');
    let target: Buffer | undefined;
    if ((event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab") ||
        (onTab && !event.ctrlKey && !event.metaKey && !event.altKey && ["ArrowLeft", "ArrowRight"].includes(event.key))) {
      const step = event.shiftKey || event.key === "ArrowLeft" ? -1 : 1;
      target = tabs[(index + step + tabs.length) % tabs.length];
    } else if (onTab && !event.ctrlKey && !event.metaKey && !event.altKey && ["Home", "End"].includes(event.key)) {
      target = event.key === "Home" ? tabs[0] : tabs.at(-1);
    } else if (primaryShortcut(event) && !event.altKey && !event.shiftKey && /^Digit[1-9]$/.test(event.code)) {
      const number = Number(event.code.at(-1));
      target = number === 9 ? tabs.at(-1) : tabs[number - 1];
    } else if (event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.code === "KeyW") {
      event.preventDefault();
      if (!event.repeat && this.buffer) void this.closeTab(this.buffer);
      return true;
    } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.code === "KeyG") {
      event.preventDefault();
      if (!event.repeat) this.openLine();
      return true;
    } else return false;
    event.preventDefault();
    if (target) this.switchTab(target, !onTab);
    return true;
  }

  private openLine() {
    if (!this.buffer || !this.view || this.transitioning || this.inComposition || this.lineDialog.open) return;
    this.showSource();
    this.lineBuffer = this.buffer;
    this.lineInvalid = false;
    const input = this.lineDialog.querySelector("input")!;
    const current = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
    input.value = String(current);
    this.renderLine();
    this.openPrompt(this.lineDialog);
    input.select();
  }

  private renderLine() {
    const lines = this.lineBuffer?.state.doc.lines ?? 1;
    this.lineDialog.querySelector("label")!.textContent = t.editorLineRange(lines);
    this.lineDialog.querySelector("p")!.textContent = this.lineInvalid ? t.editorLineInvalid(lines) : "";
    this.lineDialog.querySelector("input")!.setAttribute("aria-invalid", String(this.lineInvalid));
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

  private async selectFile(path: string, reload = false, target?: FindTarget, location?: { line: number; column?: number }) {
    const room = this.room;
    if (!room || this.transitioning || this.inComposition) return;
    const wasMissing = this.worktreeMissing;
    const here = this.tabs.get(path);
    if (here && reload && here.saving) return;
    if (here && !reload && (!target || here.picture)) {
      here.preview = false;
      this.switchTab(here, true);
      if (location) this.revealLocation(location);
      if (here.offer) void this.reviewDraft(here.offer);
      return;
    }
    this.transitioning = true;
    this.info = undefined;
    this.lockEditor();
    try {
      if (raster.test(path) && !target && (!here || here.picture)) {
        if (!here && !await this.makeRoom()) return;
        if (this.worktreeMissing) return;
        this.installPicture(path);
        return;
      }
      if (target && here) {
        this.activate(here, true);
        if (target.line) this.showSource();
        const live = await invoke<string>("editor_version", { worktreeId: room.id, path });
        if (live !== here.version) here.conflict ||= kept({ code: "fileChanged" });
        if (live !== target.version || live === here.version || needsChoice(here) || here.offer || here.saving) {
          this.revealFind(target, here, live);
          if (here.offer && live === target.version) void this.reviewDraft(here.offer);
          return;
        }
        // The search saw the current disk version and the clean tab holds an older one.
      }
      const choice = await this.confirmLeave(here && needsChoice(here) ? [here] : [], (paths) => t.leaveReload(paths), true);
      if (choice === "cancel") return;
      if (!here && !await this.makeRoom(!!target)) return;
      if (here) await here.writingDraft;
      const discard = choice === "discard" && here ? this.stamp(here) : undefined;
      this.info = () => t.editorReading(path);
      this.render();
      const opened = await invoke<Opened>("editor_open", { worktreeId: room.id, path, discard });
      if (!wasMissing && this.worktreeMissing) {
        void draft({ kind: "closeEditor", ticket: opened.ticket }).catch(() => {});
        return;
      }
      const buffer = this.install(path, opened, { preview: here?.preview ?? (!!target && !opened.offer),
        reading: !this.worktreeMissing && !target?.line && (here?.reading?.active ?? (vector.test(path) && !opened.offer)) });
      if (target) this.revealFind(target, buffer, opened.disk.version);
      if (location) this.revealLocation(location);
      if (opened.offer && !opened.offer.expired) void this.reviewDraft(opened.offer);
    } catch (error) {
      this.info = () => errorText(error);
      if (here) here.conflict ||= kept(error);
    } finally {
      this.transitioning = false;
      this.lockEditor();
    }
  }

  private async makeRoom(replacePreview = false) {
    if (replacePreview || this.tabs.size >= TAB_LIMIT) {
      const preview = [...this.tabs.values()].find((buffer) => buffer.preview && !needsChoice(buffer) && !buffer.saving);
      if (preview) {
        await this.closeBuffers([preview], false);
        const fallback = [...this.tabs.values()].at(-1);
        if (!this.buffer && fallback) this.activate(fallback, true);
      }
    }
    if (this.tabs.size < TAB_LIMIT) return true;
    this.info = () => t.editorTabLimit(TAB_LIMIT);
    return false;
  }

  private revealLocation(location: { line: number; column?: number }) {
    this.showSource();
    const view = this.view;
    if (!view) return;
    const doc = view.state.doc;
    const line = doc.line(Math.min(location.line, doc.lines));
    const at = Math.min(line.to, line.from + (location.column ?? 1) - 1);
    view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
    view.focus();
  }

  private revealFind(target: FindTarget, buffer: Buffer, live: string) {
    const view = this.view;
    if (this.buffer !== buffer || !view) return;
    const { version, line } = target;
    const { baseline } = buffer;
    if (buffer.reading?.active) buffer.reading.focus();
    else view.focus();
    if (version !== live) {
      buffer.info = () => t.editorFindDiskChanged;
      return;
    }
    if (!line) {
      buffer.info = undefined;
      return;
    }
    const doc = view.state.doc;
    if (version !== buffer.version || line.number > Math.min(baseline.lines, doc.lines)) {
      buffer.info = () => t.editorFindBufferChanged;
      return;
    }
    const diskLine = baseline.line(line.number);
    const openLine = doc.line(line.number);
    if (line.end > Math.min(diskLine.length, openLine.length) ||
        !baseline.slice(0, diskLine.from + line.end).eq(doc.slice(0, openLine.from + line.end))) {
      buffer.info = () => t.editorFindBufferChanged;
      return;
    }
    view.dispatch({
      selection: { anchor: openLine.from + line.start, head: openLine.from + line.end },
      scrollIntoView: true,
    });
    buffer.info = undefined;
  }

  private installPicture(path: string) {
    // Pictures occupy ordinary tab slots but never acquire a native draft ticket.
    const ticket = --this.pictureTicket;
    const state = EditorState.create();
    const reading = new Reading();
    reading.active = true;
    this.mount({
      path, panel: this.panel(ticket), state, ticket, reading, picture: true, editable: false,
      version: "", baseline: state.doc, baselineSeparator: null, offer: null, sequence: 0,
      draftFloor: 0, hasDraft: false, draftWarning: undefined, preview: false,
    });
  }

  private install(path: string, opened: Opened, { preview = false, recovery = false, reading = false } = {}) {
    const { disk, ticket, offer, unavailable, cleanupWarning, draftText, writeBlocked } = opened;
    const separator = draftText === null ? disk.lineSeparator
      : draftText.match(/\r\n?|\n/)?.[0] ?? disk.lineSeparator;
    const editable = disk.lineSeparator !== null && !writeBlocked;
    const state = EditorState.create({ doc: draftText ?? disk.text, extensions: [
      // CodeMirror recognizes LF, CRLF and CR when there is no explicit separator.
      separator === null ? [] : [
        EditorState.lineSeparator.of(separator),
        EditorView.clipboardInputFilter.of((text) => text.replace(/\r\n?|\n/g, separator)),
      ],
      this.readOnly.of(EditorState.readOnly.of(!editable || !!offer)),
      lineNumbers(), highlightActiveLine(), highlightSpecialChars(), drawSelection(), bracketMatching(), indentOnInput(), fileSearchHighlights,
      history(), keymap.of([...defaultKeymap, ...historyKeymap]), codeColors, this.language.of([]),
      EditorView.contentAttributes.of({ spellcheck: "false", autocapitalize: "off" }), this.wording.of(codeWords()),
      EditorState.transactionFilter.of((change) => {
        if (!change.docChanged) return change;
        let invalid = false;
        change.changes.iterChanges((_from, _to, _start, _end, inserted) => {
          invalid ||= unsupported.test(inserted.toString());
        });
        const tooLarge = change.newDoc.length * 3 > MAX_BYTES &&
          encoder.encode(change.newDoc.sliceString(0, undefined, change.startState.lineBreak)).length > MAX_BYTES;
        if (!invalid && !tooLarge) return change;
        queueMicrotask(() => {
          buffer.info = () => t.editorEditRejected(invalid ? t.faults.notText : t.faults.fileTooLarge);
          if (this.buffer === buffer) this.render();
        });
        return [];
      }),
      EditorView.updateListener.of((update) => {
        if (this.buffer !== buffer || update.view !== this.view) return;
        buffer.state = update.state;
        this.fileSearch.update(update);
        if (!update.docChanged) return;
        buffer.preview = false;
        buffer.info = this.info = undefined;
        void this.checkpointDraft(buffer);
        this.render();
      }),
    ] });
    const buffer: Buffer = {
      path, panel: this.panel(ticket), version: disk.version, baseline: draftText === null ? state.doc : Text.of(disk.text.split(/\r\n?|\n/)),
      baselineSeparator: disk.lineSeparator, state, editable, writeBlocked, offer, ticket, sequence: 0, draftFloor: 0,
      checkpoint: recovery && draftText !== disk.text ? undefined : state.doc, hasDraft: !recovery && draftText !== null,
      draftWarning: cleanupWarning ? () => t.editorDraftCleanup : unavailable ? () => t.editorDraftExistingUnreadable : undefined,
      preview,
      info: recovery ? () => t.editorRecoveryOpened : draftText === null ? undefined : () => t.editorDraftContinued,
    };
    if (markdown.test(path) || vector.test(path)) {
      buffer.reading = new Reading();
      buffer.reading.active = reading;
    }
    this.mount(buffer);
    if (recovery) void this.checkpointDraft(buffer);
    return buffer;
  }

  private panel(ticket: number) {
    const panel = document.createElement("div");
    panel.id = `editor-panel-${ticket}`;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", `editor-tab-${ticket}`);
    panel.hidden = true;
    this.content.append(panel);
    return panel;
  }

  private mount(buffer: Buffer) {
    const replaced = this.tabs.get(buffer.path);
    this.tabs.set(buffer.path, buffer);
    if (replaced && !replaced.picture) void draft({ kind: "closeEditor", ticket: replaced.ticket }).catch(() => {});
    this.info = undefined;
    this.activate(buffer, true);
    replaced?.panel.remove();
  }

  private openSearch() {
    if (!this.view) return;
    this.showSource();
    this.fileSearch.open();
  }

  private showSource() {
    const reading = this.buffer?.reading;
    if (!reading?.active || !this.view) return;
    reading.active = false;
    reading.hide(this.view);
    this.fileSearch.attach(this.view);
    this.render();
    this.view.focus();
  }

  private toggleReading() {
    const buffer = this.buffer;
    if (!buffer?.reading || !this.view || this.transitioning || this.worktreeMissing ||
        this.inComposition || this.fileSearch.inComposition) return;
    if (buffer.reading.active) return this.showSource();
    buffer.reading.active = true;
    const { scrollTop: top, scrollLeft: left } = this.view.scrollDOM;
    this.read(buffer, { top, left });
    this.render();
    buffer.reading.focus();
  }

  private read(buffer: Buffer, scroll?: Buffer["scroll"]) {
    this.fileSearch.attach();
    void buffer.reading!.show(buffer.panel, this.view, this.room!.id, buffer.path, codeStyle,
      (path) => { if (this.buffer === buffer) void this.selectFile(path); }, scroll);
  }

  private switchTab(buffer: Buffer, focusEditor: boolean) {
    if (this.transitioning || this.inComposition || this.tabs.get(buffer.path) !== buffer) return;
    const changed = this.buffer !== buffer;
    this.info = undefined;
    this.activate(buffer, focusEditor);
    if (changed) {
      void this.inspectDisk();
      void this.checkpointDraft(buffer);
    }
  }

  private activate(buffer: Buffer, focusEditor: boolean) {
    if (this.buffer !== buffer) {
      this.detach();
      this.buffer = buffer;
      this.content.hidden = false;
      buffer.panel.hidden = false;
      if (!buffer.picture) this.attachSource(buffer);
      if (buffer.reading?.active && !this.worktreeMissing) this.read(buffer, buffer.scroll);
      this.renderList();
    }
    this.render();
    const buttons = this.tabButtons.get(buffer);
    buttons?.item.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!focusEditor) buttons?.tab.focus({ preventScroll: true });
    else if (buffer.reading?.active) buffer.reading.focus();
    else this.view?.focus();
  }

  private attachSource(buffer: Buffer) {
    buffer.state = buffer.state.update({ effects: this.editorEffects(buffer) }).state;
    const view = this.view = new EditorView({ parent: buffer.panel, state: buffer.state });
    const scroll = buffer.scroll;
    if (scroll) view.requestMeasure({
      read: () => scroll,
      write: ({ top, left }) => {
        if (this.view === view && !buffer.reading?.active) view.scrollDOM.scrollTo(left, top);
      },
    });
    view.contentDOM.addEventListener("compositionstart", () => {
      this.composing = true;
      this.fileSearch.render();
    });
    view.contentDOM.addEventListener("compositionend", () => requestAnimationFrame(() => {
      if (this.view !== view) return;
      this.composing = false;
      this.render();
    }));
    if (!buffer.reading?.active) this.fileSearch.attach(view);
    void this.applyLanguage(buffer, view);
    // Let the tab and its layout mount before reading geometry. WebKit can
    // pause the animation frame CodeMirror uses to measure a hidden window.
    if (document.hidden) queueMicrotask(() => {
      if (this.view !== view) return;
      view.requestMeasure();
      view.coordsAtPos(0);
    });
  }

  private detach() {
    this.clearDraftRetry();
    if (this.buffer?.reading?.active) this.buffer.reading.hide(this.view);
    if (this.view && this.buffer) {
      this.buffer.state = this.fileSearch.detach(this.view);
      this.buffer.scroll = { top: this.view.scrollDOM.scrollTop, left: this.view.scrollDOM.scrollLeft };
      this.buffer.checkRequest = undefined;
      // Complete the final checkpoint, then the detached tab needs no timers or editor view.
      void this.checkpointDraft(this.buffer);
      this.view.destroy();
    }
    if (this.buffer) this.buffer.panel.hidden = true;
    this.view = this.buffer = undefined;
    this.composing = false;
  }

  private async applyLanguage(buffer: Buffer, view: EditorView) {
    if (buffer.languageReady) return;
    const language = await loadEditorLanguage(buffer.path)?.catch(() => undefined);
    if (!language) return;
    const apply = () => {
      if (this.view !== view || this.buffer !== buffer) return;
      if (this.inComposition) {
        // Give CodeMirror and the browser a turn to commit the final IME input.
        view.contentDOM.addEventListener("compositionend", () => requestAnimationFrame(apply), { once: true });
        return;
      }
      buffer.languageReady = true;
      view.dispatch({
        effects: this.language.reconfigure(language),
        selection: view.state.selection,
        annotations: Transaction.addToHistory.of(false),
      });
    };
    apply();
  }

  private clearDraftRetry() {
    window.clearTimeout(this.draftRetry);
    this.draftRetry = undefined;
  }

  private stamp(buffer: Buffer): Stamp {
    return { ticket: buffer.ticket, sequence: ++buffer.sequence };
  }

  private checkpointDraft(buffer: Buffer, retryOnFailure = true): Promise<boolean> {
    if (buffer.writingDraft) return buffer.writingDraft;
    if (this.quitting || buffer.draftPaused || !buffer.editable || buffer.offer ||
      buffer.checkpoint === buffer.state.doc) return Promise.resolve(buffer.checkpoint === buffer.state.doc);
    return buffer.writingDraft = this.writeDrafts(buffer, retryOnFailure);
  }

  private async writeDrafts(buffer: Buffer, retryOnFailure: boolean) {
    if (this.buffer === buffer) this.clearDraftRetry();
    let interrupted = false;
    const version = buffer.version;
    try {
      // Start immediately and coalesce input received while the durable write is in flight.
      while (!buffer.draftPaused && buffer.checkpoint !== buffer.state.doc) {
        const state = buffer.state;
        const stamp = this.stamp(buffer);
        buffer.draftWritingSequence = stamp.sequence;
        await draft({ kind: "write", stamp, version, text: state.sliceDoc() });
        if (buffer.version !== version || stamp.sequence <= buffer.draftFloor) {
          interrupted = true;
          return false;
        }
        buffer.checkpoint = state.doc;
        buffer.hasDraft = true;
        buffer.draftWarning = undefined;
      }
      return buffer.checkpoint === buffer.state.doc;
    } catch (error) {
      if (buffer.version !== version || (buffer.draftWritingSequence ?? 0) <= buffer.draftFloor) {
        interrupted = true;
        return false;
      }
      buffer.draftWarning = () => t.editorDraftWriteFailed(errorText(error));
      if (!this.quitting && !buffer.saving && !buffer.draftPaused && retryOnFailure) {
        const retry = window.setTimeout(() => {
          if (this.tabs.get(buffer.path) !== buffer || this.quitting) return;
          // Finish the last write once after leaving a tab. Repeated retries run only while visible.
          const visible = this.buffer === buffer;
          if (!visible || !this.transitioning && !document.hidden) void this.checkpointDraft(buffer, visible);
        }, DRAFT_RETRY);
        if (this.buffer === buffer) this.draftRetry = retry;
      }
      return false;
    } finally {
      buffer.writingDraft = undefined;
      buffer.draftWritingSequence = undefined;
      if (interrupted && this.tabs.get(buffer.path) === buffer) void this.checkpointDraft(buffer);
      this.render();
    }
  }

  private async discardCheckpoint(buffer: Buffer) {
    buffer.draftPaused = true;
    // The stamp fences a write already in flight. Do not resume that writer during a close.
    const stamp = this.stamp(buffer);
    buffer.draftFloor = stamp.sequence;
    try {
      await draft({ kind: "discardBuffer", stamp });
      buffer.checkpoint = buffer.state.doc;
      buffer.hasDraft = false;
      buffer.unconfirmed = false;
      buffer.draftWarning = undefined;
      return true;
    } catch {
      buffer.draftWarning = () => t.editorDraftCleanup;
      buffer.draftPaused = false;
      this.draftsChanged();
      return false;
    }
  }

  private async save(buffer = this.buffer) {
    const room = this.room;
    if (!room || !buffer || buffer.saving || buffer.conflict || this.inComposition) return false;
    if (!needsChoice(buffer)) return true;
    buffer.saving = true;
    this.info = undefined;
    this.lockEditor();
    const state = buffer.state;
    try {
      void this.checkpointDraft(buffer);
      buffer.draftPaused = true;
      const stamp = this.stamp(buffer);
      // The native save compares this file's version before it writes and at the exchange.
      const saved = await invoke<Saved>("editor_save", {
        worktreeId: room.id, path: buffer.path, version: buffer.version, text: state.sliceDoc(), draft: stamp,
      });
      buffer.version = saved.version;
      buffer.draftFloor = stamp.sequence;
      buffer.baseline = state.doc;
      buffer.baselineSeparator = state.lineBreak;
      buffer.unconfirmed = !!(saved.durabilityWarning && saved.draftWarning);
      if (buffer.unconfirmed) {
        if (!buffer.hasDraft || buffer.checkpoint !== state.doc) buffer.checkpoint = undefined;
        buffer.draftWarning = () => t.editorDraftKeepFailed;
        return false;
      }
      buffer.checkpoint = state.doc;
      buffer.hasDraft = false;
      buffer.draftWarning = saved.draftWarning ? () => t.editorDraftCleanup : undefined;
      buffer.info = () => [saved.durabilityWarning ? t.editorSaveDurability : t.editorSaved,
        saved.recoveryWarning ? t.faults.recoveryProtectionFull : ""].filter(Boolean).join(" ");
      if (saved.draftWarning || saved.durabilityWarning || saved.recoveryWarning) this.draftsChanged();
      return true;
    } catch (error) {
      // Saving again can help with these. With anything else the file may not be what was opened.
      if (isFault(error) && ["disk", "diskFull", "fileExchangeUnsupported", "recoveryUnavailable", "fileTooLarge", "notText"].includes(error.code)) {
        buffer.info = kept(error);
      } else buffer.conflict = kept(error);
      return false;
    } finally {
      buffer.saving = buffer.draftPaused = false;
      void this.checkpointDraft(buffer);
      this.lockEditor();
    }
  }

  private async inspectDisk(manual = false) {
    const { room, buffer } = this;
    if (!room || !buffer || buffer.picture || buffer.checkRequest || this.transitioning || buffer.saving || this.worktreeMissing) return;
    const version = buffer.version;
    const forReplacement = manual && !!buffer.replaceBlocked;
    const request = buffer.checkRequest = {};
    const current = () => this.room === room && this.buffer === buffer && buffer.version === version &&
      buffer.checkRequest === request && !buffer.saving && !this.transitioning && !this.worktreeMissing;
    if (manual) this.info = undefined;
    this.render();
    try {
      const live = await invoke<string>("editor_version", { worktreeId: room.id, path: buffer.path, forReplacement });
      if (!current()) return;
      if (live !== version) buffer.conflict ||= kept({ code: "fileChanged" });
      else if (manual) {
        buffer.conflict = undefined;
        if (forReplacement) buffer.replaceBlocked = false;
        if (!buffer.replaceBlocked) buffer.info = () => t.editorSame;
      }
    } catch (error) {
      if (current()) {
        if (forReplacement && isFault(error) && error.code === "fileReadOnly") buffer.info = () => t.faults.fileReadOnly;
        else buffer.conflict ||= kept(error);
      }
    } finally {
      if (buffer.checkRequest === request) buffer.checkRequest = undefined;
      this.render();
    }
  }

  private canReplace(view: EditorView) {
    const { buffer } = this;
    return this.view === view && !!buffer && buffer.editable && !buffer.conflict &&
      !view.state.readOnly && !buffer.replaceBlocked && !buffer.saving && !this.inComposition &&
      !this.transitioning && !this.worktreeMissing;
  }

  private async checkReplacementDisk(view: EditorView, current: () => boolean) {
    const { room, buffer } = this;
    if (!room || !buffer || !this.canReplace(view)) return false;
    const version = buffer.version;
    const sameOperation = () => current() && this.room === room && this.buffer === buffer && buffer.version === version;
    try {
      const live = await invoke<string>("editor_version", { worktreeId: room.id, path: buffer.path, forReplacement: true });
      if (!sameOperation()) return false;
      if (live === version) return true;
      buffer.conflict ||= kept({ code: "fileChanged" });
    } catch (error) {
      if (!sameOperation()) return false;
      if (isFault(error) && error.code === "fileReadOnly") {
        this.info = undefined;
        buffer.replaceBlocked = true;
        buffer.info = () => t.faults.fileReadOnly;
      } else buffer.conflict ||= kept(error);
    }
    // A concurrent check may have read the file before this mismatch was known.
    buffer.checkRequest = undefined;
    this.render();
    return false;
  }

  private copyBuffer() {
    if (!this.view) return;
    const text = this.copyDialog.querySelector("textarea")!;
    text.value = this.view.state.sliceDoc();
    this.openPrompt(this.copyDialog);
    text.select();
  }

  private renderLeave() {
    this.confirm.querySelector("p")!.textContent = this.leaving?.() ?? "";
    this.confirm.querySelector("h2")!.textContent = this.leaveBuffers.some(dirty) ? t.editorUnsavedTitle : t.editorDrafts;
  }

  private async confirmLeave(buffers: Buffer[], question: (paths: string) => string, reload = false, keepDraft = false):
    Promise<"go" | "discard" | "cancel" | "keep"> {
    if (!buffers.length) return "go";
    const paths = buffers.map(({ path }) => path).join("\n");
    this.leaveBuffers = buffers;
    this.leaving = () => question(paths);
    this.renderLeave();
    const save = this.confirm.querySelector<HTMLButtonElement>("#editor-prompt-save")!;
    save.hidden = reload;
    save.disabled = buffers.some((buffer) => buffer.conflict);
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
        if (!event.isComposing && event.keyCode !== 229) finish("cancel");
      }, { signal: pending.signal });
    });
    this.openPrompt(this.confirm);
    const choice = await answer;
    this.leaveBuffers = [];
    this.leaving = undefined;
    if (choice === "save") {
      for (const buffer of buffers) {
        if (!await this.save(buffer)) {
          this.activate(buffer, true);
          return "cancel";
        }
      }
      return "go";
    }
    if (choice === "keep" && keepDraft) return "keep";
    return choice === "discard" ? "discard" : "cancel";
  }

  // Keep the tabs open and locked until the separate session question succeeds.
  async beforeQuit(proceed: () => Promise<boolean>) {
    if (!this.room) return proceed();
    if (this.transitioning || this.inComposition) return false;
    if (this.saving) {
      this.info = () => t.editorTabSaving;
      this.render();
      return false;
    }
    this.find.close();
    this.transitioning = true;
    this.lockEditor();
    try {
      const buffers = [...this.tabs.values()].filter(needsChoice);
      const choice = await this.confirmLeave(buffers, (paths) => t.leaveQuit(paths), false, this.quitDiscardFailed);
      if (choice === "cancel") return false;
      if (choice === "keep" && !await this.cancelDraftDiscard()) return false;
      if (choice === "keep" || choice === "discard") {
        for (const buffer of buffers) {
          const kept = await this.checkpointDraft(buffer);
          if (choice === "keep" && (!kept || !buffer.hasDraft)) {
            this.activate(buffer, true);
            this.info = () => t.editorDraftKeepFailed;
            return false;
          }
        }
      }
      this.quitting = await proceed();
      if (this.quitting) this.clearDraftRetry();
      if (this.quitting && choice === "discard") {
        try {
          await draft({ kind: "discardOnClose", stamps: buffers.map((buffer) => this.stamp(buffer)) });
        } catch (error) {
          const cancelError = await invoke("quit_cancel").then(() => undefined, (failure: unknown) => failure);
          this.quitting = false;
          this.quitDiscardFailed = true;
          this.info = () => [t.editorDraftQuitRetry, errorText(error), cancelError ? errorText(cancelError) : ""].filter(Boolean).join(" ");
          return false;
        }
      }
      return this.quitting;
    } finally {
      if (!this.quitting) {
        this.transitioning = false;
        this.lockEditor();
        if (this.buffer) void this.checkpointDraft(this.buffer);
      }
    }
  }

  async cancelQuitDiscard() {
    await this.cancelDraftDiscard();
    if (this.quitting) {
      this.quitting = false;
      this.transitioning = false;
      this.lockEditor();
      if (this.buffer) void this.checkpointDraft(this.buffer);
    }
  }

  private async cancelDraftDiscard() {
    try {
      await draft({ kind: "cancelClose" });
      return true;
    } catch (error) {
      this.quitDiscardFailed = true;
      this.info = () => t.editorDraftCancelFailed(errorText(error));
      this.render();
      return false;
    }
  }

  private async closeTab(buffer: Buffer) {
    if (this.transitioning || this.inComposition || this.tabs.get(buffer.path) !== buffer) return;
    if (buffer.saving) {
      this.info = () => t.editorTabSaving;
      this.render();
      return;
    }
    const tabs = [...this.tabs.values()];
    const index = tabs.indexOf(buffer);
    const neighbor = tabs[index + 1] ?? tabs[index - 1];
    this.transitioning = true;
    this.lockEditor();
    try {
      const choice = await this.confirmLeave(needsChoice(buffer) ? [buffer] : [], (paths) => t.leaveTab(paths));
      if (choice === "cancel" || !await this.closeBuffers([buffer], choice === "discard")) return;
      this.info = undefined;
      if (!this.buffer && neighbor) this.activate(neighbor, true);
      else if (!this.buffer) this.filter.focus();
      this.renderList();
    } finally {
      this.transitioning = false;
      this.lockEditor();
      if (neighbor && this.buffer === neighbor) {
        void this.inspectDisk();
        void this.checkpointDraft(neighbor);
      }
    }
  }

  private async closeBuffers(buffers: Buffer[], discard: boolean) {
    let closed = false;
    for (const buffer of buffers) {
      if (discard && needsChoice(buffer) && !await this.discardCheckpoint(buffer)) {
        this.activate(buffer, true);
        void this.checkpointDraft(buffer);
        if (closed) this.draftsChanged();
        return false;
      }
      buffer.draftPaused = true;
      if (this.buffer === buffer) this.detach();
      this.tabs.delete(buffer.path);
      buffer.panel.remove();
      this.render();
      if (!buffer.picture) await draft({ kind: "closeEditor", ticket: buffer.ticket }).catch(() => {});
      closed = true;
    }
    if (closed) this.draftsChanged();
    return true;
  }

  private async leave() {
    const room = this.room;
    if (!room) return true;
    if (this.transitioning || this.inComposition) return false;
    if (this.saving) {
      this.info = () => t.editorTabSaving;
      this.render();
      return false;
    }
    this.find.close();
    this.transitioning = true;
    this.lockEditor();
    try {
      const buffers = [...this.tabs.values()];
      const choice = await this.confirmLeave(buffers.filter(needsChoice), (paths) => t.leaveClose(paths));
      if (choice === "cancel" || !await this.closeBuffers(buffers, choice === "discard")) return false;
      if (this.copyDialog.open) this.copyDialog.close();
      if (this.recoveryDialog.open) this.recoveryDialog.close();
      this.fileSearch.reset();
      this.room = undefined;
      this.listingRequest++;
      this.listingNow = false;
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

  private editorEffects(buffer: Buffer) {
    return [this.readOnly.reconfigure(EditorState.readOnly.of(
      !buffer.editable || !!buffer.offer || !!buffer.saving || this.transitioning,
    )), this.wording.reconfigure(codeWords())];
  }

  private lockEditor() {
    if (this.buffer && !this.inComposition) this.view?.dispatch({ effects: this.editorEffects(this.buffer) });
    this.render();
  }
}
