import { catalog, type Find, type ForestFinds } from "./forest-finds.ts";

export const outfitKey = "agent-office.outfit";
export const flowerPinKey = "agent-office.flower-pin";
export const choices = {
  hat: ["straw", "acorn", "curls"],
  cloak: ["oat", "lagoon", "rose", "plum"],
  pattern: ["plain", "bands", "fish"],
  bag: ["pack", "basket"],
  skin: ["light", "peach", "tan", "brown", "deep"],
  hair: ["ink", "chestnut", "copper", "gold", "silver"],
  pin: ["none", "petalPin"],
} as const;
export type Field = keyof typeof choices;
export type Outfit = { [K in Field]: typeof choices[K][number] };
export const fields = Object.keys(choices) as Field[];
const baseFields = fields.filter((field) => field !== "pin");
export const defaultOutfit: Outfit = {
  hat: "straw", cloak: "oat", pattern: "plain", bag: "pack", skin: "tan", hair: "chestnut", pin: "none",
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

export function canWearPin(finds: Pick<ForestFinds, "firstFound">, outfit: Outfit) {
  return outfit.pin === "petalPin" || (Object.keys(catalog) as Find[]).some((id) =>
    catalog[id].kind === "flower" && finds.firstFound(id));
}

function read(raw: string | null): Omit<Outfit, "pin"> | undefined {
  if (raw === null) return defaultOutfit;
  try {
    const saved = JSON.parse(raw);
    if (saved?.version !== 1 || Object.keys(saved).length !== baseFields.length + 1 ||
        !baseFields.every((key) => (choices[key] as readonly string[]).includes(saved[key]))) return;
    const { version, ...outfit } = saved;
    return outfit;
  } catch { return; }
}

// The base outfit stays readable and editable by older releases.
const pinned = '{"version":1,"pin":"petalPin"}';
function readPin(raw: string | null): Outfit["pin"] | undefined {
  if (raw === null) return "none";
  try {
    const saved = JSON.parse(raw);
    if (saved?.version === 1 && Object.keys(saved).length === 2 && saved.pin === "petalPin") return saved.pin;
  } catch { /* Keep the original bytes. */ }
}

export class Wardrobe {
  current = defaultOutfit;
  status: "ready" | "protected" | "unsaved" = "ready";
  private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;

  constructor(storage: Wardrobe["storage"]) {
    this.storage = storage;
    try {
      const outfit = read(storage.getItem(outfitKey));
      const pin = readPin(storage.getItem(flowerPinKey));
      this.current = { ...defaultOutfit, ...outfit, pin: pin ?? "none" };
      if (!outfit || !pin) this.status = "protected";
    } catch { this.status = "unsaved"; }
  }

  wear(outfit: Outfit) {
    this.current = outfit;
    try {
      // Another version may have written the record since the window opened.
      const saved = read(this.storage.getItem(outfitKey));
      const savedPin = readPin(this.storage.getItem(flowerPinKey));
      if (!saved || !savedPin) {
        this.status = "protected";
        return;
      }
      const { pin, ...base } = outfit;
      if (baseFields.some((key) => saved[key] !== base[key])) {
        if (baseFields.every((key) => base[key] === defaultOutfit[key])) this.storage.removeItem(outfitKey);
        else this.storage.setItem(outfitKey, JSON.stringify({ version: 1, ...base }));
      }
      if (pin !== savedPin) {
        if (pin === "petalPin") this.storage.setItem(flowerPinKey, pinned);
        else this.storage.removeItem(flowerPinKey);
      }
      this.status = "ready";
    } catch { this.status = "unsaved"; }
  }
}
