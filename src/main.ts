import { mac, primaryShortcut, shortcutLabel, shortcutModifier, windows } from "./platform";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { OfficeScene, deskButton, updateDeskButton } from "./office";
import { run } from "./perf";
import { SetupCard, type Readiness } from "./setup";
import {
  ActivityWatch, describeActivity, describeChange, describeWait, isResting, longestFirst, standing, waitedText, type Condition,
  type Standing,
} from "./activity";
import { Announcer } from "./announce";
import { WorktreeChanges } from "./changes";
import { AttentionList } from "./attention";
import { watchDisplay } from "./display";
import { onLanguage } from "./language";
import {
  agentName, branchName, errorText, isFault, isSeated, outsideColor, sectionName, states, warningText, type Desk, type Room, type Said, type Section, type SessionState, type Damage,
  type Agent, type RecoveryHistory, type Snapshot,
} from "./model";
import { workSlot } from "./commons";
import { keepFocus, usable } from "./focus";
import { ForestNews, type NewsResident, type NewsTarget } from "./forest-news";
import { ForestNotebook } from "./forest-notebook";
import { Garden } from "./garden";
import { gardenControls } from "./garden-settings";
import { dressingRoom } from "./dressing-room";
import { forestSettings } from "./forest-settings";
import "./information";
import { Lowered } from "./lowered";
import { canOpenNudge, lowerOutside, watchNudges } from "./nudge";
import { openModal } from "./modal";
import type { Load } from "./load";
import { folderName, OutsideNumbers, OutsideWatch, shortFolder, type OutsideAgent } from "./outside";
import { ProjectList } from "./projects";
import { QuitGuard, type EndingSession } from "./quit";
import { finishUpdateQuit, installUpdate, showUpdates, stopUpdateDownload, updateQuitAction, updateQuitWarning, willInstallOnQuit } from "./update";
import { RemoveQuestion } from "./remove";
import { RestoreQuestion } from "./restore";
import { WorktreeSearch } from "./search";
import { sessionSince } from "./age";
import { sessionName } from "./session-names";
import {
  describeReservations, isOutside, outsideSeat, parseReservations, reserveOutsideSeats, reserveSeats, reserveSessionSeats, type WorkKind,
} from "./seats";
import type { SignBox } from "./signs";
import { edge, placeCard, widthBeside, type CardPlace, type Side } from "./bubble";
import { instruction, outcomeUnknown, taskIssue, taskUnknown, writingTask } from "./task";
import { WorktreeTerminal } from "./terminal";
import { forestListens, watchWalkKeys } from "./walk-keys";
import { language, t } from "./text";
import "./style.css";
import "./display.css";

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
const noticeRestore = element<HTMLButtonElement>("notice-restore");
const noticeDrafts = element<HTMLButtonElement>("notice-drafts");
const noticeRecovery = element<HTMLButtonElement>("notice-recovery");
const bubble = element("robot-bubble");
const robotDetails = element("robot-details");
robotDetails.addEventListener("keydown", (event) => {
  if (event.target !== robotDetails || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  robotDetails.scrollTo({ top: event.key === "Home" ? 0 : robotDetails.scrollHeight, behavior: "instant" });
});
const robotTitle = element("robot-title");
const robotStatus = element("robot-status");
const robotDot = element("robot-dot");
const robotPlace = element("robot-place");
const robotTask = element("robot-task");
const robotTaskLabel = element("robot-task-label");
const robotTaskText = element("robot-task-text");
const robotOpen = element<HTMLButtonElement>("robot-open");
const robotAdd = element<HTMLButtonElement>("robot-add");
let robotLower = element<HTMLButtonElement>("robot-lower");
const searchButton = element<HTMLButtonElement>("search-worktrees");
const hiddenSigns = element("hidden-sign-count");
const still = element<HTMLButtonElement>("still");
const createDialog = element<HTMLDialogElement>("create-dialog");
const createForm = element<HTMLFormElement>("create-form");
const createGitFields = element("create-git-fields");
const createFolderHelp = element("create-folder-help");
const createPickFolder = element<HTMLButtonElement>("create-pick-folder");
const createDetails = element<HTMLDetailsElement>("create-details");
const createBranch = element<HTMLInputElement>("create-branch");
const createTechnical = element("create-technical");
const createStart = element("create-base");
const createName = element<HTMLInputElement>("create-name");
const createAgent = element<HTMLSelectElement>("create-agent");
const createAgentChoice = element("create-agent-choice");
const createInstruction = element<HTMLTextAreaElement>("create-instruction");
const createTaskHelp = element("create-task-help");
const createSubmit = element<HTMLButtonElement>("create-submit");
const createCancel = element<HTMLButtonElement>("create-cancel");
const createError = element("create-error");
const waiting = element("waiting");
const waitingList = element("waiting-list");
// A worktree keeps the seat it earned after its PTY or the app closes.
const seatsKey = "agent-office.resident-seats";
const seatNotesKey = "agent-office.resident-seat-notes";
const craftNotesKey = "agent-office.resident-craft-notes";
const groveNotesKey = "agent-office.resident-grove-notes";
// Which waits were told or taken down stays true while their PTYs live.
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
let roomsById = new Map<string, Room>();
let residentRefresh = false;
let snapshot: Snapshot | undefined;
let recovery: RecoveryHistory = { entries: [] };
let draftWaiting = false;
let damage: Damage | undefined;
let reservations = readSeats();
let locationId: string | undefined;
let locationButton: HTMLButtonElement | undefined;
let selectedId: string | undefined;
let selectedResident: HTMLButtonElement | undefined;
let lowerNumber: number | undefined;
let lastCard: { button: HTMLElement; size: string; origin: number; place: CardPlace } | undefined;
let searchFocus: { id: string; from: Element | null } | undefined;
// The bubble was opened from the list, so closing it leads back there.
let selectedFromList = false;
// The order while the panel's worktree was last in it, for leaving its session after it is gone.
let sessionOrder: string[] = [];
let shown = "";
let lastStop = "";
let picking = "";
let refreshTask: Promise<void> | undefined;
let queuedRefresh = false;
// The next list has to come from Git itself.
let fresh = false;
let creating = false;
let addingFolder = false;
let createUnknown = false;
let composingCreateField = false;
interface WorktreeStart { branch: string | null; commit: string }
interface CreateBase {
  room: Room;
  start?: WorktreeStart;
  agent?: Agent;
  chooseAgent?: boolean;
  branchOverride?: string;
}
type CreatedSpot = Room & { agentFault?: unknown };
let createBase: CreateBase | undefined;
let refreshTimer: number | undefined;
let problem: Said | undefined;
let eventMessage: Said | undefined;
let createMessage: Said | undefined;
let createFault: Said | undefined;
let workspaceState: "checking" | "ready" | "partly" | "failed" = "checking";
let gridFallback = false;
let scene: OfficeScene | undefined;
let editor: import("./editor").WorktreeEditor | undefined;

function readSeats() {
  const persistentNotes = (key: string) => {
    try { return localStorage.getItem(key); }
    catch { return null; }
  };
  const read = (storage: Storage, backup?: (key: string) => string | null) => {
    const saved = storage.getItem(seatsKey);
    if (saved === null) return undefined;
    // Older versions may write seats to this session while leaving newer notes on disk.
    const notes = (key: string) => storage.getItem(key) ?? backup?.(key) ?? null;
    return parseReservations(saved, storage.getItem(seatNotesKey), notes(craftNotesKey), notes(groveNotesKey));
  };
  try {
    const saved = read(sessionStorage, persistentNotes);
    if (saved) return saved;
  } catch { /* Persistent storage may still be available. */ }
  try {
    return read(localStorage) ?? [];
  } catch {
    return [];
  }
}

function writeSeats() {
  const { seats, notes, craftNotes, groveNotes } = describeReservations(reservations.filter(({ id }) => !isOutside(id)));
  const write = (storage: Storage) => {
    // A note without its seat means nothing, but a seat without its note would change its work.
    for (const [key, saved] of [[groveNotesKey, groveNotes], [craftNotesKey, craftNotes], [seatNotesKey, notes], [seatsKey, seats]]) {
      if (storage.getItem(key) !== saved) storage.setItem(key, saved);
    }
  };
  try {
    write(localStorage);
  } catch {
    try {
      write(sessionStorage);
    } catch { /* Keep the seats in memory for this window. */ }
    return;
  }
  try {
    sessionStorage.removeItem(seatsKey);
    sessionStorage.removeItem(seatNotesKey);
    sessionStorage.removeItem(craftNotesKey);
    sessionStorage.removeItem(groveNotesKey);
  } catch { /* This window may disallow session storage. */ }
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

// The card of somebody who runs elsewhere has no session to open.
function focusCard() {
  (robotOpen.hidden ? bubble : robotOpen).focus({ preventScroll: true });
}

function restoreDeskFocus(desk?: Desk, anchor?: HTMLButtonElement) {
  if (desk && selectedId === desk.id) {
    if (bubble.hidden) {
      goToRoom(sections.findIndex(({ room }) => room.id === desk.id));
      renderSelection();
    }
    if (!bubble.hidden) {
      focusCard();
      return;
    }
  }
  const button = anchor?.isConnected && !anchor.hidden ? anchor : desk && findButton(desk.id);
  (button && !button.hidden && !button.hasAttribute("data-sign-hidden") ? button : picker.disabled ? register : picker).focus({ preventScroll: true });
}

async function getEditor() {
  const { WorktreeEditor } = await import("./editor");
  return editor ??= new WorktreeEditor((closedRoom) => {
    if (changes.returnFromEditor(closedRoom)) return;
    if (terminal.hasRoom(closedRoom)) terminal.focusFiles();
    else restoreDeskFocus();
  }, () => void update(), () => snapshot?.rooms ?? []);
}

noticeDrafts.addEventListener("click", async () => {
  const editor = await getEditor();
  await editor.openDrafts();
});

noticeRecovery.addEventListener("click", async () => {
  const editor = await getEditor();
  editor.showRecoveries(recovery.entries, recovery.fault);
  editor.openRecoveries();
});

const terminal = new WorktreeTerminal((desk, key) => restoreDeskFocus(findSection(key)?.desk ?? desk), async (room, isCurrent) => {
  const editor = await getEditor();
  if (isCurrent()) {
    editor.showRecoveries(recovery.entries, recovery.fault);
    editor.open(room);
  }
}, openCreate, (room) => removal.open(room), (recheck = false) => {
  fresh ||= recheck;
  void update();
}, (room, current) => changes.open(room, current), async (room, { path, line, column }, current) => {
  const editor = await getEditor();
  if (current()) {
    editor.showRecoveries(recovery.entries, recovery.fault);
    editor.open(room, path, line ? { line, column } : undefined);
  }
}, () => {
  if (residentRefresh) return;
  residentRefresh = true;
  queueMicrotask(() => {
    residentRefresh = false;
    if (snapshot) renderResidents(snapshot);
  });
});
const changes = new WorktreeChanges(async (room, path, current) => {
  const editor = await getEditor();
  if (current()) {
    editor.showRecoveries(recovery.entries, recovery.fault);
    editor.open(room, path);
  }
}, () => {
  const button = element<HTMLButtonElement>("terminal-changes");
  if (usable(button)) button.focus({ preventScroll: true });
  else restoreDeskFocus();
}, (room) => terminal.review(room), (room) => {
  const state = snapshot?.rooms.find(({ id }) => id === room.id)?.state ?? room.state;
  return state === "running" || state === "unknown";
}, () => {
  fresh = true;
  void update();
});
watchDisplay(element<HTMLButtonElement>("large-text"), () => terminal.displayChanged());

const quit = new QuitGuard(
  () => invoke<EndingSession[]>("quit_check"),
  (ids) => invoke<boolean | null>("quit_approve", { ids }),
  undefined,
  () => [changes.quitWarning(), updateQuitWarning()].filter(Boolean).join("\n"),
  updateQuitAction,
);

// The only listener: each one closes the window by itself unless it prevents that. This one always
// does and closes it here, to take the agreement back if the window stays.
if (isTauri()) {
  let closing = false;
  const appWindow = getCurrentWindow();
  void appWindow.listen("quit-expired", () => {
    const prompt = document.querySelector("#editor-prompt-title")?.closest("dialog");
    if (closing && prompt?.open) prompt.dispatchEvent(new Event("cancel", { cancelable: true }));
    quit.expire();
    eventMessage = () => t.closeExpired;
    renderNotice();
  }).catch(() => {});
  appWindow.onCloseRequested(async (event) => {
    event.preventDefault();
    if (closing) return;
    closing = true;
    let destroyed = false;
    try {
      if (!await (editor ? editor.beforeQuit(() => quit.confirm()) : quit.confirm())) return;
      const installing = willInstallOnQuit();
      try {
        if (installing) await installUpdate();
        else {
          await stopUpdateDownload();
          await invoke("quit_destroy");
        }
        destroyed = true;
      } catch {
        await editor?.cancelQuitDiscard();
        if (installing) showUpdates();
        else {
          eventMessage = () => t.closeFailed;
          renderNotice();
        }
      }
    } finally {
      if (!destroyed) await invoke("quit_cancel").catch(() => {});
      finishUpdateQuit();
      closing = false;
    }
  }).catch(() => {
    eventMessage = () => t.closeUnguarded;
    renderNotice();
    window.addEventListener("beforeunload", (event) => {
      if (!editor?.unsaved) return;
      event.preventDefault();
      event.returnValue = "";
    });
  });
}

const activity = new ActivityWatch(
  async () => {
    const conditions = await invoke<Record<string, Condition>>("terminal_activity");
    terminal.observeSessions(conditions);
    return conditions;
  },
  renderActivity,
  () => document.hidden,
);

const outsideNumbers = new OutsideNumbers();
const outsideWatch = new OutsideWatch(
  async () => {
    const agents = await invoke<OutsideAgent[]>("outside_agents");
    // The card says how long it has been running.
    if (findSection(selectedId)?.room.outside) queueMicrotask(renderSelection);
    return agents;
  },
  () => { if (snapshot) renderSnapshot(snapshot); },
  () => document.hidden,
);

const forestNews = new ForestNews(visitForestNews, (unread) => scene?.showNewsPaper(unread));
const forestNotebook = new ForestNotebook();
const garden = new Garden({
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key),
});
const refreshGardenStatus = gardenControls(garden, () => scene?.clearedGarden());

function newsResident({ id, checkoutKey, name, project }: Room): NewsResident | undefined {
  return checkoutKey ? { id, checkout: checkoutKey, name, project } : undefined;
}

async function visitForestNews(target: NewsTarget, current: () => boolean) {
  fresh = true;
  await update();
  const [place, slot] = target.id.split(".");
  const resolve = () => {
    const section = findSection(target.id) ?? findSection(place);
    const room = roomsById.get(place);
    return section && room && (slot || room.checkoutKey === target.checkout) ? section : undefined;
  };
  if (slot) {
    const tabs = await invoke<{ key: string; checkout: string }[]>("terminal_tabs", { worktreeId: place })
      .catch(() => []);
    if (!tabs.some(({ key, checkout }) => key === target.id && checkout === target.checkout)) return "gone";
  }
  if (!current() || workspaceState === "failed") return "cannotVisit";
  if (!resolve()) return "gone";
  if (target.wait !== undefined) await activity.refresh();
  let hasChanges = false;
  const room = roomsById.get(place);
  if (room && room.git !== false) {
    hasChanges = target.kind === "committed" || target.kind === "pushed";
    try {
      const view = await invoke<{ files: unknown[] }>("worktree_changes", { worktreeId: place, scope: "pending", selected: null });
      hasChanges ||= !!view?.files.length;
    } catch (error) {
      if (isFault(error) && ["worktreeChanged", "worktreeMissing"].includes(error.code)) return "gone";
    }
  }
  const section = resolve();
  if (!section) return "gone";
  if (target.wait !== undefined) {
    const waiting = slot ? await sessionWaiting(target.id) : activity.waiting(place);
    if (waiting?.number !== target.wait) return "noLongerWaiting";
  }
  return () => {
    const room = section.place ?? section.room;
    findResident(section.room.id, false);
    terminal.open(room, section.desk, slot ? target.id : section.sessionKey);
    if (hasChanges && room.git !== false) changes.open(room, () => {
      const current = resolve();
      return !!current && current.room.git !== false && terminal.roomId === room.id;
    });
  };
}

const attentionRoot = element("attention");
const attentionRows = element("attention-list");
const attention = new AttentionList(attentionRoot, element<HTMLButtonElement>("attention-toggle"),
  attentionRows, findResident,
  () => (picker.disabled ? register : picker).focus({ preventScroll: true }),
  // Opening the list gives the selected resident's space back to the forest.
  () => clearSelection());

const search = new WorktreeSearch(searchButton,
  () => (picker.disabled ? register : picker).focus({ preventScroll: true }),
  async () => {
    fresh = true;
    await update();
    return workspaceState !== "failed";
  },
  (id) => findSection(id)?.room,
  (id) => {
    findResident(id, false);
    if (bubble.hidden) searchFocus = { id, from: document.activeElement };
  },
  () => {
    eventMessage = () => t.searchGone;
    renderNotice(false);
    announcer.say(() => t.searchGone);
  });

function findResident(id: string, fromAttention = true) {
  const section = findSection(id);
  if (!section) return;
  if (gridFallback) fallbackDesks.get(id)?.group.scrollIntoView({ block: "nearest" });
  else if (!section.slot) waitingDesks.get(id)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  selectDesk(id, gridFallback ? undefined : scene?.find(id));
  selectedFromList = fromAttention;
}

function openDesk({ room, place, desk, sessionKey }: Section) {
  terminal.open(place ?? room, desk, sessionKey);
}

function selectDesk(id: string, anchor?: HTMLButtonElement, open = false) {
  const section = findSection(id);
  if (!section) return;
  if (selectedId !== id) robotDetails.scrollTop = 0;
  if (selectedId) findButton(selectedId)?.setAttribute("aria-expanded", "false");
  selectedResident?.setAttribute("aria-expanded", "false");
  selectedResident = anchor;
  lastCard = undefined;
  selectedId = locationId = id;
  selectedFromList = false;
  if (!gridFallback) scene?.keepInView(id, !!anchor);
  renderNavigation();
  renderSelection();
  robotOpen.focus({ preventScroll: true });
  if (section.room.outside) focusCard();
  if (open && section.sessionKey) openDesk(section);
  else if (scene?.meet(id)) announcer.say(() => t.nods(findSection(id)?.room.name ?? ""), "stop");
}

function clearSelection(restoreFocus = false) {
  const section = findSection(selectedId);
  const anchor = selectedResident;
  if (selectedId) findButton(selectedId)?.setAttribute("aria-expanded", "false");
  selectedResident?.setAttribute("aria-expanded", "false");
  selectedResident = undefined;
  selectedId = undefined;
  scene?.stopFollowing();
  scene?.part();
  bubble.hidden = true;
  if (restoreFocus && !(selectedFromList && attention.focus())) restoreDeskFocus(section?.desk, anchor);
  showHiddenSigns(gridFallback ? 0 : scene?.arrangeSigns(undefined, undefined) ?? 0);
}

function renderSelection() {
  checkFocus();
  const obstacle = placeBubble();
  showHiddenSigns(gridFallback ? 0 : scene?.arrangeSigns(selectedId, selectedResident?.hidden ? undefined : selectedResident, obstacle) ?? 0);
  if (!searchFocus) return;
  if (searchFocus.id !== selectedId || searchFocus.from !== document.activeElement || document.querySelector("dialog[open]")) {
    searchFocus = undefined;
  } else if (!bubble.hidden) {
    searchFocus = undefined;
    focusCard();
  }
}

function showHiddenSigns(count: number) {
  const label = count ? t.hiddenSigns(count) : t.searchWorktrees;
  const title = count ? label : t.searchShortcut;
  if (searchButton.ariaLabel !== label) searchButton.ariaLabel = label;
  if (searchButton.title !== title) searchButton.title = title;
  hiddenSigns.toggleAttribute("hidden", count === 0);
  if (count) setText(hiddenSigns, t.hiddenSignCount(count));
}

function boxIn(bounds: DOMRect, node: HTMLElement) {
  const { left, top, right, bottom } = node.getBoundingClientRect();
  return { left: left - bounds.left, top: top - bounds.top, right: right - bounds.left, bottom: bottom - bounds.top };
}

function placeBubble(): SignBox | undefined {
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
    lastCard = undefined;
    return;
  }

  const bounds = stage.getBoundingClientRect();
  const people = gridFallback ? undefined : scene?.people(resident && section.room.id);
  const anchor = people?.resident ?? boxIn(bounds, button);
  const x = (anchor.left + anchor.right) / 2;
  if (anchor.bottom < edge || anchor.top > bounds.height - edge || x < edge || x > bounds.width - edge) {
    button.setAttribute("aria-expanded", "false");
    if (bubble.contains(document.activeElement)) picker.focus({ preventScroll: true });
    bubble.hidden = true;
    lastCard = undefined;
    return;
  }
  const { outside } = section.room;
  if (robotTitle.textContent !== section.room.name) {
    robotTitle.textContent = robotTitle.title = section.room.name;
  }
  setText(robotPlace, outside ? shortFolder(outside.folder)
    : section.room.git === false ? section.room.name : `${section.room.project} · ${branchName(section.room)}`);
  robotPlace.title = section.room.path;
  bubble.toggleAttribute("data-activity-unknown", !outside && !!section.desk.activityUnknown);
  bubble.toggleAttribute("data-outside", !!outside);
  const started = section.desk.state !== "idle";
  const { activityUnknown } = section.desk;
  const work = activityUnknown
    ? { text: t.activityUnknown, hint: "" }
    : describeActivity(activity.activity(section.activityKey ?? section.room.id), section.desk.state);
  const activityKey = section.activityKey ?? section.room.id;
  const assigned = section.desk.state === "running" ? activity.assignedWork(activityKey) : undefined;
  robotTask.hidden = !started;
  const waiting = activity.waiting(activityKey);
  robotTask.toggleAttribute("data-waiting", !!waiting);
  robotTask.toggleAttribute("data-assigned", !waiting && !!assigned);
  setText(robotTaskLabel, waiting ? t.needsYouFor(waitedText(waiting.seconds))
    : assigned ? t.taskAssigned : activityUnknown ? "" : t.doingNow);
  setText(robotTaskText, waiting ? describeWait(waiting.kind).reason : assigned ?? work.text);
  robotTask.title = waiting || outside ? "" : work.hint;
  if (outside) {
    const minutes = Math.max(0, Math.floor((Date.now() - outside.started) / 60_000));
    setText(robotTaskLabel, t.outside.running(Math.floor(minutes / 60), minutes % 60));
    setText(robotTaskText, t.outside.note);
  }
  robotOpen.hidden = !!outside;
  if (outside?.registered !== false && document.activeElement === robotAdd) bubble.focus({ preventScroll: true });
  robotAdd.hidden = outside?.registered !== false;
  robotAdd.parentElement!.hidden = robotOpen.hidden && robotAdd.hidden;
  robotAdd.ariaDisabled = String(addingFolder);
  setText(robotAdd, addingFolder ? t.outside.adding : t.outside.add);
  const again = !!waiting && lowered.returned(section.room.id, waiting);
  // Keep the button for this wait, including when it goes down. A different wait gets its
  // own button so releasing a mouse press or Space cannot activate the replacement.
  if (lowerNumber !== waiting?.number) {
    lowerNumber = waiting?.number;
    if (document.activeElement === robotLower) bubble.focus({ preventScroll: true });
    const replacement = robotLower.cloneNode(false) as HTMLButtonElement;
    robotLower.replaceWith(replacement);
    robotLower = replacement;
  }
  robotLower.hidden = !waiting;
  robotLower.ariaDisabled = String(!!section.desk.lowered);
  setText(robotLower, section.desk.lowered ? t.lowered : again ? t.lowerAgain : t.lower);
  robotLower.title = section.desk.lowered ? "" : again ? t.lowerAgainHint : t.lowerHint;
  robotDot.style.backgroundColor = outside ? outsideColor : states[section.desk.state].color;
  bubble.hidden = false;
  button.setAttribute("aria-expanded", "true");

  // The card stays in the forest above the row of idle worktrees, and not over the user's own resident.
  const bottomEdge = bounds.height - element("waiting").offsetHeight;
  const { self: keep, origin = 0 } = people ?? {};
  const limit = bottomEdge < 230 && anchor.top < bottomEdge ? widthBeside(anchor, bounds.width, keep) : bounds.width - 2 * edge;
  const setSize = (name: string, value: number) => {
    const px = `${Math.floor(value)}px`;
    if (bubble.style.getPropertyValue(name) !== px) bubble.style.setProperty(name, px);
  };
  const cardSpace = Math.max(0, bottomEdge - 2 * edge);
  setSize("--bubble-space", cardSpace);
  bubble.toggleAttribute("data-short", cardSpace < 120);
  setSize("--bubble-limit", limit);
  // How long a session has run takes the place of saying that its process runs, so that no line is added.
  // The short card has no width to spare for it.
  const ran = !outside && section.desk.state === "running" && section.since !== undefined && !bubble.hasAttribute("data-short")
    ? Math.floor((Date.now() - section.since) / 60_000) : 0;
  const status = outside ? t.outside.mark
    : ran > 0 ? t.outside.running(Math.floor(ran / 60), ran % 60) : t.states[section.desk.state];
  setText(robotStatus, section.desk.agent ? `${section.desk.agent} · ${status}` : status);
  const scrolls = robotDetails.clientHeight > 0 && robotDetails.scrollHeight > robotDetails.clientHeight;
  if (scrolls) robotDetails.tabIndex = 0;
  else robotDetails.removeAttribute("tabindex");
  const card = { width: bubble.offsetWidth, height: bubble.offsetHeight };
  const besides: Side[] = x < bounds.width / 2 ? ["left", "right"] : ["right", "left"];
  // The scene takes a new size a moment after the window.
  const size = `${bounds.width} ${bounds.height} ${people?.scale}`;
  const before = lastCard?.button === button && lastCard.size === size ? lastCard.place : undefined;
  const place = placeCard({
    anchor, x, card, bounds: { width: bounds.width, bottom: bottomEdge }, keep,
    // Below a sign is whoever works there.
    sides: resident ? ["above", "below", ...besides] : ["above", ...besides, "below"],
    // It goes along with the forest and not with every move of the resident.
    before: before && { ...before, left: before.left + origin - lastCard!.origin },
  });
  lastCard = { button, size, origin, place };
  const { side, left, top } = place;
  bubble.style.left = `${left}px`;
  bubble.style.top = `${top}px`;
  bubble.style.setProperty(side === "above" || side === "below" ? "--tail-x" : "--tail-y", `${place.tail}px`);
  bubble.dataset.side = side;
  return { left, top, right: left + card.width, bottom: top + card.height };
}

