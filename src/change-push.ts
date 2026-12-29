import { invoke } from "@tauri-apps/api/core";
import { onLanguage } from "./language";
import { openModal } from "./modal";
import { errorText, isFault, type Fault, type Room } from "./model";
import { language, t } from "./text";
import { bindWebLink } from "./web-link-button";

type State = "noRemote" | "chooseRemote" | "noBranch" | "noCommit" | "addresses" | "unsupported"
  | "tracking" | "signing" | "recursive" | "upstream" | "current" | "newBranch" | "ahead" | "behind" | "diverged" | "pullRecovery";

interface Pending { target: string; head: string }
type CommitTitle = { oid: string; title: string };
interface Incoming {
  review: number | null;
  tip: string;
  commits: CommitTitle[];
  files: string[];
  blocks: Fault[];
}
interface PullArchive {
  attempt: string;
  folder: string | null;
  files: { original: string; saved: string }[];
  problem: Fault | null;
}
interface Recovery {
  previous: "applied" | "stopped" | null;
  refreshed: boolean;
  manual: PullArchive | null;
  retained: PullArchive[];
}
interface View {
  state: State;
  checkedAt: number;
  localBranch: string | null;
  head: string | null;
  remote: { name: string; address: string; branch: string; key: string } | null;
  commits: CommitTitle[];
  behind: number;
  incoming?: Incoming;
  recovery?: Recovery;
  checkProblem?: Fault;
  review: number | null;
  observed: boolean | null;
  unresolved: boolean;
  requestPage: string | null;
}

type Answer = { kind: "checked"; view: View }
  | { kind: "pushed"; view: View; trackingWarning: boolean }
  | { kind: "pulled"; view: View }
  | { kind: "done" };

interface RemoteStatus {
  view?: View;
  pending?: Pending;
  stale?: boolean;
  result?: "pushed" | "present" | "absent" | "pulled";
  trackingWarning?: boolean;
}

interface Checkout {
  room: Room;
  current: () => boolean;
  status: RemoteStatus;
  key: string;
}

interface Review {
  checkout: Checkout;
  view?: View;
  phase?: "check" | "push" | "pull" | "acknowledge" | "cancel";
  canceled?: boolean;
  problem?: unknown;
  linkFailed?: boolean;
}

function id<T extends HTMLElement = HTMLElement>(name: string) {
  return document.getElementById(name) as T;
}

function visibleAddress(address: string) {
  if (!address.includes("://")) return address.replace(/^[^/@:]+@(?=[^/:]+:)/, "");
  try {
    const url = new URL(address);
    if (!url.username && !url.password && !url.search && !url.hash) return address;
    url.username = url.password = url.search = url.hash = "";
    return url.href;
  } catch {
    return "…";
  }
}

export class ChangePush {
  private readonly dialog = id<HTMLDialogElement>("changes-push-dialog");
  private readonly changes = id<HTMLDialogElement>("changes-dialog");
  private readonly opener = id<HTMLButtonElement>("changes-push");
  private readonly close = id<HTMLButtonElement>("push-close");
  private readonly check = id<HTMLButtonElement>("push-check");
  private readonly cancel = id<HTMLButtonElement>("push-cancel");
  private readonly confirm = id<HTMLButtonElement>("push-confirm");
  private readonly compare = id<HTMLButtonElement>("push-compare");
  private readonly pull = id<HTMLButtonElement>("pull-confirm");
  private readonly request = id<HTMLButtonElement>("pull-request");
  private readonly status = id("push-status");
  private readonly recoveryConfirmed = id<HTMLInputElement>("pull-recovery-confirmed");
  private readonly recoveryResume = id<HTMLButtonElement>("pull-recovery-resume");
  private readonly records = new Map<string, RemoteStatus>();
  private checkout?: Checkout;
  private review?: Review;
  private commitRows?: View;
  private summaryRows?: View;

