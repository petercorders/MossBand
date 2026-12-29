import type { Garden } from "./garden";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { t } from "./text";

export function gardenControls(garden: Garden, cleared: () => void) {
  const opener = document.querySelector<HTMLButtonElement>("#garden-clear")!;
  const dialog = document.querySelector<HTMLDialogElement>("#garden-confirm")!;
  const cancel = dialog.querySelector<HTMLButtonElement>("#garden-confirm-cancel")!;
  const status = document.querySelector("#garden-clear-status")!;
  let result: keyof typeof t.gardenClearResult | undefined;

  const refresh = () => {
    const note = result ? t.gardenClearResult[result] : "";
    const storage = garden.status === "ready" ? "" : t.gardenStorage[garden.status];
    const text = [note, storage].filter(Boolean).join(" ");
    if (status.textContent !== text) status.textContent = text;
  };
  opener.addEventListener("click", () => {
    openModal(dialog, "alertdialog");
    cancel.focus({ preventScroll: true });
  });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (!dialog.open) opener.focus({ preventScroll: true });
  });
  dialog.querySelector("#garden-confirm-clear")!.addEventListener("click", () => {
    result = garden.clear() ? "cleared" : "failed";
    if (result === "cleared") cleared();
    dialog.close();
    refresh();
  });
  onLanguage(refresh);
  refresh();
  return refresh;
}
