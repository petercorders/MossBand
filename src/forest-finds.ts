import type { Season } from "./forest-season.ts";
import { flowers } from "./garden.ts";

export const notebookKey = "agent-office.forest-notebook";
export const flowersKey = "agent-office.forest-flowers";

interface Habitat {
  season: Season;
  night: boolean;
  rain: boolean;
}

interface Fish {
  kind: "fish";
  colors: [string, string];
  depth: number;
  appears: (habitat: Habitat) => boolean;
}

const fish = (colors: Fish["colors"], depth: number, appears: Fish["appears"]): Fish =>
  ({ kind: "fish", colors, depth, appears });

export const catalog = {
  brookMinnow: fish(["#718d75", "#d4ca92"], 0.85, () => true),
  petalDace: fish(["#a96973", "#efbf9e"], 0.82, ({ season }) => season === "spring"),
  sunPerch: fish(["#ad722a", "#f2cc70"], 1.32, ({ season }) => season === "summer"),
  copperChub: fish(["#9d5d42", "#ddb07d"], 1.15, ({ season }) => season === "autumn"),
  frostSmelt: fish(["#6c889c", "#c7e2df"], 0.69, ({ season }) => season === "winter"),
  stripedDace: fish(["#64784d", "#d6d494"], 0.95, ({ night }) => !night),
  moonLoach: fish(["#74648a", "#d9c0ce"], 0.62, ({ night }) => night),
  rainTrout: fish(["#4e7d7e", "#9dc7ab"], 1.14, ({ rain }) => rain),
  butterfly: { kind: "wildlife" },
  firefly: { kind: "wildlife" },
  ...flowers,
} as const;

export type Find = keyof typeof catalog;
export type Sighting = "butterfly" | "firefly";
const entries = Object.keys(catalog) as Find[];

export function wildlifeAt({ season, night, rain }: Habitat): Sighting | undefined {
  if (season !== "winter" && !rain) return night ? "firefly" : "butterfly";
}

type Records = Partial<Record<Find, string>>;
type NotebookStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function records(raw: string | null, flower: boolean): Records {
  if (raw === null) return {};
  const saved = JSON.parse(raw);
  if (saved?.version !== 1 || Object.keys(saved).length !== 2 || !saved.finds ||
      Object.getPrototypeOf(saved.finds) !== Object.prototype) throw new Error();
  for (const [id, day] of Object.entries(saved.finds)) {
    if (!Object.hasOwn(catalog, id) || (catalog[id as Find].kind === "flower") !== flower ||
        typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day) ||
        new Date(day).toISOString().slice(0, 10) !== day) throw new Error();
  }
  return saved.finds;
}

class DiscoveryRecords {
  private finds: Records = {};
  private checked = false;
  private blocked = false;
  private unsaved = false;
  private raw: string | null = null;
  private readonly storage: NotebookStorage;
  private readonly key: string;

  constructor(storage: NotebookStorage, key: string) {
    this.storage = storage;
    this.key = key;
    this.read();
  }

  private read() {
    if (this.checked) return;
    let raw: string | null;
    try { raw = this.storage.getItem(this.key); }
    catch { return; }
    this.checked = true;
    this.raw = raw;
    try { this.finds = { ...this.finds, ...records(raw, this.key === flowersKey) }; }
    catch { this.blocked = true; }
  }

  get status() {
    return this.blocked ? "protected" : this.unsaved ? "unsaved" : !this.checked ? "unavailable" : "ready";
  }

  firstFound(id: Find) { return this.finds[id]; }

  find(id: Find, date: Date) {
    this.read();
    if (this.firstFound(id)) return false;
    this.finds[id] = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map((value, index) => String(value).padStart(index ? 2 : 4, "0")).join("-");
    if (this.canWrite()) {
      try {
        const raw = JSON.stringify({ version: 1, finds: this.finds });
        this.storage.setItem(this.key, raw);
        this.raw = raw;
        this.unsaved = false;
        return true;
      } catch { /* Keep this run's record and try again with the next find. */ }
    }
    this.unsaved = true;
    return true;
  }

  canWrite() {
    this.read();
    if (!this.checked || this.blocked) return false;
    try {
      if (this.storage.getItem(this.key) === this.raw) return true;
      this.blocked = true;
    } catch { /* Storage may be available again later. */ }
    return false;
  }

  clear() {
    if (!this.canWrite()) return false;
    try { this.storage.removeItem(this.key); }
    catch { return false; }
    this.raw = null;
    this.finds = {};
    this.unsaved = false;
    return true;
  }
}

export class ForestFinds {
  private readonly creekAndTrail: DiscoveryRecords;
  private readonly flowers: DiscoveryRecords;
  private readonly now: () => Date;
  private readonly random: () => number;

  constructor(storage: NotebookStorage, now = () => new Date(), random = Math.random) {
    this.creekAndTrail = new DiscoveryRecords(storage, notebookKey);
    this.flowers = new DiscoveryRecords(storage, flowersKey);
    this.now = now;
    this.random = random;
  }

  get status() {
    const statuses = [this.creekAndTrail.status, this.flowers.status];
    for (const status of ["protected", "unsaved", "unavailable"] as const) if (statuses.includes(status)) return status;
    return "ready";
  }

  private recordsFor(id: Find) { return catalog[id].kind === "flower" ? this.flowers : this.creekAndTrail; }

  firstFound(id: Find) { return this.recordsFor(id).firstFound(id); }
  find(id: Find) { return this.recordsFor(id).find(id, this.now()); }

  catch(habitat: Habitat) {
    const available = entries.filter((id) => {
      const entry = catalog[id];
      return entry.kind === "fish" && entry.appears(habitat);
    });
    const fresh = available.filter((id) => !this.firstFound(id));
    const pool = fresh.length ? fresh : available;
    return pool[Math.floor(this.random() * pool.length)];
  }

  clear() {
    return this.creekAndTrail.canWrite() && this.flowers.canWrite() && this.creekAndTrail.clear() && this.flowers.clear();
  }
}
