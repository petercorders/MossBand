import { catalog, type Find, type ForestFinds } from "./forest-finds.ts";

export const outfitKey = "agent-office.outfit";
export const choices = {
  hat: ["straw", "acorn", "curls"],
  cloak: ["oat", "lagoon", "rose", "plum"],
  pattern: ["plain", "bands", "fish"],
  bag: ["pack", "basket"],
  skin: ["light", "peach", "tan", "brown", "deep"],
  hair: ["ink", "chestnut", "copper", "gold", "silver"],
} as const;
export type Field = keyof typeof choices;
export type Outfit = { [K in Field]: typeof choices[K][number] };
export const fields = Object.keys(choices) as Field[];
export const defaultOutfit: Outfit = {
  hat: "straw", cloak: "oat", pattern: "plain", bag: "pack", skin: "tan", hair: "chestnut",
};

export const colors = {
  oat: 0xf0e6cf, lagoon: 0x359699, rose: 0xd67662, plum: 0x8367a2,
  ink: 0x292434, chestnut: 0x4d342b, copper: 0xa64d2e, gold: 0xe2a654, silver: 0xd6d2cf,
  light: 0xf9d3b6, peach: 0xe5b391, tan: 0xc38a62, brown: 0xa46a4c, deep: 0x784532,
};

// Clearing the notebook doesn't take the clothes off someone's back.
export function canWearFish(finds: Pick<ForestFinds, "firstFound">, outfit: Outfit) {
  return outfit.pattern === "fish" || (Object.keys(catalog) as Find[]).some((id) =>
    catalog[id].kind === "fish" && finds.firstFound(id));
}

function read(raw: string | null): Outfit | undefined {
  if (raw === null) return defaultOutfit;
  try {
    const saved = JSON.parse(raw);
    if (saved?.version !== 1 || Object.keys(saved).length !== fields.length + 1 ||
        !fields.every((key) => (choices[key] as readonly string[]).includes(saved[key]))) return;
    const { version, ...outfit } = saved;
    return outfit;
  } catch { return; }
}

export class Wardrobe {
  current = defaultOutfit;
  status: "ready" | "protected" | "unsaved" = "ready";
  private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;

  constructor(storage: Wardrobe["storage"]) {
    this.storage = storage;
    try {
      const outfit = read(storage.getItem(outfitKey));
      if (outfit) this.current = outfit;
      else this.status = "protected";
    } catch { this.status = "unsaved"; }
  }

  wear(outfit: Outfit) {
    this.current = outfit;
    try {
      // Another version may have written the record since the window opened.
      if (!read(this.storage.getItem(outfitKey))) {
        this.status = "protected";
        return;
      }
      if (fields.every((key) => outfit[key] === defaultOutfit[key])) this.storage.removeItem(outfitKey);
      else this.storage.setItem(outfitKey, JSON.stringify({ version: 1, ...outfit }));
      this.status = "ready";
    } catch { this.status = "unsaved"; }
  }
}