// ⌘1 leaves a session for the resident it belongs to, or the seat after it when they are gone.
function focusForest(target = terminal.sessionKey ?? terminal.roomId ?? locationId) {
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
  (button && !button.hidden && !button.hasAttribute("data-sign-hidden") ? button : map).focus({ preventScroll: true });
}

// ⌘2 goes to the session of the desk in focus, else the open one. It never starts Codex.
function focusSession() {
  const focused = document.activeElement as HTMLElement | null;
  const section = findSection(focused?.dataset.desk ?? (bubble.contains(focused) ? selectedId : undefined) ??
    terminal.sessionKey ?? terminal.roomId ?? locationId);
  if (section && !section.room.outside) openDesk(section);
  else terminal.focus();
}

for (const [id, key] of [["search-worktrees", "F"], ["forest-news", "3"], ["forest-notebook", "4"]]) {
  element(id).setAttribute("aria-keyshortcuts", `${shortcutModifier}+${key}`);
}
if (!mac) element("information-nudges").hidden = true;
for (const key of document.querySelectorAll<HTMLElement>("[data-primary-key]")) {
  key.textContent = shortcutLabel(key.dataset.primaryKey!);
}

// WebView2 has browser keys of its own, which load the page again, find in it and print it. What in
// the page wants one of these keys has taken it before it arrives here.
if (windows) window.addEventListener("keydown", (event) => {
  const browser = event.key === "F3" || event.key === "F5" ||
    (event.ctrlKey && !event.altKey && ["f", "g", "j", "p", "r"].includes(event.key.toLowerCase()));
  if (browser) event.preventDefault();
});

