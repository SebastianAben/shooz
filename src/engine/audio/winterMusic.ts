/**
 * The Winter Shooz tune: "Jingle Bells" (James Pierpont, 1857, public domain), arranged for a small
 * chiptune band. Verse and chorus, 32 bars of 4/4 with a light swing, about 44 seconds, then it starts over.
 */
const BPM = 176;
const STEPS_PER_BAR = 8;
const CHORUS_BAR = 16;
/** One step is an eighth note. */
export const WINTER_STEP_SECONDS = 60 / BPM / 2;
/** How late every second eighth comes, in steps. */
const SWING = 0.12;

type Part = "lead" | "bell" | "bass" | "chord" | "kick" | "brush" | "sleigh";
export interface WinterNote {
  /** Where it falls in the loop, swing included. */
  readonly step: number;
  readonly part: Part;
  /** MIDI number; the drums and sleigh bells have no pitch. */
  readonly midi: number;
  readonly steps: number;
  readonly velocity: number;
}

const NOTE = { C: 0, D: 2, E: 4, "F#": 6, G: 7, A: 9, B: 11 } as const;
const toMidi = (name: string) => 12 * (Number(name.at(-1)) + 1) + NOTE[name.slice(0, -1) as keyof typeof NOTE];

/** The three notes on the off-beats, then the two bass notes of the bar. */
const CHORDS = {
  G: ["G3 B3 D4", "G2", "D2"],
  C: ["G3 C4 E4", "C2", "G2"],
  D: ["F#3 A3 D4", "D2", "A2"],
} as const;

/** Each bar: its chord, then the melody as note and length in eighths. */
const BARS: readonly (readonly [keyof typeof CHORDS, string])[] = [
  // Verse
  ["G", "D4:2 B4:2 A4:2 G4:2"], ["G", "D4:6 D4:1 D4:1"], ["G", "D4:2 B4:2 A4:2 G4:2"], ["C", "E4:8"],
  ["C", "E4:2 C5:2 B4:2 A4:2"], ["D", "F#4:8"], ["D", "D5:2 D5:2 C5:2 A4:2"], ["G", "B4:8"],
  ["G", "D4:2 B4:2 A4:2 G4:2"], ["G", "D4:8"], ["G", "D4:2 B4:2 A4:2 G4:2"], ["C", "E4:6 E4:2"],
  ["C", "E4:2 C5:2 B4:2 A4:2"], ["D", "D5:2 D5:2 D5:2 D5:2"], ["D", "E5:2 D5:2 C5:2 A4:2"], ["G", "G4:4 D5:4"],
  // Chorus
  ["G", "B4:2 B4:2 B4:4"], ["G", "B4:2 B4:2 B4:4"], ["G", "B4:2 D5:2 G4:3 A4:1"], ["G", "B4:8"],
  ["C", "C5:2 C5:2 C5:3 C5:1"], ["G", "C5:2 B4:2 B4:2 B4:1 B4:1"], ["D", "B4:2 A4:2 A4:2 B4:2"], ["D", "A4:4 D5:4"],
  ["G", "B4:2 B4:2 B4:4"], ["G", "B4:2 B4:2 B4:4"], ["G", "B4:2 D5:2 G4:3 A4:1"], ["G", "B4:8"],
  ["C", "C5:2 C5:2 C5:3 C5:1"], ["G", "C5:2 B4:2 B4:2 B4:1 B4:1"], ["D", "D5:2 D5:2 C5:2 A4:2"], ["G", "G4:8"],
];

export const WINTER_LOOP_STEPS = BARS.length * STEPS_PER_BAR;

export const WINTER_NOTES: readonly WinterNote[] = BARS.flatMap(([chord, melody], bar) => {
  const [offBeat, low, high] = CHORDS[chord];
  const notes: WinterNote[] = [];
  const add = (part: Part, at: number, midi: number, steps: number, velocity: number) =>
    notes.push({ step: bar * STEPS_PER_BAR + at + (at % 2 === 1 ? SWING : 0), part, midi, steps, velocity });

  add("bass", 0, toMidi(low), 2.4, 1);
  add("bass", 4, toMidi(high), 2.4, 0.9);
  add("kick", 0, 0, 1, 0.8);
  add("kick", 4, 0, 1, 0.6);
  for (const at of [2, 6]) {
    for (const name of offBeat.split(" ")) add("chord", at, toMidi(name), 1, 1);
    add("brush", at, 0, 1, 1);
  }
  for (const [at, velocity] of [[0, 1], [2, 0.7], [4, 1], [6, 0.7], [7, 0.45]] as const) add("sleigh", at, 0, 1, velocity);

  let at = 0;
  for (const token of melody.split(" ")) {
    const [name, length] = token.split(":") as [string, string];
    add("lead", at, toMidi(name), Number(length), 1);
    // Bells ring the chorus along, an octave up.
    if (bar >= CHORUS_BAR) add("bell", at, toMidi(name) + 12, Math.min(3, Number(length)), 0.6);
    at += Number(length);
  }
  return notes;
}).sort((a, b) => a.step - b.step);

