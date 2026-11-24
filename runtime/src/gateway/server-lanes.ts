import os from "node:os";
import { A2A_OPEN_DEFAULT_LANE_WIDTH } from "../a2a/open/types.js";
import {
  DEFAULT_CRON_MAX_CONCURRENT,
  DEFAULT_ENGRAM_MAX_CONCURRENT,
  TURN_BUDGET_RESERVED_INTERACTIVE,
  TURN_LIMIT_RESERVED_OPERATOR,
  resolveTurnLimit,
} from "../config/agent-limits.js";
import type { loadConfig } from "../config/config.js";
import type { TurnLimitMachine } from "../config/turn-limit-table.js";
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
 * The memory limit and the machine's own figures, for the one limit's first
 * guess (config/turn-limit-table.ts), are read with it.
 */
type MachineReading = TurnLimitMachine & { cpuLimit: number | null };

let cachedCpuLimit: { value: MachineReading } | null = null;

/** The cores and memory the gateway may use: its container's limits, else the machine's. */
export function readTurnLimitMachine(): MachineReading {
  if (cachedCpuLimit) {
    return cachedCpuLimit.value;
  }
  let cpuLimit: number | null = null;
  let memoryLimit: number | null = null;
  try {
    const reader = new CgroupReader();
    cpuLimit = reader.readCpu()?.cpuLimit ?? null;
    memoryLimit = reader.readMemory()?.limitBytes ?? null;
  } catch {
    cpuLimit = null;
  }
  const value: MachineReading = {
    cpuLimit,
    cores: cpuLimit ?? os.availableParallelism(),
    memoryBytes: memoryLimit ?? os.totalmem(),
  };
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
 * reload, so the knobs (`agents.defaults.maxConcurrentTurns`,
 * `turnLimitMode`, and under "lanes" `maxConcurrent`, `subagents.
 * maxConcurrent`) apply without a restart. Under the one limit (the default)
 * `main` and `subagent` are opened up and the budget is the limit. `cron`,
 * `engram`, `a2a-open` and `nested` keep their widths in both modes: they
 * exist for overlap safety, the Engram cap, strangers queueing apart from
 * the operator, and deadlock. The caps live in src/config/agent-limits.ts.
 */
export function applyGatewayLaneConcurrency(cfg: ReturnType<typeof loadConfig>) {
  const turns = resolveTurnLimit(cfg, readTurnLimitMachine());
  setCommandLaneConcurrency(CommandLane.Cron, cfg.cron?.maxConcurrentRuns ?? DEFAULT_CRON_MAX_CONCURRENT);
  setCommandLaneConcurrency(CommandLane.Main, turns.mainWidth);
  setCommandLaneConcurrency(CommandLane.Subagent, turns.subagentWidth);
  // The durable coordinator applies the operator's Engram cap before launch.
  // Keep the execution lane wide enough for that cap instead of silently
  // serialising the default pair of runs at the lower queue layer.
  setCommandLaneConcurrency(CommandLane.Engram, DEFAULT_ENGRAM_MAX_CONCURRENT);
  // A public link's visitors queue against one another, never on `main`.
  setCommandLaneConcurrency(CommandLane.Open, A2A_OPEN_DEFAULT_LANE_WIDTH);

  configureTurnBudget({
    budget: turns.limit,
    reservedInteractive: TURN_BUDGET_RESERVED_INTERACTIVE,
    reservedOperator: turns.operatorFirst ? TURN_LIMIT_RESERVED_OPERATOR : 0,
    mode: turns.mode,
    operatorFirst: turns.operatorFirst,
  });
  log.info(
    turns.limit === null
      ? `turn limit: mode=${turns.mode} none (lane widths bind)`
      : `turn limit: mode=${turns.mode} ${turns.limit} turns at once (${turns.source})` +
          (turns.mode === "global" ? " operator-first" : ""),
  );
}
