import { invoke } from "@tauri-apps/api/core";

export function bindWebLink(
  button: HTMLButtonElement,
  destination: () => { url: string; current: () => boolean } | undefined,
  failed: () => void,
) {
  let opening = false;
  button.addEventListener("keydown", (event) => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  button.addEventListener("click", async (event) => {
    if (!event.isTrusted || event.detail > 1 || opening || button.hidden) return;
    const target = destination();
    if (!target?.current()) return;
    opening = true;
    button.setAttribute("aria-disabled", "true");
    try {
      await invoke("editor_web_link", { url: target.url });
    } catch {
      if (target.current()) failed();
    } finally {
      opening = false;
      button.removeAttribute("aria-disabled");
    }
  });
}
