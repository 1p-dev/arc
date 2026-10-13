import { describe, expect, it } from "vitest";

import {
  AUDIO_LEVEL_BANDS,
  AUDIO_LEVEL_HISTORY_BARS,
  AUDIO_LEVEL_LIVE_ATTACK_PER_MS,
  AUDIO_LEVEL_LIVE_RELEASE_PER_MS,
  AUDIO_LEVEL_NOISE_FLOOR,
  AUDIO_LEVEL_SCROLL_BASE_FRAME_MS,
  AUDIO_LEVEL_SCROLL_CSS_PX_PER_STEP,
  advanceAudioLevelHistory,
  AUDIO_LEVEL_BAND_WEIGHT,
  audioBandLevels,
  createAudioBandGain,
  audioLevelFromAmplitude,
  createAudioLevelHistory,
  getAudioLevelHistoryLayout,
  getAudioLevelScrollStep,
  medianFrameMs,
  pushAudioBandSample,
  pushAudioLevelSample,
  rmsAmplitude,
  smoothLiveLevel,
} from "@/lib/audio-level-history";

const newest = (levels: Float32Array, k = 0) => levels[levels.length - 1 - k];

describe("audio level history: analyser side", () => {
  it("measures RMS distance from silence in an analyser buffer", () => {
    expect(rmsAmplitude(new Uint8Array([128, 128, 128]))).toBe(0);
    expect(rmsAmplitude(new Uint8Array([192, 64]))).toBeCloseTo(0.5);
    expect(rmsAmplitude(new Uint8Array([0]))).toBe(1);
    expect(rmsAmplitude(new Uint8Array([]))).toBe(0);
  });

  it("gates room noise flat and compresses speech loudness into a visible range", () => {
    expect(audioLevelFromAmplitude(0)).toBe(0);
    expect(audioLevelFromAmplitude(AUDIO_LEVEL_NOISE_FLOOR)).toBe(0);
    const quiet = audioLevelFromAmplitude(0.02);
    const normal = audioLevelFromAmplitude(0.08);
    const loud = audioLevelFromAmplitude(0.2);
    expect(quiet).toBeGreaterThan(0.2);
    expect(normal).toBeGreaterThan(quiet);
    expect(loud).toBeGreaterThan(normal);
    expect(loud).toBeLessThan(1);
    // Compression: quadrupling the amplitude roughly doubles the bar, not quadruples it.
    expect(normal / quiet).toBeLessThan(2.2);
    expect(audioLevelFromAmplitude(0.5)).toBe(1);
  });

  it("records the latest level and keeps the loudest of the bar being built", () => {
    const history = createAudioLevelHistory();
    expect(history.levels).toHaveLength(AUDIO_LEVEL_HISTORY_BARS);
    pushAudioLevelSample(history, 0.3);
    pushAudioLevelSample(history, 0.05);
    expect(history.current).toBeCloseTo(audioLevelFromAmplitude(0.05));
    expect(history.barPeak).toBeCloseTo(audioLevelFromAmplitude(0.3));
    expect(newest(history.levels)).toBe(0);
  });
});

