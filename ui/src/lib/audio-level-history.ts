/**
 * Rolling microphone level history for the recorder's scrolling meter.
 *
 * The meter is frame-driven, not clock-driven. Every paint frame it scrolls by a
 * whole number of device pixels (normally one, normalised to the display's
 * refresh rate) and commits a bar each time a full bar pitch has scrolled by.
 * Bars therefore always sit on integer device pixels and move an identical
 * amount each frame, which is the only way a slow scroll is smooth on a pixel
 * grid: any clock-derived sub-pixel motion either steps unevenly when snapped or
 * shimmers when resampled.
 */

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

/** Bar width and the gap between bars, in CSS pixels. */
export const AUDIO_LEVEL_BAR_WIDTH_CSS_PX = 3;
export const AUDIO_LEVEL_BAR_GAP_CSS_PX = 1;

/** Frame period the scroll speed is defined against: one CSS pixel per frame at this rate. */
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
  history.scrollPx += Math.max(0, Math.floor(stepPx));
  const safePitch = Math.max(1, Math.floor(pitchPx));
  while (history.scrollPx >= safePitch) {
    history.levels.copyWithin(0, 1);
    history.levels[history.levels.length - 1] = history.live;
    history.scrollPx -= safePitch;
    // The next bar starts empty; the painted bar carries across through the release.
    history.barPeak = 0;
  }
}

/**
 * How many device pixels to scroll on this frame. One CSS pixel per frame at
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
  return Math.max(1, Math.round(devicePixelRatio));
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

/** One painted block of a bar: a horizontal band at a fixed place, filled as far as the level reaches. */
export interface AudioLevelBarBlock {
  /** Index of the block from the centre line outwards (0 = quiet third). */
  block: number;
  /** Top of the block's painted part, in device pixels. */
  y: number;
  /** Height of the painted part, in device pixels. */
  height: number;
}

/** Number of stacked blocks in a full bar. */
export const AUDIO_LEVEL_BAR_BLOCKS = 3;
/** A full bar spans the whole canvas; the canvas itself is sized to the row's action buttons. */
export const AUDIO_LEVEL_BAR_HEIGHT_SHARE = 1;
const BAR_HEIGHT_SHARE = AUDIO_LEVEL_BAR_HEIGHT_SHARE;

/**
 * Split a bar of `level` into its blocks. The bar is mirrored about the centre
 * line, so a full bar shows five pieces: amber, magenta, purple, magenta, amber.
 * Those five pieces are equal in height, which means the centre block is one
 * fifth of the full bar and each outer block two fifths (one fifth per side),
 * otherwise the single centre piece would look twice the size of the others.
 * Blocks keep their place and butt together with no gap; the block the level
 * ends in is cut at the level. The quiet block is never smaller than
 * `minHeightPx`, so silence still shows a mark. Returned in painting order,
 * centre first.
 */
export function getAudioLevelBarBlocks(
  level: number,
  heightPx: number,
  minHeightPx: number,
): AudioLevelBarBlock[] {
  const clamped = Math.min(1, Math.max(0, level));
  const fullHalf = (heightPx * BAR_HEIGHT_SHARE) / 2;
  // Five equal visual pieces: the centre block owns one, each outer block one per side.
  const pieceHalf = fullHalf / (2 * AUDIO_LEVEL_BAR_BLOCKS - 1);
  const bandStartOf = (block: number) => (block === 0 ? 0 : pieceHalf * (2 * block - 1));
  const levelHalf = Math.max(minHeightPx / 2, clamped * fullHalf);
  const centre = heightPx / 2;
  const blocks: AudioLevelBarBlock[] = [];
  for (let block = 0; block < AUDIO_LEVEL_BAR_BLOCKS; block++) {
    const bandStart = bandStartOf(block);
    if (levelHalf <= bandStart) break;
    const fillEnd = Math.min(levelHalf, bandStartOf(block + 1));
    // Shared band boundaries round identically for both neighbours, so blocks stay contiguous.
    const topStart = Math.round(centre - fillEnd);
    const topEnd = Math.round(centre - bandStart);
    if (block === 0) {
      const bottom = Math.round(centre + fillEnd);
      blocks.push({ block, y: topStart, height: Math.max(1, bottom - topStart) });
      continue;
    }
    const height = topEnd - topStart;
    if (height < 1) break;
    blocks.push({ block, y: topStart, height });
    blocks.push({ block, y: Math.round(centre + bandStart), height });
  }
  return blocks;
}
