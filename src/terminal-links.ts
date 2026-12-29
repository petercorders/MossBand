import { invoke } from "@tauri-apps/api/core";
import type { IBufferRange, IDisposable, ILink, Terminal } from "@xterm/xterm";
import { webLink } from "./editor-links";
import { raster } from "./editor-picture";
import type { Room } from "./model";
import { openModal } from "./modal";
import { mac, primaryShortcut } from "./platform";
import { bufferRow, selectedTerminalText } from "./terminal-buffer";
import { t } from "./text";

export interface TerminalFile {
  path: string;
  line?: number;
  column?: number;
}

type Target = { file: TerminalFile } | { url: string };
interface Pointed {
  terminal: Terminal;
  target: Target;
  current: () => boolean;
  visible: () => boolean;
  link?: ILink;
  checked?: Promise<boolean>;
  opening?: boolean;
  writes?: IDisposable;
}

export function terminalFile(raw: string, root: string): TerminalFile | undefined {
  if (raw.length > 1024 || /[\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(raw)) return;
  const match = /^([^:]+?)(?::([1-9]\d{0,8})(?::([1-9]\d{0,8}))?)?$/.exec(raw);
  if (!match) return;
  let path = match[1];
  if (path.startsWith("/")) {
    const prefix = root.replace(/\/$/, "") + "/";
    if (!path.startsWith(prefix)) return;
    path = path.slice(prefix.length);
  }
  const components = path.split("/").filter((part) => part !== ".");
  if (components.length > 64 || components.some((part) => !part || part === "..")) return;
  return { path: components.join("/"), line: Number(match[2]) || undefined, column: Number(match[3]) || undefined };
}

function trailingPunctuation(word: string) {
  let clean = word.replace(/[.,;!?]+$/, "");
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const last = clean.at(-1);
  if (last && pairs[last]) {
    const extra = clean.split(last).length - clean.split(pairs[last]).length;
    let end = clean.length;
    while (clean.length - end < extra && clean[end - 1] === last) end--;
    clean = clean.slice(0, end);
  }
  return clean;
}

export class TerminalLinks {
  private readonly preview = document.querySelector<HTMLElement>("#terminal-link-preview")!;
  private readonly form = document.querySelector<HTMLFormElement>("#terminal-path")!;
  private readonly input = this.form.querySelector<HTMLInputElement>("input")!;
  private readonly status = this.form.querySelector<HTMLElement>("[role=status]")!;
  private readonly confirm = document.querySelector<HTMLDialogElement>("#terminal-link-confirm")!;
  private pointed?: Pointed;
  private busy?: Promise<boolean>;
  private timer?: number;
  private manual?: { terminal: Terminal; room: Room; current: () => boolean };
  private composing = false;
  private submitting?: TerminalLinks["manual"];

  constructor(private readonly open: (room: Room, file: TerminalFile, current: () => boolean) => Promise<void>) {
    this.preview.querySelector("span")!.textContent = mac ? "⌘" : "Ctrl";
    this.form.querySelector("button[type=button]")!.addEventListener("click", () => this.closePath(true));
    this.input.addEventListener("compositionstart", () => { this.composing = true; });
    this.input.addEventListener("compositionend", () => { this.composing = false; });
    this.input.addEventListener("input", () => { this.status.textContent = ""; });
    this.form.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || this.composing) return;
      event.preventDefault();
      event.stopPropagation();
      this.closePath(true);
    });
    this.form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!this.composing) void this.submitPath();
    });
  }

  openPath(terminal: Terminal, room: Room, current: () => boolean) {
    this.clearPointer();
    this.manual = { terminal, room, current };
    this.status.textContent = "";
    const text = selectedTerminalText(terminal, 1024).trim();
    this.input.value = terminalFile(text, room.path) ? text : "";
    this.form.hidden = false;
    this.input.focus({ preventScroll: true });
    this.input.select();
  }

  closePath(focus = false) {
    const manual = this.manual;
    this.manual = undefined;
    this.composing = false;
    this.form.hidden = true;
    this.input.value = "";
    this.status.textContent = "";
    if (focus && manual?.current()) manual.terminal.focus();
  }

  reset() {
    this.clearPointer();
    this.closePath();
    if (this.confirm.open) this.confirm.close();
  }

  private async submitPath() {
    const manual = this.manual;
    if (!manual?.current() || this.submitting === manual) return;
    const value = this.input.value.trim();
    const file = terminalFile(value, manual.room.path);
    const current = () => this.manual === manual && this.input.value.trim() === value
      && manual.current() && !document.querySelector("dialog[open]");
    this.clearPointer();
    this.status.textContent = file ? t.terminalCheckingPath : t.terminalPathUnavailable;
    if (!file) return;
    this.submitting = manual;
    const checked = await this.check(manual.room, file, current, true);
    if (this.submitting === manual) this.submitting = undefined;
    if (!current()) return;
    if (!checked) {
      this.status.textContent = t.terminalPathUnavailable;
      return;
    }
    try {
      await this.open(manual.room, file, current);
      if (this.manual === manual) this.closePath();
    } catch {
      if (current()) this.status.textContent = t.terminalPathUnavailable;
    }
  }

  connect(terminal: Terminal, room: Room, current: () => boolean) {
    const interactive = () => current() && terminal.modes.mouseTrackingMode === "none"
      && !document.querySelector("dialog[open]");
    terminal.options.linkHandler = {
      // A rejected OSC range still takes precedence over the text printed as its label.
      allowNonHttpProtocols: true,
      hover: (event, raw) => {
        const url = webLink(raw);
        if (url && interactive()) this.point(event, { terminal, target: { url }, current: interactive, visible: interactive }, room);
      },
      leave: (_event, raw) => {
        if (this.pointed?.terminal === terminal && "url" in this.pointed.target
          && this.pointed.target.url === webLink(raw)) this.clearPointer();
      },
      activate: (event, raw) => {
        const url = webLink(raw);
        if (url) this.activate(event, terminal, { url }, room);
      },
    };
    terminal.registerLinkProvider({
      provideLinks: (line, reply) => {
        if (!interactive()) return reply(undefined);
        reply(this.candidates(terminal, room, line - 1).map(({ target, range, text }) => {
          const visible = () => interactive() && this.candidates(terminal, room, line - 1).some((candidate) =>
            candidate.text === text && candidate.range.start.x === range.start.x
            && candidate.range.start.y === range.start.y && candidate.range.end.x === range.end.x
            && candidate.range.end.y === range.end.y);
          const link: ILink = {
            range, text,
            decorations: { pointerCursor: false, underline: false },
            hover: (event) => {
              if (visible()) this.point(event, { terminal, target, current: interactive, visible, link }, room);
            },
            leave: () => { if (this.pointed?.link === link) this.clearPointer(); },
            activate: (event) => {
              if (visible()) this.activate(event, terminal, target, room, link);
            },
          };
          return link;
        }));
      },
    });
    const clear = () => { if (this.pointed?.terminal === terminal) this.clearPointer(); };
    terminal.onScroll(clear);
    terminal.onResize(clear);
    terminal.buffer.onBufferChange(clear);
  }

  private candidates(terminal: Terminal, room: Room, row: number) {
    const buffer = terminal.buffer.active, cols = terminal.cols, cell = buffer.getNullCell();
    const maxRows = Math.max(1, Math.floor(4096 / cols));
    let first = row, last = row;
    while (row - first < maxRows - 1 && first > 0 && buffer.getLine(first)?.isWrapped) first--;
    while (last - first < maxRows - 1 && buffer.getLine(last + 1)?.isWrapped) last++;
    const left = !!buffer.getLine(first)?.isWrapped, right = !!buffer.getLine(last + 1)?.isWrapped;
    let text = "";
    const segments: { start: number; y: number; row: NonNullable<ReturnType<typeof bufferRow>>;
      columns?: ReturnType<NonNullable<ReturnType<typeof bufferRow>>["columns"]> }[] = [];
    for (let y = first; y <= last; y++) {
      const line = bufferRow(buffer, y, cols, cell);
      if (!line || text.length + line.text.length > 4096) return [];
      segments.push({ start: text.length, y, row: line });
      text += line.text;
    }
    const position = (offset: number, end = false) => {
      let index = segments.length - 1;
      while (segments[index].start > offset) index--;
      const segment = segments[index];
      const columns = segment.columns ??= segment.row.columns();
      return { x: (end ? columns.ends : columns.starts)[offset - segment.start] + 1, y: segment.y + 1 };
    };
    const links: { target: Target; range: IBufferRange; text: string }[] = [];
    for (const match of text.matchAll(/[^\s<>"'`|]+/gu)) {
      const raw = match[0], index = match.index;
      if ((!index && left) || (index + raw.length === text.length && right)) continue;
      const word = raw.replace(/^[([{]+/, "");
      const isWeb = /^https?:\/\//i.test(word);
      const clean = trailingPunctuation(word);
      const token = isWeb ? clean : clean.replace(/(\d):$/, "$1");
      const start = index + raw.indexOf(token);
      const url = isWeb ? webLink(token) : undefined;
      const file = !isWeb && /[./:]|^[\p{L}\p{N}_-]+$/u.test(token)
        ? terminalFile(token, room.path) : undefined;
      if (!url && !file) continue;
      const range = { start: position(start), end: position(start + token.length - 1, true) };
      if (range.start.y <= row + 1 && range.end.y >= row + 1) links.push({
        target: url ? { url } : { file: file! }, text: token, range,
      });
      if (links.length === 48) break;
    }
    return links;
  }

  private point(event: MouseEvent, pointed: Pointed, room: Room) {
    this.clearPointer();
    if (!event.isTrusted || event.buttons) return;
    this.pointed = pointed;
    this.preview.classList.toggle("above", event.clientY > this.preview.parentElement!.getBoundingClientRect().top + 85);
    // The public OSC callback gives us the destination, but no API to reread it.
    // A redraw may replace it while xterm still has the same hovered range cached.
    pointed.writes = pointed.terminal.onWriteParsed(() => {
      if (!pointed.link || !pointed.current()) this.clearPointer();
    });
    if ("url" in pointed.target) {
      this.show(pointed.target.url);
    } else {
      const file = pointed.target.file;
      this.timer = window.setTimeout(() => {
        if (this.pointed !== pointed || !pointed.visible() || this.busy) return;
        pointed.checked = this.check(room, file, () => this.pointed === pointed && pointed.current(), false);
        void pointed.checked.then((valid) => {
          if (valid && this.pointed === pointed && pointed.visible()) this.show(label(file));
        });
      }, 200);
    }
  }

  private show(destination: string) {
    this.preview.querySelector("bdi")!.textContent = destination;
    this.preview.hidden = false;
    if (this.pointed?.link?.decorations) {
      this.pointed.link.decorations.underline = true;
      this.pointed.link.decorations.pointerCursor = true;
    }
  }

  private clearPointer() {
    clearTimeout(this.timer);
    const decorations = this.pointed?.link?.decorations;
    if (decorations) decorations.underline = decorations.pointerCursor = false;
    this.pointed?.writes?.dispose();
    this.pointed = undefined;
    this.preview.hidden = true;
  }

  private async check(room: Room, file: TerminalFile, current: () => boolean, requested: boolean) {
    // Wait only for a deliberate request. Hover cannot queue a chain of filesystem reads.
    while (this.busy && requested) await this.busy;
    if (!current() || this.busy) return false;
    const { path } = file;
    const args = { worktreeId: room.id, path };
    const pending = invoke(raster.test(path) ? "editor_image" : "editor_version", args).then(() => true, () => false);
    this.busy = pending;
    const valid = await pending;
    this.busy = undefined;
    return valid && current();
  }

  private activate(event: MouseEvent, terminal: Terminal, target: Target, room: Room, link?: ILink) {
    const pointed = this.pointed;
    if (!event.isTrusted || event.button !== 0 || !primaryShortcut(event) || event.altKey || event.shiftKey
      || terminal.hasSelection() || pointed?.terminal !== terminal || pointed?.link !== link || !pointed.visible()) return;
    if ("url" in target) {
      if (!("url" in pointed.target) || pointed.target.url !== target.url || this.preview.hidden) return;
      // Make the entire destination available before opening if it will not fit in the preview.
      if (this.preview.scrollHeight > this.preview.clientHeight) {
        this.confirm.querySelector("bdi")!.textContent = target.url;
        openModal(this.confirm);
        this.confirm.addEventListener("close", () => {
          if (this.confirm.returnValue === "open" && pointed.current()) this.openWeb(target.url, pointed);
        }, { once: true });
        this.confirm.returnValue = "";
      } else {
        this.openWeb(target.url, pointed);
      }
    } else if (!pointed.opening) {
      pointed.opening = true;
      clearTimeout(this.timer);
      const current = () => this.pointed === pointed && pointed.visible();
      pointed.checked ??= this.check(room, target.file, current, true);
      void pointed.checked.then(async (valid) => {
        if (valid && current()) await this.open(room, target.file, current);
      }).catch(() => {
        if (current()) this.show(t.terminalPathUnavailable);
      }).finally(() => { pointed.opening = false; });
    }
  }

  private openWeb(url: string, pointed: Pointed) {
    void invoke("editor_web_link", { url }).catch(() => {
      if (this.pointed === pointed && pointed.current()) this.show(t.editorLinkFailed);
    });
  }
}

function label(file: TerminalFile) {
  return file.path + (file.line ? ":" + file.line : "") + (file.column ? ":" + file.column : "");
}
