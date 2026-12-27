// The way back from a damaged project list: what the backup holds, and one button that puts it back.
import { invoke } from "@tauri-apps/api/core";
import { openModal } from "./modal";
import { onLanguage } from "./language";
import { errorText, type Damage, type Said } from "./model";
import { language, t } from "./text";

function byId<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

export class RestoreQuestion {
  private readonly dialog = byId<HTMLDialogElement>("restore-dialog");
  private readonly text = byId("restore-text");
  private readonly saved = byId("restore-saved");
  private readonly skipped = byId("restore-skipped");
  private readonly list = byId("restore-list");
  private readonly status = byId("restore-status");
  private readonly agree = byId<HTMLButtonElement>("restore-agree");
  private readonly stay = byId<HTMLButtonElement>("restore-stay");
  private latest?: Damage;
  // What is on the screen, and so what the button agrees to. Newer answers wait until it is refused.
  private shown?: Damage;
  private sending = false;
  private news?: Said;

  constructor(
    private readonly update: () => Promise<void>,
    private readonly restored: (kept: string | null) => void,
    private readonly closed: () => void,
  ) {
    onLanguage(() => this.render());
    this.stay.addEventListener("click", () => this.dialog.close());
    this.agree.addEventListener("click", () => void this.restore());
    this.dialog.addEventListener("cancel", (event) => { if (this.sending) event.preventDefault(); });
    // A second Escape closes a dialog whatever its cancel listener says.
    this.dialog.addEventListener("keydown", (event) => {
      if (this.sending && event.key === "Escape") event.preventDefault();
    });
    this.dialog.addEventListener("close", () => { if (!this.dialog.open) this.closed(); });
  }

  show(damage?: Damage) {
    this.latest = damage;
  }

  open() {
    if (this.dialog.open || !this.latest?.backup) return;
    this.shown = this.latest;
    this.news = undefined;
    this.render();
    openModal(this.dialog, "alertdialog");
    this.list.scrollTop = 0;
    this.stay.focus();
  }

  private render() {
    this.text.textContent = this.shown?.missing ? t.restoreMissingText : t.restoreText;
    const backup = this.shown?.backup;
    const skipped = this.shown?.skipped ?? 0;
    this.saved.textContent = backup ? t.restoreSaved(
      new Date(backup.saved).toLocaleString(language, { dateStyle: "long", timeStyle: "short" }), backup.projects.length) : "";
    this.skipped.textContent = skipped ? t.restoreSkipped(skipped) : "";
    this.skipped.hidden = !skipped;
    this.list.hidden = !backup;
    this.list.replaceChildren(...(backup?.projects ?? []).map(({ name, path }) => {
      const item = document.createElement("li");
      const title = document.createElement("strong");
      const place = document.createElement("p");
      title.textContent = name;
      place.className = "project-path";
      place.textContent = path;
      item.append(title, place);
      return item;
    }));
    this.agree.disabled = this.sending || !backup;
    this.stay.disabled = this.sending;
    const status = this.news?.() ?? "";
    if (this.status.textContent !== status) this.status.textContent = status;
  }

  private async restore() {
    const stamp = this.shown?.stamp;
    if (!stamp || this.sending) return;
    this.sending = true;
    this.news = () => t.restoring;
    this.render();
    // The disabled buttons drop the focus, and Escape would not reach the listener above.
    this.dialog.focus();
    try {
      const kept = await invoke<string | null>("projects_restore", { stamp });
      this.sending = false;
      this.restored(kept);
      this.dialog.close();
      await this.update();
    } catch (error) {
      await this.update();
      this.sending = false;
      // Either may have changed. What is there now is shown, and agreed to with another press.
      this.shown = this.latest;
      this.news = () => this.shown?.backup ? errorText(error) : `${errorText(error)} ${t.restoreNothing}`;
      this.render();
      this.stay.focus();
    }
  }
}
