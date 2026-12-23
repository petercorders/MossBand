import * as T from "three";
import { sectionName, states, type Desk, type Room, type Section } from "./model";
import { buildRobot, poseRobot, stretchDuration, type RobotMotion } from "./robot";
import { batchStatic, buildVillage, deskFurniture, roomOffset } from "./village";

interface Placard {
  element: HTMLElement;
  point: T.Vector3;
}

const frameInterval = 1000 / 30;

export class OfficeScene {
  private readonly scene = new T.Scene();
  private readonly renderer: T.WebGLRenderer;
  private readonly camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
  private readonly stations = new T.Group();
  private readonly placards: Placard[] = [];
  private readonly motion = new Map<string, RobotMotion>();
  private readonly reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  private frame = 0;
  private timer = 0;
  private lost = false;
  private editing = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly overlay: HTMLElement,
    private readonly terminal: HTMLDialogElement,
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
    new MutationObserver(() => this.invalidate()).observe(terminal, {
      attributes: true, attributeFilter: ["open"],
    });
    document.addEventListener("visibilitychange", () => this.invalidate());
    window.addEventListener("focus", () => this.invalidate());
    window.addEventListener("blur", () => this.invalidate());
    this.reducedMotion.addEventListener("change", () => this.invalidate());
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
    const previous = new Map(this.motion);
    this.motion.clear();
    const now = performance.now();
    const still = new T.Group();
    const moving = new T.Group();
    sections.forEach((section, index) => {
      const center = index === 0 ? -roomOffset : roomOffset;
      const sign = document.createElement("div");
      sign.className = "room-sign";
      sign.textContent = sectionName(section);
      sign.title = [section.room.project, sectionName(section)].filter(Boolean).join(" / ");
      this.addPlacard(sign, center, 0.79, -4.98);
      const columns = Math.min(section.desks.length, 4);
      section.desks.forEach((desk, slot) => {
        const dense = section.desks.length > 4;
        const x = center + (slot % 4 - (columns - 1) / 2) * 2.24;
        const z = slot < 4 ? (dense ? -1.66 : -0.20) : 1.86;
        const stationaryDesk = new T.Group();
        const movingDesk = new T.Group();
        stationaryDesk.position.set(x, 0.107, z);
        movingDesk.position.copy(stationaryDesk.position);
        still.add(stationaryDesk);
        moving.add(movingDesk);
        deskFurniture(stationaryDesk, section.desks.length <= 3);
        const robot = buildRobot(stationaryDesk, movingDesk, desk.state, slot * 2.3 + index);
        const old = previous.get(desk.id);
        if (desk.state === "done" && old) {
          if (old.state !== "done" && this.canAnimate()) robot.stretchStarted = now;
          else if (old.stretchStarted !== undefined && now - old.stretchStarted < stretchDuration) {
            robot.stretchStarted = old.stretchStarted;
          }
        }
        this.motion.set(desk.id, robot);
        this.addPlacard(deskButton(desk, section.room, this.select), x, 1.97, z - 0.61);
      });
    });
    this.stations.add(batchStatic(still), moving);
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  }

  setEditing(editing: boolean) {
    this.editing = editing;
    this.invalidate();
  }

  private addPlacard(element: HTMLElement, x: number, y: number, z: number) {
    this.overlay.append(element);
    this.placards.push({ element, point: new T.Vector3(x, y, z) });
  }

  private canAnimate() {
    return !document.hidden && document.hasFocus() && !this.terminal.open && !this.editing && !this.reducedMotion.matches;
  }

  private invalidate() {
    cancelAnimationFrame(this.frame);
    window.clearTimeout(this.timer);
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
    const now = performance.now();
    const animate = this.canAnimate();
    let moving = false;
    for (const robot of this.motion.values()) {
      if (poseRobot(robot, now, animate)) moving = true;
    }
    const pixelRatio = Math.min(devicePixelRatio, 1.75);
    if (this.canvas.width !== Math.floor(width * pixelRatio) ||
        this.canvas.height !== Math.floor(height * pixelRatio)) {
      this.renderer.setPixelRatio(pixelRatio);
      this.renderer.setSize(width, height, false);
    }
    this.renderer.render(this.scene, this.camera);
    if (moving) {
      this.timer = window.setTimeout(() => {
        this.frame = requestAnimationFrame(() => this.render({ width, height }));
      }, Math.max(0, frameInterval - (performance.now() - now)));
    }
  }
}

export function deskButton(
  desk: Desk, room: Room, select: (room: Room, desk: Desk) => void,
) {
  const state = states[desk.state] ?? states.unknown;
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
