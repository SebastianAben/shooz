import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSoundEngine } from "@/engine/audio";
import { createWinterMusic, WINTER_LOOP_STEPS, WINTER_NOTES, WINTER_STEP_SECONDS } from "@/engine/audio/winterMusic";

class Param {
  value = 0;
  setValueAtTime = vi.fn();
  exponentialRampToValueAtTime = vi.fn();
  linearRampToValueAtTime = vi.fn();
  setTargetAtTime = vi.fn();
  cancelScheduledValues = vi.fn();
}

/** Counts every sound source and remembers when it starts and stops. */
function fakeContext() {
  const sources: { start: number; stop: number }[] = [];
  let refusing = -1;
  const nodes: { gain: Param; disconnect: ReturnType<typeof vi.fn> }[] = [];
  const node = () => keep({ connect: vi.fn(), disconnect: vi.fn(), gain: new Param(), frequency: new Param(), Q: new Param(), detune: new Param() });
  function keep<T extends (typeof nodes)[number]>(made: T): T {
    nodes.push(made);
    return made;
  }
  const source = () => {
    const times = { start: NaN, stop: Infinity };
    sources.push(times);
    const number = sources.length - 1;
    return {
      ...node(),
      start: (at: number) => { times.start = at; },
      stop: (at: number) => {
        if (refusing === number) throw new DOMException("no", "InvalidStateError");
        times.stop = Math.min(times.stop, at);
      },
    };
  };
  const ctx = Object.assign(new EventTarget(), {
    state: "running", currentTime: 0, sampleRate: 100, destination: node(),
    resume: vi.fn(async () => {}),
    createGain: node, createBiquadFilter: node, createWaveShaper: node, createDelay: () => ({ ...node(), delayTime: new Param() }),
    createDynamicsCompressor: () => ({ ...node(), threshold: new Param(), knee: new Param(), ratio: new Param(), attack: new Param(), release: new Param() }),
    createBuffer: (_: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
    createBufferSource: source, createOscillator: source,
  });
  return { ctx, sources, nodes, refuse: (number: number) => { refusing = number; }, audible: () => sources.filter((s) => s.stop > s.start && s.stop > ctx.currentTime).length };
}

async function rig() {
  const fake = fakeContext();
  const engine = createSoundEngine({ audioContextFactory: () => fake.ctx as unknown as AudioContext });
  await engine.unlock();
  engine.setMuted(false);
  /** Lets the clock of the audio context run together with the timers. */
  const run = (seconds: number) => {
    for (let t = 0; t < seconds; t += 0.25) {
      fake.ctx.currentTime += 0.25;
      vi.advanceTimersByTime(250);
    }
  };
  return { ...fake, engine, run };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the winter tune", () => {
  it("fills every bar exactly, stays inside the loop and in G major", () => {
    expect(WINTER_LOOP_STEPS).toBe(32 * 8);
    const melody = WINTER_NOTES.filter((n) => n.part === "lead");
    for (let bar = 0; bar < 32; bar += 1) {
      const notes = melody.filter((n) => Math.floor(n.step / 8) === bar);
      expect(notes.length).toBeGreaterThan(0);
      notes.forEach((n, i) => expect(Math.floor(n.step) + n.steps).toBeLessThanOrEqual(Math.floor(notes[i + 1]?.step ?? (bar + 1) * 8)));
    }
    for (const n of WINTER_NOTES) {
      expect(n.step).toBeLessThan(WINTER_LOOP_STEPS);
      if (n.midi) expect([0, 2, 4, 6, 7, 9, 11]).toContain(n.midi % 12);
    }
  });

  it("plays only in the winter theme, unmuted, and when asked", async () => {
    const { engine, sources, audible } = await rig();
    engine.setMusic("full");
    expect(sources).toHaveLength(0);
    engine.setTheme("christmas");
    expect(audible()).toBeGreaterThan(0);
    for (const off of [() => engine.setTheme("matchday"), () => engine.setMuted(true), () => engine.setMusic("off")]) {
      off();
      const planned = sources.length;
      vi.advanceTimersByTime(5000);
      expect(sources).toHaveLength(planned);
      expect(sources.every((s) => s.stop <= 0.2)).toBe(true);
      engine.setTheme("christmas");
      engine.setMuted(false);
      engine.setMusic("full");
      expect(sources.length).toBeGreaterThan(planned);
    }
  });

  it("goes round without a gap and never plays a note twice", async () => {
    const { engine, sources, run } = await rig();
    engine.setTheme("christmas");
    engine.setMusic("full");
    const loop = WINTER_LOOP_STEPS * WINTER_STEP_SECONDS;
    run(loop * 2);
    const starts = sources.map((s) => s.start).filter((at) => at < loop * 2);
    const perLoop = (from: number) => starts.filter((at) => at >= from + 0.05 && at < from + loop + 0.05).length;
    expect(perLoop(0.0)).toBe(perLoop(loop));
    const beats = [...new Set(starts.map((at) => at.toFixed(3)))].map(Number).sort((a, b) => a - b);
    expect(Math.max(...beats.slice(1).map((at, i) => at - beats[i]!))).toBeLessThanOrEqual(2 * WINTER_STEP_SECONDS + 0.001);
  });

  it("does not pile up notes after the page was busy", async () => {
    const { engine, ctx, sources } = await rig();
    engine.setTheme("christmas");
    engine.setMusic("full");
    const before = sources.length;
    ctx.currentTime = 20;
    vi.advanceTimersByTime(250);
    expect(sources.slice(before).every((s) => s.start >= 20)).toBe(true);
  });

  it("changes between full and quiet without starting a bar again", async () => {
    const { engine, sources, run } = await rig();
    engine.setTheme("christmas");
    engine.setMusic("full");
    run(5);
    const planned = sources.length;
    const ends = sources.map((s) => s.stop);
    engine.setMusic("quiet");
    expect(sources).toHaveLength(planned);
    expect(sources.map((s) => s.stop)).toEqual(ends);
  });

  it("keeps the old notes down when it stops and starts at once", async () => {
    const { engine, ctx, sources, nodes, run } = await rig();
    engine.setTheme("christmas");
    engine.setMusic("full");
    run(5);
    const old = sources.map((s) => ({ ...s }));
    const before = nodes.length;
    engine.setMuted(true);
    engine.setMuted(false);
    sources.slice(0, old.length).forEach((s, i) => {
      // What had not begun never does, and nothing lasts longer than planned.
      if (old[i]!.start > ctx.currentTime) expect(s.stop).toBeLessThanOrEqual(s.start);
      else expect(s.stop).toBeLessThanOrEqual(Math.min(old[i]!.stop, ctx.currentTime + 0.121));
    });
    // The gain that faded to silence is not turned up again: the new notes have their own.
    const faded = nodes.slice(0, before).filter((n) => n.gain.setTargetAtTime.mock.lastCall?.[0] === 0.0001);
    expect(faded.length).toBeGreaterThan(0);
    vi.advanceTimersByTime(1000);
    expect(faded.some((n) => n.disconnect.mock.calls.length > 0)).toBe(true);
  });

  it("stops everything even when one note refuses to stop", async () => {
    const { engine, sources, run, ctx, refuse } = await rig();
    engine.setTheme("christmas");
    engine.setMusic("full");
    run(5);
    refuse(sources.findIndex((s) => s.stop > ctx.currentTime));
    engine.setMusic("off");
    expect(sources.filter((s) => s.stop > s.start && s.stop > ctx.currentTime + 0.121).length).toBeLessThanOrEqual(1);
    const planned = sources.length;
    run(3);
    expect(sources).toHaveLength(planned);
  });

  it("goes on from the last bar when it pauses in the last second of the loop", async () => {
    const { engine, sources, ctx } = await rig();
    const music = createWinterMusic(ctx as unknown as BaseAudioContext, ctx.destination as unknown as AudioNode, {} as AudioBuffer);
    void engine;
    const firstNotes = (from: number) => {
      const at = sources.slice(from).filter((s) => s.stop > s.start).map((s) => s.start);
      return at.filter((t) => t - Math.min(...at) < 0.9).length;
    };
    music.start("full");
    const opening = firstNotes(0);
    music.stop();
    // Stopped before the first note: the tune still opens with its first bar.
    let from = sources.length;
    music.start("full");
    expect(firstNotes(from)).toBe(opening);
    const loop = WINTER_LOOP_STEPS * WINTER_STEP_SECONDS;
    while (ctx.currentTime < loop - 0.5) {
      ctx.currentTime += 0.25;
      vi.advanceTimersByTime(250);
    }
    music.stop();
    from = sources.length;
    const lastBar = WINTER_NOTES.filter((n) => n.step >= 31 * 8);
    expect(lastBar.length).toBeGreaterThan(0);
    music.start("full");
    // The tune is one bar from its end, so the opening comes round 8 steps after the first note.
    const again = ctx.currentTime + 0.1 + 8 * WINTER_STEP_SECONDS;
    ctx.currentTime += 1;
    vi.advanceTimersByTime(250);
    const kicks = sources.slice(from).map((s) => s.start);
    expect(kicks.some((at) => Math.abs(at - again) < 0.001)).toBe(true);
    // The last bar rings the chorus bells; the first bar has none, so the bars differ in size.
    expect(firstNotes(from)).not.toBe(opening);
    music.stop();
  });

  it("is silent while the page is hidden and comes back after", async () => {
    const { engine, sources } = await rig();
    const detach = engine.attachAudioUnlockListeners();
    engine.setTheme("christmas");
    engine.setMusic("quiet");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    const planned = sources.length;
    vi.advanceTimersByTime(3000);
    expect(sources).toHaveLength(planned);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sources.length).toBeGreaterThan(planned);
    detach();
  });
});
