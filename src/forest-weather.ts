export interface Weather {
  rain: number;
  wet: number;
}

const clear: Weather = { rain: 0, wet: 0 };
const slotMinutes = 180;

function fraction(seed: number) {
  const mixed = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
  const spread = Math.imul(mixed ^ (mixed >>> 16), 0x45d9f3b);
  return ((spread ^ (spread >>> 16)) >>> 0) / 2 ** 32;
}

// Each three-hour stretch has a chance of one short shower. It ends inside its stretch, including
// time to dry. Local clock fields keep the result independent of the last time the app was open.
export function weatherAt(date: Date): Weather {
  const minutes = date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
  const slot = Math.floor(minutes / slotMinutes);
  const day = (date.getFullYear() * 12 + date.getMonth()) * 31 + date.getDate();
  const seed = (day * 8 + slot) * 3;
  if (fraction(seed) >= 0.34) return clear;
  const start = 9 + 125 * fraction(seed + 1);
  const length = 14 + 16 * fraction(seed + 2);
  const age = minutes - slot * slotMinutes - start;
  if (age < 0 || age >= length + 5) return clear;
  return {
    rain: Math.round(Math.max(0, Math.min(1, age / 1.3, (length - age) / 1.3)) * 20) / 20,
    wet: Math.round(Math.max(0, Math.min(1, age / 1.3, (length + 5 - age) / 5)) * 20) / 20,
  };
}

export function smoothWeather(progress: number) {
  const t = Math.min(1, Math.max(0, progress));
  return t * t * (3 - 2 * t);
}

export class ForestWeather {
  colors: Weather;
  private sample: Weather;
  private before: Weather;
  private began?: number;

  constructor(alwaysClear: boolean, date = new Date()) {
    this.before = this.colors = this.sample = alwaysClear ? clear : weatherAt(date);
  }

  retarget(now: number, alwaysClear: boolean, date = new Date()) {
    const next = alwaysClear ? clear : weatherAt(date);
    if (next.rain === this.sample.rain && next.wet === this.sample.wet) return;
    this.before = this.colors;
    this.sample = next;
    this.began = now;
  }

  advance(now: number, steady: boolean) {
    if (this.began === undefined) return false;
    const progress = steady ? 1 : smoothWeather((now - this.began) / 1800);
    this.colors = {
      rain: this.before.rain + (this.sample.rain - this.before.rain) * progress,
      wet: this.before.wet + (this.sample.wet - this.before.wet) * progress,
    };
    if (progress === 1) this.began = undefined;
    return true;
  }

  get raining() { return this.sample.rain > 0; }
  get fading() { return this.began !== undefined; }
}
