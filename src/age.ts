// How old a session is, and what that makes its resident look like.
const hour = 3_600_000;
// The hours after which a resident looks a step older.
const ageLimits = [4, 24, 72].map((hours) => hours * hour);

export type Age = 0 | 1 | 2 | 3;
// What the body takes its look from.
export type Look = { age: Age };

// A clock set back gives a time in the future, which counts as just begun.
export function ageAt(since: number | undefined, now: number) {
  return (since === undefined ? 0 : ageLimits.filter((limit) => now - since >= limit).length) as Age;
}

// When the conversation in each session tab began. Tabs come back after a restart, so this does too.
const storageKey = "mossband-session-ages";
let begun: Map<string, number> | undefined;

function all() {
  if (begun) return begun;
  begun = new Map();
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
    for (const [key, time] of Object.entries(saved ?? {})) if (Number.isFinite(time)) begun.set(key, time as number);
  } catch { /* Everyone starts young. */ }
  return begun;
}

function store() {
  try { localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(all()))); } catch { /* Window only. */ }
}

export function beginSession(key: string, now = Date.now()) {
  all().set(key, now);
  store();
}

// A tab that was never seen before begins now.
export function sessionSince(key: string, now = Date.now()) {
  if (!all().has(key)) beginSession(key, now);
  return all().get(key)!;
}

export function forgetSession(key: string) {
  if (all().delete(key)) store();
}

export function forgetPlaceSessions(id: string) {
  for (const key of all().keys()) if (key === id || key.startsWith(`${id}.`)) all().delete(key);
  store();
}
