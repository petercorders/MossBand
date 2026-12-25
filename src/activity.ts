import { states, type SessionState, type WaitKind } from "./model.ts";

// Every sentence the bubble can show. The app receives only one of these names for a PTY's
// Codex session, never the request, a command or a path.
const sentences = {
  request: "요청 확인 중",
  working: "다음 단계 진행 중",
  test: "테스트 실행 중",
  build: "빌드하는 중",
  install: "패키지 설치 중",
  git: "Git 작업 중",
  read: "관련 코드 찾는 중",
  edit: "파일 수정 중",
  command: "명령 실행 중",
  plan: "계획 정리 중",
  delegate: "보조 작업 맡기는 중",
  external: "연결 도구 사용 중",
  tool: "도구 사용 중",
  done: "응답을 마치고 대기 중",
  interrupted: "중단되어 대기 중",
  quiet: "새 활동 신호 없음",
  checking: "확인 중…",
  failed: "확인할 수 없음",
};

export type Report = Exclude<keyof typeof sentences, "checking" | "failed"> | "none";

// "checking" has no answer yet, "failed" could not be read, and null has no signal source.
export type Activity = Report | null | "checking" | "failed";

export function describeActivity(activity: Activity, state: SessionState) {
  if (state === "exited") return { text: "세션 종료됨", hint: "" };
  const known = state === "running" && activity !== null && Object.hasOwn(sentences, activity);
  if (known) return { text: sentences[activity as keyof typeof sentences], hint: "" };
  return {
    text: "작업 정보 없음",
    hint: state === "running" ? "Codex에서 Mossband hook을 신뢰하고 요청을 보내면 표시됩니다." : "",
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
  report: Report | null;
  waiting: Waiting | null;
}

const waits: Record<WaitKind, { mark: string; reason: string }> = {
  permission: { mark: "승인 필요", reason: "승인을 기다리는 중" },
  question: { mark: "답변 필요", reason: "답변을 기다리는 중" },
};

export const describeWait = (kind: WaitKind) => waits[kind];

// What a resident is to somebody who does not see the forest.
export type Standing = WaitKind | "answered" | "working" | "exited" | "unknown" | "idle";

export function standing(state: SessionState, resting: boolean, waiting?: WaitKind): Standing {
  if (state !== "running") return state;
  return waiting ?? (resting ? "answered" : "working");
}

// The news in a change, if any. Work that goes on is none, and what was so from the start is none
// either. A wait is news once, when its number is new, also after it could not be read for a while.
export function describeChange(before: Standing | undefined, now: Standing, newWait: boolean) {
  if (now === "permission" || now === "question") return newWait ? waits[now].reason : "";
  if (now === before || before === undefined || now === "working" || now === "idle") return "";
  return now === "answered" ? sentences.done : states[now].label;
}

export function waitedText(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분째`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)}시간${rest ? ` ${rest}분` : ""}째`;
}

export function longestFirst<T extends { seconds: number }>(callers: T[]) {
  return [...callers].sort((a, b) => b.seconds - a.seconds);
}

// Anything but a known reason and a time is no wait.
function confirmed(waiting: Waiting | null | undefined): Waiting | undefined {
  if (!waiting || !Object.hasOwn(waits, waiting.kind) || !Number.isFinite(waiting.seconds) || waiting.seconds < 0 ||
      !Number.isSafeInteger(waiting.number)) return undefined;
  return { number: waiting.number, kind: waiting.kind, seconds: waiting.seconds };
}

interface Watched {
  activity: Activity;
  answered: boolean;
  waiting?: Waiting;
  // The number of the last wait. One before it is over.
  latest: number;
}

// Follows every running session, with one request at a time for all of them.
export class ActivityWatch {
  private watched = new Map<string, Watched>();
  private asking = false;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;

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

  // A session that is left out is forgotten, so its successor in the same worktree starts unknown.
  watch(ids: string[]) {
    const known = this.watched;
    this.watched = new Map(ids.map((id) => [id, known.get(id) ?? { activity: "checking", answered: false, latest: 0 }]));
    if (ids.some((id) => !known.has(id))) this.refresh();
  }

  activity(id: string): Activity {
    const entry = this.watched.get(id);
    return entry ? entry.activity : "checking";
  }

  // The last confirmed answer to whether the turn ended normally. A failed read does not change it.
  answered(id: string) {
    return this.watched.get(id)?.answered ?? false;
  }

  // Claimed only by the last answer itself. After a failed read it may be over.
  waiting(id: string) {
    return this.watched.get(id)?.waiting;
  }

  refresh() {
    if (this.asking) this.again = true;
    else void this.poll();
  }

  private async poll() {
    clearTimeout(this.timer);
    if (!this.watched.size) return;
    if (!this.paused()) {
      const asked = [...this.watched];
      this.asking = true;
      const conditions = await this.ask().catch(() => undefined);
      this.asking = false;
      let changed = false;
      for (const [id, entry] of asked) {
        // The session may have ended, or another one may have taken its place, since the question.
        if (this.watched.get(id) !== entry) continue;
        const activity = conditions ? conditions[id]?.report ?? null : "failed";
        const told = confirmed(conditions?.[id]?.waiting);
        const waiting = told && told.number >= entry.latest ? told : undefined;
        entry.latest = waiting?.number ?? entry.latest;
        // The time someone has been waiting goes on without any other change.
        changed ||= activity !== entry.activity || !!waiting || !!entry.waiting;
        entry.activity = activity;
        entry.waiting = waiting;
        if (conditions) entry.answered = activity === "done";
      }
      if (changed) this.changed();
      if (this.again) {
        this.again = false;
        return void this.poll();
      }
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), this.interval);
  }
}
