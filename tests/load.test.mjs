import assert from "node:assert/strict";
import test from "node:test";
import { cores } from "../src/load.ts";

const reading = (at, sessions, outside = {}) => ({ at, sessions, outside });
const none = { sessions: {}, outside: {} };

test("the first reading says nothing yet", () => {
  assert.deepEqual(cores(undefined, reading(10, { a: 500 })), none);
});

test("cores are processor time over time passed, for sessions and agents outside", () => {
  assert.deepEqual(
    cores(reading(1000, { a: 100 }, { "7-1": 0 }), reading(4000, { a: 3100 }, { "7-1": 6000 })),
    { sessions: { a: 1 }, outside: { "7-1": 2 } },
  );
});

test("a key that one reading lacks is left out", () => {
  assert.deepEqual(cores(reading(0, { gone: 1 }), reading(1000, { new: 5000 })), none);
});

test("a value that went down counts as no work", () => {
  assert.deepEqual(cores(reading(0, { a: 900 }), reading(1000, { a: 100 })).sessions, { a: 0 });
});

test("no time passed says nothing", () => {
  assert.deepEqual(cores(reading(5, { a: 1 }), reading(5, { a: 9 })), none);
});
