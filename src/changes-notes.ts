export type Scope = "pending" | "all";
type Side = " " | "+" | "-";

interface SourceLine {
  old: number | null;
  next: number | null;
  text: string;
}

export interface PatchRow {
  raw: string;
  hunk: number;
  line?: SourceLine;
}

export interface LineAnchor {
  lines: SourceLine[];
  before: SourceLine[];
  after: SourceLine[];
}

export interface NoteTarget {
  path: string;
  previous: string | null;
  scope: Scope;
  base: string | null;
  anchor?: LineAnchor;
}

export interface ChangeNote extends NoteTarget {
  id: string;
  text: string;
  stale?: boolean;
  state: "draft" | "sending" | "sent" | "uncertain";
}

export interface NoteBook {
  notes: ChangeNote[];
  preview?: { signature: string; message: string };
}

export function newNoteId() {
  // WebKit custom schemes can use getRandomValues even when randomUUID is unavailable.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function patchRows(patch: string): PatchRow[] {
  let hunk = -1;
  let old = 0;
  let next = 0;
  return (patch.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((raw) => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      hunk++;
      old = Number(header[1]);
      next = Number(header[2]);
    }
    const side = raw[0] as Side;
    const line = hunk >= 0 && raw.endsWith("\n") && (side === " " || side === "+" || side === "-")
      ? { old: side !== "+" ? old++ : null, next: side !== "-" ? next++ : null, text: raw.slice(1, -1) }
      : undefined;
    return { raw, hunk, line };
  });
}

export function anchorLines(rows: PatchRow[], first: number, last: number): LineAnchor | undefined {
  const start = Math.min(first, last);
  const end = Math.max(first, last);
  const hunk = rows[start]?.hunk;
  if (!rows[start]?.line || !rows[end]?.line || rows[end].hunk !== hunk) return;
  const inHunk = (row: PatchRow) => row.hunk === hunk && row.line ? [row.line] : [];
  return {
    lines: rows.slice(start, end + 1).flatMap(inHunk),
    before: rows.slice(Math.max(0, start - 2), start).flatMap(inHunk),
    after: rows.slice(end + 1, end + 3).flatMap(inHunk),
  };
}

export function lineMatch(rows: PatchRow[], anchor: LineAnchor) {
  const first = anchor.lines[0];
  if (!first) return -1;
  const expected = JSON.stringify(anchor);
  let matched = -1;
  for (const [index, row] of rows.entries()) {
    if (row.line?.old !== first.old || row.line?.next !== first.next || row.line?.text !== first.text) continue;
    let last = index;
    let remaining = anchor.lines.length - 1;
    while (remaining > 0 && rows[last + 1]?.hunk === row.hunk) {
      last++;
      if (rows[last].line) remaining--;
    }
    if (remaining > 0) continue;
    if (JSON.stringify(anchorLines(rows, index, last)) !== expected) continue;
    if (matched >= 0) return -1;
    matched = last;
  }
  return matched;
}

export function plainPrompt(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    (character) => character === "\t" ? "\\t" : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
