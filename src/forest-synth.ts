import type { Season } from "./forest-season.ts";

export interface ForestAmbience {
  season: Season;
  night: number;
  precipitation: number;
}

export type WorkSound = "wood" | "brush" | "pour" | "splash" | "stir";
export interface ForestVoice {
  sound: WorkSound;
  pan: number;
  level: number;
}

export const maxWorkVoices = 3;
const clamp = (value: number) => Math.min(1, Math.max(0, value));

function audioRandom() {
  // Generating a noise buffer must not consume the forest's randomness for residents and wildlife.
  let seed = crypto.getRandomValues(new Uint32Array(1))[0];
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

function noise(context: BaseAudioContext, seconds: number, random: () => number) {
  const length = Math.ceil(context.sampleRate * seconds);
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const values = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) values[i] = 2 * random() - 1;
  return buffer;
}

// White noise can wrap like any other sample of white noise. The filters stay running at the seam.
function bed(context: BaseAudioContext, random: () => number, output: AudioNode,
  seconds: number, frequency: number, width: number, pan: number) {
  const source = context.createBufferSource();
  const filter = context.createBiquadFilter();
  const gain = context.createGain();
  const stereo = context.createStereoPanner();
  source.buffer = noise(context, seconds, random);
  source.loop = true;
  filter.type = "bandpass";
  filter.frequency.value = frequency;
  filter.Q.value = width;
  gain.gain.value = 0;
  stereo.pan.value = pan;
  source.connect(filter).connect(gain).connect(stereo).connect(output);
  source.start(0, seconds * random());
  return { source, filter, gain: gain.gain, pan: stereo.pan };
}

const work = {
  wood: { length: 0.18, frequency: 670, q: 0.72, level: 0.74, tone: [144, 93, 0.115] },
  brush: { length: 0.33, frequency: 1630, q: 0.66, level: 0.66 },
  pour: { length: 0.97, frequency: 1910, q: 0.62, level: 0.42, tone: [410, 245, 0.029] },
  splash: { length: 0.39, frequency: 1390, q: 0.64, level: 0.59, tone: [259, 115, 0.066] },
  stir: { length: 0.42, frequency: 720, q: 0.85, level: 0.54, tone: [223, 198, 0.044] },
} as const;

interface Voice {
  end: number;
  stop: (at: number) => void;
}

// The same audio graph is driven from the window and rendered to files with OfflineAudioContext.
export class ForestSynth {
  private readonly context: BaseAudioContext;
  private readonly random: () => number;
  private readonly master: AudioParam;
  private readonly output: GainNode;
  private readonly left: ReturnType<typeof bed>;
  private readonly right: ReturnType<typeof bed>;
  private readonly air: ReturnType<typeof bed>;
  private readonly rain: ReturnType<typeof bed>;
  private readonly texture: AudioBuffer;
  private voices: Voice[] = [];
  private wild?: Voice;
  private nextWeather = 0;
  private nextCall = 0;
  private wind = 0.5;
  private tumble = 0.5;
  private ripple = 0.4;

  constructor(context: BaseAudioContext, random = audioRandom()) {
    this.context = context;
    this.random = random;
    this.output = context.createGain();
    this.master = this.output.gain;
    this.master.value = 0;
    this.output.connect(context.destination);
    this.left = bed(context, random, this.output, 9.271, 720, 0.57, -0.48);
    this.right = bed(context, random, this.output, 13.847, 1150, 0.73, 0.40);
    this.air = bed(context, random, this.output, 11.173, 370, 0.53, 0.16);
    this.rain = bed(context, random, this.output, 17.381, 3550, 0.82, 0);
    this.texture = this.left.source.buffer!;
  }

  level(level: number, at: number, time = 0.46) {
    this.master.setTargetAtTime(clamp(level) * 0.76, at, time);
  }

  quiet(at: number) {
    this.level(0, at, 0.075);
    for (const voice of this.voices) if (voice.end > at) voice.stop(at);
    if (this.wild && this.wild.end > at) this.wild.stop(at);
    this.nextWeather = 0;
    this.nextCall = 0;
  }

