interface SearchOptions {
  query: string;
  matchCase: boolean;
  wholeWord: boolean;
}

export interface FileMatches {
  source: string;
  // Pairs of CodeMirror positions, in document order.
  ranges: number[];
  matchedLength: number;
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const batch = 1024;
const sliceMs = 6;
const utf8 = new TextEncoder();
const word = "[\\p{L}\\p{M}\\p{N}\\p{Pc}]";

interface NormalizedRange { from: number; to: number; original: number; delta: number }

// Record differences only where canonical composition changes a grapheme. A match
// can replace the entire grapheme there, but cannot split its original spelling.
async function normalizationMap(source: string, signal: AbortSignal) {
  const changed: NormalizedRange[] = [];
  let delta = 0;
  let visited = 0;
  let deadline = performance.now() + sliceMs;
  for (const { segment, index } of new Intl.Segmenter().segment(source)) {
    const normalized = segment.normalize();
    if (normalized !== segment) {
      const from = index - delta;
      delta += segment.length - normalized.length;
      changed.push({ from, to: from + normalized.length, original: index, delta });
    }
    if (++visited % batch === 0 && performance.now() >= deadline) {
      await nextTask();
      if (signal.aborted) return changed;
      deadline = performance.now() + sliceMs;
    }
  }
  return changed;
}

export async function findFileMatches(source: string, options: SearchOptions, signal: AbortSignal): Promise<FileMatches> {
  const query = options.query.normalize();
  const ranges: number[] = [];
  let matchedLength = 0;
  if (!query || !source) return { source, ranges, matchedLength };

  // CodeMirror positions count UTF-16 code units. RegExp indices use the same
  // units even with Unicode matching enabled. Escape every metacharacter.
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(options.wholeWord ? `(?<!${word})${literal}(?!${word})` : literal,
    options.matchCase ? "gu" : "giu");
  const normalized = source.normalize();
  const changed = normalized === source ? [] : await normalizationMap(source, signal);
  let mapping = 0;
  const originalOffset = (offset: number) => {
    while (mapping < changed.length && changed[mapping].to <= offset) mapping++;
    const next = changed[mapping];
    if (next && offset >= next.from) return offset === next.from ? next.original : undefined;
    return offset + (changed[mapping - 1]?.delta ?? 0);
  };

  let visited = 0;
  let deadline = performance.now() + sliceMs;
  let match: RegExpExecArray | null;
  while (!signal.aborted && (match = pattern.exec(normalized))) {
    const from = originalOffset(match.index);
    const to = originalOffset(pattern.lastIndex);
    if (from !== undefined && to !== undefined) {
      ranges.push(from, to);
      matchedLength += to - from;
    }
    if (++visited % batch === 0 && performance.now() >= deadline) {
      await nextTask();
      deadline = performance.now() + sliceMs;
    }
  }
  return { source, ranges, matchedLength };
}

export function matchAtOrAfter(ranges: readonly number[], position: number) {
  let from = 0, to = ranges.length / 2;
  while (from < to) {
    const mid = (from + to) >>> 1;
    if (ranges[mid * 2] < position) from = mid + 1;
    else to = mid;
  }
  return from * 2;
}

export async function prepareFileReplacement(matches: FileMatches, only: number | null,
  replacement: string, separator: string, limit: number, signal: AbortSignal) {
  const { source, ranges, matchedLength } = matches;
  if (!ranges.length || signal.aborted) return;
  const first = only ?? 0;
  const last = only ?? ranges.length - 2;
  const from = ranges[first], to = ranges[last + 1];
  const total = (last - first) / 2 + 1;
  const removed = only === null ? matchedLength : to - from;
  if (source.length - removed + replacement.length * total > limit) return "fileTooLarge" as const;

  const parts: string[] = [];
  let cursor = from;
  let count = 0;
  let deadline = performance.now() + sliceMs;
  for (let index = first; index <= last; index += 2) {
    const start = ranges[index], end = ranges[index + 1];
    if (cursor < start) parts.push(source.slice(cursor, start));
    if (replacement.length !== end - start || !source.startsWith(replacement, start)) count++;
    parts.push(replacement);
    cursor = end;
    if ((index - first + 2) % (batch * 2) === 0 && performance.now() >= deadline) {
      await nextTask();
      if (signal.aborted) return;
      deadline = performance.now() + sliceMs;
    }
  }
  const insert = parts.join("");
  const result = source.slice(0, from) + insert + source.slice(to);
  const serialized = separator === "\n" ? result : result.replaceAll("\n", separator);
  if (utf8.encode(serialized).length > limit) return "fileTooLarge" as const;
  return { from, to, insert, count };
}
