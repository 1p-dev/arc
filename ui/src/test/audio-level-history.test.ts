import { describe, expect, it } from "vitest";

import {
  AUDIO_LEVEL_BAR_HEIGHT_SHARE,
  AUDIO_LEVEL_HISTORY_BARS,
  AUDIO_LEVEL_LIVE_ATTACK_PER_MS,
  AUDIO_LEVEL_LIVE_RELEASE_PER_MS,
  AUDIO_LEVEL_NOISE_FLOOR,
  AUDIO_LEVEL_SCROLL_BASE_FRAME_MS,
  advanceAudioLevelHistory,
  audioLevelFromAmplitude,
  createAudioLevelHistory,
  getAudioLevelBarBlocks,
  getAudioLevelHistoryLayout,
  getAudioLevelScrollStep,
  medianFrameMs,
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
  it("moves one device pixel every frame at 60 Hz", () => {
    for (let frame = 0; frame < 6; frame++) {
      expect(getAudioLevelScrollStep(frame, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 1)).toBe(1);
    }
  });

  it("moves every second frame at 120 Hz so the speed on screen is unchanged and every step is identical", () => {
    const steps = Array.from({ length: 6 }, (_, frame) => getAudioLevelScrollStep(frame, 8.33, 1));
    expect(steps).toEqual([1, 0, 1, 0, 1, 0]);
  });

  it("moves whole device pixels on high-density displays", () => {
    expect(getAudioLevelScrollStep(0, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 2)).toBe(2);
    expect(getAudioLevelScrollStep(0, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 1.25)).toBe(1);
    expect(getAudioLevelScrollStep(0, AUDIO_LEVEL_SCROLL_BASE_FRAME_MS, 1.5)).toBe(2);
  });

  it("never waits more than four frames, even on a very fast display", () => {
    const steps = Array.from({ length: 8 }, (_, frame) => getAudioLevelScrollStep(frame, 1, 1));
    expect(steps).toEqual([1, 0, 0, 0, 1, 0, 0, 0]);
  });

  it("uses the median frame period so one dropped frame cannot change the cadence", () => {
    expect(medianFrameMs([])).toBe(AUDIO_LEVEL_SCROLL_BASE_FRAME_MS);
    expect(medianFrameMs([16.6, 16.8, 50, 16.7, 16.5])).toBeCloseTo(16.7);
    expect(medianFrameMs([8.3, 8.4, 8.2])).toBeCloseTo(8.3);
  });
});

describe("audio level history layout", () => {
  it("draws 3 px bars with a 1 px gap on whole device pixels, the newest bar hidden beyond the edge", () => {
    const layout = getAudioLevelHistoryLayout(120, 1, 0);
    expect(layout.barWidth).toBe(3);
    expect(layout.pitch).toBe(4);
    expect(layout.liveX).toBe(120);
    expect(layout.committedX(0)).toBe(116);
    expect(layout.committedX(2)).toBe(108);
  });

  it("scales the geometry to the device pixel ratio", () => {
    const layout = getAudioLevelHistoryLayout(240, 2, 0);
    expect(layout.barWidth).toBe(6);
    expect(layout.pitch).toBe(8);
    expect(Number.isInteger(layout.liveX)).toBe(true);
  });

  it("slides the live bar in from behind the right edge, and a commit lands it exactly where the newest bar goes", () => {
    // Pixel by pixel: hidden, 1 px showing, 2 px, 3 px (whole bar, gap beyond it), then commit.
    expect(getAudioLevelHistoryLayout(120, 1, 1).liveX).toBe(119);
    expect(getAudioLevelHistoryLayout(120, 1, 2).liveX).toBe(118);
    const before = getAudioLevelHistoryLayout(120, 1, 3);
    const after = getAudioLevelHistoryLayout(120, 1, 0);
    expect(before.liveX).toBe(117);
    expect(after.committedX(0)).toBe(before.liveX - 1);
    // One more pixel of scroll would have been the commit itself.
    expect(getAudioLevelHistoryLayout(120, 1, 4).liveX).toBe(before.liveX);
  });

  it("counts exactly the committed bars that are at least partly inside the canvas", () => {
    const layout = getAudioLevelHistoryLayout(30, 1, 0);
    expect(layout.visibleBars).toBe(8);
    for (let k = 0; k < layout.visibleBars; k++) {
      expect(layout.committedX(k) + layout.barWidth).toBeGreaterThan(0);
    }
    expect(layout.committedX(layout.visibleBars) + layout.barWidth).toBeLessThanOrEqual(0);
    expect(getAudioLevelHistoryLayout(0, 1, 0).visibleBars).toBe(0);
  });
});

