// Where the user's own resident can walk: over the bridge, around the worksites, and near everybody.
import assert from "node:assert/strict";
import { test } from "node:test";
import { benchSpot, bridgeX, creekLedge, creekWidth, creekZ, fishingCreekZ, logBench, siteLength, skyMat, treeBench, walkZ, waysideFlowers, workSlot } from "../src/commons.ts";
import { Ground } from "../src/ground.ts";
import { room, talkReach, Wanderer } from "../src/wanderer.ts";

const kinds = ["chop", "haul", "water", "fish", "gather", "cook"];
const gap = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const forest = (...sites) => sites.flatMap((kind, site) => [0, 1, 2, 3].map((seat) => workSlot({ kind, site, seat })));
const worker = ({ origin, worker }) => ({ x: origin + worker.x, z: worker.z });

// Every few centimeters of a way, with where it begins.
function* along(from, way, stride = 0.05) {
  for (const to of way) {
    const steps = Math.max(1, Math.ceil(gap(from, to) / stride));
    for (let step = 0; step <= steps; step++) yield { x: from.x + (to.x - from.x) * step / steps, z: from.z + (to.z - from.z) * step / steps };
    from = to;
  }
}

test("the player's resident can walk past either leisure spot without crossing its furniture", () => {
  const ground = new Ground(forest("fish"));
  for (const { x, z, reach, rise } of [
    { x: skyMat.x, z: skyMat.z - 0.15, reach: 1.47, rise: 0 },
    { x: creekLedge.x, z: creekLedge.z + 0.37, reach: 1.2, rise: 0.44 },
  ]) {
    const left = { x: x - 1.55, z }, right = { x: x + reach, z: z + rise };
    assert(ground.free(left) && ground.free(right));
    assert.equal(ground.free({ x, z }), false);
    assert.equal(ground.open(left, right), false);
    assert.equal(ground.open(right, left), false);
    const route = ground.way(left, right);
    assert(route?.length > 1);
    assert.deepEqual(route.at(-1), right);
    for (const point of along(left, route)) assert(ground.free(point), JSON.stringify(point));
  }
});

