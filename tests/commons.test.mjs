import assert from "node:assert/strict";
import test from "node:test";
import {
  benchSpot, berryRing, bridgeLift, bridgeX, creekLedge, creekWidth, creekZ, fireSeats, fishingCreekZ, foregroundTreeX, logBench, logPlace, restPlaces, siteLength,
  nearTreeWalk, potRing, siteCenter, stillRestPlace, trailZ, treeBench, treePlace, walkZ, workPlace, workSlot,
} from "../src/commons.ts";
import {
  armLength, clearance, crouched, fishingPose, gatheringCycle, gatheringPose, Grove, hips, ladle, pathBetween, shoulders, stirringCycle,
  stirringPose, wateringPose, waveSwing,
} from "../src/motion.ts";
import { reserveSeats, seatsPerSite, workKinds } from "../src/seats.ts";

const slotAt = (index, kind = "chop") =>
  workSlot({ kind, site: Math.floor(index / seatsPerSite), seat: index % seatsPerSite });
const kindAt = (index) => workKinds[Math.floor(index / seatsPerSite) % 3];
const apart = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const everywhere = () => true;

function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Runs the forest the way the scene does, and hands every step to the check.
function forest(states, { seed = 1, reduced = false, kind = kindAt, step = 0.05, inView = everywhere } = {}) {
  // "answered" is a process that runs on after its answer was finished.
  // "waiting" is one that has stopped until the user approves or answers something.
  const session = (state) => ({
    state: state === "answered" || state === "waiting" ? "running" : state,
    resting: state === "answered" || state === "exited", waiting: state === "waiting",
  });
  const residents = states.map((state, index) => ({ id: `r${index}`, slot: slotAt(index, kind(index)), ...session(state) }));
  const grove = new Grove(seeded(seed));
  const world = {
    grove, residents, time: 0,
    at: (index) => grove.position(`r${index}`, world.time, reduced),
    all: () => residents.map(({ id }) => grove.position(id, world.time, reduced)),
    set(index, state) {
      residents[index] = { ...residents[index], ...session(state) };
      grove.update(residents, world.time, reduced);
    },
    run(seconds, check = () => {}) {
      for (const end = world.time + seconds; world.time < end;) {
        world.time += step;
        grove.advance(world.time, inView);
        if (check(world.all(), world.time) === "stop") return true;
      }
      return false;
    },
  };
  grove.update(residents, 0, reduced);
  return world;
}

function assertGround({ x, z, y, action }) {
  if (Math.abs(z - creekZ(x)) < creekWidth(x)) {
    assert(Math.abs(x - bridgeX) < 0.05, `in the water at ${x}, ${z}`);
    assert.equal(y, bridgeLift(z));
    assert(y > 0.1);
  }
  const site = Math.round(x / siteLength) * siteLength;
  // The bench is entered only from the front, straight onto a seat.
  if (Math.abs(z - logBench.z) < 0.6 && Math.abs(x - site) < logBench.length / 2) {
    assert([0.58, 1.74].some((seat) => Math.abs(Math.abs(x - site) - seat) < 1e-6), `through the log bench at ${x}, ${z}`);
    assert(z >= logBench.z - 1e-6);
  }
  if (Math.abs(x - benchSpot.x) < benchSpot.length / 2 + 0.3 && z > 4.7) {
    assert(Math.abs(Math.abs(x - benchSpot.x) - 0.52) < 1e-6 || Math.abs(z - benchSpot.z) > 0.7, `through the shelter at ${x}, ${z}`);
    assert(z >= benchSpot.z - 1e-6);
  }
  assert(action !== "rest" || y < 0);
}

function assertApart(positions) {
  for (const [index, a] of positions.entries()) {
    for (const b of positions.slice(index + 1)) {
      if (Math.abs(a.x - b.x) < 1) assert(apart(a, b) > clearance - 0.15, `${JSON.stringify(a)} meets ${JSON.stringify(b)}`);
    }
  }
}

test("four seats of the inland kinds share one site without touching each other or the log bench", () => {
  for (const kind of workKinds.filter((kind) => kind !== "fish")) {
    const slots = Array.from({ length: seatsPerSite }, (_, seat) => workSlot({ kind, site: 3, seat }));
    assert.equal(new Set(slots.map(({ shade }) => shade)).size, seatsPerSite);
    assert.equal(new Set(slots.map(({ bench }) => bench)).size, seatsPerSite);
    const world = forest(Array(16).fill("running"), { kind: () => kind });
    world.run(12, (positions) => {
      const site = positions.slice(12);
      for (const [index, position] of site.entries()) {
        assert.equal(position.action, "work");
        assert(Math.abs(position.x - 3 * siteLength) < siteLength / 2 - 1);
        assert(position.z < logBench.z - 1.4);
        for (const other of site.slice(index + 1)) assert(apart(position, other) > 1.6);
      }
    });
  }
});

test("fishing sites leave the bridge and trail clear, with dry feet and floats in the creek", () => {
  for (let site = 1; site <= 100; site++) {
    const origin = site * siteLength;
    for (const seam of [origin - siteLength / 2, origin + siteLength / 2]) {
      assert.equal(fishingCreekZ(seam, origin), creekZ(seam));
    }
    const slots = Array.from({ length: seatsPerSite }, (_, seat) => workSlot({ kind: "fish", site, seat }));
    for (const [seat, { worker, target, lane }] of slots.entries()) {
      const x = origin + worker.x;
      assert(x > bridgeX + 1.3);
      assert(worker.z + 0.25 < fishingCreekZ(x, origin) - creekWidth(x));
      assert(worker.z - 0.3 > trailZ(x) + 0.65);
      assert(Math.abs(target.z - fishingCreekZ(origin + target.x, origin)) < creekWidth(origin + target.x) * 0.77);
      assert.equal(lane, worker.x);
      for (let dx = -clearance; dx <= clearance; dx += 0.05) {
        assert(Math.hypot(dx, worker.z - walkZ(x + dx)) >= clearance);
      }
      for (const other of slots.slice(seat + 1)) assert(apart(worker, other.worker) > 1.6);
    }
  }
});

test("fishing casts, waits and lifts in place, with a steady pose and a raised hand taking priority", () => {
  const windup = fishingPose(0.76, 0, false);
  const cast = fishingPose(1.26, 0, false);
  const wait = fishingPose(5, 0, false);
  const lift = fishingPose(10.3, 0, false);
  assert(windup.pitch < wait.pitch && cast.pitch > wait.pitch);
  assert(windup.lean < wait.lean && cast.lean > wait.lean && lift.lean < wait.lean);
  assert(cast.roll < 0 && lift.roll < 0);
  assert(windup.rise > 0.3 && cast.rise > 0.3);
  assert.equal(wait.reach, 1);
  assert.equal(wait.rise, 0);
  assert(lift.catch && lift.rise > 0.8 && lift.reach < 0.2);
  assert.deepEqual(fishingPose(12, 0, false), fishingPose(0, 0, false));
  assert(Math.abs(fishingPose(12.76, 0, false).pitch - windup.pitch) < 1e-9);
  assert.deepEqual(fishingPose(99, 123, true), wait);
  const world = forest([...Array(4).fill("unknown"), ...Array(4).fill("running")], { kind: (i) => i >= 4 ? "fish" : "chop" });
  const start = world.all().slice(4);
  world.run(16, (positions) => assert.deepEqual(positions.slice(4), start));
  world.set(4, "waiting");
  assert.deepEqual(world.at(4), { ...start[0], face: 0, action: "wave" });
});

