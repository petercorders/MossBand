import * as T from "three";
import { daylightAt, type Daylight } from "./daylight";

function paint(sky: number, fill: number, ground: number, sun: number, water: number, bank: number, glint: number,
  fillStrength: number, sunStrength: number, direction: [number, number, number], lamp: number,
  reflection: number, shadow: number, hazeNear: number, hazeFar: number) {
  return {
    sky: new T.Color(sky), fill: new T.Color(fill), ground: new T.Color(ground), sun: new T.Color(sun),
    water: new T.Color(water), bank: new T.Color(bank), glint: new T.Color(glint),
    fillStrength, sunStrength, direction: new T.Vector3(...direction), lamp, reflection, shadow, hazeNear, hazeFar,
  };
}

const palettes = {
  morning: paint(0xb6ced5, 0xe1f2ff, 0xa0b7bd, 0xffecd6, 0x568c8a, 0x75a39e, 0xa9c4c5,
    1.93, 1.34, [-13, 8, -7], 0, 0.15, 0.68, 22, 53),
  day: paint(0x8da79c, 0xfff0da, 0x729187, 0xffe1b1, 0x3c8588, 0x60928e, 0x92b6a9,
    1.88, 2.25, [-10, 14, -6], 0, 0, 1, 24, 57),
  evening: paint(0xd1abbc, 0xc3d7ff, 0x8998c7, 0xffb678, 0x5c8072, 0x788f83, 0xb6a9bf,
    1.58, 2.47, [14, 6, -6], 0.62, 0.25, 0.91, 24, 57),
  night: paint(0x424b66, 0xa8b9e4, 0x7883a0, 0xc5d5ff, 0x4b5e64, 0x5e7377, 0x7f969e,
    0.88, 1.27, [-11, 12, -9], 1, 0.12, 0.94, 26, 55),
};

type Paint = ReturnType<typeof paint>;
const empty = () => paint(0, 0, 0, 0, 0, 0, 0, 0, 0, [0, 0, 0], 0, 0, 0, 0, 0);

function blend(out: Paint, from: Paint, to: Paint, mix: number) {
  for (const key of ["sky", "fill", "ground", "sun", "water", "bank", "glint"] as const) {
    out[key].lerpColors(from[key], to[key], mix);
  }
  out.direction.lerpVectors(from.direction, to.direction, mix);
  for (const key of ["fillStrength", "sunStrength", "lamp", "reflection", "shadow", "hazeNear", "hazeFar"] as const) {
    out[key] = T.MathUtils.lerp(from[key], to[key], mix);
  }
}

// A clock correction and the daylight switch use the same fade. A steady update takes the new light at once.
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
