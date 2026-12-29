import type { IBuffer, IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { bufferRow, selectedTerminalText } from "./terminal-buffer";
import { t } from "./text";

type Matches = {
  buffer: IBuffer;
  cols: number;
  anchor?: IMarker;
  anchorRow: number;
  cells: number[];
  index: number;
};

function marker(terminal: Terminal, row: number) {
  const buffer = terminal.buffer.active;
  return terminal.registerMarker(row - buffer.baseY - buffer.cursorY);
}

function shift(scan: Matches) {
  return ((scan.anchor?.line ?? scan.anchorRow) - scan.anchorRow) * scan.cols;
}

export class TerminalFind {
  private readonly bar = document.querySelector<HTMLElement>("#terminal-find")!;
  private readonly input = this.bar.querySelector<HTMLInputElement>("input[type=search]")!;
  private readonly matchCase = this.bar.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  private readonly count = this.bar.querySelector<HTMLElement>("[role=status]")!;
  private readonly prev = this.bar.querySelector<HTMLButtonElement>("#terminal-find-prev")!;
  private readonly next = this.bar.querySelector<HTMLButtonElement>("#terminal-find-next")!;
  private terminal?: Terminal;
  private origin?: { buffer: IBuffer; bottom: boolean; row: IMarker };
  private listeners: IDisposable[] = [];
  private highlights: IDisposable[] = [];
  private found?: Matches;
  private scanning?: Matches;
  private timer?: number;
  private slice?: number;
  private composing = false;
  private followFrom?: IMarker;

  constructor() {
    this.input.addEventListener("compositionstart", () => { this.composing = true; });
    this.input.addEventListener("compositionend", () => {
      this.composing = false;
      this.start();
    });
    this.input.addEventListener("input", () => { if (!this.composing) this.start(); });
    this.matchCase.addEventListener("change", () => {
      this.matchCase.focus({ preventScroll: true });
      this.start();
    });
    for (const [button, direction] of [[this.prev, -1], [this.next, 1]] as const) {
      button.addEventListener("click", () => {
        // WebKit does not focus buttons on click. Escape should still reach the find bar.
        button.focus({ preventScroll: true });
        this.move(direction);
      });
    }
    this.bar.querySelector("#terminal-find-close")!.addEventListener("click", () => this.close(true));
    this.bar.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229 || this.composing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.close(true);
      } else if (event.target === this.input && event.key === "Enter") {
        event.preventDefault();
        this.move(event.shiftKey ? -1 : 1);
      }
    });
  }

  open(terminal: Terminal) {
    const restart = this.terminal !== terminal;
    if (restart) {
      this.close();
      this.terminal = terminal;
      const buffer = terminal.buffer.active;
      this.origin = { buffer, bottom: buffer.viewportY === buffer.baseY, row: marker(terminal, buffer.viewportY) };
      this.listeners = [
        terminal.onWriteParsed(() => {
          const { baseY, viewportY } = terminal.buffer.active;
          const pinned = this.followFrom;
          if (pinned && pinned.line < baseY) {
            if (!pinned.isDisposed && viewportY === baseY) terminal.scrollToLine(pinned.line);
            pinned.dispose();
            this.followFrom = undefined;
          }
          // A continuous stream gets the same work as with Find closed, apart from this timer.
          // Refresh the snapshot when the stream pauses, without revealing a different match.
          if (this.input.value) {
            clearTimeout(this.timer);
            this.timer = window.setTimeout(() => this.start(true), 250);
          }
        }),
        terminal.onResize(() => this.reflow()),
        terminal.buffer.onBufferChange(() => this.reflow()),
      ];
      this.bar.hidden = false;
    }
    const selected = restart || document.activeElement === terminal.textarea ? selectedTerminalText(terminal, 256) : "";
    if (selected && !/[\r\n]/.test(selected)) this.input.value = selected;
    if (restart || selected) this.start();
    this.input.focus({ preventScroll: true });
    this.input.select();
  }

  close(focus = false) {
    const terminal = this.terminal;
    const origin = this.origin;
    if (!terminal || !origin) return;
    clearTimeout(this.timer);
    this.cancelScan();
    this.clearHighlights();
    this.found?.anchor?.dispose();
    this.found = undefined;
    this.followFrom?.dispose();
    this.followFrom = undefined;
    for (const listener of this.listeners) listener.dispose();
    this.listeners = [];
    this.bar.hidden = true;
    this.terminal = this.origin = undefined;
    this.composing = false;
    if (terminal.buffer.active === origin.buffer) {
      if (origin.bottom) terminal.scrollToBottom();
      else terminal.scrollToLine(Math.max(0, origin.row.line));
    }
    origin.row.dispose();
    if (focus) terminal.focus();
  }

  reset() {
    this.close();
    this.input.value = "";
    this.matchCase.checked = false;
  }

  render() {
    const scan = this.found;
    const length = (scan?.cells.length ?? 0) / 2;
    this.prev.setAttribute("aria-disabled", String(!length));
    this.next.setAttribute("aria-disabled", String(!length));
    const message = !this.input.value ? "" : this.scanning && !scan ? t.terminalFinding
      : scan && length ? (scan.index < 0 ? t.editorSearchMatches(length) : t.editorSearchPosition(scan.index / 2 + 1, length))
      : t.editorSearchMatches(0);
    if (this.count.textContent !== message) this.count.textContent = message;
  }

  private reflow() {
    this.followFrom?.dispose();
    this.followFrom = undefined;
    this.clearHighlights();
    this.start(true);
  }

  private cancelScan() {
    clearTimeout(this.slice);
    this.scanning?.anchor?.dispose();
    this.scanning = undefined;
  }

  private clearHighlights() {
    for (const highlight of this.highlights) highlight.dispose();
    this.highlights = [];
  }

  private start(refresh = false) {
    const terminal = this.terminal;
    if (!terminal || this.composing) return;
    this.cancelScan();
    if (!refresh) {
      this.followFrom?.dispose();
      this.followFrom = undefined;
      this.clearHighlights();
      this.found?.anchor?.dispose();
      this.found = undefined;
    }
    const query = this.input.value;
    if (!query) return this.render();

    const buffer = terminal.buffer.active, cols = terminal.cols;
    const anchorRow = buffer.length - 1;
    const scan: Matches = {
      buffer, cols, anchor: marker(terminal, anchorRow), anchorRow, cells: [], index: -2,
    };
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), this.matchCase.checked ? "gu" : "giu");
    const cell = buffer.getNullCell();
    let row = 0, tail = "", tailCells: number[] = [];
    this.scanning = scan;
    this.render();

    const read = () => {
      if (scan.anchor?.isDisposed) {
        this.cancelScan();
        this.render();
        return;
      }
      const deadline = performance.now() + 3;
      const moved = shift(scan) / cols;
      if (row + moved < 0) {
        row = -moved;
        tail = "";
        tailCells = [];
      }
      do {
        const y = row + moved;
        const line = bufferRow(buffer, y, cols, cell);
        if (!line) break;
        const text = tail + line.text;
        let columns: ReturnType<typeof line.columns> | undefined;
        pattern.lastIndex = 0;
        let consumed = 0;
        for (let match; (match = pattern.exec(text));) {
          columns ??= line.columns();
          const start = match.index < tail.length ? tailCells[match.index] : row * cols + columns.starts[match.index - tail.length];
          const end = row * cols + columns.ends[pattern.lastIndex - tail.length - 1];
          scan.cells.push(start, end);
          consumed = pattern.lastIndex;
        }
        if (query.length > 1 && buffer.getLine(y + 1)?.isWrapped) {
          const from = Math.max(consumed, text.length - query.length + 1);
          columns ??= line.columns();
          tailCells = tailCells.slice(from);
          for (let x = Math.max(0, from - tail.length); x < line.text.length; x++) {
            tailCells.push(row * cols + columns.starts[x]);
          }
          tail = text.slice(from);
        } else {
          tail = "";
          tailCells = [];
        }
        row++;
      } while (row <= anchorRow && performance.now() < deadline);
      if (row <= anchorRow && !scan.anchor?.isDisposed && buffer.getLine(row + moved)) {
        this.slice = window.setTimeout(read, 0);
      } else {
        this.scanning = undefined;
        this.complete(scan, refresh);
      }
    };
    this.slice = window.setTimeout(read, 0);
  }

  private complete(scan: Matches, refresh: boolean) {
    const previous = this.found;
    const moved = shift(scan);
    // Rows may have scrolled out while this scan was yielding.
    const first = scan.cells.findIndex((cell, index) => index % 2 === 0 && cell + moved >= 0);
    if (first) scan.cells.splice(0, first < 0 ? scan.cells.length : first);
    if (previous && previous.buffer === scan.buffer && previous.cols === scan.cols && !previous.anchor?.isDisposed) {
      const selected = previous.cells[previous.index] + shift(previous) - moved;
      // Keep the selected output as it moves with scrollback. If it disappears, leave the viewport alone.
      scan.index = scan.cells.findIndex((cell, index) => index % 2 === 0 && cell === selected);
    } else if (scan.cells.length) {
      const top = scan.buffer.viewportY * scan.cols - moved;
      const visibleEnd = top + this.terminal!.rows * scan.cols;
      scan.index = scan.cells.findIndex((cell, index) => index % 2 === 0 && cell >= top && (!refresh || cell < visibleEnd));
      if (!refresh && scan.index < 0) scan.index = scan.cells.length - 2;
    }
    previous?.anchor?.dispose();
    this.found = scan;
    this.show(!refresh);
  }

  private move(by: number) {
    const scan = this.found;
    if (!scan?.cells.length || scan.anchor?.isDisposed || scan.cols !== this.terminal?.cols) return;
    const offset = shift(scan);
    const first = scan.cells.findIndex((cell, index) => index % 2 === 0 && cell + offset >= 0);
    if (first < 0) return;
    const next = scan.index < first ? (by > 0 ? first : scan.cells.length - 2) : scan.index + by * 2;
    scan.index = next < first ? scan.cells.length - 2 : next >= scan.cells.length ? first : next;
    this.show(true);
  }

  private show(reveal: boolean) {
    const terminal = this.terminal!;
    const scan = this.found!;
    this.clearHighlights();
    this.render();
    if (scan.index < 0 || scan.anchor?.isDisposed || terminal.buffer.active !== scan.buffer) return;
    const offset = shift(scan);
    const first = scan.cells[scan.index] + offset, last = scan.cells[scan.index + 1] + offset;
    if (first < 0) return;
    const row = Math.floor(first / scan.cols), end = Math.floor(last / scan.cols);
    if (reveal) {
      terminal.scrollToLine(Math.max(0, row - Math.floor(terminal.rows / 2)));
      this.followFrom?.dispose();
      this.followFrom = scan.buffer.viewportY === scan.buffer.baseY ? marker(terminal, scan.buffer.viewportY) : undefined;
    }
    for (let y = row; y <= end; y++) {
      const start = y === row ? first % scan.cols : 0;
      const finish = y === end ? last % scan.cols + 1 : scan.cols;
      const at = marker(terminal, y);
      const decoration = terminal.registerDecoration({
        marker: at, x: start, width: finish - start, layer: "top", backgroundColor: "#f6cf92", foregroundColor: "#15251d",
      });
      this.highlights.push(at);
      if (decoration) this.highlights.push(decoration);
    }
  }
}
