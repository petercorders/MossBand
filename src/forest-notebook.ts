import { catalog, ForestFinds, type Find } from "./forest-finds";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { language, t } from "./text";
import "./forest-notebook.css";

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const opener = element<HTMLButtonElement>("forest-notebook");
const dialog = element<HTMLDialogElement>("forest-notebook-dialog");
const title = element("forest-notebook-title");
const body = element("forest-notebook-body");
const rows = element("forest-notebook-entries");
const hints = element("forest-notebook-hints");
const blossoms = element("forest-notebook-flowers");
const noBlossoms = element("forest-notebook-flowers-empty");
const discoveries = element("forest-notebook-discoveries");
const traces = element("forest-notebook-traces");
const status = element("forest-notebook-status");
const close = element<HTMLButtonElement>("forest-notebook-close");
const clear = element<HTMLButtonElement>("forest-notebook-clear");
const clearStatus = element("forest-notebook-clear-status");
const confirmation = element<HTMLDialogElement>("forest-notebook-confirm");
const confirm = element<HTMLButtonElement>("forest-notebook-confirm-clear");
const cancel = element<HTMLButtonElement>("forest-notebook-confirm-cancel");

function label(tag: string, text: string) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

// Small ink drawings built from the soft shapes and colours of the resident's catch and the forest's insects.
function drawing(id: Find) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 68 48");
  svg.setAttribute("aria-hidden", "true");
  const sketch = catalog[id];
  if (sketch.kind === "fish") {
    const [back, belly] = sketch.colors;
    svg.innerHTML = `<g transform="translate(0 24) scale(1 ${sketch.depth}) translate(0 -24)">
      <path fill="${back}" d="M22 24 7 15l2 9-2 9zM31 16l7-7 10 8z"/>
      <path fill="${belly}" stroke="${back}" stroke-width="1.4" d="M17 24c7-8 18-11 29-9 7 1 13 5 16 9-5 7-15 11-25 10-8-1-15-5-20-10Z"/>
      <path fill="${back}" d="M17 24c9-11 30-15 42-3-14-4-25-3-42 3Z"/>
      <path stroke="${back}" stroke-width="1.2" stroke-linecap="round" fill="none" d="M49 21q-4 3-1 8m-9-4-6 4m-3-7-5 3"/>
      <circle cx="54" cy="23" r="1.8" fill="#302f28"/></g>`;
  } else if (sketch.kind === "flower") {
    const [petal, center] = sketch.colors;
    svg.innerHTML = `<path stroke="#597548" stroke-width="2" stroke-linecap="round" fill="none" d="M34 19q4 12-2 22"/>
      <path fill="#78964f" d="M34 32q-13-2-12-9 9 1 12 9Zm1 2q12-2 13-10-9 0-13 10Z"/>
      ${Array.from({ length: sketch.petals }, (_, index) =>
        `<ellipse cx="34" cy="12" rx="4.6" ry="7" fill="${petal}" transform="rotate(${index * 360 / sketch.petals} 34 19)"/>`).join("")}
      <circle cx="34" cy="19" r="4.9" fill="${center}"/>`;
  } else if (id === "butterfly") {
    svg.innerHTML = `<path fill="#ba8469" stroke="#79584b" stroke-width="1.1" d="M34 26C22 2 8 8 10 19c1 6 7 9 11 9-3 5 0 10 5 10 4 0 7-5 8-11Zm0 0C46 2 60 8 58 19c-1 6-7 9-11 9 3 5 0 10-5 10-4 0-7-5-8-11Z"/>
      <path fill="#edc091" d="M14 18c4-6 10 1 14 6-5 0-11-2-14-6Zm40 0c-4-6-10 1-14 6 5 0 11-2 14-6Z"/>
      <path stroke="#4f3e37" stroke-width="1.5" stroke-linecap="round" fill="none" d="M34 20v15m0-14-5-7m5 7 5-7"/>`;
  } else {
    svg.innerHTML = `<circle cx="34" cy="27" r="15" fill="#d7ba62" opacity=".28"/>
      <path fill="#dab956" stroke="#775c40" stroke-width="1.3" d="M41 29c0 7-3 11-7 11s-7-4-7-11c0-6 3-11 7-11s7 5 7 11Z"/>
      <path fill="#675d49" d="M34 17c7 0 9 7 7 14l-7-6-7 6c-2-7 0-14 7-14Z"/>
      <path stroke="#675d49" stroke-width="1.5" stroke-linecap="round" fill="none" d="M31 18l-3-5m9 5 3-5m-13 9-5-2m19 2 5-2"/>`;
  }
  return svg;
}

