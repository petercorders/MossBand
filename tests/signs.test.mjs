import assert from "node:assert/strict";
import test from "node:test";
import { compactNames, fitSigns, namePreviewBox } from "../src/signs.ts";

const area = (left, top, right, bottom) => ({ left, top, right, bottom });
const bounds = { width: 220, height: 150 };
const at = (box, priority = 0, lift = 0, shown = true, canLift = true) => ({ box, priority, lift, shown, canLift });

test("long sibling names keep the distinguishing part even with an identical suffix", () => {
  const suffix = "-a-very-long-forest-maintenance-branch";
  const first = "Worktree-04" + suffix;
  const second = "Worktree-16" + suffix;
  const compact = compactNames([first, second, "개울"]);
  assert.equal(compact.get(first), "…04" + suffix);
  assert.equal(compact.get(second), "…16" + suffix);
  assert.equal(compact.has("개울"), false);
});

test("independent worktree families with the same suffix retain a family cue", () => {
  const first = "billing-maintenance-incident-fix";
  const second = "checkout-maintenance-incident-fix";
  const names = compactNames([first, second, first.replace("fix", "test"), second.replace("fix", "test")]);
  assert.equal(names.get(first), "bill…fix");
  assert.equal(names.get(second), "chec…fix");
});

test("the full name can stay next to its sign without covering a bubble", () => {
  const anchor = area(82, 64, 116, 88);
  assert.deepEqual(namePreviewBox(anchor, 120, 28, bounds, [area(32, 15, 165, 56)]), area(39, 96, 159, 124));
  assert.equal(namePreviewBox(anchor, 120, 28, bounds, [area(32, 15, 165, 56), area(20, 92, 100, 120)]), undefined);
});

test("the focused and waiting signs keep their anchors before ordinary signs", () => {
  const ordinary = at(area(20, 40, 90, 65));
  const waiting = at(area(24, 40, 94, 65), 1);
  const focused = at(area(26, 40, 96, 65), 2);
  const fit = fitSigns([ordinary, waiting, focused], bounds);
  assert.equal(fit.get(focused), 0);
  assert.equal(fit.get(waiting), 29);
  assert.equal(fit.has(ordinary), false);
});

test("a displaced sign stays where it was while space returns", () => {
  const lifted = at(area(40, 60, 110, 85), 0, 29);
  assert.equal(fitSigns([lifted], bounds).get(lifted), 29);
});

test("a label under a resident moves down a lane when a longer name needs its place", () => {
  const chosen = at(area(28, 52, 144, 83), 2);
  const front = { ...at(area(100, 52, 198, 83)), below: true };
  const fit = fitSigns([chosen, front], bounds);
  assert.equal(fit.get(chosen), 0);
  assert.equal(fit.get(front), -35);
  assert.equal(fitSigns([chosen, front], { ...bounds, height: 108 }).has(front), false);
});

test("obstacles and the forest's edges reserve space before signs", () => {
  const edge = at(area(0, 30, 40, 55));
  const blocked = at(area(60, 18, 123, 42));
  const justClear = at(area(135, 18, 185, 42));
  const fit = fitSigns([edge, blocked, justClear], bounds, area(62, 8, 126, 66));
  assert.equal(fit.has(edge), false);
  assert.equal(fit.has(blocked), false);
  assert.equal(fit.get(justClear), 0);
});

test("a hidden moving name needs room to come back, without jumping to a different lane", () => {
  const beside = at(area(24, 45, 95, 69), 1);
  const near = at(area(100, 45, 152, 69), 0, 0, false, false);
  const clear = at(area(104, 45, 156, 69), 0, 0, false, false);
  assert.equal(fitSigns([beside, near], bounds).has(near), false);
  assert.equal(fitSigns([beside, clear], bounds).get(clear), 0);
  const stillVisible = { ...near, shown: true };
  assert.equal(fitSigns([beside, stillVisible], bounds).get(stillVisible), 0);
});
