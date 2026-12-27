// How the user's own resident walks, and that they keep out of the way of everybody who works.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeX, creekZ, walkZ, workSlot } from "../src/commons.ts";
import { Ground } from "../src/ground.ts";
import { Grove } from "../src/motion.ts";
import { aheadStep, claimed, room, Wanderer } from "../src/wanderer.ts";

const frame = 1 / 30;
const gap = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const forest = (...sites) => sites.flatMap((kind, site) => [0, 1, 2, 3].map((seat) => workSlot({ kind, site, seat })));
const still = (x, z) => ({ x, z, ahead: [] });
const seeded = (seed) => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) | 0) >>> 0) / 2 ** 32;

function walk(me, seconds, crowd = [], each = () => {}) {
  for (let left = seconds; left > 0; left -= frame) {
    me.advance(frame, crowd);
    each(me);
  }
}

test("the resident returns to walkable ground when the outer worksite disappears", () => {
  const old = new Ground([workSlot({ kind: "chop", site: 3, seat: 0 })]);
  const next = new Ground();
  const home = { x: 27.06, z: walkZ(27.06) };
  for (const [kind, still] of [
    ["log", false], ["fish", false], ["water", false],
    ["log", true], ["fish", true], ["water", true], ["walking", false], ["standing", false],
  ]) {
    const me = new Wanderer(home, old);
    const nook = old.nooks.find((nook) => nook.kind === kind && nook.site === 3);
    if (nook) {
      if (still) me.settleAtOnce(nook);
      else {
        me.settleAt(nook, []);
        walk(me, 8);
      }
      assert.equal(me.settled, kind);
    } else if (kind === "walking") {
      me.goTo({ x: 30, z: 1.2 }, []);
      assert(me.led);
    }
    assert(me.x > next.east, kind);
    const from = { x: me.x, z: me.z };
    me.settle(next);
    assert(next.free(me), JSON.stringify({ kind, from, at: [me.x, me.z] }));
    assert(me.x >= next.east - 0.5, kind);
    assert.equal(me.settled, undefined);
    assert.equal(me.position().sit, 0);
    assert.equal(me.position().pastime, undefined);
    assert(!me.moving && !me.led);
  }
});

test("new work at a standing resident's feet leaves them on nearby walkable ground", () => {
  const from = { x: 0, z: -1.5 };
  const me = new Wanderer(from);
  const ground = new Ground(forest("chop"));
  assert(!ground.free(me));
  me.settle(ground);
  assert(ground.free(me), JSON.stringify(me.position()));
  assert(gap(from, me) < 0.61);
  assert.equal(me.advance(frame, []), false, "already standing at the new place");
});

test("a click beside the flowers never walks through their corner", () => {
  const from = { x: -3.58, z: -1.40 };
  const to = { x: -3.58, z: -0.42 };
  const ground = new Ground(forest("chop"));
  const me = new Wanderer(from, ground);
  assert(ground.free(from) && ground.free(to));
  me.goTo(to, []);
  for (let i = 0; i < 1200 && me.moving; i++) {
    me.advance(1 / 120, []);
    assert(ground.free(me), JSON.stringify(me.position()));
  }
  assert(gap(me, to) < 0.01, JSON.stringify(me.position()));
});

test("a diagonal key step also goes around the corner of the flowers", () => {
  const from = { x: -3.93, z: -1.27 };
  const me = new Wanderer(from);
  me.steer({ x: 1, z: -1 });
  me.advance(Math.sqrt(0.08 / 15), []);
  assert(gap(from, me) > 0.01);
  for (let part = 0; part <= 1; part += 0.025) {
    const at = { x: from.x + (me.x - from.x) * part, z: from.z + (me.z - from.z) * part };
    assert(me.ground.free(at), JSON.stringify(at));
  }
});

