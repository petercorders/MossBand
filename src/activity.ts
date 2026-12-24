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

  // Returns what is known now. Another resident never sees the previous one's activity.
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
      const changed = activity !== this.activity;
      this.activity = activity;
      if (changed) this.changed();
      // The bubble may have closed or moved on while it was drawn again.
      if (this.id !== id) return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), this.interval);
  }
}
