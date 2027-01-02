import * as T from "three";
import type { Load } from "./load";
import { LoadWatch, Watch } from "./pace";
import { outsideColor, states, type SeatedSection, type Section } from "./model";
import { ageAt, recordTokens, sessionTokens, tokenMark, type Age, type Look } from "./age";
import { muscle, strengthFor } from "./strength";
import { buildCast, buildResident, colorResidentLight } from "./resident";
import {
  batchStatic, buildCommons, buildForestEdge, buildForestPaths, buildLogBench, buildMeadow, buildTreeBench, buildWaysideFlowers,
  buildWorkArea, colorCreek, colorScenery, decorateCreek, forestFloor, lightLantern, rainOnCreek, signByFeet, signPosition, trailPebbles, waysideStem,
} from "./forest";
import { buildNewsBoard } from "./forest-news-model";
import { ForestLight } from "./forest-light";
import { ForestRain } from "./forest-rain";
import { wildlifeAt, type Find, type ForestFinds, type Sighting } from "./forest-finds";
import { FindCue } from "./forest-notebook";
import { sameSeason, seasonAt, seasonWeight, type SeasonSample } from "./forest-season";
import { forestSoundClock, type ForestSoundScene, type SoundWorker } from "./forest-audio";
import { ForestWeather } from "./forest-weather";
import { departmentColors, gardenBeds, gardenBedSize, logBench, newsBoard, siteLength, walkZ, waysideFlowers } from "./commons";
import { gardenNooks, Ground, type Landmark, type Nook, type Spot } from "./ground";
import { seedFor, type Garden, type GardenTime, type GardenView, type Seed } from "./garden";
import { buildGardenBeds, buildGardenPlants } from "./garden-model";
import { fishingCatchCycle, Glance, Grove, nextWavePicture, nextWorkPicture, residentReach, type ResidentPosition } from "./motion";
import { describeWait } from "./activity";
import { t } from "./text";
import { recordDraw, recordInterval } from "./perf";
import { compactNames, fitSigns, namePreviewBox, type SignBox } from "./signs";
import { buildWildlife, wildlifeHabitat } from "./wildlife";
import { buildForestLanterns } from "./forest-lanterns";
import { buildSelf, portrait } from "./self";
import type { Outfit } from "./outfit";
import type { KeyChange } from "./walk-keys";
import { aheadStep, claimed, room, talkReach, Wanderer } from "./wanderer";
import { hasToolLoop, workRole } from "./work-roles";

// The bridge, shelter and tree line of the first site reach past its own chunk.
const halfSiteBounds = siteLength / 2 + 8;
const initialCamera = new T.Vector3(5.4, 16.8, 17.2);
const frameInterval = 1000 / 30;
// Frames do not come evenly, and WebKit rounds their times to whole milliseconds. One that is this
// much early still counts, or the picture would wait for the next one and come at 50 ms.
const early = 4;
const rainSky = new T.Color(0x7e969f);
const rainNight = new T.Color(0x3e4962);
const rainFill = new T.Color(0xd8e6f0);
const dampGround = new T.Color(0x718591);
const rainWater = new T.Color(0x547b89);
const rainShallows = new T.Color(0x708c94);
const rainGlint = new T.Color(0xc0d4d9);
const frostSky = new T.Color(0xb1c8de);
const frostGlow = new T.Color(0xaebad6);
const frostWater = new T.Color(0x477788);
// How long the first picture after a return waits to hear who still needs the user.
const patience = 300;
// The user's own resident comes into the forest along the trail, beside whatever is in the middle.
const home = { x: -9.6, z: walkZ(-9.6) };
// How long a stop lasts before it is one.
const stopTime = 450;
// Nobody walks faster than this many steps of the forest in the time that is looked ahead.
const crowdReach = 7;
const lookAhead = 2.5;
// How far what a resident works with sticks out beyond their place and what they work at.
const workReach = 1;
// In seconds, for as long as somebody works, rests or fishes in view.
const longestNap = 1;
// The shortest time between two steps without movement while a key is held.
const hopTime = 150;
// How close to a log bench Enter sits down on it, and how much further from the float or the flower than
// whoever is at work there it begins.
const nookReach = { log: 1.35, fish: 0.9, water: 0.7 };
const gardenReach = 0.53;
// How far from the float a click on the water still means it.
const castReach = 1.7;

interface Parcel {
  section: SeatedSection;
  button: HTMLButtonElement;
  label: HTMLElement;
  residentButton: HTMLButtonElement;
  residentLabel: HTMLElement;
  worksite?: SignBox;
  resident?: { x: number; bottom: number; width: number; height: number };
  residentInView?: boolean;
  lift: number;
  model?: ReturnType<typeof buildResident>;
  age?: Age;
  strength?: number;
  // While they answer the user's own resident.
  glance?: Glance;
}

interface Square {
  key: string;
  group: T.Group;
  // Made for this site alone.
  shapes: T.BufferGeometry[];
  sway: (slot: number, angle: number) => void;
  fishing: boolean;
  flowers: boolean;
}

export interface Stop {
  beside?: string;
  reel?: boolean;
  // In front of a free seat, on it, or got up because somebody else came for it. The same for a place to
  // fish and for the flowers.
  nook?: { kind: Exclude<Nook["kind"], "garden">; is: "free" | "taken" | "left" };
  garden?: { view: GardenView; seed: Seed };
  place: Landmark;
}

interface ViewSize {
  width: number;
  height: number;
  halfWidth: number;
  halfHeight: number;
  minTarget: number;
}

function dispose(square: Square) {
  square.group.removeFromParent();
  for (const shape of square.shapes) shape.dispose();
  square.group.traverse((object) => {
    if (object instanceof T.InstancedMesh) object.dispose();
  });
}

export class OfficeScene {
  private readonly scene = new T.Scene();
  private readonly board = buildNewsBoard();
  private readonly gardenPlants = buildGardenPlants();
  private readonly boardRay = new T.Raycaster();
  private readonly sightline = new T.Vector2();
  private nearBoard = false;
  private readonly renderer: T.WebGLRenderer;
  private readonly camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
  private readonly right = new T.Vector3();
  private readonly heading: number;
  private readonly meadow = buildMeadow();
  private readonly sun = new T.DirectionalLight(0xffe1b1, 2.25);
  private readonly fill = new T.HemisphereLight();
  private readonly sky = new T.Color();
  private readonly haze = new T.Fog(this.sky, 24, 57);
  private readonly light: ForestLight;
  private readonly weather: ForestWeather;
  private readonly rain: ForestRain;
  private season: SeasonSample;
  private frost: number;
  private winter: boolean;
  private readonly water = new T.Color();
  private readonly shallows = new T.Color();
  private readonly glint = new T.Color();
  private dressing = false;
  private dressedRain = 0;
  private lastCreekRain = 0;
  private readonly squares = new Map<number, Square>();
  private readonly parcels = new Map<string, Parcel>();
  private readonly parcelsBySite = new Map<number, Parcel[]>();
  private readonly fishingSites = new Set<number>();
  private readonly departures = new Map<Parcel, { start: number; at: ResidentPosition }>();
  private readonly grove = new Grove(Math.random, ({ x, z }) => Math.hypot(this.self.x - x, this.self.z - z) < room);
  private readonly residents = new T.Group();
  private readonly cast = buildCast();
  private readonly lanterns = buildForestLanterns();
  private readonly wildlife = buildWildlife(this.lanterns.firefly);
  private readonly self = new Wanderer(home);
  private selfModel: ReturnType<typeof buildSelf>;
  private readonly selfSign = document.createElement("span");
  private readonly findCue: FindCue;
  private catchingCycle?: number;
  private spotting?: { kind: Sighting; site: number; side: number };
  private selfAnchor?: { x: number; bottom: number };
  // The flower that the user's own resident bends.
  private bent?: { site: number; stem: number };
  // How long nobody in view looks different, and the forest's time that they were last posed for.
  private napTimer = 0;
  private nap = 0;
  private posed = 0;
  // The view goes with the user's resident until the user moves the map themselves.
  private following = false;
  private sink = 0;
  private panning = false;
  private panned = false;
  private lastHop = 0;
  private stopTimer = 0;
  private readonly reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly loads: LoadWatch;
  private readonly tokens: Watch;
  private readonly point = new T.Vector3();
  private placed = new Set<Parcel>();
  private readonly nearby = new Set<Parcel>();
  private hovered?: HTMLButtonElement;
  private previewPointer = false;
  private readonly preview = document.createElement("span");
  private previewSize?: { width: number; height: number; viewWidth: number; large: boolean };
  private namesKey = "";
  private shortNames = new Map<string, string>();
  private signsDirty = true;
  private signOffer?: Parcel | Nook;
  private signFocus?: Element | null;
  private signSelection?: string;
  private signResident?: HTMLButtonElement;
  private signObstacle?: SignBox;
  private hiddenSigns = 0;
  private readonly residentSizes = new WeakMap<Element, ResizeObserverSize>();
  private readonly signSizes = new ResizeObserver((entries) => {
    for (const { target, borderBoxSize } of entries) {
      if (borderBoxSize[0]) this.residentSizes.set(target, borderBoxSize[0]);
    }
    this.signsDirty = true;
    this.moved();
  });
  private layoutParcels: Parcel[] = [];
  private motionParcels: Parcel[] = [];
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
  private lightCheck = true;
  private lightPending = true;
  private lightTimer = 0;
  private lightAway = false;
  private lastClockCheck = Date.now();
  private wildlifeTimer = 0;
  private wildlifeDue = false;
  private sightings = 0;