test("a click is walked to and the walk ends there", () => {
  const me = new Wanderer({ x: -6, z: walkZ(-6) }, new Ground(forest("chop")));
  me.goTo({ x: 5, z: 1 }, []);
  assert(me.moving && me.led);
  let far = 0;
  let before = { x: me.x, z: me.z };
  walk(me, 8, [], () => { far = Math.max(far, gap(before, me)); before = { x: me.x, z: me.z }; });
  assert(gap(me, { x: 5, z: 1 }) < 0.01, JSON.stringify([me.x, me.z]));
  assert(far < 0.2, `no jump: ${far}`);
  assert.equal(me.moving, false);
  assert.equal(me.advance(frame, []), false, "nothing to draw once standing");
  assert.equal(me.position().stride, 0);
});

test("a held key walks, and letting go stops within a step", () => {
  const me = new Wanderer({ x: -6, z: 0 });
  me.steer({ x: 1, z: 0 });
  walk(me, 1);
  assert(me.x > -4 && Math.abs(me.z) < 0.01, JSON.stringify([me.x, me.z]));
  const { x } = me;
  me.steer(undefined);
  walk(me, 0.6);
  assert(me.x - x < 0.5 && !me.moving, String(me.x - x));
  // The shortest press still is a step, and two keys walk no faster than one.
  const start = me.x;
  me.steer({ x: 1, z: 0 });
  me.steer(undefined);
  walk(me, 0.6);
  assert(me.x - start > 0.05 && me.x - start < 0.6, String(me.x - start));
  const from = { x: me.x, z: me.z };
  me.steer({ x: 1, z: -1 });
  walk(me, 1);
  assert(gap(me, from) < 3, String(gap(me, from)));
});

test("keys do not lead into the water, but onto the bridge beside them", () => {
  const far = new Wanderer({ x: -5, z: 1 });
  far.steer({ x: 0, z: 1 });
  walk(far, 3);
  assert(far.z < creekZ(far.x) - 1, JSON.stringify([far.x, far.z]));
  const near = new Wanderer({ x: bridgeX + 1, z: 1 });
  near.steer({ x: 0, z: 1 });
  walk(near, 4);
  assert(near.z > creekZ(near.x) + 1, JSON.stringify([near.x, near.z]));
});

test("keys do not lead through anybody", () => {
  const other = still(6, -1);
  const me = new Wanderer({ x: 4.4, z: -1 });
  me.steer({ x: 1, z: 0 });
  walk(me, 3, [other], () => assert(gap(me, other) > 0.6, JSON.stringify([me.x, me.z])));
  assert(me.x > 7, `walked around them: ${me.x}`);
});

test("a way that stays closed is given up", () => {
  const me = new Wanderer({ x: bridgeX, z: 1 });
  const other = still(bridgeX, creekZ(bridgeX));
  me.goTo({ x: bridgeX, z: 6 }, [other]);
  walk(me, 3, [other]);
  assert(me.goal, "waits for a while");
  walk(me, 8, [other], () => assert(gap(me, other) > 0.6));
  assert.equal(me.goal, undefined);
  assert.equal(me.moving, false);
});

test("whoever stands in the way of a resident steps aside before they arrive", () => {
  for (const [x, z, step] of [[0, 0, 0.3], [bridgeX, creekZ(bridgeX), 0.3]]) {
    const me = new Wanderer({ x, z });
    const down = x === bridgeX;
    const at = (index) => down ? { x, z: z - 5 + index * step } : { x: x - 5 + index * step, z };
    let least = Infinity;
    for (let time = 0; time < 6; time += frame) {
      const index = time / aheadStep;
      const ahead = Array.from({ length: 20 }, (_, i) => at(index + i + 1));
      me.advance(frame, [{ ...at(index), ahead }]);
      least = Math.min(least, gap(me, at(index)));
    }
    assert(least > 0.5, `${x}: ${least}`);
  }
});

