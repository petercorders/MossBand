import { invoke } from "@tauri-apps/api/core";
import { OfficeScene, deskButton, updateDeskButton } from "./office";
import { errorText, sectionName, states, type Desk, type Room, type Section, type Snapshot } from "./model";
import { WorktreeTerminal } from "./terminal";
import "./style.css";

function element<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

const stage = element("stage");
const map = element("map");
const deskList = element("desk-list");
const picker = element<HTMLSelectElement>("room-select");
const addDesk = element<HTMLButtonElement>("add-desk");
const refresh = element<HTMLButtonElement>("refresh");
const previous = element<HTMLButtonElement>("previous");
const next = element<HTMLButtonElement>("next");
const position = element("map-position");
const connection = element("connection");
const notice = element("notice");
const empty = element("empty");
const register = element<HTMLButtonElement>("register");
const bubble = element("robot-bubble");
const robotTitle = element("robot-title");
const robotStatus = element("robot-status");
const robotDot = element("robot-dot");
const robotOpen = element<HTMLButtonElement>("robot-open");
const createDialog = element<HTMLDialogElement>("create-dialog");
const createForm = element<HTMLFormElement>("create-form");
const createName = element<HTMLInputElement>("create-name");
const createSubmit = element<HTMLButtonElement>("create-submit");
const createCancel = element<HTMLButtonElement>("create-cancel");
const createError = element("create-error");
const roomOrderKey = "agent-office.village-room-order";

const fallbackDesks = new Map<string, { group: HTMLElement; button: HTMLButtonElement }>();
let sections: Section[] = [];
let sectionsById = new Map<string, Section>();
let snapshot: Snapshot | undefined;
let roomOrder = readRoomOrder();
let locationId: string | undefined;
let selectedId: string | undefined;
let selectedResident: HTMLButtonElement | undefined;
let shown = "";
let picking = "";
let refreshTask: Promise<void> | undefined;
let queuedRefresh = false;
let creating = false;
let createBase: Room | undefined;
let refreshTimer: number | undefined;
let problem = "";
let eventMessage = "";
let gridFallback = false;
let scene: OfficeScene | undefined;
let editor: import("./editor").WorktreeEditor | undefined;

