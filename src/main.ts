import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { OfficeScene, deskButton, updateDeskButton } from "./office";
import { run } from "./perf";
import { SetupCard } from "./setup";
import {
  ActivityWatch, describeActivity, describeChange, describeWait, isResting, longestFirst, standing, waitedText, type Condition,
  type Standing,
} from "./activity";
import { Announcer } from "./announce";
import { AttentionList } from "./attention";
import { errorText, isSeated, sectionName, states, type Desk, type Room, type Section, type Snapshot } from "./model";
import { workSlot } from "./commons";
import { keepFocus } from "./focus";
import { Lowered } from "./lowered";
import { openModal } from "./modal";
import { ProjectList } from "./projects";
import { QuitGuard, type EndingSession } from "./quit";
import { parseReservations, reserveSeats } from "./seats";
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
const projectsButton = element<HTMLButtonElement>("projects");
const noticeProjects = element<HTMLButtonElement>("notice-projects");
const bubble = element("robot-bubble");
const robotTitle = element("robot-title");
const robotStatus = element("robot-status");
const robotDot = element("robot-dot");
const robotPlace = element("robot-place");
const robotTask = element("robot-task");
const robotTaskLabel = element("robot-task-label");
const robotTaskText = element("robot-task-text");
const robotOpen = element<HTMLButtonElement>("robot-open");
const robotLower = element<HTMLButtonElement>("robot-lower");
const still = element<HTMLButtonElement>("still");
const createDialog = element<HTMLDialogElement>("create-dialog");
const createForm = element<HTMLFormElement>("create-form");
const createName = element<HTMLInputElement>("create-name");
const createSubmit = element<HTMLButtonElement>("create-submit");
const createCancel = element<HTMLButtonElement>("create-cancel");
const createError = element("create-error");
const waiting = element("waiting");
const waitingList = element("waiting-list");
// Seats belong to live PTYs: keep them through a page reload, but not after the app quits.
const seatsKey = "agent-office.resident-seats";
// Like the seats: which waits were told or taken down stays true while their PTYs live.
const waitsKey = "agent-office.waits";
const stillKey = "agent-office.still";
const systemStill = matchMedia("(prefers-reduced-motion: reduce)");

const waitingDesks = new Map<string, HTMLButtonElement>();
const fallbackDesks = new Map<string, { group: HTMLElement; button: HTMLButtonElement }>();
const savedWaits = readWaits();
const lowered = new Lowered(savedWaits?.lowered);
// The last wait of each session that was told.
const told = new Map<string, number>(Array.isArray(savedWaits?.told) ? savedWaits.told : []);
let sections: Section[] = [];
let sectionsById = new Map<string, Section>();
let snapshot: Snapshot | undefined;
let reservations = parseReservations(readSeats());
let locationId: string | undefined;
let locationButton: HTMLButtonElement | undefined;
let selectedId: string | undefined;
let selectedResident: HTMLButtonElement | undefined;
// The bubble was opened from the list, so closing it leads back there.
let selectedFromList = false;
// The order while the panel's worktree was last in it, for leaving its session after it is gone.
let sessionOrder: string[] = [];
let shown = "";
let picking = "";
let refreshTask: Promise<void> | undefined;
let queuedRefresh = false;
// The next list has to come from Git itself.
let fresh = false;
let creating = false;
let createBase: Room | undefined;
let refreshTimer: number | undefined;
let problem = "";
let eventMessage = "";
let gridFallback = false;
let scene: OfficeScene | undefined;
let editor: import("./editor").WorktreeEditor | undefined;

function readSeats() {
  try {
    return sessionStorage.getItem(seatsKey);
  } catch {
    return null;
  }
}

function readWaits(): { lowered?: unknown; told?: [string, number][] } | null {
  try {
    return JSON.parse(sessionStorage.getItem(waitsKey) ?? "null");
  } catch {
    return null;
  }
}

function saveWaits() {
  try {
    const waits = JSON.stringify({ lowered, told: [...told] });
    if (sessionStorage.getItem(waitsKey) !== waits) sessionStorage.setItem(waitsKey, waits);
  } catch { /* Storage may be disabled. */ }
}

