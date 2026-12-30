import type { Room, SessionState, WaitKind } from "./model.ts";
import { t } from "./text.ts";

// The app receives only one of these names for a PTY session, never the request, a command
// or a path.
export type Report = Exclude<keyof typeof t.activity, "checking" | "failed"> | "none";

// "checking" has no answer yet, "failed" could not be read, and null has no signal source.
export type Activity = Report | null | "checking" | "failed";

export function describeActivity(activity: Activity, state: SessionState) {
  if (state === "exited") return { text: t.sessionEnded, hint: "" };
  const known = state === "running" && activity !== null && Object.hasOwn(t.activity, activity);
  if (known) return { text: t.activity[activity as keyof typeof t.activity], hint: "" };
  return {
    text: t.noActivity,
    hint: state === "running" ? t.trustHook : "",
  };
}

// Only a finished answer or an ended process is a reason to rest. An interrupted, silent or
// unknown turn is not, and neither is a process that could not be checked. Whoever needs the
// user stays at work, also when a question is left after the answer.
export function isResting(state: SessionState, answered: boolean, waiting = false) {
  return state === "exited" || (state === "running" && answered && !waiting);
}

export interface Waiting {
  // Belongs to this one wait of this one session. Every later wait has a greater one.
  number: number;
  kind: WaitKind;
  seconds: number;
}

export interface Condition {
  sessionId: number;
  sessionKey?: string;
  report: Report | null;
  waiting: Waiting | null;
  assignedWork?: string;
  taskUnconfirmed?: boolean;
  endedWait?: number | null;
}

export const describeWait = (kind: WaitKind) => t.waits[kind];

// What a resident is to somebody who does not see the forest.
export type Standing = WaitKind | "answered" | "working" | "exited" | "unknown" | "idle";

export function standing(state: SessionState, resting: boolean, waiting?: WaitKind): Standing {
  if (state !== "running") return state;
  return waiting ?? (resting ? "answered" : "working");
}

// The news in a change, if any. Work that goes on is none, and what was so from the start is none
// either. A wait is news once, when its number is new, also after it could not be read for a while.
export function describeChange(before: Standing | undefined, now: Standing, newWait: boolean) {
  if (now === "permission" || now === "question" || now === "confirmation") return newWait ? t.waits[now].reason : "";
  if (now === before || before === undefined || now === "working" || now === "idle") return "";
  return now === "answered" ? t.activity.done : t.states[now];
}

export function waitedText(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return t.waited(Math.floor(minutes / 60), minutes % 60);
}

export function longestFirst<T extends { seconds: number }>(callers: T[]) {
  return [...callers].sort((a, b) => b.seconds - a.seconds);
}

// Anything but a known reason and a time is no wait.
function confirmed(waiting: Waiting | null | undefined): Waiting | undefined {
  if (!waiting || !Object.hasOwn(t.waits, waiting.kind) || !Number.isFinite(waiting.seconds) || waiting.seconds < 0 ||
      !Number.isSafeInteger(waiting.number)) return undefined;
  return { number: waiting.number, kind: waiting.kind, seconds: waiting.seconds };
}

interface Watched {
  sessionKey?: string;
  sessionId: number;
  activity: Activity;
  answered: boolean;
  waiting?: Waiting;
  assignedWork?: string;
  taskUnconfirmed?: boolean;
  // The number of the last wait. One before it is over.
  latest: number;
  ended: number;
  future: boolean;
}

// Follows every running session, with one request at a time for all of them.
export class ActivityWatch {
  private watched = new Map<string, Watched>();
  private asking = false;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;
  private waiters: (() => void)[] = [];

  private readonly ask: () => Promise<Record<string, Condition>>;
  private readonly changed: () => void;
  private readonly paused: () => boolean;
  private readonly interval: number;

  constructor(ask: () => Promise<Record<string, Condition>>, changed: () => void, paused: () => boolean, interval = 1000) {
    this.ask = ask;
    this.changed = changed;
    this.paused = paused;
    this.interval = interval;
  }

