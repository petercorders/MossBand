// The card of an empty forest: whether Git and Codex answer, and what to do when one does not.
import { invoke } from "@tauri-apps/api/core";
import { onLanguage } from "./language";
import { errorText, type Fault } from "./model";
import { t } from "./text";

type Tool = { state: "ready"; detail: string } | { state: "missing" } | { state: "broken"; detail: Fault };

interface Readiness {
  git: Tool;
  codex: Tool;
}

type Name = keyof Readiness;

// The version Mossband's waiting signals and activity sentences were checked with.
const checked = "0.180.0";

const commands: Record<Name, string> = { git: "/usr/bin/git --version", codex: "npm install -g @openai/codex" };

function describe(name: Name, tool: Tool) {
  const label = t.tool[tool.state];
  if (tool.state === "ready") {
    const other = name === "codex" && !tool.detail.split(/\s+/).includes(checked);
    return { label, text: other ? t.toolChecked(tool.detail, checked) : tool.detail, command: "" };
  }
  if (tool.state === "missing") {
    return name === "git" ? { label, text: t.gitMissing, command: "xcode-select --install" }
      : { label, text: t.codexMissing, command: commands.codex };
  }
  const help = name === "git" ? t.gitBroken : t.codexBroken;
  return { label, text: t.toolBroken(help, tool.detail.detail ?? errorText(tool.detail)), command: commands[name] };
}

export class SetupCard {
  private readonly card = document.getElementById("setup")!;
  private readonly summary = document.getElementById("setup-summary")!;
  private readonly check = document.getElementById("setup-check") as HTMLButtonElement;
  private running = false;
  private again = false;
  // The last answer. There is none before the first one and after a failed reading.
  private found?: Readiness;

  constructor(register: () => void) {
    this.check.addEventListener("click", () => void this.refresh());
    document.getElementById("setup-register")!.addEventListener("click", register);
    // Back from the terminal where something was installed. A window beside the app leaves the page
    // visible, so coming back to it is only a focus.
    const back = () => {
      if (!document.hidden && !this.card.hidden) void this.refresh();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    onLanguage(() => {
      if (this.card.hidden) return;
      this.render();
      if (this.running) this.summary.textContent = t.setupChecking;
    });
  }

  // `elsewhere` takes the focus when the card goes away with it.
  show(wanted: boolean, elsewhere: () => void) {
    if (wanted === !this.card.hidden) return;
    const focused = this.card.contains(document.activeElement);
    this.card.hidden = !wanted;
    if (wanted) void this.refresh();
    else if (focused) elsewhere();
  }

  private async refresh() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.check.setAttribute("aria-disabled", "true");
    this.summary.textContent = t.setupChecking;
    do {
      this.again = false;
      try {
        this.found = await invoke<Readiness>("readiness");
      } catch {
        this.found = undefined;
      }
      this.render();
    } while (this.again);
    this.running = false;
    this.check.removeAttribute("aria-disabled");
  }

  private render() {
    const readiness = this.found;
    for (const name of ["git", "codex"] as const) {
      const row = document.getElementById(`setup-${name}`)!;
      const found = readiness
        ? describe(name, readiness[name])
        : { label: t.tool.unknown, text: "", command: "" };
      row.dataset.state = readiness?.[name].state ?? "unknown";
      row.querySelector(".setup-label")!.textContent = found.label;
      row.querySelector(".setup-text")!.textContent = found.text;
      const command = row.querySelector("code")!;
      command.textContent = found.command;
      command.hidden = !found.command;
    }
    const missing = readiness && (["git", "codex"] as const).filter((name) => readiness[name].state !== "ready");
    this.summary.textContent = !missing
      ? t.setupUnread
      : missing.length
        ? missing.includes("git")
          ? t.setupGitFirst
          : t.setupCodexNeeded
        : t.setupReady;
  }
}
