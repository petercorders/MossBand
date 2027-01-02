import assert from "node:assert/strict";
import test from "node:test";

const saved = new Map();
globalThis.localStorage = { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
// A fresh copy of the module is the app started again.
let starts = 0;
const start = () => import(`../src/age.ts?${starts++}`);
const hour = 3_600_000;

test("a resident looks a step older after 4 hours, 1 day and 3 days", async () => {
  const { ageAt } = await start();
  const ages = [0, 4 * hour - 1, 4 * hour, 24 * hour - 1, 24 * hour, 72 * hour - 1, 72 * hour, 900 * hour]
    .map((age) => ageAt(1000, 1000 + age));
  assert.deepEqual(ages, [0, 0, 1, 1, 2, 2, 3, 3]);
  assert.equal(ageAt(undefined, 900 * hour), 0);
});

test("a session keeps its beginning over a restart until a new conversation, or until its tab closes", async () => {
  saved.clear();
  let age = await start();
  assert.equal(age.sessionSince("w0", 10), 10);
  assert.equal(age.sessionSince("w0.1", 20), 20);
  age = await start();
  assert.equal(age.sessionSince("w0", 500), 10);
  age.beginSession("w0", 600);
  assert.equal(age.sessionSince("w0", 700), 600);
  age.forgetSession("w0");
  assert.equal((await start()).sessionSince("w0", 800), 800);
  age = await start();
  age.forgetPlaceSessions("w0");
  assert.equal(age.sessionSince("w0.1", 900), 900);
});

test("a clock set back makes nobody older and loses nothing", async () => {
  saved.clear();
  const { ageAt, sessionSince } = await start();
  const since = sessionSince("w0", 100 * hour);
  assert.equal(ageAt(since, 10 * hour), 0);
  assert.equal(ageAt(sessionSince("w0", 10 * hour), 105 * hour), 1);
});

test("unreadable or refused storage starts everyone young", async () => {
  saved.set("mossband-session-ages", "{");
  assert.equal((await start()).sessionSince("w0", 5), 5);
  saved.set("mossband-session-ages", '{"w0":"old"}');
  assert.equal((await start()).sessionSince("w0", 6), 6);
});
