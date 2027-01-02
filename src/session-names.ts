// The names the person gave to session tabs. Tabs come back after a restart, so the names do too.
const storageKey = "mossband-session-names";
let names: Map<string, string> | undefined;

function all() {
  if (names) return names;
  names = new Map();
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
    for (const [key, name] of Object.entries(saved ?? {})) if (typeof name === "string") names.set(key, name);
  } catch { /* Start without names. */ }
  return names;
}

function store() {
  try { localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(all()))); } catch { /* Window only. */ }
}

export function sessionName(key: string) {
  return all().get(key);
}

// An empty name goes back to the automatic one.
export function setSessionName(key: string, value: string) {
  const name = [...value.replace(/[\r\n\u2028\u2029]+/g, " ").trim()].slice(0, 40).join("").trim();
  if (name) all().set(key, name);
  else if (!all().delete(key)) return;
  store();
}

// A worktree made again at the same place has the same ID.
export function forgetPlaceNames(id: string) {
  for (const key of all().keys()) if (key === id || key.startsWith(`${id}.`)) all().delete(key);
  store();
}
