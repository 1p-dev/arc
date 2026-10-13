/**
 * Rolling microphone level history for the recorder's scrolling meter.
 *
 * The meter is frame-driven, not clock-driven. Every paint frame it scrolls by a
 * whole number of device pixels (normally two CSS pixels' worth, normalised to
 * the display's refresh rate) and commits a bar each time a full bar pitch has
 * scrolled by.
 * Bars therefore always sit on integer device pixels and move an identical
 * amount each frame, which is the only way a slow scroll is smooth on a pixel
 * grid: any clock-derived sub-pixel motion either steps unevenly when snapped or
 * shimmers when resampled.
 */

import { LED_LANE_CUBE_CSS_PX, LED_LANE_GAP_CSS_PX } from "./led-lane-meter";

/** Bars retained; only the tail that fits the canvas is drawn. */
export const AUDIO_LEVEL_HISTORY_BARS = 240;

/**
 * RMS below this is treated as silence so room noise stays a flat line; the
 * square root above it compresses the wide range of speech loudness into a
 * visible one, so syllables and stresses show instead of every bar flat-topping.
 */
export const AUDIO_LEVEL_NOISE_FLOOR = 0.004;
export const AUDIO_LEVEL_HISTORY_GAIN = 4;

/**
 * How fast the painted live bar may rise and fall. Frame-to-frame RMS is noisy,
 * so an instant attack flickers the bar at the right edge (and flickers block
 * boundaries as the level hovers at a third); a short attack reads as a meter.
 */
export const AUDIO_LEVEL_LIVE_ATTACK_PER_MS = 1 / 45;
export const AUDIO_LEVEL_LIVE_RELEASE_PER_MS = 1 / 180;
const MAX_ENVELOPE_FRAME_MS = 50;

/**
 * Bar width and the gap between bars, in CSS pixels. Each bar is drawn as one
 * cube of the LED lane (led-lane-meter.ts), so the bar is the cube's width.
 * The flat meter's bars were 3 px with a 1 px gap scrolling one pixel a frame;
 * the cubes are 6 px with a 2 px gap scrolling two, which keeps the same 15
 * bars a second, so every bar still covers the same slice of the recording.
 */
export const AUDIO_LEVEL_BAR_WIDTH_CSS_PX = LED_LANE_CUBE_CSS_PX;
export const AUDIO_LEVEL_BAR_GAP_CSS_PX = LED_LANE_GAP_CSS_PX;
/** CSS pixels scrolled per frame at the base rate. */
export const AUDIO_LEVEL_SCROLL_CSS_PX_PER_STEP = 2;

/** Frame period the scroll speed is defined against: one step per frame at this rate. */
export const AUDIO_LEVEL_SCROLL_BASE_FRAME_MS = 1000 / 60;
const MAX_FRAMES_PER_STEP = 4;

/**
 * One object per recording, shared by the recorder hook (which writes the
 * analyser level) and the meter painter (which scrolls, commits and paints).
 * It is mutated in place and never republished through React state, so nothing
 * re-renders per frame. It survives a pause untouched, so the meter freezes and
 * continues from the same pixel.
 */
export interface AudioLevelHistory {
  /** Committed bar levels (0..1), oldest first, newest last. */
  levels: Float32Array;
  /**
   * Committed bass, mid and treble levels (0..1) per bar, bar-major
   * (`bands[bar * 3 + band]`), in the same order as `levels`.
   */
  bands: Float32Array;
  /** Loudest level per band during the bar being built. */
  bandPeak: Float32Array;
  /** Painted level per band of the bar being built, through the same envelope as `live`. */
  bandLive: Float32Array;
  /** Bars committed so far: a bar's number is stable as it scrolls, so a painter can key its own state to it. */
  commits: number;
  /** Each band's running range, so the bands are weighed against themselves (audioBandLevels). */
  bandGain: AudioBandGain;
  /** Latest analyser level (0..1). Written by the hook every analyser frame. */
  current: number;
  /** Loudest analyser level seen during the bar being built. */
  barPeak: number;
  /** Painted level of the bar being built: the bar peak followed through a short attack and a longer release. */
  live: number;
  /** Device pixels scrolled within the bar being built (0 <= scrollPx < pitch). */
  scrollPx: number;
}

export function createAudioLevelHistory(): AudioLevelHistory {
  return {
    levels: new Float32Array(AUDIO_LEVEL_HISTORY_BARS),
    bands: new Float32Array(AUDIO_LEVEL_HISTORY_BARS * AUDIO_LEVEL_BANDS),
    bandPeak: new Float32Array(AUDIO_LEVEL_BANDS),
    bandLive: new Float32Array(AUDIO_LEVEL_BANDS),
    commits: 0,
    bandGain: createAudioBandGain(),
    current: 0,
    barPeak: 0,
    live: 0,
    scrollPx: 0,
  };
}

