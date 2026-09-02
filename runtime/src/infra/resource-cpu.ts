import type { PressureState } from "./resource-pressure.js";

/**
 * CPU pressure state machine (#223), the disk-tracker pattern: pure logic,
 * no I/O, fed by the resource monitor each tick and joined into the
 * governor's posture by max() with the memory state.
 *
 * `cpu_throttled_pct` is the primary and only trigger: it exists only when a
 * cgroup quota is set and directly measures starvation (the container wanted
 * CPU and the kernel refused it). Utilisation is deliberately NOT a trigger —
 * a busy-but-unthrottled box is healthy, and on quota-less boxes (cpu.max =
 * max) there is nothing to measure, so the tracker fails open to "ok".
 *
 * CPU pressure deliberately caps at "high" (shed). "critical"/halt exists to
 * stop an OOM kill; CPU starvation degrades service but destroys nothing,
 * and halting on it would turn slowness into an outage.
 */

export type CpuPressureState = Extract<PressureState, "ok" | "elevated" | "high">;

const CPU_LEVELS: readonly CpuPressureState[] = ["ok", "elevated", "high"];

/** Sustain window: state reflects the trailing average, not one spike. */
const WINDOW_MS = 60_000;

/** Require most of the window observed before trusting the average. */
const MIN_COVERAGE_MS = 45_000;

/** Mean throttling over the window that enters each state. */
export const CPU_THROTTLED_ELEVATED_PCT = 25;
export const CPU_THROTTLED_HIGH_PCT = 50;

/**
 * De-escalation hysteresis: a state only steps down (one level per sample)
 * once the windowed mean falls this far below its entry threshold.
 */
const EXIT_MARGIN_PCT = 10;

export interface CpuPressureInput {
  atMs: number;
  /** Percent of wall time the cgroup was throttled; null when unknown. */
  throttledPercent: number | null;
}

export interface CpuPressureUpdate {
  state: CpuPressureState;
  previous: CpuPressureState;
  changed: boolean;
  /** Trailing mean over the window; null while data is missing or sparse. */
  avgThrottledPercent: number | null;
}

function levelIndex(state: CpuPressureState): number {
  return CPU_LEVELS.indexOf(state);
}

function entryThreshold(state: CpuPressureState): number {
  return state === "high" ? CPU_THROTTLED_HIGH_PCT : CPU_THROTTLED_ELEVATED_PCT;
}

export class CpuPressureTracker {
  private state: CpuPressureState = "ok";
  private points: Array<{ atMs: number; throttledPct: number }> = [];

  get current(): CpuPressureState {
    return this.state;
  }

  update(input: CpuPressureInput): CpuPressureUpdate {
    const previous = this.state;

    if (input.throttledPercent === null || !Number.isFinite(input.throttledPercent)) {
      // No quota or no data: nothing to measure against. Fail open — a
      // monitoring gap must read as "unknown", never as latched pressure.
      this.points = [];
      this.state = "ok";
      return {
        state: this.state,
        previous,
        changed: this.state !== previous,
        avgThrottledPercent: null,
      };
    }

    this.points.push({ atMs: input.atMs, throttledPct: input.throttledPercent });
    while (this.points.length > 0 && input.atMs - this.points[0].atMs > WINDOW_MS) {
      this.points.shift();
    }

    const coverageMs = input.atMs - this.points[0].atMs;
    if (coverageMs < MIN_COVERAGE_MS) {
      // Warming up (boot, or data just resumed): hold the current state.
      return { state: this.state, previous, changed: false, avgThrottledPercent: null };
    }

    // Ticks are evenly spaced, so a simple mean is an honest trailing average.
    const avg =
      this.points.reduce((sum, p) => sum + p.throttledPct, 0) / this.points.length;

    const target: CpuPressureState =
      avg >= CPU_THROTTLED_HIGH_PCT ? "high" : avg >= CPU_THROTTLED_ELEVATED_PCT ? "elevated" : "ok";

    if (levelIndex(target) > levelIndex(this.state)) {
      // The window IS the sustain requirement: escalate as soon as the
      // trailing mean crosses a threshold.
      this.state = target;
    } else if (levelIndex(target) < levelIndex(this.state)) {
      // One level per sample, and only once clearly below the entry bar.
      if (avg < entryThreshold(this.state) - EXIT_MARGIN_PCT) {
        this.state = CPU_LEVELS[levelIndex(this.state) - 1];
      }
    }

    return {
      state: this.state,
      previous,
      changed: this.state !== previous,
      avgThrottledPercent: avg,
    };
  }
}

/** The joined state the governor postures on: worst of memory and CPU. */
export function joinPressureStates(
  memory: PressureState,
  cpu: CpuPressureState | null | undefined,
): PressureState {
  if (!cpu || cpu === "ok") {
    return memory;
  }
  const order: readonly PressureState[] = ["ok", "elevated", "high", "critical"];
  return order.indexOf(cpu) > order.indexOf(memory) ? cpu : memory;
}
