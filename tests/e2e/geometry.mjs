// Keep this function self-contained so it can also run inside the macOS webview.
export function forestGeometry() {
  const rect = (node) => node.getBoundingClientRect().toJSON();
  const visible = (node) => node && node.getClientRects().length && getComputedStyle(node).visibility === "visible";
  const one = (selector) => {
    const node = document.querySelector(selector);
    return visible(node) ? rect(node) : null;
  };
  const inside = (a, b) => a.left >= b.left - 0.5 && a.top >= b.top - 0.5 &&
    a.right <= b.right + 0.5 && a.bottom <= b.bottom + 0.5;
  const hits = (a, b) => a && b && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
  const labels = [...document.querySelectorAll("#placards .desk-label")].filter(visible).map((node) => ({
    ...rect(node), name: node.lastElementChild.textContent, kind: node.parentElement.className,
  }));
  const floor = one("#floor");
  const bubble = one("#robot-bubble");
  const toggle = one("#attention-toggle");
  const list = one("#attention-list");
  const panel = one("#terminal-panel");
  const preview = one("#sign-preview");
  const screen = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const buttonEdges = [];
  const coveredButtons = [];
  const buttons = [...document.querySelectorAll("button")].filter(visible).flatMap((node) => {
    const box = rect(node);
    const scrolls = node.closest("#attention-list, #waiting-list, #desk-list, .editor");
    if (scrolls && !hits(box, rect(scrolls))) return [];
    const id = node.id || node.dataset.desk || node.dataset.caller || node.className || node.textContent;
    if (!scrolls && !inside(box, screen)) buttonEdges.push(id);
    if (bubble && node.closest(".robot-actions") && !inside(box, bubble)) buttonEdges.push(id);
    const scrollport = scrolls ? rect(scrolls) : screen;
    const left = scrollport.left + (scrolls?.clientLeft ?? 0);
    const top = scrollport.top + (scrolls?.clientTop ?? 0);
    const right = scrolls ? left + scrolls.clientWidth : scrollport.right;
    const bottom = scrolls ? top + scrolls.clientHeight : scrollport.bottom;
    const x = (Math.max(box.left, left) + Math.min(box.right, right)) / 2;
    const y = (Math.max(box.top, top) + Math.min(box.bottom, bottom)) / 2;
    if (!node.matches(".resident") && x >= left && x <= right && y >= top && y <= bottom) {
      const hit = document.elementFromPoint(x, y);
      if (hit && !node.contains(hit) && hit !== scrolls) coveredButtons.push({ id, hit: hit.id || hit.className || hit.tagName });
    }
    return [{ id, width: box.width, height: box.height }];
  });
  const overlaps = labels.flatMap((a, i) => labels.slice(i + 1).filter((b) => hits(a, b)).map((b) => [a, b]));
  const overBubble = labels.filter((label) => hits(label, bubble));
  const overlays = { bubble, toggle, list, panel, preview };
  const cut = labels.filter((label) => floor && !inside(label, floor)).map((label) => label.name)
    .concat(Object.entries(overlays).filter(([, box]) => box && !inside(box, screen)).map(([name]) => name));
  return {
    labels: labels.length, pairs: overlaps.map(([a, b]) => [a.name, b.name]),
    bubble: overBubble.length,
    preview: labels.filter((label) => hits(label, preview)).length,
    ...(overlaps.length || overBubble.length ? { overlaps, overBubble, bubbleBox: bubble } : {}),
    attention: labels.reduce((count, label) => count + Number(Boolean(hits(label, toggle))) + Number(Boolean(hits(label, list))), 0),
    edges: cut.length, cut,
    layout: Object.entries(overlays).flatMap(([name, a], i) => Object.entries(overlays).slice(i + 1)
      .filter(([, b]) => hits(a, b)).map(([other]) => `${name}/${other}`)),
    listFloor: Boolean(hits(list, floor)), floorPanel: Boolean(hits(floor, panel)),
    buttons: buttons.length, buttonEdges, coveredButtons,
    minButton: Math.min(...buttons.flatMap(({ width, height }) => [width, height])),
    undersized: buttons.filter(({ width, height }) => Math.min(width, height) < 23.95),
    smallPrimary: buttons.filter(({ id, width, height }) => ["add-desk", "robot-open", "terminal-start", "terminal-resume", "attention-toggle"].includes(id) && Math.min(width, height) < 27.95),
  };
}

export const windowSizes = [[720, 560], [840, 600], [1280, 840], [1728, 1117]];

export function fishingFixture(count, locale, long) {
  const korean = locale === "ko-KR";
  const project = korean ? "숲" : "Forest";
  const names = Array.from({ length: count }, (_, i) => {
    const name = `${korean ? "일터" : "Worktree"}-${String(i + 1).padStart(2, "0")}`;
    return name + (long ? korean ? "-아주-긴-이름으로-나뉜-작업-브랜치" : "-a-very-long-forest-maintenance-branch" : "");
  });
  // The four multiples of four fill the first fishing site in the 16-resident case.
  const order = names.map((_, i) => i).sort((a, b) => (b % 4) - (a % 4) || a - b);
  const seats = order.map((i, at) => ({ id: `w${i}`, project, kind: "fish", site: 1 + Math.floor(at / 4), seat: at % 4 }));
  return { names, project, seats, locale };
}
