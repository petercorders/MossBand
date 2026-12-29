import { defaultForestAudio, forestAudioKey, ForestAudio, readForestAudio, type ForestAudioStatus, type ForestSoundScene } from "./forest-audio";
import { onLanguage } from "./language";
import { focusIfLost, openModal } from "./modal";
import { t } from "./text";
import "./forest-settings.css";

export function forestSettings(apply: Record<"always-day" | "always-clear" | "southern-seasons", (enabled: boolean) => void>) {
  const opener = document.querySelector<HTMLButtonElement>("#forest-settings")!;
  const dialog = document.querySelector<HTMLDialogElement>("#forest-settings-dialog")!;
  const sceneControls = dialog.querySelectorAll<HTMLElement>("[data-scene-setting]");
  const updateAuto = dialog.querySelector<HTMLInputElement>("#update-auto")!;
  const close = dialog.querySelector<HTMLButtonElement>('form[method="dialog"] button:not([type])')!;
  const sound = document.querySelector<HTMLInputElement>("#forest-sound")!;
  const volume = document.querySelector<HTMLInputElement>("#forest-volume")!;
  const amount = document.querySelector<HTMLOutputElement>("#forest-volume-value")!;
  const status = document.querySelector<HTMLElement>("#forest-sound-status")!;
  const retry = document.querySelector<HTMLButtonElement>("#forest-sound-retry")!;
  let result: ForestAudioStatus = "quiet";
  const renderStatus = () => {
    const message = result === "quiet" ? "" : result === "starting" ? t.forestSoundStarting
      : result === "gesture" ? t.forestSoundGesture : t.forestSoundUnavailable;
    status.textContent = message;
    if (document.activeElement === retry && (result === "quiet" || result === "starting")) sound.focus();
    retry.hidden = result === "quiet" || result === "starting";
  };
  const audio = new ForestAudio((next) => { result = next; renderStatus(); });
  let soundOptions = defaultForestAudio;
  try {
    soundOptions = readForestAudio(localStorage.getItem(forestAudioKey));
  } catch { /* The controls still work for this window. */ }
  sound.checked = soundOptions.enabled;
  volume.value = String(soundOptions.volume);
  const renderSound = () => {
    volume.disabled = !sound.checked;
    amount.value = `${volume.value}%`;
  };
  const changeSound = () => {
    renderSound();
    const preferences = { enabled: sound.checked, volume: volume.valueAsNumber };
    audio.setPreferences(preferences);
    try {
      localStorage.setItem(forestAudioKey, JSON.stringify(preferences));
    } catch { /* The next window uses the default. */ }
  };
  sound.addEventListener("change", changeSound);
  volume.addEventListener("input", changeSound);
  retry.addEventListener("click", () => audio.retry());
  onLanguage(renderStatus);
  renderSound();
  audio.setPreferences(soundOptions);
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
    if (!opener.hidden) focusIfLost(opener);
  });
  return {
    choices,
    listen(canvas: HTMLCanvasElement, read: () => ForestSoundScene) { audio.watch(canvas, read); },
    hideSceneControls(hidden: boolean) {
      const focused = document.activeElement;
      for (const control of sceneControls) control.hidden = hidden;
      if (hidden && dialog.open && [...sceneControls].some((control) => control.contains(focused))) {
        (updateAuto.getClientRects().length ? updateAuto : close).focus();
      }
    },
  };
}
