import type { SignBox } from "./signs";

// Where the card about a resident goes: beside whoever it points at, inside the forest, and not over the
// user's own resident.
export type Side = "above" | "below" | "left" | "right";
export interface CardPlace { side: Side; left: number; top: number; tail: number }

export const edge = 8;
export const tailLength = 10;
// The tail stays clear of the round corners.
const corner = 22;
// Narrower than this the card would rather cover somebody than become hard to read.
const readable = 200;

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
const overlap = (a: SignBox, b: SignBox) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

export function placeCard({ anchor, x, card, bounds, keep, sides, before }: {
  // Whoever the card is about, and where the tail points above and below them.
  anchor: SignBox; x: number;
  card: { width: number; height: number };
  bounds: { width: number; bottom: number };
  keep?: SignBox;
  // From the best to the worst.
  sides: Side[];
  // Where the card was a moment ago. It stays there while it can, whatever the resident does.
  before?: CardPlace;
}): CardPlace {
  const y = (anchor.top + anchor.bottom) / 2;
  let best: CardPlace | undefined;
  let least = Infinity;
  for (const side of before ? [before.side, ...sides] : sides) {
    const over = side === "above" || side === "below";
    const [length, depth, room, high, target] = over
      ? [card.width, card.height, bounds.width, bounds.bottom, x] : [card.height, card.width, bounds.bottom, bounds.width, y];
    const next = side === "above" ? anchor.top - tailLength - depth : side === "below" ? anchor.bottom + tailLength
      : side === "left" ? anchor.left - tailLength - depth : anchor.right + tailLength;
    const across = Math.max(edge, Math.min(next, high - depth - edge));
    const last = Math.max(edge, room - length - edge);
    // Of a target at the very edge the tail is in the corner.
    const from = clamp(target - length + corner, edge, last);
    const to = clamp(target - corner, edge, last);
    const wanted = before?.side === side ? over ? before.left : before.top : target - length / 2;
    const [near, far] = keep ? over ? [keep.left, keep.right] : [keep.top, keep.bottom] : [];
    const places = near === undefined ? [wanted] : [wanted, near - length, far!];
    for (const along of places.map((at) => clamp(at, from, to)).sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))) {
      const [left, top] = over ? [along, across] : [across, along];
      const covered = Math.abs(across - next) * length +
        (keep ? overlap({ left, top, right: left + card.width, bottom: top + card.height }, keep) : 0);
      if (covered >= least) continue;
      least = covered;
      best = { side, left, top, tail: target - along };
    }
  }
  return best!;
}

// How wide the card may be in a forest too low to have it above or below: as wide as the side with more
// room, without the user's own resident if that leaves enough of it.
export function widthBeside(anchor: SignBox, width: number, keep?: SignBox) {
  const left = anchor.left - tailLength - edge;
  const right = width - anchor.right - tailLength - edge;
  if (!keep) return Math.max(left, right);
  const free = Math.max(
    keep.left < anchor.left ? anchor.left - tailLength - Math.max(edge, keep.right) : left,
    keep.right > anchor.right ? Math.min(width - edge, keep.left) - anchor.right - tailLength : right);
  return free >= readable ? free : Math.max(left, right);
}
