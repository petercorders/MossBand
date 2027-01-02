import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { Box3, Color, Group, Matrix4, Raycaster, Vector3 } from "three";

// The model is built without a window: Vite finds "./forest" by itself, and a canvas only paints a texture.
registerHooks({ resolve: (name, context, next) => next(/^\.\/[\w-]+$/.test(name) ? `${name}.ts` : name, context) });
const brush = new Proxy({}, { get: (_, name) => name === "createRadialGradient" ? () => ({ addColorStop() {} }) : () => {} });
globalThis.document = { createElement: () => ({ getContext: () => brush }) };
const { batchStatic, buildCommons, buildWaysideFlowers, buildWorkArea, forestFloor } = await import("../src/forest.ts");
const { buildCast, buildResident } = await import("../src/resident.ts");
const { potRing, workPlace, workSlot } = await import("../src/commons.ts");
const { armLength, fishingPose, gatheringCycle, Glance, Grove, ladle, leisurePose, nextPastimePicture, nextWavePicture, nextWorkPicture, seatHeight, shoulders, stirringCycle } = await import("../src/motion.ts");
const { mushroomCap } = await import("../src/craft-shapes.ts");
const { buildSelf } = await import("../src/self.ts");
const { Ground } = await import("../src/ground.ts");
const { seasonAt } = await import("../src/forest-season.ts");
const { workKinds } = await import("../src/seats.ts");
const summer = seasonAt(new Date(2026, 6, 26));

function workingAt(slot) {
  const place = workPlace(slot);
  const { x, z, sit, basketSeat } = place.approach.at(-1);
  return { x, z, face: place.face, sit, seat: basketSeat, y: basketSeat ? seatHeight(basketSeat) : 0, action: "work" };
}

// A resident at work, and where the hands and what they hold really end up in the forest.
function at(kind, seat) {
  const slot = workSlot({ kind, site: 0, seat });
  const model = buildResident(slot);
  const [, root] = model.group.children;
  const [upper] = root.children.filter(({ type }) => type === "Group");
  const [tool] = [...root.children, ...upper.children].filter(({ type, name }) => type === "Group" && name);
  const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
  const handful = root.children.find(({ type }) => type === "Mesh");
  assert.equal(arms.length, 2);
  const position = workingAt(slot);
  return {
    slot, tool, handful,
    pose(time, steady = false, waving = false) {
      model.pose(position, time, 0, steady, waving);
      model.group.updateMatrixWorld(true);
      return arms.map((arm) => arm.localToWorld(new Vector3(0, -armLength, 0)));
    },
    place: (thing) => thing.getWorldPosition(new Vector3()),
  };
}

test("one hand of a berry picker holds the basket while the other brings the berries from the bush", () => {
  const { slot, tool, handful, pose, place } = at("gather", 0);
  let closest = Infinity, inBasket = 0;
  for (let time = 0; time < gatheringCycle * 2; time += 0.05) {
    const hands = pose(time);
    const basket = place(tool), berries = place(handful);
    const [holds, picks] = hands[0].distanceTo(basket) < hands[1].distanceTo(basket) ? hands : hands.toReversed();
    assert(holds.distanceTo(basket) < 0.06, `the basket is ${holds.distanceTo(basket)} away at ${time}`);
    assert(picks.distanceTo(berries) < 0.06, `the berries are ${picks.distanceTo(berries)} away at ${time}`);
    closest = Math.min(closest, Math.hypot(picks.x - slot.target.x, picks.z - slot.target.z));
    inBasket += handful.visible && Math.hypot(picks.x - basket.x, picks.z - basket.z) < 0.15;
  }
  assert(closest < 0.6 && inBasket > 10, `${closest} ${inBasket}`);
  pose(1.5, false, true);
  assert.deepEqual([tool.visible, handful.visible], [false, false]);
  // With reduced motion the basket is held as well, and the other hand is empty.
  assert(Math.min(...pose(1.5, true).map((hand) => hand.distanceTo(place(tool)))) < 0.06);
  assert.deepEqual([tool.visible, handful.visible], [true, false]);
});

test("both hands of a cook stay on the ladle while its end goes round in the pot", () => {
  const { slot, tool, pose, place } = at("cook", 0);
  const ends = [];
  const held = (time, steady) => {
    for (const hand of pose(time, steady).map((hand) => tool.worldToLocal(hand))) {
      assert(Math.hypot(hand.x, hand.z) < 0.06 && hand.y > ladle.length * 0.55 && hand.y < ladle.length + 0.06, `${hand.toArray()} at ${time}`);
    }
    const end = place(tool);
    assert(Math.hypot(end.x - slot.target.x, end.z - slot.target.z) < potRing.rim, `outside the pot at ${time}`);
    ends.push(end);
  };
  for (let time = 0; time < stirringCycle * 2; time += 0.05) held(time, false);
  const wide = (key) => Math.max(...ends.map((end) => end[key])) - Math.min(...ends.map((end) => end[key]));
  assert(wide("x") > 0.25 && wide("z") > 0.25 && wide("y") > 0.25, `${wide("x")} ${wide("y")} ${wide("z")}`);
  held(3, true);
  pose(3, false, true);
  assert.equal(tool.visible, false);
});

// Everything a resident at work is made of, as it is drawn.
function drawn(kind, seat, time, { met, waving = false, steady = false, toward = 0 } = {}) {
  const slot = workSlot({ kind, site: 0, seat });
  const model = buildResident(slot);
  const face = workPlace(slot).face;
  const work = workingAt(slot);
  const position = waving ? { ...work, action: "wave", y: 0, sit: 0, seat: undefined } : work;
  model.pose({ ...position, carrying: kind === "haul", lift: 1 }, time, 0, steady, waving, met);
  model.group.updateMatrixWorld(true);
  const [, root] = model.group.children;
  const [upper] = root.children.filter(({ type }) => type === "Group");
  const head = upper.children.find(({ position }) => position.y === 0.59);
  const [loose] = [...root.children, ...upper.children].filter(({ type, name }) => type === "Group" && name);
  const looks = new Vector3(0, 0, 1).transformDirection(head.matrixWorld);
  const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
  return {
    crown: model.crown.getWorldPosition(new Vector3()), tool: loose, looks, off: Math.abs(Math.atan2(Math.sin(toward - Math.atan2(looks.x, looks.z)), Math.cos(toward - Math.atan2(looks.x, looks.z)))),
    all: [root, upper, loose, ...arms].flatMap((part) => part.matrixWorld.toArray()),
    head: head.matrixWorld.toArray(), root: root.matrixWorld.toArray(), hands: arms.map((arm) => arm.localToWorld(new Vector3(0, -armLength, 0))),
    waters: root.children.some(({ isInstancedMesh, visible }) => isInstancedMesh && visible),
  };
}
const glanceAt = (face, toward, seconds, free = false) => {
  const glance = new Glance(0);
  let goes = true;
  for (let time = 0; time <= seconds + 1e-9; time += 1 / 30) goes = glance.advance(time, face, toward, free);
  return Object.assign(glance, { goes });
};

