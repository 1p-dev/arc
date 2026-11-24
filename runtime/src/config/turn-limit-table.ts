/**
 * The first guess at the one turn limit (`agents.defaults.maxConcurrentTurns`),
 * from the machine's memory and cores: a rough rule, not a fit. It is used
 * once, at the first start that finds no limit in config, and written there
 * (gateway/turn-limit-seed.ts); after that only the operator or an agent
 * changes it.
 *
 * The rule: one turn per 256 MiB of the memory the gateway may use (its
 * cgroup limit, such as a systemd MemoryMax or a pod limit, else the
 * machine's memory), at most 8 per core, and between 4 and 64. A turn is
 * mostly waiting on a model, so a core carries several, but every running
 * turn holds its context, tool output and stream buffers in the gateway's
 * memory, and too many at once grow the gateway until the machine freezes.
 * On dev on 24 Nov 2026, 12 busy managers left the operator waiting 117 s at
 * 4 turns, 38 s at 8 and 12, and 0.2 s at 16. An 8 GiB MemoryMax gives 32.
 */

const MIB = 1024 ** 2;

/** Memory one running turn is allowed for. */
export const TURN_LIMIT_MEMORY_PER_TURN_BYTES = 256 * MIB;

/**
 * Turns per core, at most: here and in the older CPU-derived budget under
 * "lanes" (config/agent-limits.ts, which says why 8).
 */
export const TURN_BUDGET_PER_CORE = 8;

/** Never fewer, however small the machine: two are kept for chat and the rest must still move. */
export const TURN_BUDGET_MIN = 4;

/** Never more, however big the machine. */
export const TURN_LIMIT_CEILING = 64;

export type TurnLimitMachine = {
  /** The memory the gateway may use: its cgroup's limit, else the machine's. Null when unknown. */
  memoryBytes: number | null;
  /** The cores the gateway may use: its cgroup's CPU limit, else the machine's. Null when unknown. */
  cores: number | null;
};

/**
 * Pure. Memory over 256 MiB, capped at 8 per core, clamped to 4..64. An
 * unknown input leaves the other to decide; both unknown give the floor.
 */
export function turnLimitFromMachine(machine: TurnLimitMachine): number {
  const byMemory =
    machine.memoryBytes !== null && machine.memoryBytes > 0
      ? Math.floor(machine.memoryBytes / TURN_LIMIT_MEMORY_PER_TURN_BYTES)
      : null;
  const byCores = machine.cores !== null && machine.cores > 0 ? Math.floor(machine.cores * TURN_BUDGET_PER_CORE) : null;
  const rows = [byMemory, byCores].filter((n): n is number => n !== null);
  if (rows.length === 0) {
    return TURN_BUDGET_MIN;
  }
  return Math.min(TURN_LIMIT_CEILING, Math.max(TURN_BUDGET_MIN, Math.min(...rows)));
}