  ambience({ season, night, precipitation }: ForestAmbience, at: number) {
    if (at < this.nextWeather) return;
    this.nextWeather = at + 0.22;
    const winter = season === "winter";
    const shower = clamp(precipitation);
    const creek = (winter ? 0.65 : 1) * (1 - night * 0.17) * (1 - shower * 0.22);
    this.wind += (this.random() - this.wind) * 0.24;
    this.tumble += (this.random() - this.tumble) * 0.52;
    // Uneven swells in the two channels leave quiet pockets around the work sounds.
    this.ripple += (this.random() ** 3 - this.ripple) * 0.55;
    this.left.gain.setTargetAtTime(creek * (0.019 + this.tumble * 0.024 + this.ripple * 0.145), at, 0.16);
    this.right.gain.setTargetAtTime(creek * (0.022 + (1 - this.tumble) * 0.04 + this.ripple * 0.095), at, 0.24);
    this.left.filter.frequency.setTargetAtTime(555 + this.tumble * 440, at, 0.30);
    this.right.filter.frequency.setTargetAtTime(950 + (1 - this.tumble) * 490, at, 0.43);
    this.air.filter.frequency.setTargetAtTime((winter ? 245 : 355) + this.wind * 275, at, 0.58);
    this.air.gain.setTargetAtTime((0.023 + this.wind * 0.06) * (winter ? 0.5 : 1) * (1 - shower * 0.27), at, 0.65);
    this.air.pan.setTargetAtTime(this.wind * 0.9 - 0.45, at, 0.85);
    this.rain.gain.setTargetAtTime(winter ? 0 : shower * (0.14 + this.wind * 0.07), at, 0.53);

    if (this.nextCall === 0) this.nextCall = at + 1.8 + this.random() * 2;
    if (at < this.nextCall) return;
    this.nextCall = at + 2.5 + this.random() * (night > 0.6 ? 5.2 : 8.3);
    if (shower > 0.48 || winter && night > 0.6) return;
    if (winter && this.random() > 0.50) return;
    if (this.wild && this.wild.end > at) return;
    this.wild = this.call(at, night > 0.6, (1 - shower) * (winter ? 0.67 : 1));
  }

  play(candidates: readonly ForestVoice[], at: number) {
    this.voices = this.voices.filter(({ end }) => end > at);
    const space = maxWorkVoices - this.voices.length;
    if (space <= 0 || !candidates.length) return 0;
    const chosen = [...candidates].sort((a, b) => b.level - a.level).slice(0, space);
    for (const voice of chosen) this.voices.push(this.workSound(voice, at));
    return chosen.length;
  }

  private channel(pan: number, level: number, end: number) {
    const gain = this.context.createGain();
    const stereo = this.context.createStereoPanner();
    stereo.pan.value = Math.min(1, Math.max(-1, pan));
    gain.gain.value = level;
    gain.connect(stereo).connect(this.output);
    return {
      gain,
      end,
      disconnect: () => { gain.disconnect(); stereo.disconnect(); },
      stop: (when: number) => gain.gain.setTargetAtTime(0, when, 0.035),
    };
  }

  private envelope(output: AudioNode, at: number, length: number, attack: number, level: number) {
    const gain = this.context.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(level, at + attack);
    gain.gain.exponentialRampToValueAtTime(0.00001, at + length * 0.90);
    gain.gain.linearRampToValueAtTime(0, at + length);
    gain.connect(output);
    return gain;
  }

  private chirp(output: AudioNode, at: number, length: number, attack: number, start: number, end: number, level: number) {
    const tone = this.context.createOscillator();
    tone.frequency.setValueAtTime(start, at);
    tone.frequency.exponentialRampToValueAtTime(end, at + length);
    tone.connect(this.envelope(output, at, length, attack, level));
    tone.start(at);
    tone.stop(at + length);
    return tone;
  }

  private workSound({ sound, pan, level }: ForestVoice, at: number) {
    const profile = work[sound];
    const speed = 0.85 + this.random() * 0.30;
    const length = profile.length / speed;
    const voice = this.channel(pan, clamp(level) * (0.74 + 0.26 * this.random()), at + length + 0.01);
    const source = this.context.createBufferSource();
    source.buffer = this.texture;
    source.playbackRate.value = speed;
    const filter = this.context.createBiquadFilter();
    filter.type = "bandpass";
    filter.Q.value = profile.q;
    filter.frequency.setValueAtTime(profile.frequency * speed * 1.1, at);
    filter.frequency.exponentialRampToValueAtTime(profile.frequency * speed * 0.69, at + length);
    const attack = sound === "pour" ? length * 0.15 : sound === "stir" ? length * 0.24 : sound === "wood" ? 0.017 : 0.026;
    source.connect(filter).connect(this.envelope(voice.gain, at, length, attack, profile.level));
    source.start(at, (this.texture.duration - 1.5) * this.random());
    source.stop(at + length);
    source.onended = voice.disconnect;
    if ("tone" in profile) {
      const [from, to, gain] = profile.tone;
      this.chirp(voice.gain, at + 0.009, length * 0.53, attack * 0.62, from * speed, to * speed, gain);
    }
    return voice;
  }

  private call(at: number, insect: boolean, level: number) {
    const voice = this.channel(this.random() * 1.5 - 0.75, level, at + 0.84);
    const count = 2 + Math.floor(this.random() * (insect ? 4 : 2));
    const pitch = (insect ? 3800 : 1730) * (0.8 + this.random() * 0.4);
    for (let i = 0, start = at; i < count; i++) {
      const length = insect ? 0.045 + this.random() * 0.024 : 0.074 + this.random() * 0.084;
      const from = pitch * (0.88 + this.random() * 0.31);
      const note = this.chirp(voice.gain, start, length, insect ? 0.009 : 0.019, from,
        from * (insect ? 1.04 : 0.75 + this.random() * 0.63), insect ? 0.028 : 0.065);
      if (i === count - 1) note.onended = voice.disconnect;
      start += length + 0.026 + this.random() * 0.082;
    }
    return voice;
  }
}
