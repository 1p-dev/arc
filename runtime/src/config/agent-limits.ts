import { A2A_OPEN_DEFAULT_LANE_WIDTH } from "../a2a/open/types.js";
import { DEFAULT_TURN_LIMIT_MODE, type TurnLimitMode } from "./turn-limit-mode.js";
import {
  TURN_BUDGET_MIN,
  TURN_BUDGET_PER_CORE,
  type TurnLimitMachine,
  turnLimitFromMachine,
} from "./turn-limit-table.js";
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
// Recursion still terminates, and the turn limit (under "lanes", the subagent
// lane's DEFAULT_SUBAGENT_MAX_CONCURRENT) remains the throttle on how much of
// any tree runs at once.
export const DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH = 8;

// Maximum active children one requester session may hold at a time. Bounds
// fan-out per agent; the turn limit (under "lanes", the subagent lane) still
// caps concurrent execution.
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
// subagent, worker, teammate, cron, engram). Under "lanes" the budget is
// derived from the container's CPU allocation, as below; under the one limit
// it is set once from memory and cores (turn-limit-table.ts). Turns are
// LLM-latency-bound, so oversubscription is correct, but the Zoe storm showed
// 21+ loops on one core is far past the knee (94% CPU, 72% throttled).
// Enforced by src/process/turn-budget.ts at the global-lane seam in
// runEmbeddedPiAgent. Its per-core rate and floor, TURN_BUDGET_PER_CORE and
// TURN_BUDGET_MIN, are the one turn limit's table's too, and live there
// (config/turn-limit-table.ts).

/**
 * Under "lanes" only. Derivation only ever narrows: at or above the static
 * lane-width sum the budget is moot. The sum counts every lane
 * `applyGatewayLaneConcurrency` registers, the public links' visitor lane
 * included, so a four-core box (32) gets a budget two below the 34 turns its
 * lanes could otherwise run.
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
 * The budget under "lanes" (resolveTurnLimit below picks the mode).
 * Explicit config wins; otherwise derive from the CPU limit; a null/unknown
 * CPU limit fails open to null (no budget — the static lane widths remain the
 * only bound).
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

// ── The one turn limit (24 Nov 2026) ────────────────────────────────────────
// Frank's messages waited minutes on mai behind managers' turns on the `main`
// lane, first in, first out. Under the one limit the turn budget above is THE
// limit on turns running at once, `main` and `subagent` are opened up so they
// never bind, so every turn waits in the budget's one queue, chat ahead of
// background work (process/turn-budget.ts). Putting the operator's own
// messages first in that queue and in each chat's lane comes with operator
// recognition, separately (#224b). `turnLimitMode: "lanes"`
// puts the older behaviour back by config alone.

/**
 * Width of `main` and `subagent` under the one limit: wide enough never to
 * bind, so every turn waits in the turn budget's queue, chat ahead of
 * background work (and the operator first, once #224b marks operator turns),
 * not in a lane's first-in, first-out queue. A turn waiting
 * there holds nothing heavy: its slot is taken before the turn body runs.
 */
export const OPEN_LANE_WIDTH = 1024;

export function resolveTurnLimitMode(cfg?: PlayerOneConfig): TurnLimitMode {
  return cfg?.agents?.defaults?.turnLimitMode === "lanes" ? "lanes" : DEFAULT_TURN_LIMIT_MODE;
}

function configuredTurnLimit(cfg?: PlayerOneConfig): number | null {
  const raw = cfg?.agents?.defaults?.maxConcurrentTurns;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : null;
}

/**
 * Pure. The limit a first start writes: the table's guess for the machine,
 * and nothing else. An existing install's old lane widths are not a guide:
 * mai had `main` at 4, then 12, then 1000 for a live test on 24 Nov 2026, and
 * under the one limit they no longer bind at all.
 */
export function seedTurnLimit(_cfg: PlayerOneConfig | undefined, machine: TurnLimitMachine): number {
  return turnLimitFromMachine(machine);
}

/** Pure. Whether a start finds no limit to keep, and so writes one: only under the one limit. */
export function turnLimitNeedsSeed(cfg?: PlayerOneConfig): boolean {
  return resolveTurnLimitMode(cfg) === "global" && configuredTurnLimit(cfg) === null;
}

export type TurnLimitResolution = {
  mode: TurnLimitMode;
  /** The limit on turns running at once; null only under "lanes" with none set or derived. */
  limit: number | null;
  /** Widths for `main` and `subagent`. */
  mainWidth: number;
  subagentWidth: number;
  /**
   * The one limit is on: the budget's operator queue and the chats' operator
   * order are armed, for the runner to use once it recognises operator
   * messages (#224b); the session-input width and the governor read it too.
   */
  operatorFirst: boolean;
  /** Where the limit came from, for the boot line. */
  source: "configured" | "seed" | "derived" | "none";
};

/**
 * Pure. Every concurrency number the gateway applies at boot and on reload.
 * Under "global" a configured limit is kept as it is; with none (the first
 * start, before its write lands) the seed applies in memory.
 */
export function resolveTurnLimit(
  cfg: PlayerOneConfig | undefined,
  machine: TurnLimitMachine & { cpuLimit: number | null },
): TurnLimitResolution {
  const mode = resolveTurnLimitMode(cfg);
  if (mode === "lanes") {
    const limit = resolveMaxConcurrentTurns(cfg, machine.cpuLimit);
    return {
      mode,
      limit,
      mainWidth: resolveAgentMaxConcurrent(cfg),
      subagentWidth: resolveSubagentMaxConcurrent(cfg),
      operatorFirst: false,
      source: limit === null ? "none" : configuredTurnLimit(cfg) !== null ? "configured" : "derived",
    };
  }
  const configured = configuredTurnLimit(cfg);
  return {
    mode,
    limit: configured ?? seedTurnLimit(cfg, machine),
    mainWidth: OPEN_LANE_WIDTH,
    subagentWidth: OPEN_LANE_WIDTH,
    operatorFirst: true,
    source: configured !== null ? "configured" : "seed",
  };
}
