// Before a finished worktree is removed: what goes, what stays, and everything that keeps it.
import { invoke } from "@tauri-apps/api/core";
import { openModal } from "./modal";
import { onLanguage } from "./language";
import { branchName, errorText, type Fault, type Room, type Said } from "./model";
import { t } from "./text";

// What src-tauri/src/workspace/removal.rs found.
interface Removal {
  branch: string | null;
  commit: string;
  blocks: Fault[];
  // Git deletes these without a word, so they need an agreement of their own.
  ignored: string[];
  commits: { hash: string; title: string }[];
  // Names this state. Removing is refused when it is another by then.
  stamp: string;
}

function byId<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

export class RemoveQuestion {
  private readonly dialog = byId<HTMLDialogElement>("remove-dialog");
  private readonly target = byId("remove-target");
  private readonly text = byId("remove-text");
  private readonly status = byId("remove-status");
  private readonly reasons = byId("remove-reasons");
  private readonly ignored = byId("remove-ignored");
  private readonly count = byId("remove-ignored-count");
  private readonly names = byId("remove-ignored-names");
  private readonly consent = byId<HTMLInputElement>("remove-consent");
  private readonly commits = byId("remove-commits");
  private readonly commitsCount = byId("remove-commits-count");
  private readonly commitsNames = byId("remove-commits-names");
  private readonly commitsConsent = byId<HTMLInputElement>("remove-commits-consent");
  private readonly error = byId("remove-error");
  private readonly agree = byId<HTMLButtonElement>("remove-agree");
  private readonly again = byId<HTMLButtonElement>("remove-again");
  private readonly stay = byId<HTMLButtonElement>("remove-stay");
  private room?: Room;
  // What is on the screen, and so what the button agrees to.
  private shown?: Removal;
  // Counts the looks. Only the last one is answered.
  private looks = 0;
  private looking = false;
  private sending = false;
  private failure?: Said;

  constructor(
    private readonly update: () => Promise<void>,
    // `forgotten` is false when a record of the worktree could not be cleared.
    private readonly removed: (room: Room, forgotten: boolean) => void,
    private readonly report: (text: Said) => void,
  ) {
    onLanguage(() => this.render());
    this.stay.addEventListener("click", () => this.dialog.close());
    this.again.addEventListener("click", () => {
      if (this.looking) return;
      this.failure = undefined;
      void this.look();
    });
    this.consent.addEventListener("change", () => this.render());
    this.commitsConsent.addEventListener("change", () => this.render());
    this.agree.addEventListener("click", () => void this.remove());
    this.dialog.addEventListener("cancel", (event) => { if (this.sending) event.preventDefault(); });
    // A second Escape closes a dialog whatever its cancel listener says.
    this.dialog.addEventListener("keydown", (event) => {
      if (this.sending && event.key === "Escape") event.preventDefault();
    });
    this.dialog.addEventListener("close", () => {
      if (this.dialog.open) return;
      // It was closed before what is left could be looked at.
      if (this.looking && this.failure) this.report(this.failure);
      this.looking = false;
      this.room = undefined;
      this.looks++;
    });
  }

  open(room: Room) {
    if (this.dialog.open) return;
    this.room = room;
    this.failure = undefined;
    this.again.hidden = true;
    void this.look();
    openModal(this.dialog, "alertdialog");
    this.dialog.scrollTop = this.names.scrollTop = this.commitsNames.scrollTop = 0;
    this.stay.focus();
  }

  private async look() {
    const look = ++this.looks;
    this.shown = undefined;
    this.consent.checked = this.commitsConsent.checked = false;
    this.looking = true;
    this.render();
    let gone: Said | undefined;
    try {
      const found = await invoke<Removal>("worktree_removal", { worktreeId: this.room!.id });
      if (look !== this.looks) return;
      this.shown = found;
    } catch (error) {
      if (look !== this.looks) return;
      gone = () => errorText(error);
    }
    this.looking = false;
    // After a removal that stopped halfway, what it said counts for more, and has to outlast the dialog.
    if (gone && this.failure) this.report(this.failure);
    this.failure ??= gone;
    this.render();
  }

  private render() {
    const { room, shown } = this;
    if (!room) return;
    const blocks = shown?.blocks ?? [];
    const free = !!shown && !blocks.length;
    const ignored = free ? shown.ignored : [];
    const commits = free ? shown.commits : [];
    setText(this.target, [room.name, room.path, `${room.project} · ${shown ? shown.branch ?? t.detached : branchName(room)}`].join("\n"));
    const commit = shown?.commit.slice(0, 12) ?? "";
    setText(this.text, free ? [t.removeGoes, shown.branch === null ? t.removeStaysDetached(commit) : t.removeStays(shown.branch, commit)].join("\n") : "");
    setText(this.status, this.sending ? t.removing : this.looking ? t.removeChecking : blocks.length ? t.removeBlocked : "");
    const reasons = blocks.map(errorText);
    if ([...this.reasons.children].map((item) => item.textContent).join("\n") !== reasons.join("\n")) {
      this.reasons.replaceChildren(...reasons.map((reason) => {
        const item = document.createElement("li");
        item.textContent = reason;
        return item;
      }));
    }
    this.reasons.hidden = !reasons.length;
    this.ignored.hidden = !ignored.length;
    setText(this.count, ignored.length ? t.removeIgnored(ignored.length) : "");
    setText(this.names, ignored.join("\n"));
    this.commits.hidden = !commits.length;
    setText(this.commitsCount, commits.length ? t.removeCommits(commits.length) : "");
    setText(this.commitsNames, commits.map(({ hash, title }) => `${hash} ${title}`).join("\n"));
    setText(this.error, this.failure?.() ?? "");
    this.consent.disabled = this.commitsConsent.disabled = this.stay.disabled = this.sending;
    this.agree.disabled = this.sending || !free || (ignored.length > 0 && !this.consent.checked)
      || (commits.length > 0 && !this.commitsConsent.checked);
    const held = document.activeElement;
    if (!this.looking) this.again.hidden = free;
    if ((held === this.again && this.again.hidden) || (held === this.agree && this.agree.disabled && !this.sending)) this.stay.focus();
  }

  private async remove() {
    const { room, shown } = this;
    if (!room || !shown || this.sending) return;
    this.sending = true;
    this.failure = undefined;
    this.render();
    // The disabled buttons drop the focus, and Escape would not reach the listener above.
    this.dialog.focus();
    try {
      const forgotten = await invoke<boolean>("worktree_remove", { worktreeId: room.id, expected: shown.stamp });
      this.sending = false;
      this.dialog.close();
      this.removed(room, forgotten);
    } catch (error) {
      this.sending = false;
      this.failure = () => errorText(error);
      // What is there now is shown, and agreed to with another press.
      const looked = this.look();
      this.stay.focus();
      await Promise.all([looked, this.update()]);
    }
  }
}

function setText(target: HTMLElement, text: string) {
  if (target.textContent !== text) target.textContent = text;
}