test("in a busy forest nobody is touched, and nobody notices", () => {
  for (const [round, kind] of ["chop", "fish", "cook"].entries()) {
    const slots = forest(kind, "haul", "water");
    let residents = slots.map((slot, i) => ({ id: "r" + i, slot, state: "running", resting: i % 3 !== 0, waiting: false }));
    const [grove, alone] = [0, 1].map(() => new Grove(seeded(5 + round)));
    const ground = new Ground(slots);
    const me = new Wanderer({ x: 0, z: 1 }, ground);
    const random = seeded(90 + round);
    for (const one of [grove, alone]) one.update(residents, 0, false);
    const spots = [{ x: bridgeX, z: creekZ(bridgeX) }, { x: 0.5, z: 1.1 }, { x: 9.6, z: 1.1 }, { x: 3, z: 7.4 }, { x: 14.4, z: 1.2 }];
    let closest = Infinity;
    const stayed = { log: 0, fish: 0, water: 0 };
    for (let at = 1; at < 30 * 60; at++) {
      const time = at * frame;
      for (const one of [grove, alone]) one.advance(time, () => true);
      if (at % 200 === 199) {
        const i = Math.floor(random() * residents.length);
        residents = residents.map((one, index) => index === i ? { ...one, resting: !one.resting, waiting: one.resting } : one);
        for (const one of [grove, alone]) one.update(residents, time, false);
      }
      const crowd = grove.around(me.x, 7, time, 2.5, aheadStep);
      if (at % 240 === 1) {
        const nooks = ground.nooks.filter((nook) => nook.kind === "log" ? !grove.seatTaken(nook, time) : !claimed(nook, crowd));
        const pick = (all) => all[Math.floor(random() * all.length)];
        if (at % 480 === 1 && nooks.length) me.settleAt(pick(nooks), crowd);
        else me.goTo(pick(spots), crowd);
      }
      me.advance(frame, crowd);
      if (me.settled) stayed[me.settled]++;
      for (const { id } of residents) {
        const position = grove.position(id, time, false);
        closest = Math.min(closest, gap(position, me));
        const other = alone.position(id, time, false);
        assert(position.x === other.x && position.z === other.z, id);
      }
    }
    assert(closest > 0.4, `${kind}: ${closest}`);
    assert(stayed.log > 30 && stayed.fish + stayed.water > 60, `${kind}: ${JSON.stringify(stayed)}`);
  }
});

test("a new worksite is walked out of", () => {
  const me = new Wanderer({ x: 0, z: -3 });
  assert(gap(me, { x: 0, z: -3 }) < 0.01);
  me.settle(new Ground(forest("chop")));
  walk(me, 4);
  assert(me.ground.free(me), JSON.stringify([me.x, me.z]));
  assert.equal(me.moving, false);
});

test("without movement every step is done at once", () => {
  const me = new Wanderer({ x: -6, z: 0 }, new Ground(forest("chop")));
  assert.equal(me.hop({ x: 1, z: 0 }, []), true);
  assert(Math.abs(me.x + 5.4) < 0.05 && !me.moving, String(me.x));
  me.jump({ x: -4, z: 6 }, []);
  assert(gap(me, { x: -4, z: 6 }) < 0.01 && !me.moving);
  me.jump({ x: 0, z: creekZ(0) + 0.1 }, []);
  assert(me.ground.free(me));
  me.jump({ x: -6, z: 0 }, []);
  assert.equal(me.dodge([still(-6.1, 0)]), true);
  assert(gap(me, { x: -6.1, z: 0 }) > 0.6 && !me.moving);
  assert.equal(me.dodge([still(-6.1, 0)]), false);
});

const bench = (ground, index = 1) => ground.seats[index];

function seatedOn(index = 1) {
  const me = new Wanderer({ x: -6, z: 1 }, new Ground(forest("chop")));
  const seat = bench(me.ground, index);
  me.settleAt(seat, []);
  walk(me, 8);
  assert.equal(me.settled, "log");
  return { me, seat };
}

