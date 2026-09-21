import { A2A_OPEN_DEFAULT_LANE_WIDTH } from "../a2a/open/types.js";
import {
  DEFAULT_CRON_MAX_CONCURRENT,
  DEFAULT_ENGRAM_MAX_CONCURRENT,
  TURN_BUDGET_RESERVED_INTERACTIVE,
  resolveAgentMaxConcurrent,
  resolveMaxConcurrentTurns,
  resolveSubagentMaxConcurrent,
} from "../config/agent-limits.js";
import type { loadConfig } from "../config/config.js";
import { CgroupReader } from "../infra/resource-cgroup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { setCommandLaneConcurrency } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import { configureTurnBudget } from "../process/turn-budget.js";

const log = createSubsystemLogger("gateway/lanes");

/**
 * The CPU limit is static for the container's lifetime, so read it once.
 * Null (no quota, cpu.max=max, non-Linux dev boxes) fails open: the derived
 * turn budget is disabled and the static lane widths stay the only bound.
 */
let cachedCpuLimit: { value: number | null } | null = null;

function readCpuLimit(): number | null {
  if (cachedCpuLimit) {
    return cachedCpuLimit.value;
  }
  let value: number | null = null;
  try {
    value = new CgroupReader().readCpu()?.cpuLimit ?? null;
  } catch {
    value = null;
  }
  cachedCpuLimit = { value };
  return value;
}

/** Test-only: clear the cached CPU limit. */
export function resetCpuLimitCacheForTests(): void {
  cachedCpuLimit = null;
}

/**
 * Apply every concurrency cap in one pass (#223): the five global lane
 * widths and the global turn budget. Called at boot and again on config hot
 * reload, so the knobs (`agents.defaults.maxConcurrent[Turns]`, `subagents.
 * maxConcurrent`, `cron.maxConcurrentRuns`) apply without a restart. The
 * caps themselves live in src/config/agent-limits.ts — change them there.
 */
export function applyGatewayLaneConcurrency(cfg: ReturnType<typeof loadConfig>) {
  setCommandLaneConcurrency(CommandLane.Cron, cfg.cron?.maxConcurrentRuns ?? DEFAULT_CRON_MAX_CONCURRENT);
  setCommandLaneConcurrency(CommandLane.Main, resolveAgentMaxConcurrent(cfg));
  setCommandLaneConcurrency(CommandLane.Subagent, resolveSubagentMaxConcurrent(cfg));
  // The durable coordinator applies the operator's Engram cap before launch.
  // Keep the execution lane wide enough for that cap instead of silently
  // serialising the default pair of runs at the lower queue layer.
  setCommandLaneConcurrency(CommandLane.Engram, DEFAULT_ENGRAM_MAX_CONCURRENT);
  // A public link's visitors queue against one another, never on `main`.
  setCommandLaneConcurrency(CommandLane.Open, A2A_OPEN_DEFAULT_LANE_WIDTH);

  const cpuLimit = readCpuLimit();
  const budget = resolveMaxConcurrentTurns(cfg, cpuLimit);
  configureTurnBudget({ budget, reservedInteractive: TURN_BUDGET_RESERVED_INTERACTIVE });
  if (budget !== null) {
    log.info(
      `turn budget: ${budget} concurrent turn loops` +
        (cfg.agents?.defaults?.maxConcurrentTurns ? " (configured)" : ` (derived from cpu limit ${cpuLimit})`),
    );
  }
}
