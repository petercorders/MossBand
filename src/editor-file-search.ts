import { isolateHistory } from "@codemirror/commands";
import { RangeSetBuilder, StateEffect, StateField, Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { findFileMatches, matchAtOrAfter, prepareFileReplacement, type FileMatches } from "./editor-text-search";
import { t } from "./text";

export const fileSearchMarkup = `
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
  </div>`;

const setMatches = StateEffect.define<FileMatches | undefined>();
// Changing CodeMirror's language recreates the view plugins.
const searchMatches = StateField.define<FileMatches | undefined>({
  create: () => undefined,
  update(matches, transaction) {
    if (transaction.docChanged) return undefined;
    for (const effect of transaction.effects) {
      if (effect.is(setMatches)) matches = effect.value;
    }
    return matches;
  },
});
const markMatch = Decoration.mark({ class: "cm-file-search-match" });
const markCurrent = Decoration.mark({ class: "cm-file-search-match cm-file-search-current" });

const searchDecorations = ViewPlugin.fromClass(class {
  decorations;

  constructor(view: EditorView) {
    this.decorations = this.draw(view);
  }

  update(update: ViewUpdate) {
    const matches = update.state.field(searchMatches);
    if (matches !== update.startState.field(searchMatches) || (matches && (update.viewportChanged || update.selectionSet))) {
      this.decorations = this.draw(update.view);
    }
  }

  private draw(view: EditorView) {
    const matches = view.state.field(searchMatches);
    if (!matches) return Decoration.none;
    const { ranges } = matches;
    const builder = new RangeSetBuilder<Decoration>();
    const selected = view.state.selection.main;
    // Limit DOM marks even on a dense line. Navigation and counts use all matches.
    let remaining = 500;
    for (const { from, to } of view.visibleRanges) {
      const start = Math.max(0, matchAtOrAfter(ranges, from) - 2);
      for (let index = start; index < ranges.length && ranges[index] < to && remaining; index += 2) {
        const start = Math.max(from, ranges[index]);
        const end = Math.min(to, ranges[index + 1]);
        if (start >= end) continue;
        builder.add(start, end, selected.from === ranges[index] && selected.to === ranges[index + 1] ? markCurrent : markMatch);
        remaining--;
      }
    }
    return builder.finish();
  }
}, { decorations: (value) => value.decorations });

export const fileSearchHighlights = [searchMatches, searchDecorations];

type Feedback = () => string;

export class EditorFileSearch {
  private readonly query: HTMLTextAreaElement;
  private readonly replacement: HTMLTextAreaElement;
  private readonly caseSensitive: HTMLInputElement;
  private readonly wholeWord: HTMLInputElement;
  private readonly results: HTMLElement;
  private readonly message: HTMLElement;
  private readonly replaceRow: HTMLElement;
  private readonly toggleReplace: HTMLButtonElement;
  private readonly previous: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly replaceOne: HTMLButtonElement;
  private readonly replaceAll: HTMLButtonElement;
  private view?: EditorView;
  private shown = false;
  private composing?: HTMLTextAreaElement;
  private search?: AbortController;
  private replacing?: AbortController;
  private timer?: number;
  private matches?: FileMatches;
  private feedback?: Feedback;
  private pendingMove?: -1 | 1;
  private failed = false;

  constructor(private readonly panel: HTMLElement, private readonly bytes: number,
    private readonly canReplace: (view: EditorView) => boolean,
    private readonly verifyDisk: (view: EditorView, current: () => boolean) => Promise<boolean>) {
    this.query = this.element("query");
    this.replacement = this.element("replacement");
    this.caseSensitive = this.element("case");
    this.wholeWord = this.element("word");
    this.results = this.element("count");
    this.message = this.element("feedback");
    this.replaceRow = this.element("replace-row");
    this.toggleReplace = this.element("toggle-replace");
    this.previous = this.element("prev");
    this.next = this.element("next");
    this.replaceOne = this.element("replace-one");
    this.replaceAll = this.element("replace-all");
    this.previous.addEventListener("click", () => this.move(-1));
    this.next.addEventListener("click", () => this.move(1));
    this.replaceOne.addEventListener("click", () => void this.replace(false));
    this.replaceAll.addEventListener("click", () => void this.replace(true));
    this.element("close").addEventListener("click", () => this.close());
    this.toggleReplace.addEventListener("click", () => {
      const show = this.replaceRow.hidden;
      this.replaceRow.hidden = !show;
      this.toggleReplace.setAttribute("aria-expanded", String(show));
      if (show) this.replacement.focus();
      else {
        this.cancelReplace();
        this.toggleReplace.focus();
        this.render();
      }
    });
    this.panel.addEventListener("keydown", (event) => {
      if (this.composing || event.isComposing || event.keyCode === 229 ||
          event.key !== "Enter" || event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.target === this.query) this.move(event.shiftKey ? -1 : 1);
      else if (event.target === this.replacement && !event.shiftKey) void this.replace(false);
      else return;
      event.preventDefault();
    });
    const searchAgain = () => {
      if (this.composing) return;
      this.view?.dispatch({ effects: setMatches.of(undefined) });
      this.scan(true);
    };
    this.caseSensitive.addEventListener("change", searchAgain);
    this.wholeWord.addEventListener("change", searchAgain);
    for (const field of [this.query, this.replacement]) {
      const changed = () => {
        if (field === this.query) searchAgain();
        else {
          this.cancelReplace();
          this.feedback = undefined;
          this.render();
        }
      };
      field.addEventListener("input", (event) => {
        if (!this.composing && !(event as InputEvent).isComposing) changed();
      });
      field.addEventListener("compositionstart", () => {
        this.composing = field;
        this.cancelReplace();
        if (field === this.query) this.cancelSearch();
        this.render();
      });
      field.addEventListener("compositionend", () => {
        this.composing = undefined;
        changed();
      });
    }
  }

  private element<T extends HTMLElement = HTMLElement>(id: string) {
    return this.panel.querySelector<T>("#editor-search-" + id)!;
  }

  get inComposition() { return !!this.composing; }

  open() {
    const view = this.view;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    const selected = from !== to && (!this.shown || view.hasFocus);
    if (selected) this.query.value = view.state.doc.sliceString(from, to);
    const restart = !this.shown || selected;
    this.shown = true;
    this.panel.hidden = false;
    this.query.focus();
    this.query.select();
    if (restart) {
      view.dispatch({ effects: setMatches.of(undefined) });
      this.scan(true);
    }
  }

  close(restoreFocus = true) {
    if (!this.shown) return false;
    this.shown = false;
    this.panel.hidden = true;
    this.composing = undefined;
    this.cancelSearch();
    this.cancelReplace();
    this.matches = this.feedback = undefined;
    this.view?.dispatch({ effects: setMatches.of(undefined) });
    if (restoreFocus) this.view?.focus();
    return true;
  }

  reset() {
    this.close(false);
    this.query.value = this.replacement.value = "";
    this.caseSensitive.checked = this.wholeWord.checked = false;
    this.replaceRow.hidden = true;
    this.toggleReplace.setAttribute("aria-expanded", "false");
  }

  attach(view?: EditorView) {
    this.view = view;
    this.panel.hidden = !view || !this.shown;
    this.composing = undefined;
    this.scan(false);
  }

  detach(view: EditorView) {
    this.attach();
    // Drop the active search's ranges from the saved tab state.
    return view.state.update({ effects: setMatches.of(undefined) }).state;
  }

  update(update: ViewUpdate) {
    if (!this.shown || update.view !== this.view) return;
    if (update.docChanged) this.scan(false);
    else if (update.selectionSet) this.render();
  }

  render() {
    const view = this.view;
    const canReplace = !!view && !this.composing && this.canReplace(view);
    if (!canReplace) this.cancelReplace();
    if (!this.shown) return;
    const count = (this.matches?.ranges.length ?? 0) / 2;
    const selected = this.selectedMatch();
    const result = selected !== undefined ? t.editorSearchPosition(selected / 2 + 1, count)
      : count ? t.editorSearchMatches(count) : this.search ? t.editorSearchBusy
        : this.failed ? t.editorSearchFailed : this.matches ? t.editorFindNone : "";
    this.status(this.results, result);
    this.status(this.message, this.replacing ? t.editorSearchChecking : this.feedback?.() ?? "");
    const canNavigate = count > 0 && !this.composing;
    for (const button of [this.previous, this.next]) button.setAttribute("aria-disabled", String(!canNavigate));
    const replaceDisabled = !canNavigate || !canReplace || !!this.replacing;
    this.replaceOne.setAttribute("aria-disabled", String(replaceDisabled || selected === undefined));
    this.replaceAll.setAttribute("aria-disabled", String(replaceDisabled));
  }

  private status(node: HTMLElement, value: string) {
    if (node.textContent !== value) node.textContent = value;
  }

  private cancelSearch() {
    this.search?.abort();
    clearTimeout(this.timer);
    this.search = this.pendingMove = undefined;
  }

  private cancelReplace() {
    this.replacing?.abort();
    this.replacing = undefined;
  }

  private scan(select: boolean) {
    this.cancelSearch();
    this.cancelReplace();
    this.matches = this.feedback = undefined;
    this.failed = false;
    const view = this.view;
    const query = this.query.value;
    if (view && this.shown && query && this.composing !== this.query) {
      const job = this.search = new AbortController();
      const { doc, selection } = view.state;
      const options = { query, matchCase: this.caseSensitive.checked, wholeWord: this.wholeWord.checked };
      this.timer = window.setTimeout(async () => {
        let matches: FileMatches;
        try {
          matches = await findFileMatches(doc.toString(), options, job.signal);
        } catch {
          if (job.signal.aborted) return;
          this.search = undefined;
          this.failed = true;
          this.render();
          return;
        }
        if (job.signal.aborted || this.view !== view || view.state.doc !== doc) return;
        const direction = this.pendingMove;
        this.pendingMove = this.search = undefined;
        this.matches = matches;
        let index: number | undefined;
        if (matches.ranges.length) {
          if (direction) index = this.nextIndex(direction);
          else if (select && selection.eq(view.state.selection)) index = this.selectedMatch() ?? this.nextIndex(1);
        }
        if (index === undefined) view.dispatch({ effects: setMatches.of(matches) });
        else this.selectMatch(view, matches, index, true);
        this.render();
      }, select ? 65 : 0);
    }
    this.render();
  }

  private selectedMatch() {
    const ranges = this.matches?.ranges;
    const selection = this.view?.state.selection.main;
    if (!ranges || !selection || selection.empty) return;
    const index = matchAtOrAfter(ranges, selection.from);
    if (ranges[index] === selection.from && ranges[index + 1] === selection.to) return index;
  }

  private nextIndex(direction: -1 | 1) {
    const { ranges } = this.matches!;
    const selection = this.view!.state.selection.main;
    const current = this.selectedMatch();
    let index = matchAtOrAfter(ranges, direction === 1 ? selection.from : selection.to);
    if (current !== undefined) index = current + 2 * direction;
    else if (direction === -1) index -= 2;
    return (index + ranges.length) % ranges.length;
  }

  private selectMatch(view: EditorView, matches: FileMatches, index: number, highlight = false) {
    view.dispatch({ selection: { anchor: matches.ranges[index], head: matches.ranges[index + 1] },
      scrollIntoView: true, effects: highlight ? setMatches.of(matches) : undefined });
  }

  private move(direction: -1 | 1) {
    if (!this.view || this.composing) return;
    if (this.search) {
      this.pendingMove = direction;
      return;
    }
    if (!this.matches?.ranges.length) return;
    this.selectMatch(this.view, this.matches, this.nextIndex(direction));
  }

  private async replace(all: boolean) {
    const { view, matches } = this;
    if (!view || !matches?.ranges.length || this.replacing || this.composing || !this.canReplace(view)) return;
    const { doc, selection, lineBreak } = view.state;
    const index = all ? null : this.selectedMatch();
    if (index === undefined) return;
    const job = this.replacing = new AbortController();
    const current = () => !job.signal.aborted && this.view === view && view.state.doc === doc &&
      (all || selection.eq(view.state.selection)) && this.canReplace(view);
    this.feedback = undefined;
    this.render();
    try {
      const change = await prepareFileReplacement(matches, index, this.replacement.value, lineBreak, this.bytes, job.signal);
      if (!change || !current()) return;
      if (change === "fileTooLarge") {
        this.feedback = () => t.editorEditRejected(t.faults.fileTooLarge);
        return;
      }
      if (!await this.verifyDisk(view, current) || !current()) return;
      if (change.count) {
        const transaction = view.state.update({
          changes: { from: change.from, to: change.to, insert: Text.of(change.insert.split("\n")) },
          selection: { anchor: all ? change.from : change.from + change.insert.length },
          scrollIntoView: true,
          annotations: isolateHistory.of("full"),
          userEvent: "input.replace",
        });
        if (!transaction.docChanged) return;
        view.dispatch(transaction);
      }
      this.feedback = () => t.editorSearchReplaced(change.count);
    } finally {
      if (this.replacing === job) this.replacing = undefined;
      this.render();
    }
  }
}