test("a seat is walked to, sat down on facing the front, and then nothing moves", () => {
  const me = new Wanderer({ x: -6, z: 1 }, new Ground(forest("chop")));
  const seat = bench(me.ground);
  me.settleAt(seat, []);
  assert(me.led);
  let far = 0;
  let before = { x: me.x, z: me.z };
  let down = 0;
  walk(me, 8, [], () => {
    far = Math.max(far, gap(before, me));
    before = { x: me.x, z: me.z };
    const { sit, face, stride } = me.position();
    assert(sit >= down, "goes down only");
    down = sit;
    if (sit) assert(Math.abs(Math.sin(face)) < 0.02 && Math.cos(face) > 0 && !stride, "turned around first");
  });
  assert(far < 0.2, `no jump: ${far}`);
  assert(gap(me, seat) < 0.01 && me.settled && !me.led && !me.moving);
  assert.equal(me.position().sit, 1);
  assert.equal(me.advance(frame, []), false, "nothing to draw");
});

test("whoever walks on gets up first", () => {
  for (const act of [(me) => me.steer({ x: -1, z: 0 }), (me) => me.goTo({ x: -5, z: 1 }, [])]) {
    const { me, seat } = seatedOn();
    act(me);
    assert.equal(me.settled, undefined);
    walk(me, 2, [], () => { if (me.position().sit) assert.equal(me.x, seat.x); });
    assert(me.x < seat.x - 1 && !me.position().sit, String(me.x));
    assert(me.ground.free(me));
  }
  // From one seat to another.
  const { me } = seatedOn(0);
  me.settleAt(bench(me.ground, 3), []);
  assert(me.led && me.moving);
  walk(me, 8);
  assert(me.settled && gap(me, bench(me.ground, 3)) < 0.01);
});

// Somebody walks along the trail, turns to the bench and sits down, as motion.ts has them do it.
function visitor(seat, start = 0) {
  const at = (time) => {
    const gone = Math.max(0, time - start) * 1.6;
    if (gone < 6) return { x: seat.x - 6 + gone, z: 1.05 };
    return { x: seat.x, z: Math.max(0.03, 1.05 - (gone - 6)) };
  };
  return (time) => ({ ...at(time), ahead: Array.from({ length: 20 }, (_, i) => at(time + (i + 1) * aheadStep)) });
}

test("the seat is given up before the resident who comes for it is there", () => {
  const { me, seat } = seatedOn();
  const comes = visitor(seat);
  let least = Infinity;
  let left;
  for (let time = 0; time < 8; time += frame) {
    const other = comes(time);
    me.advance(frame, [other]);
    if (!me.settled) left ??= time;
    least = Math.min(least, gap(me, other));
  }
  assert(left > 1.2 && left < 2, `in time, but not long before: ${left}`);
  assert(least > 0.5, `never touched: ${least}`);
  assert(!me.settled && !me.led && !me.moving && me.ground.free(me));
  // Nor does anybody sit down where somebody is about to.
  const late = new Wanderer({ x: seat.x, z: 1.2 }, new Ground(forest("chop")));
  late.settleAt(late.ground.seats[1], []);
  for (let time = 2.5; time < 8; time += frame) late.advance(frame, [comes(time)]);
  assert.equal(late.settled, undefined);
});

test("passers-by and neighbors on the bench disturb nobody", () => {
  const { me, seat } = seatedOn();
  const passes = (time) => ({ x: seat.x - 5 + time * 1.4, z: 1.05 });
  const beside = still(seat.x + 1.16, 0.03);
  for (let time = 0; time < 7; time += frame) {
    const ahead = Array.from({ length: 20 }, (_, i) => passes(time + (i + 1) * aheadStep));
    assert.equal(me.advance(frame, [{ ...passes(time), ahead }, beside]), false);
  }
  assert(me.settled);
});

test("a bench that goes away and somebody who is suddenly on it leave the user standing", () => {
  const me = new Wanderer({ x: 9.6, z: 1.2 }, new Ground(forest("chop", "chop")));
  me.settleAtOnce(bench(me.ground, 5));
  me.settle(new Ground(forest("chop", "chop")));
  assert(me.settled, "a new forest with the same bench");
  me.settle(new Ground(forest("chop")));
  assert(!me.settled && !me.position().sit && me.ground.free(me));
  const { me: other, seat } = seatedOn();
  const suddenly = still(seat.x, 0.03);
  other.advance(frame, [suddenly]);
  assert(!other.settled && gap(other, suddenly) > 0.6 && other.ground.free(other));
});

