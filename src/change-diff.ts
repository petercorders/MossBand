import type { PatchRow } from "./changes-notes";

// Even entries are unchanged text and odd entries are marked. Align whole
// tokens so that separate edits don't mark the unchanged words between them.
function differences(a: string[], b: string[]) {
  const width = b.length + 1;
  const lengths = new Uint8Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; --i) for (let j = b.length - 1; j >= 0; --j) {
    const k = i * width + j;
    lengths[k] = a[i] === b[j] ? lengths[k + width + 1] + 1 : Math.max(lengths[k + width], lengths[k + 1]);
  }
  const left = [""], right = [""];
  const append = (parts: string[], text: string, changed: boolean) => {
    if (changed === (parts.length % 2 === 1)) parts.push("");
    parts[parts.length - 1] += text;
  };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    const k = i * width + j;
    if (a[i] === b[j]) {
      append(left, a[i++], false);
      append(right, b[j++], false);
    } else if (j === b.length || i < a.length && lengths[k + width] >= lengths[k + 1]) {
      append(left, a[i++], true);
    } else append(right, b[j++], true);
  }
  return [left, right];
}

type Pair = [number] | [number | undefined, number | undefined];

export function compareRows(rows: PatchRow[]) {
  const pairs: Pair[] = [];
  const starts: number[] = [];
  const words = new Map<number, string[]>();
  const tokens = (s: string) => s.match(/[\p{L}\p{M}\p{N}_]+|[ \t]+|\S\p{M}*|\s/gu) ?? [];
  let budget = 200_000;
  const highlight = (old: number, next: number) => {
    const a = rows[old].line!.text, b = rows[next].line!.text;
    if (a === b || words.size >= 256 || a.length > 512 || b.length > 512) return;
    const left = tokens(a), right = tokens(b);
    const cost = (left.length + 1) * (right.length + 1);
    if (left.length > 96 || right.length > 96 || cost > budget) return;
    budget -= cost;
    const [before, after] = differences(left, right);
    words.set(old, before);
    words.set(next, after);
  };
  const changed = (i: number) => rows[i]?.line && rows[i].raw[0] !== " ";
  const diagnostic = (i: number) => rows[i]?.raw.startsWith("\\");
  for (let i = 0; i < rows.length;) {
    if (!changed(i)) {
      pairs.push(rows[i].line ? [i, i] : [i]);
      i++;
      continue;
    }
    starts.push(i);
    const removed: number[] = [], added: number[] = [];
    while (changed(i)) {
      (rows[i].raw[0] === "-" ? removed : added).push(i++);
      if (diagnostic(i)) i++;
    }
    for (let j = 0; j < Math.max(removed.length, added.length); j++) {
      const old = removed[j], next = added[j];
      pairs.push([old, next]);
      if (old !== undefined && next !== undefined) highlight(old, next);
      const oldNote = old !== undefined && diagnostic(old + 1) ? old + 1 : undefined;
      const nextNote = next !== undefined && diagnostic(next + 1) ? next + 1 : undefined;
      if (oldNote !== undefined || nextNote !== undefined) pairs.push([oldNote, nextNote]);
    }
  }
  return { pairs, starts, words };
}
