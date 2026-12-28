// The keys of the user's own resident. The arrow keys walk and Enter talks, but only while the forest
// has the focus: a terminal, an editor, a field, a list or a dialog keeps every key for itself.
// Letters do nothing, so a word that was meant for a terminal never sends anybody walking.
import type { Spot } from "./ground";

export type KeyChange = "press" | "repeat" | "release";

const arrows: Record<string, Spot> = {
  ArrowLeft: { x: -1, z: 0 }, ArrowRight: { x: 1, z: 0 }, ArrowUp: { x: 0, z: -1 }, ArrowDown: { x: 0, z: 1 },
};

const map = document.getElementById("map")!;
const panel = document.getElementById("terminal-panel")!;

// Nothing in focus counts as the forest, except beside a session, where the keys were meant for that.
function inForest(target: Element | null) {
  return !map.hidden && !document.querySelector("dialog[open]") &&
    (target === map || (target === document.body && !!panel.hidden));
}

// Whether Enter would talk to a resident now.
export const forestListens = () => inForest(document.activeElement);

export function watchWalkKeys(steer: (direction: Spot | undefined, key: KeyChange) => void, greet: () => boolean) {
  // In the order they went down. Two opposite keys leave the later one.
  const held: string[] = [];
  const direction = () => {
    const latest = [...held].reverse();
    const last = (keys: string[]) => arrows[latest.find((key) => keys.includes(key)) ?? ""];
    const x = last(["ArrowLeft", "ArrowRight"])?.x ?? 0;
    const z = last(["ArrowUp", "ArrowDown"])?.z ?? 0;
    return x || z ? { x, z } : undefined;
  };
  const release = () => {
    if (!held.length) return;
    held.length = 0;
    steer(undefined, "release");
  };
  document.addEventListener("keydown", (event) => {
    // macOS does not tell when a key is let go together with ⌘.
    if (event.key === "Meta") release();
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const target = event.target as Element;
    if (Object.hasOwn(arrows, event.key)) {
      // A sign, a resident or their speech bubble in focus is a place in the forest, and walking on leaves it.
      if (!inForest(target) && !(target.matches("#placards .desk, #robot-bubble button") && inForest(map))) return;
      event.preventDefault();
      const repeats = held.includes(event.key);
      if (event.repeat && !repeats) return;
      if (document.activeElement !== map) map.focus({ preventScroll: true });
      map.toggleAttribute("data-ring-seen", true);
      if (!repeats) held.push(event.key);
      steer(direction(), repeats ? "repeat" : "press");
    } else if (event.key === "Enter" && inForest(target) && !event.repeat && greet()) event.preventDefault();
  });
  document.addEventListener("keyup", ({ key }) => {
    const at = held.indexOf(key);
    if (at < 0) return;
    held.splice(at, 1);
    steer(direction(), "release");
  });
  // Whatever takes the focus also takes the keys that are still down.
  map.addEventListener("blur", release);
  // The ring around the forest tells where the keys go. Walking or a click shows as much, so it stays away
  // from then on until the focus comes in again. A window that loses the focus keeps its active element.
  map.addEventListener("pointerdown", () => { if (document.activeElement === map) map.toggleAttribute("data-ring-seen", true); });
  map.addEventListener("blur", () => { if (document.activeElement !== map) map.removeAttribute("data-ring-seen"); });
  window.addEventListener("blur", release);
}
