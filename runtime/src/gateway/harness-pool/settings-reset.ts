/**
 * The reset of a harness's damaged settings (`harnesses.settings.reset`). An edit of the settings refuses a damaged
 * record, so that it never erases what is stored; this replaces it, on the operator's word, with the pool they name.
 *
 * Whether the record is still damaged, how much of it can be kept and whether the pool exists are read under the same
 * write lock as the write (`decideHarnessPoolValue`): settings repaired a moment before are never replaced, a reset
 * never loses more than the operator was shown, and a harness is never bound to a pool that was just deleted. When the
 * record reads but for its pool, everything else in it that can be read is kept.
 *
 * What was stored is kept in the routing store first, as it was (`decideHarnessPoolValue`), and nowhere else: no log, no
 * answer and no backup carries it. Without that copy there is no reset.
 *
 * A harness on a computer's own sign-in (Antigravity CLI) is bound to no pool, so its reset names none.
 */

import { DEFAULT_ACCOUNT_POOL_ID, normalizeAccountPoolId, readAccountPool } from "../../agents/routing/pools-store.js";
import { decideHarnessPoolValue, HarnessPoolCopyError } from "../../agents/routing/store.js";
import type { HarnessDefinition } from "../../canon/harnesses/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessPoolRecordOfValue, harnessPoolRecordToStore, type HarnessPoolRecordReadResult } from "./list-store.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** What a reset keeps: everything else that can be read, or nothing (`view.ts` tells the page which). */
export type HarnessResetKeeps = "rest" | "nothing";

export function harnessResetKeeps(
  damaged: Extract<HarnessPoolRecordReadResult, { status: "malformed" }>,
): HarnessResetKeeps {
  return damaged.rest ? "rest" : "nothing";
}

export type HarnessSettingsResetRefusal = {
  ok: false;
  /**
   * `pool_required`: the harness uses a pool and none was named.
   * `pool_not_used`: a pool was named for a harness that uses none.
   * `pool_not_found`: there is no such pool.
   * `not_damaged`: the settings read well, or there are none.
   * `would_lose_more`: the operator was shown that the rest is kept, and it can no longer be read.
   * `copy_failed`: what is stored could not be copied first.
   * `settings_unavailable`: the store could not be read or written.
   */
  code:
    | "pool_required"
    | "pool_not_used"
    | "pool_not_found"
    | "not_damaged"
    | "would_lose_more"
    | "copy_failed"
    | "settings_unavailable";
  message: string;
};

export type HarnessSettingsResetOutcome =
  | { ok: true; poolId?: string; kept: HarnessResetKeeps }
  | HarnessSettingsResetRefusal;

function refuse(code: HarnessSettingsResetRefusal["code"], message: string): HarnessSettingsResetRefusal {
  return { ok: false, code, message: `${message} Nothing was changed.` };
}

/** The pool a reset binds the harness to (none for one that uses no pool), or why it cannot. */
function poolOf(definition: HarnessDefinition, named: unknown): { poolId?: string } | HarnessSettingsResetRefusal {
  const none = named === undefined || named === null || (typeof named === "string" && !named.trim());
  if (definition.transportMode === "machine-signed-in") {
    return none
      ? {}
      : refuse(
          "pool_not_used",
          `${definition.displayName} runs on a computer's own sign-in and uses no account pool: reset it without one.`,
        );
  }
  if (none) {
    return refuse("pool_required", `Choose the account pool ${definition.displayName} uses from now on.`);
  }
  try {
    return { poolId: normalizeAccountPoolId(named) };
  } catch {
    return refuse("pool_not_found", "That account pool does not exist.");
  }
}

export async function resetDamagedHarnessSettings(params: {
  definition: HarnessDefinition;
  /** The pool as the caller sent it. */
  poolId?: unknown;
  /** What the operator was shown the reset keeps. */
  resetKeeps: HarnessResetKeeps;
}): Promise<HarnessSettingsResetOutcome> {
  const { definition, resetKeeps } = params;
  const pool = poolOf(definition, params.poolId);
  if ("ok" in pool) {
    return pool;
  }
  const { poolId } = pool;
  const name = definition.displayName;
  const unavailable = () =>
    refuse("settings_unavailable", `${name}'s settings can't be read or saved right now. Try again in a moment.`);
  try {
    const outcome = await decideHarnessPoolValue<HarnessSettingsResetOutcome>(definition.id, (stored) => {
      const read = harnessPoolRecordOfValue(stored);
      if (read.status === "unavailable") {
        return { result: unavailable() };
      }
      if (read.status !== "malformed") {
        return { result: refuse("not_damaged", `${name}'s settings are not damaged.`) };
      }
      const kept = harnessResetKeeps(read);
      if (resetKeeps === "rest" && kept === "nothing") {
        return {
          result: refuse(
            "would_lose_more",
            `None of ${name}'s settings can be read now, so a reset would lose them all.`,
          ),
        };
      }
      // Default Pool exists before its row does, as for every other way to choose it.
      if (poolId !== undefined && poolId !== DEFAULT_ACCOUNT_POOL_ID && !readAccountPool(poolId)) {
        return { result: refuse("pool_not_found", "That account pool does not exist.") };
      }
      return {
        value: harnessPoolRecordToStore({ ...(read.rest ?? { accounts: [] }), ...(poolId ? { poolId } : {}) }),
        result: { ok: true, ...(poolId ? { poolId } : {}), kept },
      };
    });
    return outcome ?? unavailable();
  } catch (error) {
    if (error instanceof HarnessPoolCopyError) {
      log.warn(`evt=harness-settings-reset-copy-failed harness=${definition.id} error=${String(error.cause)}`);
      return refuse("copy_failed", `A copy of ${name}'s damaged settings could not be kept, so they were not reset.`);
    }
    log.warn(`evt=harness-settings-reset-failed harness=${definition.id} error=${String(error)}`);
    return unavailable();
  }
}
