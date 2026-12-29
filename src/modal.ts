// WebKit leaves some modal dialogs out of the accessibility tree: 6 and 9 of 48 starts in two runs
// of scripts/qa/dialog_tree.py. The page behind is hidden from it as well, so assistive technology finds
// an empty window under a dialog that looks right. A role that changes while the dialog is open makes
// WebKit take the dialog in again. In the same task as the opening that did not help every time, and
// right after it in one measurement of two, so it waits longer than any opening took.
const SETTLED = 200;
const waiting = new WeakMap<HTMLDialogElement, number>();

// The browser gives focus back when a dialog closes, and the close event comes later. By then the person
// may have moved on, so this only steps in when nothing holds the focus.
export function focusIfLost(target: HTMLElement) {
  if (!document.activeElement || document.activeElement === document.body) target.focus({ preventScroll: true });
}

export function openModal(dialog: HTMLDialogElement, role: "dialog" | "alertdialog" = "dialog") {
  clearTimeout(waiting.get(dialog));
  dialog.removeAttribute("role");
  dialog.showModal();
  waiting.set(dialog, window.setTimeout(() => dialog.setAttribute("role", role), SETTLED));
}