function readRoomOrder(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(roomOrderKey) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function findSection(id: string | undefined) {
  return id === undefined ? undefined : sectionsById.get(id);
}

function findButton(id: string) {
  return gridFallback ? fallbackDesks.get(id)?.button : scene?.button(id);
}

function restoreDeskFocus(desk?: Desk) {
  if (desk && selectedId === desk.id) {
    if (bubble.hidden) {
      goToRoom(sections.findIndex(({ room }) => room.id === desk.id));
      renderSelection();
    }
    if (!bubble.hidden) {
      robotOpen.focus({ preventScroll: true });
      return;
    }
  }
  const button = desk && findButton(desk.id);
  (button && !button.hidden ? button : picker.disabled ? register : picker).focus({ preventScroll: true });
}

const terminal = new WorktreeTerminal(restoreDeskFocus, async (room, isCurrent) => {
  const { WorktreeEditor } = await import("./editor");
  if (!isCurrent()) return;
  editor ??= new WorktreeEditor((closedRoom) => {
    if (terminal.hasRoom(closedRoom)) terminal.focusFiles();
    else restoreDeskFocus();
  });
  await editor.ready;
  if (isCurrent()) editor.open(room);
}, openCreate, () => void update());

function selectDesk(id: string, anchor?: HTMLButtonElement) {
  if (!findSection(id)) return;
  if (selectedId) findButton(selectedId)?.setAttribute("aria-expanded", "false");
  selectedResident?.setAttribute("aria-expanded", "false");
  selectedResident = anchor;
  selectedId = locationId = id;
  if (!gridFallback) scene?.keepInView(sections.findIndex(({ room }) => room.id === id));
  renderNavigation();
  renderSelection();
  robotOpen.focus({ preventScroll: true });
}

function clearSelection(restoreFocus = false) {
  const section = findSection(selectedId);
  if (selectedId) findButton(selectedId)?.setAttribute("aria-expanded", "false");
  selectedResident?.setAttribute("aria-expanded", "false");
  selectedResident = undefined;
  selectedId = undefined;
  bubble.hidden = true;
  if (restoreFocus) restoreDeskFocus(section?.desk);
}

function renderSelection() {
  const section = findSection(selectedId);
  const desk = section && findButton(section.room.id);
  const resident = selectedResident?.isConnected && !selectedResident.hidden ? selectedResident : undefined;
  const button = resident ?? desk;
  if (!resident) selectedResident?.setAttribute("aria-expanded", "false");
  else desk?.setAttribute("aria-expanded", "false");
  if (!section || !button || button.hidden) {
    button?.setAttribute("aria-expanded", "false");
    if (bubble.contains(document.activeElement)) (gridFallback ? picker : map).focus({ preventScroll: true });
    bubble.hidden = true;
    return;
  }

  const bounds = stage.getBoundingClientRect();
  const anchor = button.getBoundingClientRect();
  const x = anchor.left + anchor.width / 2 - bounds.left;
  const y = anchor.top - bounds.top;
  const edge = 8;
  if (y < edge || y > bounds.height - edge) {
    button.setAttribute("aria-expanded", "false");
    if (bubble.contains(document.activeElement)) picker.focus({ preventScroll: true });
    bubble.hidden = true;
    return;
  }
  const state = states[section.desk.state];
  if (robotTitle.textContent !== section.room.name) {
    robotTitle.textContent = robotTitle.title = section.room.name;
  }
  if (robotStatus.textContent !== state.label) robotStatus.textContent = state.label;
  robotDot.style.backgroundColor = state.color;
  bubble.hidden = false;
  button.setAttribute("aria-expanded", "true");

  // Clamp the card independently of its tail so the tip stays on the resident.
  const width = bubble.offsetWidth;
  const height = bubble.offsetHeight + 10;
  const below = y - height < edge;
  const bottom = anchor.bottom - bounds.top;
  if (below && (!resident || bottom + height > bounds.height - edge)) {
    const toLeft = anchor.left - bounds.left - width - 10;
    const toRight = anchor.right - bounds.left + 10;
    const fitsLeft = toLeft >= edge;
    const fitsRight = toRight + width <= bounds.width - edge;
    if (fitsLeft || fitsRight) {
      const leftward = fitsLeft && (!fitsRight || x < bounds.width / 2);
      const centerY = (y + bottom) / 2;
      const top = Math.max(edge, Math.min(centerY - bubble.offsetHeight / 2, bounds.height - bubble.offsetHeight - edge));
      bubble.style.left = `${leftward ? toLeft : toRight}px`;
      bubble.style.top = `${top}px`;
      bubble.style.setProperty("--tail-y", `${centerY - top}px`);
      bubble.dataset.side = leftward ? "left" : "right";
      return;
    }
  }
  const tip = below ? bottom : y;
  const left = Math.max(edge, Math.min(x - width / 2, bounds.width - width - edge));
  const top = Math.max(edge, Math.min(below ? tip + 10 : tip - height, bounds.height - bubble.offsetHeight - edge));
  bubble.style.left = `${left}px`;
  bubble.style.top = `${top}px`;
  bubble.style.setProperty("--tail-x", `${x - left}px`);
  bubble.dataset.side = below ? "below" : "above";
}

robotOpen.addEventListener("click", () => {
  const section = findSection(selectedId);
  if (section) terminal.open(section.room, section.desk);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.defaultPrevented && !bubble.hidden &&
      !element("terminal-panel").contains(event.target as Node) && !document.querySelector("dialog[open]")) {
    event.preventDefault();
    clearSelection(true);
  }
});
stage.addEventListener("click", (event) => {
  if (event.target === element("floor")) clearSelection(bubble.contains(document.activeElement));
});
deskList.addEventListener("scroll", renderSelection);
new ResizeObserver(renderSelection).observe(stage);
new ResizeObserver(renderSelection).observe(bubble);

function setFallback(enabled: boolean) {
  const focused = bubble.contains(document.activeElement) || !!(document.activeElement as HTMLElement | null)?.dataset.desk;
  gridFallback = enabled;
  map.hidden = enabled;
  deskList.hidden = !enabled;
  shown = "";
  renderMap();
  const index = sections.findIndex(({ room }) => room.id === (selectedId ?? locationId));
  if (index >= 0) goToRoom(index);
  if (focused) restoreDeskFocus(findSection(selectedId)?.desk);
  renderNotice();
}

try {
  scene = new OfficeScene(map, element("map-track"), element<HTMLCanvasElement>("floor"), element("placards"),
    selectDesk, setFallback, (index) => {
      if (index !== undefined) {
        locationId = sections[index]?.room.id;
        renderNavigation();
      }
      renderSelection();
    });
} catch (error) {
  console.warn("WebGL unavailable", error);
  setFallback(true);
}

