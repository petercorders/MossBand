// The processor time of each session and each agent outside, with everything each one started, as
// src-tauri/src/load.rs reads it. Rust keeps no earlier reading: the difference is made here.
export interface Load {
  // Milliseconds on a clock that only goes forward, from an arbitrary moment.
  at: number;
  // Milliseconds of processor time by session key, and by the id of an agent outside.
  sessions: Record<string, number>;
  outside: Record<string, number>;
}

// Cores in use between two readings, 1 for one core busy.
export type Cores = Pick<Load, "sessions" | "outside">;

export function cores(before: Load | undefined, after: Load): Cores {
  const passed = before ? after.at - before.at : 0;
  const between = (earlier: Record<string, number>, later: Record<string, number>) =>
    Object.fromEntries(Object.entries(later)
      .filter(([key]) => Object.hasOwn(earlier, key))
      // A process that leaves a tree takes its time with it, which is no work done.
      .map(([key, time]) => [key, Math.max(0, time - earlier[key]) / passed]));
  return before && passed > 0
    ? { sessions: between(before.sessions, after.sessions), outside: between(before.outside, after.outside) }
    : { sessions: {}, outside: {} };
}