/** RMS amplitude (0..1) of one analyser time-domain buffer. Shared with the recorder's VAD. */
export function rmsAmplitude(samples: Uint8Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const norm = (samples[i] - 128) / 128;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / samples.length);
}

/** Map an RMS amplitude to a bar level (0..1): gated at the noise floor, then square-root compressed. */
export function audioLevelFromAmplitude(amplitude: number): number {
  const aboveFloor = Math.max(0, amplitude - AUDIO_LEVEL_NOISE_FLOOR);
  return Math.min(1, Math.sqrt(aboveFloor * AUDIO_LEVEL_HISTORY_GAIN));
}

/** Hook side: record the latest analyser level and fold it into the bar being built. */
export function pushAudioLevelSample(history: AudioLevelHistory, amplitude: number): void {
  const level = audioLevelFromAmplitude(amplitude);
  history.current = level;
  if (level > history.barPeak) history.barPeak = level;
}

/**
 * The three bands the meter splits a voice into, in Hz: bass carries the
 * voice's body, mid its vowels, treble its consonants ("s", "t", "f").
 */
export const AUDIO_LEVEL_BANDS = 3;
export const AUDIO_LEVEL_BAND_EDGES_HZ: readonly (readonly [number, number])[] = [
  [80, 300],
  [300, 2000],
  [2000, 8000],
];
/**
 * Each band is scaled against its own recent range, not a fixed one: speech
 * puts far more energy in the bass than in the treble, and every microphone
 * tilts the spectrum differently, so fixed thresholds left one band doing all
 * the work (operator, 2026-10-13: "only one band is showing up; they are not
 * weighted well"). A band's floor follows its level while the voice is
 * silent; its peak jumps to any louder frame and falls back by about a third
 * of the range over five seconds; the band's level is where the frame sits
 * between the two. BAND_MIN_RANGE stops a quiet band from blowing a whisper
 * up to full height, and BAND_WEIGHT leans the picture towards mid and treble,
 * where the detail of speech is.
 */
export interface AudioBandGain {
  floor: Float32Array;
  peak: Float32Array;
}
const BAND_START_FLOOR = [0.4, 0.34, 0.24];
const BAND_START_PEAK = [0.75, 0.68, 0.55];
const BAND_MIN_RANGE = 0.12;
const BAND_PEAK_FALL_PER_FRAME = 0.0012;
const BAND_FLOOR_FOLLOW = 0.05;
export const AUDIO_LEVEL_BAND_WEIGHT: readonly number[] = [0.8, 1, 1.15];

export function createAudioBandGain(): AudioBandGain {
  return { floor: Float32Array.from(BAND_START_FLOOR), peak: Float32Array.from(BAND_START_PEAK) };
}

/**
 * Bass, mid and treble levels (0..1) from one analyser frequency frame,
 * written into `out`. Cheap: the browser computes the spectrum itself; this
 * only averages three ranges of it and moves each band's range on. A frame
 * below the RMS noise floor is silence in every band, so room noise stays a
 * flat line as it always has; it also teaches each band its floor.
 */
export function audioBandLevels(
  spectrum: Uint8Array,
  sampleRate: number,
  overallLevel: number,
  out: Float32Array,
  gain: AudioBandGain,
): Float32Array {
  const binHz = sampleRate / 2 / Math.max(1, spectrum.length);
  for (let band = 0; band < AUDIO_LEVEL_BANDS; band++) {
    if (spectrum.length === 0) {
      out[band] = 0;
      continue;
    }
    const [lo, hi] = AUDIO_LEVEL_BAND_EDGES_HZ[band];
    const from = Math.max(0, Math.floor(lo / binHz));
    const to = Math.min(spectrum.length - 1, Math.max(from, Math.ceil(hi / binHz)));
    let sum = 0;
    for (let i = from; i <= to; i++) sum += spectrum[i];
    const mean = sum / (to - from + 1) / 255;
    if (overallLevel <= 0) {
      gain.floor[band] += (mean - gain.floor[band]) * BAND_FLOOR_FOLLOW;
      out[band] = 0;
      continue;
    }
    gain.peak[band] = Math.max(mean, gain.peak[band] - BAND_PEAK_FALL_PER_FRAME);
    const range = Math.max(BAND_MIN_RANGE, gain.peak[band] - gain.floor[band]);
    const level = Math.max(0, (mean - gain.floor[band]) / range) * AUDIO_LEVEL_BAND_WEIGHT[band];
    out[band] = Math.min(1, level);
  }
  return out;
}