/** Full in the menus, quiet under a match so the clock and the crowd stay in front. */
export const MUSIC_LEVELS = { full: 0.5, quiet: 0.18 } as const;
export type MusicLevel = keyof typeof MUSIC_LEVELS;

const SILENT = 0.0001;
const TICK_MS = 250;
const LOOKAHEAD_SECONDS = 1;
const FADE_SECONDS = 0.12;

export interface WinterMusic {
  start(level: MusicLevel): void;
  stop(): void;
  /** Steps back for a moment, for a goal or a reveal. */
  duck(seconds: number): void;
  isPlaying(): boolean;
}

/** One source of a note, with the time it is planned to play. */
interface PlannedSource {
  readonly source: AudioScheduledSourceNode;
  readonly start: number;
  readonly end: number;
}

/**
 * The band for one stretch of music, from start to stop. A new stretch gets a new band, so the old one can
 * fade out under it and never comes back up when the music starts again at once.
 */
function createBand(ctx: BaseAudioContext, output: AudioNode, noise: AudioBuffer) {
  const fader = ctx.createGain();
  fader.gain.value = SILENT;
  fader.connect(output);

  /** A filter that stays connected for the whole life of the band. */
  function filter(type: BiquadFilterType, frequency: number, q: number, dest: AudioNode) {
    const node = ctx.createBiquadFilter();
    node.type = type;
    node.frequency.value = frequency;
    node.Q.value = q;
    node.connect(dest);
    return node;
  }
  const brushed = filter("bandpass", 2600, 0.6, fader);
  const jingle = filter("bandpass", 8200, 3, fader);
  const plucked = filter("lowpass", 2000, 0.7, fader);
  const sung = filter("lowpass", 2800, 0.7, fader);

  // A short, dark echo behind the melody and the bells.
  const echo = ctx.createGain();
  echo.gain.value = 0.1;
  const delay = ctx.createDelay(1);
  delay.delayTime.value = WINTER_STEP_SECONDS;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.38;
  const darken = filter("lowpass", 2600, 0.7, fader);
  echo.connect(delay);
  delay.connect(darken);
  darken.connect(feedback);
  feedback.connect(delay);
  sung.connect(echo);

  const planned = new Set<PlannedSource>();

  /** Runs its sources through one envelope and takes the note apart when it is over. */
  function sound(
    sources: readonly AudioScheduledSourceNode[], dests: readonly AudioNode[], at: number, length: number, peak: number,
    { attack = 0.006, hold = 0 } = {}
  ) {
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(SILENT, at);
    gain.gain.exponentialRampToValueAtTime(peak, at + attack);
    // A held note sinks to "hold" and lets go at the end; a struck one dies away at once.
    if (hold > 0) gain.gain.exponentialRampToValueAtTime(peak * hold, at + length - 0.08);
    gain.gain.exponentialRampToValueAtTime(SILENT, at + length);
    for (const dest of dests) gain.connect(dest);
    let playing = sources.length;
    for (const source of sources) {
      source.connect(gain);
      const plan = { source, start: at, end: at + length + 0.01 };
      planned.add(plan);
      source.onended = () => {
        planned.delete(plan);
        source.disconnect();
        playing -= 1;
        if (playing === 0) gain.disconnect();
      };
      source.start(at);
      source.stop(plan.end);
    }
  }

  function wave(type: OscillatorType, hz: number) {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = hz;
    return osc;
  }

  function hush() {
    const source = ctx.createBufferSource();
    source.buffer = noise;
    return source;
  }

  function playNote({ part, midi, steps, velocity }: WinterNote, at: number) {
    const hz = 440 * 2 ** ((midi - 69) / 12);
    const length = steps * WINTER_STEP_SECONDS;
    if (part === "lead") {
      sound([wave("square", hz), wave("triangle", hz)], [sung], at, length * 0.92 + 0.05, 0.04 * velocity, { hold: 0.45 });
    } else if (part === "bell") {
      sound([wave("sine", hz)], [fader, echo], at, Math.max(0.7, length + 0.35), 0.075 * velocity, { attack: 0.008, hold: 0.2 });
      sound([wave("sine", hz * 3)], [fader], at, 0.35, 0.016 * velocity, { attack: 0.003 });
    } else if (part === "bass") {
      sound([wave("triangle", hz)], [fader], at, length, 0.13 * velocity, { hold: 0.4 });
      // Phone speakers cannot play the low note; this one lets the ear find it.
      sound([wave("triangle", hz * 2)], [fader], at, length, 0.03 * velocity, { hold: 0.4 });
    } else if (part === "chord") {
      sound([wave("square", hz), wave("triangle", hz)], [plucked], at, 0.16, 0.022 * velocity, { attack: 0.004 });
    } else if (part === "kick") {
      const drum = wave("sine", 120);
      drum.frequency.setValueAtTime(120, at);
      drum.frequency.exponentialRampToValueAtTime(46, at + 0.1);
      sound([drum], [fader], at, 0.2, 0.22 * velocity, { attack: 0.003 });
    } else if (part === "brush") {
      sound([hush()], [brushed], at, 0.14, 0.05 * velocity, { attack: 0.012 });
    } else {
      sound([hush()], [jingle], at, 0.08, 0.05 * velocity, { attack: 0.003 });
    }
  }

  function fade(to: number, seconds: number) {
    const now = ctx.currentTime;
    fader.gain.cancelScheduledValues(now);
    fader.gain.setTargetAtTime(to, now, seconds / 3);
  }

  return {
    playNote,
    fade,
    /** Fades out for good: notes that have not begun never do, the others end no later than planned. */
    retire() {
      fade(SILENT, FADE_SECONDS);
      const now = ctx.currentTime;
      for (const { source, start, end } of planned) {
        try {
          source.stop(start > now ? now : Math.min(end, now + FADE_SECONDS));
        } catch {
          // One source that refuses must not keep the others sounding.
        }
      }
      setTimeout(() => fader.disconnect(), FADE_SECONDS * 4000);
    },
  };
}