// Let the PTY receive Ctrl chords while the terminal has focus on Linux.
window.addEventListener("keydown", (event) => {
  if (!primaryShortcut(event) || event.altKey || event.shiftKey) return;
  if (!mac && (event.target as Element | null)?.closest?.(".xterm")) return;
  if (!["Digit1", "Digit2", "Digit3", "Digit4", "KeyJ"].includes(event.code)) return;
  if (event.target instanceof Element && event.target.closest("dialog.editor[open]")) return;
  event.preventDefault();
  event.stopPropagation();
  if (document.querySelector("dialog[open]")) return;
  if (event.code === "KeyJ") nextWaiting(event);
  else if (event.code === "Digit1") focusForest();
  else if (event.code === "Digit2") focusSession();
  else {
    const from = document.activeElement instanceof HTMLElement ? document.activeElement : map;
    if (event.code === "Digit3") forestNews.open(from);
    else forestNotebook.open(from);
  }
}, true);

function nextWaiting(event: KeyboardEvent) {
  // Held down it would run through everybody. A syllable being put together in a field of the app
  // stays there; in the terminal it goes to its session, as with the mouse.
  const composing = (event.isComposing || event.keyCode === 229) && !(event.target as Element).closest?.(".xterm");
  if (event.repeat || composing || attention.next(selectedId)) return;
  eventMessage = nobodyWaiting;
  renderNotice(false);
  announcer.say(nobodyWaiting);
}

