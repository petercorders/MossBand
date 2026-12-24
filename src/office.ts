import * as T from "three";
import { sectionName, states, type Desk, type Room, type Section } from "./model";
import { buildRobot } from "./robot";
import { batchStatic, buildVillage, deskFurniture, roomOffset } from "./village";

interface Placard {
  element: HTMLElement;
  point: T.Vector3;
}

export class OfficeScene {
  private readonly scene = new T.Scene();
  private readonly renderer: T.WebGLRenderer;
  private readonly camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
  private readonly stations = new T.Group();
  private readonly placards: Placard[] = [];
  private frame = 0;
  private lost = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly overlay: HTMLElement,
    private readonly select: (room: Room, desk: Desk) => void,
    private readonly fallback: (enabled: boolean) => void,
  ) {
    this.renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: "low-power" });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = T.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.toneMapping = T.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.14;
    this.camera.position.set(6.3, 20, 18.9);
    this.camera.lookAt(0, 0.25, -0.10);
    this.camera.updateMatrixWorld();
    this.scene.background = new T.Color(0xe4d6ae);
    this.scene.add(new T.HemisphereLight(0xfff1d6, 0xb0a570, 1.95));
    const sun = new T.DirectionalLight(0xffe2b8, 2.55);
    sun.position.set(-10, 14, -6);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1536, 1536);
    Object.assign(sun.shadow.camera, { left: -17, right: 17, top: 13, bottom: -13, far: 44 });
    sun.shadow.normalBias = 0.025;
    sun.shadow.bias = -0.0003;
    this.scene.add(sun, buildVillage(), this.stations);
    new ResizeObserver(() => this.invalidate()).observe(canvas);
    document.addEventListener("visibilitychange", () => this.invalidate());
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.lost = true;
      this.invalidate();
      this.fallback(true);
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.lost = false;
      this.fallback(false);
      this.renderer.shadowMap.needsUpdate = true;
      this.invalidate();
    });
  }

  show(sections: Section[]) {
    this.stations.traverse((object) => {
      if (object instanceof T.InstancedMesh) object.dispose();
    });
    this.stations.clear();
    this.placards.length = 0;
    this.overlay.replaceChildren();
    const still = new T.Group();
    sections.forEach((section, index) => {
      const center = index === 0 ? -roomOffset : roomOffset;
      const sign = document.createElement("div");
      sign.className = "room-sign";
      sign.textContent = sectionName(section);
      sign.title = [section.room.project, sectionName(section)].filter(Boolean).join(" / ");
      this.addPlacard(sign, center, 0.79, -4.98);
      for (const desk of section.desks) {
        const station = new T.Group();
        station.position.set(center, 0.107, -0.20);
        still.add(station);
        deskFurniture(station, true);
        buildRobot(station, desk.state);
        this.addPlacard(deskButton(desk, section.room, this.select), center, 1.97, -0.81);
      }
    });
    this.stations.add(batchStatic(still));
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  }

  private addPlacard(element: HTMLElement, x: number, y: number, z: number) {
    this.overlay.append(element);
    this.placards.push({ element, point: new T.Vector3(x, y, z) });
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
    const halfHeight = Math.max(7.44, 12.88 / aspect);
    Object.assign(this.camera, { left: -halfHeight * aspect, right: halfHeight * aspect, top: halfHeight, bottom: -halfHeight });
    this.camera.updateProjectionMatrix();
    const projected = new T.Vector3();
    for (const { element, point } of this.placards) {
      projected.copy(point).project(this.camera);
      element.style.left = `${(projected.x + 1) * width / 2}px`;
      element.style.top = `${(1 - projected.y) * height / 2}px`;
    }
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
    this.renderer.render(this.scene, this.camera);
  }
}

export function deskButton(
  desk: Desk, room: Room, select: (room: Room, desk: Desk) => void,
) {
  const state = states[desk.state];
  const button = document.createElement("button");
  const dot = document.createElement("span");
  const agent = document.createElement("span");
  agent.className = "desk-agent";
  agent.textContent = desk.agent + " ·";
  dot.className = "status-dot";
  dot.style.backgroundColor = state.color;
  button.className = "desk";
  button.type = "button";
  button.dataset.desk = desk.id;
  button.title = `${desk.title} · ${desk.agent} · ${state.label}`;
  button.setAttribute("aria-label", `${room.name}, ${desk.title}, ${desk.agent}, ${state.label}, 터미널 열기`);
  button.append(dot, agent, state.label);
  button.addEventListener("click", () => select(room, desk));
  return button;
}
