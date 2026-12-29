import type { IBuffer, IBufferCell, Terminal } from "@xterm/xterm";

export function bufferRow(buffer: IBuffer, row: number, cols: number, cell: IBufferCell) {
  const line = buffer.getLine(row);
  if (!line) return;
  const next = buffer.getLine(row + 1);
  const wrapped = !!next?.isWrapped;
  // A wide glyph at the start of the next row may have left a padding cell here.
  const pad = wrapped && next.getCell(0, cell)?.getWidth() === 2
    && !line.getCell(cols - 1, cell)?.getChars();
  const end = cols - Number(pad);
  const raw = line.translateToString(!wrapped, 0, end);
  // xterm can store an arbitrarily long sequence of combining marks in one cell.
  // Keep processing bounded and do not interpret a fragment of that cell as a link.
  const compact = raw.length > Math.max(4096, cols * 16);
  const chars = (value?: IBufferCell) => {
    const text = value?.getChars() || " ";
    return compact && text.length > 16 ? "\ufffd" : text;
  };
  let text = raw;
  if (compact) {
    text = "";
    for (let x = 0; x < end;) {
      const value = line.getCell(x, cell);
      text += chars(value);
      x += value?.getWidth() || 1;
    }
    if (!wrapped) text = text.trimEnd();
  }
  return {
    text,
    columns() {
      const starts: number[] = [], ends: number[] = [];
      for (let x = 0, index = 0; x < end && index < text.length;) {
        const value = line.getCell(x, cell);
        const width = value?.getWidth() || 1;
        const length = chars(value).length;
        for (let i = 0; i < length; i++, index++) {
          starts[index] = x;
          ends[index] = x + width - 1;
        }
        x += width;
      }
      return { starts, ends };
    },
  };
}


export function selectedTerminalText(terminal: Terminal, limit: number) {
  const selection = terminal.getSelectionPosition();
  if (!selection) return "";
  const cells = (selection.end.y - selection.start.y) * terminal.cols + selection.end.x - selection.start.x;
  if (cells > limit) return "";
  const text = terminal.getSelection();
  return text.length <= limit ? text : "";
}