test("someone who sits turns only the head to whoever they talk to", () => {
  const { me, seat } = seatedOn();
  me.turnTo({ x: seat.x + 1.16, z: seat.z });
  walk(me, 1);
  assert(me.position().gaze > 1 && me.position().gaze < 1.3 && me.face === 0 && me.settled && !me.moving);
  me.lookAhead();
  assert.equal(me.advance(frame, []), true);
  walk(me, 1);
  assert(me.position().gaze === 0 && !me.moving);
  me.steer({ x: 0, z: 1 });
  me.steer(undefined);
  walk(me, 1);
  me.turnTo({ x: me.x + 1, z: me.z });
  walk(me, 1);
  assert(Math.abs(me.face - Math.PI / 2) < 0.01 && !me.position().gaze && !me.moving);
});

test("without movement sitting down and getting up are done at once", () => {
  const me = new Wanderer({ x: -6, z: 0 }, new Ground(forest("chop")));
  const seat = bench(me.ground);
  me.settleAtOnce(seat);
  assert(me.settled && !me.moving && gap(me, seat) < 0.01);
  assert.equal(me.dodge([still(seat.x + 1.16, 0.03)]), false);
  assert(me.settled, "the neighbor needs no room");
  assert.equal(me.dodge([still(seat.x, 0.03)]), true);
  assert(!me.settled && !me.moving && gap(me, still(seat.x, 0.03)) > 0.6);
  me.settleAtOnce(seat);
  me.hop({ x: 0, z: 1 }, []);
  assert(!me.settled && !me.moving && me.z > seat.front.z + 0.3 && me.position().sit === 0);
  // Reduced motion that is asked for halfway down ends on the seat.
  me.settleAt(seat, []);
  for (let i = 0; i < 300 && !me.position().sit; i++) me.advance(frame, []);
  me.dodge([]);
  assert(me.settled && !me.moving);
});

const nookOf = (ground, kind, site = 0) => ground.nooks.find((nook) => nook.kind === kind && nook.site === site);

test("the creek and the flowers are walked to, and the tool comes out only there", () => {
  for (const kind of ["fish", "water"]) {
    const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
    const nook = nookOf(me.ground, kind);
    me.settleAt(nook, []);
    let before = 0;
    walk(me, 10, [], () => {
      const { pastime, sit, stride, face } = me.position();
      assert.equal(sit, 0);
      if (!pastime) return assert.equal(before, 0, "out only once");
      assert(pastime.share >= before && pastime.nook === nook && !stride && gap(me, nook) < 0.02, kind);
      assert(Math.abs(Math.sin(face - nook.face)) < 0.02, "turned to it first");
      before = pastime.share;
    });
    assert.equal(before, 1);
    assert(me.settled === kind && !me.led && !me.moving && me.ground.free(me));
  }
});

test("whoever walks on puts the tool away first, and is held up only for a moment", () => {
  for (const kind of ["fish", "water"]) {
    for (const act of [(me) => me.steer({ x: -1, z: 0 }), (me) => me.goTo({ x: 0, z: 1 }, []), (me) => me.stop()]) {
      const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
      const nook = nookOf(me.ground, kind);
      me.settleAtOnce(nook);
      walk(me, 3);
      act(me);
      assert.equal(me.settled, undefined);
      let share = 1;
      let away;
      for (let time = 0; time < 2; time += frame) {
        me.advance(frame, []);
        const { pastime } = me.position();
        if (!pastime) { away ??= time; continue; }
        assert(away === undefined && pastime.share < share && gap(me, nook) < 1e-9, "stands while it goes");
        share = pastime.share;
      }
      assert(away < 0.5, String(away));
    }
  }
});

