import * as T from "three";
import { sectionName, states, type Section } from "./model";
import { buildResident } from "./resident";
import {
  batchStatic, buildCommons, buildForestEdge, buildForestTrail, buildMeadow, buildWorkArea, signPosition, trailPebbles,
} from "./forest";
import { commonsResidents, commonsSign, departmentColors, roomSlot, squareLength, squareRange, type RoomSlot } from "./commons";

const halfSquareBounds = 14;
const initialCamera = new T.Vector3(6.3, 20, 18.9);
const frameInterval = 1000 / 30;

interface Parcel {
  section: Section;
  sign: HTMLElement;
  button: HTMLButtonElement;
  seat: number;
}

interface Square {
  key: string;
  group: T.Group;
  paths: T.BufferGeometry[];
  residents: Resident[];
}

interface Resident {
  slot: RoomSlot;
  parcel: Parcel;
  model: ReturnType<typeof buildResident>;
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
  private readonly reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly point = new T.Vector3();
  private readonly commonsLabel = document.createElement("div");
  private placed = new Set<Parcel>();
  private residents: Resident[] = [];
  private layoutParcels: Parcel[] = [];
  private size?: { width: number; height: number; minTarget: number };
  private pixelsPerUnit = 1;
  private offset = 0;
  private frame = 0;
  private time = 0;
  private lastDraw?: number;
  private inView = false;
  private dirty = false;
  private lost = false;

