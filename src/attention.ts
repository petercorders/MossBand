import { describeWait, waitedText, type Waiting } from "./activity";
import { shortcutLabel, shortcutModifier } from "./platform";
import { t } from "./text";

export interface Caller extends Waiting {
  id: string;
  name: string;
  lowered: boolean;
}

interface Row {
  item: HTMLLIElement;
  button: HTMLButtonElement;
  name: HTMLElement;
  reason: HTMLElement;
}

// The number of residents who need the user, and a small list that opens from it. It changes by
// itself, so it moves the focus only when the focus was on something that goes away.
export class AttentionList {
  private readonly rows = new Map<string, Row>();
  // Whom the key took the user to last.
  private keyed?: string;
  private readonly outside = (event: Event) => {
    if (!this.root.contains(event.target as Node)) this.setOpen(false);
  };
  // Tabbing out closes the list. A nameplate keeps its position until it has been activated: in a
  // narrow window closing the list changes the forest's width. On leaving the list nothing has the
  // focus yet, so this looks at where it arrives.
  private readonly arrived = ({ target }: FocusEvent) => {
    if (target instanceof Element && target.matches(":focus-visible") &&
        !this.root.contains(target) && !target.closest("#placards")) this.setOpen(false);
  };

  constructor(
    private readonly root: HTMLElement,
    private readonly toggle: HTMLButtonElement,
    private readonly list: HTMLElement,
    private readonly find: (id: string) => void,
    private readonly leave: () => void,
    private readonly opened: () => void,
  ) {
    // WebKit does not focus a clicked button, and Escape has to reach the list.
    toggle.addEventListener("click", () => {
      toggle.focus({ preventScroll: true });
      this.setOpen(!!list.hidden);
    });
    root.addEventListener("keydown", (event) => this.key(event));
    toggle.setAttribute("aria-keyshortcuts", `${shortcutModifier}+J`);
  }

  show(callers: Caller[]) {
    const active = this.root.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
    const focusedRow = [...this.list.children].findIndex((item) => item.contains(active ?? null));
    const items = callers.map((caller) => {
      const row = this.rows.get(caller.id) ?? this.newRow(caller.id);
      const { reason } = describeWait(caller.kind);
      setText(row.name, caller.name);
      setText(row.reason, [reason, waitedText(caller.seconds), ...(caller.lowered ? [t.lowered] : [])].join(" · "));
      row.button.title = caller.name;
      return row.item;
    });
    for (const [id, { item }] of this.rows) if (!items.includes(item)) this.rows.delete(id);
    if (items.length !== this.list.children.length || items.some((item, index) => this.list.children[index] !== item)) {
      this.list.replaceChildren(...items);
    }
    const label = t.needYou(callers.length);
    setText(this.toggle, label);
    this.toggle.title = t.nextWaitingKey(shortcutLabel("J"));
    this.root.hidden = !callers.length;
    if (!callers.length) this.setOpen(false);
    if (!active || active === document.activeElement && !this.root.hidden) return;
    if (this.root.hidden) this.leave();
    else if (active.isConnected) active.focus({ preventScroll: true });
    else this.buttons()[Math.min(focusedRow, callers.length - 1)].focus();
  }

  // False when nobody waits any more, so the caller can choose another place.
  focus() {
    if (this.root.hidden) return false;
    this.toggle.focus({ preventScroll: true });
    return true;
  }

  // The same as picking a name in the list: the one who has waited longest, then, while that one is
  // still chosen, the next. False when nobody waits.
  next(chosen?: string) {
    const ids = this.buttons().map((button) => button.dataset.caller!);
    if (!ids.length) return false;
    // Someone chosen by hand is not where the key was, so it starts at the top, and passes them
    // if that is who they are.
    const from = chosen === this.keyed || chosen === ids[0] ? ids.indexOf(chosen!) : -1;
    this.keyed = ids[(from + 1) % ids.length];
    this.pick(this.keyed);
    return true;
  }

  private pick(id: string) {
    this.toggle.focus({ preventScroll: true });
    this.setOpen(false);
    this.find(id);
  }

  private newRow(id: string): Row {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const name = document.createElement("span");
    const reason = document.createElement("span");
    button.type = "button";
    button.dataset.caller = id;
    name.className = "caller-name";
    reason.className = "caller-reason";
    button.append(name, reason);
    button.addEventListener("click", () => this.pick(id));
    item.append(button);
    const row = { item, button, name, reason };
    this.rows.set(id, row);
    return row;
  }

  private buttons() {
    return [...this.list.querySelectorAll("button")];
  }

  private setOpen(open: boolean) {
    if (open === !this.list.hidden) return;
    this.list.hidden = !open;
    this.toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      document.addEventListener("click", this.outside);
      document.addEventListener("focusin", this.arrived);
      this.opened();
    } else {
      document.removeEventListener("click", this.outside);
      document.removeEventListener("focusin", this.arrived);
    }
  }

  private key(event: KeyboardEvent) {
    if (event.key === "Escape") {
      if (this.list.hidden) return;
      event.preventDefault();
      this.toggle.focus({ preventScroll: true });
      this.setOpen(false);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    this.setOpen(true);
    const buttons = this.buttons();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : event.key === "ArrowDown" ? index + 1 : index < 0 ? buttons.length - 1 : index - 1;
    buttons[Math.max(0, Math.min(next, buttons.length - 1))].focus();
  }
}

function setText(target: HTMLElement, text: string) {
  if (target.textContent !== text) target.textContent = text;
}
