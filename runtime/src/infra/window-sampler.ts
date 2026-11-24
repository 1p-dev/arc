/**
 * One number's distribution over a reporting window, in fixed memory.
 *
 * Recording is a handful of arithmetic operations and one typed-array store:
 * no allocation, no sorting, nothing that grows. The ring keeps the most recent
 * `WINDOW_SAMPLE_RING` values, so percentiles describe the last that many
 * samples of the window when it was busier than the ring; `count`, `sum` and
 * `max` are exact for the whole window regardless. Percentiles are computed
 * only when somebody reads (once a minute for the log line, or on a status
 * request), which is the one place this allocates.
 */

/** Samples kept per sampler. A power of two, so the ring index is a mask. */
export const WINDOW_SAMPLE_RING = 256;
const RING_MASK = WINDOW_SAMPLE_RING - 1;

export type WindowSummary = {
  count: number;
  p50: number;
  p90: number;
  max: number;
  /** Mean over the whole window, exact. */
  mean: number;
};

export const EMPTY_WINDOW_SUMMARY: WindowSummary = Object.freeze({ count: 0, p50: 0, p90: 0, max: 0, mean: 0 });

export class WindowSampler {
  private readonly ring = new Float64Array(WINDOW_SAMPLE_RING);
  private next = 0;
  count = 0;
  sum = 0;
  max = 0;

  add(value: number): void {
    // A clock step backwards would give a negative duration; it is not a sample.
    const v = value > 0 ? value : 0;
    this.count += 1;
    this.sum += v;
    if (v > this.max) {
      this.max = v;
    }
    this.ring[this.next] = v;
    this.next = (this.next + 1) & RING_MASK;
  }

  summary(): WindowSummary {
    if (this.count === 0) {
      return EMPTY_WINDOW_SUMMARY;
    }
    const held = Math.min(this.count, WINDOW_SAMPLE_RING);
    const sorted = this.ring.subarray(0, held).toSorted();
    return {
      count: this.count,
      p50: round(sorted[Math.floor((held - 1) * 0.5)] ?? 0),
      p90: round(sorted[Math.floor((held - 1) * 0.9)] ?? 0),
      max: round(this.max),
      mean: round(this.sum / this.count),
    };
  }

  reset(): void {
    this.next = 0;
    this.count = 0;
    this.sum = 0;
    this.max = 0;
  }
}

/** Milliseconds to one decimal: sub-millisecond detail matters for the socket side. */
function round(value: number): number {
  return Math.round(value * 10) / 10;
}
