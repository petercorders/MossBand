import * as T from "three";
import { states, type SeatedSection, type Section } from "./model";
import { buildResident } from "./resident";
import {
  batchStatic, buildCommons, buildForestEdge, buildForestPaths, buildLogBench, buildMeadow, buildTreeBench, buildWorkArea,
  decorateCreek, signPosition, trailPebbles,
} from "./forest";
import { departmentColors, siteLength } from "./commons";
import { Grove } from "./motion";
import { describeWait } from "./activity";
import { t } from "./text";
import { recordDraw, recordInterval } from "./perf";

// The bridge, shelter and tree line of the first site reach past its own chunk.
const halfSiteBounds = siteLength / 2 + 8;
const initialCamera = new T.Vector3(5.4, 16.8, 17.2);
const frameInterval = 1000 / 30;
// Frames do not come evenly, and WebKit rounds their times to whole milliseconds. One that is this
// much early still counts, or the picture would wait for the next one and come at 50 ms.
const early = 4;
// How long the first picture after a return waits to hear who still needs the user.
const patience = 300;

interface Parcel {
  section: SeatedSection;
  button: HTMLButtonElement;
  residentButton: HTMLButtonElement;
  model?: ReturnType<typeof buildResident>;
}

interface Square {
  key: string;
  group: T.Group;
  paths: T.BufferGeometry[];
}

interface ViewSize {
  width: number;
  height: number;
  halfWidth: number;
  minTarget: number;
}

function dispose(square: Square) {
  square.group.removeFromParent();
  for (const path of square.paths) path.dispose();
  square.group.traverse((object) => {
    if (object instanceof T.InstancedMesh) object.dispose();
  });
}

export class OfficeScene {
  private readonly scene = new T.Scene();
  private readonly renderer: T.WebGLRenderer;
  private readonly camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
  private readonly right = new T.Vector3();
  private readonly heading: number;
  private readonly meadow = buildMeadow();
  private readonly sun = new T.DirectionalLight(0xffe1b1, 2.25);
  private readonly sunPosition = new T.Vector3(-10, 14, -6);
  private readonly squares = new Map<number, Square>();
  private readonly parcels = new Map<string, Parcel>();
  private readonly grove = new Grove();
  private readonly residents = new T.Group();
  private readonly reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly point = new T.Vector3();
  private placed = new Set<Parcel>();
  private layoutParcels: Parcel[] = [];
  private size?: ViewSize;
  private pixelsPerUnit = 1;
  private appliedScroll = 0;
  private offset = 0;
  private requestedOffset = 0;
  private focus?: { id: string; resident: boolean };
  private frame = 0;
  private time = 0;
  private lastDraw?: number;
  private inView = false;
  private dirty = false;
  private busy = false;
  private still = false;
  private reduced = false;
  private lost = false;
  private held?: object;

