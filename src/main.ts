import { invoke } from "@tauri-apps/api/core";
import { OfficeScene, deskButton } from "./office";
import { sectionName, states, type Desk, type Room, type Section, type Snapshot } from "./model";
import { WorktreeTerminal } from "./terminal";
import "./style.css";

function element<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

const canvas = element<HTMLCanvasElement>("floor");
const placards = element("placards");
const deskList = element("desk-list");
const picker = element<HTMLSelectElement>("room-select");
const refresh = element<HTMLButtonElement>("refresh");
const previous = element<HTMLButtonElement>("previous");
const next = element<HTMLButtonElement>("next");
const connection = element("connection");
const notice = element("notice");
const empty = element("empty");

const desksPerRoom = 8;
const roomsPerPage = 2;
let sections: Section[] = [];
let snapshot: Snapshot | undefined;
let page = 0;
let shown = "";
let picking = "";
let refreshing = false;
let refreshTimer: number | undefined;
let problem = "";
let eventMessage = "";
let gridFallback = false;
let scene: OfficeScene | undefined;
let editor: import("./editor").WorktreeEditor | undefined;

function restoreDeskFocus(desk?: Desk) {
  const buttons = (gridFallback ? deskList : placards).querySelectorAll<HTMLButtonElement>(".desk");
  const match = desk && Array.from(buttons).find((button) => button.dataset.desk === desk.id);
  (match ?? (picker.disabled ? refresh : picker)).focus();
}

const terminal = new WorktreeTerminal(restoreDeskFocus, async (room) => {
  const { WorktreeEditor } = await import("./editor");
  if (!terminal.hasRoom(room)) return;
  editor ??= new WorktreeEditor((closedRoom) => {
    scene?.setEditing(false);
    if (terminal.hasRoom(closedRoom)) terminal.focusFiles();
    else restoreDeskFocus();
  });
  await editor.ready;
  if (terminal.hasRoom(room)) {
    editor.open(room);
    scene?.setEditing(true);
  }
});

function selectDesk(room: Room, desk: Desk) {
  if (problem) {
    refresh.focus();
    return;
  }
  terminal.open(room, desk);
}

function setFallback(enabled: boolean) {
  gridFallback = enabled;
  canvas.hidden = enabled;
  placards.hidden = enabled;
  deskList.hidden = !enabled;
  shown = "";
  renderPage();
  renderNotice();
}

try {
  scene = new OfficeScene(canvas, placards, element("terminal-dialog"), selectDesk, setFallback);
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

function currentSections() {
  return sections.slice(page * roomsPerPage, (page + 1) * roomsPerPage);
}

function renderNotice() {
  const message = problem
    || eventMessage
    || (snapshot?.partial ? "Orca 응답의 일부만 표시하고 있습니다." : "")
    || (gridFallback ? "3D를 사용할 수 없어 책상을 목록으로 표시합니다." : "");
  notice.hidden = !message;
  notice.textContent = message;
}

function renderPage() {
  const visible = currentSections();
  const key = JSON.stringify(visible.map(({ room, part, parts, desks }) =>
    [room.id, room.name, room.project, part, parts, desks],
  ));
  const pages = Math.ceil(sections.length / roomsPerPage);
  previous.disabled = page === 0;
  next.disabled = page + 1 >= pages;
  element("page").textContent = pages ? `${page + 1} / ${pages}` : "0 / 0";
  picker.value = visible.length ? String(page * roomsPerPage) : "";
  if (key !== shown) {
    const focusedDesk = (document.activeElement as HTMLElement | null)?.dataset.desk;
    if (gridFallback) {
      deskList.replaceChildren();
      for (const section of visible) {
        const group = document.createElement("section");
        const heading = document.createElement("h3");
        heading.textContent = sectionName(section);
        group.append(heading, ...section.desks.map((desk) => deskButton(desk, section.room, selectDesk)));
        deskList.append(group);
      }
    } else {
      scene?.show(visible);
    }
    if (focusedDesk) {
      const buttons = (gridFallback ? deskList : placards).querySelectorAll<HTMLButtonElement>(".desk");
      (Array.from(buttons).find((button) => button.dataset.desk === focusedDesk) ?? picker).focus();
    }
    shown = key;
  }
}

function renderSnapshot(data: Snapshot) {
  const first = currentSections()[0];
  const chosenIndex = picker.value ? Number(picker.value) : undefined;
  sections = data.rooms.flatMap((room) => {
    const parts = Math.ceil(room.desks.length / desksPerRoom);
    return Array.from({ length: parts }, (_, part) => ({
      room, part, parts, desks: room.desks.slice(part * desksPerRoom, (part + 1) * desksPerRoom),
    }));
  });
  const sameSection = first ? sections.findIndex(({ room, part }) => room.id === first.room.id && part === first.part) : -1;
  page = sameSection >= 0 ? Math.floor(sameSection / roomsPerPage) : Math.max(0, Math.min(page, Math.ceil(sections.length / roomsPerPage) - 1));
  const names = sections.map((section) =>
    [section.room.project, sectionName(section)].filter(Boolean).join(" / "),
  );
  const pickerKey = JSON.stringify(names);
  if (pickerKey !== picking) {
    picker.replaceChildren(new Option("워크트리 선택", "", true, false),
      ...names.map((name, index) => new Option(name, String(index))));
    picking = pickerKey;
  }
  picker.disabled = sections.length === 0;
  const count = data.rooms.reduce((total, room) => total + room.desks.length, 0);
  element("counts").textContent = `워크트리 ${data.rooms.length}개 · 세션 ${count}개`;
  empty.hidden = sections.length > 0;
  empty.textContent = "표시할 로컬 Orca 세션이 없습니다.";
  renderPage();
  if (chosenIndex !== undefined && Math.floor(chosenIndex / roomsPerPage) === page && sections[chosenIndex]) {
    picker.value = String(chosenIndex);
  }
}

async function update() {
  if (refreshing) return;
  window.clearTimeout(refreshTimer);
  refreshing = true;
  refresh.setAttribute("aria-busy", "true");
  try {
    const data = await invoke<Snapshot>("office_snapshot");
    snapshot = data;
    problem = "";
    if (!data.partial) eventMessage = terminal.verify(data.rooms) ?? eventMessage;
    connection.textContent = data.partial ? "Orca 연결 · 일부 표시" : "Orca 연결됨";
    connection.dataset.state = "online";
    renderSnapshot(data);
  } catch (error) {
    problem = `${typeof error === "string" ? error : "Orca 세션을 불러오지 못했습니다."} 새로고침으로 다시 시도해 주세요.`;
    connection.textContent = snapshot ? "Orca 갱신 실패" : "Orca 연결 실패";
    connection.dataset.state = "offline";
    if (!snapshot) {
      empty.hidden = false;
      empty.textContent = "Orca 연결을 확인한 뒤 새로고침해 주세요.";
    }
  } finally {
    renderNotice();
    refreshing = false;
    refresh.setAttribute("aria-busy", "false");
    if (!document.hidden) refreshTimer = window.setTimeout(() => void update(), 5000);
  }
}

function goToPage(index: number) {
  page = Math.max(0, Math.min(index, Math.ceil(sections.length / roomsPerPage) - 1));
  renderPage();
}

picker.addEventListener("change", () => {
  const chosen = picker.value;
  if (!chosen) return;
  goToPage(Math.floor(Number(chosen) / roomsPerPage));
  picker.value = chosen;
});
previous.addEventListener("click", () => {
  goToPage(page - 1);
  if (previous.disabled) next.focus();
});
next.addEventListener("click", () => {
  goToPage(page + 1);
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

renderPage();
void update();
