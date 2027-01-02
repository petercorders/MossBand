// A resident whose session works the computer hard chops faster, and slows down again. The strikes are
// counted where they sound.
import assert from "node:assert/strict";
import { silentAudio } from "./forest-audio.mjs";
import { open } from "./harness.mjs";

// A strike of wood has a low knock, which no other sound here has.
export function countStrikes() {
  window.strikes = [];
  const make = BaseAudioContext.prototype.createOscillator;
  BaseAudioContext.prototype.createOscillator = function () {
    const tone = make.call(this);
    const set = tone.frequency.setValueAtTime;
    tone.frequency.setValueAtTime = function (value, at) {
      if (value > 120 && value < 170) strikes.push(performance.now());
      return set.call(this, value, at);
    };
    return tone;
  };
}

async function forest(options) {
  const p = await open({ locale: "en-US", initPage: silentAudio, names: ["Oak Grove"], ...options });
  const { page } = p;
  await page.evaluate(countStrikes);
  await page.getByRole("button", { name: "Forest settings" }).click();
  await page.getByRole("checkbox", { name: "Forest sounds" }).check();
  await page.keyboard.press("Escape");
  // The seconds between the last strikes, once there are enough new ones.
  const between = () => page.evaluate(() => {
    const last = strikes.slice(-4);
    return last.length === 4 ? (last[3] - last[0]) / 3000 : undefined;
  });
  const uses = (cores) => page.evaluate((cores) => { fake.cores = cores; strikes.length = 0; }, cores);
  const beats = async (what, right) => p.ok(what, async () => {
    const seconds = await between();
    return seconds !== undefined && right(seconds);
  }, true, 60_000);
  return Object.assign(p, { uses, beats, calls: () => page.evaluate(() => fake.loadCalls ?? 0) });
}

async function quicker(kind, key, options) {
  const p = await forest(options);
  // A blow of the axe and the next one are 1.78 seconds apart.
  await p.beats(`a quiet ${kind} chops at the usual pace`, (seconds) => seconds > 1.6 && seconds < 2);
  await p.uses({ [kind]: { [key]: 4 } });
  await p.beats(`a busy ${kind} chops faster`, (seconds) => seconds < 1.1);
  await p.uses({});
  await p.beats(`the ${kind} slows down again`, (seconds) => seconds > 1.6 && seconds < 2);
}

export async function busyResidentsWorkFaster() {
  await quicker("sessions", "w0", {});
}

export async function busyAgentsOutsideWorkFaster() {
  await quicker("outside", "11-5", { states: ["idle"], outside: [{ id: "11-5", agent: "codex", folder: "/x/0", minutes: 1 }] });
}

export async function reducedMotionAsksNoProcessorTime() {
  const p = await forest({ reducedMotion: "reduce" });
  // Longer than the time from one question to the next.
  await p.beats("the held pose still sounds", (seconds) => seconds < 2.5);
  assert.equal(await p.calls(), 0);
}