test("the ways to a berry bush and to the pot lead around both of them", () => {
  const origin = 3 * siteLength;
  const bushes = Array.from({ length: seatsPerSite }, (_, seat) => workSlot({ kind: "gather", site: 3, seat }).target);
  const pot = [siteCenter];
  assert.equal(new Set(bushes.map(({ x, z }) => `${x}/${z}`)).size, seatsPerSite);
  for (const [kind, things, room] of [["gather", bushes, 1.1], ["cook", pot, potRing.rim + 0.75]]) {
    for (let seat = 0; seat < seatsPerSite; seat++) {
      const slot = workSlot({ kind, site: 3, seat });
      const place = workPlace(slot);
      assert.deepEqual(place.approach.at(-1), { x: origin + slot.worker.x, z: slot.worker.z });
      // They look at what they work on.
      const { face } = place;
      const ahead = { x: slot.worker.x + Math.sin(face) * 0.5, z: slot.worker.z + Math.cos(face) * 0.5 };
      assert(apart(ahead, slot.target) < apart(slot.worker, slot.target) - 0.49);
      for (const [index, b] of place.approach.slice(1).entries()) {
        const a = place.approach[index];
        for (let t = 0; t <= 1; t += 0.02) {
          const step = { x: a.x + (b.x - a.x) * t - origin, z: a.z + (b.z - a.z) * t };
          for (const thing of things) assert(apart(step, thing) >= room, `${kind} ${seat} walks into it at ${step.x}, ${step.z}`);
        }
      }
    }
  }
});

// Where both shoulders are, from the feet: to the right, up and forward.
function shouldersAt({ lean, roll = 0, crouch = 0 }) {
  const { back, drop } = crouched(crouch);
  return [-1, 1].map((side) => {
    const x = side * shoulders.x * Math.cos(roll) - shoulders.y * Math.sin(roll);
    const y = side * shoulders.x * Math.sin(roll) + shoulders.y * Math.cos(roll);
    return {
      x, y: hips - drop + y * Math.cos(lean) - shoulders.z * Math.sin(lean),
      z: y * Math.sin(lean) + shoulders.z * Math.cos(lean) - back,
    };
  });
}
const span = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
// An arm can stretch by half, and the hand is a tenth wide.
const armReach = armLength * 1.48 + 0.05;

// Every picture of a few turns of the work, for four neighbors, and what changes from one to the next.
function watch(cycle, pose, check) {
  for (let index = 0; index < seatsPerSite; index++) {
    let last;
    for (let time = 0; time < cycle * 3; time += 1 / 30) {
      const now = pose(time, index);
      check(now, time, index);
      const points = (one) => Object.values(one).filter((value) => typeof value === "object");
      if (last) {
        points(now).forEach((point, at) => assert(span(point, points(last)[at]) < 0.11, `jumped at ${time}`));
        for (const key of ["lean", "crouch", "roll", "look", "shake"]) assert(Math.abs((now[key] ?? 0) - (last[key] ?? 0)) < 0.1, `${key} at ${time}`);
      }
      last = now;
    }
  }
}

test("berries go from the bush to the basket in a hand that reaches both and never rises like a raised one", () => {
  const surface = berryRing.bush - berryRing.worker;
  const seen = { high: 0, low: 0, basket: 0, rest: 0 };
  let carried = false;
  watch(gatheringCycle, (time, index) => gatheringPose(time, index, false), (pose, time, index) => {
    const { hand, basket, berries, shake, crouch } = pose;
    const [far, near] = shouldersAt(pose);
    assert(span(near, hand) < armReach, `the hand is ${span(near, hand)} away at ${time}`);
    assert(span(far, basket) < armReach, `the basket is ${span(far, basket)} away at ${time}`);
    assert(hand.y < near.y, "the hand stays below the shoulder");
    // The fingertips touch the leaves, and the hand stays out of the bush.
    assert(hand.z < surface - 0.48, `the hand is in the bush at ${time}`);
    const atBush = hand.z > surface - 0.58, atBasket = Math.hypot(hand.x - basket.x, hand.z - basket.z) < 0.12;
    if (atBush) seen[crouch > 0.5 ? "low" : "high"]++;
    if (atBasket) seen.basket++;
    if (hand.z < 0.1) seen.rest++;
    if (shake) assert(hand.z > surface - 0.95, "the bush only shakes with a hand at it");
    if (time && berries !== carried) assert(berries ? atBush : atBasket, `berries come and go at ${time}`);
    carried = index === 3 && time > gatheringCycle * 3 - 0.05 ? false : berries;
  });
  for (const [name, count] of Object.entries(seen)) assert(count > 60, `${name} ${count}`);
  // Low berries need bent knees, and with reduced motion nothing happens.
  assert(Array.from({ length: 110 }, (_, i) => gatheringPose(i / 10, 0, false)).some(({ crouch, hand }) => crouch > 0.6 && hand.y < 0.7));
  const still = gatheringPose(3, 2, true);
  assert.deepEqual(gatheringPose(99, 1, true), still);
  assert.deepEqual([still.berries, still.shake, still.crouch], [false, 0, 0]);
  const [far, near] = shouldersAt(still);
  assert(span(near, still.hand) < armReach && span(far, still.basket) < armReach);
});

test("ladles stay in the pot without touching its rim or each other, and are lifted out for a rest", () => {
  const slots = Array.from({ length: seatsPerSite }, (_, seat) => workSlot({ kind: "cook", site: 0, seat }));
  const faces = slots.map((slot) => workPlace(slot).face);
  const distance = apart(slots[0].worker, siteCenter);
  const endOf = ({ end }) => ({ ...end, z: distance + end.z });
  const seen = { stirring: 0, lifted: 0, all: 0 };
  watch(stirringCycle, (time, index) => stirringPose(time, time, index, faces[index], false), (pose, time) => {
    const end = endOf(pose), { hold, end: inPot, lift } = pose;
    const [left, right] = shouldersAt(pose);
    const long = span(hold, end);
    assert(long < ladle.length + 0.03 && long > ladle.length - 0.26, `the ladle is held at ${long}`);
    const lower = Object.fromEntries(["x", "y", "z"].map((key) => [key, hold[key] + (end[key] - hold[key]) / long * ladle.hands]));
    assert(span(left, hold) < armReach && span(right, lower) < armReach, `out of reach at ${time}`);
    assert(hold.y < left.y + 0.05 && lower.y < right.y, "both hands stay below the shoulders");
    assert(Math.hypot(inPot.x, inPot.z) < potRing.rim * 0.89 - 0.05, "the end is over the soup");
    // The shaft passes over the rim.
    for (let t = 0; t <= 1; t += 0.02) {
      const x = end.x + (hold.x - end.x) * t, z = end.z + (hold.z - end.z) * t - distance;
      if (Math.abs(Math.hypot(x, z) - potRing.rim) < 0.03) assert(end.y + (hold.y - end.y) * t > potRing.height + 0.03, `through the rim at ${time}`);
    }
    assert(lift > 0.95 ? end.y > potRing.height + 0.1 : lift > 0.05 || end.y < potRing.height, "in the soup or above it");
    seen.all++;
    if (lift > 0.95) seen.lifted++;
    else if (!lift && Math.hypot(inPot.x, inPot.z + 0.29) > 0.14) seen.stirring++;
  });
  assert(seen.stirring > seen.all * 0.4 && seen.lifted > seen.all * 0.15, JSON.stringify(seen));
  const inForest = (pose, index) => {
    const { x, z } = endOf(pose), face = faces[index], { worker } = slots[index];
    return { x: worker.x + x * Math.cos(face) + z * Math.sin(face), z: worker.z - x * Math.sin(face) + z * Math.cos(face) };
  };
  for (const pause of [0, 0.7, 3.1]) {
    for (let time = 0; time < stirringCycle * 4; time += 0.05) {
      // Not everybody arrived at the same moment.
      const ends = slots.map((_, index) => inForest(stirringPose(time - index * pause, time, index, faces[index], false), index));
      ends.forEach((a, index) => ends.slice(index + 1).forEach((b) => assert(apart(a, b) > 0.16, `${apart(a, b)} at ${time}`)));
    }
  }
  const still = stirringPose(3, 4, 2, faces[2], true);
  assert.equal(span(stirringPose(9, 77, 1, faces[1], true).end, still.end), 0);
  assert.deepEqual([still.lift, still.end.y < potRing.height], [0, true]);
});