test("line checks agree with closely spaced points in either direction", (t) => {
  let seed = 0x71f95;
  const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223 | 0) >>> 0) / 2 ** 32;
  const layouts = [[], ...kinds.map((kind, i) => [[0, kind], [2, kinds[(i + 1) % kinds.length]]]),
    kinds.map((kind, site) => [site, kind])];
  let open = 0;
  let closed = 0;
  let blockedEnds = 0;
  let sampledMoreClosely = 0;
  const falseClosures = [];
  const blockedPoint = (ground, from, to, stride) => {
    const steps = Math.ceil(gap(from, to) / stride);
    for (let step = 1; step < steps; step++) {
      const share = step / steps;
      const at = { x: from.x + (to.x - from.x) * share, z: from.z + (to.z - from.z) * share };
      if (!ground.free(at)) return at;
    }
  };

  for (const layout of layouts) {
    const slots = layout.flatMap(([site, kind]) => [0, 1, 2, 3].map((seat) => workSlot({ kind, site, seat })));
    const ground = new Ground(slots);
    const creek = (x) => {
      const site = Math.round(x / siteLength);
      return layout.some(([index, kind]) => index === site && kind === "fish") ? fishingCreekZ(x, site * siteLength) : creekZ(x);
    };
    const compare = (from, to) => {
      if (!ground.free(from) || !ground.free(to)) {
        assert(!ground.open(from, to) && !ground.open(to, from), JSON.stringify({ layout, from, to }));
        blockedEnds++;
        return;
      }
      const forward = ground.clearLine(from, to);
      const backward = ground.clearLine(to, from);
      const describe = (at) => JSON.stringify({ layout, from, to, at, forward, backward });
      let blocked = blockedPoint(ground, from, to, 0.002);
      // An exact test can see an intersection between samples, especially at a grazing corner.
      if (!blocked && !forward && !backward) {
        blocked = blockedPoint(ground, from, to, 0.00002);
        if (blocked) sampledMoreClosely++;
      }
      if (blocked) {
        assert(!forward && !backward, describe(blocked));
        closed++;
      } else if (forward && backward) open++;
      else falseClosures.push(describe());
    };
    const centers = [
      { x: bridgeX, z: creek(bridgeX) }, { x: bridgeX, z: creek(bridgeX) - 1.45 },
      { x: bridgeX, z: creek(bridgeX) + 1.45 }, benchSpot,
      ...[-1, 1].flatMap((side) => [0.47, 1.2].map((offset) => {
        const x = bridgeX + side * offset;
        return { x, z: creek(x) - 1.45 };
      })),
      ...[-1, 1].map((side) => ({ x: benchSpot.x + side * 3, z: 7 })),
      { x: -7, z: 6 }, { x: 7.4, z: 6 }, { x: ground.west, z: -2.6 }, { x: ground.east, z: -4.6 },
      ...slots.filter(({ seat, kind }) => seat === 0 || kind === "fish").map(worker),
    ];
    for (const site of [0, ...layout.map(([site]) => site)]) {
      const x = site * siteLength;
      centers.push({ x, z: logBench.z }, { x, z: treeBench.z }, { x: x + siteLength / 2, z: -4.6 });
      for (const side of [-1, 1]) {
        centers.push({ x: x + side * waysideFlowers.x, z: waysideFlowers.z });
        const bankX = x + side * 4.5;
        centers.push({ x: bankX, z: creek(bankX) + side * (creekWidth(bankX) + 0.3) });
      }
    }
    for (let i = 0; i < 4000; i++) {
      const center = centers[i % centers.length];
      const radius = [0.55, 1.5, 4, 9][Math.floor(random() * 4)];
      const point = () => ({ x: center.x + (random() - 0.5) * radius * 2, z: center.z + (random() - 0.5) * radius * 2 });
      compare(point(), point());
    }
  }
  t.diagnostic(`${open} open, ${closed} blocked between endpoints, ${blockedEnds} blocked at endpoints`);
  t.diagnostic(`${sampledMoreClosely} found by finer sampling, ${falseClosures.length} false closures`);
  assert(open > 3000 && closed > 1000, "both clear and blocked ground are exercised");
  assert.equal(falseClosures.length, 0, falseClosures.slice(0, 4).join("\n"));
});

test("a line through the exact corner of the shelter yard is blocked", () => {
  const ground = new Ground();
  for (const side of [-1, 1]) {
    const x = benchSpot.x + side * 3;
    const from = { x: x + side * 0.5, z: 6.5 };
    const to = { x: x - side * 0.5, z: 7.5 };
    assert(ground.free(from) && ground.free(to) && !ground.free({ x, z: 7 }));
    assert(!ground.open(from, to) && !ground.open(to, from), JSON.stringify({ from, to }));
  }
});

test("each part of the way is walkable, including where arrow keys can go", () => {
  let seed = 71;
  const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223 | 0) >>> 0) / 2 ** 32;
  for (const sites of [[], ...kinds.map((kind) => [kind]), kinds, ["fish", "chop", "fish"]]) {
    const ground = new Ground(forest(...sites));
    const nearFlower = [{ x: -3.58, z: -1.40 }, { x: -3.58, z: -0.42 }, { x: -3.91, z: -1.28 }, { x: -3.88, z: -1.32 }];
    const spot = () => ground.nearest({ x: ground.west + (ground.east - ground.west) * random(), z: -5.8 + 13.5 * random() });
    const check = (from, to, reachable = true) => {
      const way = ground.way(from, to);
      if (reachable) assert(way.length && gap(way.at(-1), to) < 0.01, JSON.stringify({ sites, from, to, end: way.at(-1) }));
      for (const at of along(from, way, 0.008)) {
        assert(ground.free(at), JSON.stringify({ sites, from, to, at, way }));
      }
    };
    for (const from of nearFlower) for (const to of nearFlower) {
      if (ground.free(from) && ground.free(to)) check(from, to);
    }
    for (let i = 0; i < 52; i++) {
      const from = spot();
      if (i < 26) {
        // Walk from arbitrary off-grid places with the same steps as direction keys.
        const me = new Wanderer(from, ground);
        const angle = random() * 2 * Math.PI;
        for (let j = 0; j < 4; j++) me.hop({ x: Math.cos(angle), z: Math.sin(angle) }, []);
        check(from, { x: me.x, z: me.z });
      } else check(from, spot(), false);
    }
  }
});