  // A new PTY at the same worktree starts with no activity, too.
  watch(rooms: Pick<Room, "id" | "sessionId">[]) {
    const known = this.watched;
    this.watched = new Map();
    let added = false;
    for (const { id, sessionId } of rooms) {
      if (sessionId === null) continue;
      const previous = known.get(id);
      if (previous?.sessionId === sessionId) this.watched.set(id, previous);
      else {
        this.watched.set(id, { sessionId, activity: "checking", answered: false, latest: 0, ended: 0, future: false });
        added = true;
      }
    }
    if (added) this.refresh();
  }

  activity(id: string): Activity {
    const entry = this.watched.get(id);
    return entry ? entry.activity : "checking";
  }

  // The last confirmed answer to whether the turn ended normally. A failed read does not change it.
  answered(id: string) {
    return this.watched.get(id)?.answered ?? false;
  }

  assignedWork(id: string) {
    return this.watched.get(id)?.assignedWork;
  }

  taskObservation(id: string) {
    const entry = this.watched.get(id);
    return entry && entry.taskUnconfirmed !== undefined
      ? { sessionId: entry.sessionId, unconfirmed: entry.taskUnconfirmed }
      : undefined;
  }

  sessionKey(id: string) {
    return this.watched.get(id)?.sessionKey ?? id;
  }

  // Claimed only by the last answer itself. After a failed read it may be over.
  waiting(id: string) {
    return this.watched.get(id)?.waiting;
  }

  // Done when a question that was asked from now on is answered and shown, or could not be answered.
  refresh() {
    const done = new Promise<void>((ok) => this.waiters.push(ok));
    if (this.asking) this.again = true;
    else void this.poll();
    return done;
  }

  private async poll() {
    clearTimeout(this.timer);
    const waiters = this.waiters.splice(0);
    const tell = () => waiters.forEach((ok) => ok());
    if (!this.watched.size) return tell();
    if (!this.paused()) {
      const asked = [...this.watched];
      this.asking = true;
      const conditions = await this.ask().catch(() => undefined);
      this.asking = false;
      let changed = false;
      for (const [id, entry] of asked) {
        // The session may have ended, or another one may have taken its place, since the question.
        if (this.watched.get(id) !== entry) continue;
        const condition = conditions?.[id];
        if (entry.future) continue;
        if (condition && condition.sessionId !== entry.sessionId) {
          // Activities and snapshots are read separately. A newer PTY may be heard first.
          if (condition.sessionId > entry.sessionId) {
            entry.future = true;
            changed ||= entry.activity !== "checking" || !!entry.waiting || !!entry.assignedWork;
            entry.activity = "checking";
            entry.answered = false;
            entry.waiting = undefined;
            entry.assignedWork = undefined;
            entry.taskUnconfirmed = undefined;
          }
          continue;
        }
        const activity = conditions ? condition?.report ?? null : "failed";
        const waiting = confirmed(condition?.waiting);
        const ended = condition?.endedWait;
        if (typeof ended === "number" && Number.isSafeInteger(ended)) entry.ended = Math.max(entry.ended, ended);
        if (waiting && (waiting.number < entry.latest || waiting.number <= entry.ended)) continue;
        if (waiting) entry.latest = waiting.number;
        // The time someone has been waiting goes on without any other change.
        const assigned = condition?.assignedWork;
        if (condition && entry.taskUnconfirmed !== condition.taskUnconfirmed) {
          entry.taskUnconfirmed = condition.taskUnconfirmed;
          changed = true;
        }
        changed ||= activity !== entry.activity || !!waiting || !!entry.waiting || assigned !== entry.assignedWork;
        entry.assignedWork = assigned;
        entry.activity = activity;
        entry.waiting = waiting;
        entry.sessionKey = condition?.sessionKey;
        if (conditions) entry.answered = activity === "done";
      }
      if (changed) this.changed();
      tell();
      if (this.again) {
        this.again = false;
        return void this.poll();
      }
    }
    tell();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), this.interval);
  }
}