describe("audio level history: painter side", () => {
  it("commits a bar for every full pitch scrolled, keeping the pixel remainder", () => {
    const history = createAudioLevelHistory();
    pushAudioLevelSample(history, 0.3);
    advanceAudioLevelHistory(history, 1, 4, 16);
    advanceAudioLevelHistory(history, 1, 4, 16);
    advanceAudioLevelHistory(history, 1, 4, 16);
    expect(history.scrollPx).toBe(3);
    expect(newest(history.levels)).toBe(0);

    advanceAudioLevelHistory(history, 1, 4, 16);
    expect(history.scrollPx).toBe(0);
    expect(newest(history.levels)).toBeCloseTo(audioLevelFromAmplitude(0.3));

    advanceAudioLevelHistory(history, 2, 4, 16);
    expect(history.scrollPx).toBe(2);
  });

  it("the committed level is exactly the level that was painted, so a commit never changes the picture", () => {
    const history = createAudioLevelHistory();
    pushAudioLevelSample(history, 0.4);
    advanceAudioLevelHistory(history, 3, 4, 16);
    pushAudioLevelSample(history, 0.01);
    // The committing frame paints the envelope one step on, then commits exactly that.
    const expected = smoothLiveLevel(history.live, history.barPeak, 16);
    advanceAudioLevelHistory(history, 1, 4, 16);
    expect(newest(history.levels)).toBeCloseTo(expected);
    expect(history.live).toBeCloseTo(expected);
  });

  it("starts the next bar empty while the painted bar releases across the commit rather than snapping", () => {
    const history = createAudioLevelHistory();
    pushAudioLevelSample(history, 0.4);
    for (let frame = 0; frame < 8; frame++) advanceAudioLevelHistory(history, 0, 4, 16);
    advanceAudioLevelHistory(history, 4, 4, 16);
    expect(history.barPeak).toBe(0);
    expect(history.live).toBeCloseTo(1);
    pushAudioLevelSample(history, 0.01);
    advanceAudioLevelHistory(history, 1, 4, 16);
    expect(history.live).toBeCloseTo(1 - 16 * AUDIO_LEVEL_LIVE_RELEASE_PER_MS);
    expect(history.live).toBeGreaterThan(audioLevelFromAmplitude(0.01));
  });

  it("scrolls older bars left as new ones commit", () => {
    const history = createAudioLevelHistory();
    pushAudioLevelSample(history, 0.2);
    advanceAudioLevelHistory(history, 4, 4, 50);
    pushAudioLevelSample(history, 0.4);
    advanceAudioLevelHistory(history, 4, 4, 50);
    expect(newest(history.levels, 0)).toBeCloseTo(audioLevelFromAmplitude(0.4));
    expect(newest(history.levels, 1)).toBeCloseTo(audioLevelFromAmplitude(0.2));
  });

  it("a frame with no step changes nothing but the painted live level, which rises through the attack", () => {
    const history = createAudioLevelHistory();
    pushAudioLevelSample(history, 0.3);
    advanceAudioLevelHistory(history, 0, 4, 16);
    expect(history.scrollPx).toBe(0);
    expect(history.live).toBeCloseTo(16 * AUDIO_LEVEL_LIVE_ATTACK_PER_MS);
    expect(newest(history.levels)).toBe(0);
    for (let frame = 0; frame < 10; frame++) advanceAudioLevelHistory(history, 0, 4, 16);
    expect(history.live).toBeCloseTo(audioLevelFromAmplitude(0.3));
  });

  it("tolerates a degenerate pitch", () => {
    const history = createAudioLevelHistory();
    advanceAudioLevelHistory(history, 2, 0, 16);
    expect(history.scrollPx).toBe(0);
  });
});

describe("painted live bar smoothing", () => {
  it("attacks over a few frames and releases at a bounded rate so it neither flickers nor snaps", () => {
    expect(smoothLiveLevel(0.2, 0.9, 16)).toBeCloseTo(0.2 + 16 * AUDIO_LEVEL_LIVE_ATTACK_PER_MS);
    // A stalled frame attacks at most 50 ms worth, and never past the target.
    expect(smoothLiveLevel(0.2, 0.9, 5_000)).toBeCloseTo(Math.min(0.9, 0.2 + 50 * AUDIO_LEVEL_LIVE_ATTACK_PER_MS));
    expect(smoothLiveLevel(0.2, 0.3, 5_000)).toBe(0.3);
    expect(smoothLiveLevel(0.88, 0.9, 16)).toBe(0.9);
    const afterOneFrame = smoothLiveLevel(0.9, 0, 16);
    expect(afterOneFrame).toBeCloseTo(0.9 - 16 * AUDIO_LEVEL_LIVE_RELEASE_PER_MS);
    expect(smoothLiveLevel(0.9, 0.85, 16)).toBe(0.85);
    // A stalled frame does not dump the whole bar at once.
    expect(smoothLiveLevel(0.9, 0, 5_000)).toBeCloseTo(0.9 - 50 * AUDIO_LEVEL_LIVE_RELEASE_PER_MS);
  });
});

