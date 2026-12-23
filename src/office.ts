import * as T from "three";
import { sectionName, states, type Desk, type Room, type Section } from "./model";

interface Placard {
  element: HTMLElement;
  point: T.Vector3;
}

const box = new T.BoxGeometry();
const cylinder = new T.CylinderGeometry(1, 1, 1, 12);
const leaves = new T.IcosahedronGeometry(1, 0);
const colors = {
  oak: new T.MeshStandardMaterial({ color: 0xae7046, roughness: 0.83 }),
  paleOak: new T.MeshStandardMaterial({ color: 0xc89362, roughness: 0.8 }),
  darkWood: new T.MeshStandardMaterial({ color: 0x654029, roughness: 0.85 }),
  green: new T.MeshStandardMaterial({ color: 0x274437, roughness: 1 }),
  moss: new T.MeshStandardMaterial({ color: 0x405749, roughness: 1 }),
  frame: new T.MeshStandardMaterial({ color: 0x3e4a40, roughness: 0.69 }),
  glass: new T.MeshStandardMaterial({
    color: 0xc5e4d8, transparent: true, opacity: 0.26, roughness: 0.2, depthWrite: false,
  }),
  rim: new T.MeshStandardMaterial({ color: 0xb5c3ab, roughness: 0.6 }),
  dark: new T.MeshStandardMaterial({ color: 0x293832, roughness: 0.8 }),
  paper: new T.MeshStandardMaterial({ color: 0xeee2c8, roughness: 1 }),
  porcelain: new T.MeshStandardMaterial({ color: 0xc48c6e, roughness: 0.64 }),
  leaf: new T.MeshStandardMaterial({ color: 0x426541, roughness: 1 }),
  youngLeaf: new T.MeshStandardMaterial({ color: 0x678354, roughness: 1 }),
  stone: new T.MeshStandardMaterial({ color: 0xc4b69d, roughness: 1 }),
  lightStone: new T.MeshStandardMaterial({ color: 0xd9cbb4, roughness: 1 }),
  screen: new T.MeshBasicMaterial({ color: 0x111d1a }),
  screenLine: new T.MeshBasicMaterial({ color: 0x3c6354 }),
};
const lamps = Object.fromEntries(Object.entries(states).map(([key, state]) =>
  [key, new T.MeshBasicMaterial({ color: state.lamp })],
));

function mesh(
  parent: T.Group | T.Scene, geometry: T.BufferGeometry, material: T.Material,
  size: [number, number, number], position: [number, number, number], shadows = true,
) {
  const object = new T.Mesh(geometry, material);
  object.scale.set(...size);
  object.position.set(...position);
  object.castShadow = shadows;
  object.receiveShadow = shadows;
  parent.add(object);
  return object;
}

function plankMaterial() {
  const tile = document.createElement("canvas");
  tile.width = 512;
  tile.height = 256;
  const ink = tile.getContext("2d")!;
  const shades = ["#ae774f", "#b48155", "#bb895d", "#a9734d", "#bd8c62"];
  for (let row = 0; row < 8; row++) {
    const top = row * 32;
    const seam = (row * 137) % tile.width;
    ink.fillStyle = shades[row % shades.length];
    ink.fillRect(0, top, 512, 32);
    ink.fillStyle = shades[(row + 2) % shades.length];
    ink.fillRect(seam, top, 512 - seam, 32);
    ink.fillStyle = "#6d482c88";
    ink.fillRect(0, top, 512, 1);
    ink.fillRect(seam, top, 2, 32);
    for (let grain = 1; grain < 30; grain++) {
      const start = (grain * 79 + row * 37) % 512;
      ink.fillStyle = grain % 3 === 0 ? "#54351d1b" : "#fbd9a420";
      ink.fillRect(start, top + grain, 20 + (grain * 31) % 126, 1);
    }
  }
  const texture = new T.CanvasTexture(tile);
  texture.colorSpace = T.SRGBColorSpace;
  texture.wrapS = texture.wrapT = T.RepeatWrapping;
  texture.repeat.set(2, 3);
  texture.anisotropy = 4;
  return new T.MeshStandardMaterial({ map: texture, roughness: 0.93 });
}

