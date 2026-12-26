// The card about a resident stays beside them, in the forest and off the user's own resident.
import assert from "node:assert/strict";
import { test } from "node:test";
import { edge, placeCard, tailLength, widthBeside } from "../src/bubble.ts";

const card = { width: 216, height: 154 };
const bounds = { width: 1280, bottom: 640 };
const sides = ["above", "below", "left", "right"];
// Somebody whose feet are there.
const person = (x, bottom) => ({ left: x - 28, right: x + 28, top: bottom - 80, bottom });
const boxOf = ({ left, top }, { width, height } = card) => ({ left, top, right: left + width, bottom: top + height });
const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
const place = (x, bottom, keep, more = {}) => placeCard({ anchor: person(x, bottom), x, card, bounds, sides, keep, ...more });

test("above, or below where there is no room above, with the tail at the resident", () => {
  const above = place(600, 400);
  assert.deepEqual(above, { side: "above", left: 492, top: 400 - 80 - tailLength - 154, tail: 108 });
  assert.deepEqual(place(600, 120), { side: "below", left: 492, top: 120 + tailLength, tail: 108 });
  assert.equal(place(600, 200, undefined, { bounds: { width: 1280, bottom: 300 } }).side, "left");
});

test("both are seen from wherever the user talks to somebody", () => {
  for (const [x, bottom] of [[600, 400], [600, 130], [60, 300], [1230, 300], [600, 620]]) {
    for (let angle = 0; angle < 2 * Math.PI; angle += Math.PI / 12) {
      const keep = person(x + Math.sin(angle) * 62, bottom + Math.cos(angle) * 44);
      const where = `${x},${bottom} ${angle.toFixed(2)}`;
      const got = place(x, bottom, keep);
      const box = boxOf(got);
      assert(apart(box, keep), `${where} ${JSON.stringify(got)}`);
      assert(apart(box, person(x, bottom)), where);
      assert(box.left >= edge && box.right <= bounds.width - edge && box.top >= edge && box.bottom <= bounds.bottom - edge, where);
      const over = got.side === "above" || got.side === "below";
      assert.equal(over ? got.left + got.tail : got.top + got.tail, over ? x : bottom - 40, where);
      if (x > 100 && x < 1200) assert(got.tail >= 22 && got.tail <= (over ? card.width : card.height) - 22, `${where}: tail in the card`);
    }
  }
});

test("where there is no room for both the card stays in the forest and covers as little as it can", () => {
  const small = { width: 300, bottom: 180 };
  for (const x of [40, 150, 260]) {
    const keep = person(x + 60, 130);
    const got = place(x, 120, keep, { bounds: small });
    const box = boxOf(got);
    assert(box.left >= edge && box.right <= small.width - edge && box.top >= edge && box.bottom <= small.bottom - edge, JSON.stringify(got));
  }
  // Too low for above and below: beside, away from the user's resident.
  const strip = { width: 700, bottom: 190 };
  for (const [side, off] of [["left", 60], ["right", -60]]) {
    const keep = person(350 + off, 125);
    const got = place(350, 120, keep, { bounds: strip });
    assert.equal(got.side, side);
    assert(apart(boxOf(got), keep));
  }
});

test("the card rests while the resident moves a little, and does not jump back and forth", () => {
  let before = place(600, 400);
  for (const x of [610, 660, 640, 560, 520]) {
    const got = place(x, 400, undefined, { before });
    assert.deepEqual([got.side, got.left, got.left + got.tail], ["above", 492, x]);
    before = got;
  }
  // Further away it comes along, just as far as the tail needs.
  assert.equal(place(800, 400, undefined, { before }).left, 800 + 22 - 216);
  // The user's resident pushes it aside, and it stays there when they leave.
  const pushed = place(600, 400, person(660, 330));
  assert(apart(boxOf(pushed), person(660, 330)) && pushed.side === "above");
  assert.deepEqual(place(600, 400, undefined, { before: pushed }), pushed);
  // Below stays below when there is room above again, unless somebody stands there.
  const below = place(600, 200);
  assert.equal(below.side, "below");
  assert.equal(place(600, 270, undefined, { before: below }).side, "below");
  assert.equal(place(600, 270, person(600, 320), { before: below }).side, "above");
});

test("in a low forest the card is as wide as the side without the user's resident", () => {
  const anchor = person(400, 120);
  assert.equal(widthBeside(anchor, 700), 372 - tailLength - edge);
  assert.equal(widthBeside(anchor, 700, person(340, 120)), 700 - 428 - tailLength - edge);
  // Too little room there: it stays readable and covers them.
  assert.equal(widthBeside(person(560, 120), 700, person(500, 120)), 532 - tailLength - edge);
  assert.equal(widthBeside(anchor, 700, person(400, 180)), 372 - tailLength - edge);
});