function findSection(id: string | undefined) {
  return id === undefined ? undefined : sectionsById.get(id);
}

function findButton(id: string) {
  return gridFallback ? fallbackDesks.get(id)?.button : waitingDesks.get(id) ?? scene?.button(id);
}

function setText(target: HTMLElement, text: string) {
  if (target.textContent !== text) target.textContent = text;
}

// Reads out what changes by itself, and catches the focus when that takes the control in focus.
const announcer = new Announcer(element("announcements"));
const standings = new Map<string, Standing>();
const checkFocus = keepFocus((lost) => {
  const id = lost.dataset.desk;
  if (element("terminal-panel").contains(lost)) terminal.focus();
  // A sign or resident that only left the view is a place on the map.
  else if (id && findSection(id) && !gridFallback) map.focus({ preventScroll: true });
  else if (lost === map) restoreDeskFocus(findSection(locationId)?.desk);
  else if (lost === previous && !next.disabled) next.focus();
  else if (lost === next && !previous.disabled) previous.focus();
  else (picker.disabled ? register : picker).focus({ preventScroll: true });
});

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
  if (isCurrent()) editor.open(room);
}, openCreate, () => void update());

const quit = new QuitGuard(
  () => invoke<EndingSession[]>("quit_check"),
  (ids) => invoke<boolean>("quit_approve", { ids }),
);

// The only listener: each one closes the window by itself unless it prevents that. This one always
// does and closes it here, to take the agreement back if the window stays.
if (isTauri()) {
  getCurrentWindow().onCloseRequested(async (event) => {
    event.preventDefault();
    if (!await (editor ? editor.beforeQuit(() => quit.confirm()) : quit.confirm())) return;
    try {
      await getCurrentWindow().destroy();
    } catch {
      await invoke("quit_cancel");
      eventMessage = "창을 닫지 못했습니다. 다시 종료해 주세요.";
      renderNotice();
    }
  }).catch(() => {
    eventMessage = "종료 확인을 준비하지 못했습니다. 실행 중인 세션이 있으면 앱이 닫히지 않습니다.";
    renderNotice();
    window.addEventListener("beforeunload", (event) => {
      if (!editor?.unsaved) return;
      event.preventDefault();
      event.returnValue = "";
    });
  });
}

const activity = new ActivityWatch(
  () => invoke<Record<string, Condition>>("terminal_activity"),
  renderActivity,
  () => document.hidden,
);

const attention = new AttentionList(element("attention"), element<HTMLButtonElement>("attention-toggle"),
  element("attention-list"), findResident,
  () => (picker.disabled ? register : picker).focus({ preventScroll: true }),
  // The list and the bubble would share the top of the forest.
  () => clearSelection());

function findResident(id: string) {
  if (!findSection(id)) return;
  if (gridFallback) fallbackDesks.get(id)?.group.scrollIntoView({ block: "nearest" });
  selectDesk(id, gridFallback ? undefined : scene?.find(id));
  selectedFromList = true;
}

function selectDesk(id: string, anchor?: HTMLButtonElement) {
  if (!findSection(id)) return;
  if (selectedId) findButton(selectedId)?.setAttribute("aria-expanded", "false");
  selectedResident?.setAttribute("aria-expanded", "false");
  selectedResident = anchor;
  selectedId = locationId = id;
  selectedFromList = false;
  if (!gridFallback) scene?.keepInView(id, !!anchor);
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
  scene?.stopFollowing();
  bubble.hidden = true;
  if (restoreFocus && !(selectedFromList && attention.focus())) restoreDeskFocus(section?.desk);
}

function renderSelection() {
  checkFocus();
  placeBubble();
  placeCallers();
}

// The button of the waiting residents moves to the other corner while the bubble needs its own.
// It stays put while its list is open.
function placeCallers() {
  if (!element("attention-list").hidden) return;
  const callers = element("attention");
  callers.removeAttribute("data-end");
  const a = element("attention-toggle").getBoundingClientRect();
  const b = bubble.getBoundingClientRect();
  callers.toggleAttribute("data-end",
    a.width > 0 && b.width > 0 && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom);
}

