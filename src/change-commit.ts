import { invoke } from "@tauri-apps/api/core";
import { newNoteId, patchRows } from "./changes-notes";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { errorText, isFault, type Fault, type Room } from "./model";
import { t } from "./text";

interface Pick {
  path: string;
  previous: string | null;
}

export interface CommitFile extends Pick {
  unavailable?: () => string;
  status: () => string;
}

interface Review {
  branch: string;
  branchLabel: string;
  head: string;
  files: { selection: Pick; version: string }[];
  execution?: { hooks: string[]; signing: string | null };
}

interface Patch {
  patch: string;
  oldMode: string | null;
  newMode: string | null;
}

type Prepared = { kind: "prepared"; review: Review; files: Patch[] };
interface Effects {
  changedPaths: string[];
  omittedPaths?: string[];
  workingPaths?: string[];
  actualPatch?: string | null;
  actualMessage: string | null;
  differentParent: boolean;
  branchUnverified?: boolean;
  comparisonUnavailable: boolean;
  postCommitProblem: boolean;
  output: string;
}
type Receipt = { kind: "ready" } | { kind: "committed"; commit: string; attempt: string; indexWarning?: boolean; effects?: Effects }
  | { kind: "notCommitted"; attempt: string; problem?: Fault; retainedStaging?: string[] };
type Answer = Prepared | Receipt | { kind: "blocked"; receipt: Receipt; problem: Fault };
type Progress = { kind: "progress"; active: boolean; hook: string | null; seconds: number };

interface Draft {
  message: string;
  pending?: string;
  seen?: string;
  backgroundProblem?: { attempt: string; problem: unknown };
}

interface Open {
  room: Room;
  current(): boolean;
  files: CommitFile[];
  key: string;
  draft: Draft;
  partial: boolean;
  picked: Set<string>;
  prepared?: Prepared;
  receipt?: string;
  remaining?: { files: CommitFile[]; partial: boolean };
  remainingProblem?: unknown;
  indexWarning?: boolean;
  effects?: Effects;
  canceling?: boolean;
  progress?: Progress;
  retainedStaging?: string[];
  cleanupProblem?: Fault;
  resultUnknown: boolean;
  notRecorded?: boolean;
  busy?: "prepare" | "commit" | "check";
  problem?: unknown;
}

function element<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

function commitProblem(error: unknown) {
  if (!isFault(error) || !["commitHookFailed", "commitRunTimeout", "commitCanceled"].includes(error.code)) return errorText(error);
  const message = errorText({ code: error.code, value: error.value });
  const output = error.cause?.detail ?? error.detail;
  return output ? `${message}\n${output}` : message;
}

const maxFiles = 40;
const maxBytes = 16 * 1024;
const signingNames: Record<string, string> = { openpgp: "OpenPGP", ssh: "SSH", x509: "X.509" };
const unknown = (error: unknown) => !isFault(error) || ["noAnswer", "gitTimeout", "commitUnknown", "commitBusy"].includes(error.code);

export class ChangeCommit {
  private readonly dialog = element<HTMLDialogElement>("changes-commit-dialog");
  private readonly select = element("commit-select");
  private readonly review = element("commit-review");
  private readonly choices = element("commit-choices");
  private readonly changes = element("commit-files");
  private readonly message = element<HTMLTextAreaElement>("commit-message");
  private readonly next = element<HTMLButtonElement>("commit-next");
  private readonly back = element<HTMLButtonElement>("commit-back");
  private readonly confirm = element<HTMLButtonElement>("commit-confirm");
  private readonly cancel = element<HTMLButtonElement>("commit-cancel");
  private readonly check = element<HTMLButtonElement>("commit-check");
  private readonly closeButton = element<HTMLButtonElement>("commit-close");
  private readonly continueButton = element<HTMLButtonElement>("commit-continue");
  private readonly push = element<HTMLButtonElement>("commit-push");
  private readonly drafts = new Map<string, Draft>();
  private readonly detached = new Map<string, Open>();
  private progressTimer?: number;
  private progressRun = 0;
  private openView?: Open;

