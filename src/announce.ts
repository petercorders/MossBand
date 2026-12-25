// Says short sentences to assistive technology without moving the focus. A modal dialog hides the
// rest of the page from it, so a sentence goes to the region inside the dialog, or waits for its end.
export class Announcer {
  private readonly late = new Map<string, () => string>();

  constructor(private readonly page: HTMLElement) {
    document.addEventListener("close", () => {
      const late = [...this.late];
      this.late.clear();
      for (const [about, text] of late) this.say(text, about);
    }, true);
  }

  // Only the last sentence about the same thing waits.
  say(text: () => string, about = text()) {
    const open = document.querySelectorAll("dialog[open]");
    const region = open.length ? open.length === 1 && open[0].querySelector("[role=log]") : this.page;
    if (!region) {
      this.late.set(about, text);
      return;
    }
    // A new line is read once, also when it says the same as the last one. It leaves again so that
    // nobody finds old news while reading the page.
    const line = document.createElement("p");
    line.textContent = text();
    region.append(line);
    setTimeout(() => line.remove(), 10_000);
  }

  // What waits to be said about it is no longer so. Answers whether there was anything.
  forget(about: string) {
    return this.late.delete(about);
  }
}