for (const state of Object.values(states)) {
  const label = document.createElement("span");
  const dot = document.createElement("i");
  dot.className = "status-dot";
  dot.style.backgroundColor = state.color;
  label.append(dot, state.label);
  element("legend").append(label);
}

function renderNotice() {
  const message = [
    problem, eventMessage, ...(snapshot?.warnings ?? []),
    gridFallback ? "3D를 사용할 수 없어 주민을 목록으로 표시합니다." : "",
  ].filter(Boolean).join("\n");
  notice.hidden = !message;
  if (notice.textContent !== message) notice.textContent = message;
}

function renderNavigation() {
  const index = sections.findIndex(({ room }) => room.id === locationId);
  previous.disabled = index <= 0;
  next.disabled = index >= sections.length - 1;
  const label = `${index + 1} / ${sections.length}`;
  if (position.textContent !== label) position.textContent = label;
  picker.value = locationId ?? "";
  addDesk.disabled = index < 0;
}

function renderMap() {
  const key = JSON.stringify(sections);
  if (key === shown) return;
  shown = key;
  if (gridFallback) {
    const focused = (document.activeElement as HTMLElement | null)?.dataset.desk;
    const groups = sections.map((section) => {
      const id = section.room.id;
      let entry = fallbackDesks.get(id);
      if (!entry) {
        const group = document.createElement("section");
        const heading = document.createElement("h3");
        const button = deskButton(id, selectDesk);
        group.append(heading, button);
        entry = { group, button };
        fallbackDesks.set(id, entry);
      }
      entry.group.firstElementChild!.textContent = sectionName(section);
      updateDeskButton(entry.button, section);
      return entry.group;
    });
    for (const id of fallbackDesks.keys()) {
      if (!findSection(id)) fallbackDesks.delete(id);
    }
    if (groups.some((group, index) => deskList.children[index] !== group) || groups.length !== deskList.children.length) {
      deskList.replaceChildren(...groups);
      if (focused) (findButton(focused) ?? picker).focus({ preventScroll: true });
    }
  } else {
    scene?.show(sections);
  }
  renderSelection();
}

function renderSnapshot(data: Snapshot) {
  // Snapshot order can change when Git lists a new path. Place new worktrees after existing ones.
  const incoming = new Map(data.rooms.map((room) => [room.id, room]));
  const ordered: Room[] = [];
  for (const id of roomOrder) {
    const current = incoming.get(id);
    if (current) ordered.push(current);
    incoming.delete(id);
  }
  ordered.push(...incoming.values());
  const nextOrder = ordered.map(({ id }) => id);
  if (!data.warnings.length) {
    try {
      const saved = JSON.stringify(nextOrder);
      if (localStorage.getItem(roomOrderKey) !== saved) localStorage.setItem(roomOrderKey, saved);
    } catch { /* Storage may be disabled. */ }
  }
  roomOrder = data.warnings.length ? [...new Set([...roomOrder, ...nextOrder])] : nextOrder;
  if (selectedId && !ordered.some(({ id }) => id === selectedId)) {
    const hadFocus = bubble.contains(document.activeElement) ||
      (document.activeElement as HTMLElement | null)?.dataset.desk === selectedId;
    clearSelection();
    if (hadFocus) (ordered.length ? picker : register).focus({ preventScroll: true });
  }
  sections = ordered.map((room) => ({
    room,
    desk: { id: room.id, title: room.branch, agent: "Codex", state: room.state },
  }));
  sectionsById = new Map(sections.map((section) => [section.room.id, section]));
  if (!findSection(locationId)) locationId = sections[0]?.room.id;
  const options = sections.map((section) =>
    [section.room.id, [section.room.project, sectionName(section), section.room.branch].join(" / ")],
  );
  const pickerKey = JSON.stringify(options);
  if (pickerKey !== picking) {
    picker.replaceChildren(...(options.length
      ? options.map(([id, name]) => new Option(name, id))
      : [new Option("워크트리 선택", "")]));
    picking = pickerKey;
  }
  picker.disabled = sections.length === 0;
  const count = data.rooms.reduce((total, room) => total + Number(room.state === "running" || room.state === "unknown"), 0);
  element("counts").textContent = `프로젝트 ${data.projectCount}개 · 워크트리 ${data.rooms.length}개 · 연결 세션 ${count}개`;
  empty.hidden = sections.length > 0;
  empty.textContent = data.projectCount
    ? "열 수 있는 Git 워크트리가 없습니다."
    : "로컬 Git 폴더를 등록해 숲에 워크트리를 추가하세요.";
  renderNavigation();
  renderMap();
}

