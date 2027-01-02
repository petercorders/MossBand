// How fast a resident does their forest work, from how hard their session works the computer.
import { cores, type Cores, type Load } from "./load.ts";

export const fastestPace = 2.2;
// A change of pace takes about two seconds.
const pacePerSecond = (fastestPace - 1) / 2;
const quietCores = 0.15;

const smooth = (share: number) => share * share * (3 - 2 * share);

// 1 for a quiet session, 1.5 with one core in use, and no faster from four cores on.
export function paceFor(used = 0) {
  if (!(used > quietCores)) return 1;
  if (used < 1) return 1 + 0.5 * smooth((used - quietCores) / (1 - quietCores));
  return 1.5 + (fastestPace - 1.5) * smooth(Math.min(1, (used - 1) / 3));
}

// The clock of one resident's work: the forest's time, ahead of it by what they did faster since they
// arrived. It never jumps, whatever the pace does.
export class WorkClock {
  private since = NaN;
  private ahead = 0;
  private speed = 1;
  private goal = 1;
  private at = 0;

  // `since` is when they came to work.
  read(since: number, time: number) {
    return since === this.since ? time + this.ahead + (this.speed - 1) * Math.max(0, time - this.at) : time;
  }

  advance(since: number, time: number, goal: number) {
    if (since !== this.since) {
      this.since = this.at = since;
      this.ahead = 0;
      this.speed = 1;
    }
    this.goal = goal;
    const passed = time - this.at;
    if (passed <= 0) return;
    const changing = Math.min(passed, Math.abs(goal - this.speed) / pacePerSecond);
    const speed = changing < passed ? goal : this.speed + Math.sign(goal - this.speed) * pacePerSecond * changing;
    this.ahead += ((this.speed + speed) / 2 - 1) * changing + (speed - 1) * (passed - changing);
    this.speed = speed;
    this.at = time;
  }

  // The forest's time at which the clock, drawn at `drawn`, reaches what `next` names. While the pace
  // rises this is early rather than late.
  due(since: number, drawn: number, next: (clock: number) => number) {
    const clock = this.read(since, drawn);
    const pace = since === this.since ? Math.max(this.speed, this.goal) : 1;
    return drawn + (next(clock) - clock) / pace;
  }
}

// Asks for the processor time while somebody can see it, one question at a time.
export class LoadWatch {
  private before?: Load;
  private used?: Cores;
  private heard = 0;
  private asking = false;
  private pauses = 0;
  private timer?: ReturnType<typeof setTimeout>;

  private readonly ask: () => Promise<Load>;
  private readonly wanted: () => boolean;
  private readonly changed: () => void;
  private readonly now: () => number;
  private readonly every: number;
  private readonly lasts: number;

  // `changed` is told when somebody's pace is another one. An answer is believed for `lasts`, and one
  // that took longer is not believed at all.
  constructor(ask: () => Promise<Load>, wanted: () => boolean, changed: () => void,
    now = () => performance.now(), every = 3000, lasts = 7000) {
    this.ask = ask;
    this.wanted = wanted;
    this.changed = changed;
    this.now = now;
    this.every = every;
    this.lasts = lasts;
  }

  // Starts or stops asking, as `wanted` says. It goes on by itself after that.
  wake() {
    if (!this.wanted()) this.rest();
    else if (!this.asking && this.timer === undefined) void this.poll();
  }

  pace(of: keyof Cores, key: string) {
    return this.used && this.now() - this.heard <= this.lasts ? paceFor(this.used[of][key]) : 1;
  }

  private rest() {
    clearTimeout(this.timer);
    this.timer = undefined;
    // What was used during a pause says nothing about now.
    this.before = this.used = undefined;
    this.pauses++;
  }

  private async poll() {
    this.asking = true;
    const asked = this.now(), pauses = this.pauses;
    const reading = await this.ask().catch(() => undefined);
    this.asking = false;
    if (pauses === this.pauses && reading && this.now() - asked <= this.lasts) {
      const before = this.used;
      this.used = cores(this.before, reading);
      this.before = reading;
      this.heard = this.now();
      if (differs(before, this.used)) this.changed();
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.wake();
    }, this.every);
  }
}

function differs(before: Cores | undefined, after: Cores) {
  return (["sessions", "outside"] as const).some((of) =>
    Object.entries(after[of]).some(([key, used]) => paceFor(used) !== paceFor(before?.[of][key])));
}