test("a resident who is talked to looks up and nods while the work stays where it is", () => {
  for (const kind of workKinds) {
    for (let seat = 0; seat < 4; seat++) {
      const { face } = workPlace(workSlot({ kind, site: 0, seat }));
      for (const turn of [0.9, -0.9]) {
        const toward = face + turn;
        const met = glanceAt(face, toward, 1.7);
        assert(met.share === 1 && met.goes);
        for (const time of [1.1, 2.6, 4.3, 5.2, 7.4]) {
          const [before, now] = [undefined, met].map((met) => drawn(kind, seat, time, { met, toward }));
          assert(now.off < 0.05 && Math.abs(now.looks.y) < 0.05, `${kind}: looks ${now.off} past them`);
          assert.deepEqual(now.root, before.root, `${kind}: the feet stay`);
          if (now.tool.name === "split") {
            // The axe rests on the block. Raised, it would be over the turned head.
            const lowest = Math.min(...Array.from({ length: 20 }, (_, i) => drawn(kind, seat, i * 0.09).tool.getWorldPosition(new Vector3()).y));
            assert(now.tool.getWorldPosition(new Vector3()).y < lowest + 0.01, `raised by ${now.tool.getWorldPosition(new Vector3()).y - lowest}`);
          } else if (kind === "water") assert.equal(now.waters, false, "nobody pours without looking");
          else assert.deepEqual(now.all, before.all, `${kind}: the hands stay with their work`);
        }
      }
    }
  }
});

test("a glance comes, nods without its bubble, and is gone", () => {
  const { face } = workPlace(workSlot({ kind: "cook", site: 0, seat: 0 }));
  const at = (seconds) => {
    const met = glanceAt(face, face + 1, seconds);
    return { met, ...drawn("cook", 0, 2, { met, toward: face + 1 }) };
  };
  assert(at(0.1).off > 0.2);
  const nods = [0.4, 0.5, 0.6, 0.7].map((seconds) => at(seconds));
  assert(Math.min(...nods.map(({ looks }) => looks.y)) < -0.3, "nods");
  const { crown } = drawn("cook", 0, 2);
  for (const one of nods) assert(one.crown.distanceTo(crown) < 0.001, `the bubble moves by ${one.crown.distanceTo(crown)}`);
  const end = at(2.6);
  assert.equal(end.met.goes, false);
  assert.deepEqual(end.head, drawn("cook", 0, 2).head);
  // Talked to again in the middle, it goes on and does not start from the work.
  const twice = glanceAt(face, face + 1, 1.5);
  twice.again();
  for (let time = 1.5; time < 3.2; time += 1 / 30) assert(twice.advance(time, face, face + 1, false) && twice.share === 1);
});

test("nobody turns their head around, and only free hands turn the body", () => {
  for (const toward of [1.6, 2.6, Math.PI, -2.6, -1.6]) {
    const worker = glanceAt(0, toward, 1);
    assert(Math.abs(worker.head) <= 1.2 && worker.body === 0, `${toward}: ${worker.head}`);
    const free = glanceAt(0, toward, 1, true);
    assert(Math.abs(Math.sin((free.head + free.body - toward) / 2)) < 0.01, `${toward}: ${free.body}`);
  }
  // Somebody behind walks past: the head goes around the front instead of jumping.
  const glance = new Glance(0);
  let before;
  for (let time = 0; time < 1.5; time += 1 / 30) {
    glance.advance(time, 0, 2 + time * 1.6, false);
    if (before !== undefined) assert(Math.abs(glance.head - before) < 0.35, `${glance.head - before}`);
    before = glance.head;
  }
});

test("whoever waits for the user keeps waving, whoever talks to them", () => {
  for (const kind of ["chop", "cook"]) {
    const met = glanceAt(0, 1, 0.6);
    const [plain, spoken] = [undefined, met].map((met) => drawn(kind, 0, 1.3, { met, waving: true }));
    assert.deepEqual([spoken.all, spoken.head], [plain.all, plain.head]);
    assert(Math.max(...spoken.hands.map(({ y }) => y)) > spoken.crown.y - 0.6, `the hand is up: ${spoken.hands.map(({ y }) => y)} ${spoken.crown.y}`);
  }
});

// Where everything is that a resident shows, part by part.
function partsOf(model) {
  const parts = new Map();
  model.group.updateMatrixWorld(true);
  model.group.traverseVisible((thing) => {
    if (!thing.isMesh || thing.isInstancedMesh) return;
    thing.geometry.boundingBox ?? thing.geometry.computeBoundingBox();
    const { min, max } = thing.geometry.boundingBox;
    parts.set(thing, [min, max].flatMap((a) => [min, max].flatMap((b) => [min, max].map((c) => new Vector3(a.x, b.y, c.z).applyMatrix4(thing.matrixWorld)))));
  });
  return parts;
}
// How far the part goes that goes furthest, or no end where one comes or goes.
function shift(before, after) {
  if (before.size !== after.size) return Infinity;
  let most = 0;
  for (const [thing, points] of before) {
    if (!after.has(thing)) return Infinity;
    points.forEach((point, index) => { most = Math.max(most, point.distanceTo(after.get(thing)[index])); });
  }
  return most;
}

test("bringing a crew to a worksite and taking it away leave the first worker in the same pose", () => {
  for (const kind of workKinds) {
    const crew = Array.from({ length: 4 }, (_, seat) => ({
      id: `r${seat}`, slot: workSlot({ kind, site: 2, seat }), state: "running", resting: false,
    }));
    for (const one of crew) {
      const grove = new Grove(() => 0.5);
      const model = buildResident(one.slot);
      const picture = (time) => {
        model.pose(grove.position(one.id, time), time, grove.workStarted(one.id), false);
        return partsOf(model);
      };
      grove.update([one], 0, false);
      const alone = picture(7.23);
      grove.update(crew, 7.23, false);
      assert.equal(shift(alone, picture(7.23)), 0, `${kind} ${one.id} when the crew joins`);
      const together = picture(9.06);
      grove.update([one], 9.06, false);
      assert.equal(shift(together, picture(9.06)), 0, `${kind} ${one.id} when the crew leaves`);
    }
  }
});

