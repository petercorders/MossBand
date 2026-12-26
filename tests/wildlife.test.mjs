import assert from "node:assert/strict";
import test from "node:test";
import { wildlifePose } from "../src/wildlife-motion.ts";

test("the butterfly stays around a flower and disappears after a short visit", () => {
  assert.equal(wildlifePose("butterfly", 0).opacity, 0);
  for (let t = 0.1; t < 2.8; t += 0.1) {
    const pose = wildlifePose("butterfly", t);
    assert(pose);
    assert(Math.abs(pose.x) < 0.6 && Math.abs(pose.z) < 0.4);
    assert(pose.y < 0.5 && pose.opacity <= 0.85);
  }
  assert.equal(wildlifePose("butterfly", 2.8), undefined);
});

test("a creek ring spreads with low opacity before vanishing", () => {
  const early = wildlifePose("ripple", 0.2);
  const late = wildlifePose("ripple", 0.9);
  assert(early.radius < late.radius);
  assert(early.opacity < 0.4 && late.opacity < early.opacity);
  assert.equal(wildlifePose("ripple", 1.25), undefined);
});
