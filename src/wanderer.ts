import { bridgeLift, bridgeX } from "./commons.ts";
import { Ground, type Spot } from "./ground.ts";

// Someone near the user's own resident: where they are, and where they will be if they are on their way.
export interface Neighbor extends Spot { ahead: Spot[] }

export interface WandererPosition extends Spot { y: number; face: number; stride: number; speed: number }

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

const distance = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.z - b.z);
const turnOf = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
// Straight on, and further and further to either side along whatever is in the way.
const bends = [0.35, 0.7, 1.05, 1.35];
// Around somebody it takes a little more than square to the way.
const around = [...bends, 1.7, 2];

// The resident the user walks themselves. The residents of the sessions never plan around them, so
// that nobody is kept from their work: this one steps aside for them, whatever the user asks for.
export class Wanderer {
  x: number;
  z: number;
  face = 0.5;
  ground: Ground;
  goal?: Spot;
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
    return !!(this.direction || this.linger > 0 || this.path.length || this.aside.length || this.speed);
  }

  // What the user asked for is not done yet. Making room for others is not that.
  get led() {
    return !!(this.direction || this.linger > 0 || this.goal);
  }

  // The forest changed. Whoever stands where something was built walks out of it.
  settle(ground: Ground) {
    this.ground = ground;
    this.aside = [];
    if (this.goal) this.goTo(this.goal, []);
  }

  steer(direction: Spot | undefined) {
    if (direction) {
      this.goal = undefined;
      this.path = [];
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
    this.direction = undefined;
    this.linger = 0;
    const standing = crowd.filter(({ ahead }) => !ahead.length);
    const taken = (at: Spot) => standing.some((one) => distance(one, at) < room + 0.08);
    this.goal = this.ground.nearest(spot, (at) => !taken(at));
    this.path = this.ground.way(this, this.goal, taken);
    this.goal = this.path.at(-1);
    this.blocked = 0;
  }

  stop() {
    this.direction = this.goal = undefined;
    this.linger = 0;
    this.path = [];
  }

  turnTo(spot: Spot) {
    this.face = Math.atan2(spot.x - this.x, spot.z - this.z);
  }

  // Answers whether the picture changed.
  advance(seconds: number, crowd: Neighbor[]) {
    if (!seconds) return this.moving;
    const from = { x: this.x, z: this.z };
    const face = this.face;
    this.makeRoom(crowd);
    if (!this.moving) return false;
    let wanted: number | undefined;
    if (this.aside.length) {
      this.speed = Math.max(this.speed, yielding * 0.7);
      this.speed = Math.min(yielding, this.speed + acceleration * seconds);
      this.follow(this.aside, this.speed * seconds);
      if (!this.aside.length && this.goal) this.goTo(this.goal, crowd);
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
    if (wanted !== undefined) {
      const turn = turnOf(this.face, wanted);
      this.face += Math.sign(turn) * Math.min(Math.abs(turn), turnSpeed * seconds);
    }
    return gone > 1e-5 || this.face !== face || this.moving;
  }

  // Without movement in between, for whoever asked for less of it.
  hop(direction: Spot, crowd: Neighbor[]) {
    const length = Math.hypot(direction.x, direction.z);
    this.stop();
    const from = { x: this.x, z: this.z };
    this.slide({ x: direction.x / length, z: direction.z / length }, hopLength, crowd);
    this.face = Math.atan2(direction.x, direction.z);
    return distance(this, from) > 0.01;
  }

  jump(spot: Spot, crowd: Neighbor[]) {
    this.goTo(spot, crowd);
    const [before, end] = [this.path.at(-2) ?? { x: this.x, z: this.z }, this.path.at(-1)];
    this.stop();
    if (!end) return;
    if (distance(before, end) > 0.01) this.face = Math.atan2(end.x - before.x, end.z - before.z);
    ({ x: this.x, z: this.z } = end);
    this.speed = 0;
  }

  // Makes room at once, where nothing moves.
  dodge(crowd: Neighbor[]) {
    this.stop();
    this.aside = [];
    this.speed = 0;
    const suits = (at: Spot) => crowd.every((one) => distance(one, at) >= room);
    if (this.ground.free(this) && suits(this)) return false;
    ({ x: this.x, z: this.z } = this.ground.nearest(this, suits));
    return true;
  }

  // Appears somewhere else, out of sight.
  enter(spot: Spot) {
    this.stop();
    this.aside = [];
    ({ x: this.x, z: this.z } = this.ground.nearest(spot));
  }

  position(): WandererPosition {
    const { x, z, face, speed } = this;
    return {
      x, z, face, speed, y: Math.abs(x - bridgeX) < 0.9 ? bridgeLift(z) : 0,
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
    if (!this.ground.free(next) || this.meets(next, crowd)) return false;
    ({ x: this.x, z: this.z } = next);
    return true;
  }

  private travel(length: number, seconds: number, crowd: Neighbor[]) {
    const from = { x: this.x, z: this.z };
    for (let left = length; left > 1e-6 && this.path.length;) {
      const [next] = this.path;
      const gap = distance(this, next);
      const share = Math.min(1, Math.min(left, step) / Math.max(gap, 1e-9));
      const there = { x: this.x + (next.x - this.x) * share, z: this.z + (next.z - this.z) * share };
      if (this.meets(there, crowd)) break;
      ({ x: this.x, z: this.z } = there);
      left -= Math.min(gap, step);
      if (share === 1) this.path.shift();
    }
    if (!this.path.length) {
      this.goal = undefined;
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
      this.goTo(this.goal!, crowd);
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

  private makeRoom(crowd: Neighbor[]) {
    // A planned way may cut a corner by a hair.
    if (!this.ground.free(this) && !this.path.length) {
      if (!this.aside.length) this.aside = [this.ground.nearest(this, (at) => crowd.every((one) => distance(one, at) >= room))];
      return;
    }
    const near = crowd.filter(({ x, z, ahead }) => ahead.length || Math.hypot(x - this.x, z - this.z) < room);
    const comes = (at: Spot, until: number, gap: number) => near.some((one) => distance(one, at) < gap ||
      one.ahead.some((spot, index) => (index + 1) * aheadStep <= until && distance(spot, at) < gap));
    const end = this.aside.at(-1);
    if (end ? !comes(end, Infinity, room) : !comes(this, foresight, room - 0.02)) return;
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
        if (seen.has(key) || !this.ground.free(spotAt(next))) continue;
        const gap = gapAt(spotAt(next), next.gone);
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
