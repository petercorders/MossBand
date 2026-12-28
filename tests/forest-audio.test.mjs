import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultForestAudio, forestSoundClock, readForestAudio, workSounds } from "../src/forest-audio.ts";
import { ForestSynth } from "../src/forest-synth.ts";
import { nextWorkPicture, workSoundCue } from "../src/motion.ts";
import { workKinds } from "../src/seats.ts";

test("sound starts off and accepts only a saved boolean and a finite volume", () => {
  for (const value of [null, "broken", "{}", "null", "false"]) assert.deepEqual(readForestAudio(value), defaultForestAudio);
  assert.deepEqual(readForestAudio('{"enabled":true,"volume":52}'), { enabled: true, volume: 52 });
  assert.deepEqual(readForestAudio('{"enabled":"true","volume":-1}'), { enabled: false, volume: 0 });
  assert.deepEqual(readForestAudio('{"enabled":true,"volume":101}'), { enabled: true, volume: 100 });
  assert.deepEqual(readForestAudio('{"enabled":true,"volume":1e400}'), { enabled: true, volume: 35 });
});

test("the forest sounds a work contact once as the motion crosses it", () => {
  assert.equal(workSoundCue("chop", 0, 0, 1.17, 1.24, 0), "wood");
  assert.equal(workSoundCue("chop", 0, 0, 1.24, 1.30, 0), undefined);
  assert.equal(workSoundCue("water", 0, 0, 0.70, 0.78, 0), "pour");
  assert.equal(workSoundCue("fish", 0, 0, 1.48, 1.55, 0), "splash");
  assert.equal(workSoundCue("cook", 0, 0, 1.55, 1.65, 0), "stir");
  assert.equal(workSoundCue("cook", 0, 0, 7.96, 8.02, 0), undefined);
  assert.equal(workSoundCue("chop", 1, 0, 0.09, 0.14, 0), "brush");
  assert.equal(workSoundCue("gather", 0, 0, 1.62, 1.71, 0), "brush");
  assert.equal(workSoundCue("haul", 0, 0, 3.12, 3.20, 0), "wood");
  assert.equal(workSoundCue("chop", 0, 1.22, 1.17, 1.24, 0), undefined);
  assert.equal(workSoundCue("chop", 0, 0, 0.10, 1.24, 0), undefined);
  for (const [site, kind] of workKinds.entries()) {
    for (let seat = 0; seat < 4; seat++) {
      const index = site * 4 + seat;
      let sounded = false;
      for (let frame = 1; frame < 360; frame++) {
        if (workSoundCue(kind, index, 0, (frame - 1) / 20, frame / 20, 0)) sounded = true;
      }
      assert(sounded, `${kind} seat ${seat + 1} has a work cue`);
    }
  }
});

test("only residents still visible at the same worksite can sound", () => {
  const worker = { id: "w0", kind: "chop", index: 0, started: 0, face: 0, pan: -0.3, level: 0.6 };
  const before = { clock: 1.17, steady: false, workers: [worker] };
  const after = { clock: 1.24, steady: false, workers: [worker] };
  assert.deepEqual(workSounds(before, after), [{ sound: "wood", pan: -0.3, level: 0.6 }]);
  assert.deepEqual(workSounds({ ...before, steady: true }, { ...after, steady: true }), workSounds(before, after));
  assert.deepEqual(workSounds({ ...before, workers: [] }, after), []);
  assert.deepEqual(workSounds(before, { ...after, workers: [] }), []);
  assert.deepEqual(workSounds(before, { ...after, steady: true }), []);
  assert.deepEqual(workSounds(before, { ...after, workers: [{ ...worker, started: 1.21 }] }), []);
});

test("a contact inside a held pose is heard without redrawing the forest or replaying a sleep", () => {
  const drawn = 1.276;
  const nap = (nextWorkPicture("haul", 2, 0, drawn) - drawn) * 1000;
  assert(nap > 800, "the picture does not need to be drawn again for the contact");
  const clock = (milliseconds) => forestSoundClock(drawn, 1000, nap, milliseconds);
  assert.equal(workSoundCue("haul", 2, 0, clock(1290), clock(1335), 0), "brush");
  assert.equal(workSoundCue("haul", 2, 0, clock(1335), clock(1390), 0), undefined);
  assert(clock(8000) < 2.21, "the clock does not advance through a long interruption");
  assert.equal(forestSoundClock(drawn, undefined, nap, 8000), drawn);
});

function standIn() {
  const parameter = () => ({ value: 0, setTargetAtTime() {}, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const node = () => ({ connect(output) { return output; }, disconnect() {}, start() {}, stop() {} });
  const pans = [];
  let calls = 0;
  const context = {
    sampleRate: 100, destination: node(),
    createBuffer(_channels, length, rate) {
      return { duration: length / rate, getChannelData: () => new Float32Array(length) };
    },
    createGain: () => ({ ...node(), gain: parameter() }),
    createBufferSource: () => ({ ...node(), playbackRate: parameter() }),
    createBiquadFilter: () => ({ ...node(), frequency: parameter(), Q: parameter() }),
    createOscillator() { calls++; return { ...node(), frequency: parameter() }; },
    createStereoPanner() {
      const pan = parameter();
      pans.push(pan);
      return { ...node(), pan };
    },
  };
  return { synth: new ForestSynth(context, () => 0.5), pans, calls: () => calls };
}

test("the mix accepts at most three overlapping workers and takes the nearest first", () => {
  const { synth, pans } = standIn();
  const voices = Array.from({ length: 8 }, (_, index) => ({ sound: "pour", level: index / 8, pan: index / 8 }));
  assert.equal(synth.play(voices, 0), 3);
  assert.deepEqual(pans.slice(4).map(({ value }) => value), [7 / 8, 6 / 8, 5 / 8]);
  assert.equal(synth.play(voices, 0.4), 0);
  assert.equal(synth.play(voices, 1.1), 3);
});

test("clear summer nights have insects while winter nights and active snow stay quiet", () => {
  for (const [season, night, precipitation, expectCalls] of [
    ["summer", 1, 0, true], ["winter", 1, 0, false], ["winter", 0, 1, false], ["summer", 0, 0, true],
  ]) {
    const { synth, calls } = standIn();
    synth.ambience({ season, night, precipitation }, 0);
    synth.ambience({ season, night, precipitation }, 4);
    assert.equal(calls() > 0, expectCalls, `${season} night=${night} precipitation=${precipitation}`);
  }
});
