import { ForestSynth, type ForestAmbience, type ForestVoice } from "./forest-synth.ts";
import { workSoundCue } from "./motion.ts";
import type { WorkKind } from "./seats.ts";

export const forestAudioKey = "agent-office.forest-sound";
export const defaultForestAudio = { enabled: false, volume: 35 };
const clampVolume = (value: number) => Math.round(Math.min(100, Math.max(0, value)));
export type ForestAudioPreference = typeof defaultForestAudio;

export function readForestAudio(value: string | null): ForestAudioPreference {
  try {
    const settings = JSON.parse(value ?? "null");
    return {
      enabled: settings?.enabled === true,
      volume: typeof settings?.volume === "number" && Number.isFinite(settings.volume)
        ? clampVolume(settings.volume) : defaultForestAudio.volume,
    };
  } catch {
    return { ...defaultForestAudio };
  }
}

export interface SoundWorker {
  id: string;
  kind: WorkKind;
  index: number;
  started: number;
  face: number;
  pan: number;
  level: number;
  // The clock of their work, where it differs from the forest's.
  clock?: number;
}

export interface ForestSoundScene extends ForestAmbience {
  clock: number;
  steady: boolean;
  workers: readonly SoundWorker[];
}

// The renderer need not draw a held pose to keep time. Use the same elapsed-time ceiling its next
// render will use, so contacts inside the rest happen on time without requiring another picture.
export function forestSoundClock(clock: number, drawnAt: number | undefined, nap: number, now: number) {
  return drawnAt === undefined ? clock : clock + Math.min(Math.max(0, now - drawnAt), 100 + nap) / 1000;
}

export function workSounds(before: ForestSoundScene | undefined, after: ForestSoundScene): ForestVoice[] {
  if (!before || before.steady !== after.steady || before.clock === after.clock) return [];
  return after.workers.flatMap(({ id, kind, index, started, face, pan, level, clock = after.clock }) => {
    const previous = before.workers.find((worker) => worker.id === id);
    if (!previous || previous.kind !== kind || previous.index !== index || previous.started !== started) return [];
    const sound = workSoundCue(kind, index, started, previous.clock ?? before.clock, clock, face,
      [before.clock, after.clock]);
    return sound ? [{ sound, pan, level }] : [];
  });
}

export type ForestAudioStatus = "quiet" | "starting" | "gesture" | "unavailable";

export class ForestAudio {
  private readonly report: (status: ForestAudioStatus) => void;
  private preferences = defaultForestAudio;
  private context?: AudioContext;
  private synth?: ForestSynth;
  private read?: () => ForestSoundScene;
  private previous?: ForestSoundScene;
  private visible = false;
  private blocked?: "gesture" | "unavailable";
  private status?: ForestAudioStatus;
  private update?: number;
  private fade?: number;
  private starting?: number;
  private volume?: number;
  private retriedStalledClock = false;

  constructor(report: (status: ForestAudioStatus) => void) { this.report = report; }

  private get wanted() {
    return this.preferences.enabled && this.preferences.volume > 0 && this.visible;
  }