function placeBubble() {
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
  if (y < edge || y > bounds.height - edge || x < edge || x > bounds.width - edge) {
    button.setAttribute("aria-expanded", "false");
    if (bubble.contains(document.activeElement)) picker.focus({ preventScroll: true });
    bubble.hidden = true;
    return;
  }
  const state = states[section.desk.state];
  if (robotTitle.textContent !== section.room.name) {
    robotTitle.textContent = robotTitle.title = section.room.name;
  }
  setText(robotPlace, `${section.room.project} · ${section.room.branch}`);
  robotPlace.title = section.room.path;
  setText(robotStatus, `${section.desk.agent} · ${state.label}`);
  const started = section.desk.state !== "idle";
  const work = describeActivity(activity.activity(section.room.id), section.desk.state);
  robotTask.hidden = !started;
  const waiting = activity.waiting(section.room.id);
  robotTask.toggleAttribute("data-waiting", !!waiting);
  setText(robotTaskLabel, waiting ? `확인 필요 · ${waitedText(waiting.seconds)}` : "지금 하는 일");
  setText(robotTaskText, waiting ? describeWait(waiting.kind).reason : work.text);
  robotTask.title = waiting ? "" : work.hint;
  const again = !!waiting && lowered.returned(section.room.id, waiting);
  // It keeps its place and the focus when pressed, and the bubble takes the focus after it: a second
  // press must never open the session, where it could answer the request.
  if (!waiting && document.activeElement === robotLower) bubble.focus({ preventScroll: true });
  robotLower.hidden = !waiting;
  robotLower.ariaDisabled = String(!!section.desk.lowered);
  setText(robotLower, section.desk.lowered ? "잠시 내림" : again ? "계속 내리기" : "10분 내리기");
  robotLower.title = section.desk.lowered ? "" : again ? "이 대기가 끝날 때까지 손을 내립니다. 확인 필요 목록에는 남습니다."
    : "10분 동안 손을 내립니다. 확인 필요 목록에는 남습니다.";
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

// ⌘1 leaves a session for the resident it belongs to, or the seat after it when they are gone.
function focusForest() {
  const target = terminal.roomId ?? locationId;
  let index = sections.findIndex(({ room }) => room.id === target);
  if (index < 0) {
    // The first worktree after theirs that is still here, else the last one.
    const next = sessionOrder.slice(sessionOrder.indexOf(target!) + 1).find((id) => findSection(id));
    index = next ? sections.findIndex(({ room }) => room.id === next) : sections.length - 1;
  }
  const section = sections[index];
  clearSelection();
  if (!section) {
    if (!attention.focus()) (gridFallback ? register : map).focus({ preventScroll: true });
    return;
  }
  const { id } = section.room;
  goToRoom(index);
  let button = findButton(id);
  // A resident who sits or walks is away from the sign, so the view and the focus go to them.
  const resident = !gridFallback && section.slot ? scene?.find(id) : undefined;
  if (resident?.hasAttribute("data-outing") || resident?.hasAttribute("data-log-seat")) button = resident;
  else if (resident) goToRoom(index);
  (button && !button.hidden ? button : map).focus({ preventScroll: true });
}

// ⌘2 goes to the session of the desk in focus, else the open one. It never starts Codex.
function focusSession() {
  const focused = document.activeElement as HTMLElement | null;
  const section = findSection(focused?.dataset.desk ?? (bubble.contains(focused) ? selectedId : undefined) ??
    terminal.roomId ?? locationId);
  if (section) terminal.open(section.room, section.desk);
  else terminal.focus();
}

// Captured before the terminal sees them. Tab and Escape stay with Codex.
window.addEventListener("keydown", (event) => {
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  if (event.code !== "Digit1" && event.code !== "Digit2") return;
  event.preventDefault();
  event.stopPropagation();
  if (document.querySelector("dialog[open]")) return;
  if (event.code === "Digit1") focusForest();
  else focusSession();
}, true);

robotOpen.addEventListener("click", () => {
  const section = findSection(selectedId);
  if (section) terminal.open(section.room, section.desk);
});
// Held down, it would take down the next question too.
robotLower.addEventListener("keydown", (event) => {
  if (event.repeat) event.preventDefault();
});
robotLower.addEventListener("click", () => {
  const waiting = selectedId && activity.waiting(selectedId);
  if (!waiting) return;
  lowered.lower(selectedId!, waiting);
  renderActivity();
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
waitingList.addEventListener("scroll", renderSelection);
new ResizeObserver(renderSelection).observe(stage);
new ResizeObserver(renderSelection).observe(bubble);
for (const id of ["attention-toggle", "attention-list"]) new ResizeObserver(placeCallers).observe(element(id));

function setFallback(enabled: boolean) {
  const focused = bubble.contains(document.activeElement) || !!(document.activeElement as HTMLElement | null)?.dataset.desk;
  gridFallback = enabled;
  map.hidden = enabled;
  renderStill();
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
    selectDesk, setFallback, (site) => {
      if (site !== undefined && findSection(locationId)?.slot?.site !== site) {
        locationId = sections.find(({ slot }) => slot?.site === site)?.room.id;
        renderNavigation();
      }
      renderSelection();
    });
} catch (error) {
  console.warn("WebGL unavailable", error);
  setFallback(true);
}

// The system's own setting already stops everything, and the list has nothing that moves.
function renderStill() {
  still.hidden = systemStill.matches || gridFallback;
  checkFocus();
}
function setStill(value: boolean) {
  still.setAttribute("aria-pressed", String(value));
  scene?.setStill(value);
}
systemStill.addEventListener("change", renderStill);
still.addEventListener("click", () => {
  const value = still.getAttribute("aria-pressed") !== "true";
  setStill(value);
  try {
    localStorage.setItem(stillKey, String(value));
  } catch { /* Storage may be disabled. */ }
});
try {
  setStill(localStorage.getItem(stillKey) === "true");
} catch { /* Storage may be disabled. */ }
renderStill();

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
  const text = element("notice-text");
  const known = text.textContent!.split("\n");
  const news = message.split("\n").filter((line) => line && !known.includes(line));
  setText(text, message);
  if (news.length) announcer.say(news.join(" "));
  const focused = document.activeElement === noticeProjects;
  noticeProjects.hidden = !snapshot?.projects.some(({ problem }) => problem);
  if (focused && (notice.hidden || noticeProjects.hidden)) focusProjects();
}

function renderNavigation() {
  const index = sections.findIndex(({ room }) => room.id === locationId);
  previous.disabled = index <= 0;
  next.disabled = index >= sections.length - 1;
  const label = `${index + 1} / ${sections.length}`;
  if (position.textContent !== label) position.textContent = label;
  picker.value = locationId ?? "";
  // Neighbors share one view, so mark which of the four signs is current.
  const button = locationId === undefined ? undefined : findButton(locationId);
  if (button !== locationButton) {
    locationButton?.removeAttribute("aria-current");
    button?.setAttribute("aria-current", "location");
    locationButton = button;
  }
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
    scene?.show(sections.filter(isSeated));
  }
  renderWaiting();
  renderSelection();
}