function nobodyWaiting() {
  return t.nobodyWaiting;
}

robotOpen.addEventListener("click", () => {
  const section = findSection(selectedId);
  if (section && !section.room.outside) openDesk(section);
});
robotAdd.addEventListener("click", async () => {
  const outside = findSection(selectedId)?.room.outside;
  if (!outside || outside.registered || addingFolder) return;
  addingFolder = true;
  eventMessage = undefined;
  renderSelection();
  try {
    await invoke<string>("outside_register", { id: outside.id });
    eventMessage = () => t.registered;
  } catch (error) {
    eventMessage = () => errorText(error);
  }
  await update();
  addingFolder = false;
  renderSelection();
});
// Held down, it would take down the next question too, or go on into the session of whoever was talked to.
bubble.addEventListener("keydown", (event) => {
  if (event.repeat && (event.target === robotOpen || event.target === robotLower || event.target === robotAdd)) event.preventDefault();
});
bubble.addEventListener("click", (event) => {
  if (event.target !== robotLower || bubble.hidden) return;
  const id = selectedId;
  const section = findSection(id);
  if (!id || !section) return;
  const activityKey = section.activityKey ?? id;
  const waiting = activity.waiting(activityKey);
  if (!waiting || waiting.number !== lowerNumber || lowered.has(id, waiting)) return;
  lowered.lower(id, waiting);
  lowerOutside(section.sessionKey ?? activity.sessionKey(activityKey), waiting.number);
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
  if (event.target !== element("floor")) return;
  clearSelection(bubble.contains(document.activeElement));
  scene?.walkTo(event.clientX, event.clientY);
});
watchWalkKeys((direction, key) => {
  // Whoever walks on ends the talk.
  if (direction && selectedId) clearSelection();
  scene?.steer(direction, key);
}, () => {
  const met = scene?.greet();
  if (met) selectDesk(met.id, met.button, true);
  return !!met || !!scene?.settleHere();
});
// The sign of the user's resident offers Enter only where Enter is heard.
for (const type of ["focusin", "focusout"]) document.addEventListener(type, () => queueMicrotask(renderSelection));
deskList.addEventListener("scroll", renderSelection);
waitingList.addEventListener("scroll", renderSelection);
new ResizeObserver(renderSelection).observe(stage);
new ResizeObserver(renderSelection).observe(bubble);
// The notice stands above what is below the forest. Those rows grow with larger text and narrow windows.
const floorBar = document.querySelector<HTMLElement>(".floor-footer")!;
const aboveBar = new ResizeObserver(() =>
  notice.style.setProperty("--below", `${floorBar.offsetHeight + waiting.offsetHeight}px`));
