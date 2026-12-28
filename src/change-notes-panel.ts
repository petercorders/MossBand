import { newNoteId, plainPrompt, type ChangeNote, type NoteBook, type NoteTarget } from "./changes-notes";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { t } from "./text";
import type { ReviewConnection, ReviewStatus } from "./terminal-review";

interface Book extends NoteBook {
  key: string;
  unsaved: boolean;
}

interface Editing {
  book: Book;
  target: NoteTarget;
  note?: ChangeNote;
  source: HTMLElement | null;
  existing: boolean;
}

interface Reviewing {
  book: Book;
  name: string;
  session: ReviewConnection;
  busy: boolean;
  composing?: boolean;
  status: ReviewStatus;
  result?: "sent" | "uncertain";
  failure?: ReviewStatus;
  copied?: boolean;
  timer?: number;
}

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const range = (start: number, end: number) => start === end ? `${start}` : `${start}–${end}`;

function set(element: HTMLElement, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

export function lineLabel(target: NoteTarget) {
  if (!target.anchor) return t.noteFileLine;
  return (['old', 'next'] as const).flatMap((side) => {
    const numbers = target.anchor?.lines.flatMap((line) => line[side] ?? []) ?? [];
    if (!numbers.length) return [];
    return (side === 'old' ? t.noteOld : t.noteNew)(range(numbers[0], numbers[numbers.length - 1]));
  }).join(" · ");
}

function message(notes: ChangeNote[]) {
  if (!notes.length) return "";
  if (notes.length === 1 && !notes[0].path) return plainPrompt(notes[0].text);
  return plainPrompt([t.noteIntro, ...notes.map((note) => {
    const file = note.previous ? t.changesMove(note.previous, note.path) : note.path;
    const path = `${file} · ${lineLabel(note)}`;
    const code = note.anchor?.lines.map(({ old, next, text }) => `${old ?? "·"} / ${next ?? "·"} | ${text}`) ?? [];
    return [path, ...(note.stale ? [t.noteStale] : []), ...code, `${t.noteText} · ${note.text}`].join("\n");
  })].join("\n\n"));
}

function button(label: string, click: (event: MouseEvent) => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", click);
  return button;
}

const statusText = (status: ReviewStatus) => ({
  ready: t.noteReady, ended: t.noteEnded, waiting: t.noteWaiting, working: t.noteWorking,
  occupied: t.noteOccupied, unavailable: t.noteUnavailable, checking: t.noteChecking,
  manual: t.noteManual, unverified: t.noteUnverified, invalidText: t.noteInvalid, sent: t.noteDelivered, rejected: t.noteRejected, uncertain: t.noteUncertain,
})[status];

function drafts(book: Book) {
  return book.notes.filter((note) => note.state === "draft" && note.text.trim());
}

function signature(notes: ChangeNote[]) {
  return JSON.stringify(notes.map(({ id, stale, text }) => [id, stale, text]));
}

export class ChangeNotesPanel {
  private readonly books = new Map<string, Book>();
  private readonly editDialog = element<HTMLDialogElement>("change-note-dialog");
  private readonly editText = element<HTMLTextAreaElement>("change-note-text");
  private readonly reviewDialog = element<HTMLDialogElement>("change-review-dialog");
  private readonly reviewText = element<HTMLTextAreaElement>("change-review-text");
  private readonly sendButton = element<HTMLButtonElement>("change-review-send");
  private readonly closeButton = element<HTMLButtonElement>("change-review-close");
  private readonly copyButton = element<HTMLButtonElement>("change-review-copy");
  private readonly reviewList = element("change-review-notes");
  private editing?: Editing;
  private reviewing?: Reviewing;

  constructor(private readonly changed: () => void) {
    element("change-note-close").addEventListener("click", () => this.editDialog.close());
    this.editDialog.addEventListener("close", () => {
      if (this.editDialog.open) return;
      const edit = this.editing;
      this.editing = undefined;
      if (!edit || edit.source?.isConnected) return;
      const parent = this.reviewDialog.open ? this.reviewDialog : element("changes-dialog");
      if (parent instanceof HTMLDialogElement && !parent.open) return;
      const card = [...parent.querySelectorAll<HTMLElement>("[data-note]")].find((card) => card.dataset.note === edit.note?.id);
      (card?.querySelector("button") ?? (this.reviewDialog.open ? this.closeButton : element("changes-note-review")))
        .focus({ preventScroll: true });
    });
    this.editText.addEventListener("input", () => this.saveNote());
    this.closeButton.addEventListener("click", () => this.reviewDialog.close());
    this.reviewDialog.addEventListener("cancel", (event) => { if (this.reviewing?.busy) event.preventDefault(); });
    this.reviewDialog.addEventListener("close", () => {
      const review = this.reviewing;
      if (!review || this.reviewDialog.open) return;
      if (review.busy) return openModal(this.reviewDialog);
      clearTimeout(review.timer);
      this.reviewing = undefined;
    });
    this.reviewText.addEventListener("compositionstart", () => {
      if (!this.reviewing) return;
      this.reviewing.composing = true;
      this.renderControls();
    });
    this.reviewText.addEventListener("input", (event) => {
      if (!(event as InputEvent).isComposing) this.saveText();
    });
    this.reviewText.addEventListener("compositionend", () => {
      if (!this.reviewing) return;
      this.reviewing.composing = false;
      this.saveText();
    });
    element("change-review-rebuild").addEventListener("click", () => {
      const review = this.reviewing;
      if (!review || review.busy) return;
      review.book.preview = undefined;
      this.save(review.book);
      this.renderReview();
      this.reviewText.focus();
    });
    this.sendButton.addEventListener("click", () => void this.send());
    this.copyButton.addEventListener("click", () => void this.copy());
    onLanguage(() => {
      this.renderEdit();
      this.refresh();
    });
  }

  book(room: string): Book {
    const existing = this.books.get(room);
    if (existing) return existing;
    const book: Book = { key: `mossband.changeNotes.1.${room}`, notes: [], unsaved: false };
    try {
      const saved = localStorage.getItem(book.key);
      if (saved) {
        const stored = JSON.parse(saved) as NoteBook;
        if (!Array.isArray(stored.notes)) throw new Error();
        book.notes = stored.notes.map((note) => note.state === "sending" ? { ...note, state: "uncertain" } : note);
        book.preview = stored.preview;
      }
    } catch {
      book.unsaved = true;
    }
    this.books.set(room, book);
    return book;
  }

  quitWarning() {
    return [...this.books.values()].some((book) => book.unsaved && book.notes.length) ? t.noteQuitStorage : "";
  }

  covers(dialog: Element) {
    return dialog === this.editDialog || dialog === this.reviewDialog;
  }

  close() {
    if (this.editDialog.open) this.editDialog.close();
    if (this.reviewDialog.open && !this.reviewing?.busy) this.reviewDialog.close();
  }

  edit(book: Book, target: NoteTarget, note?: ChangeNote) {
    this.editing = { book, target, note, source: document.activeElement as HTMLElement | null, existing: !!note };
    this.editText.value = note?.text ?? "";
    this.renderEdit();
    openModal(this.editDialog);
  }

  review(book: Book, name: string, session: ReviewConnection) {
    if (this.reviewDialog.open) return;
    const review: Reviewing = { book, name, session, busy: false, status: "checking",
      result: !drafts(book).length && book.notes.some((note) => note.state === "uncertain") ? "uncertain" : undefined };
    this.reviewing = review;
    this.reviewText.value = book.preview?.message ?? "";
    element<HTMLDetailsElement>("change-review-details").open = !drafts(book).length || book.notes.some((note) => note.stale || note.state === "uncertain");
    this.refresh();
    openModal(this.reviewDialog);
    void this.follow(review);
  }

  propose(key: string, name: string, session: ReviewConnection, text: string) {
    const book = this.book(`remote.${key}`);
    if (!book.notes.length) {
      book.notes.push({ path: "", previous: null, scope: "pending", base: null,
        id: newNoteId(), text, state: "draft" });
      this.save(book);
    }
    this.review(book, name, session);
  }

  noteCard(book: Book, note: ChangeNote, showPath: boolean) {
    const card = document.createElement("article");
    card.className = "changes-note-card";
    card.dataset.note = note.id;
    card.dataset.state = note.state;
    const tags = [showPath && note.path && `${note.path} · ${lineLabel(note)}`, note.stale && t.noteStale,
      note.state === "sent" && t.noteSent, note.state === "uncertain" && t.noteUncertainTag].filter(Boolean);
    if (tags.length) {
      const location = document.createElement("p");
      location.className = "changes-note-location";
      location.textContent = tags.join(" · ");
      card.append(location);
    }
    if (note.stale && note.anchor) {
      const code = document.createElement("pre");
      code.className = "changes-note-original";
      code.textContent = note.anchor.lines.map(({ text }) => text).join("\n");
      card.append(code);
    }
    const detail = document.createElement("p");
    detail.className = "changes-note-content";
    detail.textContent = note.text;
    const actions = document.createElement("div");
    actions.className = "changes-actions";
    if (note.state === "draft" && note.path) actions.append(button(t.noteEdit, (event) => {
      event.stopPropagation();
      (event.currentTarget as HTMLElement).focus();
      this.edit(book, note, note);
    }));
    if (note.state === "uncertain") actions.append(button(t.noteRetry, (event) => {
      event.stopPropagation();
      note.state = "draft";
      if (this.reviewing?.book === book) this.reviewing.result = undefined;
      this.update(book);
    }));
    if (note.state !== "sending") actions.append(button(t.noteDelete, (event) => {
      event.stopPropagation();
      book.notes = book.notes.filter(({ id }) => id !== note.id);
      this.update(book);
    }));
    card.append(detail, actions);
    return card;
  }

  save(book: Book) {
    try {
      const { notes, preview } = book;
      localStorage.setItem(book.key, JSON.stringify({ notes, preview }));
      book.unsaved = false;
    } catch {
      book.unsaved = true;
    }
  }

  refresh() {
    this.renderEdit();
    const review = this.reviewing;
    if (review) {
      const focus = document.activeElement;
      const cards = review.book.notes.map((note) => this.noteCard(review.book, note, true));
      const inside = this.reviewList.contains(focus);
      const id = focus?.closest<HTMLElement>("[data-note]")?.dataset.note;
      const action = focus?.textContent;
      this.reviewList.replaceChildren(...cards);
      if (inside) {
        const next = [...this.reviewList.querySelectorAll<HTMLButtonElement>("button")].find((control) =>
          control.closest<HTMLElement>("[data-note]")?.dataset.note === id && control.textContent === action);
        (next ?? this.closeButton).focus();
      }
      element<HTMLDetailsElement>("change-review-details").hidden = !cards.length;
      set(element("change-review-summary"), t.noteSummary(cards.length));
      this.renderReview();
    }
  }

  private renderEdit() {
    const edit = this.editing;
    if (!edit) return;
    set(element("change-note-title"), edit.existing ? t.noteEdit : t.noteAdd);
    set(element("change-note-target"), `${edit.target.path} · ${lineLabel(edit.target)}${edit.note?.stale ? `\n${t.noteStale}` : ""}`);
    set(element("change-note-save-status"), edit.book.unsaved ? t.noteStorage : t.noteEditing);
  }

  private saveNote() {
    const edit = this.editing;
    if (!edit) return;
    const text = this.editText.value;
    if (!edit.note && text) {
      edit.note = { ...edit.target, id: newNoteId(), text, state: "draft" };
      edit.book.notes.push(edit.note);
    }
    if (edit.note) {
      edit.note.text = text;
      this.update(edit.book);
      this.renderEdit();
    }
  }

  private update(book: Book) {
    this.save(book);
    this.changed();
    this.refresh();
  }

  private saveText() {
    const review = this.reviewing;
    if (!review || review.busy) return;
    const text = this.reviewText.value;
    const cleaned = plainPrompt(text);
    if (text !== cleaned) {
      const caret = plainPrompt(text.slice(0, this.reviewText.selectionStart)).length;
      this.reviewText.value = cleaned;
      this.reviewText.setSelectionRange(caret, caret);
    }
    review.book.preview = { signature: review.book.preview?.signature ?? signature(drafts(review.book)), message: cleaned };
    review.copied = undefined;
    review.failure = undefined;
    this.save(review.book);
    this.renderControls();
  }

  private async follow(review: Reviewing) {
    if (this.reviewing !== review || !this.reviewDialog.open) return;
    if (!review.busy && !review.result) {
      const status = await review.session.status();
      if (this.reviewing !== review || !this.reviewDialog.open) return;
      if (!review.busy && !review.result) {
        review.status = status;
        this.renderControls();
      }
    }
    review.timer = window.setTimeout(() => void this.follow(review), 450);
  }

  private async send() {
    const review = this.reviewing;
    if (!review || review.busy || this.sendButton.disabled) return;
    this.saveText();
    const notes = drafts(review.book);
    review.busy = true;
    review.copied = undefined;
    const message = this.reviewText.value;
    for (const note of notes) note.state = "sending";
    this.update(review.book);
    const result = review.book.unsaved ? "unavailable" : await review.session.send(message, () => this.reviewing === review && this.reviewDialog.open
      && !document.hidden && !document.querySelector("#quit-dialog[open]"));
    review.busy = false;
    for (const note of notes) note.state = result === "sent" || result === "uncertain" ? result : "draft";
    if (result === "sent") review.book.preview = undefined;
    if (result === "sent" || result === "uncertain") review.result = result;
    else review.failure = result;
    review.status = result;
    this.update(review.book);
  }

  private async copy() {
    const review = this.reviewing;
    if (!review) return;
    const message = this.reviewText.value;
    let copied = false;
    try {
      await navigator.clipboard.writeText(message);
      copied = true;
    } catch {
      if (this.reviewing !== review) return;
      this.reviewText.select();
      copied = document.execCommand("copy");
    }
    if (this.reviewing !== review) return;
    review.copied = copied;
    this.renderControls();
  }

  private renderReview() {
    const review = this.reviewing;
    if (!review) return;
    set(element("change-review-recipient"), t.noteRecipient(review.name));
    if (!review.busy && !review.result && !review.composing) {
      const text = review.book.preview?.message ?? message(drafts(review.book));
      if (this.reviewText.value !== text) this.reviewText.value = text;
    }
    this.renderControls();
  }

  private renderControls() {
    const review = this.reviewing;
    if (!review) return;
    const notes = drafts(review.book);
    const saved = review.book.preview;
    const outdated = !!(notes.length && saved && saved.signature !== signature(notes));
    const text = this.reviewText.value;
    const valid = text.trim() && new TextEncoder().encode(text).length <= 32 * 1024;
    this.reviewText.readOnly = review.busy || !!review.result || !notes.length;
    this.closeButton.disabled = review.busy;
    this.copyButton.disabled = review.busy || !text;
    this.sendButton.disabled = review.busy || !!review.result || !!review.composing
      || !notes.length || !valid || outdated || review.status !== "ready";
    this.reviewList.inert = review.busy;
    element<HTMLButtonElement>("change-review-rebuild").hidden = !outdated || review.busy;
    set(element("change-review-warning"), review.book.unsaved ? t.noteStorage : outdated ? t.noteOutdated : "");
    const feedback = review.copied === undefined ? "" : review.copied ? t.noteCopied : t.noteCopySelected;
    const status = review.busy ? t.noteSending : review.result ? statusText(review.result)
      : review.failure === "rejected" ? t.noteRejected : !notes.length ? t.noteNone : !valid ? t.noteInvalid : statusText(review.status);
    set(element("change-review-status"), [review.failure && review.failure !== "rejected" && t.noteRefused, status, feedback].filter(Boolean).join(" "));
  }
}