test("the creek is crossed on the bridge and nowhere else", () => {
  const ground = new Ground(forest("chop", "fish"));
  const channel = (x) => Math.round(x / 9.6) === 1 ? fishingCreekZ(x, 9.6) : creekZ(x);
  for (const x of [-6, 3, 6, 9.6, 14]) assert.equal(ground.free({ x, z: channel(x) }), false, `water at ${x}`);
  for (const [from, to] of [[{ x: -7, z: walkZ(-7) }, { x: 4, z: 6.4 }], [{ x: 15, z: walkZ(15) }, { x: -5, z: 6 }], [{ x: -4, z: 6.5 }, { x: -4, z: 0.5 }]]) {
    const way = ground.way(from, to);
    assert(gap(way.at(-1), to) < 0.01, JSON.stringify(way));
    let wet = 0;
    for (const spot of along(from, way)) {
      if (Math.abs(spot.z - channel(spot.x)) > creekWidth(spot.x)) continue;
      wet++;
      assert(Math.abs(spot.x - bridgeX) < 0.55, JSON.stringify(spot));
    }
    assert(wet > 10, "the way did cross the creek");
  }
});

test("nobody walks through worksites, seats or trees", () => {
  for (const kind of kinds) {
    const slots = forest(kind, kind);
    const ground = new Ground(slots);
    const solid = [
      ...slots.map(worker), { x: 0, z: logBench.z }, { x: 9.6, z: logBench.z }, { x: 0, z: treeBench.z }, benchSpot, { x: -9.3, z: -2.6 },
    ];
    for (const spot of solid) assert.equal(ground.free(spot), false, `${kind} ${JSON.stringify(spot)}`);
    const ends = [{ x: -8, z: 1 }, { x: -4.6, z: -5 }, { x: 4.8, z: -5 }, { x: 14.2, z: -5 }, { x: 14.4, z: 1 }];
    for (const from of ends) for (const to of ends) {
      if (from === to) continue;
      const way = ground.way(ground.nearest(from), ground.nearest(to));
      assert(gap(way.at(-1), to) < 1, `${kind} ${JSON.stringify([from, to, way.at(-1)])}`);
      for (const spot of along(ground.nearest(from), way)) {
        for (const thing of solid) assert(gap(spot, thing) > 0.45, `${kind} ${JSON.stringify([spot, thing])}`);
      }
    }
  }
});

test("a goal out of reach ends beside it", () => {
  const ground = new Ground(forest("chop"));
  const from = { x: -8, z: walkZ(-8) };
  for (const goal of [{ x: 4, z: creekZ(4) }, { x: 0, z: -3 }, { x: 0, z: -40 }, { x: 80, z: 1 }]) {
    const end = ground.way(from, ground.nearest(goal)).at(-1);
    assert(ground.free(end), JSON.stringify(end));
    const beside = ground.nearest(goal);
    assert(gap(end, beside) < 2, JSON.stringify([goal, end, beside]));
  }
});

test("every resident at work can be talked to from somewhere", () => {
  for (const kind of kinds) {
    const slots = forest(kind, "chop");
    const ground = new Ground(slots);
    const from = { x: -8, z: walkZ(-8) };
    for (const slot of slots.slice(0, 4)) {
      const at = worker(slot);
      let least = Infinity;
      for (let x = at.x - talkReach; x <= at.x + talkReach; x += 0.2) {
        for (let z = at.z - talkReach; z <= at.z + talkReach; z += 0.2) {
          if (gap({ x, z }, at) > least || !ground.free({ x, z })) continue;
          const end = ground.way(from, { x, z }).at(-1);
          if (gap(end, { x, z }) < 0.25) least = gap(end, at);
        }
      }
      assert(least < talkReach, `${kind} ${slot.index}: ${least}`);
    }
  }
});

