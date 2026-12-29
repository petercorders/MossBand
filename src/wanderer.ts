import { bridgeLift, bridgeX } from "./commons.ts";
import { Ground, type Nook, type Spot } from "./ground.ts";
import { calmPicture, nextPastimePicture, seatHeight } from "./motion.ts";

// Someone near the user's own resident: where they are, and where they will be if they are on their way.
export interface Neighbor extends Spot { ahead: Spot[] }

export interface WandererPosition extends Spot {
  y: number; face: number; stride: number; speed: number;
  // How far down on a seat from 0 to 1, and the head to either side.
  sit: number; gaze: number;
  pastime?: Pastime;
}

// What the user's resident does at the creek or the flowers.
export interface Pastime {
  nook: Nook;
  // How far the tool is out from 0 to 1, and how long it is in use.
  share: number;
  clock: number;
}

const walking = 2.6;
const running = 3.7;
// A longer way is run after the first steps.
const warmUp = 1.3;
const yielding = 3.4;
const acceleration = 15;
const turnSpeed = 13;
// Bodies pass this close without touching.
export const room = 0.62;
// Close enough to talk to somebody at any worksite.
export const talkReach = 2.4;
// The time between the places in `ahead`, and how long before a meeting the user's resident steps aside.
export const aheadStep = 0.125;
const foresight = 1.1;
const step = 0.08;
export const hopLength = 0.6;
// The shortest press of a key is a small step.
const tap = 0.12;
const patience = 6;
// Up is faster than down, because whoever gets up wants to go or has to.
const sitSeconds = 0.7;
const riseSeconds = 0.4;
// The same for a rod or a can that is taken out and put away.
const takeSeconds = 0.55;
const putSeconds = 0.35;
const gazeSpeed = 6;
const gazeReach = 1.15;

const distance = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.z - b.z);
const smooth = (share: number) => share * share * (3 - 2 * share);
const turnOf = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
// Straight on, and further and further to either side along whatever is in the way.
const bends = [0.35, 0.7, 1.05, 1.35];
// Around somebody it takes a little more than square to the way.
const around = [...bends, 1.7, 2];

// Whether somebody is about to use the place, or to walk through it.
export function claimed({ needs }: Nook, crowd: Neighbor[]) {
  return crowd.some((one) => needs.some((need) => distance(one, need) < room || one.ahead.some((spot) => distance(spot, need) < room)));
}

// The resident the user walks themselves. The residents of the sessions never plan around them, so
// that nobody is kept from their work: this one steps aside for them, whatever the user asks for.
export class Wanderer {
  x: number;
  z: number;
  face = 0.5;
  ground: Ground;
  goal?: Spot;
  // Where the user wants to stay, and the place that their resident is at, settles at or leaves. `down` is
  // how far they have settled: down on the seat, or with the tool in their hands.
  private nook?: Nook;
  private on?: Nook;
  private down = 0;
  // How long they fish or water already, and at which time of that they were last drawn.
  private clock = 0;
  private drawn = 0;
  // Which way to turn on the spot, and where the head of someone who sits looks.
  private heading?: number;
  private look = 0;
  private gaze = 0;
  private direction?: Spot;
  private pressed = 0;
  private linger = 0;
  private path: Spot[] = [];
  private aside: Spot[] = [];
  private speed = 0;
  private strides = 0;
  private since = 0;
  private blocked = 0;
  private side = 1;

  constructor(home: Spot, ground = new Ground()) {
    this.ground = ground;
    ({ x: this.x, z: this.z } = ground.nearest(home));
  }

  // On the way, or still coming to a stop.
  get moving() {
    return !!(this.direction || this.linger > 0 || this.path.length || this.aside.length || this.speed ||
      this.heading !== undefined || this.gaze !== this.look || (this.nook ? !this.settled : this.on));
  }

  // The kind of place they have settled at.
  get settled() {
    return this.nook && this.nook.key === this.on?.key && this.down === 1 ? this.nook.kind : undefined;
  }

  // The seconds until somebody who fishes or waters looks different. Whoever sits stays as they are.
  get idle() {
    const { settled } = this;
    if (!settled || settled === "log") return undefined;
    return settled === "garden" ? 0 : Math.max(0, nextPastimePicture(settled, this.drawn) - this.clock);
  }

  get fishingClock() { return this.settled === "fish" ? this.clock : undefined; }