for (const row of [floorBar, waiting]) aboveBar.observe(row, { box: "border-box" });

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

const wardrobe = dressingRoom(forestNotebook.finds, () => scene);
const forestOptions = forestSettings({
  "always-day": (enabled) => scene?.setAlwaysDay(enabled),
  "always-clear": (enabled) => scene?.setAlwaysClear(enabled),
  "southern-seasons": (enabled) => scene?.setSouthernSeasons(enabled),
});

try {
  scene = new OfficeScene(map, element("map-track"), element<HTMLCanvasElement>("floor"), element("placards"),
    selectDesk, setFallback, (site) => {
      if (site !== undefined && findSection(locationId)?.slot?.site !== site) {
        locationId = sections.find(({ slot }) => slot?.site === site)?.room.id;
        renderNavigation();
      }
      renderSelection();
    }, () => attentionRows.hidden ? attentionRoot.offsetHeight : 0,
    ...forestOptions.choices(),
    forestListens, ({ beside, nook, place, reel, garden: bed }) => {
      const name = findSection(beside)?.room.name;
      const text = () => {
        if (bed) {
          const { action, stage } = bed.view;
          const name = t.notebookFinds[bed.seed].name;
          if (action === "plant") return t.garden.emptyBed(name);
          if (action === "pick") return t.garden.bloomingBed(name);
          return (action === "water" ? t.garden.dryBed : t.garden.moistBed)(name, t.garden.stage[stage]);
        }
        const { taken, left, free } = t.nooks[nook?.kind ?? "log"];
        return [
          ...nook?.is === "taken" ? [taken] : nook?.is === "left" ? [left] : [],
          ...name ? [t.stoppedBeside(name)] : nook?.is === "free" ? [free] : nook ? [] : [t.stoppedAt(t.places[place])],
          ...reel ? [t.notebookReelHelp] : [],
        ].join(" ");
      };
      // Small steps at one place are no news.
      if (text() === lastStop) return;
      lastStop = text();
      announcer.say(text, "stop");
    }, () => forestNews.open(map), forestNotebook.finds, (id, announce) => {
      const fresh = forestNotebook.discover(id);
      if (fresh && announce) announcer.sayOnce(t.notebookFound(t.notebookFinds[id].name));
      return fresh;
    }, wardrobe.current, garden, refreshGardenStatus, () => invoke<Load>("session_load"), () => invoke<Record<string, number>>("session_tokens"));
  forestOptions.listen(element<HTMLCanvasElement>("floor"), () => scene!.soundScene());
} catch (error) {
  console.warn("WebGL unavailable", error);
  setFallback(true);
}

// The system's own setting already stops everything, and the list has nothing that moves.
function renderStill() {
  forestOptions.hideSceneControls(gridFallback);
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

function renderLegend() {
  element("legend").replaceChildren(...Object.entries(states).map(([state, { color }]) => {
    const label = document.createElement("span");
    const dot = document.createElement("i");
    dot.className = "status-dot";
    dot.style.backgroundColor = color;
    label.append(dot, t.states[state as SessionState]);
    return label;
  }));
}

function damageWithoutBackup({ skipped }: Damage): Said {
  return () => skipped ? t.restoreUnusable(skipped) : t.restoreNone;
}

// The same lines in another language are no news.
function renderNotice(news = true) {
  const recoveryAlerts = recovery.entries.filter(({ changed, interrupted, remove }) => changed || interrupted || remove);
  const lines: Said[] = [
    ...(problem ? [problem] : []), ...(damage ? [damage.backup ? () => t.restoreOffered : damageWithoutBackup(damage)] : []),
    ...(eventMessage ? [eventMessage] : []),
    ...(snapshot?.warnings ?? []).map((warning) => () => warningText(warning)),
    ...(snapshot?.keptRemovals ?? [])
      .filter((fault) => errorText(fault) !== eventMessage?.())
      .map((fault) => () => errorText(fault)),
    ...recoveryAlerts
      .map(({ original, path, interrupted, removed }) => () => !original ? t.editorRecoveryUnknown
        : removed ? t.editorRecoveryRemoved(original)
        : path === null ? t.editorRecoveryExceeded(original)
        : interrupted ? t.editorRecoveryDraft(original, path) : t.editorLateWrite(original, path)),
    ...(recovery.fault ? [() => errorText(recovery.fault)] : []),
    ...(draftWaiting ? [() => t.editorDraftNotice] : []),
    ...(gridFallback ? [() => t.no3D] : []),
  ];
  notice.hidden = !lines.length;
  const text = element("notice-text");
  const known = `\n${text.textContent}\n`;
  const fresh = lines.filter((line) => !known.includes(`\n${line()}\n`));
  setText(text, lines.map((line) => line()).join("\n"));
  if (news && fresh.length) announcer.say(() => fresh.map((line) => line()).join(" "));
  // Before they are hidden, which takes the focus at once.
  const focused = document.activeElement === noticeProjects;
  const offered = document.activeElement === noticeRestore;
  noticeProjects.hidden = !snapshot?.projects.some(({ problem }) => problem);
  noticeRestore.hidden = !damage?.backup;
  noticeDrafts.hidden = !draftWaiting;
  noticeRecovery.hidden = !recovery.entries.length || (workspaceState !== "failed" && !recoveryAlerts.length && !recovery.fault);
  if (offered && noticeRestore.hidden) focusProjects();
  if (noticeDrafts.hidden && document.activeElement === noticeDrafts) focusProjects();
  if (noticeRecovery.hidden && document.activeElement === noticeRecovery) focusProjects();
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
  addDesk.hidden = index < 0 || !!sections[index].room.outside;
  addDesk.disabled = addDesk.hidden;
}

function renderMap() {
  const key = JSON.stringify([language, sections]);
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
        const button = deskButton(id, () => selectDesk(id, undefined, true));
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
    const button = waitingDesks.get(id) ?? deskButton(id, () => selectDesk(id));
    waitingDesks.set(id, button);
    updateDeskButton(button, section, true);
    return button;
  });
  for (const [id, button] of waitingDesks) {
    if (!buttons.includes(button)) waitingDesks.delete(id);
  }
  element("waiting-title").textContent = t.notStarted(idle.length);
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
  for (const { room, desk, activityKey } of sections) Object.assign(desk, condition(room, activityKey));
  renderMap();
  renderAttention();
  renderSelection();
}

function condition({ id, state, agent, sessionId, outside }: Room, key = id) {
  // Whoever runs outside works while their process runs. Nothing says what it does.
  if (outside) return { sessionId, activityUnknown: false, resting: false };
  // Residents whose activity is not known stand quietly at their place.
  const waiting = activity.waiting(key);
  const report = activity.activity(key);
  const claude = state === "running" && agent === "claude-code";
  const known = report === "working" || report === "done" || report === "interrupted" || report === "error";
  const activityUnknown = claude && !waiting && !known;
  return {
    sessionId,
    activityUnknown,
    taskObservation: activity.taskObservation(key),
    activityMessage: claude
      ? waiting ? describeWait(waiting.kind).reason : known ? describeActivity(report, state).text : undefined
      : undefined,
    resting: isResting(state, !activityUnknown && activity.answered(key), !!waiting),
    waiting: waiting?.kind,
    lowered: !!waiting && lowered.has(id, waiting),
  };
}

function renderAttention() {
  terminal.refreshActivity(findSection(terminal.sessionKey ?? terminal.roomId)?.desk);
  const callers = longestFirst(sections.flatMap(({ room: { id, name }, activityKey = id }) => {
    const waiting = activity.waiting(activityKey);
    return waiting ? [{ id, name, ...waiting, lowered: lowered.has(id, waiting) }] : [];
  }));
  attention.show(callers);
  // Somebody waits now, so it is no longer so.
  if (callers.length && eventMessage === nobodyWaiting) {
    eventMessage = undefined;
    renderNotice(false);
  }
  forestNews.showWaiting(longestFirst(sections.flatMap(({ room, slot, activityKey = room.id }) => {
    const resident = newsResident(room);
    const wait = activity.waiting(activityKey);
    return resident && wait ? [{ resident, waiting: wait, place: slot?.kind, seconds: wait.seconds }] : [];
  })));
  announceChanges();
  saveWaits();
}

