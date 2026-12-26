// Which language the window speaks, and what has to happen when that changes. The choice is made in
// the menu bar, so that it never moves the focus.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { language, resolve, speak, t, type Choice } from "./text";

const key = "agent-office.language";
const spoken: (() => void)[] = [];
let choice: Choice = "system";
try {
  choice = known(localStorage.getItem(key));
} catch { /* Storage may be disabled. */ }

function known(value: unknown): Choice {
  return value === "ko" || value === "en" ? value : "system";
}

// Markup names its sentences: data-t is the text, and the others are attributes of the element.
export function fill(root: ParentNode) {
  const sentence = (name: string) => t[name as keyof typeof t] as string;
  for (const element of root.querySelectorAll<HTMLElement>("[data-t]")) element.textContent = sentence(element.dataset.t!);
  for (const [data, attribute] of [["t-label", "aria-label"], ["t-title", "title"], ["t-placeholder", "placeholder"]]) {
    for (const element of root.querySelectorAll(`[data-${data}]`)) {
      element.setAttribute(attribute, sentence(element.getAttribute(`data-${data}`)!));
    }
  }
}

// Called after the language has changed. Whoever writes a sentence into the page writes it again.
export function onLanguage(again: () => void) {
  spoken.push(again);
}

function apply() {
  const next = resolve(choice, navigator.language);
  const changed = next !== language;
  speak(next);
  document.documentElement.lang = next;
  if (changed) {
    fill(document);
    for (const again of spoken) again();
  }
  // Also without a change: macOS has already moved the check mark of the menu item.
  if (isTauri()) void invoke("language_set", {
    choice,
    words: t.menu,
    nudgeWords: [t.nudgeBody(1), t.nudgeBody("{count}")],
  }).catch(() => { /* The old menu stays. */ });
}

speak(resolve(choice, navigator.language));
fill(document);
apply();
if (isTauri()) {
  void listen<string>("language", ({ payload }) => {
    choice = known(payload);
    try {
      localStorage.setItem(key, choice);
    } catch { /* Storage may be disabled. */ }
    apply();
  }).catch(() => { /* The language of macOS stays. */ });
}