  get fishingNook() { return this.settled === "fish" ? this.nook : undefined; }

  get tending() { return this.nook?.kind === "garden"; }
  get gardenNook() { return this.settled === "garden" && this.nook?.kind === "garden" ? this.nook : undefined; }
  get gardenClock() { return this.gardenNook ? this.clock : 0; }

  // What the user asked for is not done yet. Making room for others is not that.
  get led() {
    return !!(this.direction || this.linger > 0 || this.goal || (this.nook && !this.settled));
  }

  // Recover before laying out the new forest, even if nobody would wake the next frame.
  settle(ground: Ground, crowd: Neighbor[] = []) {
    this.ground = ground;
    this.aside = [];
    // The creek bends where somebody begins to fish.
    const kept = (nook?: Nook) => !nook || ground.nooks.some((one) => one.key === nook.key && distance(one, nook) < 0.01);
    if (!kept(this.nook)) this.stop();
    const rose = !kept(this.on);
    if (rose) this.stand();
    // The seat itself is solid ground for walking purposes, even when the scene still has the bench.
    if (!ground.free(this.on?.kind === "log" ? this.on.front : this)) {
      this.stop();
      this.dodge(crowd);
      return true;
    }
    if (this.goal) this.plan(this.goal, crowd);
    return rose;
  }

  steer(direction: Spot | undefined) {
    if (direction) {
      this.goal = this.nook = this.heading = undefined;
      this.path = [];
      this.look = 0;
      this.pressed = this.direction ? this.pressed : 0;
      this.linger = 0;
      const length = Math.hypot(direction.x, direction.z);
      this.direction = { x: direction.x / length, z: direction.z / length };
    } else if (this.direction) {
      this.linger = Math.max(0, tap - this.pressed);
      if (!this.linger) this.direction = undefined;
    }
  }

  goTo(spot: Spot, crowd: Neighbor[]) {
    this.nook = undefined;
    this.look = 0;
    this.plan(spot, crowd);
  }

  // Walks there, turns the right way, and sits down or begins.
  settleAt(nook: Nook, crowd: Neighbor[]) {
    if (this.nook?.key === nook.key) return;
    this.goTo(nook.front, crowd);
    this.nook = nook;
  }

  private plan(spot: Spot, crowd: Neighbor[]) {
    this.direction = this.heading = undefined;
    this.linger = 0;
    const standing = crowd.filter(({ ahead }) => !ahead.length);
    const taken = (at: Spot) => standing.some((one) => distance(one, at) < room + 0.08);
    this.goal = this.ground.nearest(spot, (at) => !taken(at));
    this.path = this.ground.way(this.on?.front ?? this, this.goal, taken);
    this.goal = this.path.at(-1);
    this.blocked = 0;
  }

  stop() {
    this.direction = this.goal = this.nook = this.heading = undefined;
    this.linger = this.look = 0;
    this.path = [];
  }

  // Someone who sits or has their hands full only turns the head.
  turnTo(spot: Spot, atOnce = false) {
    const toward = Math.atan2(spot.x - this.x, spot.z - this.z);
    if (this.on) this.look = Math.max(-gazeReach, Math.min(gazeReach, turnOf(this.face, toward)));
    else if (atOnce) this.face = toward;
    else this.heading = toward;
    if (atOnce) this.gaze = this.look;
  }

  // Nobody to look at any more.
  lookAhead(atOnce = false) {
    this.look = 0;
    if (atOnce) this.gaze = 0;
  }

  private stand() {
    if (this.on) ({ x: this.x, z: this.z } = this.on.front);
    this.on = undefined;
    this.down = this.gaze = this.look = 0;
  }

  // Down or up, or still there. Answers whether the picture changed.
  private stay(seconds: number, crowd: Neighbor[], shared: boolean) {
    const on = this.on!;
    const from = this.down;
    // Somebody is there already, for example when the app has just shown them.
    if (crowd.some((one) => distance(one, on) < room / 2)) return this.dodge(crowd);
    const gaze = this.turnHead(seconds);
    const [settling, leaving] = on.kind === "log" ? [sitSeconds, riseSeconds] : [takeSeconds, putSeconds];
    this.down = this.nook?.key === on.key ? Math.min(1, from + seconds / settling) : Math.max(0, from - seconds / leaving);
    if (this.down === from) {
      if (on.kind === "log") return gaze;
      this.clock += seconds;
      if (!gaze && this.idle! > (shared ? calmPicture : 0)) return false;
      this.drawn = this.clock;
      return true;
    }
    this.x = on.x;
    this.z = on.front.z + (on.z - on.front.z) * smooth(this.down);
    if (!this.down) {
      this.on = undefined;
      // Whoever comes for the place needs the ground in front of it too.
      if (!this.led) this.makeRoom(crowd, Infinity);
    }
    return true;
  }

