import assert from "node:assert/strict";
import { open } from "./harness.mjs";

export function silentAudio() {
  // No device is opened, even if the app mistakes this stand-in for a live context.
  const probe = window.audioProbe = { contexts: 0, resumes: 0, suspends: 0, closes: 0, updates: 0, levels: [] };
  const instances = [];
  class SilentContext extends OfflineAudioContext {
    liveState = "suspended";
    gains = 0;
    get state() { return this.liveState; }
    get currentTime() { return this.frozenTime ?? performance.now() / 1000; }
    constructor() {
      super(2, 48000, 48000);
      probe.contexts++;
      if (localStorage.getItem("test.audio-blocked") === "yes") throw new Error("No device");
      instances.push(this);
    }
    setState(state) {
      this.liveState = state;
      queueMicrotask(() => this.onstatechange?.(new Event("statechange")));
    }
    async resume() {
      probe.resumes++;
      if (localStorage.getItem("test.audio-gesture") === "yes") throw new DOMException("Gesture needed", "NotAllowedError");
      this.setState("running");
    }
    async suspend() { probe.suspends++; this.setState("suspended"); }
    async close() { probe.closes++; this.setState("closed"); }
    createGain() {
      const node = super.createGain();
      const parameter = node.gain;
      const master = this.gains++ === 0;
      const setTarget = parameter.setTargetAtTime;
      parameter.setTargetAtTime = (value, time, rate) => {
        if (master) probe.levels.push({ value, rate, from: parameter.value });
        else probe.updates++;
        return setTarget.call(parameter, value, time, rate);
      };
      return node;
    }
  }
  Object.defineProperty(window, "AudioContext", { value: SilentContext });
  window.interruptAudio = () => instances.at(-1).setState("interrupted");
  window.freezeAudio = () => {
    const context = instances.at(-1);
    context.frozenTime = context.currentTime;
  };
}

export async function forestAudioLifecycle() {
  const { page, ok } = await open({ locale: "en-US", initPage: silentAudio, reducedMotion: "reduce" });
  const probe = () => page.evaluate(() => audioProbe);
  const opener = page.getByRole("button", { name: "Forest settings" });
  const sound = page.getByRole("checkbox", { name: "Forest sounds" });
  const volume = page.getByRole("slider", { name: "Volume" });
  await opener.click();
  assert.equal(await sound.isChecked(), false);
  assert(await volume.isDisabled());
  assert.equal((await probe()).contexts, 0, "sound stays off even after opening settings");
  await sound.check();
  await ok("sound runs with reduced motion", async () => (await probe()).updates > 6);
  const first = (await probe()).levels[0];
  assert.equal(first.from, 0);
  assert(first.value > 0 && first.rate >= 0.25, "the first sound fades in from zero");
  await volume.focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  assert.equal(await volume.inputValue(), "2");
  await page.keyboard.press("Escape");

  await page.evaluate(() => { hiddenNow = true; document.dispatchEvent(new Event("visibilitychange")); });
  await ok("audio processing suspends when covered", async () => (await probe()).suspends >= 1);
  const asleep = await probe();
  assert(asleep.levels.some(({ value, rate }) => value === 0 && rate > 0), "sound fades toward silence before suspending");
  await page.waitForTimeout(330);
  assert.equal((await probe()).updates, asleep.updates, "no ambient or work events are scheduled while covered");
  await page.evaluate(() => { hiddenNow = false; document.dispatchEvent(new Event("visibilitychange")); });
  await ok("uncovering wakes the same device", async () => (await probe()).updates > asleep.updates);
  assert.equal((await probe()).contexts, 1);

  await page.evaluate(() => dispatchEvent(new Event("blur")));
  await ok("a visible background window also suspends", async () => (await probe()).suspends > asleep.suspends);
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await ok("focus resumes it", async () => (await probe()).resumes >= 3);
  const resumes = (await probe()).resumes;
  await page.evaluate(() => interruptAudio());
  await ok("an interrupted context resumes", async () => (await probe()).resumes > resumes);
  await page.evaluate(() => freezeAudio());
  await ok("a frozen device is reopened once", async () => (await probe()).closes === 1 && (await probe()).contexts === 2);

  await page.reload();
  await opener.click();
  assert(await sound.isChecked());
  assert.equal(await volume.inputValue(), "2");
  await ok("saved audio starts in the next window", async () => (await probe()).updates > 6);
  assert.equal((await probe()).levels[0].from, 0);
  await sound.uncheck();
  await ok("turning off releases the audio device", async () => (await probe()).closes === 1);
  await page.reload();
  await opener.click();
  assert.equal(await sound.isChecked(), false);
  assert.equal((await probe()).contexts, 0);
}

export async function forestAudioRetry() {
  const { page, ok } = await open({ locale: "en-US", initPage: silentAudio });
  await page.evaluate(() => localStorage.setItem("test.audio-blocked", "yes"));
  await page.getByRole("button", { name: "Forest settings" }).click();
  const sound = page.getByRole("checkbox", { name: "Forest sounds" });
  const retry = page.getByRole("button", { name: "Try again" });
  const status = page.locator("#forest-sound-status");
  await sound.check();
  await retry.waitFor();
  assert.match(await status.textContent(), /Audio output could not open/);
  await page.evaluate(() => {
    localStorage.removeItem("test.audio-blocked");
    localStorage.setItem("test.audio-gesture", "yes");
  });
  await retry.click();
  await ok("the autoplay rejection offers a gesture", async () => /Choose Try again/.test(await status.textContent()));
  await page.evaluate(() => localStorage.removeItem("test.audio-gesture"));
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  await ok("a retry starts audio after the device returns", () => page.evaluate(() => audioProbe.updates > 6));
  assert.equal(await status.textContent(), "");
}