function plant(parent: T.Group, x: number, z: number, scale: number) {
  const potted = new T.Group();
  parent.add(potted);
  potted.position.set(x, 0.08, z);
  potted.scale.setScalar(scale);
  mesh(potted, cylinder, colors.porcelain, [0.31, 0.47, 0.31], [0, 0.24, 0]);
  mesh(potted, cylinder, colors.darkWood, [0.28, 0.035, 0.28], [0, 0.48, 0]);
  for (let i = 0; i < 6; i++) {
    const angle = i * 2.4;
    const leaf = mesh(potted, leaves, i % 2 ? colors.youngLeaf : colors.leaf,
      [0.22, 0.43, 0.17], [Math.sin(angle) * 0.24, 0.81 + (i % 3) * 0.11, Math.cos(angle) * 0.24]);
    leaf.rotation.set(Math.cos(angle) * 0.55, angle, Math.sin(angle) * 0.6);
  }
}

function partition(parent: T.Group, x: number, z: number, length: number, alongZ = false) {
  const wall = new T.Group();
  parent.add(wall);
  wall.position.set(x, 0.12, z);
  if (alongZ) wall.rotation.y = Math.PI / 2;
  mesh(wall, box, colors.frame, [length, 0.24, 0.11], [0, 0.12, 0]);
  mesh(wall, box, colors.glass, [length - 0.1, 0.63, 0.035], [0, 0.56, 0], false);
  mesh(wall, box, colors.rim, [length, 0.045, 0.075], [0, 0.88, 0]);
  for (const offset of [-length / 2, 0, length / 2]) {
    mesh(wall, box, colors.frame, [0.055, 0.87, 0.065], [offset, 0.44, 0]);
  }
}

function deskModel(room: T.Group, desk: Desk, x: number, z: number) {
  const station = new T.Group();
  room.add(station);
  station.position.set(x, 0.13, z);
  mesh(station, box, colors.paleOak, [1.82, 0.11, 0.95], [0, 0.72, 0]);
  for (const side of [-0.76, 0.76]) {
    mesh(station, box, colors.darkWood, [0.075, 0.67, 0.075], [side, 0.36, -0.34]);
    mesh(station, box, colors.darkWood, [0.075, 0.67, 0.075], [side, 0.36, 0.34]);
  }
  mesh(station, box, colors.frame, [0.39, 0.035, 0.25], [-0.08, 0.79, -0.21]);
  mesh(station, box, colors.frame, [0.075, 0.22, 0.065], [-0.08, 0.88, -0.24]);
  mesh(station, box, colors.dark, [0.98, 0.56, 0.075], [-0.08, 1.18, -0.25]);
  mesh(station, box, colors.screen, [0.9, 0.47, 0.02], [-0.08, 1.18, -0.202], false);
  for (let line = 0; line < 3; line++) {
    mesh(station, box, colors.screenLine, [0.49 - line * 0.09, 0.022, 0.01],
      [-0.21 - line * 0.045, 1.28 - line * 0.08, -0.185], false);
  }
  mesh(station, box, lamps[desk.state] ?? lamps.unknown, [0.085, 0.045, 0.018], [0.32, 0.95, -0.198], false);
  mesh(station, box, colors.dark, [0.57, 0.034, 0.19], [-0.08, 0.79, 0.15]);
  mesh(station, box, colors.paper, [0.22, 0.024, 0.25], [-0.68, 0.79, 0.14]);
  mesh(station, cylinder, colors.porcelain, [0.087, 0.14, 0.087], [0.67, 0.835, 0.19]);
  mesh(station, cylinder, colors.frame, [0.28, 0.045, 0.25], [0, 0.06, 0.96]);
  mesh(station, cylinder, colors.frame, [0.08, 0.36, 0.08], [0, 0.25, 0.96]);
  mesh(station, box, colors.green, [0.55, 0.11, 0.53], [0, 0.44, 0.96]);
  const back = mesh(station, box, colors.moss, [0.55, 0.47, 0.09], [0, 0.67, 1.19]);
  back.rotation.x = -0.11;
}