  private turnHead(seconds: number) {
    const turn = this.look - this.gaze;
    this.gaze = Math.abs(turn) <= gazeSpeed * seconds ? this.look : this.gaze + Math.sign(turn) * gazeSpeed * seconds;
    return !!turn;
  }

  // Answers whether the picture changed. `shared` is that it is drawn for others anyway.
  advance(seconds: number, crowd: Neighbor[], shared = false) {
    if (!seconds) return this.moving;
    if (this.nook && claimed(this.nook, crowd)) this.stop();
    if (this.on) return this.stay(seconds, crowd, shared);
    const from = { x: this.x, z: this.z };
    const face = this.face;
    this.makeRoom(crowd);
    if (!this.moving) return false;
    const looked = this.turnHead(seconds);
    let wanted: number | undefined;
    if (this.aside.length) {
      this.speed = Math.max(this.speed, yielding * 0.7);
      this.speed = Math.min(yielding, this.speed + acceleration * seconds);
      this.follow(this.aside, this.speed * seconds);
      if (!this.aside.length && this.goal) this.plan(this.goal, crowd);
    } else {
      this.pressed += seconds;
      const left = this.path.length ? this.path.reduce((sum, spot, index) => sum + distance(index ? this.path[index - 1] : this, spot), 0) : Infinity;
      const active = !!(this.direction || this.path.length);
      this.since = active ? this.since + seconds : 0;
      const target = !active ? 0 : Math.min(this.since > warmUp && left > 1.5 ? running : walking, 0.7 + left * 7);
      this.speed = target > this.speed ? Math.min(target, this.speed + acceleration * seconds) : Math.max(target, this.speed - acceleration * seconds);
      const length = this.speed * seconds;
      if (this.direction) {
        wanted = Math.atan2(this.direction.x, this.direction.z);
        this.slide(this.direction, length, crowd);
        if (this.linger && (this.linger -= seconds) <= 0) {
          this.linger = 0;
          this.direction = undefined;
        }
      } else if (this.path.length) this.travel(length, seconds, crowd);
      else if (length) this.slide({ x: Math.sin(this.face), z: Math.cos(this.face) }, length, crowd, true);
    }
    const gone = distance(this, from);
    if (gone > 1e-4) wanted = Math.atan2(this.x - from.x, this.z - from.z);
    // Someone who is held up stands with their feet together.
    if (gone < this.speed * seconds * 0.2) this.speed = Math.min(this.speed, 0.6);
    if (!this.moving || gone < 1e-4) this.strides = 0;
    else this.strides += gone / (0.5 + this.speed * 0.11);
    if (this.speed < 0.05 && !this.led) this.speed = 0;
    const stands = !this.speed && !this.direction && !this.path.length && !this.aside.length;
    if (stands && this.nook) {
      // The way may have ended somewhere else.
      if (distance(this, this.nook.front) > 0.3) this.nook = undefined;
      else if (Math.abs(turnOf(this.face, this.nook.face)) < 0.01) {
        this.face = this.nook.face;
        this.heading = wanted = undefined;
        this.begin(this.nook);
      }
      else this.heading = this.nook.face;
    }
    if (stands) wanted ??= this.heading;
    if (wanted !== undefined) {
      const turn = turnOf(this.face, wanted);
      this.face += Math.sign(turn) * Math.min(Math.abs(turn), turnSpeed * seconds);
      if (stands && Math.abs(turn) <= turnSpeed * seconds) this.heading = undefined;
    }
    return looked || gone > 1e-5 || this.face !== face || this.moving;
  }

  private begin(nook: Nook) {
    this.on = nook;
    this.clock = this.drawn = 0;
  }

  // Without movement in between, for whoever asked for less of it.
  hop(direction: Spot, crowd: Neighbor[]) {
    const length = Math.hypot(direction.x, direction.z);
    this.stop();
    this.stand();
    const from = { x: this.x, z: this.z };
    this.slide({ x: direction.x / length, z: direction.z / length }, hopLength, crowd);
    this.face = Math.atan2(direction.x, direction.z);
    return distance(this, from) > 0.01;
  }