  constructor(
    private readonly viewport: HTMLElement,
    private readonly track: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly overlay: HTMLElement,
    private readonly select: (id: string, anchor?: HTMLButtonElement, open?: boolean) => void,
    private readonly fallback: (enabled: boolean) => void,
    private readonly moved: (site?: number) => void,
    private readonly attentionHeight: () => number,
    private alwaysDay: boolean,
    private alwaysClear: boolean,
    private southernSeasons: boolean,
    // Whether the arrow keys and Enter reach the user's resident now, and where they came to a stop.
    private readonly listening: () => boolean,
    private readonly stopped: (stop: Stop) => void,
    private readonly openNews: () => boolean,
    private readonly finds: Pick<ForestFinds, "catch">,
    private readonly discover: (id: Find, announce: boolean) => boolean,
    outfit: Outfit,
    private readonly garden: Garden,
    private readonly gardenStatus: () => void,
    askLoad: () => Promise<Load>,
    askTokens: () => Promise<Record<string, number>>,
  ) {
    const watched = () => this.inView && !document.hidden && document.hasFocus() && !this.reduced && !this.lost &&
      this.motionParcels.some((parcel) => this.works(parcel));
    this.loads = new LoadWatch(askLoad, watched, () => this.wake());
    // An answer holds after a pause too, for what was used is never taken back.
    this.tokens = new Watch(async () => {
      const mark = tokenMark();
      if (recordTokens(await askTokens(), mark)) this.invalidate();
    }, watched, 30_000);
    this.selfModel = buildSelf(outfit);
    this.renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: "low-power" });
    this.findCue = new FindCue(overlay);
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
    const date = new Date();
    this.light = new ForestLight(alwaysDay);
    this.weather = new ForestWeather(alwaysClear, date);
    this.season = seasonAt(date, southernSeasons);
    this.frost = seasonWeight(this.season, "winter");
    this.winter = this.season.current === "winter";
    this.paintSeason();
    this.updateOutdoors();
    this.rain = new ForestRain(this.overlay);
    this.scene.background = this.sky;
    this.scene.fog = this.haze;
    this.paintLight();
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1536, 1536);
    Object.assign(this.sun.shadow.camera, { left: -17, right: 17, top: 13, bottom: -13, far: 44 });
    this.sun.shadow.normalBias = 0.025;
    this.sun.shadow.bias = -0.0003;
    this.scene.add(this.sun, this.sun.target, this.fill, this.meadow.group, this.residents, this.wildlife.group, this.lanterns.group,
      this.selfModel.group, this.cast.group, this.board.group, this.gardenPlants.group);
    this.board.group.rotation.y = this.heading;
    // Everybody stands where they are drawn by then.
    this.scene.onBeforeRender = () => this.cast.gather([this.residents, this.selfModel.group]);
    this.preview.id = "sign-preview";
    this.preview.hidden = true;
    this.preview.ariaHidden = "true";
    this.selfSign.id = "self-sign";
    this.selfSign.hidden = true;
    this.selfSign.ariaHidden = "true";
    overlay.append(this.preview, this.selfSign);
    this.meadow.group.rotation.y = this.residents.rotation.y = this.wildlife.group.rotation.y = this.heading;
    this.lanterns.group.rotation.y = this.selfModel.group.rotation.y = this.heading;
    this.gardenPlants.group.rotation.y = this.heading;
    this.paintGarden();
    new ResizeObserver(() => this.invalidate()).observe(canvas);
    const updateSignFocus = () => queueMicrotask(() => this.moved());
    overlay.addEventListener("focusin", () => { this.previewPointer = false; updateSignFocus(); });
    overlay.addEventListener("focusout", updateSignFocus);
    new IntersectionObserver(([entry]) => {
      this.inView = entry.isIntersecting;
      this.visibilityChanged();
    }).observe(canvas);
    this.reduceMotion.addEventListener("change", () => this.checkMotion());
    // macOS gives a window the focus before it says that the window is seen again. That draws it.
    window.addEventListener("focus", () => {
      if (document.hidden) return;
      this.wakeLight();
      this.invalidate();
    });
    window.addEventListener("blur", () => {
      if (this.stopFrames()) this.dirty = true;
      this.wakeLight();
    });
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
      this.following = false;
      this.invalidate();
      this.moved(this.closestSite());
    });
    viewport.addEventListener("wheel", (event) => {
      // Before the first pixel, so that the view does not pull against the hand.
      if (!event.ctrlKey && this.travel) this.following = false;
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
    this.wake();
    const previous = this.layoutParcels;
    const focused = document.activeElement;
    const names = sections.flatMap(({ room, signName }) => signName ? [] : [room.name]);
    const key = JSON.stringify(names);
    if (key !== this.namesKey) {
      this.namesKey = key;
      this.shortNames = compactNames(names);
    }
    for (const section of sections) {
      const { id } = section.room;
      let parcel = this.parcels.get(id);
      if (!parcel) {
        const button = deskButton(id, (_id, event) => this.select(id, undefined, event.detail === 0));
        button.classList.add("worksite");
        const residentButton = deskButton(id, () => this.select(id, residentButton, true));
        residentButton.classList.add("resident");
        residentButton.tabIndex = -1;
        button.hidden = residentButton.hidden = true;
        this.overlay.append(button, residentButton);
        const label = button.querySelector<HTMLElement>(".desk-label")!;
        const residentLabel = residentButton.querySelector<HTMLElement>(".desk-label")!;
        residentLabel.setAttribute("data-sign-hidden", "");
        this.signSizes.observe(residentLabel, { box: "border-box" });
        for (const target of [button, residentButton]) {
          target.addEventListener("pointerenter", () => this.hoverSign(target));
          target.addEventListener("pointerleave", () => { if (this.hovered === target) this.hoverSign(); });
        }
        parcel = { section, button, label, residentButton, residentLabel, lift: 0 };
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
      const { label } = parcel;
      if (section.desk.waiting && !section.desk.lowered) label.dataset.waiting = describeWait(section.desk.waiting).mark;
      else delete label.dataset.waiting;
      if (section.room.outside) label.dataset.outside = t.outside.mark;
      const short = section.signName ? undefined : this.shortNames.get(section.room.name);
      for (const nameplate of [label, parcel.residentLabel]) {
        if (short) nameplate.dataset.compact = short;
        else delete nameplate.dataset.compact;
      }
    }
    const ids = new Set(sections.map(({ room }) => room.id));
    for (const [id, parcel] of this.parcels) {
      if (ids.has(id)) continue;
      parcel.button.remove();
      parcel.residentButton.remove();
      this.signSizes.unobserve(parcel.residentLabel);
      this.nearby.delete(parcel);
      this.motionParcels = this.motionParcels.filter((one) => one !== parcel);
      if (this.hovered === parcel.residentButton || this.hovered === parcel.button) this.hovered = undefined;
      if ((parcel.section.sessionKey || parcel.section.room.outside) && parcel.model && parcel.residentInView && !this.reduced && !document.hidden) {
        this.departures.set(parcel, { start: performance.now(), at: this.grove.position(id, this.time) });
      } else this.removeModel(parcel);
      this.parcels.delete(id);
    }
    this.grove.update(sections.map(({ room: { id }, slot, desk: { state, resting, waiting, activityUnknown } }) => ({
      id, slot, state: activityUnknown ? "unobserved" : state, resting, waiting: !!waiting,
    })),
      this.time, this.reduced);
    const { led, settled } = this.self;
    const relocated = this.self.settle(new Ground(sections.map(({ slot }) => slot), this.winter, this.grove.fire), this.crowd());
    if (this.reduced) this.self.dodge(this.crowd());
    this.layoutParcels = sections.map(({ room }) => this.parcels.get(room.id)!);
    this.parcelsBySite.clear();
    this.fishingSites.clear();
    for (const parcel of this.layoutParcels) {
      const { site, kind } = parcel.section.slot;
      const at = this.parcelsBySite.get(site);
      if (at) at.push(parcel);
      else this.parcelsBySite.set(site, [parcel]);
      if (kind === "fish") this.fishingSites.add(site);
    }
    if (previous.some((parcel, index) => this.layoutParcels[index] !== parcel)) {
      for (const parcel of this.layoutParcels) this.overlay.append(parcel.button, parcel.residentButton);
      if (focused instanceof HTMLButtonElement && this.overlay.contains(focused)) focused.focus({ preventScroll: true });
    }
    this.requestedOffset = Math.min(this.requestedOffset, this.travel);
    this.meadow.group.position.copy(this.right).multiplyScalar(this.travel / 2);
    if (relocated) {
      this.follow();
      this.panning = false;
      this.arriveAtOnce(settled);
    } else {
      this.invalidate();
      if (this.reduced || led !== this.self.led) this.announceChange(led, settled);
    }
  }

  goTo(id: string, reveal = false) {
    const parcel = this.parcels.get(id);
    if (!parcel) return;
    this.keepInView(id);
    this.sink = 0;
    this.requestedOffset = reveal ? this.offset : parcel.section.slot.origin;
    this.invalidate();
  }

  // A chosen resident may be walking, so the view follows them instead of their worksite.
  keepInView(id: string, resident = false) {
    this.following = false;
    this.focus = this.parcels.has(id) ? { id, resident } : undefined;
    // Without the keyboard nothing else asks for the picture that brings them into view.
    this.invalidate();
  }

  // Brings a resident into view wherever they are, and returns their button.
  find(id: string) {
    this.keepInView(id, true);
    const x = this.focusX;
    if (x === undefined) return undefined;
    this.sink = 0;
    this.requestedOffset = x;
    this.invalidate();
    return this.parcels.get(id)!.residentButton;
  }

  // The user stops all movement here, whatever the system asks for.
  setStill(still: boolean) {
    this.wake();
    this.still = still;
    this.checkMotion();
  }

  tryOn(canvas: HTMLCanvasElement, outfit: Outfit) {
    if (!this.lost) portrait(this.renderer, canvas, outfit);
  }

  wear(outfit: Outfit) {
    const next = buildSelf(outfit);
    next.group.rotation.y = this.heading;
    this.selfModel.group.removeFromParent();
    this.selfModel.dispose();
    this.selfModel = next;
    this.scene.add(next.group);
    this.invalidate();
  }

  setAlwaysDay(alwaysDay: boolean) {
    this.alwaysDay = alwaysDay;
    this.wakeLight();
  }

  setAlwaysClear(alwaysClear: boolean) {
    this.alwaysClear = alwaysClear;
    this.wakeLight();
  }

  setSouthernSeasons(southern: boolean) {
    this.southernSeasons = southern;
    this.wakeLight();
  }

  // Read only while audio is running. A silent window does not inspect workers or project positions.
  soundScene(): ForestSoundScene {
    const now = performance.now();
    const clock = this.reduced ? now / 1000 : forestSoundClock(this.time, this.lastDraw, this.nap, now);
    const workers: SoundWorker[] = [];
    for (const parcel of this.motionParcels) {
      const { model, section: { room: { id }, desk, slot } } = parcel;
      if (!model || !parcel.residentInView || desk.state !== "running" || desk.activityUnknown || desk.resting || desk.waiting || parcel.glance?.share) continue;
      const position = this.grove.position(id, this.time, this.reduced);
      if (position.action !== "work") continue;
      const { x, y } = model.crown.getWorldPosition(this.point).project(this.camera);
      workers.push({ id, kind: slot.kind, index: slot.index, started: this.grove.workStarted(id), face: position.face,
        clock: this.reduced ? clock : this.grove.workClock(id, clock), pan: x * 0.83, level: Math.max(0.19, 0.78 - Math.abs(x) * 0.26 - (y + 1) * 0.18) });
    }
    return {
      season: this.season.current, precipitation: this.weather.colors.rain, night: this.light.colors.lamp,
      clock, steady: this.reduced, workers,
    };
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

  // Where the arrow keys that are down point: x to the right and z towards the user.
  steer(direction: Spot | undefined, key: KeyChange) {
    this.wake();
    if (!direction) {
      const { led } = this.self;
      this.self.steer(undefined);
      if (led && !this.self.led) {
        this.checkNewsApproach(this.listening());
        this.announceStop();
      }
      return;
    }
    if (key === "press") this.follow();
    this.findCue.hide();
    if (!this.reduced) {
      this.self.steer(direction);
      this.requestFrame();
      return;
    }
    const now = performance.now();
    if (key === "release" || (key === "repeat" && now - this.lastHop < hopTime)) return;
    this.lastHop = now;
    const moved = this.self.hop(direction, this.crowd());
    this.arriveAtOnce(undefined, moved);
  }

  // The place on the ground that is seen at this point of the picture.
  walkTo(clientX: number, clientY: number) {
    if (!this.size || this.lost) return;
    this.findCue.hide();
    this.wake();
    const box = this.canvas.getBoundingClientRect();
    const eye = new T.Vector3((clientX - box.left) / box.width * 2 - 1, 1 - (clientY - box.top) / box.height * 2, -1).unproject(this.camera);
    const look = this.camera.getWorldDirection(this.point);
    this.boardRay.set(eye, look);
    if (this.boardRay.intersectObject(this.board.wood, true).length && this.openNews()) {
      this.self.stop();
      return;
    }
    const seat = this.benchAt(eye, look);
    const bed = this.gardenAt(eye, look);
    eye.addScaledVector(look, (forestFloor - eye.y) / look.y);
    const { x, z } = this.selfModel.group.worldToLocal(eye);
    const nook = seat ?? bed ?? this.nookAt({ x, z });
    // Whoever is far away comes in from the side of the view, and nobody waits for them.
    const away = this.self.x - this.offset;
    const edge = this.size.halfWidth + 1;
    if (Math.abs(away) > edge) {
      const side = this.offset + Math.sign(away) * edge;
      this.self.enter({ x: side, z: walkZ(side) });
    }
    if (nook) {
      this.settleAt(nook);
      return;
    }
    this.follow();
    if (!this.reduced) {
      this.self.goTo({ x, z }, this.crowd());
      this.requestFrame();
      return;
    }
    this.self.jump({ x, z }, this.crowd());
    this.arriveAtOnce(undefined, true);
  }

  showNewsPaper(unread: boolean) {
    if (this.board.paper.visible === unread) return;
    this.board.paper.visible = unread;
    this.invalidate();
  }

  private checkNewsApproach(arrived: boolean) {
    const gap = Math.hypot(this.self.x - newsBoard.x, this.self.z - newsBoard.z);
    if (gap > newsBoard.reach + 0.25) this.nearBoard = false;
    // A path to a resident may pass in front of the board. Open on arrival.
    if (arrived && gap < newsBoard.reach && this.self.z > newsBoard.z && !this.nearBoard && this.openNews()) {
      this.nearBoard = true;
    }
  }

  // What Enter does here: talk to the resident beside the user's own, sit down, fish or water the flowers.
  greet() {
    const offer = this.offered();
    if (!offer || "needs" in offer) return undefined;
    // In the middle of a walk they stop for it.
    if (this.self.led) this.self.stop();
    return { id: offer.section.room.id, button: offer.residentButton };
  }

  settleHere() {
    this.wake();
    if (this.reduced && this.self.fishingNook) return this.landSteadyCatch();
    const offer = this.offered();
    if (!offer || !("needs" in offer)) return false;
    this.settleAt(offer);
    return true;
  }

  // The user talks to somebody. If their own resident is beside them, the two look at each other.
  // Answers whether the other one does, for whoever cannot see it.
  meet(id: string) {
    this.part();
    const parcel = this.parcels.get(id);
    if (!parcel || this.lost || this.self.led || !this.motionParcels.includes(parcel)) return false;
    const at = this.grove.position(id, this.time, this.reduced);
    if (Math.hypot(at.x - this.self.x, at.z - this.self.z) > talkReach) return false;
    this.self.turnTo(at, this.reduced);
    // Whoever waits for the user goes on waving.
    const answers = !callsOut(parcel);
    if (answers && parcel.glance) parcel.glance.again();
    else if (answers) {
      parcel.glance = new Glance(this.time);
      this.grove.greet(id, this.time, this.reduced, true);
    }
    this.invalidate();
    return answers;
  }

  // The talk is over.
  part() {
    this.wake();
    this.self.lookAhead(this.reduced);
    if (this.reduced) this.endGlances();
    if (this.self.settled || this.reduced) this.invalidate();
  }

  private endGlances() {
    for (const parcel of this.parcels.values()) this.endGlance(parcel);
  }

  private endGlance(parcel: Parcel) {
    if (!parcel.glance) return;
    parcel.glance = undefined;
    this.grove.greet(parcel.section.room.id, this.time, this.reduced, false);
  }

  private settleAt(nook: Nook) {
    if (nook.key === this.self.fishingNook?.key) {
      if (this.reduced) this.landSteadyCatch();
      return;
    }
    this.findCue.hide();
    this.catchingCycle = undefined;
    if (nook.kind === "garden") {
      if (!this.isFree(nook)) return;
      const action = this.garden.view(nook.bed).action;
      this.checkGarden();
      if (this.garden.view(nook.bed).action !== action) return;
      nook = { ...nook, action };
    }
    this.follow();
    if (!this.reduced) {
      this.self.settleAt(nook, this.crowd());
      this.requestFrame();
      return;
    }
    this.self.settleAtOnce(nook);
    this.arriveAtOnce();
    this.finishGarden();
    if (nook.kind === "garden") this.announceStop();
  }

  private get gardenTime(): GardenTime {
    return { wall: new Date().getTime(), live: performance.now(), rain: this.habitat.rain };
  }

  private paintGarden() {
    return this.gardenPlants.update(gardenBeds.map((_, index) => this.garden.view(index)));
  }

  private checkGarden() {
    const changed = this.garden.check(this.gardenTime);
    this.gardenStatus();
    if (!changed || !this.paintGarden()) return false;
    this.signsDirty = true;
    const offer = !this.self.moving && !this.residentWaiting ? this.offered() : undefined;
    if (offer && "needs" in offer && offer.kind === "garden") this.announceStop();
    else this.moved();
    return this.gardenPlants.group.visible;
  }

  private finishGarden() {
    const nook = this.self.gardenNook;
    if (!nook?.action || (!this.reduced && this.self.gardenClock < (nook.action === "water" ? 1.7 : 0.32))) return;
    const free = this.isFree(nook);
    this.self.stop();
    if (this.reduced) {
      this.self.dodge(this.crowd());
      if (this.size) this.positionSelf(this.size);
    }
    if (!free || document.querySelector("dialog[open]")) return;
    const seed = this.garden.tend(nook.bed, nook.action, this.season.current, this.gardenTime);
    this.gardenStatus();
    this.paintGarden();
    this.signsDirty = true;
    this.dirty = true;
    if (seed && nook.action === "pick") this.recordFind(seed);
  }

  clearedGarden() {
    if (this.self.tending) this.self.stop();
    this.paintGarden();
    this.signsDirty = true;
    this.invalidate();
  }

  // Residents of the sessions choose a seat long before they come. Elsewhere they only pass.
  private isFree(nook: Nook) {
    return nook.kind === "log" ? !this.grove.seatTaken(nook, this.time) : !claimed(nook, this.crowd());
  }

  // The flowers or the water that the user points at.
  private nookAt(spot: Spot) {
    const { ground } = this.self;
    const across = ground.beyondCreek(this.self);
    let closest: Nook | undefined;
    let least = Infinity;
    for (const nook of ground.nooks) {
      const { kind, target, site } = nook;
      const x = site * siteLength + Math.sign(target.x - site * siteLength) * waysideFlowers.x;
      const meant = kind === "water" ? Math.abs(spot.x - x) < 0.6 && spot.z > waysideFlowers.z - 0.75 && spot.z < waysideFlowers.z + 0.4
        : kind === "fish" && ground.isCreek(spot) && Math.hypot(spot.x - target.x, spot.z - target.z) < castReach;
      if (!meant) continue;
      // Of both banks the one they are on.
      const order = Math.hypot(spot.x - target.x, spot.z - target.z) + (ground.beyondCreek(nook) === across ? 0 : castReach);
      if (order >= least || !this.isFree(nook)) continue;
      closest = nook;
      least = order;
    }
    return closest;
  }

  private gardenAt(eye: T.Vector3, look: T.Vector3) {
    const ray = new T.Ray(eye.clone(), look.clone()).applyMatrix4(this.selfModel.group.matrixWorld.clone().invert());
    for (const nook of gardenNooks) {
      const { target: { x, z }, bed } = nook;
      const { stage } = this.garden.view(bed);
      const height = stage === "bloom" ? 0.98 : stage === "bud" ? 0.84 : 0.44;
      const bounds = new T.Box3(new T.Vector3(x - gardenBedSize.x, forestFloor, z - gardenBedSize.z),
        new T.Vector3(x + gardenBedSize.x, forestFloor + height, z + gardenBedSize.z));
      if (ray.intersectsBox(bounds) && this.isFree(nook)) return nook;
    }
  }

  // The free seat closest to where somebody points at a bench.
  private benchAt(eye: T.Vector3, look: T.Vector3) {
    const { group } = this.selfModel;
    const ray = new T.Ray(eye.clone(), look.clone()).applyMatrix4(group.matrixWorld.clone().invert());
    let closest: Nook | undefined;
    let least = Infinity;
    for (const site of new Set(this.self.ground.seats.map(({ site }) => site))) {
      const x = site * siteLength + logBench.x;
      const bench = new T.Box3(new T.Vector3(x - logBench.length / 2, forestFloor, logBench.z - 0.5),
        new T.Vector3(x + logBench.length / 2, forestFloor + 0.9, logBench.z + 0.27));
      const hit = ray.intersectBox(bench, new T.Vector3());
      if (!hit) continue;
      for (const seat of this.self.ground.seats) {
        if (seat.site !== site || Math.abs(seat.x - hit.x) >= least || !this.isFree(seat)) continue;
        closest = seat;
        least = Math.abs(seat.x - hit.x);
      }
    }
    return closest;
  }

  private follow() {
    this.focus = undefined;
    if (!this.following) this.requestedOffset = this.offset;
    this.following = true;
    window.clearTimeout(this.stopTimer);
  }

  private crowd() {
    return this.grove.around(this.self.x, crowdReach, this.time, lookAhead, aheadStep);
  }

  // The closest resident to talk to, or free place to sit, to fish or to water flowers. Whoever does one of
  // these already only talks.
  private offered(): Parcel | Nook | undefined {
    if (this.lost) return undefined;
    const { x, z, face, settled, ground } = this.self;
    let closest: Parcel | Nook | undefined;
    let least = Infinity;
    // Of two that are about as close, the one ahead.
    const orderOf = (at: Spot, gap: number) => gap - 0.4 * Math.cos(Math.atan2(at.x - x, at.z - z) - face);
    for (const nook of settled ? [] : ground.nooks) {
      const { target, kind } = nook;
      const gap = Math.hypot(target.x - x, target.z - z);
      // Start tending from the path's garden edge, clear of the approach from the creek.
      const withinReach = kind === "garden" ? z >= nook.z - 0.29 && Math.hypot(nook.x - x, nook.z - z) <= gardenReach
        : gap <= nookReach[kind] + Math.hypot(target.x - nook.x, target.z - nook.z);
      if (!withinReach || orderOf(target, gap) >= least) continue;
      // Not over the back of the bench, and not from the other bank.
      if (kind === "log" ? z < nook.z : (kind === "fish" || kind === "garden") &&
          ground.beyondCreek(nook) !== ground.beyondCreek({ x, z })) continue;
      if (!this.isFree(nook)) continue;
      closest = nook;
      least = orderOf(target, gap);
    }
    for (const parcel of this.motionParcels) {
      const at = this.grove.position(parcel.section.room.id, this.time, this.reduced);
      const gap = Math.hypot(at.x - x, at.z - z);
      if (gap > talkReach) continue;
      const order = orderOf(at, gap);
      if (order < least || (closest && "needs" in closest && closest.kind === "garden")) {
        closest = parcel;
        least = order;
      }
    }
    return closest;
  }

  private arriveAtOnce(left?: Nook["kind"], approached = false) {
    this.panTo(1);
    this.invalidate();
    this.sinkTo(1);
    this.invalidate();
    this.checkNewsApproach(approached);
    this.announceStop(left, true);
  }

  // Whoever cannot see it has to hear that their place is gone.
  private announceChange(led: boolean, settled: Nook["kind"] | undefined) {
    const left = this.self.settled || this.self.led ? undefined : settled;
    if (left || (led && !this.self.led)) this.announceStop(left);
  }

  private announceStop(left?: Nook["kind"], changedPlace = false) {
    // Whoever pushes against a bench stops without another picture, but may sit down now.
    this.moved();
    window.clearTimeout(this.stopTimer);
    this.stopTimer = window.setTimeout(() => {
      if (this.self.led) return;
      if (this.panned) this.moved(this.closestSite());
      this.panned = false;
      const offer = this.offered();
      const { settled } = this.self;
      const place = this.self.ground.landmark(this.self);
      if (left && left !== "garden" && changedPlace) this.stopped({ nook: { kind: left, is: "left" }, place });
      const view = offer && "needs" in offer && offer.kind === "garden" ? this.garden.view(offer.bed) : undefined;
      this.stopped({
        beside: offer && "section" in offer ? offer.section.room.id : undefined,
        reel: this.reduced && settled === "fish" && !offer,
        nook: left && left !== "garden" && !changedPlace ? { kind: left, is: "left" }
          : settled && settled !== "garden" ? { kind: settled, is: "taken" }
          : offer && "needs" in offer && offer.kind !== "garden" ? { kind: offer.kind, is: "free" } : undefined,
        garden: view && { view, seed: view.seed ?? seedFor(this.season.current) },
        place,
      });
    }, stopTime);
  }

  // Goes a share of the way to where the user's resident is well inside the view. A click is seen
  // already, so the view stays with its goal while they come.
  private panTo(share: number) {
    if (!this.size) return false;
    const { halfWidth } = this.size;
    const { goal, x } = this.self;
    const zone = halfWidth * (goal ? 0.62 : 0.36);
    const wanted = T.MathUtils.clamp(T.MathUtils.clamp(this.offset, (goal?.x ?? x) - zone, (goal?.x ?? x) + zone), 0, this.travel);
    // From far away only the last part of the way is shown.
    const start = T.MathUtils.clamp(this.offset, wanted - 2 * halfWidth, wanted + 2 * halfWidth);
    const next = Math.abs(wanted - start) < 0.01 ? wanted : start + (wanted - start) * share;
    this.requestedOffset = next;
    if (next === this.offset) return false;
    this.panned = true;
    return true;
  }

  // A short window does not show the whole depth of the forest, so the view goes down with them too.
  private sinkTo(share: number) {
    if (!this.size) return false;
    const { x, z } = this.self;
    this.point.set(x, forestFloor, z);
    this.selfModel.group.localToWorld(this.point).applyMatrix4(this.camera.matrixWorldInverse);
    const wanted = Math.max(0, this.sink + 1.1 - this.size.halfHeight - this.point.y);
    const next = Math.abs(wanted - this.sink) < 0.01 ? wanted : this.sink + (wanted - this.sink) * share;
    if (next === this.sink) return false;
    this.sink = next;
    return true;
  }

  private get focusX() {
    const parcel = this.focus && this.parcels.get(this.focus.id);
    if (!parcel) return undefined;
    const { id, resident } = this.focus!;
    const { origin, x } = parcel.section.slot;
    return resident ? this.grove.position(id, this.time, this.reduced).x : origin + x;
  }

  private removeModel(parcel: Parcel) {
    parcel.residentInView = false;
    if (!parcel.model) return;
    const { slot } = parcel.section;
    this.squares.get(slot.site)?.sway(slot.index, 0);
    parcel.model?.group.removeFromParent();
    parcel.model?.dispose();
    parcel.model = undefined;
  }

  private get travel() {
    return this.layoutParcels.at(-1)?.section.slot.origin ?? 0;
  }

  private closestSite() {
    const parcels = this.layoutParcels;
    let first = 0;
    let last = parcels.length;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      if (parcels[middle].section.slot.origin < this.offset) first = middle + 1;
      else last = middle;
    }
    const before = parcels[first - 1]?.section.slot;
    const after = parcels[first]?.section.slot;
    if (!before) return after?.site;
    if (!after || this.offset - before.origin <= after.origin - this.offset) return before.site;
    return after.site;
  }

  private invalidate() {
    if (this.lost) return;
    this.dirty = true;
    // The latest state can arrive while the window is covered. Lay it out when the window returns.
    if (document.hidden) return;
    this.size = this.layout();
    this.renderer.shadowMap.needsUpdate = true;
    this.requestFrame();
  }

  // Reading the preference during a frame can swallow its change event, so frames check it too.
  private checkMotion() {
    const reduced = this.reduceMotion.matches || this.still;
    if (reduced === this.reduced) return;
    this.reduced = reduced;
    this.endGlances();
    const { led, settled } = this.self;
    if (reduced) {
      this.rain.stop();
      this.grove.settle(this.time);
      this.self.dodge(this.crowd());
      this.finishGarden();
    }
    this.wakeLight();
    this.invalidate();
    if (reduced) this.announceChange(led, settled);
  }

  private stopFrames() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.lastDraw = undefined;
    this.stopNap();
    window.clearTimeout(this.lightTimer);
    this.rain.stop();
    this.findCue.hide();
    return this.stopWildlife();
  }

  private visibilityChanged() {
    if (document.hidden || !this.inView) {
      this.stopFrames();
      this.lightAway = true;
    } else {
      this.wakeLight();
      this.invalidate();
    }
  }

  private wakeLight() {
    window.clearTimeout(this.lightTimer);
    this.lightPending = this.lightCheck = true;
    this.requestFrame();
  }

  private paintSeason() {
    this.canvas.dataset.season = this.season.current;
    this.meadow.season(this.season);
    colorScenery(this.season);
  }

  private updateSeason(date: Date) {
    const next = seasonAt(date, this.southernSeasons);
    if (sameSeason(next, this.season)) return false;
    const winter = next.current === "winter";
    if (this.winter !== winter) this.stopWildlife();
    this.winter = winter;
    this.season = next;
    this.frost = seasonWeight(next, "winter");
    this.paintSeason();
    return true;
  }

  private updateOutdoors() {
    this.grove.setOutdoors(this.winter, this.light.colors.lamp > 0.31, !this.winter && this.weather.raining, this.time);
  }

  private paintLight(updateShadows = true) {
    const { sky, fill, ground, sun, water, bank, glint, fillStrength, sunStrength, lamp, direction,
      reflection, shadow, hazeNear, hazeFar } = this.light.colors;
    const { rain: shower, wet: moisture } = this.weather.colors;
    const rain = this.winter ? 0 : shower;
    const wet = this.winter ? 0 : moisture;
    const clouds = this.winter ? shower * 0.62 : rain;
    this.sky.copy(sky).lerp(frostSky, this.frost * (1 - lamp) * 0.72)
      .lerp(this.winter ? frostSky : rainSky, clouds * (1 - lamp) * 0.75).lerp(rainNight, clouds * lamp * 0.76);
    this.haze.color.copy(this.sky);
    this.haze.near = hazeNear - clouds * 9;
    this.haze.far = hazeFar - clouds * 11;
    this.fill.color.copy(fill).lerp(rainFill, clouds * 0.73);
    this.fill.groundColor.copy(ground).lerp(frostGlow, this.frost * 0.45).lerp(dampGround, wet * 0.60);
    this.fill.intensity = fillStrength;
    this.sun.color.copy(sun);
    this.sun.intensity = sunStrength * (1 - clouds * 0.43);
    this.sun.shadow.intensity = shadow * (1 - clouds * 0.45);
    this.sun.position.copy(direction).add(this.sun.target.position);
    colorCreek(this.water.copy(water).lerp(frostWater, this.frost * (1 - lamp) * 0.7).lerp(rainWater, wet * 0.72),
      this.shallows.copy(bank).lerp(rainShallows, wet * 0.68),
      this.glint.copy(glint).lerp(rainGlint, rain * 0.42), reflection + rain * 0.17);
    this.meadow.wet(wet);
    lightLantern(lamp);
    this.lanterns.light(lamp);
    colorResidentLight(lamp);
    this.overlay.toggleAttribute("data-lanterns", lamp > 0.15);
    if (updateShadows) this.renderer.shadowMap.needsUpdate = true;
  }

  private updateLight(now: number) {
    if (!this.lightPending) return false;
    this.lightPending = false;
    // Behind another app the light follows the clock in single pictures, two a minute at most. Whoever
    // comes back to the window finds the right light in the first picture.
    const focused = document.hasFocus();
    const steady = this.reduced || !focused || this.lightAway;
    let seasonChanged = false;
    let gardenChanged = false;
    if (this.lightCheck) {
      this.lastClockCheck = Date.now();
      const date = new Date();
      this.light.retarget(now, this.alwaysDay);
      this.weather.retarget(now, this.alwaysClear, date);
      seasonChanged = this.updateSeason(date);
      gardenChanged = this.checkGarden();
    }
    const daylightChanged = this.light.advance(now, steady);
    const weatherChanged = this.weather.advance(now, steady);
    const fire = this.grove.fire;
    this.updateOutdoors();
    if (seasonChanged || fire !== this.grove.fire) {
      if (this.reduced) this.grove.settle(this.time);
      const { led, settled } = this.self;
      const slots = this.layoutParcels.map(({ section }) => section.slot);
      this.self.settle(new Ground(slots, this.winter, this.grove.fire), this.crowd());
      if (this.reduced) this.self.dodge(this.crowd());
      this.announceChange(led, settled);
      this.size = this.layout();
      this.dirty = true;
      this.renderer.shadowMap.needsUpdate = true;
    }
    if (daylightChanged || weatherChanged || seasonChanged) this.paintLight(daylightChanged || seasonChanged);
    const changed = daylightChanged || weatherChanged || seasonChanged || gardenChanged;
    const fading = this.light.fading || this.weather.fading;
    this.lightTimer = window.setTimeout(() => {
      this.lightPending = true;
      this.lightCheck = !fading;
      this.requestFrame();
    }, fading ? 100 : focused ? 15_000 : 30_000);
    return changed;
  }

  private stopWildlife() {
    if (this.wildlifeTimer) window.clearTimeout(this.wildlifeTimer);
    this.wildlifeTimer = 0;
    this.wildlifeDue = false;
    this.spotting = undefined;
    return this.wildlife.stop();
  }

  private get habitat() {
    return { season: this.season.current, night: this.light.colors.lamp >= 0.8, rain: !this.winter && this.weather.raining };
  }

  private get residentWaiting() {
    return this.motionParcels.some(callsOut);
  }

  private recordFind(id: Find) {
    const waiting = this.residentWaiting;
    if (!this.discover(id, !waiting) || waiting || !this.selfAnchor || !this.size || document.querySelector("dialog[open]")) return;
    const { x, bottom } = this.selfAnchor;
    this.findCue.show(id, x, bottom, this.size.width, this.reduced);
  }

  private landSteadyCatch() {
    if (!this.inView || document.hidden || !this.selfAnchor) return false;
    this.recordFind(this.finds.catch(this.habitat));
    return true;
  }

  private liftedCatch() {
    const clock = this.self.fishingClock;
    if (clock === undefined) this.catchingCycle = undefined;
    if (clock === undefined || !this.selfAnchor || this.reduced) return;
    const cycle = fishingCatchCycle(clock);
    if (cycle === undefined || this.catchingCycle === cycle) return;
    this.catchingCycle = cycle;
    return this.finds.catch(this.habitat);
  }

  private encounter(focused: boolean) {
    const kind = focused && this.selfAnchor ? wildlifeAt(this.habitat) : undefined;
    if (kind) {
      // The common plot has both flower beds and the far trail before any project is added.
      const site = Math.round(this.self.x / siteLength);
      const side = this.self.x < site * siteLength ? -1 : 1;
      const square = this.squares.get(site);
      if (square && (kind === "firefly" ? site === 0 : square.flowers || site === 0)) {
        const habitat = wildlifeHabitat(kind, site, side);
        const gap = Math.hypot(habitat.x - this.self.x, habitat.z - this.self.z);
        if (gap <= 1.2) {
          if (this.spotting?.kind === kind && this.spotting.site === site && this.spotting.side === side) return {};
          const world = this.wildlife.group.localToWorld(this.point.set(habitat.x, habitat.y, habitat.z));
          world.project(this.camera);
          if (Math.abs(world.x) < 0.95 && Math.abs(world.y) < 0.95 && Math.abs(world.z) < 1) {
            square.group.updateWorldMatrix(true, true);
            this.boardRay.setFromCamera(this.sightline.set(world.x, world.y), this.camera);
            const distance = world.unproject(this.camera).distanceTo(this.boardRay.ray.origin);
            this.boardRay.far = distance - 0.035;
            // A sighting can happen beside the player. Their alternate poses also remain in the model while hidden.
            const covered = this.boardRay.intersectObjects([square.group, this.board.group, this.residents], true).length > 0;
            this.boardRay.far = Infinity;
            if (!covered) {
              this.stopWildlife();
              this.wildlife.perch(kind, habitat);
              this.spotting = { kind, site, side };
              return { changed: true, kind };
            }
          }
        }
      }
    }
    return { changed: this.spotting ? this.stopWildlife() : false };
  }

  private updateWildlife(now: number, halfWidth: number, allowed: boolean) {
    if (!allowed) return this.stopWildlife();
    const index = Math.round(this.offset / siteLength);
    if (this.wildlifeDue) {
      this.wildlifeDue = false;
      const square = this.squares.get(index);
      if (square) {
        const lamp = this.light.colors.lamp;
        const sighting = this.sightings++;
        const kind = !this.winter && lamp > 0.77 && sighting % 3 === 1 ? "firefly"
          : !this.winter && lamp < 0.5 && square.flowers && sighting % 2 === 0 ? "butterfly" : "ripple";
        this.wildlife.start(kind, now, index, square.fishing);
      }
    }
    const changed = this.wildlife.update(now, this.offset - halfWidth, this.offset + halfWidth);
    if (!this.wildlife.active && !this.wildlifeTimer) {
      this.wildlifeTimer = window.setTimeout(() => {
        this.wildlifeTimer = 0;
        this.wildlifeDue = true;
        this.requestFrame();
      }, this.sightings ? 14_000 + this.sightings % 4 * 1700 : 7000);
    }
    return changed;
  }

  private requestFrame() {
    if (!this.frame && !this.held && this.size && this.inView && !document.hidden && !this.lost) {
      this.frame = requestAnimationFrame(this.render);
    }
  }

  private layout() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || height === 0) return undefined;
    // A new caller takes a strip at the top without zooming or moving the seats sideways.
    const framingHeight = height + this.attentionHeight();
    const aspect = width / framingHeight;
    const hasFishing = this.fishingSites.size > 0;
    const minHalfHeight = T.MathUtils.lerp(hasFishing ? 5 : 3.3, 6.75, T.MathUtils.smoothstep(framingHeight, 135, 285));
    const halfHeight = Math.max(minHalfHeight, 10.4 / aspect);
    const halfWidth = halfHeight * aspect;
    const croppedHeight = halfHeight * height / framingHeight;
    const reach = Math.max(0, halfWidth - 2.1);
    const focusX = this.following && !this.self.moving && !this.panning ? this.self.x : this.focusX;
    const preferred = focusX === undefined ? this.requestedOffset
      : T.MathUtils.clamp(this.requestedOffset, focusX - reach, focusX + reach);
    this.offset = T.MathUtils.clamp(preferred, 0, this.travel);
    const minTarget = height < 200 ? 24 : 30;
    this.meadow.resize(this.travel + Math.max(44, 2 * halfWidth + 4),
      Math.max(36, halfHeight * 3.2 + 4), this.travel / 2);
    this.pixelsPerUnit = framingHeight / (2 * halfHeight);
    this.track.style.width = `${width + Math.ceil(this.travel * this.pixelsPerUnit)}px`;
    const left = Math.round(this.offset * this.pixelsPerUnit);
    if (Math.abs(this.viewport.scrollLeft - left) >= 1) this.viewport.scrollLeft = left;
    this.appliedScroll = this.viewport.scrollLeft;
    Object.assign(this.camera, { left: -halfWidth, right: halfWidth, top: croppedHeight, bottom: -croppedHeight });
    const shift = this.right.clone().multiplyScalar(this.offset);
    this.camera.position.copy(initialCamera).add(shift);
    // Short windows keep both rows of a worksite and the bank in view.
    this.camera.position.addScaledVector(
      this.point.setFromMatrixColumn(this.camera.matrixWorld, 1), Math.max(0, 6.75 - halfHeight) * 0.9 - this.sink,
    );
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.sun.position.copy(this.light.colors.direction).add(shift);
    this.sun.target.position.copy(shift);
    this.sun.target.updateMatrixWorld();

    const firstVisible = Math.ceil((this.offset - halfWidth - halfSiteBounds) / siteLength);
    const lastVisible = Math.floor((this.offset + halfWidth + halfSiteBounds) / siteLength);
    this.gardenPlants.group.visible = this.offset - halfWidth < gardenBeds.at(-1)!.x + 1;
    const placed = new Set(this.localParcels(firstVisible, lastVisible));
    this.signsDirty = true;
    for (const parcel of this.placed) {
      if (placed.has(parcel)) continue;
      parcel.button.hidden = true;
      parcel.worksite = undefined;
    }
    this.placed = placed;
    for (const [index, square] of this.squares) {
      if (index >= firstVisible && index <= lastVisible) continue;
      dispose(square);
      this.squares.delete(index);
    }

    const size = { width, height, halfWidth, halfHeight: croppedHeight, minTarget };
    const reachForMotion = halfWidth + 3 + residentReach;
    const candidates = this.localParcels(Math.ceil((this.offset - reachForMotion) / siteLength),
      Math.floor((this.offset + reachForMotion) / siteLength));
    const stillNear = new Set(candidates);
    for (const parcel of this.motionParcels) {
      if (stillNear.has(parcel)) continue;
      this.removeModel(parcel);
      this.hideResident(parcel);
    }
    this.motionParcels = candidates;
    const { fishingSites } = this;
    for (let index = firstVisible; index <= lastVisible; index++) {
      const parcels = this.parcelsBySite.get(index) ?? [];
      // Foreground canopies reach across the seams, including the one beside the bridge.
      const key = JSON.stringify([
        this.season.from, this.season.to, this.season.mix, index === 0 && this.grove.fire,
        fishingSites.has(index - 1), fishingSites.has(index + 1),
        parcels.map(({ section: { room, slot } }) => [room.id, slot.seat, slot.kind]),
      ]);
      let square = this.squares.get(index);
      if (square?.key !== key) {
        if (square) dispose(square);
        square = this.buildSquare(index, key, parcels, fishingSites);
        this.squares.set(index, square);
      }

      for (const parcel of parcels) {
        const { slot, desk: { resting } } = parcel.section;
        const position = signPosition(slot, height, resting);
        this.placeWorksite(parcel, square.group.localToWorld(this.point.set(...position)).project(this.camera), size);
      }
    }
    this.size = size;
    this.positionSelf(size);
    this.positionResidents(size);
    return size;
  }

  private localParcels(first: number, last: number) {
    const parcels: Parcel[] = [];
    for (let site = first; site <= last; site++) {
      const at = this.parcelsBySite.get(site);
      if (at) parcels.push(...at);
    }
    return parcels;
  }

  private buildSquare(index: number, key: string, parcels: Parcel[], fishingSites: ReadonlySet<number>): Square {
    const distance = index * siteLength;
    const start = distance - siteLength / 2;
    const end = distance + siteLength / 2;
    const group = new T.Group();
    const scenery = new T.Group();
    const fishing = parcels[0]?.section.slot.kind === "fish";
    const paths = buildForestPaths(group, distance, start, end, fishing, this.frost);
    if (index === 0) {
      buildCommons(scenery, this.season, this.grove.fire);
      buildGardenBeds(scenery, this.winter);
    }
    const plants = parcels.length ? buildWorkArea(scenery, parcels.map(({ section }) => section.slot), this.season.current) : new Map<T.Group, number>();
    if (index === 0 || parcels.length) {
      buildLogBench(scenery);
      buildWaysideFlowers(scenery, index, plants, this.season);
    }
    if (parcels.length) {
      buildTreeBench(scenery, index, this.season);
    }
    buildForestEdge(scenery, distance, start, end, parcels.length > 0, fishingSites, this.season);
    decorateCreek(scenery, distance, start, end, fishing, this.season);
    trailPebbles(scenery, distance, start, end, this.season);
    const batch = batchStatic(scenery, plants);
    group.add(batch.group);
    group.position.copy(this.right).multiplyScalar(distance);
    group.rotation.y = this.heading;
    this.scene.add(group);
    return { key, group, shapes: [...paths, ...batch.shapes], sway: batch.sway, fishing, flowers: parcels.length > 0 };
  }

  private placeWorksite(parcel: Parcel, point: T.Vector3, size: { width: number; height: number }) {
    const { button } = parcel;
    const x = (point.x + 1) * size.width / 2;
    const y = (1 - point.y) * size.height / 2;
    button.hidden = x < 0 || x > size.width || y < 0 || y > size.height;
    parcel.worksite = undefined;
    if (button.hidden) return;
    button.style.setProperty("--worksite-label-width", `${this.pixelsPerUnit * 3.85}px`);
    const halfWidth = button.offsetWidth / 2;
    const height = button.offsetHeight;
    const left = T.MathUtils.clamp(x, halfWidth + 3, size.width - halfWidth - 3);
    const anchor = signByFeet(parcel.section.slot, size.height, parcel.section.desk.resting) ? y + height + 5 : y;
    const bottom = T.MathUtils.clamp(anchor, height + 3, size.height - 3);
    parcel.worksite = { left: left - halfWidth, top: bottom - height, right: left + halfWidth, bottom };
    if (bottom - height - parcel.lift < 3 || bottom - parcel.lift > size.height - 3) parcel.lift = 0;
    button.style.left = `${left}px`;
    this.liftSign(parcel, parcel.lift);
  }

  private liftSign(parcel: Parcel, lift: number) {
    parcel.lift = lift;
    parcel.button.style.top = `${parcel.worksite!.bottom - lift}px`;
    parcel.button.style.setProperty("--sign-lift", `${Math.abs(lift)}px`);
    parcel.button.toggleAttribute("data-sign-lowered", lift < 0);
  }

  private hoverSign(button?: HTMLButtonElement) {
    this.hovered = button;
    this.previewPointer = !!button;
    this.signsDirty = true;
    this.moved();
  }

  private previewName(parcel: Parcel | undefined, box: SignBox | undefined, reserved: SignBox[]) {
    if (!parcel || !box || !this.size) { this.preview.hidden = true; return; }
    const { name } = parcel.section.room;
    const viewWidth = this.size.width;
    const large = document.documentElement.hasAttribute("data-large-text");
    this.preview.hidden = false;
    if (this.preview.textContent !== name || this.previewSize?.viewWidth !== viewWidth || this.previewSize.large !== large) {
      this.preview.textContent = name;
      this.previewSize = { width: this.preview.offsetWidth, height: this.preview.offsetHeight, viewWidth, large };
    }
    const { width, height } = this.previewSize;
    const area = namePreviewBox(box, width, height, this.size, reserved);
    this.preview.hidden = !area;
    if (area) this.preview.style.transform = `translate(${area.left}px, ${area.top}px)`;
    return area;
  }

  arrangeSigns(selected: string | undefined, resident: HTMLButtonElement | undefined, bubble?: SignBox) {
    if (!this.size || this.lost) return 0;
    const focus = document.activeElement;
    const old = this.signObstacle;
    // Somebody may come near or leave while the user's resident stands.
    const offer = this.listening() && !this.self.led ? this.offered() : undefined;
    if (!this.signsDirty && offer === this.signOffer && focus === this.signFocus && selected === this.signSelection && resident === this.signResident &&
        bubble?.left === old?.left && bubble?.top === old?.top && bubble?.right === old?.right && bubble?.bottom === old?.bottom) return this.hiddenSigns;
    this.signsDirty = false;
    this.signOffer = offer;
    this.signFocus = focus;
    this.signSelection = selected;
    this.signResident = resident;
    this.signObstacle = bubble;
    const candidates: { parcel: Parcel; node: HTMLElement; box: SignBox; priority: number; lift: number; canLift: boolean;
      shown: boolean; below?: boolean }[] = [];
    for (const parcel of this.placed) {
      const { worksite: box, button, residentButton, section: { room: { id }, desk: { waiting, resting }, slot }, lift } = parcel;
      if (!box) continue;
      const priority = id === selected || button === focus || residentButton === focus ? 4
        : id === this.focus?.id || button === this.hovered ? 3 : waiting ? 2 : 0;
      candidates.push({ parcel, node: button, box, priority, lift, canLift: true,
        shown: !button.hasAttribute("data-sign-hidden"), below: signByFeet(slot, this.size.height, resting) });
    }
    for (const parcel of this.nearby) {
      const { residentButton: button, residentLabel: node, resident: anchor } = parcel;
      const waits = !!button.dataset.waiting && (!parcel.worksite || button.hasAttribute("data-outing"));
      if (!anchor || button === resident || !(button === focus || waits || button === this.hovered || button.hasAttribute("data-outing"))) {
        node.toggleAttribute("data-sign-hidden", true);
        continue;
      }
      const { x, bottom } = anchor;
      const size = this.residentSizes.get(node);
      const half = (size?.inlineSize || node.offsetWidth) / 2;
      const box = { left: x - half, top: bottom, right: x + half, bottom: bottom + (size?.blockSize || node.offsetHeight) };
      const priority = button === focus ? 4 : waits ? 3 : 0;
      candidates.push({ parcel, node, box, priority, lift: 0, canLift: false, shown: !node.hasAttribute("data-sign-hidden") });
    }
    const pointed = candidates.find(({ parcel, node }) => this.hovered === node ||
      (node === parcel.residentLabel && this.hovered === parcel.residentButton));
    const focused = candidates.find(({ parcel, node }) => focus === node ||
      (node === parcel.residentLabel && focus === parcel.residentButton));
    const target = this.previewPointer ? pointed ?? focused : focused ?? pointed;
    const currentBox = ({ box, lift }: { box: SignBox; lift: number }) => ({
      ...box, top: box.top - lift, bottom: box.bottom - lift,
    });
    const reserved = bubble ? [bubble] : [];
    if (focused && focused !== target) reserved.push(currentBox(focused));
    const preview = this.previewName(target?.parcel, target && currentBox(target), reserved);
    // The player's name takes precedence over ordinary worksite labels.
    const self = this.measureSelfSign();
    const fit = fitSigns<Omit<typeof candidates[number], "parcel">>(self ? [...candidates, self] : candidates, this.size, bubble, preview);
    this.selfSign.toggleAttribute("data-sign-hidden", !self || !fit.has(self));
    let hidden = 0;
    for (const sign of candidates) {
      const lift = fit.get(sign);
      sign.node.toggleAttribute("data-sign-hidden", lift === undefined);
      if (lift === undefined) hidden++;
      else if (sign.canLift && lift !== sign.parcel.lift) this.liftSign(sign.parcel, lift);
    }
    return this.hiddenSigns = hidden;
  }

  // For the bubble: where the forest is, the user's own resident and, if asked for, another one. All of them
  // as tall as they stand and as wide as they lean, so that the bubble does not follow every nod.
  people(id?: string) {
    const { size, self, selfAnchor } = this;
    if (!size || this.lost) return undefined;
    const box = ({ x, y, z }: { x: number; y: number; z: number }, crown: number, half: number, below = 0): SignBox => {
      const [head, feet] = [crown, 0].map((height) =>
        this.selfModel.group.localToWorld(this.point.set(x, forestFloor + y + height, z)).project(this.camera).y);
      const middle = (this.point.x + 1) * size.width / 2;
      const reach = half * this.pixelsPerUnit;
      return { left: middle - reach, right: middle + reach, top: (1 - head) * size.height / 2, bottom: (1 - feet) * size.height / 2 + below };
    };
    let resident: SignBox | undefined;
    if (id !== undefined) {
      const position = this.grove.position(id, this.time, this.reduced);
      const { section: { slot: { kind, seat } }, strength = 0 } = this.parcels.get(id)!;
      const k = muscle(strength);
      resident = box(position, 1.98 + 0.23 * k, 0.62 + 0.14 * k);
      if (position.action === "work" && hasToolLoop(workRole(kind, seat))) {
        // Leave room on the side they bend into throughout the work, without following each bend.
        const lean = Math.sin(position.face) * 0.82 * this.pixelsPerUnit;
        resident.left += Math.min(0, lean);
        resident.right += Math.max(0, lean);
      }
    }
    return {
      origin: -this.offset * this.pixelsPerUnit,
      scale: `${size.height} ${this.pixelsPerUnit}`,
      self: selfAnchor && box(self.position(), 2.15, 0.62, 6),
      resident,
    };
  }

  private measureSelfSign() {
    const { selfAnchor: anchor, selfSign: node } = this;
    if (!anchor) return undefined;
    const { signOffer: offer } = this;
    const name = offer && "section" in offer ? offer.section.room.name : undefined;
    const text = name ? t.talkTo(this.shortNames.get(name) ?? name) : offer && "needs" in offer
      ? offer.kind === "garden" ? this.gardenPrompt(offer.bed) : t.nooks[offer.kind].begin
      : this.reduced && this.self.fishingNook && this.listening() ? t.notebookReel : t.self;
    if (node.textContent !== text) node.textContent = text;
    const identity = text === t.self ? "" : t.self;
    if (node.dataset.self !== identity) node.dataset.self = identity;
    node.toggleAttribute("data-talk", !!offer && (!("needs" in offer) || offer.kind !== "garden"));
    node.toggleAttribute("data-garden", !!offer && "needs" in offer && offer.kind === "garden");
    const half = node.offsetWidth / 2;
    const { x, bottom } = anchor;
    return {
      node, box: { left: x - half, top: bottom, right: x + half, bottom: bottom + node.offsetHeight },
      priority: name ? 4 : 1, lift: 0, canLift: false, shown: !node.hasAttribute("data-sign-hidden"),
    };
  }

  private gardenPrompt(bed: number) {
    const { action, stage } = this.garden.view(bed);
    return action === "plant" || action === "pick" ? t.garden[action] : t.garden[action](t.garden.stage[stage]);
  }

  private positionSelf({ width, height, halfWidth }: ViewSize) {
    const { selfModel: model, self, selfSign } = this;
    model.group.visible = Math.abs(self.x - this.offset) < halfWidth + 2;
    model.mark.visible = !!self.goal && !this.reduced;
    if (self.goal) model.mark.position.set(self.goal.x, forestFloor + 0.03, self.goal.z);
    if (model.group.visible) {
      const position = self.position();
      const layers = this.winter ? "winter" : this.weather.colors.rain >= 0.2 ? "rain" : "outfit";
      this.bendFlower(position.pastime?.nook, model.pose(position, this.reduced, layers));
    }
    model.group.updateMatrixWorld();
    const feet = model.feet.getWorldPosition(this.point).project(this.camera);
    const x = (feet.x + 1) * width / 2;
    const bottom = (1 - feet.y) * height / 2 + 8;
    selfSign.hidden = x < 0 || x > width || bottom < 0 || bottom > height;
    const old = this.selfAnchor;
    this.selfAnchor = selfSign.hidden ? undefined : { x, bottom };
    if (!this.selfAnchor) return;
    selfSign.style.transform = `translate3d(${x}px, ${bottom}px, 0) translateX(-50%)`;
    if (!old || Math.abs(old.x - x) >= 0.5 || Math.abs(old.bottom - bottom) >= 0.5) this.signsDirty = true;
  }

  private bendFlower(nook: Nook | undefined, angle: number) {
    const stem = nook?.kind === "water" ? { site: nook.site, stem: waysideStem(nook.target.x - nook.site * siteLength) } : undefined;
    if (this.bent && (this.bent.site !== stem?.site || this.bent.stem !== stem.stem)) this.squares.get(this.bent.site)?.sway(this.bent.stem, 0);
    this.bent = stem;
    if (stem) this.squares.get(stem.site)?.sway(stem.stem, angle);
  }

  // Only residents near the view have a model. Walkers come and go without a new layout.
  private positionResidents({ width, height, halfWidth, minTarget }: ViewSize, time = this.time) {
    const steady = this.reduced;
    const rain = this.winter ? 0 : this.weather.colors.rain;
    const dressTime = rain || this.dressing || this.dressedRain ? performance.now() : 0;
    const dressSteady = steady || this.lightAway || (dressTime > 0 && !document.hasFocus());
    this.dressing = false;
    this.dressedRain = rain;
    this.posed = time;
    for (const parcel of this.motionParcels) {
      const { residentButton: button, section: { room: { id, outside }, desk: { state, resting, waiting, activityUnknown }, slot } } = parcel;
      const position = this.grove.position(id, time, steady);
      if (Math.abs(position.x - this.offset) > halfWidth + 3) {
        this.removeModel(parcel);
        this.hideResident(parcel);
        continue;
      }
      const look = lookOf(parcel.section, Date.now());
      if (!parcel.model) {
        parcel.model = buildResident(slot, look);
        this.residents.add(parcel.model.group);
      }
      const { model } = parcel;
      if (model.wear(look)) this.renderer.shadowMap.needsUpdate = true;
      if (parcel.age !== look.age) button.dataset.age = String(parcel.age = look.age);
      if (parcel.strength !== look.strength) button.dataset.strength = String(parcel.strength = look.strength);
      const calls = callsOut(parcel);
      this.lookAtSelf(parcel, position);
      const worked = position.action === "work" && !steady ? this.grove.workClock(id, time) : time;
      const sway = model.pose(position, worked, this.grove.workStarted(id), steady || resting || activityUnknown || state !== "running", calls,
        parcel.glance, time);
      if (model.dress(position, rain, this.winter, resting, !!waiting, dressTime, dressSteady)) this.dressing = true;
      this.squares.get(slot.site)?.sway(slot.index, sway);
      // Whoever runs outside stays with the sign of their worksite.
      const outing = !outside && position.action !== "work" && position.action !== "wave" && !position.greeting;
      const seated = resting && (position.action === "rest" || (position.recline ?? 0) > 0.5);
      const showOuting = outing && !seated;
      const mark = calls ? describeWait(waiting!).mark : undefined;
      if (showOuting !== button.hasAttribute("data-outing") || mark !== button.dataset.waiting) {
        this.signsDirty = true;
        button.toggleAttribute("data-outing", showOuting);
        this.residentSizes.delete(parcel.residentLabel);
        if (mark) {
          button.dataset.waiting = mark;
          parcel.residentLabel.dataset.waiting = mark;
        } else {
          delete button.dataset.waiting;
          delete parcel.residentLabel.dataset.waiting;
        }
      }
      button.toggleAttribute("data-log-seat", seated);
      // The worksite already represents an on-duty resident in the tab order.
      if (button.tabIndex !== (outing ? 0 : -1)) button.tabIndex = outing ? 0 : -1;
      const crown = model.crown.getWorldPosition(this.point).project(this.camera);
      const x = (crown.x + 1) * width / 2;
      const y = (1 - crown.y) * height / 2;
      const feet = model.feet.getWorldPosition(this.point).project(this.camera);
      const bottom = (1 - feet.y) * height / 2;
      const targetWidth = Math.max(minTarget, (seated ? 0.88 : 1.02) * (1 + 0.24 * muscle(parcel.strength ?? 0)) * this.pixelsPerUnit);
      const targetHeight = Math.min(height, Math.max(minTarget, bottom - y));
      // A visible sliver can still raise a hand, even when its full click target must be hidden.
      parcel.residentInView = x >= -targetWidth / 2 && x <= width + targetWidth / 2 && bottom >= 0 && y <= height;
      if (x < targetWidth / 2 || x > width - targetWidth / 2 || y < 0 || y > height - 12) {
        this.hideResident(parcel);
        continue;
      }
      if (button.hidden) {
        this.signsDirty = true;
        this.nearby.add(parcel);
        button.hidden = false;
      }
      // An oversize invisible hit box has no bearing on the stationary worksite sign.
      const foot = Math.min(y, height - targetHeight) + targetHeight;
      const old = parcel.resident;
      // Nobody sees the hit box, so it does not follow every nod. That would lay out the page for each picture.
      const fits = old && Math.abs(targetWidth - old.width) < 2 && Math.abs(targetHeight - old.height) < 2;
      if (fits && Math.abs(x - old.x) < 0.5 && Math.abs(foot - old.bottom) < 0.5) continue;
      const box = fits ? old : { width: targetWidth, height: targetHeight };
      parcel.resident = { x, bottom: foot, width: box.width, height: box.height };
      if (!fits) {
        button.style.width = `${targetWidth}px`;
        button.style.height = `${targetHeight}px`;
      }
      button.style.transform = `translate3d(${x}px, ${foot - box.height}px, 0) translateX(-50%)`;
      button.style.zIndex = String(Math.round(1000 * (1 - feet.z)));
      if (showOuting || mark || button === this.hovered || button === this.signFocus) this.signsDirty = true;
    }
    this.moved();
  }

  private lookAtSelf(parcel: Parcel, { x, z, face, action, crouch, recline }: ResidentPosition) {
    const { glance } = parcel;
    if (!glance) return;
    const toward = Math.atan2(this.self.x - x, this.self.z - z);
    const free = action === "stand" && !crouch && !recline;
    if (callsOut(parcel)) this.endGlance(parcel);
    else if (this.reduced) glance.hold(face, toward, free);
    else if (!glance.advance(this.time, face, toward, free)) this.endGlance(parcel);
  }

  private hideResident(parcel: Parcel) {
    if (parcel.residentButton.hidden) return;
    parcel.residentButton.hidden = true;
    parcel.resident = undefined;
    this.nearby.delete(parcel);
    this.signsDirty = true;
  }

  private moveDepartures(now: number) {
    for (const [parcel, { start, at }] of this.departures) {
      const model = parcel.model!;
      const age = (now - start) / 1000;
      if (this.reduced || age >= 1.15 || Math.abs(at.x - this.offset) > this.size!.halfWidth + 2) {
        this.removeModel(parcel);
        this.departures.delete(parcel);
        continue;
      }
      const direction = at.z > walkZ(at.x) ? -1 : 1;
      model.pose({
        x: at.x, z: at.z + direction * age, y: at.y * Math.max(0, 1 - age * 4),
        face: direction > 0 ? 0 : Math.PI, action: "walk", stride: age,
        sit: (at.sit ?? 0) * Math.max(0, 1 - age * 4),
      }, this.time, this.time, false, false);
      model.group.scale.setScalar(1 - T.MathUtils.smoothstep(age, 0.65, 1.15));
    }
  }

  private isNear({ section: { room: { id }, slot } }: Parcel, reach: number) {
    return Math.abs(slot.origin - this.offset) < reach ||
      Math.abs(this.grove.position(id, this.time).x - this.offset) < reach;
  }

  private render = (now: number) => {
    const began = performance.now();
    this.frame = 0;
    if (!this.size || !this.inView || document.hidden || this.lost || this.held) return;
    this.checkMotion();
    // A suspended computer can resume its animation loop before the clock timer runs.
    const sinceClockCheck = Date.now() - this.lastClockCheck;
    if (sinceClockCheck < -1000 || sinceClockCheck > 33_000) {
      window.clearTimeout(this.lightTimer);
      this.lightAway = this.lightPending = this.lightCheck = true;
    }
    const elapsed = this.lastDraw === undefined ? 0 : now - this.lastDraw;
    if (!this.dirty && this.lastDraw !== undefined && elapsed < frameInterval - early) {
      this.requestFrame();
      return;
    }
    const reach = this.size.halfWidth + 3;
    const focused = document.hasFocus();
    this.loads.wake();
    this.tokens.wake();
    const near = this.reduced || !focused ? []
      : this.motionParcels.filter((parcel) => this.isNear(parcel, reach));
    const moves = (parcel: Parcel) => !!parcel.glance || (this.walks(parcel) && this.isSeen(parcel));
    const animateResidents = near.some((parcel) => parcel.section.desk.resting || parcel.section.desk.state === "running" ||
      !!parcel.glance || this.walks(parcel));
    // Whoever is on the way decides at every step, and others make room for them.
    const travels = () => this.motionParcels.some((parcel) => this.walks(parcel));
    const ids = new Set(near.map(({ section }) => section.room.id));
    const strolls = () => focused && !this.reduced && (this.self.moving || (this.following && this.panning));
    const enjoys = () => focused && !this.reduced && this.selfModel.group.visible && this.self.idle !== undefined;
    const departing = this.departures.size > 0;
    const animate = animateResidents || strolls() || enjoys() || this.wildlife.active || this.wildlifeDue || departing;
    if (this.dirty || animate || this.lightPending || this.dressing) {
      const previousWeather = this.weather.colors;
      const lightChanged = this.updateLight(now);
      const weatherChanged = previousWeather !== this.weather.colors;
      const wasDressing = this.dressing;
      if (animateResidents) {
        this.time += Math.min(elapsed, 100 + this.nap) / 1000;
        this.grove.quicken(this.time, (id) => this.paceOf(this.parcels.get(id)));
        this.grove.advance(this.time, (id) => ids.has(id));
      }
      // While nobody in view looks different, the last picture stays on screen.
      const wasBusy = this.busy;
      this.busy = near.some(moves);
      const due = this.dirty || this.busy || wasBusy || near.some((parcel) => this.nextPicture(parcel) <= this.time);
      if (animateResidents && due) this.followResident(this.size);
      // A weather repaint behind another app keeps the last drawn pose.
      else if (weatherChanged || wasDressing) this.positionResidents(this.size, focused ? this.time : this.posed);
      if (weatherChanged && (previousWeather.rain >= 0.2) !== (this.weather.colors.rain >= 0.2)) this.positionSelf(this.size);
      // Also while nobody asks for anything: whoever comes by needs room.
      if ((animateResidents || strolls() || enjoys()) && this.stroll(Math.min(elapsed, 100 + this.nap) / 1000, due)) this.busy = true;
      const caller = near.some(({ section: { desk }, residentInView, button }) =>
        desk.waiting && !desk.lowered && (residentInView || !button.hidden));
      const encounter = this.encounter(focused);
      const wildlifeChanged = this.spotting ? false
        : this.updateWildlife(now, this.size.halfWidth, focused && !this.reduced && !caller && !this.weather.raining);
      if (this.findCue.active) {
        if (!focused || this.residentWaiting || !this.selfAnchor) this.findCue.hide();
        else this.findCue.position(this.selfAnchor.x, this.selfAnchor.bottom, this.size.width, this.reduced);
      }
      this.lastDraw = now;
      if (departing) this.moveDepartures(now);
      if (due || this.busy || lightChanged || wildlifeChanged || wasDressing || encounter.changed || departing) {
        if (import.meta.env.VITE_MOSSBAND_PERF) recordInterval(elapsed);
        this.draw(this.size);
        if (encounter.kind) this.recordFind(encounter.kind);
        const catchId = focused ? this.liftedCatch() : undefined;
        if (catchId) this.recordFind(catchId);
      }
      if (this.weather.colors.rain && focused && !this.reduced) {
        this.rain.show(this.winter ? "snow" : "rain", this.weather.colors.rain, this.size.width, this.size.height);
      } else if (weatherChanged) this.rain.stop();
      this.lightAway = false;
      this.dirty = false;
    }
    this.stopNap();
    // Every display has more pictures than these. Whoever asks for each of them is woken for nothing.
    if (strolls() || this.wildlife.active || this.wildlifeDue || this.departures.size || (animateResidents && travels())) {
      this.takeNap(frameInterval / 2 + early - (performance.now() - began));
    } else if (animateResidents || enjoys() || this.dressing) {
      const next = animateResidents ? Math.min(...near.map((parcel) => this.nextPicture(parcel)),
        this.grove.nextDecision(this.time, (id) => ids.has(id))) - this.time : Infinity;
      // The time that went into this picture is part of the rest.
      this.takeNap(Math.min(next, enjoys() ? this.self.idle! : Infinity, this.dressing ? 0.10 : longestNap)
        * 1000 - (performance.now() - began));
    } else this.lastDraw = undefined;
  };

  // Who works at something now, and so may do it faster.
  private works(parcel: Parcel) {
    const { state, resting, waiting, activityUnknown } = parcel.section.desk;
    return state === "running" && !resting && !waiting && !activityUnknown;
  }

  private paceOf(parcel: Parcel | undefined) {
    if (!parcel || !this.works(parcel)) return 1;
    const { sessionKey, room: { outside } } = parcel.section;
    // The first session of a worktree goes by the worktree itself.
    return outside ? this.loads.pace("outside", outside.id) : this.loads.pace("sessions", sessionKey ?? parcel.section.room.id);
  }

  private walks({ section: { room: { id } } }: Parcel) {
    return this.grove.moving(id, this.time) && this.grove.pausesUntil(id, this.time) === undefined;
  }

  // Next to the view there are models already, but nobody sees them or what they work at.
  private isSeen({ section: { room: { id }, desk: { resting }, slot: { origin, worker, target } } }: Parcel) {
    const ends = resting || this.grove.moving(id, this.time) ? [this.grove.position(id, this.time).x] : [origin + worker.x, origin + target.x];
    const reach = this.size!.halfWidth + workReach;
    return Math.min(...ends) < this.offset + reach && Math.max(...ends) > this.offset - reach;
  }

  // The forest's time at which this resident looks different from the last picture.
  private nextPicture(parcel: Parcel) {
    const { section: { room: { id }, slot, desk: { state, resting, waiting, lowered, activityUnknown } }, glance } = parcel;
    if (glance) return this.time;
    if (!this.isSeen(parcel)) return Infinity;
    if (this.grove.moving(id, this.time)) return this.grove.pausesUntil(id, this.time) ?? this.time;
    if (resting || activityUnknown || state !== "running" || (waiting && lowered)) return Infinity;
    return waiting ? nextWavePicture(slot.index, this.posed)
      : this.grove.workDue(id, this.posed, (clock) => nextWorkPicture(slot.kind, slot.index, this.grove.workStarted(id), clock));
  }

  // Who works in the forest often does not move for a while, and then the picture rests as well.
  private takeNap(length: number) {
    // Not worth a timer for the next picture.
    if (length < 2 * early) {
      this.requestFrame();
      return;
    }
    this.nap = length;
    this.napTimer = window.setTimeout(() => this.requestFrame(), length);
  }

  // Whatever the user asks for during a rest happens now, not when it began. The time of one picture is
  // left, so that the next one comes at once.
  private wake() {
    if (!this.nap || this.lastDraw === undefined) return;
    const rested = performance.now() - frameInterval - this.lastDraw;
    if (rested <= 0) return;
    const seconds = Math.min(rested, 100 + this.nap) / 1000;
    this.time += seconds;
    this.lastDraw += rested;
    if (this.stroll(seconds)) this.busy = true;
    this.stopNap();
    this.requestFrame();
  }

  private stopNap() {
    window.clearTimeout(this.napTimer);
    this.nap = 0;
  }

  private stroll(seconds: number, shared = false) {
    const { led, settled } = this.self;
    const walked = this.self.advance(seconds, this.crowd(), shared);
    this.finishGarden();
    if (walked) this.checkNewsApproach(led && !this.self.led && !this.self.settled && this.listening());
    this.announceChange(led, settled);
    const share = 1 - Math.exp(-seconds * 5);
    // Both, so no shortcut.
    this.panning = this.following && [this.panTo(share), this.sinkTo(share)].some(Boolean);
    if (this.panning) {
      this.size = this.layout() ?? this.size!;
      this.renderer.shadowMap.needsUpdate = true;
    } else if (walked) {
      this.positionSelf(this.size!);
      this.moved();
    }
    // The view can cross into another worksite after the stop announcement.
    if (!this.panning && this.panned && this.following && !this.self.led) {
      this.panned = false;
      this.moved(this.closestSite());
    }
    return walked || this.panning;
  }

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
    const rain = this.winter ? 0 : this.weather.colors.rain;
    if (rain || this.lastCreekRain) {
      rainOnCreek(rain, this.reduced || !document.hasFocus() ? 0 : Math.floor(this.time * 8) / 8 * 0.78);
      this.lastCreekRain = rain;
    }
    this.renderer.render(this.scene, this.camera);
    if (import.meta.env.VITE_MOSSBAND_PERF) {
      recordDraw(this.renderer.info.render, this.residents.children.length, performance.now() - start);
    }
  }
}

