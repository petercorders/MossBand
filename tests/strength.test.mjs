import assert from "node:assert/strict";
import test from "node:test";
import { muscle, strengthFor, strengthSteps } from "../src/strength.ts";

const saved = new Map();
globalThis.localStorage = { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
// A fresh copy of the module is the app started again.
let starts = 0;
const start = () => import(`../src/age.ts?strength${starts++}`);

test("strength begins at 300,000 tokens and is at its most from 30 million, in eight steps", () => {
  assert.equal(strengthSteps, 8);
  for (const tokens of [undefined, NaN, 0, 299_999]) assert.equal(strengthFor(tokens), 0);
  assert.equal(strengthFor(300_000), 1);
  assert.equal(strengthFor(29_000_000), 7);
  assert.equal(strengthFor(30_000_000), 8);
  assert.equal(strengthFor(900_000_000), 8);
  // The logarithm: the same factor of tokens is the same number of steps.
  assert.equal(strengthFor(3_000_000), 4);
  const steps = new Set(Array.from({ length: 2000 }, (_, i) => strengthFor(300_000 * 100 ** (i / 1999))));
  assert.deepEqual([...steps], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(muscle(0), 0);
  assert.equal(muscle(1), 0.2);
  assert.equal(muscle(8), 1);
});

test("the tokens of a session outlast a restart, until a new conversation or until its tab closes", async () => {
  saved.clear();
  let age = await start();
  age.sessionSince("w0", 1);
  assert.equal(age.sessionTokens("w0"), undefined);
  assert.equal(age.recordTokens({ w0: 5, "w0.1": 6, w1: 7 }, age.tokenMark()), true);
  // A session that is not named keeps its number.
  assert.equal(age.recordTokens({ w0: 5 }, age.tokenMark()), false);
  age = await start();
  assert.deepEqual([age.sessionTokens("w0"), age.sessionTokens("w0.1")], [5, 6]);
  // Seeing a tab for the first time takes nothing away.
  age.sessionSince("w1", 2);
  assert.equal(age.sessionTokens("w1"), 7);
  age.beginSession("w0", 3);
  assert.equal(age.sessionTokens("w0"), undefined);
  age.forgetSession("w1");
  assert.equal((await start()).sessionTokens("w1"), undefined);
  age.forgetPlaceSessions("w0");
  assert.equal((await start()).sessionTokens("w0.1"), undefined);
});

test("an answer to a question asked before a new conversation does not bring the old number back", async () => {
  saved.clear();
  const age = await start();
  const mark = age.tokenMark();
  age.beginSession("w0");
  age.recordTokens({ w0: 9_000_000, w1: 8 }, mark);
  assert.deepEqual([age.sessionTokens("w0"), age.sessionTokens("w1")], [undefined, 8]);
  age.recordTokens({ w0: 4 }, age.tokenMark());
  assert.equal(age.sessionTokens("w0"), 4);
});