test("every place on a log bench can be reached from the front", () => {
  for (const kind of kinds) {
    const ground = new Ground(forest(kind, "chop"));
    assert.equal(ground.seats.length, 8);
    for (const seat of ground.seats) {
      assert(ground.free(seat.front) && seat.front.z > seat.z && !ground.free(seat), `${kind} ${seat.key}`);
      const end = ground.way({ x: -8, z: walkZ(-8) }, seat.front).at(-1);
      assert(gap(end, seat.front) < 0.01, `${kind} ${seat.key}`);
    }
  }
  assert.equal(new Ground().seats.length, 4);
});

test("someone who stands in the way is walked around where there is room", () => {
  const ground = new Ground();
  const from = { x: 3.6, z: -2 };
  const to = { x: 8.6, z: -2 };
  const other = { x: 6, z: -2 };
  const near = (spot) => gap(spot, other) < 0.7;
  assert.equal(ground.way(from, to).length, 1);
  for (const spot of along(from, ground.way(from, to, near))) assert(gap(spot, other) > 0.6, JSON.stringify(spot));
});

test("places have the names of what is there", () => {
  const ground = new Ground(forest("cook", "fish"));
  assert.equal(ground.landmark({ x: bridgeX, z: creekZ(bridgeX) }), "bridge");
  assert.equal(ground.landmark({ x: 0, z: 1 }), "cook");
  assert.equal(ground.landmark({ x: 9.6, z: 1 }), "fish");
  assert.equal(ground.landmark({ x: 4.8, z: 1 }), "trail");
  assert.equal(ground.landmark({ x: -5, z: 6 }), "bank");
  assert.equal(ground.landmark({ x: benchSpot.x, z: benchSpot.z + 0.8 }), "shelter");
  assert.equal(new Ground().landmark({ x: 0, z: 0 }), "trail");
});

test("the user fishes and waters flowers beside the worksites, in reach and in nobody's way", () => {
  for (const village of [[], ...kinds.map((kind) => [kind, "chop"]), ["chop", "fish"]]) {
    const slots = forest(...village);
    const ground = new Ground(slots);
    const where = village.join() || "empty";
    const channel = (x) => village[Math.round(x / 9.6)] === "fish" ? fishingCreekZ(x, 9.6 * Math.round(x / 9.6)) : creekZ(x);
    const places = ground.nooks.filter(({ kind }) => kind !== "log");
    assert.equal(places.filter(({ kind }) => kind === "water").length, 2 * Math.max(1, village.length), where);
    assert(places.some(({ kind, site }) => kind === "fish" && !site), `${where}: a place to fish at the first site`);
    for (const { key, kind, x, z, front, target, face } of places) {
      const at = { x, z };
      assert(ground.free(at) && gap(at, front) === 0, `${where} ${key}`);
      assert(gap(ground.way({ x: -8, z: walkZ(-8) }, at).at(-1), at) < 0.01, `${where} ${key}: reached`);
      assert(Math.abs(Math.atan2(target.x - x, target.z - z) - face) < 1e-9, key);
      for (const slot of slots) assert(gap(worker(slot), at) > room + 0.2, `${where} ${key}: beside ${slot.kind}`);
      if (kind === "fish") {
        assert(Math.abs(z - channel(x)) > creekWidth(x) + 0.3, `${key}: dry feet`);
        assert(Math.abs(target.z - channel(target.x)) < creekWidth(target.x) - 0.15, `${key}: the float is in the water`);
        assert(Math.abs(z - walkZ(x)) > 0.58, `${key}: beside the trail`);
        assert(Math.abs(x - bridgeX) > 1.5, `${key}: beside the bridge`);
      } else assert(!ground.free(target), "the flowers are in the way of feet");
    }
    const north = places.filter((one) => one.kind === "fish" && one.z < channel(one.x));
    assert(north.length > 0, where);
    for (const { site } of north) assert.notEqual(village[site], "fish", "the bank of the sessions is theirs");
  }
});