// Worktrees without a PTY stay reachable here and take no place at a worksite.
function renderWaiting() {
  const idle = gridFallback ? [] : sections.filter((section) => !isSeated(section));
  const focused = waitingList.contains(document.activeElement);
  const buttons = idle.map((section) => {
    const { id } = section.room;
    const button = waitingDesks.get(id) ?? deskButton(id, selectDesk);
    waitingDesks.set(id, button);
    updateDeskButton(button, section, true);
    return button;
  });
  for (const [id, button] of waitingDesks) {
    if (!buttons.includes(button)) waitingDesks.delete(id);
  }
  element("waiting-title").textContent = `시작 전 ${idle.length}`;
  waiting.hidden = idle.length === 0;
  if (buttons.length !== waitingList.children.length || buttons.some((button, index) => waitingList.children[index] !== button)) {
    const active = document.activeElement as HTMLElement | null;
    waitingList.replaceChildren(...buttons);
    if (focused) (active?.isConnected ? active : picker).focus({ preventScroll: true });
    // A new order moves the chosen worktree, so bring it back beside its bubble.
    const chosen = selectedId ?? locationId;
    if (chosen) waitingDesks.get(chosen)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

// The bubble and the forest read the same answer, so they never disagree about a session.
function renderActivity() {
  for (const { room, desk } of sections) Object.assign(desk, condition(room));
  renderMap();
  renderAttention();
  renderSelection();
}

function condition({ id, state }: Room) {
  const waiting = activity.waiting(id);
  return {
    resting: isResting(state, activity.answered(id), !!waiting),
    waiting: waiting?.kind,
    lowered: !!waiting && lowered.has(id, waiting),
  };
}

function renderAttention() {
  attention.show(longestFirst(sections.flatMap(({ room: { id, name } }) => {
    const waiting = activity.waiting(id);
    return waiting ? [{ id, name, ...waiting, lowered: lowered.has(id, waiting) }] : [];
  })));
  announceChanges();
  saveWaits();
}

function announceChanges() {
  for (const { room: { id, name, state }, desk } of sections) {
    // Without an answer about the session, the next one is compared with the last known. So is that
    // of a worktree that was missing for a while.
    if (state === "running" && ["checking", "failed"].includes(activity.activity(id) ?? "")) continue;
    const before = standings.get(id);
    const now = standing(state, desk.resting, desk.waiting);
    // A wait that was not said yet counts as not told, in case the same one comes back.
    if (now !== before && announcer.forget(id) && (before === "permission" || before === "question")) told.delete(id);
    const last = told.get(id) ?? 0;
    const wait = activity.waiting(id)?.number ?? last;
    const news = describeChange(before, now, wait > last);
    standings.set(id, now);
    if (wait) told.set(id, wait);
    const inPanel = now === "exited" && terminal.showsEnd(id) && !document.querySelector("dialog[open]");
    if (news && !inPanel) announcer.say(`${name}, ${news}`, id);
  }
}

function focusProjects() {
  (projectsButton.hidden ? register : projectsButton).focus({ preventScroll: true });
}

function renderSnapshot(data: Snapshot) {
  const managing = document.activeElement === projectsButton;
  projectsButton.hidden = !data.projects.length;
  if (managing && projectsButton.hidden) register.focus({ preventScroll: true });
  projects.show(data.projects);
  const incoming = new Map(data.rooms.map((room) => [room.id, room]));
  if (sections.some(({ room }) => room.id === terminal.roomId)) sessionOrder = sections.map(({ room }) => room.id);
  const wasSeated = !!findSection(locationId)?.slot;
  activity.watch(data.rooms.filter(({ state }) => state === "running").map(({ id }) => id));
  reservations = reserveSeats(reservations, data.rooms, !data.warnings.length);
  try {
    const saved = JSON.stringify(reservations);
    if (sessionStorage.getItem(seatsKey) !== saved) sessionStorage.setItem(seatsKey, saved);
  } catch { /* Storage may be disabled. */ }
  const seated = new Set(reservations.map(({ id }) => id));
  const ordered: { room: Room; slot?: Section["slot"] }[] = [
    ...reservations.flatMap((seat) => {
      const room = incoming.get(seat.id);
      return room ? [{ room, slot: workSlot(seat) }] : [];
    }),
    ...data.rooms.filter(({ id }) => !seated.has(id)).map((room) => ({ room })),
  ];
  if (selectedId && !incoming.has(selectedId)) {
    const hadFocus = bubble.contains(document.activeElement) ||
      (document.activeElement as HTMLElement | null)?.dataset.desk === selectedId;
    clearSelection();
    if (hadFocus) (ordered.length ? picker : register).focus({ preventScroll: true });
  }
  sections = ordered.map(({ room, slot }) => ({
    room,
    slot,
    desk: {
      id: room.id, title: room.branch, agent: "Codex", state: room.state, ...condition(room),
    },
  }));
  sectionsById = new Map(sections.map((section) => [section.room.id, section]));
  const located = locationId;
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
  // A forest without a project shows what is needed to get one instead.
  setup.show(data.projectCount === 0, () => (picker.disabled ? register : picker).focus({ preventScroll: true }));
  empty.hidden = sections.length > 0 || data.projectCount === 0;
  empty.textContent = "열 수 있는 Git 워크트리가 없습니다.";
  renderMap();
  renderAttention();
  // Follow the worktree in view from the waiting row to its new seat.
  const index = sections.findIndex(({ room }) => room.id === locationId);
  if (located === locationId && !wasSeated && sections[index]?.slot) {
    goToRoom(index, true);
    renderSelection();
  } else renderNavigation();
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
      const asked = { fresh };
      fresh = false;
      try {
        const data = await invoke<Snapshot>("office_snapshot", asked);
        if (queuedRefresh) continue;
        if (!snapshot) terminal.resume(data.rooms.filter(({ state }) => state === "running" || state === "unknown").map(({ id }) => id));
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
    if (!document.hidden) refreshTimer = window.setTimeout(() => void update(), 4000);
  }
}

function openCreate(room: Room) {
  if (createDialog.open) return;
  createBase = room;
  element("create-base").textContent = `${room.name} · ${room.branch}의 현재 HEAD`;
  createName.value = "";
  createError.textContent = "";
  openModal(createDialog);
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
// A browser closes a dialog on a second Escape whatever its cancel listener says, and the reason of a
// refusal would then be written where nobody sees it.
createDialog.addEventListener("keydown", (event) => {
  if (creating && event.key === "Escape") event.preventDefault();
});
createDialog.addEventListener("close", () => { createBase = undefined; });
createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const worktree = createBase;
  if (!worktree || creating) return;
  creating = true;
  createCancel.disabled = createName.disabled = createSubmit.disabled = true;
  createError.textContent = "새 Git 워크트리 생성 중…";
  // The disabled controls drop the focus, and Escape would not reach the listener above.
  createDialog.focus();
  try {
    const room = await invoke<Room>("worktree_create", { worktreeId: worktree.id, name: createName.value.trim() });
    createDialog.close();
    terminal.close();
    clearSelection();
    const existing = snapshot?.rooms ?? [];
    snapshot = {
      rooms: [...existing.filter(({ id }) => id !== room.id), room],
      projects: snapshot?.projects ?? [],
      projectCount: snapshot?.projectCount ?? 1,
      warnings: snapshot?.warnings ?? [],
    };
    renderSnapshot(snapshot);
    eventMessage = `${room.name} 워크트리를 추가했습니다. Codex를 시작하면 일터에 주민이 나타납니다.`;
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

async function registerProject(button: HTMLButtonElement) {
  if (register.disabled) return;
  register.disabled = button.disabled = true;
  button.ariaBusy = "true";
  eventMessage = "";
  try {
    if (await invoke<boolean>("project_register")) eventMessage = "Git 프로젝트를 등록했습니다.";
  } catch (error) {
    eventMessage = errorText(error);
  } finally {
    register.disabled = button.disabled = false;
    button.ariaBusy = null;
    await update();
    // Disabling dropped the focus. Give it back, or move on when the card is gone.
    if (document.activeElement === document.body) {
      (button.offsetParent ? button : picker.disabled ? register : picker).focus({ preventScroll: true });
    }
  }
}

register.addEventListener("click", () => void registerProject(register));
let projectsOpener = projectsButton;
const projects = new ProjectList(update, (id) => {
  if (terminal.projectId === id) terminal.close();
}, () => {
  if (projectsOpener.offsetParent && snapshot?.projects.length) projectsOpener.focus({ preventScroll: true });
  else focusProjects();
}, (text) => {
  eventMessage = text;
  renderNotice();
});
for (const button of [projectsButton, noticeProjects]) {
  button.addEventListener("click", () => {
    projectsOpener = button;
    projects.open();
  });
}
const setup = new SetupCard(() => void registerProject(element<HTMLButtonElement>("setup-register")));

function goToRoom(index: number, reveal = false) {
  const section = sections[index];
  if (!section) return;
  locationId = section.room.id;
  if (gridFallback) fallbackDesks.get(locationId)?.group.scrollIntoView({ block: "nearest" });
  else if (section.slot) scene?.goTo(locationId, reveal);
  else waitingDesks.get(locationId)?.scrollIntoView({ block: "nearest", inline: "nearest" });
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
  fresh = true;
  void update();
});
document.addEventListener("visibilitychange", () => {
  window.clearTimeout(refreshTimer);
  if (!document.hidden) {
    activity.refresh();
    void update();
  }
});

renderMap();
void update();
if (import.meta.env.VITE_MOSSBAND_PERF) void run();
