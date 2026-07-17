/**
 * Memory pressure state machine for the resource monitor (#138).
 *
 * Pure logic, no I/O: callers feed samples (used bytes vs the container
 * limit) and read back a pressure state with hysteresis and slope-based
 * early escalation. Kept separate from the sampler so it is trivially
 * unit-testable against synthetic sample streams.
 */

export type PressureState = "ok" | "elevated" | "high" | "critical";

export const PRESSURE_LEVELS: readonly PressureState[] = ["ok", "elevated", "high", "critical"];

export interface PressureThresholds {
  /** Fraction of the memory limit that enters "elevated". */
  elevated: number;
  /** Fraction of the memory limit that enters "high". */
  high: number;
  /** Fraction of the memory limit that enters "critical". */
  critical: number;
}

export const DEFAULT_PRESSURE_THRESHOLDS: PressureThresholds = {
  elevated: 0.75,
  high: 0.85,
  critical: 0.92,
};

/**
 * A state only de-escalates once usage falls this far below its entry
 * threshold, and only one level per sample, so a value oscillating around
 * a boundary cannot flap the state.
 */
const EXIT_MARGIN = 0.05;

/** Window over which the growth slope is estimated. */
const SLOPE_WINDOW_MS = 120_000;

/** Escalate one level early when the slope projects hitting the limit within this. */
const SLOPE_PROJECTION_MS = 300_000;

/** Require a few points before trusting a slope estimate. */
const SLOPE_MIN_POINTS = 4;

/**
 * Slope escalation only engages once usage is already near the first real
 * threshold (operator preference: notifications belong close to 75%+, never
 * from a half-empty container). A near-empty container ramping fast (gateway
 * boot, a busy agent turn allocating a few hundred MB) projects straight
 * into the limit and produced "Memory pressure elevated (21%)" alerts that
 * collapsed back to ok one sample later. The projection keeps its real value
 * above this floor: bumping elevated->high and high->critical minutes early
 * during a genuine runaway climb (the #138 incident class).
 */
const SLOPE_MIN_FRACTION = 0.7;

/**
 * PSI corroboration guard (#185). The byte signal deliberately excludes file
 * cache, which blinds it to one real failure mode: a hot file working set
 * larger than the envelope that refault-grinds while anon stays low. When the
 * kernel's own stall accounting says reclaim is hurting, escalate one level
 * beyond what the bytes justify and refuse de-escalation. PSI stays out of
 * the reported fraction and the slope projection: bytes remain the primary
 * series.
 */
const PSI_SOME_AVG10_MIN = 10;
const PSI_FULL_AVG10_MIN = 5;

export interface MemoryPsiInput {
  someAvg10: number;
  fullAvg10: number;
}

export function isPsiElevated(psi: MemoryPsiInput | null | undefined): boolean {
  return Boolean(psi && (psi.someAvg10 > PSI_SOME_AVG10_MIN || psi.fullAvg10 > PSI_FULL_AVG10_MIN));
}

export interface PressureInput {
  atMs: number;
  usedBytes: number;
  /** Container memory limit; null when no limit is resolvable. */
  limitBytes: number | null;
  /** PSI stall averages; null/absent when unavailable (fail-open, no effect). */
  psi?: MemoryPsiInput | null;
}

export interface PressureUpdate {
  state: PressureState;
  previous: PressureState;
  changed: boolean;
  /** used/limit, null when no limit is known. */
  fraction: number | null;
  /** Projected ms until the limit is hit at the current slope; null when not climbing or unknown. */
  projectedMsToLimit: number | null;
  /** True when the state was bumped one level by the slope projection. */
  slopeEscalated: boolean;
  /** True when the state was bumped one level by the PSI stall guard. */
  psiEscalated: boolean;
}

export function pressureLevelIndex(state: PressureState): number {
  return PRESSURE_LEVELS.indexOf(state);
}

const levelIndex = pressureLevelIndex;

export function levelForFraction(fraction: number, thresholds: PressureThresholds): PressureState {
  if (fraction >= thresholds.critical) {
    return "critical";
  }
  if (fraction >= thresholds.high) {
    return "high";
  }
  if (fraction >= thresholds.elevated) {
    return "elevated";
  }
  return "ok";
}