const workRoles = {
  chop: ["split", "saw", "strip", "sweep"],
  haul: ["carry", "stack", "bundle", "sort"],
  cook: ["stir", "season", "tend", "taste"],
  water: ["pour", "weed", "sow", "harvest"],
  gather: ["pick", "prune", "sift", "pack"],
  fish: ["cast", "handline", "net", "bait"],
  mushroom: ["mist", "turnLog", "pickCaps", "gradeCaps"],
  basket: ["trimWillow", "weaveBase", "raiseSides", "fitHandle"],
  beekeeping: ["smokeHive", "inspectComb", "brushBees", "jarHoney"],
  pottery: ["shapeClay", "paintPot", "feedKiln", "liftPot"],
};

const gripPoints = {
  saw: [[-0.14, 0, 0.04], [0.065, 0, 0.02]],
  strip: [[-0.24, 0, 0], [0.24, 0, 0]],
  sweep: [[0, 0, 0], [0, -0.19, 0]],
  stack: [[-0.23, -0.035, -0.085], [0.23, -0.035, -0.085]],
  bundle: [[-0.24, 0.04, -0.09], [0.24, 0.04, -0.09]],
  sort: [[-0.03, -0.092, -0.09], [0.18, -0.015, -0.10]],
  season: [[-0.13, 0.012, -0.014], [0.13, 0.012, -0.014]],
  tend: [[0, 0, -0.12], [0, 0, 0.04]],
  taste: [[-0.114, 0, 0], [0.150, 0.027, 0]],
  weed: [[-0.086, 0, -0.09], [0.086, -0.10, 0.09]],
  sow: [[-0.13, 0, 0], [0.13, 0, 0]],
  harvest: [[-0.26, 0.04, 0], [0, 0, 0]],
  prune: [[0, 0, -0.21], [0, 0, -0.21]],
  sift: [[-0.26, 0, 0.01], [0.26, 0, 0.01]],
  pack: [[-0.16, 0, 0], [0.063, 0.014, -0.02]],
  handline: [[-0.14, 0, 0], [0.14, 0, 0]],
  net: [[-0.065, 0, -0.17], [0.065, 0, -0.045]],
  bait: [[-0.15, 0, 0], [0, 0, 0]],
  mist: [[-0.02, 0, 0.075], [0.142, -0.15, 0.078]],
  turnLog: [[-0.21, 0, -0.11], [0.21, 0, -0.11]],
  pickCaps: [[-0.20, -0.065, 0.045], [0, 0, 0]],
  gradeCaps: [[-0.28, -0.02, 0.05], [0.28, -0.02, 0.05]],
  trimWillow: [[-0.19, 0, 0], [0, 0, 0]],
  weaveBase: [[-0.21, 0, 0.045], [0, 0, 0]],
  raiseSides: [[-0.27, -0.022, 0.05], [0, 0, 0]],
  fitHandle: [[-0.25, -0.042, 0.045], [0, 0, 0]],
  smokeHive: [[-0.14, 0, 0], [0.14, 0, 0]],
  inspectComb: [[-0.25, 0, 0], [0.25, 0, 0]],
  brushBees: [[-0.22, 0, 0], [0, 0, 0]],
  jarHoney: [[-0.16, 0, 0], [0, 0, 0]],
  shapeClay: [[-0.22, 0, 0], [0, 0, 0]],
  paintPot: [[-0.18, 0, 0], [0, 0, 0]],
  feedKiln: [[-0.08, 0, 0.12], [0.08, 0, -0.10]],
  liftPot: [[-0.21, 0, 0], [0.21, 0, 0]],
};

const movingGrips = {
  harvest: [null, "harvest grip"],
  prune: ["left shears grip", "right shears grip"],
  pack: [null, "crock lid grip"],
  bait: [null, "bait hook grip"],
  pickCaps: [null, "craft grip"],
  trimWillow: [null, "craft grip"],
  weaveBase: [null, "craft grip"],
  raiseSides: [null, "craft grip"],
  fitHandle: [null, "craft grip"],
  brushBees: [null, "craft grip"],
  jarHoney: [null, "craft grip"],
  shapeClay: [null, "craft grip"],
  paintPot: [null, "craft grip"],
};

function workCrew(kind, roles) {
  const grove = new Grove(() => 0.5);
  const crew = roles.map((role, seat) => ({ id: role, slot: workSlot({ kind, site: 2, seat }), state: "running", resting: false }));
  grove.update(crew, 0, false);
  return { grove, crew, models: crew.map(({ id, slot }) => {
    const model = buildResident(slot);
    const tool = model.group.getObjectByName(id);
    assert(tool?.children.some(({ isMesh }) => isMesh), `${kind} seat ${slot.seat} must have ${id}'s tool`);
    const upper = model.group.children[1].children[0];
    const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
    const torso = upper.children[0];
    const head = upper.children.find(({ position }) => position.y === 0.59);
    return { id, slot, model, tool, arms, torso, head };
  }) };
}

test("each work role holds its tool and has room beside the other three", () => {
  for (const [kind, roles] of Object.entries(workRoles)) {
    const { grove, models } = workCrew(kind, roles);
    const area = new Group();
    area.position.x = models[0].slot.origin;
    buildWorkArea(area, models.map(({ slot }) => slot), "summer");
    area.updateMatrixWorld(true);
    const supplies = [];
    area.traverse((part) => {
      if (part.isMesh && part.getWorldPosition(new Vector3()).y > forestFloor + 0.06) {
        supplies.push({ bounds: new Box3().setFromObject(part, true), seat: part.parent?.name });
      }
    });
    for (const steady of [true, false]) for (let time = 0; time < (steady ? 0.1 : 18); time += 0.055) {
      const drawn = models.map(({ id, slot, model, tool, arms, torso, head }) => {
        model.pose(grove.position(id, time, steady), time, grove.workStarted(id), steady);
        model.group.updateMatrixWorld(true);
        const grips = gripPoints[id];
        if (grips) {
          assert(tool.visible, id);
          for (const [index, arm] of arms.entries()) {
            const hand = arm.localToWorld(new Vector3(0, -armLength, 0));
            const name = movingGrips[id]?.[index];
            const grip = name ? tool.getObjectByName(name) : tool;
            const distance = grip.worldToLocal(hand).distanceTo(new Vector3(...grips[index]));
            assert(distance < 0.07, `${id}'s hand is ${distance} from its grip at ${time}`);
          }
        }
        const body = [new Box3().setFromObject(torso, true), new Box3().setFromObject(head, true)];
        for (const [index, box] of body.entries()) {
          // The head and coat are rounded. Ignore empty corners of their enclosing boxes.
          const core = box.clone().expandByScalar(-0.045);
          // The coat touches the stump while the resident sits on it.
          assert(!supplies.some(({ bounds, seat }) => bounds.intersectsBox(core) && (index !== 0 || seat !== `basket stump ${slot.seat}`)),
            `${id} leans into the supplies at ${time}`);
        }
        return { id, body,
          held: tool.visible ? new Box3().setFromObject(tool, true) : undefined };
      });
      for (const [index, one] of drawn.entries()) for (const two of drawn.slice(index + 1)) {
        const oneParts = one.held ? [...one.body, one.held] : one.body;
        const twoParts = two.held ? [...two.body, two.held] : two.body;
        assert(!oneParts.some((part) => twoParts.some((other) => part.intersectsBox(other))), `${one.id} meets ${two.id} at ${time}`);
      }
    }
  }
});