test("the place at the creek and the flowers is left to whoever comes for it", () => {
  for (const kind of ["fish", "water"]) {
    const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
    const nook = nookOf(me.ground, kind);
    me.settleAtOnce(nook);
    const comes = (time) => ({ x: Math.max(nook.x, nook.x + 6 - time * 1.6), z: nook.z });
    let least = Infinity;
    let left;
    for (let time = 0; time < 6; time += frame) {
      const ahead = Array.from({ length: 20 }, (_, i) => comes(time + (i + 1) * aheadStep));
      me.advance(frame, [{ ...comes(time), ahead }]);
      if (!me.settled) left ??= time;
      least = Math.min(least, gap(me, comes(time)));
    }
    assert(left > 0.5 && left < 2.5 && least > 0.5, `${kind}: ${left} ${least}`);
    assert(!me.settled && !me.moving && !me.position().pastime && me.ground.free(me));
    // Without movement too, and nobody begins where somebody is.
    me.settleAtOnce(nook);
    const there = still(nook.x + 0.3, nook.z);
    assert.equal(me.dodge([there]), true);
    assert(!me.settled && gap(me, there) >= room);
    me.settleAt(nook, [there]);
    walk(me, 6, [there]);
    assert.equal(me.settled, undefined);
  }
  // Nobody walks through the water that is poured.
  const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
  const nook = nookOf(me.ground, "water");
  me.settleAtOnce(nook);
  me.advance(frame, [still((nook.x + nook.target.x) / 2, nook.z - 0.5)]);
  assert.equal(me.settled, undefined);
});

test("whoever fishes stops when a session begins to fish there", () => {
  const me = new Wanderer({ x: 0, z: 1 }, new Ground());
  const nook = nookOf(me.ground, "fish");
  me.settleAtOnce(nook);
  me.settle(new Ground(forest("water")));
  assert.equal(me.settled, "fish", "the same creek");
  me.settle(new Ground(forest("fish")));
  walk(me, 2);
  assert(!me.settled && !me.position().pastime && me.ground.free(me));
});

test("only the head turns while the hands are full", () => {
  const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
  const nook = nookOf(me.ground, "water");
  me.settleAtOnce(nook);
  me.turnTo({ x: nook.x + Math.sin(nook.face + 0.8), z: nook.z + Math.cos(nook.face + 0.8) });
  walk(me, 1);
  assert(Math.abs(me.position().gaze - 0.8) < 0.01 && me.face === nook.face && me.settled === "water");
});

test("fishing and watering are drawn only while something moves", () => {
  for (const [kind, seconds, most, longest] of [["fish", 12, 120, 6.8], ["water", 4.6, 42, 2.1]]) {
    const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
    me.settleAtOnce(nookOf(me.ground, kind));
    walk(me, seconds);
    let drawn = 0;
    let quiet = 0;
    let lull = 0;
    for (let time = 0; time < seconds; time += frame) {
      const { idle } = me;
      const picture = me.advance(frame, []);
      drawn += picture;
      quiet = picture ? 0 : quiet + frame;
      lull = Math.max(lull, quiet);
      if (picture) assert(idle <= frame + 1e-9, `${kind}: drawn ${idle} too early`);
    }
    assert(drawn > 20 && drawn < most, `${kind}: ${drawn} pictures`);
    assert(Math.abs(lull - longest) < 0.15, `${kind}: still for ${lull}`);
  }
  // Pictures that are drawn for others show them too, but not more of them than that.
  const [alone, among] = [false, true].map((shared) => {
    const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
    me.settleAtOnce(nookOf(me.ground, "water"));
    let drawn = 0;
    for (let time = 0; time < 9.2; time += frame) drawn += me.advance(frame, [], shared);
    return drawn;
  });
  assert(among > alone && among < alone * 2.2, `${alone} ${among}`);
  const me = new Wanderer({ x: 0, z: 1 }, new Ground(forest("chop")));
  assert.equal(me.idle, undefined);
  me.settleAtOnce(me.ground.seats[1]);
  assert.equal(me.idle, undefined, "whoever sits needs no picture at all");
});
