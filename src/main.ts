import { invoke } from "@tauri-apps/api/core";
import { OfficeScene, deskButton } from "./office";
import { errorText, sectionName, states, type Desk, type Room, type Section, type Snapshot } from "./model";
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
const register = element<HTMLButtonElement>("register");
const createDialog = element<HTMLDialogElement>("create-dialog");
const createForm = element<HTMLFormElement>("create-form");
const createName = element<HTMLInputElement>("create-name");
const createSubmit = element<HTMLButtonElement>("create-submit");
const createCancel = element<HTMLButtonElement>("create-cancel");
const createError = element("create-error");

const roomsPerPage = 2;
let sections: Section[] = [];
let snapshot: Snapshot | undefined;
let page = 0;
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

function restoreDeskFocus(desk?: Desk) {
  const buttons = (gridFallback ? deskList : placards).querySelectorAll<HTMLButtonElement>(".desk");
  const match = desk && Array.from(buttons).find((button) => button.dataset.desk === desk.id);
  (match ?? (picker.disabled ? register : picker)).focus();
}

const terminal = new WorktreeTerminal(restoreDeskFocus, async (room) => {
  const { WorktreeEditor } = await import("./editor");
  if (!terminal.hasRoom(room)) return;
  editor ??= new WorktreeEditor((closedRoom) => {
    if (terminal.hasRoom(closedRoom)) terminal.focusFiles();
    else restoreDeskFocus();
  });
  await editor.ready;
  if (terminal.hasRoom(room)) {
    editor.open(room);
  }
}, openCreate, () => void update());

function selectDesk(room: Room, desk: Desk) {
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
  scene = new OfficeScene(canvas, placards, selectDesk, setFallback);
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
  const message = [
    problem, eventMessage, ...(snapshot?.warnings ?? []),
    gridFallback ? "3D를 사용할 수 없어 책상을 목록으로 표시합니다." : "",
  ].filter(Boolean).join("\n");
  notice.hidden = !message;
  if (notice.textContent !== message) notice.textContent = message;
}

function renderPage() {
  const visible = currentSections();
  const key = JSON.stringify(visible.map(({ room, desks }) =>
    [room, desks],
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
  const chosen = picker.value === "" ? undefined : sections[Number(picker.value)]?.room.id;
  sections = data.rooms.map((room) => ({
    room,
    desks: [{ id: room.id, title: room.branch, agent: "Codex", state: room.state }],
  }));
  const sameSection = first ? sections.findIndex(({ room }) => room.id === first.room.id) : -1;
  page = sameSection >= 0 ? Math.floor(sameSection / roomsPerPage) : Math.max(0, Math.min(page, Math.ceil(sections.length / roomsPerPage) - 1));
  const names = sections.map((section) =>
    [section.room.project, sectionName(section), section.room.branch].join(" / "),
  );
  const pickerKey = JSON.stringify(names);
  if (pickerKey !== picking) {
    picker.replaceChildren(new Option("워크트리 선택", "", true, false),
      ...names.map((name, index) => new Option(name, String(index))));
    picking = pickerKey;
  }
  picker.disabled = sections.length === 0;
  const count = data.rooms.reduce((total, room) => total + Number(room.state !== "idle"), 0);
  element("counts").textContent = `프로젝트 ${data.projectCount}개 · 워크트리 ${data.rooms.length}개 · 세션 ${count}개`;
  empty.hidden = sections.length > 0;
  empty.textContent = data.projectCount
    ? "열 수 있는 Git 워크트리가 없습니다."
    : "로컬 Git 폴더를 등록해 사무실을 시작하세요.";
  renderPage();
  const chosenIndex = sections.findIndex(({ room }) => room.id === chosen);
  if (chosenIndex >= 0 && Math.floor(chosenIndex / roomsPerPage) === page) {
    picker.value = String(chosenIndex);
  }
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
    eventMessage = `${room.name} 워크트리를 만들었습니다.`;
    await update();
    const index = sections.findIndex((section) => section.room.id === room.id);
    if (index >= 0) {
      goToPage(Math.floor(index / roomsPerPage));
      picker.value = String(index);
      picker.focus();
    }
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
    if (await invoke<boolean>("project_register")) {
      eventMessage = "Git 프로젝트를 등록했습니다.";
    }
  } catch (error) {
    eventMessage = errorText(error);
  } finally {
    register.disabled = false;
    void update();
  }
});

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