test("small tools open, close and lift independently of the larger tool or basket", () => {
  const point = (kind, seat, part, time) => {
    const { tool, pose } = at(kind, seat);
    pose(time);
    const detail = tool.getObjectByName(part);
    return { position: detail.position, angle: detail.rotation.y, visible: detail.visible };
  };
  const blade = (time) => point("gather", 1, "left shears grip", time);
  assert(blade(0.94).angle - blade(1.32).angle > 0.28);
  const cap = (time) => point("gather", 3, "crock lid grip", time);
  assert(cap(2.1).position.distanceTo(cap(4.4).position) > 0.19);
  const hook = (time) => point("fish", 3, "bait hook grip", time);
  assert(hook(2.61).position.y - hook(1.17).position.y > 0.14);
  const carrot = (time) => point("water", 3, "harvest grip", time);
  assert(carrot(1.7).visible && !carrot(2.43).visible);
  assert(carrot(1.7).position.z - carrot(2.43).position.z > 0.16);
  assert(!point("water", 3, "carrot in trug", 1.7).visible);
  assert(point("water", 3, "carrot in trug", 2.43).visible);
  const { slot, tool, pose, place } = at("water", 3);
  const garden = new Group();
  buildWorkArea(garden, [slot], "summer");
  garden.updateMatrixWorld(true);
  const tops = new Box3().setFromObject(garden.getObjectByName("carrot tops"));
  pose(1.66);
  assert(tops.distanceToPoint(place(tool.getObjectByName("harvest grip"))) < 0.045);
});

test("the craft crews each use four distinct moving poses and four distinct still poses", () => {
  for (const kind of ["mushroom", "basket", "beekeeping", "pottery"]) {
    const resident = workRoles[kind].map((_, seat) => at(kind, seat));
    for (const steady of [true, false]) {
      const signatures = resident.map(({ pose, tool }) => {
        const frames = [0.25, 1.15, 2.2, 3.44, 4.75].map((time) => {
          pose(time, steady);
          return [...tool.position.toArray(), ...tool.rotation.toArray().slice(0, 3)].map((value) => value.toFixed(3)).join(",");
        });
        assert.equal(new Set(frames).size === 1, steady, tool.name);
        return frames.join(" ");
      });
      assert.equal(new Set(signatures).size, 4, kind);
      for (const { pose, tool } of resident) {
        pose(1.5, steady, true);
        assert(!tool.visible, `${tool.name} puts the tool down when waving`);
      }
    }
  }
  const { tool, pose } = at("mushroom", 2);
  const cap = tool.getObjectByName("craft grip");
  pose(0.4);
  assert(!cap.visible, "the hand reaches for a mushroom");
  pose(1.9);
  assert(cap.visible, "the hand brings a mushroom to the basket");
  pose(4.8);
  assert(!cap.visible, "the hand is empty after depositing the mushroom");
  assert.equal(drawn("mushroom", 0, 1.6).waters, true);
  assert.equal(drawn("mushroom", 0, 1.6, { waving: true }).waters, false);
  assert.equal(drawn("mushroom", 0, 1.6, { steady: true }).waters, false);
});

test("the smoker lets one puff drift away and the stoker reaches the side port", () => {
  const smoker = at("beekeeping", 0);
  const puff = smoker.tool.getObjectByName("smoker puff");
  smoker.pose(1.15);
  assert(puff.visible);
  const first = puff.position.clone();
  smoker.pose(1.8);
  assert(puff.visible && puff.position.y > first.y && puff.position.z > first.z);
  smoker.pose(3.2);
  assert(!puff.visible);
  const stoker = at("pottery", 2);
  const area = new Group();
  buildWorkArea(area, [stoker.slot], "summer");
  const port = area.getObjectByName("stoking port").getWorldPosition(new Vector3());
  const gap = (time) => {
    stoker.pose(time);
    return stoker.tool.localToWorld(new Vector3(0, 0, 0.70)).distanceTo(port);
  };
  assert(gap(0) > 0.22);
  assert(gap(1.52) < 0.10);
});

test("beekeepers and potters step back to wave and return to the same work spot", () => {
  for (const kind of ["beekeeping", "pottery"]) for (const steady of [false, true]) {
    const { grove, crew, models } = workCrew(kind, workRoles[kind]);
    const byId = (id, time) => grove.position(id, time, steady);
    const starts = crew.map(({ id }) => byId(id, 0));
    grove.update(crew.map((one) => ({ ...one, waiting: true })), 1, steady);
    for (const [i, { id, model, tool, slot }] of models.entries()) {
      const waiting = byId(id, 4);
      assert.equal(waiting.action, "wave", id);
      assert((waiting.x - starts[i].x) * Math.sign(slot.worker.x) > 0.45, id);
      model.pose(waiting, 4, 1, steady, true);
      assert.equal(tool.visible, false, id);
    }
    grove.update(crew, 5, steady);
    for (const [i, { id }] of crew.entries()) assert.deepEqual(byId(id, 9), starts[i], id);
  }
});

test("the stacker's log settles on top of the pile", () => {
  const { grove, models } = workCrew("haul", workRoles.haul);
  const { id, slot, model, tool } = models[1];
  const area = new Group();
  area.position.x = slot.origin;
  buildWorkArea(area, [slot], "summer");
  area.updateMatrixWorld(true);
  const pile = area.getObjectByName("stack supplies");
  const top = new Box3().setFromObject(pile.children.at(-1), true);
  const time = 3.35;
  model.pose(grove.position(id, time), time, grove.workStarted(id), false);
  model.group.updateMatrixWorld(true);
  const bottom = tool.localToWorld(new Vector3(0, -0.115, 0));
  const gap = bottom.y - top.max.y;
  assert(gap >= -0.01 && gap <= 0.025, `the placed log is ${gap} above the pile`);
  assert(top.containsPoint(new Vector3(bottom.x, top.max.y, bottom.z)), "the log is centered over the pile");
});