describe("audio level bar blocks", () => {
  it("draws silence as one small purple mark on the centre line", () => {
    const blocks = getAudioLevelBarBlocks(0, 28, 2);
    expect(blocks).toEqual([{ block: 0, y: 13, height: 2 }]);
  });

  it("fills only the first block for a quiet bar, cut at the level", () => {
    const blocks = getAudioLevelBarBlocks(0.15, 28, 2);
    expect(blocks.map((b) => b.block)).toEqual([0]);
    const fullHalf = (28 * AUDIO_LEVEL_BAR_HEIGHT_SHARE) / 2;
    expect(blocks[0].y).toBe(Math.round(14 - 0.15 * fullHalf));
    expect(blocks[0].height).toBe(Math.round(14 + 0.15 * fullHalf) - Math.round(14 - 0.15 * fullHalf));
  });

  it("balances the mirrored pieces: the centre block is one fifth, each outer block one fifth per side", () => {
    // Thresholds follow from five equal pieces: magenta from 0.2, amber from 0.6
    // (a sliver thinner than half a pixel rounds away, so probe a little past each).
    expect(getAudioLevelBarBlocks(0.2, 100, 2).map((b) => b.block)).toEqual([0]);
    expect(getAudioLevelBarBlocks(0.25, 100, 2).map((b) => b.block)).toEqual([0, 1, 1]);
    expect(getAudioLevelBarBlocks(0.6, 100, 2).map((b) => b.block)).toEqual([0, 1, 1]);
    expect(getAudioLevelBarBlocks(0.65, 100, 2).map((b) => b.block)).toEqual([0, 1, 1, 2, 2]);
    for (const height of [28, 56, 70]) {
      const full = getAudioLevelBarBlocks(1, height, 2);
      const heights = full.map((b) => b.height);
      // All five pieces the same height, give or take a rounding pixel.
      expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
    }
  });

  it("adds mirrored second and third blocks, each in its fixed place, butted together with no gap", () => {
    const half = getAudioLevelBarBlocks(0.5, 28, 2);
    expect(half.map((b) => b.block)).toEqual([0, 1, 1]);
    const full = getAudioLevelBarBlocks(1, 28, 2);
    expect(full.map((b) => b.block)).toEqual([0, 1, 1, 2, 2]);
    // The first block is the same whole band whether the bar is half or full.
    expect(half[0]).toEqual(full[0]);
    // Mirrored pieces are symmetric about the centre line.
    for (const [top, bottom] of [[full[1], full[2]], [full[3], full[4]]]) {
      expect(top.height).toBe(bottom.height);
      expect(top.y).toBe(28 - (bottom.y + bottom.height));
    }
    // No gaps: each outer block ends exactly where the inner one starts.
    expect(full[3].y + full[3].height).toBe(full[1].y);
    expect(full[1].y + full[1].height).toBe(full[0].y);
    expect(full[0].y + full[0].height).toBe(full[2].y);
    expect(full[2].y + full[2].height).toBe(full[4].y);
  });

  it("stays on whole pixels at any canvas height", () => {
    for (const height of [28, 56, 45, 70]) {
      const full = getAudioLevelBarBlocks(1, height, 4);
      expect(full).toHaveLength(5);
      expect(full.every((b) => Number.isInteger(b.y) && Number.isInteger(b.height))).toBe(true);
      expect(full[1].y + full[1].height).toBe(full[0].y);
    }
  });
});

describe("audio level bar height", () => {
  it("spans the whole canvas at full scale so peaks match the buttons the canvas is sized to", () => {
    expect(AUDIO_LEVEL_BAR_HEIGHT_SHARE).toBe(1);
    const full = getAudioLevelBarBlocks(1, 32, 2);
    expect(Math.min(...full.map((b) => b.y))).toBe(0);
    expect(Math.max(...full.map((b) => b.y + b.height))).toBe(32);
  });
});
