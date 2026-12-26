import * as T from "three";
import { daylightAt, type Daylight } from "./daylight";

function paint(sky: number, fill: number, ground: number, sun: number, water: number, bank: number, glint: number,
  fillStrength: number, sunStrength: number, direction: [number, number, number], lamp: number) {
  return {
    sky: new T.Color(sky), fill: new T.Color(fill), ground: new T.Color(ground), sun: new T.Color(sun),
    water: new T.Color(water), bank: new T.Color(bank), glint: new T.Color(glint),
    fillStrength, sunStrength, direction: new T.Vector3(...direction), lamp,
  };
}

const palettes = {
  morning: paint(0xd9ba99, 0xffe9d6, 0x8a9e95, 0xffd5a0, 0x5b9695, 0x79a5a0, 0xc8cfc1, 1.79, 1.95, [-13, 8, -7], 0),
  day: paint(0x8da79c, 0xfff0da, 0x729187, 0xffe1b1, 0x3c8588, 0x60928e, 0x92b6a9, 1.88, 2.25, [-10, 14, -6], 0),
  evening: paint(0x9b899b, 0xf2d9e7, 0x797c9e, 0xffb486, 0x51778c, 0x738b9c, 0xafa2aa, 1.62, 1.78, [13, 7, -5], 0.15),
  night: paint(0x384860, 0xbdd3fc, 0x6683ae, 0xc7dcff, 0x35647f, 0x507687, 0x809da9, 1.29, 0.88, [9, 13, -4], 1),
};

type Paint = ReturnType<typeof paint>;
const empty = () => paint(0, 0, 0, 0, 0, 0, 0, 0, 0, [0, 0, 0], 0);

function blend(out: Paint, from: Paint, to: Paint, mix: number) {
  for (const key of ["sky", "fill", "ground", "sun", "water", "bank", "glint"] as const) {
    out[key].lerpColors(from[key], to[key], mix);
  }
  out.direction.lerpVectors(from.direction, to.direction, mix);
  out.fillStrength = T.MathUtils.lerp(from.fillStrength, to.fillStrength, mix);
  out.sunStrength = T.MathUtils.lerp(from.sunStrength, to.sunStrength, mix);
  out.lamp = T.MathUtils.lerp(from.lamp, to.lamp, mix);
}

// A clock correction, returning from another window and the daylight switch all use the same fade.
export class ForestLight {
  readonly colors = empty();
  private readonly before = empty();
  private readonly target = empty();
  private sample: Daylight;
  private began?: number;

  constructor(alwaysDay: boolean) {
    this.sample = daylightAt(new Date(), alwaysDay);
    this.setTarget(this.sample);
    blend(this.colors, this.target, this.target, 0);
  }

  private setTarget({ from, to, mix }: Daylight) {
    blend(this.target, palettes[from], palettes[to], mix);
  }

  retarget(now: number, alwaysDay: boolean) {
    const next = daylightAt(new Date(), alwaysDay);
    const { from, to, mix } = this.sample;
    if (this.began !== undefined || next.from !== from || next.to !== to || Math.abs(next.mix - mix) > 0.0001) {
      this.sample = next;
      blend(this.before, this.colors, this.colors, 0);
      this.setTarget(next);
      this.began = now;
    }
  }

  advance(now: number, steady: boolean) {
    if (this.began === undefined) return false;
    const progress = steady ? 1 : T.MathUtils.smoothstep(now - this.began, 0, 1800);
    blend(this.colors, this.before, this.target, progress);
    if (progress === 1) this.began = undefined;
    return true;
  }

  get fading() { return this.began !== undefined; }
}
