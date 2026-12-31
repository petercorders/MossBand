import { primaryShortcut } from "./platform";
import { agentName, branchName, type Room } from "./model";
import { openModal } from "./modal";
import { folderName } from "./outside";
import { t } from "./text";

function searchable(value: string) {
  return value.normalize("NFC").toLowerCase();
}

export class WorktreeSearch {
  private readonly dialog = document.querySelector<HTMLDialogElement>("#search-dialog")!;
  private readonly query = document.querySelector<HTMLInputElement>("#search-query")!;
  private readonly list = document.querySelector<HTMLUListElement>("#search-results")!;
  private readonly status = document.querySelector<HTMLElement>("#search-status")!;
  private opener: HTMLElement | null = null;
  private rooms: Room[] = [];
  private active?: string;
  private shown = "";
  private pending?: AbortController;
  private failed = false;
  private composing = false;

  constructor(
    private readonly button: HTMLButtonElement,
    private readonly fallback: () => void,
    private readonly verify: () => Promise<boolean>,
    private readonly find: (id: string) => Room | undefined,
    private readonly reveal: (id: string) => void,
    private readonly missing: () => void,
  ) {
    button.addEventListener("click", () => this.open(button));
    document.addEventListener("keydown", (event) => {
      if (!primaryShortcut(event) || event.altKey || event.shiftKey || event.defaultPrevented ||
          event.isComposing || this.composing || event.keyCode === 229 || event.key.toLowerCase() !== "f" ||
          (event.target as Element | null)?.closest?.("#terminal-panel") || !this.canOpen()) return;
      event.preventDefault();
      this.open(document.activeElement as HTMLElement | null);
    });
    this.query.addEventListener("compositionstart", () => { this.composing = true; });
    this.query.addEventListener("compositionend", () => { this.composing = false; });
    this.query.addEventListener("input", () => {
      this.pending?.abort();
      this.pending = undefined;
      this.active = undefined;
      this.failed = false;
      this.render(true);
    });
    this.dialog.addEventListener("keydown", (event) => this.key(event));
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (!this.composing) this.close();
    });
    this.dialog.querySelector("#search-close")!.addEventListener("click", () => this.close());
    this.list.addEventListener("click", (event) => {
      const option = (event.target as Element).closest<HTMLElement>("[data-worktree]");
      if (option) void this.choose(option.dataset.worktree!);
    });
  }

  show(rooms: Room[]) {
    this.rooms = rooms;
    this.button.disabled = rooms.length === 0;
    if (this.dialog.open) this.render();
  }

  private canOpen() {
    return !this.button.disabled && !document.querySelector("dialog[open]");
  }

  private open(opener: HTMLElement | null) {
    if (!this.canOpen()) return;
    this.opener = opener;
    this.query.value = "";
    this.composing = this.failed = false;
    this.active = undefined;
    openModal(this.dialog);
    this.query.focus();
    this.render(true);
  }

  private close() {
    this.pending?.abort();
    this.pending = undefined;
    this.dialog.close();
    const opener = this.opener;
    this.opener = null;
    if (opener?.getClientRects().length && !opener.matches(":disabled")) opener.focus({ preventScroll: true });
    if (document.activeElement === document.body) {
      if (this.button.disabled) this.fallback();
      else this.button.focus({ preventScroll: true });
    }
  }

  private options() {
    return [...this.list.querySelectorAll<HTMLElement>("[data-worktree]")];
  }

  private key(event: KeyboardEvent) {
    if (event.isComposing || this.composing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      return;
    }
    if (event.target !== this.query || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (this.active && !event.repeat) void this.choose(this.active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const options = this.options();
      if (!options.length) return;
      event.preventDefault();
      const at = options.findIndex((option) => option.dataset.worktree === this.active);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const first = step > 0 ? 0 : options.length - 1;
      this.select(options[at < 0 ? first : (at + step + options.length) % options.length], true);
    }
  }

  private select(option?: HTMLElement, scroll = false) {
    this.active = option?.dataset.worktree;
    for (const row of this.options()) {
      const selected = String(row === option);
      if (row.getAttribute("aria-selected") !== selected) row.setAttribute("aria-selected", selected);
    }
    if (option) {
      if (this.query.getAttribute("aria-activedescendant") !== option.id) this.query.setAttribute("aria-activedescendant", option.id);
      if (scroll) option.scrollIntoView({ block: "nearest" });
    } else this.query.removeAttribute("aria-activedescendant");
  }

  private render(newQuery = false) {
    const words = searchable(this.query.value).trim().split(/\s+/).filter(Boolean);
    const matches = this.rooms.flatMap((room) => {
      const { outside } = room;
      const fields = outside ? [room.name, folderName(outside.folder), agentName(room.agent) ?? "", t.outside.mark]
        : room.git === false ? [room.name] : [room.name, branchName(room), room.project];
      const index = searchable(fields.join(" "));
      return words.every((word) => index.includes(word))
        ? [{ id: room.id, name: room.name, detail: outside ? `${agentName(room.agent)} · ${t.outside.mark}` : room.git === false ? t.states[room.state] : `${room.project} · ${branchName(room)} · ${t.states[room.state]}` }]
        : [];
    });
    const shown = JSON.stringify(matches);
    const changed = this.shown !== shown;
    if (changed) {
      this.shown = shown;
      this.list.replaceChildren(...matches.map(({ id, name, detail }, index) => {
        const row = document.createElement("li");
        row.id = `search-result-${index}`;
        row.dataset.worktree = id;
        row.setAttribute("role", "option");
        const title = document.createElement("strong");
        title.textContent = name;
        const context = document.createElement("span");
        context.textContent = detail;
        row.append(title, context);
        return row;
      }));
      this.list.hidden = !matches.length;
      this.query.setAttribute("aria-expanded", String(matches.length > 0));
    }
    const options = this.options();
    if (newQuery) this.list.scrollTop = 0;
    const kept = options.find((option) => option.dataset.worktree === this.active);
    this.select(kept ?? (newQuery ? options[0] : undefined), changed && !!kept);
    const message = this.pending ? t.searchChecking : this.failed ? t.searchUnavailable :
      matches.length ? t.searchMatches(matches.length) : t.searchEmpty;
    if (this.status.textContent !== message) this.status.textContent = message;
  }

  private async choose(id: string) {
    if (this.pending) return;
    const request = this.pending = new AbortController();
    this.failed = false;
    this.render();
    const verified = await this.verify();
    if (request.signal.aborted) return;
    this.pending = undefined;
    if (!verified) {
      this.failed = true;
      this.render();
      return;
    }
    const target = this.find(id);
    this.close();
    if (target) this.reveal(target.id);
    else this.missing();
  }
}