test("foreground trees use the site they stand in, including one drawn by the bridge chunk", () => {
  const fishing = new Set([1, 4]);
  const crown = 0.62;
  assert.equal(foregroundTreeX(8.9, crown, fishing), undefined);
  assert.equal(foregroundTreeX(siteLength / 2 + 0.1, crown, fishing), undefined);
  assert.equal(foregroundTreeX(siteLength / 2 - 0.1, crown, fishing), siteLength / 2 - crown);
  assert.equal(foregroundTreeX(siteLength * 2, crown, fishing), siteLength * 2);
  assert(Math.abs(foregroundTreeX(siteLength * 1.5 + 0.3, crown, fishing) - (siteLength * 1.5 + crown)) < 1e-8);
  assert.equal(foregroundTreeX(siteLength * 1.5 + 0.9, crown, fishing), siteLength * 1.5 + 0.9);
  assert.equal(foregroundTreeX(siteLength * 4, crown, fishing), undefined);
  assert.equal(foregroundTreeX(-8.3, crown, fishing), -8.3);
  assert.equal(foregroundTreeX(8.9, crown, new Set()), 8.9);
});

test("the path stays on dry ground from one chunk to the next", () => {
  for (let x = -500; x <= 500; x += 0.11) {
    assert(creekZ(x) - creekWidth(x) - trailZ(x) > 0.81);
  }
});

test("every way between two resting places or a worksite keeps out of the water and the furniture", () => {
  const places = [...restPlaces([0, 1, 57]), ...[0, 1, 2, 3, 5, 230].map((index) => workPlace(slotAt(index)))]
    .filter(({ approach: [{ x }] }) => x < 20 || x > 540);
  assert.equal(new Set(places.map(({ key }) => key)).size, places.length);
  for (const from of places) {
    for (const to of places) {
      if (Math.abs(from.approach[0].x - to.approach[0].x) > 25) continue;
      const path = pathBetween(from, to);
      assert.deepEqual([path[0].x, path.at(-1).x], [from.approach.at(-1).x, to.approach.at(-1).x]);
      for (const [index, a] of path.slice(0, -1).entries()) {
        const b = path[index + 1];
        for (let t = 0; t <= 1; t += 0.05) {
          const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
          assertGround({ x, z, y: Math.abs(x - bridgeX) < 0.55 ? bridgeLift(z) : 0 });
        }
      }
    }
  }
  for (let x = -5; x < 600; x += 0.1) assert(creekZ(x) - creekWidth(x) - walkZ(x) > 0.39);
  const ends = places.map(({ approach }) => approach.at(-1));
  for (const [index, a] of ends.entries()) for (const b of ends.slice(index + 1)) assert(apart(a, b) > clearance);
});

test("the carrier walks to the shared stack and the rest of the crew use their own places", () => {
  const world = forest(Array(8).fill("running"), { kind: () => "haul" });
  const seen = [];
  world.run(6.02, (positions, time) => seen.push([time, positions.slice(4)]));
  const at = (time) => seen.find(([moment]) => moment >= time - 1e-6)[1];
  const reach = (time) => Math.abs(at(time)[0].x - siteLength);
  assert(reach(1.5) < reach(0) && reach(1.5) > reach(3));
  assert(reach(4.5) < reach(0) && reach(4.5) > reach(3));
  assert(reach(3) > 1.4);
  assert.equal(at(1.5)[0].carrying, true);
  assert.equal(at(4.5)[0].carrying, false);
  assert.equal(at(3)[0].z, slotAt(4, "haul").worker.z);
  for (const [, positions] of seen) {
    for (const [index, stationary] of positions.slice(1).entries()) {
      const { worker } = slotAt(5 + index, "haul");
      assert.equal(stationary.x, siteLength + worker.x);
      assert.equal(stationary.z, worker.z);
      assert(!stationary.carrying);
    }
  }
});

test("working neighbors take turns crossing the bridge to the shelter and only they leave their site", () => {
  const world = forest(Array(5).fill("running"));
  const visitors = new Set();
  let crossings = 0;
  world.run(240, (positions) => {
    assert.equal(positions[4].action, "work");
    assert(positions.filter(({ action }) => action !== "work").length <= 1);
    for (const [index, position] of positions.entries()) {
      assertGround(position);
      if (position.y > 0.1) crossings++;
      assert.notEqual(position.action, "rest");
      if (position.action === "stand" && position.z > creekZ(bridgeX)) visitors.add(index);
    }
  });
  assert(crossings > 20);
  assert.equal(visitors.size, 4);
});

test("whoever visits the shelter stands still there for a while, and the forest says until when", () => {
  const world = forest(Array(4).fill("running"));
  let stops = 0, until, there;
  world.run(120, (positions, time) => {
    positions.forEach((position, index) => {
      const pause = world.grove.pausesUntil(`r${index}`, time);
      if (pause === undefined) {
        if (until && there.index === index) {
          assert(time >= until, `left ${until - time} s early`);
          until = undefined;
        }
        return;
      }
      assert(world.grove.moving(`r${index}`, time) && position.action === "stand");
      if (!until) {
        stops++;
        assert(pause - time > 3.4 && pause - time <= 3.5, String(pause - time));
        [until, there] = [pause, { index, position }];
      }
      assert.equal(pause, until);
      assert.deepEqual(position, there.position);
    });
  });
  assert(stops > 2, String(stops));
});

// The picture of a forest in which nobody walks rests. What happens there must not depend on it.
test("a forest that is asked only when it wants to be decides the same as one that is asked for every picture", () => {
  let bows = 0;
  for (const [seed, ...states] of [
    [2, "running", "answered", "running", "answered", "answered", "answered", "answered", "exited", "running", "answered", "waiting", "answered"],
    [7, "running", "answered", "answered"], [11, "running", "exited", "waiting", "answered"], [5, "running", "running"],
  ]) {
    const inView = (id) => id !== "r6";
    const [often, rarely] = [0, 1].map(() => forest(states, { seed, step: 1 / 30, inView }));
    const ids = often.residents.map(({ id }) => id);
    let asked = 0, turns = 0, outings = 0;
    let next = 0;
    for (let turn = 1; turn < 30 * 200; turn++) {
      const time = turn / 30;
      often.grove.advance(time, inView);
      const walks = ids.some((id) => rarely.grove.moving(id, time) && rarely.grove.pausesUntil(id, time) === undefined);
      if (walks || time >= next) {
        rarely.grove.advance(time, inView);
        asked++;
      }
      next = rarely.grove.nextDecision(time, inView);
      for (const id of ids) {
        const position = often.grove.position(id, time);
        assert.deepEqual(rarely.grove.position(id, time), position, `${id} at ${time}, seed ${seed}`);
        outings += id === "r0" && position.action === "walk";
        bows += !!position.nod;
      }
      turns++;
    }
    assert(outings > 100, `seed ${seed}: ${outings} outing pictures`);
    assert(asked < turns * (states.length < 5 ? 0.97 : 1), `seed ${seed}: ${asked} of ${turns}`);
  }
  assert(bows > 30, `${bows} bow pictures across the simulated forests`);
});

