/**
 * The four streams' fades: which streams show, and how each arrives and leaves.
 *
 * Streams come and go one at a time, as the old ribbons' strands did. When the
 * count rises, each new stream starts IN_STAGGER_MS after the one before it and
 * takes IN_MS to arrive; when it falls, the highest stream leaves first. Going
 * idle is the count falling to nothing. Pure: the caller supplies the clock, so
 * the schedule is testable without frames.
 */

export const STREAM_COUNT = 4;
export const STREAM_IN_MS = 900;
export const STREAM_OUT_MS = 500;
export const STREAM_IN_STAGGER_MS = 350;
export const STREAM_OUT_STAGGER_MS = 90;

const smooth = (x: number) => x * x * (3 - 2 * x);

export interface StreamFades {
  /** Show the first `count` streams (0 hides them all), from time `now` in ms. */
  retarget(count: number, now: number): void;
  /** Advance to `now`; returns true while anything is visible or still moving. */
  step(now: number, dtMs: number): boolean;
  /** Eased visibility per stream, 0 to 1. The same array every call. */
  readonly eased: Float32Array;
}

export function createStreamFades(): StreamFades {
  const linear = new Float32Array(STREAM_COUNT);
  const target = new Float32Array(STREAM_COUNT);
  const holdUntil = new Float64Array(STREAM_COUNT);
  const eased = new Float32Array(STREAM_COUNT);

  return {
    eased,
    retarget(count, now) {
      const shown = Math.max(0, Math.min(STREAM_COUNT, Math.floor(count)));
      let rising = 0;
      for (let i = 0; i < STREAM_COUNT; i++) {
        const want = i < shown ? 1 : 0;
        if (want === target[i]) continue;
        target[i] = want;
        if (want) holdUntil[i] = now + rising++ * STREAM_IN_STAGGER_MS;
      }
      let falling = 0;
      for (let i = STREAM_COUNT - 1; i >= 0; i--) {
        if (target[i] === 0 && linear[i] > 0) holdUntil[i] = now + falling++ * STREAM_OUT_STAGGER_MS;
      }
    },
    step(now, dtMs) {
      let alive = false;
      for (let i = 0; i < STREAM_COUNT; i++) {
        if (now >= holdUntil[i] && linear[i] !== target[i]) {
          const rising = target[i] > linear[i];
          // Only the part of this step after the stream's own start counts.
          const delta = Math.min(dtMs, now - holdUntil[i]) / (rising ? STREAM_IN_MS : STREAM_OUT_MS);
          linear[i] = rising ? Math.min(target[i], linear[i] + delta) : Math.max(target[i], linear[i] - delta);
        }
        eased[i] = smooth(linear[i]);
        if (eased[i] > 0 || linear[i] !== target[i]) alive = true;
      }
      return alive;
    },
  };
}
