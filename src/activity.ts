import type { SessionState } from "./model";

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
// unknown turn is not, and neither is a process that could not be checked.
export function isResting(state: SessionState, answered: boolean) {
  return state === "exited" || (state === "running" && answered);
}

interface Watched {
  activity: Activity;
  answered: boolean;
}

// Follows every running session, with one request at a time for all of them.
export class ActivityWatch {
  private watched = new Map<string, Watched>();
  private asking = false;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;

  private readonly ask: () => Promise<Record<string, Report | null>>;
  private readonly changed: () => void;
  private readonly paused: () => boolean;
  private readonly interval: number;

  constructor(ask: () => Promise<Record<string, Report | null>>, changed: () => void, paused: () => boolean, interval = 1000) {
    this.ask = ask;
    this.changed = changed;
    this.paused = paused;
    this.interval = interval;
  }

  // A session that is left out is forgotten, so its successor in the same worktree starts unknown.
  watch(ids: string[]) {
    const known = this.watched;
    this.watched = new Map(ids.map((id) => [id, known.get(id) ?? { activity: "checking", answered: false }]));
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
      const reports = await this.ask().catch(() => undefined);
      this.asking = false;
      let changed = false;
      for (const [id, entry] of asked) {
        // The session may have ended, or another one may have taken its place, since the question.
        if (this.watched.get(id) !== entry) continue;
        const activity = reports ? reports[id] ?? null : "failed";
        changed ||= activity !== entry.activity;
        entry.activity = activity;
        if (reports) entry.answered = activity === "done";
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
