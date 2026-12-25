// The registered projects: why one cannot be shown, and the ways to end that. Taking a project off
// the list leaves everything on disk as it is.
import { invoke } from "@tauri-apps/api/core";
import { openModal } from "./modal";
import { errorText, type Project } from "./model";

interface Row {
  item: HTMLLIElement;
  name: HTMLElement;
  path: HTMLElement;
  problem: HTMLElement;
  again: HTMLButtonElement;
  remove: HTMLButtonElement;
}

function byId<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

export class ProjectList {
  private readonly dialog = byId<HTMLDialogElement>("projects-dialog");
  private readonly list = byId("projects-list");
  private readonly status = byId("projects-status");
  private readonly closeButton = byId<HTMLButtonElement>("projects-close");
  private readonly confirm = byId<HTMLDialogElement>("unregister-dialog");
  private readonly target = byId("unregister-target");
  private readonly text = byId("unregister-text");
  private readonly error = byId("unregister-error");
  private readonly agree = byId<HTMLButtonElement>("unregister-agree");
  private readonly stay = byId<HTMLButtonElement>("unregister-stay");
  private readonly rows = new Map<string, Row>();
  private projects: Project[] = [];
  // Only the id is kept while the question is open: what it says is read from the newest list.
  private asked?: string;
  private sending = false;
  private choosing = false;

  constructor(
    private readonly update: () => Promise<void>,
    private readonly removed: (id: string) => void,
    closed: () => void,
    private readonly report: (text: string) => void,
  ) {
    this.closeButton.addEventListener("click", () => this.dialog.close());
    // The close event comes late, so the dialog may be open again by then.
    this.dialog.addEventListener("close", () => { if (!this.dialog.open) closed(); });
    this.stay.addEventListener("click", () => this.confirm.close());
    this.agree.addEventListener("click", () => void this.unregister());
    this.confirm.addEventListener("cancel", (event) => { if (this.sending) event.preventDefault(); });
    // A second Escape closes a dialog whatever its cancel listener says.
    this.confirm.addEventListener("keydown", (event) => {
      if (this.sending && event.key === "Escape") event.preventDefault();
    });
    this.confirm.addEventListener("close", () => {
      if (this.confirm.open) return;
      const row = this.rows.get(this.asked ?? "");
      this.asked = undefined;
      if (this.dialog.open) (row?.remove ?? this.closeButton).focus();
    });
  }

  show(projects: Project[]) {
    this.projects = projects;
    this.render();
    this.renderQuestion();
  }

  open() {
    if (this.dialog.open) return;
    this.status.textContent = "";
    openModal(this.dialog);
    const broken = this.projects.find(({ problem }) => problem);
    (broken ? this.rows.get(broken.id)!.again : this.closeButton).focus();
    void this.update();
  }

  private render() {
    const active = document.activeElement as HTMLElement | null;
    const focused = [...this.list.children].findIndex((item) => item.contains(active));
    const items = this.projects.map((project) => {
      const row = this.rows.get(project.id) ?? this.newRow(project.id);
      setText(row.name, project.name);
      setText(row.path, project.path);
      setText(row.problem, project.problem ?? "");
      row.problem.hidden = row.again.hidden = !project.problem;
      row.again.setAttribute("aria-label", `${project.name} 다시 등록`);
      row.remove.setAttribute("aria-label", `${project.name} 등록 해제`);
      return row.item;
    });
    for (const [id, { item }] of this.rows) if (!items.includes(item)) this.rows.delete(id);
    if (items.length !== this.list.children.length || items.some((item, index) => this.list.children[index] !== item)) {
      this.list.replaceChildren(...items);
    }
    if (focused < 0 || !this.dialog.open) return;
    // Putting the rows in order takes the focus off a button that stays.
    if (active!.isConnected && !active!.hidden) return active!.focus();
    const next = this.projects[Math.min(focused, this.projects.length - 1)];
    (next ? this.rows.get(next.id)!.remove : this.closeButton).focus();
  }

