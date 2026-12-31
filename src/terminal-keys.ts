// Windows copies with Ctrl+C and pastes with Ctrl+V, in a terminal too. Without a selection Ctrl+C
// stays the interrupt. macOS has Command for both, and Linux keeps every Ctrl key for the terminal.
type Key = Pick<KeyboardEvent, "type" | "keyCode" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">;

// The key code is what xterm itself reads for a Ctrl key, whatever the keyboard language is.
export function clipboardKey(event: Key, windows: boolean, selected: boolean): "copy" | "paste" | undefined {
  // AltGr arrives as Ctrl+Alt and types a character.
  if (!windows || event.type !== "keydown" || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
  if (event.keyCode === 67 && selected) return "copy";
  if (event.keyCode === 86) return "paste";
}