  jump(spot: Spot, crowd: Neighbor[]) {
    this.stand();
    this.goTo(spot, crowd);
    const [before, end] = [this.path.at(-2) ?? { x: this.x, z: this.z }, this.path.at(-1)];
    this.stop();
    if (!end) return;
    if (distance(before, end) > 0.01) this.face = Math.atan2(end.x - before.x, end.z - before.z);
    ({ x: this.x, z: this.z } = end);
    this.speed = 0;
  }

  settleAtOnce(nook: Nook) {
    this.stop();
    this.stand();
    this.nook = nook;
    this.begin(nook);
    this.down = 1;
    this.speed = 0;
    this.face = nook.face;
    ({ x: this.x, z: this.z } = nook);
  }

  // Makes room at once, where nothing moves.
  dodge(crowd: Neighbor[]) {
    if (this.on && this.nook && !claimed(this.on, crowd)) {
      const settles = !this.settled;
      if (settles) this.settleAtOnce(this.on);
      return settles;
    }
    const rose = !!this.on;
    this.stop();
    this.stand();
    this.aside = [];
    this.speed = 0;
    const suits = (at: Spot) => crowd.every((one) => distance(one, at) >= room);
    if (this.ground.free(this) && suits(this)) return rose;
    ({ x: this.x, z: this.z } = this.ground.nearest(this, suits));
    return true;
  }

  // Appears somewhere else, out of sight.
  enter(spot: Spot) {
    this.stop();
    this.stand();
    this.aside = [];
    ({ x: this.x, z: this.z } = this.ground.nearest(spot));
  }

  position(): WandererPosition {
    const { x, z, face, speed, gaze, on, clock } = this;
    const share = smooth(this.down);
    const sit = on?.kind === "log" ? share : 0;
    return {
      pastime: on && on.kind !== "log" ? { nook: on, share, clock } : undefined,
      x, z, face, speed, gaze, sit, y: sit ? seatHeight("log") * sit : Math.abs(x - bridgeX) < 0.9 ? bridgeLift(z) : 0,
      stride: Math.sin(this.strides * Math.PI) * Math.min(1, speed / 2) * (0.5 + 0.04 * speed),
    };
  }

  private meets(next: Spot, crowd: Neighbor[]) {
    return crowd.some((one) => {
      const gap = distance(one, next);
      return gap < room && gap < distance(one, this) - 1e-6;
    });
  }

  private slide({ x, z }: Spot, length: number, crowd: Neighbor[], straight = false) {
    const heading = Math.atan2(x, z);
    for (let left = length; left > 1e-6; left -= step) {
      const pace = Math.min(left, step);
      const bent = (bend: number, side = this.side) => {
        const reach = pace * Math.max(0.4, Math.cos(bend));
        return { x: this.x + Math.sin(heading + bend * side) * reach, z: this.z + Math.cos(heading + bend * side) * reach };
      };
      const ahead = bent(0);
      if (this.tryStep(ahead, crowd)) continue;
      if (straight) return;
      if (this.findBridge(z, pace, crowd)) continue;
      const moved = (this.ground.free(ahead) ? around : bends).some((bend) => [this.side, -this.side].some((side) => {
        if (!this.tryStep(bent(bend, side), crowd)) return false;
        this.side = side;
        return true;
      }));
      if (!moved) return;
    }
  }

  // Whoever walks at the creek beside the bridge gets onto it.
  private findBridge(down: number, pace: number, crowd: Neighbor[]) {
    const off = bridgeX - this.x;
    if (Math.abs(down) < 0.5 || Math.abs(off) > 1.7 || Math.abs(off) < 0.02) return false;
    const over = { x: bridgeX, z: this.z + Math.sign(down) * 1.2 };
    if (!this.ground.free(over)) return false;
    const x = this.x + Math.sign(off) * Math.min(Math.abs(off), pace);
    // The posts of the bridge stand out from the bank.
    return this.tryStep({ x, z: this.z }, crowd) || this.tryStep({ x, z: this.z - Math.sign(down) * pace }, crowd);
  }

  private tryStep(next: Spot, crowd: Neighbor[]) {
    if (!this.ground.open(this, next) || this.meets(next, crowd)) return false;
    ({ x: this.x, z: this.z } = next);
    return true;
  }

