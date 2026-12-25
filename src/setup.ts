// The card of an empty forest: whether Git and Codex answer, and what to do when one does not.
import { invoke } from "@tauri-apps/api/core";

interface Tool {
  state: "ready" | "missing" | "broken";
  detail?: string;
}

interface Readiness {
  git: Tool;
  codex: Tool;
}

type Name = keyof Readiness;

// The version Mossband's waiting signals and activity sentences were checked with.
const checked = "0.180.0";

const fixes: Record<Name, { missing: string; broken: string; command: string }> = {
  git: {
    missing: "Apple 명령어 라인 도구가 필요합니다. 터미널에서 아래 명령을 실행해 설치한 뒤 다시 확인하세요.",
    broken: "Git이 응답하지 않습니다. 터미널에서 아래 명령의 안내를 따른 뒤 다시 확인하세요.",
    command: "/usr/bin/git --version",
  },
  codex: {
    missing: "터미널에서 아래 명령으로 설치한 뒤 다시 확인하세요. 설치했는데도 없다고 나오면 " +
      "~/.local/bin, ~/.codex/bin, ~/.volta/bin, /opt/homebrew/bin, /usr/local/bin처럼 앱이 찾는 폴더에 " +
      "codex가 있는지 확인하세요.",
    broken: "설치되어 있지만 실행되지 않습니다. 다시 확인해도 같으면 터미널에서 다시 설치하세요.",
    command: "npm install -g @openai/codex",
  },
};

function describe(name: Name, tool: Tool) {
  if (tool.state === "ready") {
    const version = tool.detail ?? "";
    const other = name === "codex" && !version.split(/\s+/).includes(checked);
    return {
      label: "준비됨",
      text: other ? `${version} · Mossband는 ${checked}에서 확인했습니다.` : version,
      command: "",
    };
  }
  const fix = fixes[name];
  const command = name === "git" && tool.state === "missing" ? "xcode-select --install" : fix.command;
  return {
    label: tool.state === "missing" ? "없음" : "실행 안 됨",
    text: tool.state === "broken" && tool.detail ? `${fix.broken} (${tool.detail})` : fix[tool.state],
    command,
  };
}

export class SetupCard {
  private readonly card = document.getElementById("setup")!;
  private readonly summary = document.getElementById("setup-summary")!;
  private readonly check = document.getElementById("setup-check") as HTMLButtonElement;
  private running = false;
  private again = false;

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
    this.summary.textContent = "Git과 Codex를 확인하는 중…";
    do {
      this.again = false;
      try {
        this.render(await invoke<Readiness>("readiness"));
      } catch {
        this.render();
      }
    } while (this.again);
    this.running = false;
    this.check.removeAttribute("aria-disabled");
  }

  private render(readiness?: Readiness) {
    for (const name of ["git", "codex"] as const) {
      const row = document.getElementById(`setup-${name}`)!;
      const found = readiness
        ? describe(name, readiness[name])
        : { label: "확인 못 함", text: "", command: "" };
      row.dataset.state = readiness?.[name].state ?? "unknown";
      row.querySelector(".setup-label")!.textContent = found.label;
      row.querySelector(".setup-text")!.textContent = found.text;
      const command = row.querySelector("code")!;
      command.textContent = found.command;
      command.hidden = !found.command;
    }
    const missing = readiness && (["git", "codex"] as const).filter((name) => readiness[name].state !== "ready");
    this.summary.textContent = !missing
      ? "확인하지 못했습니다. 다시 확인해 주세요."
      : missing.length
        ? missing.includes("git")
          ? "Git을 먼저 준비해야 프로젝트를 등록할 수 있습니다."
          : "프로젝트는 등록할 수 있습니다. Codex 세션을 시작하려면 Codex를 준비해야 합니다."
        : "준비됐습니다. Git 프로젝트를 등록하면 숲에 워크트리가 생깁니다.";
  }
}