function update() {
  if (refreshTask) {
    queuedRefresh = true;
    return refreshTask;
  }
  refreshTask = refreshWorkspace();
  return refreshTask;
}

async function refreshWorkspace() {
  window.clearTimeout(refreshTimer);
  refresh.setAttribute("aria-busy", "true");
  try {
    do {
      queuedRefresh = false;
      try {
        const data = await invoke<Snapshot>("office_snapshot");
        if (queuedRefresh) continue;
        snapshot = data;
        problem = "";
        const worktreeIds = new Set(data.rooms.map((room) => room.id));
        terminal.verify(worktreeIds);
        editor?.verify(worktreeIds);
        connection.textContent = data.warnings.length ? "일부 워크트리 확인 필요" : "로컬 워크스페이스";
        connection.dataset.state = data.warnings.length ? "offline" : "online";
        renderSnapshot(data);
      } catch (error) {
        if (queuedRefresh) continue;
        problem = `${errorText(error)} 새로고침으로 다시 시도해 주세요.`;
        connection.textContent = "워크스페이스 확인 실패";
        connection.dataset.state = "offline";
        if (!snapshot) {
          empty.hidden = false;
          empty.textContent = "로컬 워크스페이스를 불러오지 못했습니다.";
        }
      }
    } while (queuedRefresh);
  } finally {
    renderNotice();
    refreshTask = undefined;
    refresh.setAttribute("aria-busy", "false");
    if (!document.hidden) refreshTimer = window.setTimeout(() => void update(), 5000);
  }
}

function openCreate(room: Room) {
  if (createDialog.open) return;
  createBase = room;
  element("create-base").textContent = `${room.name} · ${room.branch}의 현재 HEAD`;
  createName.value = "";
  createError.textContent = "";
  createDialog.showModal();
  createName.focus();
}

addDesk.addEventListener("click", () => {
  const section = findSection(locationId);
  if (section) openCreate(section.room);
});

createCancel.addEventListener("click", () => createDialog.close());
createDialog.addEventListener("cancel", (event) => {
  if (creating) event.preventDefault();
});
createDialog.addEventListener("close", () => { createBase = undefined; });
createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const worktree = createBase;
  if (!worktree || creating) return;
  creating = true;
  createCancel.disabled = createName.disabled = createSubmit.disabled = true;
  createError.textContent = "새 Git 워크트리 생성 중…";
  try {
    const room = await invoke<Room>("worktree_create", { worktreeId: worktree.id, name: createName.value.trim() });
    createDialog.close();
    terminal.close();
    clearSelection();
    eventMessage = `${room.name} 숲 일터를 추가했습니다.`;
    const existing = snapshot?.rooms ?? [];
    snapshot = {
      rooms: [...existing.filter(({ id }) => id !== room.id), room],
      projectCount: snapshot?.projectCount ?? 1,
      warnings: snapshot?.warnings ?? [],
    };
    renderSnapshot(snapshot);
    goToRoom(sections.findIndex(({ room: current }) => current.id === room.id), true);
    selectDesk(room.id);
    void update();
  } catch (error) {
    createError.textContent = errorText(error);
    void update();
  } finally {
    creating = false;
    createCancel.disabled = createName.disabled = createSubmit.disabled = false;
    if (createDialog.open) createName.focus();
  }
});

register.addEventListener("click", async () => {
  register.disabled = true;
  eventMessage = "";
  try {
    if (await invoke<boolean>("project_register")) eventMessage = "Git 프로젝트를 등록했습니다.";
  } catch (error) {
    eventMessage = errorText(error);
  } finally {
    register.disabled = false;
    void update();
  }
});

function goToRoom(index: number, reveal = false) {
  const section = sections[index];
  if (!section) return;
  locationId = section.room.id;
  if (gridFallback) fallbackDesks.get(locationId)?.group.scrollIntoView({ block: "nearest" });
  else scene?.goTo(index, reveal);
  renderNavigation();
}

picker.addEventListener("change", () => {
  goToRoom(sections.findIndex(({ room }) => room.id === picker.value));
});
previous.addEventListener("click", () => {
  goToRoom(sections.findIndex(({ room }) => room.id === locationId) - 1);
  if (previous.disabled) next.focus();
});
next.addEventListener("click", () => {
  goToRoom(sections.findIndex(({ room }) => room.id === locationId) + 1);
  if (next.disabled) previous.focus();
});
refresh.addEventListener("click", () => {
  eventMessage = "";
  void update();
});
document.addEventListener("visibilitychange", () => {
  window.clearTimeout(refreshTimer);
  if (!document.hidden) void update();
});

renderMap();
void update();