function floor(scene: T.Scene) {
  const base = new T.Group();
  scene.add(base);
  mesh(base, box, colors.darkWood, [23, 0.49, 10.9], [0, -0.28, 0]);
  mesh(base, box, plankMaterial(), [22.94, 0.09, 10.85], [0, -0.014, 0]);
  for (let row = 0; row < 6; row++) {
    mesh(base, box, row % 2 ? colors.stone : colors.lightStone,
      [2.48, 0.07, 1.77], [0, 0.026, -4.53 + row * 1.81]);
  }
  for (const side of [-1, 1]) {
    const x = side * 6.3;
    mesh(base, box, colors.green, [9.74, 0.05, 9.32], [x, 0.063, 0]);
    for (const edge of [-4.65, 4.65]) {
      mesh(base, box, colors.moss, [9.72, 0.021, 0.08], [x, 0.098, edge]);
    }
    partition(base, x, -5.12, 9.84);
    partition(base, side * 11.2, 0, 10.16, true);
    partition(base, side * 1.43, -3.63, 2.92, true);
    partition(base, side * 1.43, 3.63, 2.92, true);
    plant(base, side * 10.48, -4.45, 0.88);
    plant(base, side * 1.9, 4.45, 0.74);
    mesh(base, box, colors.oak, [2.6, 0.46, 0.57], [x + side * 2.86, 0.32, 4.65]);
    mesh(base, box, colors.paleOak, [2.67, 0.07, 0.64], [x + side * 2.86, 0.58, 4.65]);
    plant(base, side * 10.52, 4.47, 0.6);
  }
  for (const x of [-0.86, 0.86]) plant(base, x, -4.82, 0.82);
}

export class OfficeScene {
  private readonly scene = new T.Scene();
  private readonly renderer: T.WebGLRenderer;
  private readonly camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 85);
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
    this.renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = T.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.toneMapping = T.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.22;
    this.camera.position.set(8, 22, 17);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld();
    this.scene.add(new T.HemisphereLight(0xfff0dd, 0x928b79, 2.2));
    const sun = new T.DirectionalLight(0xffe1b3, 2.4);
    sun.position.set(-8, 15, -6);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1536, 1536);
    Object.assign(sun.shadow.camera, { left: -16, right: 16, top: 12, bottom: -12, far: 40 });
    sun.shadow.normalBias = 0.035;
    sun.shadow.bias = -0.0002;
    this.scene.add(sun, this.stations);
    floor(this.scene);
    new ResizeObserver(() => this.invalidate()).observe(canvas);
    document.addEventListener("visibilitychange", () => this.invalidate());
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.lost = true;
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
    this.stations.clear();
    this.placards.length = 0;
    this.overlay.replaceChildren();
    sections.forEach((section, index) => {
      const center = index === 0 ? -6.3 : 6.3;
      const room = new T.Group();
      room.position.x = center;
      this.stations.add(room);
      const sign = document.createElement("div");
      sign.className = "room-sign";
      sign.textContent = sectionName(section);
      sign.title = [section.room.project, sectionName(section)].filter(Boolean).join(" / ");
      this.addPlacard(sign, center, 0.9, -5.04);
      const columns = Math.min(section.desks.length, 4);
      section.desks.forEach((desk, slot) => {
        const x = (slot % 4 - (columns - 1) / 2) * 2.26;
        const z = slot < 4 ? (section.desks.length > 4 ? -1.76 : -0.2) : 1.90;
        deskModel(room, desk, x, z);
        const button = deskButton(desk, section.room, this.select);
        this.addPlacard(button, x + center, 1.78, z - 0.18);
      });
    });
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
    if (document.hidden) {
      this.layout();
      return;
    }
    this.frame = requestAnimationFrame(() => {
      if (!document.hidden && !this.lost) this.render();
    });
  }

  private layout() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || height === 0) return undefined;
    const aspect = width / height;
    const halfHeight = Math.max(8.1, 12.85 / aspect);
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

  private render() {
    const size = this.layout();
    if (!size) return;
    const pixelRatio = Math.min(devicePixelRatio, 1.75);
    if (this.canvas.width !== Math.floor(size.width * pixelRatio) ||
        this.canvas.height !== Math.floor(size.height * pixelRatio)) {
      this.renderer.setPixelRatio(pixelRatio);
      this.renderer.setSize(size.width, size.height, false);
    }
    this.renderer.render(this.scene, this.camera);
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
  button.title = `${desk.title} · ${state.label}`;
  button.setAttribute("aria-label", `${room.name}, ${desk.title}, ${desk.agent}, ${state.label}, 터미널 열기`);
  button.append(dot, agent, state.label);
  button.addEventListener("click", () => select(room, desk));
  return button;
}