test("a wait interrupts each job and returning to work restores the same tool", () => {
  for (const [kind, roles] of Object.entries(workRoles)) {
    for (const id of roles) {
      const { grove, crew, models } = workCrew(kind, roles);
      const { model, tool, arms } = models.find((person) => person.id === id);
      const one = crew.find((person) => person.id === id);
      const start = 1.5;
      const neighbors = (time) => models.filter((person) => person.id !== id).map(({ id, model }) => {
        model.pose(grove.position(id, time), time, grove.workStarted(id), false);
        return partsOf(model);
      });
      const beforeWait = neighbors(start);
      model.pose(grove.position(id, start), start, grove.workStarted(id), false);
      assert(tool.visible, id);
      const withState = (state) => crew.map((other) => other === one ? { ...one, ...state } : other);
      const float = model.group.getObjectByName("handline cork");
      const line = model.group.getObjectByProperty("type", "Line");
      assert(!float || (float.visible && line.visible));
      grove.update(withState({ waiting: true }), start, false);
      assert.deepEqual(neighbors(start), beforeWait, `${id} waits while the others keep working`);
      const up = ["basket", "beekeeping", "pottery"].includes(kind) ? start + 1 : start;
      const waiting = grove.position(id, up);
      assert.equal(waiting.action, id === "carry" ? "walk" : "wave", id);
      model.pose(waiting, up, grove.workStarted(id), false, true);
      assert(!tool.visible, `${id} puts the tool away`);
      assert(!float || (!float.visible && !line.visible));
      assert(arms[1].rotation.z > 2, `${id} waves`);
      const reply = up + 0.15;
      const beforeReturn = neighbors(reply);
      grove.update(crew, reply, false);
      assert.deepEqual(neighbors(reply), beforeReturn, `${id} returns while the others keep working`);
      for (let time = reply; time <= 10; time += 0.035) grove.advance(time, () => true);
      const back = grove.position(id, 10, true);
      assert.equal(back.action, "work", id);
      model.pose(back, 10, grove.workStarted(id), true);
      assert(tool.visible, `${id} works again`);
      assert(!float || (float.visible && line.visible));
      const beforeRest = neighbors(11);
      grove.update(withState({ resting: true }), 11, false);
      assert.deepEqual(neighbors(11), beforeRest, `${id} leaves to rest while the others work`);
      let rest, time;
      for (time = 11; time <= 24; time += 0.035) {
        grove.advance(time, () => true);
        rest = grove.position(id, time, false);
        if (rest.action === "rest") break;
      }
      assert.equal(rest.action, "rest", id);
      model.pose(rest, time, grove.workStarted(id), false);
      assert(!tool.visible, `${id} rests without the tool`);
      const beforeRestart = neighbors(time + 0.1);
      const others = crew.filter((person) => person !== one).map(({ id }) => id);
      const otherStarts = () => others.map((other) => grove.workStarted(other));
      const starts = otherStarts();
      grove.update(crew, time + 0.1, false);
      assert.deepEqual(neighbors(time + 0.1), beforeRestart, `${id} leaves the rest spot while the others work`);
      const returnBy = time + 14;
      for (time += 0.1; time <= returnBy; time += 0.05) {
        grove.advance(time, () => true);
        const resumed = grove.position(id, time, false);
        model.pose(resumed, time, grove.workStarted(id), false);
        assert.deepEqual(otherStarts(), starts, `${id}'s return keeps the others' work clocks`);
        if (tool.visible) break;
      }
      assert(tool.visible, `${id} brings back the same tool after resting`);
    }
  }
});

test("basket workers sit at their work, rise to greet or wait, and sit again", () => {
  for (const id of workRoles.basket) {
    const { grove, crew, models } = workCrew("basket", workRoles.basket);
    const { slot, model, tool, arms } = models.find((one) => one.id === id);
    const position = (time) => grove.position(id, time);
    assert.equal(position(0).seat, ["stump", "mat", "mat", "stump"][slot.seat]);
    assert.equal(position(0).sit, 1);
    for (const steady of [true, false]) {
      model.pose(position(0), 1.2, 0, steady);
      model.group.updateMatrixWorld(true);
      const { min, max } = new Box3().setFromObject(tool, true);
      assert(tool.visible && min.y >= forestFloor + 0.045, id);
      if (position(0).seat === "mat") assert(max.y < forestFloor + 0.62, `${id} works just above the mat`);
    }
    grove.greet(id, 2, false, true);
    assert.equal(position(2).sit, 1, `${id} starts the greeting from the seat`);
    assert(position(2.22).sit < 1 && position(2.22).sit > 0, `${id} rises through a seated pose`);
    assert(position(3).greeting && !position(3).sit);
    model.pose(position(3), 3, 0, false);
    assert(!tool.visible && arms[1].rotation.z > 2, `${id} greets with an empty hand`);
    grove.greet(id, 3.1, false, false);
    assert(position(3.32).sit < 1 && position(3.32).sit > 0, `${id} eases back down`);
    assert.equal(position(4.1).action, "work");
    grove.update(crew.map((one) => one.id === id ? { ...one, waiting: true } : one), 5, false);
    assert.equal(position(5).sit, 1, `${id} starts the wait from the seat`);
    assert.equal(position(6).action, "wave");
    grove.update(crew, 6.1, true);
    assert.equal(position(6.1).sit, 1, `${id} returns directly in reduced motion`);
  }
});

test("the mushroom canopy leaves the rack caps and the rear work in sight", () => {
  const { grove, models } = workCrew("mushroom", workRoles.mushroom);
  const slots = models.map(({ slot }) => slot);
  const clearing = new Group();
  clearing.position.x = slots[0].origin;
  buildWorkArea(clearing, slots, "summer");
  clearing.updateMatrixWorld(true);
  const shade = clearing.getObjectByName("mushroom shade tree");
  assert(shade?.children.some(({ castShadow }) => castShadow));
  const caps = [];
  clearing.traverse((part) => {
    if (part.geometry === mushroomCap) caps.push(part.getWorldPosition(new Vector3()));
  });
  const direction = new Vector3(5.4, 16.7, 16.25).normalize();
  const rearTools = models.slice(2).map(({ id, model, tool }) => {
    model.pose(grove.position(id, 1.8, true), 1.8, 0, true);
    return tool.getWorldPosition(new Vector3());
  });
  assert(caps.length > 15);
  for (const part of [...caps, ...rearTools]) {
    assert.equal(new Raycaster(part, direction).intersectObject(shade, true).length, 0, `canopy obscures ${part.toArray()}`);
  }
});

