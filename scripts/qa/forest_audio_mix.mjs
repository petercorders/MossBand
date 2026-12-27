// MOSSBAND_PLAYWRIGHT=<playwright-core parent> node scripts/qa/forest_audio_mix.mjs [source root]
import { createRequire, stripTypeScriptTypes } from "node:module";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

const root = process.argv[2] ?? process.cwd();
const { chromium } = createRequire(path.resolve(process.env.MOSSBAND_PLAYWRIGHT ?? root, "package.json"))("playwright-core");
const server = http.createServer(async (request, response) => {
  if (request.url === "/") return response.end("<!doctype html><title>Offline forest audio</title>");
  if (!/^\/[\w-]+\.ts$/.test(request.url)) return response.writeHead(404).end();
  const source = await readFile(path.join(root, "src", path.basename(request.url)), "utf8");
  response.writeHead(200, { "content-type": "text/javascript" }).end(stripTypeScriptTypes(source));
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
try {
  const browser = await chromium.launch({ executablePath: process.env.MOSSBAND_CHROMIUM, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => { window.AudioContext = class { constructor() { throw new Error("Live audio forbidden"); } }; });
    await page.goto("http://127.0.0.1:" + server.address().port);
    const measurements = await page.evaluate(async () => {
      const { ForestSynth, maxWorkVoices } = await import("/forest-synth.ts");
      const { workSounds } = await import("/forest-audio.ts");
      const sampleRate = 48000, seconds = 20;
      const scene = { season: "summer", night: 0, precipitation: 0 };
      const workers = [
        ["chop", 0, 0.10, -0.78, 0.48], ["chop", 1, 0.78, -0.57, 0.50],
        ["water", 4, 0.96, -0.35, 0.66], ["water", 5, 0.32, -0.13, 0.65],
        ["cook", 8, 0, 0.18, 0.55], ["fish", 12, 0.31, 0.38, 0.53],
        ["fish", 14, 0.11, 0.55, 0.45], ["haul", 16, 0, 0.77, 0.42],
      ].map(([kind, index, started, pan, level], id) => ({ kind, index, started, pan, level, id: String(id), face: 0.34 }));
      const cues = [];
      let before;
      for (let at = 0; at < 19.45; at += 0.055) {
        const next = { ...scene, workers, steady: false, clock: at };
        const sounds = workSounds(before, next);
        if (sounds.length) cues.push([at, sounds]);
        before = next;
      }
      async function render({ ambience, work, forced, weather = scene }) {
        const ctx = new OfflineAudioContext(2, sampleRate * seconds, sampleRate);
        let seed = 41321;
        const synth = new ForestSynth(ctx, () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32));
        synth.level(1, 0);
        if (ambience) for (let at = 0; at < 19.45; at += 0.055) synth.ambience(weather, at);
        let played = 0;
        if (forced) played = synth.play(Array.from({ length: 8 }, () => ({ sound: "wood", pan: 0, level: 1 })), 2);
        else if (work) for (const [at, sounds] of work) played += synth.play(sounds, at);
        synth.quiet(19.45);
        return { buffer: await ctx.startRendering(), played };
      }
      const db = (power) => Number((10 * Math.log10(power)).toFixed(2));
      function power(buffer, start, duration) {
        let energy = 0, n = 0;
        for (let c = 0; c < 2; c++) {
          const values = buffer.getChannelData(c);
          for (let i = Math.round(start * sampleRate), end = i + Math.round(duration * sampleRate); i < end; i++) {
            energy += values[i] ** 2;
            n++;
          }
        }
        return energy / n;
      }
      async function inBand(buffer, frequency, q) {
        const ctx = new OfflineAudioContext(2, buffer.length, sampleRate);
        const source = ctx.createBufferSource();
        const band = ctx.createBiquadFilter();
        source.buffer = buffer;
        band.type = "bandpass";
        band.frequency.value = frequency;
        band.Q.value = q;
        source.connect(band).connect(ctx.destination);
        source.start();
        return ctx.startRendering();
      }
      const wet = { ...scene, precipitation: 0.95 };
      const background = (await render({ ambience: true })).buffer;
      const rain = (await render({ ambience: true, weather: wet })).buffer;
      const bands = {
        wood: { hz: 600, q: 0.8, length: 0.11, level: 0.49 },
        brush: { hz: 1500, q: 0.8, length: 0.15, level: 0.42 },
        pour: { hz: 1750, q: 0.7, length: 0.38, level: 0.65 },
        splash: { hz: 1300, q: 0.8, length: 0.17, level: 0.53 },
        stir: { hz: 660, q: 0.9, length: 0.22, level: 0.55 },
      };
      const separation = {};
      for (const [sound, { hz, q, length, level }] of Object.entries(bands)) {
        const starts = [2, 4.4, 6.8, 9.2, 11.6, 14, 16.4, 18.8];
        const dry = (await render({ work: starts.map((at) => [at, [{ sound, pan: 0, level }]]) })).buffer;
        const task = await inBand(dry, hz, q);
        const bed = await inBand(background, hz, q);
        const rainBed = await inBand(rain, hz, q);
        const mean = (buffer) => starts.reduce((sum, at) => sum + power(buffer, at, length), 0) / starts.length;
        separation[sound] = { hz, workDbfs: db(mean(task)), bedDbfs: db(mean(bed)), deltaDb: db(mean(task) / mean(bed)), rainDeltaDb: db(mean(task) / mean(rainBed)) };
      }
      const levels = Array.from({ length: 64 }, (_, i) => db(power(background, 2 + i / 4, 0.25))).sort((a, b) => a - b);
      const texture = {
        quarterSecondP10ToP90Db: Number((levels[57] - levels[6]).toFixed(2)),
        bandsDbfs: {},
      };
      for (const hz of [125, 500, 1000, 2000, 4000, 8000]) texture.bandsDbfs[hz] = db(power(await inBand(background, hz, 2), 2, 16));
      const mixed = {};
      for (const [name, precipitation] of [["clear", 0], ["rain", 0.95]]) {
        const { buffer, played } = await render({ ambience: true, work: cues, weather: { ...scene, precipitation } });
        let peak = 0;
        for (let c = 0; c < 2; c++) for (const sample of buffer.getChannelData(c)) peak = Math.max(peak, Math.abs(sample));
        mixed[name] = { peak: Number(peak.toFixed(5)), played };
      }
      const forced = await render({ ambience: true, forced: true });
      if (forced.played !== maxWorkVoices || maxWorkVoices !== 3) throw new Error("Work polyphony must stay at three");
      return { separation, texture, mixed, simultaneous: forced.played };
    });
    console.log(JSON.stringify(measurements, null, 2));
  } finally {
    await browser.close();
  }
} finally {
  server.close();
}
