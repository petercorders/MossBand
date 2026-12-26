// The forest changes by itself: worktrees leave, signs scroll away and buttons turn off. When that
// takes the control in focus, the page would drop the focus and the next Tab start from the top.
export function usable(element: HTMLElement) {
  return element.isConnected && element.getClientRects().length > 0 && !element.matches(":disabled");
}

// Call the result after a change. `elsewhere` moves the focus from a control that is gone.
export function keepFocus(elsewhere: (lost: HTMLElement) => void) {
  let held: HTMLElement | undefined;
  let queued = false;
  document.addEventListener("focusin", ({ target }) => { held = target as HTMLElement; });
  document.addEventListener("focusout", ({ target, relatedTarget }) => {
    if (relatedTarget) return;
    // The user left it for the page itself. Leaving the window does not count, and neither does a
    // control that is being taken away, which can only be seen a moment later.
    setTimeout(() => {
      if (held === target && document.activeElement === document.body && document.hasFocus() && usable(held!)) held = undefined;
    });
  });
  const check = () => {
    queued = false;
    const active = document.activeElement;
    // An open dialog keeps its own focus.
    if (!held || (active !== held && active !== document.body) || document.querySelector("dialog[open]")) return;
    // A busy button is only off until its request ends, and whoever sent that gives the focus back.
    if (!usable(held) && held.ariaBusy !== "true") elsewhere(held);
  };
  const later = () => {
    if (queued) return;
    queued = true;
    // After whatever moves the focus itself in the same step.
    setTimeout(check);
  };
  document.addEventListener("close", later, true);
  return later;
}
