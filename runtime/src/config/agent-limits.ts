import { A2A_OPEN_DEFAULT_LANE_WIDTH } from "../a2a/open/types.js";
import type { PlayerOneConfig } from "./types.js";

export const DEFAULT_AGENT_MAX_CONCURRENT = 6;
// Width of the subagent command lane. Excess runs queue rather than fail, so
// this sets throughput, not capacity: a wide tree still completes, just more
// serially. Raised from 8 to 15 alongside the depth and fan-out defaults.
export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 15;
// Default nesting depth for spawned subagents. At this depth a subagent becomes
// a leaf (cannot spawn further) -- the loop-guard that bounds spawn recursion.
// Raised from 1 to 3 so spawned helpers can themselves spawn a bounded tree (the
// "spawning is for all agents" decision), then to 8 for deeper orchestration.
// Recursion still terminates, and DEFAULT_SUBAGENT_MAX_CONCURRENT remains the
// throttle on how much of any tree runs at once.
export const DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH = 8;

// Maximum active children one requester session may hold at a time. Bounds
// fan-out per agent; the global subagent lane still caps concurrent execution.
export const DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT = 12;

export function resolveAgentMaxConcurrent(cfg?: PlayerOneConfig): number {
  const raw = cfg?.agents?.defaults?.maxConcurrent;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.floor(raw));
  }
  return DEFAULT_AGENT_MAX_CONCURRENT;
}

export function resolveSubagentMaxConcurrent(cfg?: PlayerOneConfig): number {
  const raw = cfg?.agents?.defaults?.subagents?.maxConcurrent;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.floor(raw));
  }
  return DEFAULT_SUBAGENT_MAX_CONCURRENT;
}

// Width of the engram command lane. The durable coordinator applies the
// operator's Engram cap before launch; this stays wide enough for that cap so
// the queue layer never silently serialises the default pair of runs.
export const DEFAULT_ENGRAM_MAX_CONCURRENT = 8;

// Width of the cron command lane when cron.maxConcurrentRuns is unset.
export const DEFAULT_CRON_MAX_CONCURRENT = 1;

// ── Global turn budget (#223) ───────────────────────────────────────────────
// One executing turn loop = one slot, whatever kind of agent holds it (chat,
// subagent, worker, teammate, cron, engram). The budget is derived from the
// container's CPU allocation: turns are LLM-latency-bound, so oversubscription
// is correct, but the Zoe storm showed 21+ loops on one core is far past the
// knee (94% CPU, 72% throttled). Enforced by src/process/turn-budget.ts at the
// global-lane seam in runEmbeddedPiAgent.

/** Concurrently-executing turn loops allowed per CPU core. */
export const TURN_BUDGET_PER_CORE = 8;

/** Never derive a budget below this, however small the CPU limit. */
export const TURN_BUDGET_MIN = 4;

/**
 * Derivation only ever narrows: at or above the static lane-width sum the
 * budget is moot. The sum counts every lane `applyGatewayLaneConcurrency`
 * registers, the public links' visitor lane included, so a four-core box (32)
 * gets a budget two below the 34 turns its lanes could otherwise run.
 */
export const TURN_BUDGET_STATIC_SUM =
  DEFAULT_AGENT_MAX_CONCURRENT +
  DEFAULT_SUBAGENT_MAX_CONCURRENT +
  DEFAULT_ENGRAM_MAX_CONCURRENT +
  DEFAULT_CRON_MAX_CONCURRENT +
  A2A_OPEN_DEFAULT_LANE_WIDTH;

/** Turn slots reserved for interactive (main-lane) turns within the budget. */
export const TURN_BUDGET_RESERVED_INTERACTIVE = 2;

/**
 * Resolve the global concurrent-turn budget. Explicit config wins; otherwise
 * derive from the CPU limit; a null/unknown CPU limit fails open to null
 * (no budget — the static lane widths remain the only bound).
 */
export function resolveMaxConcurrentTurns(
  cfg: PlayerOneConfig | undefined,
  cpuLimit: number | null | undefined,
): number | null {
  const raw = cfg?.agents?.defaults?.maxConcurrentTurns;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.max(1, Math.floor(raw));
  }
  if (typeof cpuLimit !== "number" || !Number.isFinite(cpuLimit) || cpuLimit <= 0) {
    return null;
  }
  const derived = Math.round(cpuLimit * TURN_BUDGET_PER_CORE);
  if (derived >= TURN_BUDGET_STATIC_SUM) {
    return null;
  }
  return Math.max(TURN_BUDGET_MIN, derived);
}