function announceChanges() {
  for (const { room: { id, name, state, outside }, desk, activityKey = id } of sections) {
    if (outside) continue;
    // Without an answer about the session, the next one is compared with the last known. So is that
    // of a worktree that was missing for a while.
    if (state === "running" && ["checking", "failed"].includes(activity.activity(activityKey) ?? "")) continue;
    const before = standings.get(id);
    const now = desk.activityUnknown ? "unknown" : standing(state, desk.resting, desk.waiting);
    // A wait that was not said yet counts as not told, in case the same one comes back.
    if (now !== before && announcer.forget(id)
      && (before === "permission" || before === "question" || before === "confirmation")) told.delete(id);
    const last = told.get(id) ?? 0;
    const wait = activity.waiting(activityKey)?.number ?? last;
    const news = () => describeChange(before, now, wait > last);
    standings.set(id, now);
    if (wait) told.set(id, wait);
    const inPanel = now === "exited" && terminal.showsEnd(id) && !document.querySelector("dialog[open]");
    if (news() && !inPanel) announcer.say(() => `${name}, ${news()}`, id);
  }
}

function focusProjects() {
  (projectsButton.hidden ? register : projectsButton).focus({ preventScroll: true });
}

function renderPicker(options: string[][]) {
  const key = JSON.stringify(options);
  if (key === picking) return;
  picker.replaceChildren(...options.map(([id, name]) => new Option(name, id)));
  picking = key;
}

function renderConnection() {
  setText(connection, {
    checking: t.workspaceChecking, ready: t.workspaceReady, partly: t.workspacePartly, failed: t.workspaceFailed,
  }[workspaceState]);
  if (workspaceState !== "checking") connection.dataset.state = workspaceState === "ready" ? "online" : "offline";
}

function renderCreate() {
  const plain = createBase?.room.git === false;
  createFolderHelp.hidden = createPickFolder.hidden = !plain;
  createGitFields.hidden = createSubmit.hidden = plain;
  createPickFolder.disabled = creating;
  createName.disabled = plain || creating;
  createInstruction.disabled = createCancel.disabled = creating;
  createBranch.disabled = creating || createUnknown;
  setText(createStart, createBase?.start
    ? t.createBase(createBase.room.name, createBase.start.branch ?? t.detached, createBase.start.commit.slice(0, 12))
    : createBase && !createFault ? t.createBaseChecking(createBase.room.name) : "");
  createStart.title = createBase?.start?.commit ?? "";
  setText(createTechnical, createFault?.() ?? "");
  const agent = createBase?.agent;
  createAgentChoice.hidden = !createBase?.chooseAgent;
  createAgent.disabled = creating || createUnknown;
  if (agent) createAgent.value = agent;
  createTaskHelp.textContent = agent ? t.taskCreatePrivacy(agentName(agent) ?? t.codexName) : "";
  const issue = agent ? taskIssue(createInstruction.value, agent) : "";
  createSubmit.disabled = creating || createUnknown || !createBase?.start || !agent || !!issue;
  setText(createError, createMessage?.() || issue || (createBase && !plain && !agent ? t.setupChecking : ""));
}

// Before the first answer about the workspace, or without one.
function renderWithoutSnapshot() {
  element("counts").textContent = t.workspaceReady;
  renderPicker([["", t.chooseWorktree]]);
  if (workspaceState !== "failed") return;
  empty.hidden = false;
  empty.textContent = t.workspaceNotLoaded;
}

function renderSnapshot(data: Snapshot) {
  const managing = document.activeElement === projectsButton;
  projectsButton.hidden = !data.projects.length;
  if (managing && projectsButton.hidden) register.focus({ preventScroll: true });
  projects.show(data.projects);
  const count = data.rooms.reduce((total, room) => total + (room.liveSessions
    ?? Number(room.state === "running" || room.state === "unknown")), 0);
  const elsewhere = outsideWatch.agents.length;
  element("counts").textContent = [t.counts(data.projectCount, data.rooms.length, count),
    ...(elsewhere ? [t.outside.count(elsewhere)] : [])].join(" · ");
  element("setup").toggleAttribute("data-beside", elsewhere > 0);
  empty.hidden = data.rooms.length > 0 || elsewhere > 0 || data.projectCount === 0;
  empty.textContent = t.noWorktrees;
  renderResidents(data);
  // Move focus off the setup card after the updated forest controls are ready.
  setup.show(data.projectCount === 0, () => (picker.disabled ? register : picker).focus({ preventScroll: true }));
}

