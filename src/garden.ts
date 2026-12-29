import type { Season } from "./forest-season.ts";

export const gardenKey = "agent-office.garden";
export const flowers = {
  ribbonBell: { kind: "flower", season: "spring", colors: ["#dd8a9c", "#ffe1ac"], petals: 5, height: 0.68 },
  amberCup: { kind: "flower", season: "summer", colors: ["#f2ae50", "#9c5935"], petals: 6, height: 0.57 },
  duskAster: { kind: "flower", season: "autumn", colors: ["#b691d4", "#f6c777"], petals: 8, height: 0.72 },
  snowLantern: { kind: "flower", season: "winter", colors: ["#f7eedc", "#77aa98"], petals: 4, height: 0.52 },
} as const;
export type Seed = keyof typeof flowers;
const seasonalSeeds: Record<Season, Seed> = { spring: "ribbonBell", summer: "amberCup", autumn: "duskAster", winter: "snowLantern" };
export const seedFor = (season: Season) => seasonalSeeds[season];
export const bedCount = 3;

const hour = 3_600_000;
const soak = 26 * hour;
const sprout = 6 * hour;
const bud = 22 * hour;
const bloom = 46 * hour;

interface Bed { seed: Seed; grown: number; water: number; wall: number }
interface RecordV1 { version: 1; beds: (Bed | null)[]; rainSlot: number | null }
export interface GardenTime { wall: number; live: number; rain: boolean }
export type GardenAction = "plant" | "water" | "pick" | "look";
export type GardenView = { seed?: Seed; stage: "empty" | "seed" | "sprout" | "bud" | "bloom"; wet: boolean; action: GardenAction };
type Shelf = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const empty = (): RecordV1 => ({ version: 1, beds: Array(bedCount).fill(null), rainSlot: null });

function read(raw: string | null): RecordV1 {
  if (raw === null) return empty();
  const saved = JSON.parse(raw);
  const validBed = (bed: Bed | null) => bed === null || (bed && Object.keys(bed).length === 4 &&
    typeof bed.seed === "string" && Object.hasOwn(flowers, bed.seed) && Number.isSafeInteger(bed.wall) && Math.abs(bed.wall) <= 8.64e15 &&
    Number.isSafeInteger(bed.grown) && bed.grown >= 0 && bed.grown <= bloom &&
    Number.isSafeInteger(bed.water) && bed.water >= 0 && bed.water <= soak);
  if (saved?.version !== 1 || Object.keys(saved).length !== 3 ||
      (saved.rainSlot !== null && !Number.isSafeInteger(saved.rainSlot)) ||
      !Array.isArray(saved.beds) || saved.beds.length !== bedCount || !saved.beds.every(validBed)) throw new Error();
  return saved;
}

export class Garden {
  private saved = empty();
  private raw: string | null | undefined;
  private live?: number;
  private readonly shelf: Shelf;
  status: "ready" | "protected" | "unsaved" = "ready";

  constructor(shelf: Shelf) {
    this.shelf = shelf;
    try {
      this.raw = shelf.getItem(gardenKey);
      this.saved = read(this.raw);
    } catch { this.status = this.raw === undefined ? "unsaved" : "protected"; }
  }

  view(index: number): GardenView {
    const bed = this.saved.beds[index];
    if (!bed) return { stage: "empty", wet: false, action: "plant" };
    const { seed, grown, water } = bed;
    if (grown >= bloom) return { seed, stage: "bloom", wet: false, action: "pick" };
    return { seed, stage: grown >= bud ? "bud" : grown >= sprout ? "sprout" : "seed",
      wet: water > 0, action: water > 0 ? "look" : "water" };
  }

  check({ wall, live, rain }: GardenTime) {
    const awake = Math.max(0, Math.floor(live) - (this.live ?? Math.floor(live)));
    this.live = Math.floor(live);
    // A shower can fill the finite reservoir once. Snow does not enter this path.
    const rainSlot = Math.floor(wall / (3 * hour));
    const shower = rain && this.saved.rainSlot !== rainSlot;
    let changed = false;
    let soaked = false;
    for (const [index, bed] of this.saved.beds.entries()) {
      if (!bed || bed.grown >= bloom) continue;
      const before = this.view(index);
      if (bed.water) {
        // UTC elapsed time includes sleep. The monotonic clock carries on during a rollback,
        // and the high-water timestamp prevents replaying an interval when the clock returns.
        const elapsed = Math.min(bed.water, bloom - bed.grown, Math.max(awake, wall - bed.wall));
        bed.grown += elapsed;
        bed.water -= elapsed;
        bed.wall = Math.max(wall, bed.wall + awake);
      }
      if (shower && bed.grown < bloom && wall + 60_000 >= bed.wall) {
        bed.water = soak;
        bed.wall = Math.max(wall, bed.wall);
        soaked = true;
      }
      const after = this.view(index);
      if (before.stage !== after.stage || before.wet !== after.wet) changed = true;
    }
    if (soaked) this.saved.rainSlot = rainSlot;
    if (changed || soaked || this.status === "unsaved") this.persist();
    return changed;
  }

  tend(index: number, action: GardenAction, season: Season, time: GardenTime): Seed | undefined {
    this.check(time);
    if (!Number.isInteger(index) || index < 0 || index >= bedCount || action === "look" || this.view(index).action !== action) return;
    const bed = this.saved.beds[index];
    const seed = bed?.seed ?? seedFor(season);
    if (action === "pick") this.saved.beds[index] = null;
    else this.saved.beds[index] = { seed, grown: bed?.grown ?? 0, water: soak, wall: time.wall };
    this.persist();
    return seed;
  }

  clear() {
    if (!this.canWrite()) return false;
    try { this.shelf.removeItem(gardenKey); }
    catch { this.status = "unsaved"; return false; }
    this.saved = empty();
    this.raw = null;
    this.status = "ready";
    return true;
  }

  private canWrite() {
    if (this.status === "protected") return false;
    try {
      const current = this.shelf.getItem(gardenKey);
      if (current === this.raw || (current === null && this.raw === undefined)) return true;
      this.status = "protected";
    } catch { this.status = "unsaved"; }
    return false;
  }

  private persist() {
    if (!this.canWrite()) return;
    const raw = JSON.stringify(this.saved);
    try {
      this.shelf.setItem(gardenKey, raw);
      this.raw = raw;
      this.status = "ready";
    } catch { this.status = "unsaved"; }
  }
}
