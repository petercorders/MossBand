import * as T from "three";
import { sectionName, states, type Section } from "./model";
import { buildResident } from "./resident";
import {
  batchStatic, buildForestTrail, buildMeadow, buildParcel, buildWalkLoop, roomOffset, signPosition, trailPebbles,
} from "./forest";

const squareLength = 23.6;
const halfSquareBounds = 16;
const initialCamera = new T.Vector3(6.3, 20, 18.9);
const frameInterval = 1000 / 30;

interface Parcel {
  section: Section;
  sign: HTMLElement;
  button: HTMLButtonElement;
}

interface Square {
  key: string;
  group: T.Group;
  paths: T.BufferGeometry[];
  residents: Resident[];
}

interface Resident {
  center: number;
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
  private placed = new Set<Parcel>();
  private residents: Resident[] = [];
  private layoutParcels: Parcel[] = [];
  private size?: { width: number; height: number };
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
    for (const section of sections) {
      const { id } = section.room;
      let parcel = this.parcels.get(id);
      if (!parcel) {
        const sign = document.createElement("div");
        sign.className = "room-sign";
        const button = deskButton(id, this.select);
        sign.hidden = button.hidden = true;
        this.overlay.append(sign, button);
        parcel = { section, sign, button };
        this.parcels.set(id, parcel);
      }
      parcel.section = section;
      parcel.sign.textContent = sectionName(section);
      parcel.sign.title = [section.room.project, sectionName(section)].join(" / ");
      updateDeskButton(parcel.button, section);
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
    return Math.max(0, Math.ceil(this.layoutParcels.length / 2) - 1);
  }

  private get travel() {
    const length = this.layoutParcels.length;
    return this.lastSquare * squareLength + (length > 0 && length % 2 === 0 ? roomOffset * this.right.x : 0);
  }

  private parcelPosition(index: number) {
    return Math.floor(index / 2) * squareLength + (index % 2 ? 1 : -1) * roomOffset * this.right.x;
  }

  private closestParcel() {
    const first = Math.max(0, (Math.round(this.offset / squareLength) - 1) * 2);
    let best = first;
    for (let index = first + 1; index < Math.min(first + 6, this.layoutParcels.length); index++) {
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

  private get slotOffset() {
    return roomOffset * this.right.x;
  }

  private layout() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || height === 0) return undefined;
    const aspect = width / height;
    const halfHeight = Math.max(7.44, 13.45 / aspect);
    const halfWidth = halfHeight * aspect;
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
    const placed = new Set(this.layoutParcels.slice(firstVisible * 2, (lastVisible + 1) * 2));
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
    for (let index = firstVisible; index <= lastVisible; index++) {
      const parcels = this.layoutParcels.slice(index * 2, index * 2 + 2);
      const distance = index * squareLength;
      const start = index === 0 ? this.parcelPosition(0) - 4.1 : distance - squareLength / 2;
      const end = index === this.lastSquare
        ? this.parcelPosition(this.layoutParcels.length - 1) + 4.1 : distance + squareLength / 2;
      const key = JSON.stringify([start, end, ...parcels.map(({ section }) => section.room.id)]);
      let square = this.squares.get(index);
      if (square?.key !== key) {
        if (square) dispose(square);
        const group = new T.Group();
        const scenery = new T.Group();
        const paths = [buildForestTrail(group, distance, start, end, index === 0, index === this.lastSquare)];
        const residents = parcels.map((parcel, slot) => {
          const center = (slot ? 1 : -1) * this.slotOffset;
          const variant = index * 2 + slot;
          buildParcel(scenery, center, distance, variant);
          paths.push(buildWalkLoop(group, center, distance));
          const model = buildResident(center, distance, variant);
          group.add(model.group);
          return { center, parcel, model };
        });
        trailPebbles(scenery, distance, start, end);
        group.add(batchStatic(scenery));
        group.position.copy(this.right).multiplyScalar(distance);
        group.rotation.y = this.heading;
        square = { key, group, paths, residents };
        this.scene.add(group);
        this.squares.set(index, square);
      }
      for (const resident of square.residents) {
        const { center, parcel, model } = resident;
        const point = square.group.localToWorld(this.point.set(...signPosition(center))).project(this.camera);
        const x = (point.x + 1) * width / 2;
        parcel.sign.hidden = x < 24 || x > width - 24;
        parcel.sign.style.left = `${x}px`;
        parcel.sign.style.top = `${(1 - point.y) * height / 2}px`;
        // Include the walk loop and both activity spots in the horizontal margin.
        const near = Math.abs(distance + center - this.offset) < halfWidth + 3;
        model.group.visible = near;
        if (near) visibleResidents.push(resident);
        else parcel.button.hidden = true;
        parcel.button.style.width = `${Math.max(30, 1.12 * this.pixelsPerUnit)}px`;
      }
    }
    this.residents = visibleResidents;
    const size = { width, height };
    this.positionResidents(size);
    return size;
  }

  private positionResidents({ width, height }: { width: number; height: number }) {
    for (const { model, parcel } of this.residents) {
      const button = parcel.button;
      model.pose(parcel.section.desk.state, this.time, this.reduceMotion.matches);
      const crown = model.crown.getWorldPosition(this.point).project(this.camera);
      const x = (crown.x + 1) * width / 2;
      const y = (1 - crown.y) * height / 2;
      const feet = model.feet.getWorldPosition(this.point).project(this.camera);
      const bottom = (1 - feet.y) * height / 2;
      button.hidden = x < 15 || x > width - 15 || y < 0 || y > height - 12;
      if (button.hidden) continue;
      button.style.transform = `translate3d(${x}px, ${y}px, 0) translateX(-50%)`;
      button.style.height = `${Math.max(30, bottom - y)}px`;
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

export function updateDeskButton(button: HTMLButtonElement, { desk, room }: Section) {
  const state = states[desk.state];
  button.title = `${desk.title} · ${desk.agent} · ${state.label}`;
  button.setAttribute("aria-label", `${room.name}, ${desk.title}, ${desk.agent}, ${state.label}, 주민 선택`);
  button.querySelector<HTMLElement>(".status-dot")!.style.backgroundColor = state.color;
  button.querySelector(".desk-label > :last-child")!.textContent = state.label;
}