describe("scroll cadence linked to the frame rate", () => {
  // Two CSS pixels a step: the lane's cubes are 8 px apart, so a bar still
  // commits every four frames at 60 Hz, 15 a second, as the flat meter did.
  it("moves two device pixels every frame at 60 Hz", () => {
    expect(AUDIO_LEVEL_SCROLL_CSS_PX_PER_STEP).toBe(2);
    for (let frame = 0; frame < 6; frame++) {
      expect(getAudioLevelScrollStep(frame, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 1)).toBe(2);
    }
  });

  it("moves every second frame at 120 Hz so the speed on screen is unchanged and every step is identical", () => {
    const steps = Array.from({ length: 6 }, (_, frame) => getAudioLevelScrollStep(frame, 8.33, 1));
    expect(steps).toEqual([2, 0, 2, 0, 2, 0]);
  });

  it("moves whole device pixels on high-density displays", () => {
    expect(getAudioLevelScrollStep(0, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 2)).toBe(4);
    expect(getAudioLevelScrollStep(0, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 1.25)).toBe(3);
    expect(getAudioLevelScrollStep(0, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 1.5)).toBe(3);
  });

  it("never waits more than four frames, even on a very fast display", () => {
    const steps = Array.from({ length: 8 }, (_, frame) => getAudioLevelScrollStep(frame, 1, 1));
    expect(steps).toEqual([2, 0, 0, 0, 2, 0, 0, 0]);
  });

  it("uses the median frame period so one dropped frame cannot change the cadence", () => {
    expect(medianFrameMs([])).toBe(AUDIO_LEVEL_SCROLL_BASE_FRAME_MS);
    expect(medianFrameMs([16.6, 16.8, 50, 16.7, 16.5])).toBeCloseTo(16.7);
    expect(medianFrameMs([8.3, 8.4, 8.2])).toBeCloseTo(8.3);
  });
});

describe("audio level history layout", () => {
  it("lays out one 6 px cube per bar with a 2 px gap on whole device pixels, the newest bar hidden beyond the edge", () => {
    const layout = getAudioLevelHistoryLayout(120, 1, 0);
    expect(layout.barWidth).toBe(6);
    expect(layout.pitch).toBe(8);
    expect(layout.liveX).toBe(120);
    expect(layout.committedX(0)).toBe(112);
    expect(layout.committedX(2)).toBe(96);
  });

  it("scales the geometry to the device pixel ratio", () => {
    const layout = getAudioLevelHistoryLayout(240, 2, 0);
    expect(layout.barWidth).toBe(12);
    expect(layout.pitch).toBe(16);
    expect(Number.isInteger(layout.liveX)).toBe(true);
  });

  it("slides the live bar in from behind the right edge, and a commit lands it exactly where the newest bar goes", () => {
    // Two pixels a step: hidden, 2 px showing, 4 px, 6 px (whole cube, gap beyond it), then commit.
    expect(getAudioLevelHistoryLayout(120, 1, 2).liveX).toBe(118);
    expect(getAudioLevelHistoryLayout(120, 1, 4).liveX).toBe(116);
    const before = getAudioLevelHistoryLayout(120, 1, 6);
    const after = getAudioLevelHistoryLayout(120, 1, 0);
    expect(before.liveX).toBe(114);
    // The next step is the commit: the cube moves on by exactly one step, now as the newest committed bar.
    expect(after.committedX(0)).toBe(before.liveX - 2);
  });

  it("counts exactly the committed bars that are at least partly inside the canvas", () => {
    const layout = getAudioLevelHistoryLayout(60, 1, 0);
    // The eighth bar from the right still shows its last two pixels at the left edge.
    expect(layout.visibleBars).toBe(8);
    for (let k = 0; k < layout.visibleBars; k++) {
      expect(layout.committedX(k) + layout.barWidth).toBeGreaterThan(0);
    }
    expect(layout.committedX(layout.visibleBars) + layout.barWidth).toBeLessThanOrEqual(0);
    expect(getAudioLevelHistoryLayout(0, 1, 0).visibleBars).toBe(0);
  });
});

