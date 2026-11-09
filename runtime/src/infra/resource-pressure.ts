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
 * How far past its own cadence a sample has to be before the GAP, rather than
 * the reading, is the fact worth acting on. Three ticks: one late tick is
 * ordinary scheduling, three is the loop not running. Exported because the
 * safe-mode classifier reports on the same fact and must not hold its own copy.
 */
export const STARVED_SAMPLER_FACTOR = 3;
/** Consecutive starved ticks before the governor treats starvation as pressure. */
const STARVATION_ENTER_TICKS = 2;
/**
 * Consecutive on-time ticks before starvation is considered over. Reuses
 * SLOPE_MIN_POINTS deliberately: it already means "how many samples before
 * this file trusts the sampler's series", which is the same question as "has
 * the sampler come back". Entering takes 2, leaving takes 4 -- leaving a state
 * is harder than entering it, as with EXIT_MARGIN.
 */
const STARVATION_RECOVER_TICKS = SLOPE_MIN_POINTS;
/**
 * After a recovery, a fresh starvation cannot re-escalate for this long. The
 * operator's constraint ("we don't want this triggered continually") is
 * enforced here: a sampler that oscillates produces one escalation and one
 * recovery per window, not a train. SLOPE_WINDOW_MS is the file's existing
 * notion of "the span over which a series is trusted", so it is reused rather
 * than introducing a second window.
 */
const STARVATION_REENTRY_COOLDOWN_MS = SLOPE_WINDOW_MS;

/**
 * Slope escalation only engages once usage is already near the first real
 * threshold (operator preference: notifications belong close to 75%+, never
 * from a half-empty container). A near-empty container ramping fast (runtime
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

/**
 * The PSI guard only counts a stall as this container's own when the
 * cgroup's whole charge (anon plus file cache, `memory.current`) is near the
 * limit. The case the guard exists for, a file working set larger than the
 * envelope, needs the charge to fill the envelope; a cgroup far below its
 * limit cannot be reclaiming against it. Its stalls then come from the host:
 * global reclaim and swap-in on a shared box that is short of memory. On mai
 * (2026-11-09) the host was swapping for builds and every "elevated" episode
 * that week was a PSI bump at 9-21% of the limit, which shedding the
 * container's own work could not relieve. Same floor as the slope escalator,
 * for the same operator preference: notifications belong close to 75%+.
 */