  constructor(
    private readonly viewport: HTMLElement,
    private readonly track: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly overlay: HTMLElement,
    private readonly select: (id: string, anchor?: HTMLButtonElement) => void,
    private readonly fallback: (enabled: boolean) => void,
    private readonly moved: (site?: number) => void,
  ) {
    this.renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: "low-power" });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = T.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.toneMapping = T.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.10;
    this.reduced = this.reduceMotion.matches;
    this.camera.position.copy(initialCamera);
    this.camera.lookAt(0, 0.1, 0.95);
    this.camera.updateMatrixWorld();
    this.right.setFromMatrixColumn(this.camera.matrixWorld, 0);
    this.heading = Math.atan2(-this.right.z, this.right.x);
    this.scene.background = new T.Color(0x708263);
    this.scene.add(new T.HemisphereLight(0xfff0da, 0x729187, 1.88));
    this.sun.position.copy(this.sunPosition);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1536, 1536);
    Object.assign(this.sun.shadow.camera, { left: -17, right: 17, top: 13, bottom: -13, far: 44 });
    this.sun.shadow.normalBias = 0.025;
    this.sun.shadow.bias = -0.0003;
    this.scene.add(this.sun, this.sun.target, this.meadow.group, this.residents);
    this.meadow.group.rotation.y = this.residents.rotation.y = this.heading;
    new ResizeObserver(() => this.invalidate()).observe(canvas);
    new IntersectionObserver(([entry]) => {
      this.inView = entry.isIntersecting;
      this.visibilityChanged();
    }).observe(canvas);
    this.reduceMotion.addEventListener("change", () => this.checkMotion());
    // macOS gives a window the focus before it says that the window is seen again. That draws it.
    window.addEventListener("focus", () => { if (!document.hidden) this.invalidate(); });
    window.addEventListener("blur", () => this.stopFrames());
    viewport.addEventListener("scroll", () => {
      // Programmatic navigation and resize already set the camera.
      const left = viewport.scrollLeft;
      if (Math.abs(left - this.appliedScroll) < 1) return;
      if (canvas.clientWidth !== this.size?.width || canvas.clientHeight !== this.size.height) {
        this.invalidate();
        return;
      }
      this.requestedOffset = left / this.pixelsPerUnit;
      this.focus = undefined;
      this.invalidate();
      this.moved(this.closestSite());
    });
    viewport.addEventListener("wheel", (event) => {
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || this.travel === 0) return;
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientWidth : 1;
      viewport.scrollLeft += event.deltaY * unit;
    }, { passive: false });
    document.addEventListener("visibilitychange", () => this.visibilityChanged());
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.lost = true;
      this.stopFrames();
      this.fallback(true);
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.lost = false;
      this.fallback(false);
      this.invalidate();
    });
  }

  show(sections: SeatedSection[]) {
    const previous = this.layoutParcels;
    const focused = document.activeElement;
    for (const section of sections) {
      const { id } = section.room;
      let parcel = this.parcels.get(id);
      if (!parcel) {
        const button = deskButton(id, this.select);
        button.classList.add("worksite");
        const residentButton = deskButton(id, () => this.select(id, residentButton));
        residentButton.classList.add("resident");
        residentButton.tabIndex = -1;
        button.hidden = residentButton.hidden = true;
        this.overlay.append(button, residentButton);
        parcel = { section, button, residentButton };
        this.parcels.set(id, parcel);
      } else if (parcel.section.slot.index !== section.slot.index || parcel.section.slot.kind !== section.slot.kind) {
        this.removeModel(parcel);
      }
      parcel.section = section;
      const color = `#${departmentColors[section.slot.shade].toString(16).padStart(6, "0")}`;
      parcel.button.style.setProperty("--department-color", color);
      parcel.residentButton.style.setProperty("--department-color", color);
      updateDeskButton(parcel.button, section, true);
      updateDeskButton(parcel.residentButton, section, true, true);
    }
    const ids = new Set(sections.map(({ room }) => room.id));
    for (const [id, parcel] of this.parcels) {
      if (ids.has(id)) continue;
      parcel.button.remove();
      parcel.residentButton.remove();
      this.removeModel(parcel);
      this.parcels.delete(id);
    }
    this.grove.update(sections.map(({ room: { id }, slot, desk: { state, resting, waiting } }) => ({ id, slot, state, resting, waiting: !!waiting })),
      this.time, this.reduced);
    this.layoutParcels = sections.map(({ room }) => this.parcels.get(room.id)!);
    if (previous.some((parcel, index) => this.layoutParcels[index] !== parcel)) {
      for (const parcel of this.layoutParcels) this.overlay.append(parcel.button, parcel.residentButton);
      if (focused instanceof HTMLButtonElement && this.overlay.contains(focused)) focused.focus({ preventScroll: true });
    }
    this.requestedOffset = Math.min(this.requestedOffset, this.travel);
    this.meadow.group.position.copy(this.right).multiplyScalar(this.travel / 2);
    this.invalidate();
  }

  goTo(id: string, reveal = false) {
    const parcel = this.parcels.get(id);
    if (!parcel) return;
    this.keepInView(id);
    this.requestedOffset = reveal ? this.offset : parcel.section.slot.origin;
    this.invalidate();
  }

  // A chosen resident may be walking, so the view follows them instead of their worksite.
  keepInView(id: string, resident = false) {
    this.focus = this.parcels.has(id) ? { id, resident } : undefined;
  }

  // Brings a resident into view wherever they are, and returns their button.
  find(id: string) {
    this.keepInView(id, true);
    const x = this.focusX;
    if (x === undefined) return undefined;
    this.requestedOffset = x;
    this.invalidate();
    return this.parcels.get(id)!.residentButton;
  }

  // The user stops all movement here, whatever the system asks for.
  setStill(still: boolean) {
    this.still = still;
    this.checkMotion();
  }

  // While the window was out of sight nobody asked who waits. The picture from before stays until the
  // answer is there, so that no hand is raised for a wait that is over.
  hold(answer: Promise<void>) {
    const held = this.held = {};
    const release = () => {
      if (this.held !== held) return;
      this.held = undefined;
      this.requestFrame();
    };
    void answer.then(release);
    window.setTimeout(release, patience);
  }

  stopFollowing() {
    if (!this.focus?.resident) return;
    this.focus = undefined;
    this.requestedOffset = this.offset;
  }

  button(id: string) {
    return this.parcels.get(id)?.button;
  }

  private get focusX() {
    const parcel = this.focus && this.parcels.get(this.focus.id);
    if (!parcel) return undefined;
    const { id, resident } = this.focus!;
    const { origin, x } = parcel.section.slot;
    return resident ? this.grove.position(id, this.time, this.reduced).x : origin + x;
  }

  private removeModel(parcel: Parcel) {
    parcel.model?.group.removeFromParent();
    parcel.model?.dispose();
    parcel.model = undefined;
  }

  private get travel() {
    return this.layoutParcels.at(-1)?.section.slot.origin ?? 0;
  }

  private closestSite() {
    let closest: number | undefined;
    for (const { section: { slot } } of this.layoutParcels) {
      if (closest === undefined ||
          Math.abs(slot.origin - this.offset) < Math.abs(closest * siteLength - this.offset)) {
        closest = slot.site;
      }
    }
    return closest;
  }

  private invalidate() {
    if (this.lost) return;
    this.size = this.layout();
    this.dirty = true;
    this.renderer.shadowMap.needsUpdate = true;
    // An occluded macOS window may defer animation frames until it becomes visible.
    if (this.size && (!this.inView || document.hidden)) {
      this.draw(this.size);
      return;
    }
    this.requestFrame();
  }

  // Reading the preference during a frame can swallow its change event, so frames check it too.
  private checkMotion() {
    const reduced = this.reduceMotion.matches || this.still;
    if (reduced === this.reduced) return;
    this.reduced = reduced;
    if (reduced) this.grove.settle(this.time);
    this.invalidate();
  }

  private stopFrames() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.lastDraw = undefined;
  }

  private visibilityChanged() {
    if (document.hidden || !this.inView) this.stopFrames();
    else this.invalidate();
  }

  private requestFrame() {
    if (!this.frame && !this.held && this.size && this.inView && !document.hidden && !this.lost) {
      this.frame = requestAnimationFrame(this.render);
    }
  }

  private layout() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || height === 0) return undefined;
    const aspect = width / height;
    const hasFishing = this.layoutParcels.some(({ section: { slot } }) => slot.kind === "fish");
    const minHalfHeight = T.MathUtils.lerp(hasFishing ? 5 : 3.3, 6.75, T.MathUtils.smoothstep(height, 135, 285));
    const halfHeight = Math.max(minHalfHeight, 10.4 / aspect);
    const halfWidth = halfHeight * aspect;
    const reach = Math.max(0, halfWidth - 2.1);
    const { focusX } = this;
    const preferred = focusX === undefined ? this.requestedOffset
      : T.MathUtils.clamp(this.requestedOffset, focusX - reach, focusX + reach);
    this.offset = T.MathUtils.clamp(preferred, 0, this.travel);
    const minTarget = height < 200 ? 24 : 30;
    this.meadow.resize(this.travel + Math.max(44, 2 * halfWidth + 4),
      Math.max(36, halfHeight * 3.2 + 4), this.travel / 2);
    this.pixelsPerUnit = height / (2 * halfHeight);
    this.track.style.width = `${width + Math.ceil(this.travel * this.pixelsPerUnit)}px`;
    const left = Math.round(this.offset * this.pixelsPerUnit);
    if (Math.abs(this.viewport.scrollLeft - left) >= 1) this.viewport.scrollLeft = left;
    this.appliedScroll = this.viewport.scrollLeft;
    Object.assign(this.camera, { left: -halfWidth, right: halfWidth, top: halfHeight, bottom: -halfHeight });
    const shift = this.right.clone().multiplyScalar(this.offset);
    this.camera.position.copy(initialCamera).add(shift);
    // Short windows keep both rows of a worksite and the bank in view.
    this.camera.position.addScaledVector(
      this.point.setFromMatrixColumn(this.camera.matrixWorld, 1), Math.max(0, 6.75 - halfHeight) * 0.9,
    );
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.sun.position.copy(this.sunPosition).add(shift);
    this.sun.target.position.copy(shift);
    this.sun.target.updateMatrixWorld();

    const firstVisible = Math.ceil((this.offset - halfWidth - halfSiteBounds) / siteLength);
    const lastVisible = Math.floor((this.offset + halfWidth + halfSiteBounds) / siteLength);
    const placed = new Set(this.layoutParcels.filter(({ section: { slot } }) =>
      slot.site >= firstVisible && slot.site <= lastVisible));
    for (const parcel of this.placed) {
      if (!placed.has(parcel)) parcel.button.hidden = true;
    }
    this.placed = placed;
    for (const [index, square] of this.squares) {
      if (index >= firstVisible && index <= lastVisible) continue;
      dispose(square);
      this.squares.delete(index);
    }

    const size = { width, height, halfWidth, minTarget };
    const fishingSites = new Set(this.layoutParcels.flatMap(({ section: { slot } }) => slot.kind === "fish" ? [slot.site] : []));
    for (let index = firstVisible; index <= lastVisible; index++) {
      const parcels = this.layoutParcels.filter(({ section }) => section.slot.site === index);
      // Foreground canopies reach across the seams, including the one beside the bridge.
      const key = JSON.stringify([
        fishingSites.has(index - 1), fishingSites.has(index + 1),
        parcels.map(({ section: { room, slot } }) => [room.id, slot.seat, slot.kind]),
      ]);
      let square = this.squares.get(index);
      if (square?.key !== key) {
        if (square) dispose(square);
        square = this.buildSquare(index, key, parcels, fishingSites);
        this.squares.set(index, square);
      }

      for (const { section: { slot }, button } of parcels) {
        this.placeWorksite(button, square.group.localToWorld(this.point.set(...signPosition(slot))).project(this.camera), size);
      }
    }
    this.positionResidents(size);
    return size;
  }

  private buildSquare(index: number, key: string, parcels: Parcel[], fishingSites: ReadonlySet<number>): Square {
    const distance = index * siteLength;
    const start = distance - siteLength / 2;
    const end = distance + siteLength / 2;
    const group = new T.Group();
    const scenery = new T.Group();
    const fishing = parcels[0]?.section.slot.kind === "fish";
    const paths = buildForestPaths(group, distance, start, end, fishing);
    if (index === 0) buildCommons(scenery);
    if (index === 0 || parcels.length) buildLogBench(scenery);
    if (parcels.length) {
      buildWorkArea(scenery, parcels.map(({ section }) => section.slot));
      buildTreeBench(scenery, index);
    }
    buildForestEdge(scenery, distance, start, end, parcels.length > 0, fishingSites);
    decorateCreek(scenery, distance, start, end, fishing);
    trailPebbles(scenery, distance, start, end);
    group.add(batchStatic(scenery));
    group.position.copy(this.right).multiplyScalar(distance);
    group.rotation.y = this.heading;
    this.scene.add(group);
    return { key, group, paths };
  }

  private placeWorksite(button: HTMLButtonElement, point: T.Vector3, size: { width: number; height: number }) {
    const x = (point.x + 1) * size.width / 2;
    const y = (1 - point.y) * size.height / 2;
    button.hidden = x < 0 || x > size.width || y < 0 || y > size.height;
    if (button.hidden) return;
    button.style.setProperty("--worksite-label-width", `${Math.max(72, this.pixelsPerUnit * 3.85)}px`);
    const halfWidth = button.offsetWidth / 2;
    button.style.left = `${T.MathUtils.clamp(x, halfWidth + 3, size.width - halfWidth - 3)}px`;
    button.style.top = `${Math.max(y, button.offsetHeight + 3)}px`;
  }

  // Only residents near the view have a model. Walkers come and go without a new layout.
  private positionResidents({ width, height, halfWidth, minTarget }: ViewSize) {
    const steady = this.reduced;
    for (const parcel of this.layoutParcels) {
      const { residentButton: button, section: { room: { id }, desk: { state, resting, waiting, lowered }, slot } } = parcel;
      const position = this.grove.position(id, this.time, steady);
      if (Math.abs(position.x - this.offset) > halfWidth + 3) {
        this.removeModel(parcel);
        button.hidden = true;
        continue;
      }
      if (!parcel.model) {
        parcel.model = buildResident(slot);
        this.residents.add(parcel.model.group);
      }
      const { model } = parcel;
      model.pose(position, this.time, this.grove.workStarted(id), steady || resting || state !== "running", !!waiting && !lowered);
      const outing = position.action !== "work" && position.action !== "wave";
      const seated = resting && position.action === "rest";
      button.toggleAttribute("data-outing", outing && !seated);
      button.toggleAttribute("data-log-seat", seated);
      if (waiting && !lowered) button.dataset.waiting = describeWait(waiting).mark;
      else delete button.dataset.waiting;
      // The worksite already represents an on-duty resident in the tab order.
      button.tabIndex = outing ? 0 : -1;
      const crown = model.crown.getWorldPosition(this.point).project(this.camera);
      const x = (crown.x + 1) * width / 2;
      const y = (1 - crown.y) * height / 2;
      const feet = model.feet.getWorldPosition(this.point).project(this.camera);
      const bottom = (1 - feet.y) * height / 2;
      button.hidden = x < 15 || x > width - 15 || y < 0 || y > height - 12;
      if (button.hidden) continue;
      button.style.transform = `translate3d(${x}px, ${y}px, 0) translateX(-50%)`;
      button.style.width = `${Math.max(minTarget, (seated ? 0.88 : 1.02) * this.pixelsPerUnit)}px`;
      button.style.height = `${Math.max(minTarget, bottom - y)}px`;
      button.style.zIndex = String(Math.round(1000 * (1 - feet.z)));
    }
    this.moved();
  }

  private isNear({ section: { room: { id }, slot } }: Parcel, reach: number) {
    return Math.abs(this.grove.position(id, this.time).x - this.offset) < reach ||
      Math.abs(slot.origin - this.offset) < reach;
  }

  private render = (now: number) => {
    this.frame = 0;
    if (!this.size || !this.inView || document.hidden || this.lost || this.held) return;
    this.checkMotion();
    const reach = this.size.halfWidth + 3;
    const near = this.reduced || !document.hasFocus() ? []
      : this.layoutParcels.filter((parcel) => this.isNear(parcel, reach));
    const active = ({ section: { room: { id }, desk: { state, resting } } }: Parcel) =>
      (state === "running" && !resting) || this.grove.moving(id, this.time);
    const animate = near.some((parcel) => parcel.section.desk.resting || active(parcel));
    const elapsed = this.lastDraw === undefined ? 0 : now - this.lastDraw;
    if (this.dirty || (animate && elapsed >= frameInterval - early)) {
      if (animate) {
        this.time += Math.min(elapsed, 100) / 1000;
        const ids = new Set(near.map(({ section }) => section.room.id));
        this.grove.advance(this.time, (id) => ids.has(id));
      }
      // While everyone in view sits or stands still, the last picture stays on screen.
      const wasBusy = this.busy;
      this.busy = near.some(active);
      if (animate && (this.busy || wasBusy || this.dirty)) this.followResident(this.size);
      this.lastDraw = now;
      if (this.dirty || this.busy || wasBusy) {
        if (import.meta.env.VITE_MOSSBAND_PERF) recordInterval(elapsed);
        this.draw(this.size);
      }
      this.dirty = false;
    }
    if (animate) this.requestFrame();
    else this.lastDraw = undefined;
  };

  private followResident(size: ViewSize) {
    const x = this.focus?.resident ? this.focusX : undefined;
    if (x !== undefined && Math.abs(x - this.offset) > Math.max(0, size.halfWidth - 2.1)) {
      this.requestedOffset = this.offset;
      this.size = this.layout() ?? size;
      this.renderer.shadowMap.needsUpdate = true;
    } else this.positionResidents(size);
  }

  private draw({ width, height }: { width: number; height: number }) {
    const pixelRatio = Math.min(devicePixelRatio, 1.75);
    if (this.canvas.width !== Math.floor(width * pixelRatio) ||
        this.canvas.height !== Math.floor(height * pixelRatio)) {
      this.renderer.setPixelRatio(pixelRatio);
      this.renderer.setSize(width, height, false);
    }
    const start = import.meta.env.VITE_MOSSBAND_PERF ? performance.now() : 0;
    this.renderer.render(this.scene, this.camera);
    if (import.meta.env.VITE_MOSSBAND_PERF) {
      recordDraw(this.renderer.info.render, this.residents.children.length, performance.now() - start);
    }
  }
}