  constructor(private readonly refreshed: (room: Room) => void,
    private readonly propose: (room: Room, key: string, text: string) => void) {
    this.opener.addEventListener("click", () => this.open());
    this.close.addEventListener("click", () => this.dismiss());
    this.check.addEventListener("click", () => void this.checkRemote());
    this.confirm.addEventListener("click", () => void this.send());
    this.cancel.addEventListener("click", () => void this.stop());
    bindWebLink(this.compare, () => {
      const review = this.review;
      const url = review?.view?.requestPage;
      if (!review || !url) return;
      return { url, current: () => this.valid(review) && !review.phase && review.view?.requestPage === url };
    }, () => {
      if (!this.review) return;
      this.review.linkFailed = true;
      this.render();
    });
    this.pull.addEventListener("click", () => void this.receive());
    this.request.addEventListener("click", () => this.requestResolution());
    this.recoveryConfirmed.addEventListener("change", () => this.render());
    this.recoveryResume.addEventListener("click", () => void this.resumePull());
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (this.review?.phase) void this.stop();
      else this.dismiss();
    });
    onLanguage(() => this.render());
  }

  bind(room: Room, current: () => boolean) {
    const key = `agent-office.push-pending.${room.checkoutKey ?? room.id}`;
    const status = this.records.get(key) ?? { pending: this.readPending(key) };
    this.records.set(key, status);
    this.checkout = { room, current, status, key };
    id<HTMLDetailsElement>("changes-remote-commits").open = false;
    this.render();
  }

  detach() {
    if (this.review?.phase) void this.stop();
    this.review = undefined;
    this.checkout = undefined;
    this.changes.inert = false;
    this.dialog.close();
    this.render();
  }

  invalidate() {
    const status = this.checkout?.status;
    if (!status) return;
    status.stale = !!status.view;
    this.render();
  }

  open() {
    const checkout = this.checkout;
    if (!checkout?.current() || this.review) return;
    this.review = { checkout };
    openModal(this.dialog);
    this.changes.inert = true;
    void this.checkRemote();
  }

  private dismiss() {
    if (!this.review || this.review.phase) return;
    this.review = undefined;
    this.changes.inert = false;
    this.dialog.close();
    this.opener.focus({ preventScroll: true });
  }

  private valid(review: Review) {
    return this.review === review && review.checkout.current();
  }

  private readPending(key: string): Pending | undefined {
    try {
      const pending = JSON.parse(localStorage.getItem(key) ?? "null");
      if (typeof pending?.target === "string" && typeof pending.head === "string") return pending;
    } catch { /* Storage is checked before a push can be sent. */ }
  }

  private store(checkout: Checkout, pending?: Pending) {
    if (pending) localStorage.setItem(checkout.key, JSON.stringify(pending));
    else localStorage.removeItem(checkout.key);
    checkout.status.pending = pending;
  }

  private clear(checkout: Checkout) {
    checkout.status.pending = undefined;
    try { this.store(checkout); } catch { /* The known result stays available in the window. */ }
  }

  private invoke(review: Review, action: object) {
    return invoke<Answer>("worktree_push", { worktreeId: review.checkout.room.id, action });
  }

  private async checkRemote() {
    const review = this.review;
    if (!review || !this.valid(review) || review.phase) return;
    review.phase = "check";
    this.recoveryConfirmed.checked = false;
    review.canceled = false;
    review.problem = undefined;
    review.view = undefined;
    review.linkFailed = false;
    const { checkout } = review;
    this.render();
    this.cancel.focus({ preventScroll: true });
    try {
      const answer = await this.invoke(review, { kind: "check", pending: checkout.status.pending ?? null });
      if (answer.kind !== "checked") throw Error();
      if (answer.view.recovery?.refreshed) this.refreshed(checkout.room);
      if (!this.valid(review)) return;
      if (review.canceled) {
        review.problem = { code: "pushCanceled" };
        return;
      }
      checkout.status.view = review.view = answer.view;
      checkout.status.stale = false;
      checkout.status.result = undefined;
      checkout.status.trackingWarning = false;
      if (answer.view.observed !== null) {
        checkout.status.result = answer.view.observed ? "present" : "absent";
        if (checkout.status.pending?.target === answer.view.remote?.key) this.clear(checkout);
      }
    } catch (error) {
      if (this.valid(review)) review.problem = error;
    } finally {
      review.phase = undefined;
      if (this.valid(review)) {
        this.render();
        this.status.focus({ preventScroll: true });
      }
    }
  }

  private async send() {
    const review = this.review;
    const view = review?.view;
    if (!review || !this.valid(review) || review.phase
      || view?.review == null || !view.head || !view.remote) return;
    const { checkout } = review;
    if (checkout.status.pending?.target === view.remote.key) return;
    try {
      this.store(checkout, { target: view.remote.key, head: view.head });
    } catch {
      review.problem = { code: "pushStorage" };
      this.render();
      return;
    }
    review.phase = "push";
    review.problem = undefined;
    checkout.status.result = undefined;
    this.render();
    this.cancel.focus({ preventScroll: true });
    try {
      const answer = await this.invoke(review, { kind: "push", review: view.review });
      if (answer.kind !== "pushed") throw Error();
      this.clear(checkout);
      checkout.status.view = review.view = answer.view;
      checkout.status.result = "pushed";
      checkout.status.trackingWarning = answer.trackingWarning;
      checkout.status.stale = false;
    } catch (error) {
      review.problem = error;
      if (isFault(error) && ["pushChanged", "pushRemoteChanged", "pushNewBranchListChanged", "pushUnavailable", "pushAuthentication",
        "pushCheckFailed", "pushRejected", "pushBusy", "pushCanceled", "gitNotRun", "worktreeChanged",
        "worktreeMissing", "pushStorage"].includes(error.code)) this.clear(checkout);
      checkout.status.stale = true;
      review.view = undefined;
    } finally {
      review.phase = undefined;
      if (this.valid(review)) {
        this.render();
        (checkout.status.pending ? this.check : this.status).focus({ preventScroll: true });
      }
    }
  }

  private async stop() {
    const review = this.review;
    if (!review?.phase || review.phase === "cancel" || review.phase === "acknowledge") return;
    review.canceled = true;
    review.phase = "cancel";
    this.render();
    this.status.focus({ preventScroll: true });
    try { await this.invoke(review, { kind: "cancel" }); }
    catch (error) {
      if (this.valid(review)) {
        review.problem = error;
        this.render();
      }
    }
  }

  private async receive() {
    const review = this.review;
    const number = review?.view?.incoming?.review;
    if (!review || !this.valid(review) || review.phase || number == null) return;
    review.phase = "pull";
    review.problem = undefined;
    const { checkout } = review;
    checkout.status.stale = true;
    this.render();
    this.cancel.focus({ preventScroll: true });
    try {
      const answer = await this.invoke(review, { kind: "pull", review: number });
      if (answer.kind !== "pulled") throw { code: "pullUnknown" };
      if (this.valid(review)) {
        checkout.status.view = review.view = answer.view;
        checkout.status.result = "pulled";
        checkout.status.stale = false;
      }
      this.refreshed(checkout.room);
    } catch (error) {
      const unknown = !isFault(error) || ["pullUnknown", "noAnswer"].includes(error.code);
      if (this.valid(review)) {
        review.problem = unknown ? { code: "pullUnknown" } : error;
        review.view = undefined;
      }
      if (unknown) this.refreshed(checkout.room);
    } finally {
      review.phase = undefined;
      if (this.valid(review)) {
        this.render();
        this.status.focus({ preventScroll: true });
      }
    }
  }

  private async resumePull() {
    const review = this.review;
    const manual = review?.view?.recovery?.manual;
    if (!review || !this.valid(review) || review.phase || !manual || !this.recoveryConfirmed.checked) return;
    review.phase = "acknowledge";
    review.problem = undefined;
    this.render();
    try {
      const answer = await this.invoke(review, { kind: "acknowledgePull", attempt: manual.attempt });
      if (answer.kind !== "done") throw { code: "pullUnknown" };
      this.refreshed(review.checkout.room);
    } catch (error) {
      if (this.valid(review)) {
        review.phase = undefined;
        review.problem = error;
        this.render();
        this.status.focus({ preventScroll: true });
      }
      return;
    } finally {
      review.phase = undefined;
    }
    if (this.valid(review)) await this.checkRemote();
  }

  private requestResolution() {
    const review = this.review;
    const view = review?.view;
    const incoming = view?.incoming;
    if (!review || !this.valid(review) || review.phase || view?.state !== "diverged" || !incoming) return;
    const titles = (commits: CommitTitle[]) => commits.map(({ oid, title }) => `${oid.slice(0, 12)} ${title}`).join("\n");
    const text = [t.pullRequestText, t.pullLocalCount(view.commits.length), titles(view.commits),
      t.pullCount(incoming.commits.length), titles(incoming.commits)].join("\n\n");
    this.dismiss();
    this.propose(review.checkout.room, `${review.checkout.key}.${view.head}.${incoming.tip}`, text);
  }

  private description(view: View) {
    const messages: Record<State, string> = {
      noRemote: t.pushNoRemote, chooseRemote: t.pushChooseRemote, noBranch: t.pushNoBranch,
      noCommit: t.pushNoCommit, addresses: t.pushAddresses, unsupported: t.faults.pushUnavailable,
      tracking: t.pushTracking, signing: t.pushSigning, recursive: t.pushRecursive, upstream: t.pushUpstream, current: t.pushCurrent,
      newBranch: t.pushNewBranch(view.commits.length),
      ahead: t.pushAhead(view.commits.length), behind: t.pushBehind(view.behind),
      diverged: t.pushDiverged(view.commits.length, view.behind),
      pullRecovery: view.recovery?.manual ? t.pullRecoveryRequired : t.pullRecoveryChecked,
    };
    return messages[view.state];
  }

  private time(view?: View) {
    return view ? t.pushCheckedAt(new Intl.DateTimeFormat(language, {
      dateStyle: "medium", timeStyle: "medium",
    }).format(view.checkedAt)) : "";
  }

  private result(record: RemoteStatus) {
    if (record.stale) return t.pushStale;
    return record.result === "pulled" ? t.pullApplied : record.result === "pushed" ? t.pushPushed : record.result === "present" ? t.pushPresent
      : record.result === "absent" ? t.pushAbsent : "";
  }

  private renderCommits(container: HTMLElement, commits: CommitTitle[] = []) {
    const rows = document.createDocumentFragment();
    for (const { oid, title } of commits) {
      const row = document.createElement("li");
      const code = document.createElement("code");
      code.textContent = oid.slice(0, 12);
      code.title = oid;
      row.append(code, document.createTextNode(title ? ` ${title}` : ""));
      rows.append(row);
    }
    container.replaceChildren(rows);
  }

  private renderRecovery(view?: Recovery, busy = false) {
    const panel = id("pull-recovery");
    const manual = view?.manual;
    panel.hidden = !manual && !view?.retained.length;
    id("pull-recovery-manual").hidden = !manual;
    id("pull-recovery-reason").textContent = manual?.problem ? errorText(manual.problem) : "";
    this.recoveryConfirmed.disabled = busy;
    this.recoveryResume.disabled = busy || !this.recoveryConfirmed.checked;
    const rows = (archives: PullArchive[]) => archives.map(({ folder, files }) => {
      const row = document.createElement("li");
      const path = document.createElement("code");
      path.textContent = folder ?? t.pullRecoveryNoFolder;
      row.append(path);
      if (files.length) {
        const list = document.createElement("ul");
        for (const { original, saved } of files) {
          const file = document.createElement("li");
          file.textContent = t.pullRecoveryMapping(original, saved);
          list.append(file);
        }
        row.append(list);
      }
      return row;
    });
    id("pull-recovery-current").replaceChildren(...rows(manual ? [manual] : []));
    id("pull-recovery-retention").hidden = !view?.retained.length;
    id("pull-recovery-kept").replaceChildren(...rows(view?.retained ?? []));
  }

  private renderIncoming(incoming?: Incoming) {
    this.renderCommits(id("pull-commit-list"), incoming?.commits);
    id("pull-commits").hidden = !incoming?.commits.length;
    id("pull-count").textContent = t.pullCount(incoming?.commits.length ?? 0);
    id("pull-file-count").textContent = t.pullFiles(incoming?.files.length ?? 0);
    for (const [element, values] of [
      [id("pull-file-list"), incoming?.files ?? []],
      [id("pull-blocks"), incoming?.blocks.map(errorText) ?? []],
    ] as const) {
      element.replaceChildren(...values.map((text) => {
        const row = document.createElement("li");
        row.textContent = text;
        return row;
      }));
    }
    id("pull-files").hidden = !incoming?.files.length;
    id("pull-blocked").hidden = !incoming?.blocks.length;
  }

  private render() {
    const record = this.checkout?.status;
    const last = record?.view;
    const label = last ? [last.remote && `${last.remote.name}/${last.remote.branch} · `, this.description(last)].filter(Boolean).join("")
      : record ? t.pushUnchecked : "";
    const summary = id("changes-remote-status");
    const summaryText = record?.pending && !last?.unresolved ? t.faults.pushUnknown : label;
    if (summary.textContent !== summaryText) summary.textContent = summaryText;
    id("changes-remote-time").textContent = [this.time(last), record?.stale && t.pushStale,
      last?.unresolved && t.pushEarlierUnconfirmed].filter(Boolean).join(" · ");
    id("changes-remote-commits").hidden = !last?.commits.length;
    if (last !== this.summaryRows) {
      this.summaryRows = last;
      this.renderCommits(id("changes-remote-list"), last?.commits);
    }
    const review = this.review;
    if (!review) return;
    const { view, phase, problem, checkout } = review;
    const busy = !!phase;
    const pending = checkout.status.pending;
    const target = view?.remote;
    const canPush = view?.review != null && pending?.target !== target?.key;
    const diverged = view?.state === "diverged";
    const incoming = view?.incoming;
    const activity = phase === "cancel" ? t.pushCanceling : phase === "push" ? t.pushSending
      : phase === "pull" ? t.pullApplying : phase === "check" ? t.pushReading : phase === "acknowledge" ? t.pullRecoveryWorking : "";
    const reviewedStatus = view && (this.result(checkout.status) || this.description(view));
    this.status.textContent = activity || [reviewedStatus, incoming?.blocks.length && t.pullBlockStatus].filter(Boolean).join(" ");
    id("push-time").textContent = this.time(view);
    id("push-destination").hidden = !target;
    id("push-remote-name").textContent = target?.name ?? "";
    id("push-address").textContent = target ? visibleAddress(target.address) : "";
    id("push-branch").textContent = target?.branch ?? "";
    id("push-head").textContent = view?.head ? [view.localBranch, view.head.slice(0, 12)].filter(Boolean).join(" · ") : "";
    id("push-head").title = view?.head ?? "";
    id("push-commits").hidden = !view?.commits.length;
    id("push-count").textContent = diverged ? t.pullLocalCount(view.commits.length) : t.pushCommits(view?.commits.length ?? 0);
    if (view !== this.commitRows) {
      this.commitRows = view;
      this.renderCommits(id("push-commit-list"), view?.commits);
    }
    this.renderIncoming(incoming);
    this.renderRecovery(view?.recovery, busy);
    this.pull.hidden = busy || incoming?.review == null;
    this.request.hidden = busy || !diverged || !incoming;
    id("pull-method").hidden = this.pull.hidden;
    id("push-hook").hidden = !canPush;
    id("push-progress").hidden = !busy;
    this.close.disabled = busy;
    this.check.hidden = busy;
    this.confirm.hidden = !canPush || busy;
    this.cancel.hidden = !busy || phase === "acknowledge";
    this.cancel.disabled = phase === "cancel";
    const address = id("push-request-address");
    this.compare.hidden = address.hidden = busy || !view?.requestPage;
    address.textContent = address.hidden ? "" : view?.requestPage ?? "";
    const previous = view?.recovery?.previous === "applied" ? t.pullRecovered
      : view?.recovery?.previous === "stopped" ? t.pullStopped : "";
    const checkProblem = view?.checkProblem ? errorText(view.checkProblem) : "";
    const notice = isFault(problem) && problem.code === "pushRejected" && problem.detail
      ? `${t.faults.pushRejected}\n${problem.detail}`
      : problem ? errorText(problem) : !busy && pending && !view ? t.faults.pushUnknown
      : checkout.status.trackingWarning ? t.pushTrackWarning : view?.unresolved ? t.pushPendingOther : "";
    id("push-problem").textContent = [notice, previous, checkProblem, review.linkFailed && t.editorLinkFailed].filter(Boolean).join("\n");
  }
}
