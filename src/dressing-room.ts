import type { ForestFinds } from "./forest-finds";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import type { OfficeScene } from "./office";
import { canWearFish, canWearPin, choices, colors, defaultOutfit, fields, Wardrobe, type Outfit } from "./outfit";
import { t } from "./text";
import "./dressing-room.css";

const element = <E extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as E;

export function dressingRoom(finds: ForestFinds, forest: () => OfficeScene | undefined) {
  const wardrobe = new Wardrobe({
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
  });
  const opener = element("outfit-open");
  const settings = element<HTMLDialogElement>("forest-settings-dialog");
  const dialog = element<HTMLDialogElement>("outfit-dialog");
  const canvas = element<HTMLCanvasElement>("outfit-preview");
  const options = element("outfit-options");
  const note = element("outfit-note");
  const status = element("outfit-status");
  const locks = { fish: canWearFish, petalPin: canWearPin };
  let draft = wardrobe.current;

  const rows = fields.map((field) => {
    const group = document.createElement("fieldset");
    const legend = document.createElement("legend");
    const list = document.createElement("div");
    group.append(legend, list);
    options.append(group);
    const buttons = choices[field].map((value) => {
      const label = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = `outfit-${field}`;
      radio.value = value;
      const name = document.createElement("span");
      if (Object.hasOwn(colors, value)) {
        label.className = "outfit-swatch";
        label.style.setProperty("--dye", `#${colors[value as keyof typeof colors].toString(16).padStart(6, "0")}`);
      }
      const lock = value === "fish" || value === "petalPin" ? value : undefined;
      const hint = lock ? document.createElement("p") : undefined;
      if (hint) {
        hint.id = lock === "fish" ? "outfit-hint" : "outfit-pin-hint";
        group.append(hint);
        group.setAttribute("aria-describedby", hint.id);
      }
      label.append(radio, name);
      list.append(label);
      radio.addEventListener("change", () => preview({ ...draft, [field]: value }));
      return { radio, name, value, lock, hint };
    });
    return () => {
      legend.textContent = t.outfit[field];
      for (const { radio, name, value, lock, hint } of buttons) {
        name.textContent = t.outfit[value];
        radio.checked = draft[field] === value;
        if (lock && hint) {
          hint.hidden = locks[lock](finds, wardrobe.current);
          const help = lock === "fish" ? t.outfit.hint : t.outfit.pinHint;
          hint.textContent = hint.hidden ? "" : help;
          radio.disabled = !hint.hidden;
        }
      }
    };
  });

  function refresh() {
    const message = wardrobe.status === "ready" ? "" : t.outfit[wardrobe.status];
    status.textContent = message;
    note.textContent = message || t.outfit.note;
    for (const update of rows) update();
    canvas.setAttribute("aria-label", t.outfit.preview(fields.map((field) =>
      `${t.outfit[field]} · ${t.outfit[draft[field]]}`).join(", ")));
  }
  function preview(outfit: Outfit) {
    draft = outfit;
    refresh();
    forest()?.tryOn(canvas, draft);
  }
  onLanguage(refresh);
  refresh();
  opener.addEventListener("click", () => {
    preview(wardrobe.current);
    openModal(dialog);
    options.scrollTop = 0;
    element("outfit-title").focus({ preventScroll: true });
  });
  element("outfit-reset").addEventListener("click", () => preview(defaultOutfit));
  element("outfit-cancel").addEventListener("click", () => dialog.close());
  element("outfit-wear").addEventListener("click", () => {
    if (fields.some((field) => draft[field] !== wardrobe.current[field])) forest()?.wear(draft);
    wardrobe.wear(draft);
    dialog.close();
    refresh();
  });
  dialog.addEventListener("close", () => {
    if (!dialog.open && settings.open) opener.focus({ preventScroll: true });
  });
  settings.addEventListener("close", () => {
    if (!settings.open && dialog.open) dialog.close();
  });
  return wardrobe;
}