test("whoever is called from the shelter while the way is taken sets off as soon as it is free, asked rarely or not", () => {
  let held = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const states = Array.from({ length: 4 + seed % 9 }, (_, index) =>
      (index < 4 ? index % 2 || seed % 3 : index % 3 === 0) ? "running" : "answered");
    const left = [false, true].map((rarely) => {
      const world = forest(states, { seed });
      const { grove, residents } = world;
      let next = 0, called, from;
      for (let turn = 1; turn < 30 * 60; turn++) {
        const time = world.time = turn / 30;
        if (called === undefined) {
          const paused = residents.findIndex(({ id }) => grove.pausesUntil(id, time) !== undefined);
          if (paused >= 0) {
            called = paused;
            from = { ...world.at(called), time };
            world.set(called, turn % 2 ? "answered" : "waiting");
          }
        }
        const walks = residents.some(({ id }) => grove.moving(id, time) && grove.pausesUntil(id, time) === undefined);
        // Until the call both are asked for every picture, so that both are called at the same moment.
        if (!rarely || walks || from?.time === time || called === undefined || time >= next) grove.advance(time, everywhere);
        next = grove.nextDecision(time, everywhere);
        if (!from) continue;
        if (apart(world.at(called), from) > 0.01) return time - from.time;
        assert.equal(grove.pausesUntil(`r${called}`, time), undefined, "the pause ends with the call");
      }
    });
    assert.equal(left[1], left[0], `seed ${seed}`);
    if (left[0] > 1) held++;
  }
  assert(held > 5, String(held));
});

test("resting residents keep leaving their log for different places without meeting anyone or getting stuck", () => {
  for (const seed of [1, 2, 3]) {
    // Three full sites with every mix, down to a site where all four sessions ended.
    const states = Array.from({ length: 12 }, (_, index) => index >= 8 || index % 2 ? "exited" : "running");
    const world = forest(states, { seed });
    const visits = states.map(() => []);
    const lastMove = states.map(() => 0);
    let walking = 0;
    world.run(420, (positions, time) => {
      assertApart(positions);
      for (const [index, position] of positions.entries()) {
        assertGround(position);
        if (states[index] !== "exited") continue;
        if (position.action === "walk") {
          lastMove[index] = time;
          walking = Math.max(walking, positions.filter(({ action }, n) => states[n] === "exited" && action === "walk").length);
          continue;
        }
        assert(time - lastMove[index] < 60, `r${index} is stuck at ${time}`);
        const stop = `${position.action} ${position.x.toFixed(1)} ${position.z.toFixed(1)}`;
        if (visits[index].at(-1) !== stop) visits[index].push(stop);
      }
    });
    assert(walking >= 2);
    const routes = visits.filter((_, index) => states[index] === "exited");
    for (const route of routes) {
      assert(new Set(route).size >= 6, route.join(" / "));
      assert(route.filter((stop) => stop.startsWith("rest")).length >= 2);
      assert(route.some((stop) => stop.startsWith("stand")));
    }
    assert.equal(new Set(routes.map((route) => route.slice(0, 5).join())).size, routes.length);
    const stops = routes.flat();
    assert(stops.some((stop) => stop.startsWith(`stand ${bridgeX.toFixed(1)}`)));
  }
});

test("only a confirmed exit starts a rest, even when a quiet session has run for a long time", () => {
  const world = forest(Array(8).fill("running"));
  world.run(300, (positions) => assert(positions.slice(4).every(({ action }) => action === "work")));
  world.set(5, "unknown");
  world.run(60, (positions) => assert.equal(positions[5].action, "work"));
  world.set(5, "exited");
  world.run(0.5);
  assert.equal(world.at(5).action, "walk");
  assert(world.run(30, (positions) => positions[5].action === "rest" ? "stop" : undefined));
  const { slot } = world.residents[5];
  assert.equal(world.at(5).x, logPlace(slot.site, slot.bench).approach.at(-1).x);
});

test("a finished answer starts the same rest as an exit, and a later exit does not disturb it", () => {
  const walks = ["exited", "answered"].map((ending) => {
    const world = forest(Array(8).fill("running"), { seed: 5 });
    world.run(3);
    world.set(5, ending);
    const path = [];
    world.run(40, (positions) => { path.push(positions[5]); });
    if (ending === "answered") {
      assert(world.run(60, (positions) => positions[5].action === "walk" ? "stop" : undefined));
      const twin = world.at(5);
      world.set(5, "exited");
      assert.deepEqual(world.at(5), twin);
      world.run(0.2);
      assert.equal(world.at(5).action, "walk");
      assert.equal(world.grove.walkers.get("r5").goal, undefined);
    }
    return path;
  });
  assert.deepEqual(walks[1], walks[0]);
  assert(walks[1].some(({ action }) => action === "rest"));
});

test("a new request on the same session turns the resident back from where they are", () => {
  for (let seed = 1; seed <= 8; seed++) {
    const world = forest(["answered", "running", "answered", "running", "answered"], { seed });
    world.run(seed * 9.1);
    world.run(60, (positions) => positions[0].action === "walk" ? "stop" : undefined);
    world.run(0.6);
    let last = world.at(0);
    world.set(0, "running");
    assert(apart(world.at(0), last) < 1e-9);
    assert(world.run(60, (positions) => {
      assertApart(positions);
      assertGround(positions[0]);
      assert(apart(positions[0], last) < 0.2, "jumped");
      last = positions[0];
      return positions[0].action === "work" ? "stop" : undefined;
    }));
    assert(apart(world.at(0), world.residents[0].slot.worker) < 1e-6);
  }
});

test("a request right after an answer never makes a resident jump or leaves them resting", () => {
  for (const pause of [0, 0.05, 0.4, 2]) {
    const world = forest(Array(8).fill("running"), { kind: () => "haul", seed: 3 });
    // In the middle of a haul, with the load in their arms.
    world.run(2);
    let last = world.at(4);
    const steady = (positions) => {
      assertApart(positions);
      assert(apart(positions[4], last) < 0.2, `jumped ${pause}`);
      last = positions[4];
    };
    for (let turn = 0; turn < 4; turn++) {
      world.set(4, "answered");
      world.run(pause, steady);
      world.set(4, "running");
      world.run(pause, steady);
    }
    world.run(20, steady);
    assert.equal(world.at(4).action, "work");
    assert(!world.grove.moving("r4", world.time));
  }
});

test("restarting anywhere on a walk turns back from that very spot to the resident's own site", () => {
  for (let seed = 1; seed <= 12; seed++) {
    const world = forest(["exited", "running", "running", "running", "running"], { seed });
    world.run(seed * 7.3);
    world.run(60, (positions) => positions[0].action === "walk" ? "stop" : undefined);
    world.run(0.8);
    const before = world.at(0);
    world.set(0, "running");
    assert(apart(world.at(0), before) < 1e-9);
    let last = before;
    assert(world.run(60, (positions) => {
      assertApart(positions);
      assertGround(positions[0]);
      assert(apart(positions[0], last) < 0.2, "jumped");
      last = positions[0];
      return positions[0].action === "work" ? "stop" : undefined;
    }));
    const { worker } = world.residents[0].slot;
    assert(apart(world.at(0), worker) < 1e-6);
  }
});

test("a lone resident's way back to work never leads further along the abandoned walk", () => {
  const world = forest(["exited"], { seed: 5 });
  assert(world.run(600, ([position]) => position.action === "walk" && position.x < -2 && position.z > 4 ? "stop" : undefined));
  const from = world.at(0);
  world.set(0, "running");
  let last = from;
  assert(world.run(30, ([position]) => {
    if (position.z > 4.6) assert(position.x >= last.x - 1e-9);
    last = position;
    return position.action === "work" ? "stop" : undefined;
  }));
});

test("a restart on the bridge keeps going when work is already ahead", () => {
  const world = forest(["exited"], { seed: 2 });
  let last;
  assert(world.run(900, ([position]) => {
    const north = last && position.action === "walk" && position.z < last.z - 1e-3 && position.y > 0.2;
    last = position;
    return north ? "stop" : undefined;
  }));
  world.set(0, "running");
  assert(world.run(3, ([position]) => {
    assert(position.z < last.z, "stepped back");
    last = position;
    return position.y === 0 ? "stop" : undefined;
  }));
});

