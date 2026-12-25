import { onLanguage } from "./language";
import { openModal } from "./modal";
import { t } from "./text";

// A Codex process that quitting would end.
export interface EndingSession {
  id: number;
  state: "running" | "unknown";
  waiting: boolean;
}

// Undefined when the sessions could not be read.
export function describeQuit(sessions: EndingSession[] | undefined) {
  if (!sessions) return `${t.quitUnread}\n${t.quitFilesStay}`;
  if (!sessions.length) return t.quitNone;
  const unknown = sessions.filter(({ state }) => state === "unknown").length;
  const waiting = sessions.filter((session) => session.state === "running" && session.waiting).length;
  const running = sessions.length - unknown - waiting;
  const parts = [
    running && t.quitRunning(running),
    waiting && t.quitWaiting(waiting),
    unknown && t.quitUnknown(unknown),
  ].filter(Boolean);
  return `${parts.join(" ")}\n${t.quitEnds(sessions.length)} ${t.quitFilesStay}`;
}

// Asks once before quitting ends a session, and follows the sessions while it asks.
export class QuitGuard {
  private readonly dialog = document.getElementById("quit-dialog") as HTMLDialogElement;
  private readonly text = document.getElementById("quit-text")!;
  private readonly agree = document.getElementById("quit-agree") as HTMLButtonElement;
  private readonly stay = document.getElementById("quit-stay") as HTMLButtonElement;
  private asking = false;
  private shown?: EndingSession[];

  constructor(
    private readonly list: () => Promise<EndingSession[]>,
    // Refuses when a session is running that is not among these.
    private readonly approve: (ids: number[]) => Promise<boolean>,
    private readonly interval = 1000,
  ) {
    onLanguage(() => { if (this.dialog.open) this.render(); });
  }

  async confirm() {
    if (this.asking) return false;
    this.asking = true;
    try {
      if (await this.approve([]).catch(() => false)) return true;
      await this.follow();
      return await this.ask();
    } finally {
      this.asking = false;
    }
  }

  private ask() {
    return new Promise<boolean>((resolve) => {
      const done = new AbortController();
      const { signal } = done;
      let timer = 0;
      // While the agreement is on its way only its answer decides: staying could not take it back.
      let sending = false;
      const send = (value: boolean) => {
        sending = this.agree.disabled = this.stay.disabled = value;
      };
      const poll = () => {
        timer = window.setTimeout(async () => {
          if (!sending) await this.follow();
          if (!signal.aborted) poll();
        }, this.interval);
      };
      const finish = (agreed: boolean) => {
        if (signal.aborted) return;
        done.abort();
        send(false);
        clearTimeout(timer);
        resolve(agreed);
        this.dialog.close();
      };
      // Closing means staying. The close event comes late, and a request to quit before it would be
      // taken for a second one, so the button and Escape answer at once. The event may then arrive
      // when the dialog is open again.
      this.stay.addEventListener("click", () => finish(false), { signal });
      // WebKit sends the keypress of an Escape to whatever has the focus once the dialog is closed,
      // and the terminal would pass it to Codex and interrupt its turn. Preventing the key stops that.
      this.dialog.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        if (!sending) finish(false);
      }, { signal });
      this.dialog.addEventListener("cancel", (event) => { if (sending) event.preventDefault(); else finish(false); }, { signal });
      // A second Escape closes a dialog whatever the page says, so it is opened again while sending.
      this.dialog.addEventListener("close", () => {
        if (this.dialog.open) return;
        if (sending) openModal(this.dialog, "alertdialog"); else finish(false);
      }, { signal });
      this.agree.addEventListener("click", async () => {
        const shown = this.shown;
        // What could not be read was agreed to as a whole.
        if (!shown) return finish(true);
        send(true);
        if (await this.approve(shown.map(({ id }) => id)).catch(() => false)) return finish(true);
        send(false);
        // The close event comes late, so a refusal may find the dialog gone before it was reopened.
        if (!this.dialog.open) openModal(this.dialog, "alertdialog");
        this.stay.focus();
        await this.follow();
      }, { signal });
      openModal(this.dialog, "alertdialog");
      poll();
    });
  }

  private async follow() {
    this.shown = await this.list().catch(() => undefined);
    this.render();
  }

  private render() {
    const text = describeQuit(this.shown);
    if (this.text.textContent !== text) this.text.textContent = text;
    this.agree.textContent = this.shown?.length === 0 ? t.quitNow : t.quitAgree;
  }
}