const PSI_MIN_CHARGED_FRACTION = SLOPE_MIN_FRACTION;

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
  /**
   * The cgroup's whole charge including file cache (`memory.current`), which
   * decides whether a PSI stall is the container's own. Null or absent when
   * unknown: the stall then counts, as it did before this was read.
   */
  chargedBytes?: number | null;
  /**
   * The sampler's own cadence and the gap it actually observed since the last
   * tick (#575). Absent on the first tick or from callers with no cadence; the
   * starvation arm then stays inert, like PSI when it is unavailable.
   */
  sampleIntervalMs?: number;
  observedIntervalMs?: number;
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
  /**
   * The starvation arm (#575). `active` while the bump is applied; `entered`
   * and `recovered` are true only on the tick of the transition, so a caller
   * logging them produces one line per episode rather than one per tick.
   */
  starvation: {
    active: boolean;
    entered: boolean;
    recovered: boolean;
    /** The gap that was observed this tick, when one was supplied. */
    gapMs: number | null;
  };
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
  // Starvation hysteresis (#575). Lives beside the byte-level state so the two
  // anti-flap rules cannot drift apart in separate modules.
  private starvedRun = 0;
  private healthyRun = 0;
  private starvationActive = false;
  private starvationCooldownUntilMs = 0;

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

    const fraction = input.limitBytes && input.limitBytes > 0 ? input.usedBytes / input.limitBytes : null;

    // Starvation is decided BEFORE the no-limit early return below: it is a
    // fact about time, not bytes, so it needs no denominator and applies on a
    // bare-metal box exactly as in a limited container -- the same reason
    // #490 lets the kernel's kill counter attribute a restart where a fraction
    // cannot.
    const starvation = this.updateStarvation(input);

    let projectedMsToLimit: number | null = null;
    if (input.limitBytes && input.limitBytes > 0) {
      const slope = estimateSlope(this.points);
      if (slope !== null && slope > 0) {
        const headroom = input.limitBytes - input.usedBytes;
        projectedMsToLimit = headroom > 0 ? headroom / slope : 0;
      }
    }

    if (fraction === null) {
      // Nothing to measure bytes against: fail open to "ok" -- unless the
      // sampler itself has stopped sampling, which is one level of pressure on
      // any box. Never more than one: a bump from "ok" lands on "elevated",
      // below the safe-mode classifier's high/critical bar, so starvation alone
      // raises the governor's posture and cannot put a boot into safe mode.
      this.state = starvation.active ? PRESSURE_LEVELS[1] : "ok";
      return {
        state: this.state,
        previous,
        changed: this.state !== previous,
        fraction,
        projectedMsToLimit,
        slopeEscalated: false,
        psiEscalated: false,
        starvation,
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
    // fraction says: one level beyond the byte-derived target. It is only
    // this container's pressure while the charge fills the envelope; below
    // that the stall is the host's (see PSI_MIN_CHARGED_FRACTION).
    const psiElevated = isPsiElevated(input.psi) && this.stallIsOwn(input);
    let psiEscalated = false;
    if (psiElevated && levelIndex(target) < PRESSURE_LEVELS.length - 1) {
      target = PRESSURE_LEVELS[levelIndex(target) + 1];
      psiEscalated = true;
    }
    // A sampler that has stopped sampling is not reporting calm, it is not
    // reporting. Treat that as one level of pressure on the SAME ladder the
    // slope and PSI bumps use -- one place decides a level, and there is no
    // route from here straight to halt.
    if (starvation.active && levelIndex(target) < PRESSURE_LEVELS.length - 1) {
      target = PRESSURE_LEVELS[levelIndex(target) + 1];
    }

    if (levelIndex(target) > levelIndex(this.state)) {
      // Escalation is immediate.
      this.state = target;
    } else if (levelIndex(target) < levelIndex(this.state)) {
      // De-escalation: one level per sample, only past the exit margin, and
      // never while PSI still reports a reclaim stall.
      const exitBelow = entryThreshold(this.state, this.thresholds) - EXIT_MARGIN;
      if (fraction < exitBelow && !psiElevated && !starvation.active) {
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
      starvation,
    };
  }

  private stallIsOwn(input: PressureInput): boolean {
    if (typeof input.chargedBytes !== "number" || !input.limitBytes || input.limitBytes <= 0) {
      return true;
    }
    return input.chargedBytes / input.limitBytes >= PSI_MIN_CHARGED_FRACTION;
  }

  /**
   * The starvation verdict with its hysteresis. Enter after
   * STARVATION_ENTER_TICKS consecutive starved ticks; leave after
   * STARVATION_RECOVER_TICKS consecutive on-time ones; and after leaving,
   * refuse to re-enter for STARVATION_REENTRY_COOLDOWN_MS. A sampler that
   * alternates starved and healthy every other tick therefore never reaches
   * the enter count and never reaches the recover count -- it produces
   * nothing, which is the point: the operator's constraint is "not
   * continually", and flapping is the shape that would violate it.
   */
  private updateStarvation(input: PressureInput): PressureUpdate["starvation"] {
    const expected = input.sampleIntervalMs;
    const observed = input.observedIntervalMs;
    const measurable = typeof expected === "number" && expected > 0 && typeof observed === "number";
    if (!measurable) {
      // No cadence, or the first tick of a run: the arm is inert, exactly as
      // PSI is inert when the kernel does not publish it.
      return { active: this.starvationActive, entered: false, recovered: false, gapMs: null };
    }
    const starved = observed > expected * STARVED_SAMPLER_FACTOR;
    if (starved) {
      this.starvedRun += 1;
      this.healthyRun = 0;
    } else {
      this.healthyRun += 1;
      this.starvedRun = 0;
    }

    let entered = false;
    let recovered = false;
    if (!this.starvationActive) {
      const inCooldown = input.atMs < this.starvationCooldownUntilMs;
      if (this.starvedRun >= STARVATION_ENTER_TICKS && !inCooldown) {
        this.starvationActive = true;
        entered = true;
      }
    } else if (this.healthyRun >= STARVATION_RECOVER_TICKS) {
      this.starvationActive = false;
      this.starvationCooldownUntilMs = input.atMs + STARVATION_REENTRY_COOLDOWN_MS;
      recovered = true;
    }
    return { active: this.starvationActive, entered, recovered, gapMs: observed };
  }
}
