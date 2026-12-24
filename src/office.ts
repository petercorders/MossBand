import * as T from "three";
import { sectionName, states, type Section } from "./model";
import { buildRobot } from "./robot";
import {
  batchStatic, buildMeadow, buildParcel, buildVillageTrail, deskFurniture,
  roomOffset, signPosition, stationHeight,
} from "./village";

const squareLength = 23.6;
const halfSquareBounds = 16;
const initialCamera = new T.Vector3(6.3, 20, 18.9);

interface Parcel {
  section: Section;
  sign: HTMLElement;
  button: HTMLButtonElement;
}

interface Square {
  key: string;
  group: T.Group;
}

function dispose(group: T.Group) {
  group.removeFromParent();
  group.traverse((object) => {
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
  private readonly sun = new T.DirectionalLight(0xffe2b8, 2.55);
  private readonly sunPosition = new T.Vector3(-10, 14, -6);
  private readonly squares = new Map<number, Square>();
  private readonly parcels = new Map<string, Parcel>();
  private placed = new Set<Parcel>();
  private layoutParcels: Parcel[] = [];
  private pixelsPerUnit = 1;
  private offset = 0;
  private frame = 0;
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
    this.renderer.toneMappingExposure = 1.14;
    this.camera.position.copy(initialCamera);
    this.camera.lookAt(0, 0.25, -0.10);
    this.camera.updateMatrixWorld();
    this.right.setFromMatrixColumn(this.camera.matrixWorld, 0);
    this.heading = Math.atan2(-this.right.z, this.right.x);
    this.scene.background = new T.Color(0xe4d6ae);
    this.scene.add(new T.HemisphereLight(0xfff1d6, 0xb0a570, 1.95));
    this.sun.position.copy(this.sunPosition);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1536, 1536);
    Object.assign(this.sun.shadow.camera, { left: -17, right: 17, top: 13, bottom: -13, far: 44 });
    this.sun.shadow.normalBias = 0.025;
    this.sun.shadow.bias = -0.0003;
    this.scene.add(this.sun, this.sun.target, this.meadow.group);
    this.meadow.group.rotation.y = this.heading;
    new ResizeObserver(() => this.invalidate()).observe(canvas);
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
    document.addEventListener("visibilitychange", () => this.invalidate());
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.lost = true;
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
    this.meadow.resize(this.travel + 44);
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
    cancelAnimationFrame(this.frame);
    if (this.lost) return;
    const size = this.layout();
    if (size && !document.hidden) this.frame = requestAnimationFrame(() => this.render(size));
  }

  private layout() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || height === 0) return undefined;
    const aspect = width / height;
    const halfHeight = Math.max(7.44, 13.45 / aspect);
    const halfWidth = halfHeight * aspect;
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
    const lastVisible = Math.min(this.lastSquare, Math.floor((this.offset + halfWidth + halfSquareBounds) / squareLength));
    const placed = new Set(this.layoutParcels.slice(firstVisible * 2, (lastVisible + 1) * 2));
    for (const parcel of this.placed) {
      if (!placed.has(parcel)) parcel.sign.hidden = parcel.button.hidden = true;
    }
    this.placed = placed;
    for (const [index, square] of this.squares) {
      if (index >= firstVisible && index <= lastVisible) continue;
      dispose(square.group);
      this.squares.delete(index);
    }
    for (let index = firstVisible; index <= lastVisible; index++) {
      const parcels = this.layoutParcels.slice(index * 2, index * 2 + 2);
      const distance = index * squareLength;
      const origin = this.right.clone().multiplyScalar(distance);
      const start = index === 0 ? this.parcelPosition(0) - 4.1 : distance - squareLength / 2;
      const end = index === this.lastSquare
        ? this.parcelPosition(this.layoutParcels.length - 1) + 4.1 : distance + squareLength / 2;
      const key = JSON.stringify([end, ...parcels.map(({ section }) => [section.room.id, section.desk.state])]);
      let square = this.squares.get(index);
      if (square?.key !== key) {
        if (square) dispose(square.group);
        const group = new T.Group();
        const offices = new T.Group();
        parcels.forEach(({ section }, slot) => {
          const center = slot ? roomOffset : -roomOffset;
          buildParcel(offices, center, distance, this.heading);
          const station = new T.Group();
          station.position.set(center, stationHeight, -0.20);
          offices.add(station);
          deskFurniture(station, true);
          buildRobot(station, section.desk.state);
        });
        group.add(batchStatic(offices));
        if (parcels.length) group.add(buildVillageTrail(distance, start, end, this.heading));
        group.position.copy(origin);
        square = { key, group };
        this.scene.add(group);
        this.squares.set(index, square);
      }
      const place = (element: HTMLElement, x: number, y: number, z: number, edge: number) => {
        const point = new T.Vector3(x, y, z).add(origin).project(this.camera);
        const screenX = (point.x + 1) * width / 2;
        element.hidden = screenX < edge || screenX > width - edge;
        element.style.left = `${screenX}px`;
        element.style.top = `${(1 - point.y) * height / 2}px`;
      };
      parcels.forEach(({ sign, button }, slot) => {
        const center = (slot ? 1 : -1) * roomOffset;
        place(sign, ...signPosition(center), 24);
        place(button, center + 0.035, stationHeight + 1.72, -0.65, 14);
        button.style.setProperty("--robot-hit-height", `${Math.max(30, 1.65 * this.pixelsPerUnit)}px`);
      });
    }
    this.moved();
    return { width, height };
  }

  private render({ width, height }: { width: number; height: number }) {
    if (document.hidden || this.lost) return;
    const pixelRatio = Math.min(devicePixelRatio, 1.75);
    if (this.canvas.width !== Math.floor(width * pixelRatio) ||
        this.canvas.height !== Math.floor(height * pixelRatio)) {
      this.renderer.setPixelRatio(pixelRatio);
      this.renderer.setSize(width, height, false);
    }
    this.renderer.shadowMap.needsUpdate = true;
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
  button.setAttribute("aria-label", `${room.name}, ${desk.title}, ${desk.agent}, ${state.label}, 책상 선택`);
  button.querySelector<HTMLElement>(".status-dot")!.style.backgroundColor = state.color;
  button.querySelector(".desk-label > :last-child")!.textContent = state.label;
}