test("exits and restarts in crowded sites always settle without a collision", () => {
  const random = seeded(9);
  const world = forest(Array(16).fill("running"), { seed: 4 });
  const since = Array(16).fill(0);
  let slowest = 0;
  for (let round = 0; round < 150; round++) {
    const index = Math.floor(random() * 16);
    world.set(index, world.residents[index].state === "running" ? "exited" : "running");
    since[index] = world.time;
    world.run(4, (positions, time) => {
      assertApart(positions);
      for (const [index, position] of positions.entries()) {
        assertGround(position);
        // The shelter visits of the first site are the only walks of a running resident.
        if (index >= 4 && world.residents[index].state === "running" && position.action !== "work") {
          slowest = Math.max(slowest, time - since[index]);
        }
      }
    });
  }
  assert(slowest < 45, `${slowest}`);
});

test("reduced motion holds residents at their own bench seat or work spot, also when switched on mid-walk", () => {
  const states = Array.from({ length: 12 }, (_, index) => ["running", "exited", "answered"][index % 3]);
  const home = (world, index) => {
    const { slot, resting } = world.residents[index];
    return (resting ? stillRestPlace(slot) : workPlace(slot)).approach.at(-1);
  };
  const still = forest(states, { reduced: true });
  const before = still.all();
  assert(before.some(({ action, z }) => action === "rest" && z === treeBench.z));
  still.time = 500;
  assert.deepEqual(still.all(), before);
  before.forEach((position, index) => assert(apart(position, home(still, index)) < 1e-9));
  still.set(1, "running");
  assert(apart(still.at(1), home(still, 1)) < 1e-9);
  assert.equal(still.at(1).action, "work");
  still.set(2, "running");
  assert(apart(still.at(2), home(still, 2)) < 1e-9);
  assert.equal(still.at(2).action, "work");
  still.set(2, "answered");
  assert.equal(still.at(2).action, "rest");

  const world = forest(states, { seed: 8 });
  world.run(90);
  assert(world.all().some(({ action }) => action === "walk"));
  world.grove.settle(world.time);
  assertApart(world.all());
  world.all().forEach((position, index) => {
    assert(!world.grove.moving(`r${index}`, world.time));
    if (states[index] !== "running") assert(apart(position, home(world, index)) < 1e-9);
  });
  world.run(120, assertApart);
});

test("only confirmed resting residents visit the tree bench and anyone called gets up", () => {
  const world = forest(["running", "unknown", "answered", "exited", "answered"], { seed: 17 });
  let visitor = -1;
  const visits = new Set();
  world.run(300, (positions) => {
    assertApart(positions);
    for (const [index, position] of positions.entries()) {
      if (position.action !== "rest" || position.z !== treeBench.z) continue;
      assert(world.residents[index].resting);
      const site = Math.round(position.x / siteLength);
      assert([-1, 1].some((side) => apart(position, treePlace(site, side).approach.at(-1)) < 1e-6));
      assert.equal(position.y, treeBench.height - 0.66);
      visits.add(index);
      visitor = index;
    }
    return visits.size >= 2 && positions[visitor]?.z === treeBench.z ? "stop" : undefined;
  });
  assert(visits.size >= 2);
  world.set(visitor, "waiting");
  assert(world.run(60, (positions) => {
    assertApart(positions);
    return positions[visitor].action === "wave" ? "stop" : undefined;
  }));
});

test("tree benches keep the rocks and plants clear of the actual approach corners", () => {
  assert(nearTreeWalk(-4.23, -5.474, 0.31));
  assert(nearTreeWalk(4.54, -4.32, 0.32));
  assert(nearTreeWalk(1.37, -6.24, 0.32));
  assert(nearTreeWalk(5.13, -5.48, 0.31, false));
  assert(!nearTreeWalk(0, -7.5, 0.31));
});