  constructor(
    private readonly viewport: HTMLElement,
    private readonly track: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly overlay: HTMLElement,
    private readonly select: (id: string) => void,
    private readonly fallback: (enabled: boolean) => void,
    private readonly moved: (index?: number) => void,
  ) {
    this.renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: "low-power" });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = T.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.toneMapping = T.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.10;
    this.camera.position.copy(initialCamera);
    this.camera.lookAt(0, 0.25, -0.10);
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
    this.scene.add(this.sun, this.sun.target, this.meadow.group);
    this.meadow.group.rotation.y = this.heading;
    this.commonsLabel.className = "room-sign commons-sign";
    this.commonsLabel.textContent = "공용 공터";
    this.commonsLabel.hidden = true;
    overlay.append(this.commonsLabel);
    new ResizeObserver(() => this.invalidate()).observe(canvas);
    new IntersectionObserver(([entry]) => {
      this.inView = entry.isIntersecting;
      this.visibilityChanged();
    }).observe(canvas);
    this.reduceMotion.addEventListener("change", () => this.invalidate());
    window.addEventListener("focus", () => this.invalidate());
    window.addEventListener("blur", () => this.stopFrames());
    viewport.addEventListener("scroll", () => {
      // Programmatic navigation and resize already set the camera.
      const left = viewport.scrollLeft;
      if (Math.abs(left - this.offset * this.pixelsPerUnit) < 1) return;
      this.offset = left / this.pixelsPerUnit;
      this.invalidate();
      this.moved(this.closestParcel());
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

  show(sections: Section[]) {
    const previous = this.layoutParcels;
    const focused = document.activeElement;
    let seat = 0;
    for (const [index, section] of sections.entries()) {
      const { id } = section.room;
      let parcel = this.parcels.get(id);
      if (!parcel) {
        const sign = document.createElement("div");
        sign.className = "room-sign";
        const button = deskButton(id, this.select);
        sign.hidden = button.hidden = true;
        this.overlay.append(sign, button);
        parcel = { section, sign, button, seat: 0 };
        this.parcels.set(id, parcel);
      }
      parcel.section = section;
      parcel.sign.textContent = sectionName(section);
      parcel.sign.title = [section.room.project, sectionName(section)].join(" / ");
      updateDeskButton(parcel.button, section, true);
      if (index < commonsResidents && section.desk.state === "exited") {
        parcel.seat = seat++;
        parcel.button.dataset.seatSide = parcel.seat % 2 ? "right" : "left";
      } else {
        delete parcel.button.dataset.seatSide;
      }
    }
    const ids = new Set(sections.map(({ room }) => room.id));
    for (const [id, parcel] of this.parcels) {
      if (ids.has(id)) continue;
      parcel.sign.remove();
      parcel.button.remove();
      this.parcels.delete(id);
    }
    this.layoutParcels = sections.map(({ room }) => this.parcels.get(room.id)!);
    if (previous.some((parcel, index) => this.layoutParcels[index] !== parcel)) {
      for (const parcel of this.layoutParcels) this.overlay.append(parcel.sign, parcel.button);
      if (focused instanceof HTMLButtonElement && this.overlay.contains(focused)) focused.focus({ preventScroll: true });
    }
    this.offset = Math.min(this.offset, this.travel);
    this.meadow.group.position.copy(this.right).multiplyScalar(this.travel / 2);
    this.invalidate();
  }

  goTo(index: number) {
    this.offset = T.MathUtils.clamp(this.parcelPosition(index), 0, this.travel);
    this.invalidate();
  }

  button(id: string) {
    return this.parcels.get(id)?.button;
  }

  private get lastSquare() {
    return roomSlot(Math.max(0, this.layoutParcels.length - 1)).square;
  }

  private get travel() {
    return this.parcelPosition(Math.max(0, this.layoutParcels.length - 1));
  }

  private parcelPosition(index: number) {
    const slot = roomSlot(index);
    return slot.shared ? 0 : slot.origin + slot.x;
  }

  private closestParcel() {
    if (!this.layoutParcels.length) return undefined;
    const square = Math.round(this.offset / squareLength);
    const [first] = squareRange(Math.max(0, square - 1));
    const [, end] = squareRange(square + 1);
    let best = first;
    for (let index = first + 1; index < Math.min(end, this.layoutParcels.length); index++) {
      if (Math.abs(this.parcelPosition(index) - this.offset) < Math.abs(this.parcelPosition(best) - this.offset)) best = index;
    }
    return best;
  }

  private invalidate() {
    if (this.lost || document.hidden) return;
    this.size = this.layout();
    this.dirty = true;
    this.renderer.shadowMap.needsUpdate = true;
    this.requestFrame();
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
    if (!this.frame && this.size && this.inView && !document.hidden && !this.lost) {
      this.frame = requestAnimationFrame(this.render);
    }
  }

  private layout() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || height === 0) return undefined;
    const aspect = width / height;
    const minHalfHeight = T.MathUtils.lerp(7.44, 5.8, T.MathUtils.smoothstep(aspect, 2.75, 4));
    const halfHeight = Math.max(minHalfHeight, 13.45 / aspect);
    const halfWidth = halfHeight * aspect;
    const minTarget = height < 200 ? 24 : 30;
    this.meadow.resize(this.travel + Math.max(44, 2 * halfWidth + 4), Math.max(36, halfHeight * 3.2 + 4));
    this.pixelsPerUnit = height / (2 * halfHeight);
    this.track.style.width = `${width + Math.ceil(this.travel * this.pixelsPerUnit)}px`;
    const left = Math.round(this.offset * this.pixelsPerUnit);
    if (Math.abs(this.viewport.scrollLeft - left) >= 1) this.viewport.scrollLeft = left;
    Object.assign(this.camera, { left: -halfWidth, right: halfWidth, top: halfHeight, bottom: -halfHeight });
    const shift = this.right.clone().multiplyScalar(this.offset);
    this.camera.position.copy(initialCamera).add(shift);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.sun.position.copy(this.sunPosition).add(shift);
    this.sun.target.position.copy(shift);
    this.sun.target.updateMatrixWorld();

    const firstVisible = Math.max(0, Math.ceil((this.offset - halfWidth - halfSquareBounds) / squareLength));
    const lastVisible = this.layoutParcels.length
      ? Math.min(this.lastSquare, Math.floor((this.offset + halfWidth + halfSquareBounds) / squareLength))
      : -1;
    const [firstParcel] = squareRange(firstVisible);
    const placed = new Set(lastVisible < firstVisible ? [] : this.layoutParcels.slice(firstParcel, squareRange(lastVisible)[1]));
    for (const parcel of this.placed) {
      if (!placed.has(parcel)) parcel.sign.hidden = parcel.button.hidden = true;
    }
    this.placed = placed;
    for (const [index, square] of this.squares) {
      if (index >= firstVisible && index <= lastVisible) continue;
      dispose(square);
      this.squares.delete(index);
    }
    const visibleResidents: Resident[] = [];
    this.commonsLabel.hidden = true;
    for (let index = firstVisible; index <= lastVisible; index++) {
      const [first, limit] = squareRange(index);
      const parcels = this.layoutParcels.slice(first, limit);
      const distance = index * squareLength;
      const start = index === 0 ? -12.4 : distance - squareLength / 2;
      const end = distance + squareLength / 2;
      const last = index === this.lastSquare;
      const key = JSON.stringify([last, ...parcels.map(({ section }) => section.room.id)]);
      let square = this.squares.get(index);
      if (square?.key !== key) {
        if (square) dispose(square);
        const group = new T.Group();
        const scenery = new T.Group();
        const paths = [buildForestTrail(group, distance, start, end, index === 0, last)];
        if (index === 0) buildCommons(scenery);
        const residents = parcels.map((parcel, localIndex) => {
          const slot = roomSlot(first + localIndex);
          buildWorkArea(scenery, slot);
          const color = departmentColors[slot.index % departmentColors.length].toString(16).padStart(6, "0");
          parcel.sign.style.setProperty("--department-color", `#${color}`);
          parcel.button.style.setProperty("--department-color", `#${color}`);
          const model = buildResident(slot);
          group.add(model.group);
          return { slot, parcel, model };
        });
        buildForestEdge(scenery, distance, start, end);
        trailPebbles(scenery, distance, start, end);
        group.add(batchStatic(scenery));
        group.position.copy(this.right).multiplyScalar(distance);
        group.rotation.y = this.heading;
        square = { key, group, paths, residents };
        this.scene.add(group);
        this.squares.set(index, square);
      }
      if (index === 0) {
        const point = square.group.localToWorld(this.point.set(...commonsSign)).project(this.camera);
        this.positionSign(this.commonsLabel, point, width, height);
      }
      for (const resident of square.residents) {
        const { slot, parcel, model } = resident;
        const point = square.group.localToWorld(this.point.set(...signPosition(slot))).project(this.camera);
        this.positionSign(parcel.sign, point, width, height);
        const near = slot.shared || Math.abs(distance + slot.x - this.offset) < halfWidth + 3;
        model.group.visible = near;
        if (near) visibleResidents.push(resident);
        else parcel.button.hidden = true;
        parcel.button.style.width = `${Math.max(minTarget, 1.12 * this.pixelsPerUnit)}px`;
      }
    }
    this.residents = visibleResidents;
    const size = { width, height, minTarget };
    this.positionResidents(size);
    return size;
  }

  private positionSign(sign: HTMLElement, point: T.Vector3, width: number, height: number) {
    const x = (point.x + 1) * width / 2;
    sign.hidden = x < 24 || x > width - 24;
    sign.style.left = `${x}px`;
    sign.style.top = `${(1 - point.y) * height / 2}px`;
  }

  private positionResidents({ width, height, minTarget }: { width: number; height: number; minTarget: number }) {
    for (const { model, parcel } of this.residents) {
      const button = parcel.button;
      model.pose(parcel.section.desk.state, this.time, this.reduceMotion.matches, parcel.seat);
      const crown = model.crown.getWorldPosition(this.point).project(this.camera);
      const x = (crown.x + 1) * width / 2;
      const y = (1 - crown.y) * height / 2;
      const feet = model.feet.getWorldPosition(this.point).project(this.camera);
      const bottom = (1 - feet.y) * height / 2;
      button.hidden = x < 15 || x > width - 15 || y < 0 || y > height - 12;
      if (button.hidden) continue;
      button.style.transform = `translate3d(${x}px, ${y}px, 0) translateX(-50%)`;
      button.style.height = `${Math.max(minTarget, bottom - y)}px`;
      // The nearer resident wins when two projected hit areas overlap.
      button.style.zIndex = String(Math.round(1000 * (1 - feet.z)));
    }
    this.moved();
  }

  private render = (now: number) => {
    this.frame = 0;
    if (!this.size || !this.inView || document.hidden || this.lost) return;
    const animate = !this.reduceMotion.matches && document.hasFocus() &&
      this.residents.some(({ parcel }) => parcel.section.desk.state !== "unknown");
    const elapsed = this.lastDraw === undefined ? 0 : now - this.lastDraw;
    if (this.dirty || (animate && elapsed >= frameInterval - 1)) {
      if (animate) {
        this.time += Math.min(elapsed, 100) / 1000;
        this.positionResidents(this.size);
      }
      this.lastDraw = now;
      this.dirty = false;
      this.draw(this.size);
    }
    if (animate) this.requestFrame();
    else this.lastDraw = undefined;
  };

  private draw({ width, height }: { width: number; height: number }) {
    const pixelRatio = Math.min(devicePixelRatio, 1.75);
    if (this.canvas.width !== Math.floor(width * pixelRatio) ||
        this.canvas.height !== Math.floor(height * pixelRatio)) {
      this.renderer.setPixelRatio(pixelRatio);
      this.renderer.setSize(width, height, false);
    }
    this.renderer.render(this.scene, this.camera);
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

export function updateDeskButton(button: HTMLButtonElement, { desk, room }: Section, showRoomName = false) {
  const state = states[desk.state];
  button.title = `${room.name} · ${desk.title} · ${desk.agent} · ${state.label}`;
  button.setAttribute("aria-label", `${room.name}, ${desk.title}, ${desk.agent}, ${state.label}, 주민 선택`);
  button.querySelector<HTMLElement>(".status-dot")!.style.backgroundColor = state.color;
  button.querySelector(".desk-label > :last-child")!.textContent = showRoomName ? room.name : state.label;
}