// Whether the resident raises a hand for the user.
// Whoever runs outside is as old as the process, and nothing is known of what they used.
function lookOf({ room: { id, outside }, sessionKey, since }: SeatedSection, now: number): Look {
  return { age: ageAt(outside?.started ?? since, now), strength: outside ? 0 : strengthFor(sessionTokens(sessionKey ?? id)) };
}

function callsOut({ section: { desk: { waiting, lowered } } }: Parcel) {
  return !!waiting && !lowered;
}

export function deskButton(id: string, select: (id: string, event: MouseEvent) => void) {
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
  button.addEventListener("click", (event) => select(id, event));
  return button;
}

export function updateDeskButton(
  button: HTMLButtonElement, { desk, room, slot, signName }: Section, showRoomName = false, resident = false,
) {
  const state = states[desk.state];
  // The process and its last answer are separate facts, so a rest never reads as an ended process.
  const facts = [room.outside ? t.outside.mark : t.states[desk.state]];
  if (desk.activityUnknown && !room.outside) facts.push(t.activityUnknown);
  if (desk.waiting) facts.push(describeWait(desk.waiting).mark, ...(desk.lowered ? [t.lowered] : []));
  else if (desk.resting && desk.state === "running") facts.push(t.answered);
  const description = [room.name, desk.title, ...(desk.agent ? [desk.agent] : []), ...facts];
  button.title = description.join(" · ");
  const select = resident ? t.selectResident : slot ? t.selectSpot : t.selectWorktree;
  button.setAttribute("aria-label", select(description.join(", ")));
  button.querySelector<HTMLElement>(".status-dot")!.style.backgroundColor = room.outside ? outsideColor : state.color;
  button.querySelector(".desk-label > :last-child")!.textContent = showRoomName ? signName ?? room.name : facts.join(" · ");
}
