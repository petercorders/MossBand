// WebKit leaves some modal dialogs out of the accessibility tree: 6 and 9 of 48 starts in two runs
// of scripts/qa/dialog_tree.py. The page behind is hidden from it as well, so assistive technology finds
// an empty window under a dialog that looks right. A role that changes while the dialog is open makes
// WebKit take the dialog in again. In the same task as the opening that did not help every time, and
// right after it in one measurement of two, so it waits longer than any opening took.
const SETTLED = 200;
const waiting = new WeakMap<HTMLDialogElement, number>();

export function openModal(dialog: HTMLDialogElement, role: "dialog" | "alertdialog" = "dialog") {
  clearTimeout(waiting.get(dialog));
  dialog.removeAttribute("role");
  dialog.showModal();
  waiting.set(dialog, window.setTimeout(() => dialog.setAttribute("role", role), SETTLED));
}