  constructor(
    private readonly refreshed: (committed: boolean) => void,
    private readonly restoreFocus: () => void,
    private readonly residentMayWrite: (room: Room) => boolean,
    private readonly openPush: () => void,
  ) {
    this.next.addEventListener("click", () => void this.prepare());
    this.confirm.addEventListener("click", () => void this.commit());
    this.cancel.addEventListener("click", () => void this.cancelCommit());
    this.check.addEventListener("click", () => void this.status());
    this.closeButton.addEventListener("click", () => this.close());
    this.back.addEventListener("click", () => this.backToSelection());
    this.continueButton.addEventListener("click", () => this.continue());
    this.push.addEventListener("click", () => {
      if (!this.openView?.current()) return;
      this.close(true);
      this.openPush();
    });
    this.message.addEventListener("input", () => {
      const view = this.openView;
      if (!view || view.busy) return;
      view.draft.message = this.message.value;
      this.keep(view);
      this.render();
    });
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.close();
    });
    this.dialog.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) event.preventDefault();
    });
    onLanguage(() => {
      if (!this.openView) return;
      this.renderChoices(this.openView);
      this.renderReview(this.openView);
      this.render();
    });
  }

  open(room: Room, files: CommitFile[], partial: boolean, current: () => boolean) {
    if (this.openView) return;
    const key = `agent-office.commit-draft.${room.checkoutKey ?? room.id}`;
    const draft = this.drafts.get(key) ?? this.readDraft(key);
    const active = this.detached.get(key);
    const view = this.openView = active ?? { room, current, files, key, draft, partial, picked: new Set(), resultUnknown: !!draft.pending };
    view.room = room;
    view.current = current;
    this.message.value = draft.message;
    this.renderChoices(view);
    this.renderReview(view);
    this.render();
    openModal(this.dialog);
    this.closeButton.focus({ preventScroll: true });
    if (active) this.watchProgress(view);
    else void this.status();
  }

  verify() {
    if (!this.openView?.current()) this.close(true);
    else this.render();
  }

  remainingChanges(room: Room, files: CommitFile[], partial: boolean) {
    const view = this.openView;
    if (!view?.receipt || view.room !== room) return;
    view.remaining = { files, partial };
    view.remainingProblem = undefined;
    this.render();
  }

  changesFailed(room: Room, error: unknown) {
    const view = this.openView;
    if (!view?.receipt || view.room !== room) return;
    view.remainingProblem = error;
    this.render();
  }

  close(detach = false) {
    const view = this.openView;
    if (!view || !detach && view.busy === "commit" && !this.usesNativeGit(view)) return;
    if (view.busy === "commit") this.detached.set(view.key, view);
    this.progressRun++;
    window.clearTimeout(this.progressTimer);
    this.openView = undefined;
    this.dialog.close();
    if (!detach) this.restoreFocus();
    this.refreshed(false);
  }

  private readDraft(key: string): Draft {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "null");
      if (saved && typeof saved.message === "string") {
        return { message: saved.message, pending: typeof saved.pending === "string" ? saved.pending : undefined,
          seen: typeof saved.seen === "string" ? saved.seen : undefined };
      }
    } catch { /* The message stays in memory when storage is unavailable. */ }
    return { message: "" };
  }

  private keep(view: Open) {
    this.drafts.set(view.key, view.draft);
    try {
      const { message, pending, seen } = view.draft;
      if (message || pending || seen) localStorage.setItem(view.key, JSON.stringify({ message, pending, seen }));
      else localStorage.removeItem(view.key);
    } catch { /* The open window still retains the draft. */ }
  }

  private identity(view: Open) {
    return this.openView === view && view.current();
  }

  private async status() {
    const view = this.openView;
    if (!view || view.busy) return;
    const checkingAgain = document.activeElement === this.check;
    view.busy = "check";
    view.problem = undefined;
    view.cleanupProblem = undefined;
    view.retainedStaging = undefined;
    view.notRecorded = false;
    this.render();
    try {
      const answer = await invoke<Answer>("worktree_commit", { worktreeId: view.room.id, action: { kind: "status" } });
      if (this.identity(view)) this.showResult(view, answer);
    } catch (error) {
      if (this.identity(view)) {
        view.problem = error;
        view.resultUnknown ||= isFault(error) && error.code === "commitUnknown";
      }
    } finally {
      view.busy = undefined;
      this.render();
      if (checkingAgain && this.identity(view) && this.check.hidden) {
        (this.next.hidden || this.next.disabled ? this.closeButton : this.next).focus();
      }
    }
  }

  private async prepare() {
    const view = this.openView;
    if (!view || this.next.disabled || !this.identity(view)) return;
    const files = view.files.filter(({ path }) => view.picked.has(path)).map(({ path, previous }) => ({ path, previous }));
    view.busy = "prepare";
    view.problem = undefined;
    view.retainedStaging = undefined;
    view.notRecorded = false;
    this.render();
    try {
      const answer = await invoke<Answer>("worktree_commit", { worktreeId: view.room.id, action: { kind: "prepare", files } });
      if (!this.identity(view)) return;
      if (answer.kind === "blocked") {
        this.showResult(view, answer);
        return;
      }
      if (answer.kind !== "prepared") throw Error();
      view.prepared = answer;
      this.renderReview(view);
    } catch (error) {
      if (this.identity(view)) view.problem = error;
    } finally {
      view.busy = undefined;
      this.render();
      if (this.identity(view) && view.prepared) element("commit-branch").focus({ preventScroll: true });
      else if (this.identity(view)) this.next.focus({ preventScroll: true });
    }
  }

  private async commit() {
    const view = this.openView;
    if (!view?.prepared || this.confirm.disabled || !this.identity(view)) return;
    const attempt = newNoteId();
    const { review } = view.prepared;
    const { message } = view.draft;
    view.busy = "commit";
    view.canceling = false;
    view.progress = undefined;
    view.problem = undefined;
    view.notRecorded = false;
    view.draft.pending = attempt;
    this.keep(view);
    this.render();
    if (!this.cancel.hidden) element("commit-status").focus();
    this.watchProgress(view);
    try {
      const answer = await invoke<Answer>("worktree_commit", { worktreeId: view.room.id,
        action: { kind: "commit", review, message, attempt } });
      if (answer.kind === "committed" && answer.attempt === attempt) {
        view.draft.message = "";
        this.keep(view);
      }
      if (this.identity(view)) {
        this.showResult(view, answer);
        if (!view.receipt) {
          view.prepared = undefined;
          this.refreshed(false);
        }
      }
    } catch (error) {
      view.resultUnknown = unknown(error);
      if (!view.resultUnknown) {
        view.draft.pending = undefined;
        if (this.identity(view)) view.draft.seen = attempt;
        else view.draft.backgroundProblem = { attempt, problem: error };
        this.keep(view);
      }
      if (this.identity(view)) {
        view.problem = error;
        view.prepared = undefined;
        this.refreshed(false);
      }
    } finally {
      view.busy = undefined;
      this.detached.delete(view.key);
      if (this.identity(view)) window.clearTimeout(this.progressTimer);
      this.render();
      if (this.identity(view)) (view.resultUnknown ? this.check : view.receipt ? element("commit-receipt") : this.next).focus();
    }
  }

  private usesNativeGit(view: Open) {
    const execution = view.prepared?.review.execution;
    return !!(execution?.hooks.length || execution?.signing);
  }

  private watchProgress(view: Open) {
    window.clearTimeout(this.progressTimer);
    const run = ++this.progressRun;
    const attempt = view.draft.pending;
    if (!attempt || !this.usesNativeGit(view)) return;
    const poll = async () => {
      try {
        const progress = await invoke<Progress>("worktree_commit", {
          worktreeId: view.room.id, action: { kind: "progress", attempt },
        });
        if (run === this.progressRun && this.identity(view) && view.busy === "commit" && progress.kind === "progress") {
          view.progress = progress;
          this.renderActivity(view);
        }
      } catch { /* The commit request reports its outcome independently of polling. */ }
      if (run === this.progressRun && this.identity(view) && view.busy === "commit") {
        this.progressTimer = window.setTimeout(poll, 500);
      }
    };
    this.progressTimer = window.setTimeout(poll, 250);
  }

  private async cancelCommit() {
    const view = this.openView;
    const attempt = view?.draft.pending;
    if (!view || !attempt || view.busy !== "commit" || view.canceling || this.cancel.hidden) return;
    view.canceling = true;
    this.render();
    try {
      await invoke("worktree_commit", { worktreeId: view.room.id, action: { kind: "cancel", attempt } });
    } catch (error) {
      if (this.identity(view) && view.busy === "commit") {
        view.canceling = false;
        view.problem = error;
        this.render();
      }
    }
  }

  private showResult(view: Open, answer: Answer) {
    const pending = view.draft.pending;
    if (answer.kind === "prepared") throw Error();
    if (answer.kind === "blocked") {
      this.showResult(view, answer.receipt);
      if (answer.problem.code === "commitStageRollback") view.cleanupProblem = answer.problem;
      else view.problem = answer.problem;
      return;
    }
    const background = view.draft.backgroundProblem;
    const unseenNative = answer.kind === "committed" && !!answer.effects && !pending && !background && view.draft.seen !== answer.attempt;
    if (answer.kind === "committed" && (pending === answer.attempt || unseenNative)) {
      view.receipt = answer.commit;
      view.draft.seen = answer.attempt;
      view.indexWarning = answer.indexWarning;
      view.effects = answer.effects;
      view.remaining = undefined;
      view.remainingProblem = undefined;
      if (pending === answer.attempt) view.draft.message = this.message.value = "";
      view.prepared = undefined;
      view.picked.clear();
      view.files = [];
      this.renderChoices(view);
      this.refreshed(true);
    }
    if (pending && (answer.kind !== "committed" || pending !== answer.attempt)) {
      view.notRecorded = true;
    }
    if (answer.kind === "notCommitted" && answer.problem &&
        (pending === answer.attempt || !pending && !background && view.draft.seen !== answer.attempt)) {
      view.notRecorded = true;
      view.problem = answer.problem;
      view.draft.seen = answer.attempt;
    }
    view.retainedStaging = answer.kind === "notCommitted" ? answer.retainedStaging : undefined;
    if (background && !view.receipt && !view.problem) {
      view.problem = background.problem;
      view.draft.seen = background.attempt;
    }
    view.draft.backgroundProblem = undefined;
    view.resultUnknown = false;
    view.draft.pending = undefined;
    this.keep(view);
  }

  private backToSelection() {
    const view = this.openView;
    if (!view || view.busy) return;
    view.prepared = undefined;
    this.render();
    this.next.focus();
  }

  private continue() {
    const view = this.openView;
    if (!view?.remaining || this.continueButton.disabled || !this.identity(view)) return;
    view.files = view.remaining.files;
    view.partial = view.remaining.partial;
    view.receipt = undefined;
    view.remaining = undefined;
    view.remainingProblem = undefined;
    view.indexWarning = undefined;
    view.effects = undefined;
    this.renderChoices(view);
    this.render();
    (this.choices.querySelector<HTMLInputElement>("input:not(:disabled)") ?? this.closeButton).focus();
  }

  private label(file: Pick) {
    return file.previous ? t.changesMove(file.previous, file.path) : file.path;
  }

  private renderChoices(view: Open) {
    const focused = (document.activeElement as HTMLElement | null)?.dataset.commitPath;
    this.choices.replaceChildren(...view.files.map((file, index) => {
      const row = document.createElement("li");
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.commitPath = file.path;
      input.checked = view.picked.has(file.path);
      const name = document.createElement("span");
      name.textContent = this.label(file);
      const detail = document.createElement("span");
      detail.id = `commit-choice-${index}`;
      detail.className = "commit-file-detail";
      detail.textContent = file.unavailable?.() ?? file.status();
      input.setAttribute("aria-describedby", detail.id);
      input.addEventListener("change", () => {
        if (input.checked) view.picked.add(file.path);
        else view.picked.delete(file.path);
        this.render();
      });
      label.append(input, name);
      row.append(label, detail);
      return row;
    }));
    if (focused) [...this.choices.querySelectorAll("input")].find((input) => input.dataset.commitPath === focused)?.focus();
  }

  private renderReview(view: Open) {
    const prepared = view.prepared;
    if (!prepared) return;
    const { branchLabel, head, files } = prepared.review;
    element("commit-branch").textContent = t.commitBranch(branchLabel, head.slice(0, 12));
    element("commit-branch").title = head;
    this.changes.replaceChildren(...files.map(({ selection }, index) => {
      const { patch, oldMode, newMode } = prepared.files[index];
      const detail = document.createElement("details");
      detail.open = index === 0;
      const title = document.createElement("summary");
      title.textContent = this.label(selection);
      const status = view.files.find((file) => file.path === selection.path)?.status();
      if (status) {
        const label = document.createElement("span");
        label.className = "commit-review-status";
        label.textContent = ` ${status}`;
        title.append(label);
      }
      detail.append(title);
      if (newMode && oldMode !== newMode && (oldMode === "100755" || newMode === "100755")) {
        const mode = document.createElement("p");
        mode.textContent = newMode === "100755" ? t.commitExecutable : t.commitExecutableRemoved;
        detail.append(mode);
      }
      if (patch) {
        const pre = document.createElement("pre");
        pre.tabIndex = 0;
        pre.setAttribute("aria-label", t.commitPatch(this.label(selection)));
        for (const row of patchRows(patch)) {
          const line = document.createElement("span");
          line.className = row.raw[0] === "+" ? "plus" : row.raw[0] === "-" ? "minus" : "";
          line.textContent = row.raw.replace(/\r/g, "␍");
          pre.append(line);
        }
        detail.append(pre);
      } else {
        const none = document.createElement("p");
        none.textContent = t.changesNoLines;
        detail.append(none);
      }
      return detail;
    }));
  }

  private render() {
    const view = this.openView;
    if (!view) return;
    const busy = !!view.busy;
    const picked = view.picked.size;
    const blocked = !!view.resultUnknown || !!view.cleanupProblem || view.problem && isFault(view.problem) &&
      ["commitLocked", "commitBusy", "commitDetached", "commitSigning", "commitHook", "commitConflict",
        "commitOperation", "commitIdentity", "commitIndex", "worktreeNoCommit", "worktreeUnsaved"].includes(view.problem.code);
    const done = !!view.receipt;
    const hooks = view.prepared?.review.execution?.hooks ?? [];
    const signing = view.prepared?.review.execution?.signing;
    this.select.hidden = done || !!view.prepared;
    this.review.hidden = done || !view.prepared;
    this.back.hidden = this.confirm.hidden = !view.prepared;
    this.next.hidden = done || !!view.prepared || !view.files.length;
    element("commit-risk").hidden = done;
    element("commit-result").hidden = !done;
    element("commit-message-label").hidden = this.message.hidden = done;
    this.continueButton.hidden = this.push.hidden = !done;
    this.continueButton.disabled = busy || !!blocked || !view.remaining?.files.length;
    this.push.disabled = busy;
    this.check.hidden = !view.resultUnknown && !blocked;
    this.check.disabled = busy;
    this.closeButton.disabled = view.busy === "commit" && !this.usesNativeGit(view);
    this.cancel.hidden = view.busy !== "commit" || !hooks.length && !signing;
    this.cancel.disabled = !!view.canceling;
    element("commit-hooks").hidden = !hooks.length;
    element("commit-hooks").textContent = hooks.length ? t.commitHooks(hooks.join(", ")) : "";
    element("commit-signing").hidden = !signing;
    element("commit-signing").textContent = signing ? t.commitSigningReview(signingNames[signing] ?? signing) : "";
    this.back.disabled = busy;
    this.next.disabled = busy || !!blocked || !picked;
    const valid = !!view.draft.message.trim() && new TextEncoder().encode(view.draft.message.trim()).length <= maxBytes;
    this.confirm.disabled = busy || !!blocked || !view.prepared || !valid;
    this.message.readOnly = busy;
    this.message.setAttribute("aria-invalid", String(!!view.draft.message.trim() && !valid));
    for (const [index, input] of [...this.choices.querySelectorAll("input")].entries()) {
      input.disabled = busy || view.resultUnknown || !!view.files[index].unavailable || picked >= maxFiles && !input.checked;
    }
    element("commit-count").textContent = t.commitCount(picked, maxFiles);
    element("commit-omitted").textContent = view.partial ? t.changesPartialFiles : "";
    element("commit-empty").textContent = !view.files.length && !view.receipt ? t.changesEmpty : "";
    element("commit-risk").textContent = this.residentMayWrite(view.room) ? t.commitResident : "";
    element("commit-receipt").textContent = view.receipt ? t.commitCreated(view.receipt.slice(0, 12)) : "";
    element("commit-receipt").title = view.receipt ?? "";
    element("commit-remaining").textContent = view.remaining
      ? (view.remaining.partial ? t.commitRemainingPartial : t.commitRemaining)(view.remaining.files.length)
      : view.remainingProblem ? t.commitRemainingFailed : done ? t.commitReadingRemaining : "";
    this.renderActivity(view);
    const problem = view.problem ? commitProblem(view.problem) : view.resultUnknown ? t.faults.commitUnknown
      : view.notRecorded ? t.commitNotRecorded : view.indexWarning ? t.commitIndexWarning
      : view.remainingProblem ? errorText(view.remainingProblem) : "";
    element("commit-problem").textContent = [problem, view.cleanupProblem ? errorText(view.cleanupProblem) : "",
      view.retainedStaging?.length ? t.commitStagingRetained(view.retainedStaging.join(", ")) : ""].filter(Boolean).join("\n");
    this.renderEffects(view.effects);
  }

  private renderActivity(view: Open) {
    const hook = view.busy === "commit" && !view.canceling ? view.progress?.hook : null;
    const activity = view.busy === "commit"
      ? view.canceling ? t.commitCanceling : hook ? t.commitHookRunning(hook) : this.usesNativeGit(view) ? t.commitRunningGit : t.commitWriting
      : view.busy ? t.commitChecking : "";
    const message = view.draft.message.trim();
    const status = element("commit-status");
    const text = activity || (new TextEncoder().encode(message).length > maxBytes ? t.faults.commitMessage : "");
    if (status.textContent !== text) status.textContent = text;
    const time = element("commit-elapsed");
    time.hidden = !hook;
    time.textContent = hook ? t.commitHookElapsed(view.progress?.seconds ?? 0) : "";
  }

  private renderEffects(effects?: Effects) {
    const paths = effects?.changedPaths ?? [];
    const omitted = effects?.omittedPaths ?? [];
    const working = effects?.workingPaths ?? [];
    const message = effects?.actualMessage ?? null;
    const changed = paths.length > 0 || omitted.length > 0 || message !== null || !!effects?.differentParent;
    element("commit-effects").textContent = [
      changed && t.commitDifferent,
      effects?.differentParent && t.commitDifferentParent,
      effects?.branchUnverified && t.commitUnverifiedBranch,
      working.length > 0 && t.commitWorkingChanged,
      effects?.comparisonUnavailable && t.commitComparisonUnavailable,
      effects?.postCommitProblem && t.commitPostProblem,
    ].filter(Boolean).join(" ");
    const details = element<HTMLDetailsElement>("commit-effect-details");
    details.hidden = !paths.length && !omitted.length && !working.length && message === null;
    const lists = [["commit-effect-paths", paths], ["commit-effect-omitted", omitted], ["commit-effect-working", working]] as const;
    for (const [id, files] of lists) {
      const items = element(id);
      element(`${id}-label`).hidden = items.hidden = !files.length;
      items.replaceChildren(...files.map((path) => {
        const item = document.createElement("li");
        item.textContent = path;
        return item;
      }));
    }
    const patch = element("commit-effect-patch");
    patch.hidden = element("commit-effect-patch-label").hidden = !effects?.actualPatch;
    patch.textContent = effects?.actualPatch ?? "";
    const body = element("commit-effect-message");
    body.hidden = element("commit-effect-message-label").hidden = message === null;
    body.textContent = message;
    const output = element<HTMLDetailsElement>("commit-output");
    output.hidden = !effects?.output || !effects.postCommitProblem;
    output.querySelector("pre")!.textContent = effects?.output ?? "";
  }
}