describe("bass, mid and treble", () => {
  // 1,024 bins over 0 to 24 kHz (48 kHz audio): about 23 Hz a bin.
  const spectrum = (fill: (hz: number) => number) =>
    Uint8Array.from({ length: 1024 }, (_, i) => fill((i * 24_000) / 1024));
  const out = () => new Float32Array(AUDIO_LEVEL_BANDS);

  it("reads each band from its own part of the spectrum", () => {
    const vowel = audioBandLevels(spectrum((hz) => (hz >= 300 && hz <= 2000 ? 230 : 60)), 48_000, 0.5, out(), createAudioBandGain());
    expect(vowel[1]).toBeGreaterThan(0.8);
    expect(vowel[0]).toBe(0);
    expect(vowel[2]).toBe(0);
    const hiss = audioBandLevels(spectrum((hz) => (hz >= 2000 && hz <= 8000 ? 200 : 40)), 48_000, 0.3, out(), createAudioBandGain());
    expect(hiss[2]).toBeGreaterThan(0.7);
    expect(hiss[0]).toBe(0);
  });

  it("keeps every band silent below the noise floor, and learns each band's floor there", () => {
    const gain = createAudioBandGain();
    const hum = spectrum((hz) => (hz < 300 ? 140 : 50));
    expect(Array.from(audioBandLevels(hum, 48_000, 0, out(), gain))).toEqual([0, 0, 0]);
    for (let i = 0; i < 200; i++) audioBandLevels(hum, 48_000, 0, out(), gain);
    // The bass band's mean over its bins (most of them at the hum's level).
    expect(gain.floor[0]).toBeGreaterThan(0.48);
    expect(gain.floor[0]).toBeLessThan(140 / 255);
  });

  it("weighs each band against its own range, so a quiet treble still reaches full height", () => {
    // Treble here is far weaker than bass in absolute terms, as in real speech.
    const frame = spectrum((hz) => (hz < 300 ? 250 : hz < 2000 ? 200 : 120));
    const gain = createAudioBandGain();
    let levels: Float32Array = out();
    for (let i = 0; i < 30; i++) levels = audioBandLevels(frame, 48_000, 0.5, out(), gain);
    expect(levels[2]).toBeGreaterThan(0.7);
    expect(levels[1]).toBeGreaterThan(0.7);
  });

  it("leans towards mid and treble, where speech's detail is", () => {
    expect(AUDIO_LEVEL_BAND_WEIGHT[0]).toBeLessThan(AUDIO_LEVEL_BAND_WEIGHT[1]);
    expect(AUDIO_LEVEL_BAND_WEIGHT[2]).toBeGreaterThanOrEqual(AUDIO_LEVEL_BAND_WEIGHT[1]);
  });

  it("follows each band through the same envelope as the level and commits it with the bar", () => {
    const history = createAudioLevelHistory();
    pushAudioLevelSample(history, 0.2);
    pushAudioBandSample(history, [0.3, 0.9, 0.1]);
    for (let i = 0; i < 40; i++) advanceAudioLevelHistory(history, 0, 8, 16);
    expect(history.bandLive[1]).toBeCloseTo(0.9, 2);
    const painted = Array.from(history.bandLive);
    advanceAudioLevelHistory(history, 8, 8, 0);
    const newest = Array.from(history.bands.slice(-AUDIO_LEVEL_BANDS));
    expect(newest).toEqual(painted);
    expect(history.commits).toBe(1);
    // The next bar starts empty in every band.
    expect(Array.from(history.bandPeak)).toEqual([0, 0, 0]);
  });
});