function renderResidents(data: Snapshot) {
  if (findSection(terminal.sessionKey)) sessionOrder = sections.map(({ room }) => room.id);
  const located = locationId;
  const wasSeated = !!findSection(located)?.slot;
  roomsById = new Map(data.rooms.map((room) => [room.id, room]));
  const tabs = new Map(data.rooms.map(({ id }) => [id, terminal.residentTabs(id)]));
  reservations = reserveSeats(reservations, data.rooms.map((room) =>
    room.state === "idle" && tabs.get(room.id)?.residents.length ? { ...room, state: "exited" } : room
  ), !data.warnings.length);
  const displayed = new Map<string, Omit<Section, "slot" | "desk">>();
  const withSessionSeats = new Set(reservations.flatMap(({ id }) => id.includes(".") ? [id.split(".", 1)[0]] : []));
  for (const place of data.rooms) {
    const { id } = place;
    const open = tabs.get(id);
    const residents = open?.residents ?? [];
    const extraKeys = residents.flatMap(({ key }) => key === id ? [] : [key]);
    if (open && (extraKeys.length || withSessionSeats.has(id))) reservations = reserveSessionSeats(reservations, id, extraKeys);
    for (const { key, number, checkout, agent, state, sessionId } of residents) {
      const signName = sessionName(key) ?? (key === id ? undefined : `${agentName(agent) ?? t.sessionTabs} ${number}`);
      const name = signName ? `${place.name} · ${signName}` : place.name;
      const room = { ...place, id: key, name, state, agent, sessionId, checkoutKey: checkout || place.checkoutKey };
      displayed.set(key, { room, place, sessionKey: key, activityKey: "@" + key, signName });
    }
    const primaryReported = place.sessionId !== null && !residents.some(({ sessionId }) => sessionId === place.sessionId);
    if (!displayed.has(id) && !open?.firstClosed && (primaryReported || !residents.length)) {
      displayed.set(id, { room: place, sessionKey: place.state === "exited" && !residents.length ? id : undefined });
    }
    if (!displayed.has(id) && !residents.length) displayed.set(id, { room: { ...place, state: "idle", sessionId: null } });
    // The first session has no resident entry of its own while it is the only one.
    const given = sessionName(id);
    const first = given ? displayed.get(id) : undefined;
    if (first && !first.signName) {
      displayed.set(id, { ...first, place, signName: given, room: { ...first.room, name: `${place.name} · ${given}` } });
    }
  }
  for (const [key, section] of displayed) {
    if (section.sessionKey || section.room.state !== "idle") displayed.set(key, { ...section, since: sessionSince(key) });
  }
  const outside = outsideNumbers.group(outsideWatch.agents, data.rooms);
  reservations = reserveOutsideSeats(reservations, outside.map(({ key, agents }) => ({
    key, ids: agents.map(({ agent }) => outsideSeat(agent.id)),
  })));
  for (const { place, agents } of outside) {
    for (const { agent: { id, agent, folder, started }, number } of agents) {
      const numbered = (name = "") => number > 1 ? `${name} ${number}` : name;
      const signName = place && numbered(agentName(agent));
      displayed.set(outsideSeat(id), { place, signName, room: {
        id: outsideSeat(id), projectId: "", project: place?.project ?? "", branch: null, git: false, path: folder,
        name: place ? `${place.name} · ${signName}` : numbered(folderName(folder)),
        state: "running", sessionId: null, agent, outside: { id, folder, started, registered: !!place },
      } });
    }
  }
  writeSeats();
  const ordered: Array<Omit<Section, "desk">> = [];
  for (const seat of reservations) {
    const section = displayed.get(seat.id);
    if (!section || (section.room.state === "idle" && !section.sessionKey)) continue;
    ordered.push({ ...section, slot: workSlot(seat) });
    displayed.delete(seat.id);
  }
  ordered.push(...displayed.values());
  activity.watch([
    ...data.rooms.filter(({ state }) => state === "running"),
    ...ordered.flatMap(({ room: { state, sessionId }, activityKey }) =>
      activityKey && state === "running" ? [{ id: activityKey, sessionId }] : []),
  ]);
  sections = ordered.map((section) => {
    const { room, activityKey } = section;
    return { ...section, desk: {
      id: room.id, title: branchName(section.place ?? room),
      agent: room.state === "idle" && !section.sessionKey ? undefined : agentName(room.agent),
      state: room.state, ...condition(room, activityKey),
    } };
  });
  sectionsById = new Map(sections.map((section) => [section.room.id, section]));
  const places: Record<string, WorkKind> = {};
  for (const { room, slot } of sections) if (slot && !room.outside) places[room.id] = slot.kind;
  forestNews.showPlaces(places);
  if (!findSection(locationId)) locationId = sections[0]?.room.id;
  const options = sections.map((section) =>
    [section.room.id, section.room.outside ? `${sectionName(section)} / ${t.outside.mark}` : section.room.git === false ? sectionName(section)
      : [section.room.project, sectionName(section), branchName(section.place ?? section.room)].join(" / ")],
  );
  renderPicker(options.length ? options : [["", t.chooseWorktree]]);
  picker.disabled = sections.length === 0;
  if (selectedId && !findSection(selectedId)) {
    const hadFocus = bubble.contains(document.activeElement) ||
      (document.activeElement as HTMLElement | null)?.dataset.desk === selectedId;
    clearSelection();
    if (hadFocus) (sections.length ? picker : register).focus({ preventScroll: true });
  }
  search.show(sections.map(({ room }) => room));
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
        snapshot = data;
        recovery = { entries: data.recoveries ?? [], fault: data.recoveryFault };
        draftWaiting = !!data.draftNotice;
        editor?.showRecoveries(recovery.entries, recovery.fault);
        problem = damage = undefined;
        restore.show();
        terminal.verify(data.rooms, new Set(data.projects.map(({ id }) => id)),
          data.retainedMissingSessions && new Set(data.retainedMissingSessions));
        changes.verify();
        editor?.verify(new Set(data.rooms.map((room) => room.id)));
        workspaceState = data.warnings.length ? "partly" : "ready";
        renderConnection();
        renderSnapshot(data);
      } catch (error) {
        if (queuedRefresh) continue;
        // "No answer" already says to refresh, and refreshing neither makes this version newer nor mends a file.
        problem = () => isFault(error) && !["noAnswer", "projectsNewer", "projectsDamaged", "projectsMissing"].includes(error.code) ? `${errorText(error)} ${t.tryRefresh}` : errorText(error);
        workspaceState = "failed";
        renderConnection();
        if (!snapshot) renderWithoutSnapshot();
        const [drafts, saved, damaged] = await Promise.allSettled([
          invoke<{ entries: unknown[]; unreadable: boolean; discardIncomplete?: boolean }>("editor_draft", { action: { kind: "list" } }),
          invoke<RecoveryHistory>("editor_recovery"),
          isFault(error) && ["projectsDamaged", "projectsMissing"].includes(error.code) ? invoke<Damage | null>("projects_damage") : undefined,
        ]);
        if (queuedRefresh) continue;
        damage = damaged.status === "fulfilled" && damaged.value || undefined;
        restore.show(damage);
        draftWaiting = drafts.status === "rejected" || !!(drafts.value.entries.length || drafts.value.unreadable || drafts.value.discardIncomplete);
        recovery = saved.status === "fulfilled" ? saved.value : { ...recovery, fault: { code: "recoveryUnavailable" } };
        editor?.showRecoveries(recovery.entries, recovery.fault);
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
  const base = createBase = { room };
  createName.value = createBranch.value = createInstruction.value = "";
  createDetails.open = false;
  composingCreateField = false;
  createUnknown = false;
  createMessage = createFault = undefined;
  renderCreate();
  openModal(createDialog);
  if (room.git === false) {
    createPickFolder.focus();
    return;
  }
  createName.focus();
  void readCreateStart(base);
  void readCreateTools(base);
}

async function readBranchSuggestion() {
  const base = createBase;
  const name = createName.value;
  if (!base || !createDialog.open || !createDetails.open || base.branchOverride) return;
  createBranch.value = "";
  if (!name.trim()) return;
  const branch = await invoke<string>("worktree_suggest_branch", { worktreeId: base.room.id, name }).catch(() => "");
  if (createDialog.open && createBase === base && createName.value === name && !base.branchOverride) {
    createBranch.value = branch;
  }
}

createDetails.addEventListener("toggle", () => void readBranchSuggestion());
for (const field of [createName, createBranch]) {
  field.addEventListener("compositionstart", () => { composingCreateField = true; });
  field.addEventListener("compositionend", () => { composingCreateField = false; });
}
createName.addEventListener("input", () => {
  if (!createUnknown && createBase?.start) createMessage = createFault = undefined;
  renderCreate();
  void readBranchSuggestion();
});
createBranch.addEventListener("input", () => {
  if (!createBase) return;
  createBase.branchOverride = createBranch.value || undefined;
  if (!createUnknown && createBase.start) createMessage = createFault = undefined;
  renderCreate();
});

createPickFolder.addEventListener("click", async () => {
  const base = createBase;
  if (!base || creating) return;
  creating = true;
  createMessage = undefined;
  renderCreate();
  createDialog.focus();
  try {
    const projectId = await invoke<string | null>("project_register", { fromFolder: base.room.projectId });
    if (!projectId) return;
    eventMessage = () => t.registered;
    await update();
    createDialog.close();
    terminal.close();
    clearSelection();
    const index = sections.findIndex(({ room }) => room.projectId === projectId);
    if (index >= 0) {
      goToRoom(index, true);
      selectDesk(sections[index].room.id);
    }
  } catch (error) {
    createMessage = () => errorText(error);
    // The selected folder may have acquired repository metadata since the dialog opened.
    void update();
  } finally {
    creating = false;
    renderCreate();
    if (createDialog.open) createPickFolder.focus();
  }
});

async function readCreateTools(base: CreateBase) {
  const readiness = await invoke<Readiness>("readiness").catch(() => undefined);
  if (!createDialog.open || createBase !== base) return;
  const claude = readiness?.claudeCode?.state === "ready";
  const codex = readiness?.codex.state === "ready";
  base.chooseAgent = claude && codex;
  base.agent = claude && !codex ? "claude-code" : "codex";
  renderCreate();
}

async function readCreateStart(base: CreateBase) {
  const current = () => createDialog.open && createBase === base;
  try {
    const start = await invoke<WorktreeStart>("worktree_start", { worktreeId: base.room.id });
    if (current()) base.start = start;
  } catch (error) {
    if (current()) {
      createFault = () => errorText(error);
      createMessage = () => t.createStartUnavailable;
    }
  } finally {
    if (current()) renderCreate();
  }
}

addDesk.addEventListener("click", () => {
  const section = findSection(locationId);
  if (section) openCreate(section.place ?? section.room);
});