export function entryThreshold(state: PressureState, thresholds: PressureThresholds): number {
  switch (state) {
    case "elevated":
      return thresholds.elevated;
    case "high":
      return thresholds.high;
    case "critical":
      return thresholds.critical;
    default:
      return 0;
  }
}

/** Least-squares slope in bytes/ms over the retained window. */
function estimateSlope(points: Array<{ atMs: number; usedBytes: number }>): number | null {
  if (points.length < SLOPE_MIN_POINTS) {
    return null;
  }
  const n = points.length;
  const t0 = points[0].atMs;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const p of points) {
    const x = p.atMs - t0;
    sumX += x;
    sumY += p.usedBytes;
    sumXY += x * p.usedBytes;
    sumXX += x * x;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) {
    return null;
  }
  return (n * sumXY - sumX * sumY) / denom;
}

export class PressureTracker {
  private state: PressureState = "ok";
  private points: Array<{ atMs: number; usedBytes: number }> = [];
  private readonly thresholds: PressureThresholds;

  constructor(thresholds: Partial<PressureThresholds> = {}) {
    this.thresholds = { ...DEFAULT_PRESSURE_THRESHOLDS, ...thresholds };
  }

  get current(): PressureState {
    return this.state;
  }

  update(input: PressureInput): PressureUpdate {
    const previous = this.state;

    this.points.push({ atMs: input.atMs, usedBytes: input.usedBytes });
    while (this.points.length > 0 && input.atMs - this.points[0].atMs > SLOPE_WINDOW_MS) {
      this.points.shift();
    }

    const fraction =
      input.limitBytes && input.limitBytes > 0 ? input.usedBytes / input.limitBytes : null;

    let projectedMsToLimit: number | null = null;
    if (input.limitBytes && input.limitBytes > 0) {
      const slope = estimateSlope(this.points);
      if (slope !== null && slope > 0) {
        const headroom = input.limitBytes - input.usedBytes;
        projectedMsToLimit = headroom > 0 ? headroom / slope : 0;
      }
    }

    if (fraction === null) {
      // Nothing to measure against: fail open to "ok".
      this.state = "ok";
      return {
        state: this.state,
        previous,
        changed: this.state !== previous,
        fraction,
        projectedMsToLimit,
        slopeEscalated: false,
        psiEscalated: false,
      };
    }

    let target = levelForFraction(fraction, this.thresholds);
    let slopeEscalated = false;
    if (
      projectedMsToLimit !== null &&
      projectedMsToLimit <= SLOPE_PROJECTION_MS &&
      fraction >= SLOPE_MIN_FRACTION &&
      levelIndex(target) < PRESSURE_LEVELS.length - 1
    ) {
      target = PRESSURE_LEVELS[levelIndex(target) + 1];
      slopeEscalated = true;
    }
    // A kernel-reported reclaim stall is real pressure whatever the byte
    // fraction says: one level beyond the byte-derived target, no floor.
    const psiElevated = isPsiElevated(input.psi);
    let psiEscalated = false;
    if (psiElevated && levelIndex(target) < PRESSURE_LEVELS.length - 1) {
      target = PRESSURE_LEVELS[levelIndex(target) + 1];
      psiEscalated = true;
    }

    if (levelIndex(target) > levelIndex(this.state)) {
      // Escalation is immediate.
      this.state = target;
    } else if (levelIndex(target) < levelIndex(this.state)) {
      // De-escalation: one level per sample, only past the exit margin, and
      // never while PSI still reports a reclaim stall.
      const exitBelow = entryThreshold(this.state, this.thresholds) - EXIT_MARGIN;
      if (fraction < exitBelow && !psiElevated) {
        this.state = PRESSURE_LEVELS[levelIndex(this.state) - 1];
      }
    }

    return {
      state: this.state,
      previous,
      changed: this.state !== previous,
      fraction,
      projectedMsToLimit,
      slopeEscalated,
      psiEscalated,
    };
  }
}