test("a role stops asking for pictures while its tool and hands are still", () => {
  for (const [kind, seat, moving, holding] of [["chop", 2, 0.5, 4.4], ["haul", 3, 0.5, 5.5], ["cook", 1, 1.6, 4.3],
    ...["beekeeping", "pottery"].flatMap((kind) => [0, 1, 2, 3].map((seat) => [kind, seat, 0.5, 5.6])),
  ]) {
    const { index } = workSlot({ kind, site: 2, seat });
    const started = 12;
    assert(nextWorkPicture(kind, index, started, started + moving) - started - moving < 0.06);
    assert(nextWorkPicture(kind, index, started, started + holding) - started - holding > 0.8);
  }
  const handline = workSlot({ kind: "fish", site: 2, seat: 1 });
  assert(nextWorkPicture("fish", handline.index, 12, 12) - 12 >= 5, "the handline waits for its float");
});

// At the usual size of the window a resident is about 90 pixels tall, so 0.01 is half a pixel.
test("the picture of somebody at work rests only while they do not move, and quick movements have every picture", () => {
  for (const [kind, seconds, most] of [["chop", 7.2, 18], ["haul", 12, 28.5], ["water", 5.6, 13], ["fish", 24, 11], ["gather", 24, 14], ["cook", 12, 16],
    ["beekeeping", 16, 14], ["pottery", 16, 14]]) {
    for (let seat = 0; seat < 4; seat++) {
      const slot = workSlot({ kind, site: 0, seat });
      const grove = new Grove(() => 0.5);
      grove.update([{ id: "a", slot, state: "running", resting: false }], 0, false);
      const model = buildResident(slot);
      const at = (time) => {
        model.pose(grove.position("a", time), time, grove.workStarted("a"), false);
        return partsOf(model);
      };
      let pictures = 0;
      for (let drawn = 10; drawn < 10 + seconds; pictures++) {
        const next = nextWorkPicture(kind, slot.index, 0, drawn);
        const before = at(drawn);
        // The next refresh of a screen with sixty of them, but never more than thirty pictures.
        const shown = Math.max(drawn + 1 / 30, drawn + Math.ceil((next - drawn) * 60 - 1e-6) / 60);
        for (let time = drawn + 1 / 30; time < next - 0.02; time += 1 / 30) {
          const moved = shift(before, at(time));
          assert(moved < 0.01 || next - drawn < 0.06, `${kind} ${seat}: ${moved} without a picture at ${time}, drawn at ${drawn}`);
        }
        const step = shift(before, at(shown));
        // Whatever moves faster is drawn as often as before. A fish or a berry comes at once in any case.
        assert(shown - drawn < 0.034 || step < 0.17 || step === Infinity, `${kind} ${seat}: ${step} from ${drawn} to ${shown}`);
        drawn = shown;
      }
      const minimum = kind === "fish" && seat === 1 ? 1 : 4;
      assert(pictures / seconds < most && pictures / seconds > minimum, `${kind} ${seat}: ${pictures / seconds} pictures a second`);
    }
  }
});

test("a raised hand is drawn while it swings and rests in between", () => {
  const slot = workSlot({ kind: "chop", site: 0, seat: 1 });
  const model = buildResident(slot);
  const at = (time) => {
    model.pose({ ...slot.worker, y: 0, face: 0, action: "wave" }, time, 0, false, true);
    return partsOf(model);
  };
  let longest = 0, pictures = 0;
  for (let drawn = 0; drawn < 12; pictures++) {
    const next = Math.max(nextWavePicture(slot.index, drawn), drawn + 1 / 30);
    const before = at(drawn);
    for (let time = drawn + 1 / 30; time < next - 1e-6; time += 1 / 30) {
      assert(shift(before, at(time)) < 0.01, `${shift(before, at(time))} at ${time}, drawn at ${drawn}`);
    }
    longest = Math.max(longest, next - drawn);
    drawn = next;
  }
  assert(longest > 0.8 && pictures > 180 && pictures < 270, `${longest} ${pictures}`);
});

test("the parts of all residents of one shape are drawn at once, each where its resident has it", () => {
  const cast = buildCast();
  const troupe = new Group();
  const models = Array.from({ length: 12 }, (_, index) => {
    const slot = workSlot(index < 8
      ? { kind: "chop", site: index >> 2, seat: index % 4 }
      : { kind: "gather", site: index - 6, seat: 0 });
    const model = buildResident(slot);
    model.pose({ x: index * 2, z: index % 3, y: 0, face: index, action: "work" }, 3 + index, 0, index >= 8);
    troupe.add(model.group);
    return model;
  });
  const drawnAt = () => cast.group.children.filter(({ visible }) => visible).flatMap((role) => Array.from({ length: role.count }, (_, index) => {
    assert(role.layers.isEnabled(0) && role.frustumCulled === false);
    return `${role.geometry.id} ${[...role.instanceMatrix.array.slice(index * 16, index * 16 + 16)].map((value) => value.toFixed(3))}`;
  })).sort();
  const posedAt = () => {
    const parts = [];
    troupe.updateMatrixWorld(true);
    troupe.traverseVisible((thing) => {
      if (!thing.isMesh || thing.isInstancedMesh) return;
      assert(!thing.layers.isEnabled(0), "drawn twice");
      parts.push(`${thing.geometry.id} ${[...new Float32Array(thing.matrixWorld.elements)].map((value) => value.toFixed(3))}`);
    });
    return parts.sort();
  };
  const all = posedAt();
  cast.gather([troupe]);
  assert(all.length > 12 * 9);
  assert.deepEqual(drawnAt(), all);
  assert.equal(cast.group.children.length, new Set(all.map((part) => part.split(" ", 1)[0])).size);
  assert(cast.group.children.length <= 20, `${cast.group.children.length} calls`);
  // Some go away, and who waves has nothing in the hands.
  for (const { group } of models.slice(0, 5)) group.removeFromParent();
  models[6].pose({ x: 1, z: 1, y: 0, face: 0, action: "wave" }, 9, 0, false, true);
  const fewer = posedAt();
  cast.gather([troupe]);
  assert(fewer.length < all.length - 40);
  assert.deepEqual(drawnAt(), fewer);
});

// How many triangles there are of each color, with and without a shadow, and where they are on the whole.
function paintOf(scenery) {
  const paint = new Map();
  scenery.updateMatrixWorld(true);
  scenery.traverse((mesh) => {
    if (!mesh.isMesh) return;
    const { geometry, material, count: copies = 1 } = mesh;
    const [at, tints] = ["position", "color"].map((name) => geometry.getAttribute(name));
    const [place, color] = [new Matrix4(), new Color()];
    for (let copy = 0; copy < copies; copy++) {
      if (mesh.isInstancedMesh) mesh.getMatrixAt(copy, place);
      else place.identity();
      place.premultiply(mesh.matrixWorld);
      for (let corner = 0; corner < (geometry.index ?? at).count; corner++) {
        const vertex = geometry.index?.getX(corner) ?? corner;
        color.copy(material.color);
        if (tints && material.vertexColors) color.multiply(new Color().fromBufferAttribute(tints, vertex));
        if (mesh.instanceColor) color.multiply(new Color().fromBufferAttribute(mesh.instanceColor, copy));
        const spot = new Vector3().fromBufferAttribute(at, vertex).applyMatrix4(place);
        const key = `${color.getHexString()} ${mesh.castShadow} ${mesh.receiveShadow}`;
        const sums = paint.get(key) ?? [0, 0, 0, 0, 0];
        [1, spot.x, spot.y, spot.z, spot.lengthSq()].forEach((value, index) => { sums[index] += value; });
        paint.set(key, sums);
      }
    }
  });
  return paint;
}

