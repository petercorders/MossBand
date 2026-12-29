import { lineLabel } from "./change-notes-panel";
import type { NoteTarget, PatchRow } from "./changes-notes";
import type { compareRows } from "./change-diff";

// The note model always uses the original patch indices, including in split view.
export function patchElements(rows: PatchRow[], comparison: ReturnType<typeof compareRows>, split: boolean, target?: NoteTarget) {
  function cell(index: number, side?: "old" | "next") {
    const { raw, line } = rows[index];
    const source = line || rows[index].hunk >= 0 && /^[ +\-]/.test(raw);
    const changed = line && raw[0] !== " ";
    const code = document.createElement("span");
    code.className = "changes-code-line";
    code.dataset.row = String(index);
    if (side) code.dataset.side = side;
    if (raw.startsWith("+")) code.classList.add("changes-plus");
    if (raw.startsWith("-")) code.classList.add("changes-minus");
    if (raw.startsWith("@@")) code.classList.add("changes-hunk");
    if (!source) {
      code.textContent = raw;
      return code;
    }
    code.dataset.old = line?.old?.toString() ?? "";
    code.dataset.next = line?.next?.toString() ?? "";
    if (rows[index + 1]?.raw.startsWith("\\ No newline at end of file")) code.dataset.noNewline = "";
    const marker = document.createElement("span");
    marker.className = "changes-marker";
    marker.ariaHidden = "true";
    marker.textContent = raw[0];
    code.append(marker);
    const parts = comparison.words.get(index);
    if (parts) {
      parts.forEach((part, i) => {
        if (i % 2 === 0) code.append(part);
        else {
          const mark = document.createElement("mark");
          mark.textContent = part;
          code.append(mark);
        }
      });
      code.append("\n");
    } else code.append(raw.slice(1));
    if (target && changed) {
      // WebKit does not start text selection inside native buttons.
      code.setAttribute("role", "button");
      code.tabIndex = -1;
      code.dataset.line = String(index);
      code.ariaPressed = "false";
      code.ariaLabel = `${lineLabel({ ...target, anchor: { lines: [line], before: [], after: [] } })} · ${line.text}`;
    }
    return code;
  }

  const layout = split ? comparison.pairs : rows.map((_, i) => [i] as const);
  return layout.map((indices) => {
    const row = document.createElement("div");
    row.className = "changes-row";
    if (indices.length === 1) row.append(cell(indices[0]));
    else {
      row.classList.add("changes-pair");
      if (indices[0] !== undefined) row.append(cell(indices[0], "old"));
      if (indices[1] !== undefined) row.append(cell(indices[1], "next"));
    }
    return row;
  });
}

// The browser's linear selection crosses both columns, inline notes and
// non-source rows. Clip to the selected characters on the starting side.
export function copyPatch(event: ClipboardEvent, patch: HTMLElement) {
  const selection = window.getSelection();
  if (!event.clipboardData || !selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!patch.contains(range.commonAncestorContainer)) return;
  const origin = selection.anchorNode;
  const start = (origin instanceof Element ? origin : origin?.parentElement)?.closest<HTMLElement>(".changes-code-line");
  if (!start && (origin instanceof Element ? origin : origin?.parentElement)?.closest(".changes-note-card")) return;
  const side = start?.dataset.side ?? "next";
  let text = "";
  for (const code of patch.querySelectorAll<HTMLElement>(".changes-code-line[data-old]")) {
    if (code.dataset.side && code.dataset.side !== side || !range.intersectsNode(code)) continue;
    const part = document.createRange();
    part.selectNodeContents(code);
    part.setStartAfter(code.firstChild!);
    if (part.compareBoundaryPoints(Range.START_TO_START, range) < 0) part.setStart(range.startContainer, range.startOffset);
    if (part.compareBoundaryPoints(Range.END_TO_END, range) > 0) part.setEnd(range.endContainer, range.endOffset);
    const selected = part.toString();
    // Git adds a line break before its diagnostic. It is absent from the source.
    text += code.hasAttribute("data-no-newline") ? selected.replace(/\n$/, "") : selected;
  }
  if (!text) return;
  event.preventDefault();
  event.clipboardData.setData("text/plain", text);
}
