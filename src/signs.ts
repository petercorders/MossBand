export interface SignBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Sign {
  box: SignBox;
  priority: number;
  lift: number;
  shown: boolean;
  canLift: boolean;
  below?: boolean;
}

const edge = 3;
const gutter = 4;

function touches(a: SignBox, b: SignBox, gap: number) {
  return a.left < b.right + gap && a.right + gap > b.left && a.top < b.bottom + gap && a.bottom + gap > b.top;
}

export function compactNames(names: string[]) {
  const ordered = [...new Set(names)].sort();
  const labels = new Map<string, string>();
  const abbreviations = new Map<string, number[]>();
  const segments = new Intl.Segmenter();
  const parts = ordered.map((name) => [...segments.segment(name)].map(({ segment }) => segment));
  const shared = (a: string[], b: string[] = []) => {
    let n = 0;
    while (n < a.length && a[n] === b[n]) n++;
    return n;
  };
  for (const [i, name] of ordered.entries()) {
    const letters = parts[i];
    const prefix = Math.max(shared(letters, parts[i - 1]), shared(letters, parts[i + 1]));
    if (letters.length <= 16 || prefix < 6 || prefix === letters.length) continue;
    let start = Math.max(1, prefix - 3);
    for (let at = prefix - 1; at >= start; at--) {
      if (/[\s/_.-]/u.test(letters[at])) { start = at + 1; break; }
    }
    labels.set(name, `…${letters.slice(start).join("")}`);
    const beginning = letters.slice(start, start + 6).join("");
    const similar = abbreviations.get(beginning) ?? [];
    similar.push(i);
    abbreviations.set(beginning, similar);
  }
  for (const group of abbreviations.values()) {
    if (group.length < 2) continue;
    for (const [at, index] of group.entries()) {
      const letters = parts[index];
      const prefix = Math.max(shared(letters, parts[group[at - 1]]), shared(letters, parts[group[at + 1]]));
      const cut = Math.max(0, prefix - 2);
      const start = letters.slice(cut, Math.max(4, prefix + 1)).join("");
      const name = ordered[index];
      labels.set(name, `${cut ? "…" : ""}${start}${labels.get(name)}`);
    }
  }
  return labels;
}

export function namePreviewBox(anchor: SignBox, width: number, height: number, bounds: { width: number; height: number }, reserved: SignBox[]) {
  const left = Math.max(edge, Math.min((anchor.left + anchor.right - width) / 2, bounds.width - width - edge));
  const clampTop = Math.max(edge, Math.min(anchor.top, bounds.height - height - edge));
  const choices = [
    [left, anchor.top - height - 8], [left, anchor.bottom + 8],
    [anchor.right + 8, clampTop], [anchor.left - width - 8, clampTop],
  ];
  for (const [x, y] of choices) {
    const box = { left: x, top: y, right: x + width, bottom: y + height };
    if (box.left >= edge && box.top >= edge && box.right <= bounds.width - edge && box.bottom <= bounds.height - edge &&
        !reserved.some((other) => touches(box, other, gutter))) return box;
  }
}

// Signs only compete with the other anchors in this view. A sign can keep its lane, move one line
// away from its resident, or give way. Walkers keep their sign next to them.
export function fitSigns<T extends Sign>(signs: T[], { width, height }: { width: number; height: number }, bubble?: SignBox, preview?: SignBox) {
  const occupied: SignBox[] = [];
  if (bubble) occupied.push(bubble);
  if (preview) occupied.push(preview);
  const result = new Map<T, number>();
  for (const sign of signs.sort((a, b) => b.priority - a.priority)) {
    const { box } = sign;
    const raise = (box.bottom - box.top + gutter) * (sign.below ? -1 : 1);
    const choices = sign.canLift ? sign.lift ? [raise, 0] : [0, raise] : [0];
    // A moving neighbor must clear a little extra space before a hidden label comes back.
    const gap = sign.shown ? gutter : 2 * gutter;
    for (const lift of choices) {
      const placed = { ...box, top: box.top - lift, bottom: box.bottom - lift };
      if (placed.left < edge || placed.right > width - edge || placed.top < edge || placed.bottom > height - edge ||
          occupied.some((other) => touches(placed, other, gap))) continue;
      occupied.push(placed);
      result.set(sign, lift);
      break;
    }
  }
  return result;
}