test("nobody who rests off the trail is in the way of another resident who has to go back to work", () => {
  const places = restPlaces([0, 1]);
  const inTheWay = new Set(["trail", "bridge", "bank"]);
  for (const kind of workKinds) {
    const works = [0, 1, 2, 3].map((seat) => workPlace(workSlot({ kind, site: 1, seat })));
    for (const from of places) for (const work of works) {
      const path = pathBetween(from, work);
      for (const other of places) {
        if (other === from || inTheWay.has(other.kind)) continue;
        const at = other.approach.at(-1);
        path.slice(1).forEach((b, index) => {
          for (let t = 0; t <= 1; t += 0.05) {
            const a = path[index];
            const step = { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
            assert(apart(step, at) >= clearance, `${other.key} blocks ${from.key} at ${step.x}, ${step.z}`);
          }
        });
      }
    }
  }
});

test("two walks cannot claim the same tree seat", () => {
  const world = forest(["exited", "exited"]);
  const seat = treePlace(0, -1);
  const [first, second] = world.grove.walkers.values();
  assert(world.grove.go(first, seat, 0, [1.4]));
  assert.equal(world.grove.go(second, seat, 0, [1.4]), false);
});

const angleBetween = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
const postures = ["sit", "crouch", "doze", "nod", "tilt", "gaze", "swing", "stride", "recline"];

// What a viewer would see as a pop, a slide or a step through a seat, from one picture to the next.
function assertSmooth(before, now, label, step = 0.05) {
  const moved = apart(before, now);
  const share = step / 0.05;
  assert(moved < 0.13 * share, `${label} jumped ${moved}`);
  assert(Math.abs(before.y - now.y) < 0.08 * share, `${label} dropped`);
  assert(angleBetween(before.face, now.face) < 0.95 * share, `${label} spun from ${before.face} to ${now.face}`);
  for (const key of postures) {
    assert(Math.abs((before[key] ?? 0) - (now[key] ?? 0)) < 0.34 * share, `${label} ${key} ${before[key]} to ${now[key]}`);
  }
  if (moved < 1e-6) return;
  // Nobody shuffles along while crouching, and only a seat is entered backwards.
  assert(!(before.crouch > 0.02), `${label} slid while crouching`);
  const seated = [before, now].filter(({ sit }) => sit > 0);
  for (const { face, seat } of seated) {
    assert(angleBetween(face, seat === "creek" ? creekLedge.face : 0) < 0.01, `${label} did not turn before sitting`);
  }
  if (!seated.length && angleBetween(before.face, now.face) < 1e-6) {
    assert(angleBetween(now.face, Math.atan2(now.x - before.x, now.z - before.z)) < 0.35, `${label} walked sideways`);
  }
}

test("a rest is one unbroken movement: walk up, turn, sit or crouch, get up and walk on", () => {
  for (const seed of [1, 2, 3, 4]) {
    const states = Array.from({ length: 8 }, (_, index) => index % 4 === 1 ? "running" : "answered");
    const world = forest(states, { seed });
    let last = world.all();
    const seen = new Set();
    world.run(260, (positions) => {
      positions.forEach((position, index) => {
        if (states[index] === "running") return;
        assertSmooth(last[index], position, `r${index}`);
        if (position.sit > 0 && position.sit < 1) seen.add(position.z < treeBench.z + 1 ? "tree" : position.z > 4 ? "shelter" : "log");
        if (position.crouch === 1) seen.add("crouch");
      });
      last = positions;
    });
    for (const kind of ["tree", "shelter", "log", "crouch"]) assert(seen.has(kind), `${kind} ${seed}`);
  }
});

test("a call in the middle of sitting down, dozing, crouching or a greeting never makes a resident pop", () => {
  const moments = {
    sitting: ({ sit }) => sit > 0.4 && sit < 0.8,
    dozing: ({ doze }) => doze > 0.9,
    crouching: ({ crouch }) => crouch > 0.9,
    bending: ({ crouch }) => crouch > 0.3 && crouch < 0.7,
    greeting: ({ nod }) => nod > 0.5,
    striding: ({ action, stride }) => action === "walk" && Math.abs(stride) > 0.5,
  };
  for (const [name, moment] of Object.entries(moments)) {
    // Walks are called back in both directions.
    for (const [next, seed] of ["running", "waiting"].flatMap((next) => [4, 9, 11].map((seed) => [next, seed]))) {
      const step = 0.02;
      const world = forest(["answered", "answered", "answered", "answered"], { seed, step });
      // By now they are out in different places, on their way to and fro.
      world.run(seed * 9);
      let who = -1;
      assert(world.run(900, (positions) => (who = positions.findIndex(moment)) >= 0 ? "stop" : undefined), name);
      let last = world.all();
      const others = last.length;
      world.set(who, next);
      assert(world.run(60, (positions) => {
        for (let index = 0; index < others; index++) {
          // Whoever waits turns to the user at once.
          const before = index === who && next === "waiting" && positions[index].action !== "walk"
            ? { ...last[index], face: positions[index].face } : last[index];
          assertSmooth(before, positions[index], `${name} ${next} r${index}`, step);
        }
        last = positions;
        return positions[who].action === (next === "running" ? "work" : "wave") ? "stop" : undefined;
      }), `${name} ${next}`);
      for (const key of ["sit", "crouch", "doze", "nod"]) assert(!world.at(who)[key], `${name} left ${key}`);
    }
  }
});

const pastimes = {
  creek: ({ seat, sit = 0 }) => seat === "creek" ? sit : 0,
  sky: ({ recline = 0 }) => recline,
};

test("free time includes soaking feet at the creek and watching the sky from the meadow", () => {
  const world = forest(["answered", "answered", "exited", "running"], { seed: 31 });
  const visited = new Set();
  const done = new Set();
  let last = world.all();
  world.run(450, (positions) => {
    for (const [index, position] of positions.entries()) {
      for (const kind of Object.keys(pastimes)) {
        const key = `${index}/${kind}`;
        const progress = pastimes[kind](position);
        if (progress) {
          assert(index < 3, "only a resident on a confirmed break takes a pastime");
          assertSmooth(last[index], position, key);
          if (progress === 1) visited.add(key);
        } else if (visited.has(key) && position.action === "walk" && apart(last[index], position) > 0) {
          done.add(kind);
        }
      }
    }
    assertApart(positions);
    last = positions;
    if (done.size === 2) return "stop";
  });
  assert.deepEqual([...done].sort(), ["creek", "sky"]);
});

test("a second walker cannot claim a leisure spot while another is on the way", () => {
  for (const kind of Object.keys(pastimes)) {
    const world = forest(["answered", "answered"]);
    const place = restPlaces([0]).find((place) => place.kind === kind);
    assert(place, kind);
    const [first, second] = world.grove.walkers.values();
    assert(world.grove.go(first, place, 0, [1.4]), kind);
    assert.equal(world.grove.go(second, place, 0, [1.4]), false, kind);
    assert.notEqual(second.frames.at(-1).place.key, place.key);
  }
});

test("a session can recall a resident halfway down or resting at either leisure spot", () => {
  const calls = ["running", "waiting"].flatMap((state) => [false, true].map((settled) => ({ state, settled })));
  for (const [kind, progress] of Object.entries(pastimes)) {
    for (const { state, settled } of calls) {
      const world = forest(["answered"], { seed: 19, step: 0.02 });
      const [walker] = world.grove.walkers.values();
      const place = restPlaces([0]).find((place) => place.kind === kind);
      assert(world.grove.go(walker, place, 0, [1.4]), kind);
      world.grove.arrive(walker, place);
      assert(world.run(40, ([position]) => {
        const share = progress(position);
        if (settled ? share === 1 : share > 0.4 && share < 0.6) return "stop";
      }), `${kind} ${state}`);
      let last = world.at(0);
      if (state === "waiting") {
        const { isClear } = world.grove;
        world.grove.isClear = () => false;
        world.set(0, state);
        assert.equal(world.at(0).face, last.face, "no turn while the route is occupied");
        world.grove.isClear = isClear;
      }
      world.set(0, state);
      assert.equal(progress(world.at(0)), progress(last), "recall starts in the same pose");
      assert(world.run(40, ([position]) => {
        assertSmooth(state === "waiting" && position.action === "wave" ? { ...last, face: position.face } : last,
          position, `${kind} ${state}`, 0.02);
        if (kind === "sky" && progress(last) > 0.02) assert(apart(last, position) < 1e-6);
        last = position;
        if (position.action === (state === "running" ? "work" : "wave")) return "stop";
      }), `${kind} ${state}`);
      assert.equal(progress(world.at(0)), 0);
    }
  }
});

test("new pastimes hold still in the middle and reduced motion returns to the assigned bench", () => {
  for (const [kind, progress] of Object.entries(pastimes)) {
    const world = forest(["answered"], { seed: 39 });
    assert(world.run(440, ([position]) => {
      if (progress(position) === 1 && !world.grove.moving("r0", world.time)) return "stop";
    }), kind);
    const still = world.at(0);
    world.run(1, ([position]) => assert.deepEqual(position, still));
    if (kind === "sky") {
      const [walker] = world.grove.walkers.values();
      assert.equal(world.grove.nextDecision(world.time, everywhere), walker.stay.until);
      assert(world.grove.moving("r0", walker.stay.until), "the rise wakes the forest");
    }
    world.grove.settle(world.time);
    assert.equal(progress(world.at(0)), 0);
    assert.equal(world.at(0).seat, "log");
  }
});

test("a campfire has room for three and yields to work, a caller and rain", () => {
  const world = forest(Array(5).fill("answered"), { seed: 41 });
  const fire = (position) => position.look === "fire";
  world.grove.setOutdoors(false, true, false, 0);
  assert(world.run(90, (positions) => {
    assertApart(positions);
    if (positions.filter(fire).length === 3) return "stop";
  }), "three residents sit together");
  const guests = world.all().flatMap((position, index) => fire(position) ? [index] : []);
  const [called, working, staying] = guests;
  const before = world.at(working);
  // A busy approach can keep them in place for a moment after the call.
  const go = world.grove.go;
  world.grove.go = () => false;
  world.residents[called] = { ...world.residents[called], waiting: true };
  world.set(working, "running");
  assert(guests.slice(0, 2).every((index) => !world.at(index).snack), "both put their props down right away");
  world.grove.go = go;
  world.run(2);
  assert(apart(world.at(working), before) > 0.3, "new work starts the trip back right away");
  assert(fire(world.at(staying)));

  world.grove.setOutdoors(false, true, true, world.time);
  world.run(5);
  assert(!world.at(staying).snack, "the shower interrupts a long visit");
  world.run(30, (positions) => assertApart(positions));
  assert(world.all().every((position) => !position.snack));
  assert.equal(world.at(called).action, "wave");
  assert.equal(world.at(working).action, "work");
});

test("a picnic shares the blanket, and the user's spot stays free even when motion pauses", () => {
  const world = forest(["answered", "answered"], { seed: 41 });
  assert(world.run(90, (positions) => {
    if (positions.every(({ snack, look }) => snack === "tea" && look !== "fire")) return "stop";
  }), "both share the blanket by day");
  assertApart(world.all());

  const occupied = fireSeats[0].approach.at(-1);
  const grove = new Grove(seeded(41), (step) => apart(step, occupied) < 0.62);
  grove.setOutdoors(false, true, false, 0);
  grove.update(world.residents, 0, false);
  let sharing = false;
  for (let time = 0; time <= 60; time += 0.05) {
    grove.advance(time, everywhere);
    const poses = world.residents.map(({ id }) => grove.position(id, time));
    assert(poses.every((position) => !position.snack || apart(position, occupied) > 0.9));
    sharing ||= poses.every(({ look }) => look === "fire");
  }
  assert(sharing, "the other two fire seats can still be used");
  grove.settle(60);
  for (const { id } of world.residents) {
    const pose = grove.position(id, 60);
    assert.equal(pose.look, "fire");
    assert(apart(pose, occupied) > 0.9, "settling leaves the user's place empty");
    assert.deepEqual(grove.position(id, 70), pose);
    assert(!grove.moving(id, 60));
  }
});

test("steps cover the ground that is walked, and the legs are together when a walk ends", () => {
  const stepsOf = (speed) => {
    const world = forest(["exited"]);
    const [walker] = world.grove.walkers.values();
    assert(world.grove.go(walker, restPlaces([0]).find(({ key }) => key === "trail/1"), 0, [speed]));
    let steps = 0, last = 0;
    world.grove.advance = () => {};
    world.run(30, ([{ stride = 0 }]) => {
      if (Math.sign(stride) !== Math.sign(last) && stride) steps++;
      if (stride) last = stride;
    });
    assert(!world.at(0).stride);
    return steps;
  };
  assert(stepsOf(1) > 8);
  assert(Math.abs(stepsOf(1) - stepsOf(2)) <= 1);
});

test("resting residents keep their own time, and the picture can stay still between their small movements", () => {
  const world = forest(Array(4).fill("answered"), { seed: 12 });
  const downs = world.residents.map(() => []);
  let seated = 0, still = 0;
  let last = world.all();
  world.run(400, (positions) => {
    positions.forEach((position, index) => {
      if (position.sit === 1 && last[index].sit < 1) downs[index].push(world.time);
      if (position.action !== "rest") return;
      seated++;
      if (!world.grove.moving(`r${index}`, world.time)) still++;
    });
    last = positions;
  });
  assert(still > seated * 0.4, `${still} of ${seated}`);
  assert(still < seated * 0.95, "nobody moves while seated");
  const all = downs.flat().sort((a, b) => a - b);
  assert(all.length > 12);
  assert(all.filter((time, index) => index && time - all[index - 1] < 0.2).length <= 2, "they sit down in step");
});

test("nothing moves in a resident who rests without grove.moving saying so", () => {
  const world = forest(Array(4).fill("answered"), { seed: 21 });
  let last = world.all();
  let quiet = world.residents.map(() => false);
  world.run(300, (positions) => {
    positions.forEach((position, index) => {
      if (quiet[index] && !world.grove.moving(`r${index}`, world.time)) assert.deepEqual(position, last[index]);
    });
    quiet = world.residents.map(({ id }) => !world.grove.moving(id, world.time));
    last = positions;
  });
});

test("neighbors on one bench turn their heads and bow in turn, without getting up or raising a hand", () => {
  const world = forest(["answered", "exited"]);
  const [one, other] = [...world.grove.walkers.values()];
  world.grove.stop(one, logPlace(0, 1), 0);
  world.grove.stop(other, logPlace(0, 2), 0);
  // Those who already sat there when the forest opened do not all greet at once.
  world.run(2, (positions) => assert(positions.every(({ look }) => look !== "company")));
  world.grove.stop(other, logPlace(0, 3), world.time);
  assert(world.grove.go(other, logPlace(0, 2), world.time, [1.4]));
  world.grove.arrive(other, logPlace(0, 2));
  one.next = 60;
  const bows = [[], []];
  let greeted = false;
  assert(world.run(12, (positions, time) => {
    const [a, b] = positions;
    if (b.look === "company") {
      greeted = true;
      for (const position of positions) {
        assert.equal(position.action, "rest");
        assert.equal(position.face, 0);
      }
    }
    positions.forEach(({ nod }, index) => { if (nod > 0.8) bows[index].push(time); });
    if (greeted && a.gaze > 0.8) assert(b.gaze < -0.8);
    return greeted && b.look !== "company" ? "stop" : undefined;
  }));
  assert(bows.every((times) => times.length));
  // The one who has just sat down bows first.
  assert(bows[1][0] < bows[0][0] - 0.2);
  assert(bows[0][0] < bows[1].at(-1) + 0.5);
  // Reduced motion ends a greeting at once.
  one.encountered = other.encountered = false;
  other.next = 60;
  assert(world.run(8, ([{ gaze }]) => gaze > 0.8 ? "stop" : undefined));
  world.grove.settle(world.time);
  for (const id of ["r0", "r1"]) {
    assert(!world.grove.position(id, world.time, true).gaze);
    assert(!world.grove.moving(id, world.time));
  }
});

test("a glance at the flowers is a crouch that ends before the resident leaves, and reduced motion has none", () => {
  const world = forest(["answered"], { seed: 3 });
  let crouched = 0;
  world.run(400, ([position]) => {
    if (!position.crouch) return;
    crouched = Math.max(crouched, position.crouch);
    assert.notEqual(position.look, "creek");
  });
  assert.equal(crouched, 1);
  const still = forest(["answered", "exited", "answered", "exited"], { reduced: true });
  still.time = 300;
  for (const position of still.all()) {
    assert.equal(position.sit, 1);
    for (const key of ["crouch", "doze", "nod", "tilt", "gaze", "swing", "stride"]) assert(!position[key], key);
  }
  // Also when the preference changes in the middle of a crouch.
  assert(world.run(400, ([{ crouch }]) => crouch === 1 ? "stop" : undefined));
  world.grove.settle(world.time);
  const position = world.grove.position("r0", world.time, true);
  assert.deepEqual([position.action, position.sit, position.crouch ?? 0], ["rest", 1, 0]);
  assert(!world.grove.moving("r0", world.time));
});

test("nobody leaves a seat for pleasure while another resident waits for a clear way back to work", () => {
  const world = forest(Array(4).fill("answered"), { seed: 4 });
  world.run(40);
  const { grove } = world;
  const isClear = grove.isClear.bind(grove);
  const called = grove.walkers.get("r0");
  grove.isClear = (walker, ...rest) => walker !== called && isClear(walker, ...rest);
  world.set(0, "running");
  let left = 0;
  let last = world.all();
  const watch = (positions) => {
    positions.slice(1).forEach(({ action }, index) => { left += action === "walk" && last[index + 1].action === "rest"; });
    last = positions;
  };
  world.run(40, watch);
  assert.equal(left, 0);
  grove.isClear = isClear;
  assert(world.run(40, (positions) => { watch(positions); return positions[0].action === "work" ? "stop" : undefined; }));
  assert(left > 0);
});

test("confirmed rest includes short stops facing flowers and the creek, then the walk resumes", () => {
  const world = forest(["answered"], { seed: 3 });
  const glances = new Set();
  let began = 0;
  let lastLook;
  world.run(240, ([position], time) => {
    if (position.look !== lastLook) {
      if (lastLook) assert(time - began >= 1.4 && time - began <= (lastLook === "flowers" ? 9 : 4.1));
      if (position.look) {
        began = time;
        glances.add(position.look);
      }
      lastLook = position.look;
    }
    if (position.look) assert.equal(position.action, "stand");
  });
  assert.deepEqual([...glances].sort(), ["creek", "flowers"]);
});

test("neighbors can face each other briefly at a flower patch, and a wait interrupts the encounter", () => {
  const world = forest(["answered", "exited"]);
  const spots = restPlaces([0]).filter(({ key }) => key === "side/0/1" || key === "trail/1");
  assert.equal(spots.length, 2);
  const [one, other] = [...world.grove.walkers.values()];
  world.grove.stop(one, spots[0], 0);
  world.grove.stop(other, spots[1], 0);
  world.run(1);
  const [a, b] = world.all();
  assert.equal(a.look, "company");
  assert.equal(b.look, "company");
  assert(Math.cos(a.face - Math.atan2(b.x - a.x, b.z - a.z)) > 0.99);
  assert(Math.cos(b.face - Math.atan2(a.x - b.x, a.z - b.z)) > 0.99);
  assertApart([a, b]);
  world.set(0, "waiting");
  assert.notEqual(world.at(0).look, "company");
  assert.notEqual(world.at(1).look, "company");
  assert(world.run(20, ([position]) => position.action === "wave" ? "stop" : undefined));
});

test("watering falls before the flowers bend, and both are still with reduced motion", () => {
  const at = (phase, steady = false) => wateringPose(phase * 2.8, 0, steady);
  assert(at(0.31).pour > 0.9);
  assert.equal(at(0.31).sway, 0);
  assert(at(0.49).sway > 0.04);
  assert.equal(at(0.94).sway, 0);
  assert.deepEqual(at(0.49, true), { pour: 0, flow: 0, sway: 0 });
});

test("a resident turns to the user when a blocked way delays their return from a glance", () => {
  const world = forest(["answered"], { seed: 3 });
  assert(world.run(240, ([position]) => position.look === "flowers" ? "stop" : undefined));
  const before = world.at(0);
  const isClear = world.grove.isClear;
  world.grove.isClear = () => false;
  world.set(0, "waiting");
  assert.deepEqual(world.at(0), { ...before, face: 0, look: undefined });
  world.grove.isClear = isClear;
  assert(world.run(35, ([position]) => position.action === "wave" ? "stop" : undefined));
});

test("4, 12 and 100 allocated residents keep clear while working, walking and sitting", () => {
  for (const count of [4, 12, 100]) {
    const rooms = Array.from({ length: count }, (_, index) => ({
      id: String(index), project: "grove", state: index % 4 === 2 ? "exited" : "running",
    }));
    const slots = new Map(reserveSeats([], rooms, true).map((seat) => [seat.id, workSlot(seat)]));
    const residents = rooms.map(({ id, state }) => ({
      id, state, slot: slots.get(id), resting: state === "exited" || Number(id) % 7 === 0,
    }));
    const grove = new Grove(seeded(count));
    grove.update(residents, 0, false);
    for (let time = 0; time < 90; time += 0.05) {
      const focus = Math.floor(time / 15) % 6 * 5 * siteLength;
      grove.advance(time, (id) => Math.abs(slots.get(id).origin - focus) < siteLength * 2);
      assertApart(residents.map(({ id }) => grove.position(id, time)));
    }
  }
});

test("residents out of view stay where they are and leave the shared way free", () => {
  let near = true;
  const world = forest(Array(12).fill("exited"), { seed: 6, inView: () => near });
  world.run(60);
  near = false;
  world.run(120);
  const before = world.all();
  for (const { z, x } of before) assert(Math.abs(z - walkZ(x)) > 0.5);
  world.run(60);
  assert.deepEqual(world.all(), before);
});

test("a visitor leaves when the worksite they are resting at is removed", () => {
  const world = forest(["exited", "running", "running", "running", "running"], { seed: 3 });
  const visiting = ([position]) => position.action === "rest" && Math.abs(position.x - siteLength) < 3 ? "stop" : undefined;
  assert(world.run(2000, visiting));
  world.residents.pop();
  world.grove.update(world.residents, world.time, false);
  assert.equal(world.at(0).action, "stand");
  // There is nothing left to get up from.
  const { x, z } = world.at(0);
  assert(world.run(30, ([position]) => {
    assert(!position.sit && position.y === 0);
    return apart(position, { x, z }) > 0.5 ? "stop" : undefined;
  }));
});

test("whoever needs the user walks back from a rest or stroll and waves at their own site until it is over", () => {
  for (let seed = 1; seed <= 6; seed++) {
    const world = forest(["answered", "running", "answered", "running", "answered"], { seed });
    world.run(seed * 8.3);
    world.run(60, (positions) => positions[0].action === "walk" ? "stop" : undefined);
    world.run(0.6);
    let last = world.at(0);
    const steady = (positions) => {
      assertApart(positions);
      assertGround(positions[0]);
      assert(apart(positions[0], last) < 0.2, "jumped");
      last = positions[0];
    };
    world.set(0, "waiting");
    assert(world.run(60, (positions) => { steady(positions); return positions[0].action === "wave" ? "stop" : undefined; }));
    const { worker } = world.residents[0].slot;
    assert(apart(world.at(0), worker) < 1e-6);
    // Neither the shared shelter nor a stroll takes them away, however long it lasts.
    world.run(120, (positions) => {
      steady(positions);
      assert.deepEqual([positions[0].action, positions[0].face], ["wave", 0]);
    });
    // Answered: the same rest as before. A new wait calls them back again.
    world.set(0, "answered");
    assert(world.run(60, (positions) => { steady(positions); return positions[0].action === "rest" ? "stop" : undefined; }));
    world.set(0, "waiting");
    assert(world.run(60, (positions) => { steady(positions); return positions[0].action === "wave" ? "stop" : undefined; }));
    world.set(0, "running");
    world.run(5, (positions) => { steady(positions); assert.equal(positions[0].action, "work"); });
    world.set(0, "waiting");
    world.set(0, "exited");
    assert(world.run(60, (positions) => { steady(positions); return positions[0].action === "rest" ? "stop" : undefined; }));
  }
});

test("a wait in the middle of a haul or a shelter visit starts and ends without a jump", () => {
  for (const pause of [0, 0.05, 0.7, 4]) {
    const world = forest(Array(8).fill("running"), { kind: () => "haul", seed: 3 });
    world.run(2);
    let last = world.at(4);
    const steady = (positions) => {
      assertApart(positions);
      assert(apart(positions[4], last) < 0.2, `jumped ${pause}`);
      last = positions[4];
    };
    for (let turn = 0; turn < 4; turn++) {
      world.set(4, "waiting");
      world.run(pause, steady);
      assert.notEqual(world.at(4).action, "work");
      assert(!world.at(4).carrying);
      world.set(4, "running");
      world.run(pause + 1.3, steady);
    }
    world.run(20, steady);
    assert.equal(world.at(4).action, "work");
  }
  const world = forest(Array(4).fill("running"));
  let visitor = -1;
  assert(world.run(240, (positions) => {
    visitor = positions.findIndex(({ action, z }) => action === "stand" && z > creekZ(bridgeX));
    return visitor >= 0 ? "stop" : undefined;
  }));
  world.set(visitor, "waiting");
  assert(world.run(30, (positions) => positions[visitor].action === "wave" ? "stop" : undefined));
});

test("residents who wait together wave at different moments, and each one keeps waving", () => {
  let together = 0, samples = 0;
  const swung = Array(12).fill(0);
  for (let time = 0; time < 60; time += 0.05) {
    const swings = swung.map((_, index) => waveSwing(time, index));
    swings.forEach((swing, index) => {
      assert(Math.abs(swing) <= 1);
      assert(Math.abs(swing - waveSwing(time + 0.03, index)) < 0.4, "jerk");
      swung[index] += Math.abs(swing) > 0.5;
    });
    samples++;
    // The first four share one site.
    together += swings.slice(0, 4).every((swing) => swing > 0.5) || swings.slice(0, 4).every((swing) => swing < -0.5);
  }
  assert(swung.every((count) => count > samples * 0.2));
  assert(together < samples * 0.02, `${together}`);
});

test("reduced motion keeps whoever needs the user at their own site, turned to the front", () => {
  const world = forest(["answered", "waiting", "running", "exited"], { reduced: true });
  assert.equal(world.at(1).action, "wave");
  world.set(0, "waiting");
  assert(apart(world.at(0), world.residents[0].slot.worker) < 1e-9);
  assert.equal(world.at(0).action, "wave");
  world.set(0, "answered");
  assert.equal(world.at(0).action, "rest");
});
