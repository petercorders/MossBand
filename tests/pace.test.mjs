import assert from "node:assert/strict";
import test from "node:test";
import { workSounds } from "../src/forest-audio.ts";
import { nextWorkPicture, workSoundCue } from "../src/motion.ts";
import { fastestPace, LoadWatch, paceFor, WorkClock } from "../src/pace.ts";

const close = (actual, expected, within = 1e-9) => assert(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);

test("the pace rises smoothly from 1 for a quiet session to its top at four cores", () => {
  for (const quiet of [undefined, -1, 0, 0.1, 0.15, NaN]) assert.equal(paceFor(quiet), 1);
  close(paceFor(1), 1.5);
  assert.equal(paceFor(4), fastestPace);
  assert.equal(paceFor(16), fastestPace);
  for (let used = 0; used < 5; used += 0.01) {
    const step = paceFor(used + 0.01) - paceFor(used);
    assert(step >= 0 && step < 0.02, `${used} cores`);
  }
});

test("a work clock starts with the forest's time at each arrival", () => {
  const clock = new WorkClock();
  assert.equal(clock.read(10, 12), 12);
  clock.advance(10, 10, 2);
  assert.equal(clock.read(10, 10), 10);
  clock.advance(10, 20, 2);
  assert(clock.read(10, 20) > 25);
  // Somewhere else, and back at work.
  assert.equal(clock.read(30, 30), 30);
  clock.advance(30, 30, 2);
  assert.equal(clock.read(30, 30), 30);
});

test("a change of pace never makes the clock jump, and takes about two seconds", () => {
  const clock = new WorkClock();
  let before = 0;
  for (let frame = 1; frame <= 600; frame++) {
    const time = frame / 30;
    const drawn = clock.read(0, time);
    clock.advance(0, time, time < 10 ? fastestPace : 1);
    const after = clock.read(0, time);
    close(after, drawn, 0.002);
    assert(after > before && after - before < fastestPace / 30 + 1e-9, `at ${time}`);
    before = after;
  }
  const pace = (time) => clock.read(0, time + 1) - clock.read(0, time);
  close(pace(20), 1);
  const rising = new WorkClock();
  rising.advance(0, 1, fastestPace);
  close(rising.read(0, 2) - rising.read(0, 1), 1.6, 1e-9);
  rising.advance(0, 2, fastestPace);
  close(rising.read(0, 3) - rising.read(0, 2), fastestPace);
});

test("the next picture is asked for when the clock gets there", () => {
  const clock = new WorkClock();
  clock.advance(0, 10, 2);
  clock.advance(0, 20, 2);
  const next = (at) => nextWorkPicture("chop", 0, 0, at);
  // A moment at which the axe rests for a while.
  let drawn = 20;
  while (next(clock.read(0, drawn)) - clock.read(0, drawn) < 0.2) drawn += 0.01;
  clock.advance(0, drawn, 2);
  const due = clock.due(0, drawn, next);
  close(clock.read(0, due), next(clock.read(0, drawn)));
  close(due - drawn, (next(clock.read(0, drawn)) - clock.read(0, drawn)) / 2);
  // At pace 1 it is the forest's own moment.
  assert.equal(new WorkClock().due(0, drawn, next), next(drawn));
});

test("at twice the pace the sound still comes with the strike", () => {
  const clock = new WorkClock();
  clock.advance(0, 20, 2);
  clock.advance(0, 30, 2);
  const worker = { id: "w0", kind: "chop", index: 0, started: 0, face: 0, pan: 0, level: 1 };
  const scene = (time) => ({ clock: time, steady: false, workers: [{ ...worker, clock: clock.read(0, time) }] });
  let sounds = 0, strikes = 0;
  for (let frame = 1; frame <= 400; frame++) {
    const before = 30 + (frame - 1) / 20, after = 30 + frame / 20;
    const heard = workSounds(scene(before), scene(after)).length;
    const struck = workSoundCue("chop", 0, 0, clock.read(0, before), clock.read(0, after), 0) ? 1 : 0;
    assert.equal(heard, struck);
    sounds += heard;
    strikes += struck;
  }
  // Twenty seconds at twice the pace are forty seconds of chopping.
  assert(sounds === strikes && sounds >= 22 && sounds <= 23, `${sounds} strikes`);
});

test("the ladles of a pot go round on the forest's time", () => {
  // The cook's own clock is far ahead, and the round is where the forest is.
  assert.equal(workSoundCue("cook", 0, 0, 1.55, 1.65, 0, [1.55, 1.65]), "stir");
  assert.equal(workSoundCue("cook", 0, 0, 1.55, 1.65, 0, [1.7, 1.8]), undefined);
});

function watched() {
  const state = { time: 0, wanted: true, calls: 0, changes: 0, answer: undefined };
  const watch = new LoadWatch(
    () => { state.calls++; return new Promise((resolve, reject) => state.answer = { resolve, reject }); },
    () => state.wanted, () => state.changes++, () => state.time, 1);
  // One core in use since the reading before.
  const answer = async (at) => {
    state.answer.resolve({ at, sessions: { a: at }, outside: {} });
    await new Promise((done) => setTimeout(done, 10));
  };
  return { state, watch, answer };
}

test("one question at a time, and the first reading after a pause only starts anew", async () => {
  const { state, watch, answer } = watched();
  watch.wake();
  watch.wake();
  assert.equal(state.calls, 1);
  await answer(1000);
  assert.equal(watch.pace("sessions", "a"), 1);
  await answer(2000);
  close(watch.pace("sessions", "a"), 1.5);
  assert.equal(watch.pace("outside", "a"), 1);
  assert.equal(state.changes, 1);
  state.wanted = false;
  watch.wake();
  assert.equal(watch.pace("sessions", "a"), 1);
  state.wanted = true;
  watch.wake();
  assert.equal(state.calls, 3, "the one on its way is still the only one");
  // Asked before the pause: not believed.
  await answer(9000);
  await answer(10000);
  assert.equal(watch.pace("sessions", "a"), 1);
  await answer(11000);
  close(watch.pace("sessions", "a"), 1.5);
  state.wanted = false;
  watch.wake();
});

test("an answer that comes late or fails leaves everyone at pace 1 after a few seconds", async () => {
  const { state, watch, answer } = watched();
  watch.wake();
  await answer(1000);
  await answer(2000);
  state.time = 6000;
  state.answer.reject(new Error("no"));
  await new Promise((done) => setTimeout(done, 10));
  close(watch.pace("sessions", "a"), 1.5);
  state.time = 7001;
  assert.equal(watch.pace("sessions", "a"), 1);
  state.time = 20000;
  await answer(3000);
  assert.equal(watch.pace("sessions", "a"), 1, "took longer than an answer is believed");
  state.wanted = false;
  watch.wake();
});