  private travel(length: number, seconds: number, crowd: Neighbor[]) {
    const from = { x: this.x, z: this.z };
    for (let left = length; left > 1e-6 && this.path.length;) {
      const [next] = this.path;
      const gap = distance(this, next);
      const pace = Math.min(left, step, gap);
      const share = pace === gap ? 1 : pace / gap;
      const there = share === 1 ? next : { x: this.x + (next.x - this.x) * share, z: this.z + (next.z - this.z) * share };
      if (!this.ground.free(there) || this.meets(there, crowd)) break;
      ({ x: this.x, z: this.z } = there);
      left -= pace;
      if (share === 1) this.path.shift();
    }
    if (!this.path.length) {
      this.goal = undefined;
      this.speed = 0;
      return;
    }
    if (distance(from, this) > 1e-4) {
      this.blocked = 0;
      return;
    }
    // Someone stands in the way. Look for another way now and then, and stay when there is none.
    const waited = this.blocked;
    this.blocked += seconds;
    if (this.blocked > patience) this.stop();
    else if (Math.floor(waited / 0.5) !== Math.floor(this.blocked / 0.5)) {
      const { blocked } = this;
      this.plan(this.goal!, crowd);
      this.blocked = blocked;
    }
  }

  private follow(path: Spot[], length: number) {
    for (let left = length; left > 1e-6 && path.length;) {
      const [next] = path;
      const gap = distance(this, next);
      const share = Math.min(1, left / Math.max(gap, 1e-9));
      this.x += (next.x - this.x) * share;
      this.z += (next.z - this.z) * share;
      left -= gap;
      if (share === 1) path.shift();
    }
  }

  private makeRoom(crowd: Neighbor[], until = foresight) {
    // A resident can be between the log and its front just after getting up.
    if (!this.ground.free(this) && !this.path.length) {
      if (!this.aside.length) this.aside = [this.ground.nearest(this, (at) => crowd.every((one) => distance(one, at) >= room))];
      return;
    }
    const near = crowd.filter(({ x, z, ahead }) => ahead.length || Math.hypot(x - this.x, z - this.z) < room);
    const comes = (at: Spot, until: number, gap: number) => near.some((one) => distance(one, at) < gap ||
      one.ahead.some((spot, index) => (index + 1) * aheadStep <= until && distance(spot, at) < gap));
    const end = this.aside.at(-1);
    if (end ? !comes(end, Infinity, room) : !comes(this, until, room - 0.02)) return;
    this.aside = this.refuge(near, (at) => !comes(at, Infinity, room + 0.06));
  }

  // The closest place that nobody will come by, on a way that nobody is on.
  private refuge(crowd: Neighbor[], safe: (at: Spot) => boolean) {
    const grid = 0.2;
    const seen = new Set(["0/0"]);
    const queue: { across: number; down: number; gone: number; before?: number }[] = [{ across: 0, down: 0, gone: 0 }];
    const spotAt = ({ across, down }: { across: number; down: number }) => ({ x: this.x + across * grid, z: this.z + down * grid });
    let best = 0;
    let most = -Infinity;
    const gapAt = (at: Spot, gone: number) => {
      const index = Math.round(gone / yielding / aheadStep) - 1;
      return Math.min(...crowd.map((one) => distance(one.ahead[Math.min(index, one.ahead.length - 1)] ?? one, at)));
    };
    for (let at = 0; at < queue.length && queue[at].gone < 5.5; at++) {
      const here = queue[at];
      const spot = spotAt(here);
      if (at && safe(spot)) { best = at; break; }
      const gap = gapAt(spot, here.gone + 1.5);
      if (gap > most) { most = gap; best = at; }
      for (const [across, down] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const next = { across: here.across + across, down: here.down + down, gone: here.gone + Math.hypot(across, down) * grid, before: at };
        const key = `${next.across}/${next.down}`;
        const there = spotAt(next);
        if (seen.has(key) || !this.ground.open(spot, there)) continue;
        const gap = gapAt(there, next.gone);
        // Not through anybody. Whoever is already too close may only get away from them.
        if (gap < 0.5 && gap < gapAt(spot, here.gone)) continue;
        seen.add(key);
        queue.push(next);
      }
    }
    const path: Spot[] = [];
    for (let at: number | undefined = best; at; at = queue[at].before) path.unshift(spotAt(queue[at]));
    return path;
  }
}