export function deskButton(id: string, select: (id: string) => void) {
  const button = document.createElement("button");
  const label = document.createElement("span");
  const dot = document.createElement("span");
  const text = document.createElement("span");
  label.className = "desk-label";
  dot.className = "status-dot";
  label.append(dot, text);
  button.className = "desk";
  button.type = "button";
  button.dataset.desk = id;
  button.setAttribute("aria-controls", "robot-bubble");
  button.setAttribute("aria-expanded", "false");
  button.append(label);
  button.addEventListener("click", () => select(id));
  return button;
}

export function updateDeskButton(
  button: HTMLButtonElement, { desk, room, slot }: Section, showRoomName = false, resident = false,
) {
  const state = states[desk.state];
  // The process and its last answer are separate facts, so a rest never reads as an ended process.
  const facts = [t.states[desk.state]];
  if (desk.waiting) facts.push(describeWait(desk.waiting).mark, ...(desk.lowered ? [t.lowered] : []));
  else if (desk.resting && desk.state === "running") facts.push(t.answered);
  button.title = [room.name, desk.title, desk.agent, ...facts].join(" · ");
  const select = resident ? t.selectResident : slot ? t.selectSpot : t.selectWorktree;
  button.setAttribute("aria-label", select([room.name, desk.title, desk.agent, ...facts].join(", ")));
  button.querySelector<HTMLElement>(".status-dot")!.style.backgroundColor = state.color;
  button.querySelector(".desk-label > :last-child")!.textContent = showRoomName ? room.name : facts.join(" · ");
}