test("one resident opens the same clearing as a full crew", () => {
  for (const kind of Object.keys(workRoles)) {
    const slots = Array.from({ length: 4 }, (_, seat) => workSlot({ kind, site: 2, seat }));
    const full = new Group();
    buildWorkArea(full, slots, "summer");
    const expected = paintOf(full);
    for (const slot of slots) {
      const single = new Group();
      buildWorkArea(single, [slot], "summer");
      assert.deepEqual(paintOf(single), expected, `${kind} seat ${slot.seat}`);
    }
  }
});

test("the craft supplies use only the static batches, including in winter", () => {
  for (const kind of ["mushroom", "basket", "beekeeping", "pottery"]) for (const season of ["summer", "winter"]) {
    const single = new Group();
    const plants = buildWorkArea(single, [workSlot({ kind, site: 2, seat: 0 })], season);
    assert.equal(plants.size, 0);
    const before = single.children.length;
    const { group, shapes } = batchStatic(single, plants);
    assert(before > 20);
    assert.equal(group.children.length, kind === "pottery" ? 3 : 2, `${kind} in ${season} batches its scenery and any kiln flame`);
    assert.equal(shapes.length, 2);
  }
});

test("scenery is drawn in a few calls with every piece in its place and color, and only the flowers bend", () => {
  const slots = [0, 1, 2, 3].map((seat) => workSlot({ kind: "water", site: 0, seat }));
  const scenery = new Group();
  buildCommons(scenery, summer);
  const plants = buildWorkArea(scenery, slots, summer.current);
  buildWaysideFlowers(scenery, 0, plants, summer);
  const same = (now, before, what) => {
    assert.deepEqual([...now.keys()].sort(), [...before.keys()].sort());
    for (const [key, sums] of before) {
      sums.forEach((sum, index) => assert(Math.abs(now.get(key)[index] - sum) < 0.001 * sums[0], `${what} ${key}: ${now.get(key)} instead of ${sums}`));
    }
  };
  const before = paintOf(scenery);
  assert(before.size > 15);
  const { group, sway, shapes } = batchStatic(scenery, plants);
  same(paintOf(group), before, "batched");
  assert(group.children.length < 16, `${group.children.length} calls`);
  assert.deepEqual(shapes, group.children.filter(({ isInstancedMesh }) => !isInstancedMesh).map(({ geometry }) => geometry));
  const matrices = () => group.children.flatMap(({ isInstancedMesh, instanceMatrix }) => isInstancedMesh ? [...instanceMatrix.array] : []);
  const straight = matrices();
  sway(slots[0].index, 0.3);
  const bent = matrices().filter((value, index) => Math.abs(value - straight[index]) > 0.001).length;
  assert(bent > 8 && bent < straight.length / 4, `${bent} of ${straight.length}`);
  sway(slots[0].index, 0);
  matrices().forEach((value, index) => assert(Math.abs(value - straight[index]) < 1e-5));
  for (const slot of slots.slice(1)) sway(slot.index, 0.3);
  matrices().forEach((value, index) => assert(Math.abs(value - straight[index]) < 1e-5));
});

// The user's own resident at the creek or the flowers.
function leisure(kind, side = 1) {
  const nook = new Ground([]).nooks.find((one) => one.kind === kind && Math.sign(one.target.x - one.x) * side > 0);
  const model = buildSelf();
  const [, root] = model.group.children;
  const [upper] = root.children;
  const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
  const [rod, can] = upper.children.slice(-2);
  const head = upper.children.find(({ position }) => position.y === 0.59);
  assert.equal(arms.length, 2);
  return {
    nook, upper, tool: kind === "fish" ? rod : can, other: kind === "fish" ? can : rod, head,
    pose(clock, share = 1, steady = false) {
      const { x, z, face } = nook;
      const sway = model.pose({ x, z, y: 0, face, stride: 0, speed: 0, sit: 0, gaze: 0, pastime: { nook, share, clock } }, steady);
      model.group.updateMatrixWorld(true);
      return { sway, hands: arms.map((arm) => arm.localToWorld(new Vector3(0, -armLength, 0))) };
    },
    rest() { model.pose({ x: 0, z: 0, y: 0, face: 0, stride: 0, speed: 0, sit: 0, gaze: 0 }, false); },
  };
}
function cornersOf(thing) {
  const corners = [];
  thing.traverse(({ geometry, matrixWorld }) => {
    const at = geometry?.getAttribute("position");
    for (let i = 0; i < (at?.count ?? 0); i++) corners.push(new Vector3().fromBufferAttribute(at, i).applyMatrix4(matrixWorld));
  });
  return corners;
}
// How far outside the cloak something is that the upper body holds. The cloak has nine sides.
function clearOf({ x, y, z }) {
  const side = Math.PI * 2 / 9;
  const turn = Math.atan2(x, z / 0.76);
  const flat = Math.cos(side / 2) / Math.cos(turn - (Math.floor(turn / side) + 0.5) * side);
  return Math.hypot(x, z / 0.76) - (0.43 - (Math.max(-0.06, y) + 0.06) / 0.66 * 0.22) * flat;
}

test("the user's resident holds the rod with both hands in front of the cloak", () => {
  const { tool, other, upper, head, pose, rest } = leisure("fish");
  for (let clock = 0; clock < 24; clock += 0.05) {
    const { hands } = pose(clock);
    assert.deepEqual([tool.visible, other.visible, tool.scale.x], [true, false, 1]);
    const [support, hold] = [[-0.026, 0.12, -0.015], [0.024, -0.15, 0.01]].map((at) => tool.localToWorld(new Vector3(...at)));
    assert(hands[0].distanceTo(support) < 0.07 && hands[1].distanceTo(hold) < 0.07,
      `${hands[0].distanceTo(support)} ${hands[1].distanceTo(hold)} at ${clock}`);
    for (const at of [support, hold]) assert(clearOf(upper.worldToLocal(at.clone())) > 0.03, `in the cloak at ${clock}`);
    // The brim is a disc on the head, higher in front, and the rod passes beside it.
    for (let along = 0.3; along < 1.3; along += 0.05) {
      const at = head.worldToLocal(tool.localToWorld(new Vector3(0, along, Math.max(0, along - 0.7) * 0.17)));
      at.sub(new Vector3(0, 0.462, -0.045)).applyAxisAngle(new Vector3(1, 0, 0), 0.30);
      const off = Math.hypot(Math.max(0, Math.hypot(at.x, at.z / 0.94) - 0.575), Math.max(0, Math.abs(at.y) - 0.023));
      assert(off > 0.045, `${off} from the hat at ${clock}`);
    }
  }
  rest();
  assert.equal(tool.visible, false);
});

