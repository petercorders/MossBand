export const mac = typeof navigator === "undefined" || /Mac/i.test(navigator.platform);
export const windows = typeof navigator !== "undefined" && /^Win/i.test(navigator.platform);
export const shortcutModifier = mac ? "Meta" : "Control";

export function primaryShortcut(event: KeyboardEvent | MouseEvent) {
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function shortcutLabel(key: string, shift = false) {
  return mac ? (shift ? "⌘⇧" : "⌘") + key : (shift ? "Ctrl+Shift+" : "Ctrl+") + key;
}

export function editorShortcutAria(key: string) {
  return mac ? `Meta+${key} Control+${key}` : `Control+${key}`;
}
