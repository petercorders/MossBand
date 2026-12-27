import { openModal } from "./modal";
import "./forest-settings.css";

export function forestSettings(apply: Record<"always-day" | "always-clear" | "southern-seasons", (enabled: boolean) => void>) {
  const opener = document.querySelector<HTMLButtonElement>("#forest-settings")!;
  const dialog = document.querySelector<HTMLDialogElement>("#forest-settings-dialog")!;
  const inputs = (["always-day", "always-clear", "southern-seasons"] as const).map((id) => {
    const input = document.querySelector<HTMLInputElement>(`#${id}`)!;
    // Keep the keys used by the three original forest buttons.
    const key = `agent-office.${id}`;
    try {
      input.checked = localStorage.getItem(key) === "true";
    } catch { /* The controls still work for this window. */ }
    input.addEventListener("change", () => {
      apply[id](input.checked);
      try {
        localStorage.setItem(key, String(input.checked));
      } catch { /* The next window uses the default. */ }
    });
    return input;
  });
  const choices = () => [inputs[0].checked, inputs[1].checked, inputs[2].checked] as const;
  opener.addEventListener("click", () => openModal(dialog));
  dialog.addEventListener("close", () => {
    if (!opener.hidden) opener.focus({ preventScroll: true });
  });
  return {
    choices,
    hide(hidden: boolean) {
      opener.hidden = hidden;
      if (hidden && dialog.open) dialog.close();
    },
  };
}