test("the user's resident carries the can to the flowers and lets go of it nowhere", () => {
  for (const side of [-1, 1]) {
    const { tool, upper, pose } = leisure("water", side);
    let bent = 0;
    for (let clock = 0; clock < 9.2; clock += 0.05) {
      const { hands, sway } = pose(clock);
      const can = tool.getWorldPosition(new Vector3());
      assert(hands[1].distanceTo(can) < 0.08, `${hands[1].distanceTo(can)} at ${clock}`);
      const nearest = Math.min(...cornersOf(tool).map((corner) => clearOf(upper.worldToLocal(corner))));
      assert(nearest > 0, `${nearest} into the cloak at ${clock}`);
      bent = Math.max(bent, Math.abs(sway));
    }
    assert(bent > 0.1, "the flower bends");
    // On its way out it is in the hand as well.
    for (let share = 0; share < 1; share += 0.1) {
      const { hands } = pose(0, share);
      const gap = hands[1].distanceTo(tool.getWorldPosition(new Vector3()));
      assert(gap < 0.08, `${gap} with ${share} of the can`);
    }
    const { sway } = pose(3, 1, true);
    assert.equal(sway, 0);
  }
});

test("the picture may rest exactly while nothing moves at the creek and the flowers", () => {
  const poses = {
    fish: (clock) => fishingPose(clock, 0, false),
    water: (clock) => leisurePose(clock, false),
  };
  for (const [kind, cycle] of [["fish", 12], ["water", 4.6]]) {
    let still = 0;
    for (let drawn = 0; drawn < cycle * 2; drawn += 0.013) {
      const next = nextPastimePicture(kind, drawn);
      assert(next >= drawn && next - drawn < 7);
      if (next - drawn < 0.1) continue;
      still++;
      const there = poses[kind](drawn);
      for (let clock = drawn; clock < next; clock += 0.05) {
        for (const [name, value] of Object.entries(poses[kind](clock))) {
          assert(Math.abs(value - there[name]) < 0.012, `${kind} ${name} at ${clock}: ${value} after ${there[name]}`);
        }
      }
    }
    assert(still > 100, kind);
  }
});

test("age changes the look where the resident is, in every pose, with shapes that are shared", () => {
  for (const [kind, seat] of [["chop", 0], ["gather", 0], ["cook", 0], ["fish", 0]]) {
    const slot = workSlot({ kind, site: 0, seat });
    const [model, other] = [buildResident(slot), buildResident(slot, { age: 3 })];
    const meshes = ({ group }) => {
      const found = [];
      group.traverse((object) => { if (object.isMesh) found.push(object); });
      return found;
    };
    const joints = () => {
      const found = [];
      model.group.traverse((object) => { if (!object.isMesh) found.push(...object.position.toArray(), ...object.quaternion.toArray()); });
      return found;
    };
    model.pose(workingAt(slot), 3, 0, false);
    const young = meshes(model).length;
    const posed = joints();
    assert.equal(model.wear({ age: 0 }), false);
    assert.equal(model.wear({ age: 3 }), true);
    assert.equal(meshes(model).length, young);
    // Only the head has moved, forward and down.
    assert.equal(joints().filter((value, index) => value !== posed[index]).length, 2, kind);
    const shared = new Set(meshes(other).map(({ geometry }) => geometry));
    model.pose(workingAt(slot), 3, 0, false);
    other.pose(workingAt(slot), 3, 0, false);
    assert.equal(meshes(model).filter(({ geometry }) => shared.has(geometry)).length, meshes(other).length, kind);
  }
});

test("however strong, the hands meet the work, the tools stay where it is and the feet stay on the ground", () => {
  const worst = { hand: 0, tool: 0, sole: 0 };
  const heights = [];
  for (const kind of workKinds) for (let seat = 0; seat < 4; seat++) {
    const slot = workSlot({ kind, site: 0, seat });
    const measured = [0, 8].map((strength) => {
      const model = buildResident(slot);
      const [, root] = model.group.children;
      const [upper] = root.children.filter(({ type }) => type === "Group");
      const arms = upper.children.filter(({ position }) => Math.abs(position.x) === shoulders.x);
      const [tool] = [...root.children, ...upper.children].filter(({ type, name }) => type === "Group" && name);
      const hips = root.children.filter(({ position, type }) => type === "Group" && position.y === 0.68);
      assert.deepEqual([arms.length, hips.length], [2, 2]);
      model.wear({ age: 3, strength });
      const position = workingAt(slot);
      return Array.from({ length: 24 }, (_, i) => {
        model.pose(position, 10 + i * 0.37, 0, false);
        model.group.updateMatrixWorld(true);
        return {
          hands: arms.map((arm) => arm.localToWorld(new Vector3(0, -0.365, 0.02))),
          holding: tool.visible,
          tool: tool.visible ? tool.getWorldPosition(new Vector3()) : new Vector3(),
          soles: hips.map((hip) => new Box3().setFromObject(hip.children.find(({ type }) => type === "Group").children[0]).min.y),
          crown: model.crown.getWorldPosition(new Vector3()).y,
        };
      });
    });
    measured[0].forEach((before, i) => {
      const after = measured[1][i];
      // With nothing in them yet the arms hang from wider shoulders.
      if (before.holding) before.hands.forEach((hand, side) => worst.hand = Math.max(worst.hand, hand.distanceTo(after.hands[side])));
      worst.tool = Math.max(worst.tool, before.tool.distanceTo(after.tool));
      before.soles.forEach((sole, side) => worst.sole = Math.max(worst.sole, Math.abs(sole - after.soles[side])));
      if (!workingAt(slot).sit) heights.push((after.crown - forestFloor) / (before.crown - forestFloor));
    });
  }
  assert.ok(worst.hand < 0.08 && worst.tool < 0.08 && worst.sole < 0.035, JSON.stringify(worst));
  const tallest = Math.max(...heights);
  assert.ok(tallest > 1.09 && tallest < 1.17, String(tallest));
});
