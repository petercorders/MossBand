import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const sizeKey = "agent-office.large-text";
const root = document.documentElement;
const contrast = matchMedia("(prefers-contrast: more)");
const transparency = matchMedia("(prefers-reduced-transparency: reduce)");

export function terminalAppearance() {
  const high = contrast.matches;
  return {
    fontSize: root.hasAttribute("data-large-text") ? 16 : 13,
    minimumContrastRatio: high ? 4.5 : 1,
    theme: high
      ? { background: "#101c16", foreground: "#ffffff", cursor: "#ffe5aa", selectionBackground: "#4e6357" }
      : { background: "#15251d", foreground: "#e8e5d7", cursor: "#f6cf92", selectionBackground: "#526f5d" },
  };
}

export function watchDisplay(button: HTMLButtonElement, changed: () => void) {
  function applySize(large: boolean) {
    root.toggleAttribute("data-large-text", large);
    button.ariaPressed = String(large);
  }
  try {
    applySize(localStorage.getItem(sizeKey) === "true");
  } catch { /* This window can still change its size. */ }
  button.addEventListener("click", () => {
    const large = !root.hasAttribute("data-large-text");
    applySize(large);
    try {
      localStorage.setItem(sizeKey, String(large));
    } catch { /* The next window uses its usual size. */ }
    changed();
  });
  contrast.addEventListener("change", changed);

  let nativeReduction = false;
  function reduce() {
    root.toggleAttribute("data-reduce-transparency", transparency.matches || nativeReduction);
  }
  transparency.addEventListener("change", reduce);
  reduce();
  if (isTauri()) {
    let latest = 0;
    const fromMac = (reduced: boolean) => {
      nativeReduction = reduced === true;
      reduce();
    };
    const read = async () => {
      const request = ++latest;
      try {
        const reduced = await invoke<boolean>("display_preferences");
        if (request === latest) fromMac(reduced);
      } catch { /* WebKit can still report its own preference. */ }
    };
    // WKWebView may not expose reduced transparency as a media query. Read the current Mac
    // preference after subscribing, and recheck on focus in case a notification was missed.
    void listen<boolean>("display-preferences", ({ payload }) => {
      latest++;
      fromMac(payload);
    }).then(read, read);
    window.addEventListener("focus", () => void read());
  }
}
