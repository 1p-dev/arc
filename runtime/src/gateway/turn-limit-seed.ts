/**
 * The one turn limit's first start (24 Nov 2026): write
 * `agents.defaults.maxConcurrentTurns` once, from the machine's memory and
 * cores (config/turn-limit-table.ts), so it is in config for the operator and
 * agents to read and change. After that it is kept as set.
 *
 * How a first start is told from a restart: by the key itself. A start that
 * finds the limit in config keeps it, whatever the machine is now; only a
 * start that finds none under `turnLimitMode` "global" writes one. So a fresh
 * install writes it on its first boot, an existing install (mai) writes it on
 * the first boot of the build that brings the one limit, and every later boot
 * writes nothing. Under "lanes" (the off switch) nothing is written.
 *
 * The value applies at once in memory either way (server-lanes.ts resolves the
 * same seed when the key is absent), so the write only records it; a write
 * that fails is logged and tried again on the next boot.
 */

import { seedTurnLimit, turnLimitNeedsSeed } from "../config/agent-limits.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import type { TurnLimitMachine } from "../config/turn-limit-table.js";
import type { PlayerOneConfig } from "../config/types.js";
import { textFromUnknown } from "../shared/unknown-text.js";

export const TURN_LIMIT_SEED_EVENT = "turn-limit-seeded";

export async function seedTurnLimitOnFirstStart(params: {
  machine: TurnLimitMachine;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
  signal?: AbortSignal;
}): Promise<number | null> {
  try {
    const outcome = await mutateConfigFile(
      (config) => {
        const cfg = config as PlayerOneConfig;
        if (!turnLimitNeedsSeed(cfg)) {
          return SKIP_WRITE;
        }
        const limit = seedTurnLimit(cfg, params.machine);
        config.agents ??= {};
        config.agents.defaults ??= {};
        config.agents.defaults.maxConcurrentTurns = limit;
        return limit;
      },
      {
        lockTimeoutMs: 60_000,
        label: "turn-limit-seed",
        // Every boot but the first finds the limit set: one read, no lock.
        nothingToWrite: (config) => !turnLimitNeedsSeed(config as PlayerOneConfig),
        signal: params.signal,
      },
    );
    if (outcome === SKIP_WRITE) {
      return null;
    }
    params.log.info(
      `evt=${TURN_LIMIT_SEED_EVENT} turn limit written at first start: ${outcome} turns at once ` +
        `(memory=${params.machine.memoryBytes ?? "?"} cores=${params.machine.cores ?? "?"})`,
    );
    return outcome;
  } catch (err) {
    if (params.signal?.aborted) {
      throw err;
    }
    params.log.warn(`turn limit seed failed (non-fatal, next boot tries again): ${textFromUnknown(err)}`);
    return null;
  }
}