  watch(canvas: HTMLCanvasElement, read: () => ForestSoundScene) {
    this.read = read;
    let onScreen = false;
    let front = document.hasFocus();
    let page = true;
    let hasScene = true;
    const check = () => {
      const visible = onScreen && front && page && !document.hidden && hasScene;
      if (this.visible === visible) return;
      this.visible = visible;
      if (visible) this.retry();
      else this.sync();
    };
    new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; check(); }).observe(canvas);
    window.addEventListener("focus", () => { front = true; check(); });
    window.addEventListener("blur", () => { front = false; check(); });
    window.addEventListener("pagehide", () => { page = false; check(); });
    window.addEventListener("pageshow", () => { page = true; check(); });
    document.addEventListener("visibilitychange", check);
    canvas.addEventListener("webglcontextlost", () => { hasScene = false; check(); });
    canvas.addEventListener("webglcontextrestored", () => { hasScene = true; check(); });
    navigator.mediaDevices?.addEventListener("devicechange", () => this.retry());
  }

  setPreferences(preferences: ForestAudioPreference) {
    const activated = preferences.enabled && preferences.volume > 0
      && (!this.preferences.enabled || this.preferences.volume === 0);
    this.preferences = preferences;
    if (activated) this.retry();
    else this.sync();
  }

  retry() {
    const blocked = this.blocked;
    this.blocked = undefined;
    if (blocked === "unavailable" && this.context?.state !== "running") this.release();
    this.sync();
  }

  private say(status: ForestAudioStatus) {
    if (status === this.status) return;
    this.report(this.status = status);
  }

  private sync() {
    if (!this.wanted) {
      this.stop();
      this.say("quiet");
      return;
    }
    window.clearTimeout(this.fade);
    this.fade = undefined;
    if (this.blocked) {
      this.say(this.blocked);
      return;
    }
    try {
      if (!this.context || this.context.state === "closed") {
        const context = this.context = new AudioContext({ latencyHint: "playback" });
        this.synth = undefined;
        context.onstatechange = () => {
          if (this.context !== context) return;
          if (!this.wanted) {
            if (context.state === "running") this.stop();
            return;
          }
          if (context.state === "running") this.blocked = undefined;
          else {
            if (this.update !== undefined) this.synth?.quiet(context.currentTime);
            this.stopUpdates();
          }
          this.sync();
        };
      }
      if (this.context.state === "running") this.run(this.context);
      else this.start(this.context);
    } catch {
      this.failed("unavailable");
    }
  }

  private start(context: AudioContext) {
    if (this.starting !== undefined) return;
    this.say("starting");
    const ticket = this.starting = window.setTimeout(() => {
      // Auto-play restrictions can leave resume() pending until a gesture. An interrupted device
      // uses the same retry button after the operating system reports it unavailable.
      this.failed(context.state === "suspended" && !this.synth ? "gesture" : "unavailable");
    }, 2200);
    void context.resume().then(() => {
      if (this.context !== context || this.starting !== ticket) return;
      if (this.wanted && context.state === "running") this.sync();
    }, (error: unknown) => {
      if (this.context !== context || this.starting !== ticket) return;
      this.failed(error instanceof DOMException && error.name === "NotAllowedError" ? "gesture" : "unavailable");
    });
  }

  private run(context: AudioContext) {
    this.clearStart();
    const synth = this.synth ??= new ForestSynth(context);
    if (this.volume !== this.preferences.volume) {
      this.volume = this.preferences.volume;
      synth.level(this.volume / 100, context.currentTime);
    }
    if (this.update === undefined) {
      let lastSample = performance.now();
      let audioClock = context.currentTime;
      let advancedAt = lastSample;
      const tick = () => {
        if (!this.wanted || context.state !== "running" || this.context !== context) return;
        const now = performance.now();
        const audioTime = context.currentTime;
        const gap = now - lastSample;
        if (gap > 450) this.previous = undefined;
        if (audioClock !== audioTime || gap > 450) {
          if (audioClock !== audioTime) this.retriedStalledClock = false;
          advancedAt = now;
        } else if (now - advancedAt > 1700) {
          // A system wake or output change can leave a context claiming to run with a frozen clock.
          this.recoverClock();
          return;
        }
        audioClock = audioTime;
        lastSample = now;
        const scene = this.read!();
        const at = audioTime + 0.012;
        synth.ambience(scene, at);
        const sounds = workSounds(this.previous, scene);
        if (sounds.length) synth.play(sounds, at);
        // An early render may move an estimate slightly backwards. Keep the last crossing until
        // the scene catches up, so a contact between those two clocks cannot sound twice.
        if (!this.previous || this.previous.steady !== scene.steady || scene.clock >= this.previous.clock) this.previous = scene;
      };
      tick();
      this.update = window.setInterval(tick, 55);
    }
    this.say("quiet");
  }

  private recoverClock() {
    if (this.retriedStalledClock) {
      this.failed("unavailable");
      return;
    }
    this.retriedStalledClock = true;
    this.stopUpdates();
    this.release();
    this.sync();
  }

  private clearStart() {
    window.clearTimeout(this.starting);
    this.starting = undefined;
  }

  private stopUpdates() {
    window.clearInterval(this.update);
    this.update = undefined;
    this.previous = undefined;
    this.volume = undefined;
  }

  private stop() {
    this.clearStart();
    this.stopUpdates();
    const context = this.context;
    if (!context || this.fade !== undefined) return;
    if (context.state !== "running") {
      if (!this.preferences.enabled) this.release();
      else if (context.state !== "closed") void context.suspend().catch(() => {});
      return;
    }
    this.synth?.quiet(context.currentTime);
    this.fade = window.setTimeout(() => {
      this.fade = undefined;
      if (this.wanted || this.context !== context) return;
      if (!this.preferences.enabled) this.release();
      else void context.suspend().catch(() => {
        if (this.context === context && !this.wanted) this.release();
      });
    }, 500);
  }

  private release() {
    const context = this.context;
    if (!context) return;
    this.context = this.synth = undefined;
    context.onstatechange = null;
    if (context.state !== "closed") void context.close().catch(() => {});
  }

  private failed(status: "gesture" | "unavailable") {
    this.clearStart();
    this.stopUpdates();
    this.blocked = status;
    this.say(status);
    if (status === "unavailable" && this.context?.state === "running") this.release();
  }
}
