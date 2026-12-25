import type { Waiting } from "./activity.ts";

const pause = 600;
const states = ["down", "up", "over"] as const;

// `down` until the wait is ten minutes older, then `up` once, and `over` when it was taken down again.
interface Entry {
  number: number;
  until: number;
  state: typeof states[number];
}

// Waits whose raised hand the user took down. The time is that of the wait itself, as its session
// last told it, so a hand never goes up again for a wait that has not just been confirmed.
export class Lowered {
  private readonly waits: Map<string, Entry>;

  constructor(saved: unknown = []) {
    this.waits = new Map((Array.isArray(saved) ? saved : []).filter((one) => Array.isArray(one) &&
      typeof one[0] === "string" && Number.isSafeInteger(one[1]?.number) && Number.isFinite(one[1]?.until) &&
      states.includes(one[1]?.state)));
  }

  toJSON() {
    return [...this.waits];
  }

  lower(id: string, waiting: Waiting) {
    if (this.has(id, waiting)) return;
    const state = this.returned(id, waiting) ? "over" : "down";
    this.waits.set(id, { number: waiting.number, until: waiting.seconds + pause, state });
  }

  has(id: string, waiting: Waiting) {
    const entry = this.waits.get(id);
    if (entry?.number !== waiting.number) return false;
    // Up stays up, also when the clock is set back.
    if (entry.state === "down" && waiting.seconds >= entry.until) entry.state = "up";
    return entry.state !== "up";
  }

  // Whether the hand went down before and is up again.
  returned(id: string, waiting: Waiting) {
    return !this.has(id, waiting) && this.waits.get(id)?.number === waiting.number;
  }
}