/** Hook side: fold this frame's band levels into the bar being built. */
export function pushAudioBandSample(history: AudioLevelHistory, bands: ArrayLike<number>): void {
  for (let band = 0; band < AUDIO_LEVEL_BANDS; band++) {
    const level = bands[band] ?? 0;
    if (level > history.bandPeak[band]) history.bandPeak[band] = level;
  }
}

/** Short attack, longer release: the painted live bar follows the level without flickering or snapping. */
export function smoothLiveLevel(painted: number, target: number, frameDeltaMs: number): number {
  const dt = Math.min(MAX_ENVELOPE_FRAME_MS, Math.max(0, frameDeltaMs));
  if (target >= painted) return Math.min(target, painted + dt * AUDIO_LEVEL_LIVE_ATTACK_PER_MS);
  return Math.max(target, painted - dt * AUDIO_LEVEL_LIVE_RELEASE_PER_MS);
}

/**
 * Painter side, once per paint frame: scroll by `stepPx` device pixels, update
 * the painted live level, and commit a bar for every full pitch scrolled. The
 * committed level is exactly the level that was painted, so a commit never
 * changes what is on screen; it only moves the origin one pitch on.
 */
export function advanceAudioLevelHistory(
  history: AudioLevelHistory,
  stepPx: number,
  pitchPx: number,
  frameDeltaMs: number,
): void {
  history.live = smoothLiveLevel(history.live, history.barPeak, frameDeltaMs);
  for (let band = 0; band < AUDIO_LEVEL_BANDS; band++) {
    history.bandLive[band] = smoothLiveLevel(history.bandLive[band], history.bandPeak[band], frameDeltaMs);
  }
  history.scrollPx += Math.max(0, Math.floor(stepPx));
  const safePitch = Math.max(1, Math.floor(pitchPx));
  while (history.scrollPx >= safePitch) {
    history.levels.copyWithin(0, 1);
    history.levels[history.levels.length - 1] = history.live;
    history.bands.copyWithin(0, AUDIO_LEVEL_BANDS);
    history.bands.set(history.bandLive, history.bands.length - AUDIO_LEVEL_BANDS);
    history.scrollPx -= safePitch;
    history.commits += 1;
    // The next bar starts empty; the painted bar carries across through the release.
    history.barPeak = 0;
    history.bandPeak.fill(0);
  }
}

/**
 * How many device pixels to scroll on this frame. Two CSS pixels per frame at
 * 60 Hz; on faster displays the step lands every second (or third) frame so the
 * speed on screen stays the same and every step is identical.
 */
export function getAudioLevelScrollStep(
  frameIndex: number,
  medianFrameMs: number,
  devicePixelRatio: number,
): number {
  const framesPerStep = Math.min(
    MAX_FRAMES_PER_STEP,
    Math.max(1, Math.round(AUDIO_LEVEL_SCROLL_BASE_FRAME_MS / Math.max(1, medianFrameMs))),
  );
  if (frameIndex % framesPerStep !== 0) return 0;
  return Math.max(1, Math.round(AUDIO_LEVEL_SCROLL_CSS_PX_PER_STEP * devicePixelRatio));
}

/** Median of the recent frame periods, so a single dropped frame cannot change the cadence. */
export function medianFrameMs(deltas: readonly number[]): number {
  if (deltas.length === 0) return AUDIO_LEVEL_SCROLL_BASE_FRAME_MS;
  const sorted = [...deltas].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Horizontal geometry of the meter in whole device pixels. */
export interface AudioLevelHistoryLayout {
  barWidth: number;
  /** Bar pitch: width plus gap. */
  pitch: number;
  /**
   * Left edge of the bar being built. It starts entirely beyond the right edge
   * and slides into view as the bar scrolls, so it never pops into the gap.
   */
  liveX: number;
  /** Left edge of committed bar `k` counted from the newest (`k = 0`). */
  committedX: (k: number) => number;
  /** How many committed bars are at least partly inside the canvas. */
  visibleBars: number;
}

export function getAudioLevelHistoryLayout(
  widthPx: number,
  devicePixelRatio: number,
  scrollPx: number,
): AudioLevelHistoryLayout {
  const barWidth = Math.max(1, Math.round(AUDIO_LEVEL_BAR_WIDTH_CSS_PX * devicePixelRatio));
  const gap = Math.max(1, Math.round(AUDIO_LEVEL_BAR_GAP_CSS_PX * devicePixelRatio));
  const pitch = barWidth + gap;
  const liveX = widthPx - Math.max(0, Math.min(pitch - 1, Math.floor(scrollPx)));
  return {
    barWidth,
    pitch,
    liveX,
    committedX: (k) => liveX - pitch * (k + 1),
    // Committed bar k is inside while liveX - pitch * (k + 1) + barWidth > 0.
    visibleBars: Math.max(0, Math.ceil((liveX + barWidth) / pitch) - 1),
  };
}
