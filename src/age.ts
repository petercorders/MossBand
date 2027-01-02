// How old a session is and how much it has used, and what that makes its resident look like.
const hour = 3_600_000;
// The hours after which a resident looks a step older.
const ageLimits = [4, 24, 72].map((hours) => hours * hour);

export type Age = 0 | 1 | 2 | 3;
// What the body takes its look from.
export type Look = { age: Age; strength?: number };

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

function begin(key: string, now: number) {
  all().set(key, now);
  store();
}

// A new conversation in the tab.
export function beginSession(key: string, now = Date.now()) {
  forgetTokens(key);
  begin(key, now);
}

// A tab that was never seen before begins now.
export function sessionSince(key: string, now = Date.now()) {
  if (!all().has(key)) begin(key, now);
  return all().get(key)!;
}

export function forgetSession(key: string) {
  forgetTokens(key);
  if (all().delete(key)) store();
}

export function forgetPlaceSessions(id: string) {
  const here = (key: string) => key === id || key.startsWith(`${id}.`);
  for (const key of all().keys()) if (here(key)) all().delete(key);
  for (const key of new Set([...used().keys(), ...all().keys()])) if (here(key)) forgetTokens(key);
  store();
}

// The last known number of tokens the conversation in each session tab has used.
const tokensKey = "mossband-session-tokens";
let spent: Map<string, number> | undefined;
// Counts what was forgotten, so that an answer to an earlier question does not bring it back.
let forgotten = 0;
const forgottenAt = new Map<string, number>();

function used() {
  if (spent) return spent;
  spent = new Map();
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(tokensKey) ?? "{}");
    for (const [key, tokens] of Object.entries(saved ?? {})) if (Number.isFinite(tokens)) spent.set(key, tokens as number);
  } catch { /* Nobody is strong yet. */ }
  return spent;
}

function storeTokens() {
  try { localStorage.setItem(tokensKey, JSON.stringify(Object.fromEntries(used()))); } catch { /* Window only. */ }
}

function forgetTokens(key: string) {
  forgottenAt.set(key, ++forgotten);
  if (used().delete(key)) storeTokens();
}

export function sessionTokens(key: string) {
  return used().get(key);
}

// Taken before a question, and given back with its answer.
export function tokenMark() {
  return forgotten;
}

// A session that is not named keeps what is known of it.
export function recordTokens(answer: Record<string, number>, mark: number) {
  let changed = false;
  for (const [key, tokens] of Object.entries(answer)) {
    if ((forgottenAt.get(key) ?? 0) > mark || !Number.isFinite(tokens) || used().get(key) === tokens) continue;
    used().set(key, tokens);
    changed = true;
  }
  if (changed) storeTokens();
  return changed;
}