export class ForestNotebook {
  readonly finds = new ForestFinds({
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
  });
  private unread = false;
  private returnTo?: HTMLElement;
  private clearResult?: keyof typeof t.notebookClearResult;

  constructor() {
    opener.addEventListener("click", () => this.open());
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      // This event arrives after the browser has given focus back. Leave focus the person has moved since.
      if (dialog.open || (document.activeElement && document.activeElement !== document.body)) return;
      (this.returnTo?.getClientRects().length ? this.returnTo : opener).focus({ preventScroll: true });
    });
    clear.addEventListener("click", () => {
      openModal(confirmation, "alertdialog");
      cancel.focus({ preventScroll: true });
    });
    cancel.addEventListener("click", () => confirmation.close());
    confirmation.addEventListener("close", () => {
      if (!confirmation.open) clear.focus({ preventScroll: true });
    });
    confirm.addEventListener("click", () => {
      this.clearResult = this.finds.clear() ? "cleared" : "failed";
      if (this.clearResult === "cleared") this.unread = false;
      confirmation.close();
      this.refresh();
    });
    onLanguage(() => this.refresh());
    this.refresh();
  }

  open(from: HTMLElement = opener) {
    if (document.querySelector("dialog[open]")) return;
    this.returnTo = from === document.body ? undefined : from;
    this.unread = false;
    openModal(dialog);
    this.refresh();
    body.scrollTop = 0;
    title.focus({ preventScroll: true });
  }

  discover(id: Find) {
    if (!this.finds.find(id)) return false;
    this.unread = !dialog.open;
    this.refresh();
    return true;
  }

  private refresh() {
    const name = this.unread ? t.notebookNew : t.forestNotebook;
    opener.setAttribute("aria-label", name);
    opener.title = name;
    opener.toggleAttribute("data-new-find", this.unread);
    clearStatus.textContent = this.clearResult ? t.notebookClearResult[this.clearResult] : "";
    if (!dialog.open) return;
    const storage = this.finds.status;
    const message = storage === "ready" ? "" : t.notebookStorage[storage];
    status.textContent = message;
    const date = new Intl.DateTimeFormat(language, { dateStyle: "long", timeZone: "UTC" });
    const known: HTMLElement[] = [], unknown: HTMLElement[] = [], garden: HTMLElement[] = [];
    for (const id of Object.keys(catalog) as Find[]) {
      const first = this.finds.firstFound(id);
      const { name, hint } = t.notebookFinds[id];
      const flower = catalog[id].kind === "flower";
      if (flower && !first) continue;
      const row = document.createElement("li");
      if (!first) {
        row.textContent = hint;
        unknown.push(row);
        continue;
      }
      row.dataset.find = id;
      const plate = document.createElement("span");
      plate.className = "notebook-plate";
      plate.setAttribute("aria-hidden", "true");
      plate.append(drawing(id));
      const words = document.createElement("div");
      const time = document.createElement("time");
      time.dateTime = first;
      time.textContent = t.notebookFirst(date.format(new Date(first)));
      words.append(label("h4", name), label("p", hint), time);
      row.append(plate, words);
      (flower ? garden : known).push(row);
    }
    rows.replaceChildren(...known);
    hints.replaceChildren(...unknown);
    blossoms.replaceChildren(...garden);
    blossoms.hidden = !garden.length;
    noBlossoms.hidden = !!garden.length;
    discoveries.hidden = !known.length;
    traces.hidden = !unknown.length;
  }
}

export class FindCue {
  private readonly node = document.createElement("div");
  private readonly name = document.createElement("span");
  private id?: Find;

  constructor(overlay: HTMLElement) {
    this.node.id = "forest-find";
    this.node.hidden = true;
    this.node.setAttribute("aria-hidden", "true");
    this.node.addEventListener("animationend", () => this.hide());
    onLanguage(() => { if (this.id) this.name.textContent = t.notebookFinds[this.id].name; });
    overlay.append(this.node);
  }

  get active() { return !this.node.hidden; }

  show(id: Find, x: number, bottom: number, width: number, steady: boolean) {
    this.id = id;
    this.name.textContent = t.notebookFinds[id].name;
    this.node.replaceChildren(drawing(id), this.name);
    this.node.hidden = false;
    this.position(x, bottom, width, steady);
  }

  position(x: number, bottom: number, width: number, steady: boolean) {
    this.node.toggleAttribute("data-steady", steady);
    const half = this.node.offsetWidth / 2;
    const left = Math.max(half + 5, Math.min(width - half - 5, x + 48));
    this.node.style.left = `${left}px`;
    this.node.style.top = `${Math.max(this.node.offsetHeight + 5, bottom - 66)}px`;
  }

  hide() {
    this.node.hidden = true;
    this.id = undefined;
  }
}
