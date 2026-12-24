import type { SessionState } from "./model";

type Step = "test" | "build" | "install" | "git" | "read" | "edit" | "command" | "plan" | "delegate" | "external" | "tool";

// What the app learned from the hooks of one PTY's Codex session.
export interface Report {
  phase: "none" | "working" | "done" | "interrupted";
  task: { kind: "text"; text: string } | { kind: "continue" | "private" | "unclear" } | null;
  step: Step | null;
  age: number;
}

// "checking" has no answer yet, "failed" could not be read, and null has no signal source.
export type Activity = Report | null | "checking" | "failed";

const steps: Record<Step, string> = {
  test: "테스트",
  build: "빌드",
  install: "패키지 설치",
  git: "Git 작업",
  read: "코드 살펴보기",
  edit: "파일 수정",
  command: "명령 실행",
  plan: "계획 정리",
  delegate: "보조 작업",
  external: "연결 도구",
  tool: "도구 사용",
};

const tasks = {
  continue: "이전 작업 이어서 진행",
  private: "비공개 정보가 포함된 요청",
  unclear: "요약할 수 없는 요청",
};

// Codex sends no event when a turn ends in an error, so an old signal is not called current.
const freshSeconds = 10 * 60;

function ago(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}분 전` : `${Math.floor(minutes / 60)}시간 전`;
}

export function describeActivity(activity: Activity, state: SessionState) {
  if (activity === "checking") return { label: "지금 작업", text: "확인 중…", hint: "" };
  if (activity === "failed") return { label: "지금 작업", text: "확인할 수 없음", hint: "" };
  if (!activity?.task) {
    return state === "running"
      ? { label: "지금 작업", text: "작업 정보 없음", hint: "Codex에서 Mossband hook을 신뢰하고 요청을 보내면 표시됩니다." }
      : { label: "마지막 작업", text: "작업 정보 없음", hint: "" };
  }
  const { phase, task, step, age } = activity;
  const text = task.kind === "text" ? task.text : tasks[task.kind];
  const label = phase === "done" ? "마지막 작업 · 응답 완료"
    : phase === "interrupted" ? "마지막 작업 · 중단됨"
    : state !== "running" ? "마지막 작업"
    : age >= freshSeconds ? `마지막 확인 작업 · ${ago(age)}`
    : step ? `지금 작업 · ${steps[step]}` : "지금 작업";
  return { label, text, hint: text };
}

// Follows the one resident whose bubble is open, with one request at a time.
export class ActivityWatch {
  private id?: string;
  private activity: Activity = "checking";
  private asking = false;
  private timer?: ReturnType<typeof setTimeout>;

  private readonly ask: (id: string) => Promise<Report | null>;
  private readonly changed: () => void;
  private readonly paused: () => boolean;
  private readonly interval: number;

  constructor(ask: (id: string) => Promise<Report | null>, changed: () => void, paused: () => boolean, interval = 1000) {
    this.ask = ask;
    this.changed = changed;
    this.paused = paused;
    this.interval = interval;
  }

  // Returns what is known now. Another resident never sees the previous one's work.
  watch(id: string | undefined): Activity {
    if (id !== this.id) {
      this.id = id;
      this.activity = "checking";
      clearTimeout(this.timer);
      if (id !== undefined) void this.poll();
    }
    return this.activity;
  }

  private async poll() {
    const id = this.id;
    if (id === undefined || this.asking) return;
    if (!this.paused()) {
      this.asking = true;
      const activity = await this.ask(id).catch(() => "failed" as const);
      this.asking = false;
      if (this.id !== id) return void this.poll();
      const changed = JSON.stringify(activity) !== JSON.stringify(this.activity);
      this.activity = activity;
      if (changed) this.changed();
      // The bubble may have closed or moved on while it was drawn again.
      if (this.id !== id) return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), this.interval);
  }
}