createCancel.addEventListener("click", () => createDialog.close());
createDialog.addEventListener("cancel", (event) => {
  if (creating || composingCreateField || composingCreateTask()) event.preventDefault();
});
// A browser closes a dialog on a second Escape whatever its cancel listener says, and the reason of a
// refusal would then be written where nobody sees it.
createDialog.addEventListener("keydown", (event) => {
  if (creating && event.key === "Escape") event.preventDefault();
});
createDialog.addEventListener("close", () => {
  if (createDialog.open) return;
  createBase = undefined;
  createInstruction.value = "";
  renderCreate();
});
const composingCreateTask = writingTask(createInstruction, () => {
  if (!creating && !createUnknown && createBase?.start) createMessage = createFault = undefined;
  renderCreate();
});
createAgent.addEventListener("change", () => {
  if (!createBase?.chooseAgent || creating || createUnknown) return;
  createBase.agent = createAgent.value === "claude-code" ? "claude-code" : "codex";
  createMessage = createFault = undefined;
  renderCreate();
});
createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const base = createBase;
  const agent = base?.agent;
  const text = createInstruction.value;
  if (!base?.start || !agent || creating || createUnknown || composingCreateField || composingCreateTask() || taskIssue(text, agent)) return;
  const tool = agentName(agent) ?? t.codexName;
  const showsTool = base.chooseAgent || agent === "claude-code";
  const assign = !!text.trim();
  const args = { worktreeId: base.room.id, name: createName.value, branch: base.branchOverride, expected: base.start, agent };
  creating = true;
  createFault = undefined;
  createMessage = () => assign ? t.taskCreating(tool) : showsTool ? t.creatingFor(tool) : t.creating;
  renderCreate();
  // The disabled controls drop the focus, and Escape would not reach the listener above.
  createDialog.focus();
  try {
    const result = assign ? await invoke<{
      room: CreatedSpot;
      launch: { Ok: { id: number; state: Room["state"] } } | { Err: unknown };
    }>("task_create", { ...args, instruction: instruction(text) }) : undefined;
    const room = result?.room ?? await invoke<CreatedSpot>("worktree_create", args);
    const launched = result && "Ok" in result.launch ? result.launch.Ok : undefined;
    if (launched) Object.assign(room, { state: launched.state, sessionId: launched.id, agent });
    createDialog.close();
    terminal.close();
    clearSelection();
    const existing = snapshot?.rooms ?? [];
    snapshot = {
      rooms: [...existing.filter(({ id }) => id !== room.id), room],
      projects: snapshot?.projects ?? [],
      projectCount: snapshot?.projectCount ?? 1,
      warnings: snapshot?.warnings ?? [],
      recoveries: snapshot?.recoveries,
      recoveryFault: snapshot?.recoveryFault,
    };
    renderSnapshot(snapshot);
    const launchError = result && "Err" in result.launch ? result.launch : undefined;
    eventMessage = room.agentFault ? () => [
      t.createChoiceFailed(room.name, tool, errorText(room.agentFault)),
      assign ? t.createChoiceRecover : "",
    ].filter(Boolean).join(" ")
      : launchError ? () => t.taskStartFailed(room.name, tool, errorText(launchError.Err))
      : launched?.state === "running" ? () => t.taskCreated(room.name, tool)
      : launched ? () => t.taskStartFailed(room.name, tool, taskUnknown(agent))
      : () => t.created(room.name, tool);
    goToRoom(sections.findIndex(({ room: current }) => current.id === room.id), true);
    selectDesk(room.id);
    void update();
  } catch (error) {
    createUnknown = outcomeUnknown(error);
    createFault = () => errorText(error);
    createMessage = createUnknown
      ? () => assign ? t.taskCreateUnknown(tool) : t.createUnknown(tool)
      : () => isFault(error) && error.code === "badWorkspaceName" ? errorText(error)
        : isFault(error) && error.code === "worktreeBaseChanged" ? t.createStartChanged
        : assign || showsTool ? t.createFailed(tool, t.createReviewDetails) : t.createWorkspaceFailed;
    if (isFault(error) && error.code === "worktreeBaseChanged") {
      base.start = undefined;
      renderCreate();
      await readCreateStart(base);
    }
    renderCreate();
    void update();
  } finally {
    creating = false;
    renderCreate();
    if (createDialog.open) createName.focus();
  }
});

async function registerProject(button: HTMLButtonElement) {
  if (register.disabled) return;
  register.disabled = button.disabled = true;
  button.ariaBusy = "true";
  eventMessage = undefined;
  let added = false;
  const first = button.id === "setup-register" || snapshot?.projectCount === 0;
  try {
    added = !!await invoke<string | null>("project_register");
    if (added) eventMessage = () => t.registered;
  } catch (error) {
    eventMessage = () => errorText(error);
  } finally {
    register.disabled = button.disabled = false;
    button.ariaBusy = null;
    await update();
    const own = sections.filter(({ room }) => !room.outside);
    const place = own.length === 1 ? own[0] : undefined;
    const active = document.activeElement;
    if (added && first && place?.room.git === false
      && (active === document.body || active === picker || active === register)) {
      terminal.open(place.room, place.desk);
    }
    // Disabling dropped the focus. Give it back, or move on when the card is gone.
    if (document.activeElement === document.body ||
        (added && first && document.activeElement === register && !picker.disabled)) {
      (added && first && !picker.disabled ? picker : button.offsetParent ? button : register).focus({ preventScroll: true });
    }
  }
}

register.addEventListener("click", () => void registerProject(register));
let projectsOpener = projectsButton;
const projects = new ProjectList(update, (id) => terminal.forgetProject(id), () => {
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
const conversationRecords: Record<Agent, string> = {
  codex: "conversations.json, conversations-in-progress",
  "claude-code": "claude-conversations.json",
  shell: "",
};
const removal = new RemoveQuestion(update, (room, { trashed, uncleared }) => {
  if (snapshot) {
    snapshot = { ...snapshot, rooms: snapshot.rooms.filter(({ id }) => id !== room.id) };
    renderSnapshot(snapshot);
  }
  // Warnings about others keep the seats of what is missing, and this one is known to be gone.
  reservations = reservations.filter(({ id }) => id !== room.id && !id.startsWith(room.id + "."));
  writeSeats();
  eventMessage = () => {
    const removed = trashed ? t.removedToTrash(room.name) : t.removed(room.name);
    if (!uncleared.length) return removed;
    const records = uncleared.map((agent) => `${agentName(agent)} (${conversationRecords[agent]})`);
    return `${removed} ${t.removedRemembered(new Intl.ListFormat(language).format(records))}`;
  };
  renderNotice();
  terminal.forgetWorktree(room.id);
  focusForest(room.id);
  // An answer from before may still be on its way, and the next one asks Git.
  fresh = true;
  void update();
}, (text) => {
  eventMessage = text;
  renderNotice();
});
const restore = new RestoreQuestion(update, (kept) => {
  // An answer about the damaged list may still be on its way, and the next one asks Git.
  problem = damage = undefined;
  restore.show();
  fresh = true;
  eventMessage = () => kept === null ? t.restoredMissing : t.restored(kept);
  renderNotice();
}, () => {
  // Closing gave the focus back already, unless the button that asked is gone.
  const active = document.activeElement as HTMLElement;
  if (active !== document.body && usable(active)) return;
  if (noticeRestore.offsetParent) noticeRestore.focus({ preventScroll: true });
  // Not a button: a key that is pressed once more must not do anything else.
  else if (!gridFallback) map.focus({ preventScroll: true });
  else focusProjects();
});
noticeRestore.addEventListener("click", () => {
  // Where the focus returns to. WebKit does not focus a button that is clicked.
  noticeRestore.focus({ preventScroll: true });
  restore.open();
});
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
  eventMessage = undefined;
  fresh = true;
  void update();
});
document.addEventListener("visibilitychange", () => {
  window.clearTimeout(refreshTimer);
  if (!document.hidden) {
    const answer = activity.refresh();
    scene?.hold(answer);
    outsideWatch.refresh();
    void update();
  }
});

function relabel() {
  renderLegend();
  renderConnection();
  renderCreate();
  if (snapshot) renderSnapshot(snapshot);
  else renderWithoutSnapshot();
  renderNotice(false);
  renderSelection();
}

onLanguage(relabel);
async function sessionWaiting(key: string) {
  const conditions = await invoke<Record<string, Condition>>("terminal_activity", { all: true }).catch(() => undefined);
  return conditions?.[key]?.waiting;
}

watchNudges(async (target) => {
  await update();
  await activity.refresh();
  if (!canOpenNudge()) return false;
  const section = target && workspaceState !== "failed"
    ? findSection(target.session) ?? findSection(target.id) : undefined;
  if (section && target?.session && (await sessionWaiting(target.session))?.number === target.number) {
    findResident(section.room.id, false);
    terminal.open(section.place ?? section.room, section.desk, target.session);
  } else if (section && target && activity.waiting(section.activityKey ?? target.id)?.number === target.number) {
    findResident(target.id, false);
  } else {
    terminal.close();
    focusForest();
  }
  return true;
});
renderLegend();
renderConnection();
renderWithoutSnapshot();
renderMap();
void update();
outsideWatch.refresh();
if (import.meta.env.VITE_MOSSBAND_PERF) void run();