export function createWinterMusic(ctx: BaseAudioContext, output: AudioNode, noise: AudioBuffer): WinterMusic {
  const ducker = ctx.createGain();
  ducker.connect(output);

  let band: ReturnType<typeof createBand> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let level: MusicLevel | null = null;
  /** The next note and the time its loop began, so a pause goes on where it stopped. */
  let index = 0;
  let loopStart = 0;
  /** When this stretch plays its first note, and which note that is. */
  let firstAt = 0;
  let firstIndex = 0;

  function schedule() {
    const now = ctx.currentTime;
    for (;;) {
      if (index === WINTER_NOTES.length) {
        index = 0;
        loopStart += WINTER_LOOP_STEPS * WINTER_STEP_SECONDS;
      }
      const note = WINTER_NOTES[index]!;
      const at = loopStart + note.step * WINTER_STEP_SECONDS;
      if (at > now + LOOKAHEAD_SECONDS) return;
      // A busy page may come back late: leave those notes out instead of playing them all at once.
      if (at >= now) band?.playNote(note, at);
      index += 1;
    }
  }

  function stop() {
    if (!band) return;
    clearInterval(timer);
    band.retire();
    band = null;
    level = null;
    const now = ctx.currentTime;
    if (now < firstAt) {
      index = firstIndex;
      return;
    }
    // Notes planned ahead were cut before they sounded; go on from the bar that was playing. Near the end of
    // the loop the next one is already planned, so the step can be negative: that is still the last bar.
    const step = Math.floor((now - loopStart) / WINTER_STEP_SECONDS) % WINTER_LOOP_STEPS;
    const bar = Math.floor(((step + WINTER_LOOP_STEPS) % WINTER_LOOP_STEPS) / STEPS_PER_BAR) * STEPS_PER_BAR;
    index = WINTER_NOTES.findIndex((note) => note.step >= bar);
  }

  return {
    start(next) {
      if (band) {
        if (level !== next) band.fade(MUSIC_LEVELS[next], 0.9);
        level = next;
        return;
      }
      band = createBand(ctx, ducker, noise);
      band.fade(MUSIC_LEVELS[next], FADE_SECONDS);
      level = next;
      firstAt = ctx.currentTime + 0.1;
      firstIndex = index % WINTER_NOTES.length;
      index = firstIndex;
      loopStart = firstAt - WINTER_NOTES[index]!.step * WINTER_STEP_SECONDS;
      timer = setInterval(schedule, TICK_MS);
      schedule();
    },
    stop,
    duck(seconds) {
      if (!band) return;
      const now = ctx.currentTime;
      ducker.gain.cancelScheduledValues(now);
      ducker.gain.setTargetAtTime(0.25, now, 0.04);
      ducker.gain.setTargetAtTime(1, now + seconds, 0.4);
    },
    isPlaying: () => band !== null,
  };
}
