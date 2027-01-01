import type { Agent } from "./model.ts";

// Codex or Claude Code that another app started, as src-tauri/src/outside.rs lists them. Only that it
// runs is known, never what it does.
export interface OutsideAgent {
  // Another process gets another one, also with the same process number.
  id: string;
  agent: Agent;
  folder: string;
  // Milliseconds since 1970.
  started: number;
}

interface Place { id: string; path: string }

export interface OutsideGroup<P extends Place> {
  key: string;
  place?: P;
  agents: { agent: OutsideAgent; number: number }[];
}

// A path of Windows starts with its drive or with two backslashes. Elsewhere a backslash is a
// character of a name like any other.
const separator = (path: string) => /^(?:[A-Za-z]:\\|\\\\)/.test(path) ? "\\" : "/";

const inside = (folder: string, path: string) =>
  folder === path || folder.startsWith(path.endsWith(separator(path)) ? path : path + separator(path));

export function folderName(folder: string) {
  return folder.split(separator(folder)).filter(Boolean).at(-1) ?? folder;
}

// The folder with the one around it, which is enough to tell where it is.
export function shortFolder(folder: string) {
  return folder.split(separator(folder)).filter(Boolean).slice(-2).join(separator(folder)) || folder;
}

// Tells apart who works in the same place. A number stays with its agent when others leave.
export class OutsideNumbers {
  private numbers = new Map<string, { key: string; number: number }>();

  group<P extends Place>(agents: OutsideAgent[], places: P[]): OutsideGroup<P>[] {
    const groups = new Map<string, OutsideGroup<P>>();
    for (const agent of agents) {
      // A worktree can be inside the folder of another one.
      const place = places.filter(({ path }) => inside(agent.folder, path))
        .reduce<P | undefined>((best, one) => best && best.path.length >= one.path.length ? best : one, undefined);
      const key = place?.id ?? agent.folder;
      let group = groups.get(key);
      if (!group) groups.set(key, group = { key, place, agents: [] });
      group.agents.push({ agent, number: 0 });
    }
    const next: typeof this.numbers = new Map();
    for (const { key, agents } of groups.values()) {
      const taken = new Set<number>();
      for (const entry of agents) {
        const known = this.numbers.get(entry.agent.id);
        if (known?.key === key) taken.add(entry.number = known.number);
      }
      for (const entry of agents) {
        for (let number = 1; !entry.number; number++) if (!taken.has(number)) taken.add(entry.number = number);
        next.set(entry.agent.id, { key, number: entry.number });
      }
    }
    this.numbers = next;
    return [...groups.values()];
  }
}

// Asks one question at a time, and none while the window is hidden.
export class OutsideWatch {
  agents: OutsideAgent[] = [];
  private asking = false;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly ask: () => Promise<OutsideAgent[] | null>;
  private readonly changed: () => void;
  private readonly paused: () => boolean;
  private readonly interval: number;

  constructor(ask: () => Promise<OutsideAgent[] | null>, changed: () => void, paused: () => boolean, interval = 5000) {
    this.ask = ask;
    this.changed = changed;
    this.paused = paused;
    this.interval = interval;
  }

  // What is on its way was asked before this, so its answer may be old and is not shown.
  refresh() {
    clearTimeout(this.timer);
    if (this.paused()) return;
    if (this.asking) this.again = true;
    else void this.poll();
  }

  private async poll() {
    this.asking = true;
    let answer: OutsideAgent[] | null | undefined;
    do {
      this.again = false;
      answer = await this.ask().catch(() => undefined);
    } while (this.again && !this.paused());
    const old = this.again;
    this.asking = this.again = false;
    if (!old && Array.isArray(answer) && JSON.stringify(answer) !== JSON.stringify(this.agents)) {
      this.agents = answer;
      this.changed();
    }
    clearTimeout(this.timer);
    // The window asks again when it is seen.
    if (!this.paused()) this.timer = setTimeout(() => this.refresh(), this.interval);
  }
}