  private newRow(id: string): Row {
    const item = document.createElement("li");
    const text = document.createElement("div");
    const name = document.createElement("strong");
    const path = document.createElement("p");
    const problem = document.createElement("p");
    const again = document.createElement("button");
    const remove = document.createElement("button");
    path.id = `project-path-${id}`;
    path.className = "project-path";
    problem.id = `project-problem-${id}`;
    problem.className = "project-problem";
    again.type = remove.type = "button";
    again.textContent = "다시 등록…";
    remove.textContent = "등록 해제…";
    for (const button of [again, remove]) button.setAttribute("aria-describedby", `${path.id} ${problem.id}`);
    again.addEventListener("click", () => void this.registerAgain(id));
    remove.addEventListener("click", () => this.ask(id));
    text.append(name, path, problem);
    item.append(text, again, remove);
    const row = { item, name, path, problem, again, remove };
    this.rows.set(id, row);
    return row;
  }

  private async registerAgain(id: string) {
    if (this.choosing) return;
    this.choosing = true;
    const name = this.projects.find((project) => project.id === id)?.name;
    this.status.textContent = "";
    // An earlier failure may still be told outside.
    this.report("");
    try {
      if (!await invoke<boolean>("project_register", { replacing: id })) return;
      await this.update();
      const old = this.projects.find((project) => project.id === id);
      this.tell(!old ? `선택한 폴더를 등록하고 이전 ${name} 항목은 목록에서 뺐습니다. 디스크의 파일은 그대로입니다.`
        : old.problem ? "선택한 폴더를 등록했습니다. 이전 항목은 남아 있습니다. 등록 해제하면 경고가 끝납니다."
          : "다시 등록했습니다.");
    } catch (error) {
      this.tell(errorText(error));
    } finally {
      this.choosing = false;
    }
  }

  // The list may have been closed while the folder was checked.
  private tell(text: string) {
    if (this.dialog.open) this.status.textContent = text;
    else this.report(text);
  }

  private ask(id: string) {
    if (this.choosing || this.confirm.open) return;
    this.asked = id;
    this.status.textContent = this.error.textContent = "";
    this.renderQuestion();
    openModal(this.confirm, "alertdialog");
    this.stay.focus();
    void this.update();
  }

  private renderQuestion() {
    if (this.asked === undefined || this.sending) return;
    const project = this.projects.find(({ id }) => id === this.asked);
    if (project) setText(this.target, `${project.name}\n${project.path}`);
    setText(this.text, !project ? "이미 목록에 없는 프로젝트입니다."
      : project.blocked ?? "Mossband 목록에서만 뺍니다. 저장소, 워크트리, 브랜치와 파일은 바꾸거나 지우지 않습니다. " +
        "같은 폴더를 다시 등록하면 워크트리가 다시 나타납니다.");
    if (project?.blocked) this.error.textContent = "";
    const held = document.activeElement === this.agree;
    this.agree.disabled = !project || !!project.blocked;
    if (held && this.agree.disabled) this.stay.focus();
  }

  private async unregister() {
    const id = this.asked;
    if (id === undefined || this.sending) return;
    const name = this.projects.find((project) => project.id === id)?.name;
    this.sending = this.agree.disabled = this.stay.disabled = true;
    this.error.textContent = "";
    // The disabled buttons drop the focus, and Escape would not reach the listener above.
    this.confirm.focus();
    let failure: string | undefined;
    try {
      await invoke("project_unregister", { projectId: id });
    } catch (error) {
      failure = errorText(error);
    }
    this.sending = this.stay.disabled = false;
    if (failure === undefined) {
      this.asked = undefined;
      this.show(this.projects.filter((project) => project.id !== id));
      this.removed(id);
      this.confirm.close();
      this.status.textContent = `${name} 등록을 해제했습니다. 디스크의 파일은 그대로입니다.`;
      if (!this.projects.length) this.dialog.close();
    } else {
      this.error.textContent = failure;
      this.renderQuestion();
      this.stay.focus();
    }
    await this.update();
  }
}

function setText(target: HTMLElement, text: string) {
  if (target.textContent !== text) target.textContent = text;
}
