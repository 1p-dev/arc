/**
 * Fail-closed check of a settled Account Pool's `allowedHarnesses` policy.
 *
 * Kept separate from `effective-pool.ts` and `session-target-decision.ts` so both
 * start-time target selection and live endpoint/pool enforcement share one rule
 * with no circular import.
 */

import { resolvePoolAllowedHarnessesPolicy } from "../../agents/routing/pools-store.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import type { EffectiveHarnessPoolResult } from "./effective-pool.js";

export type PoolHarnessAllowance =
  | { ok: true }
  | {
      ok: false;
      code: "pool_unreadable" | "pool_allowed_harnesses_invalid" | "pool_harness_not_allowed";
      error: string;
    };

export function checkPoolAllowsHarness(
  effectivePool: EffectiveHarnessPoolResult,
  harness: ChainEntryHarness,
): PoolHarnessAllowance {
  if (effectivePool.unreadable) {
    return {
      ok: false,
      code: "pool_unreadable",
      error: `Could not read the account pool${effectivePool.poolId ? ` "${effectivePool.poolId}"` : ""} for this session. Nothing was started.`,
    };
  }
  if (effectivePool.source === "legacy") {
    return { ok: true };
  }
  const policy = resolvePoolAllowedHarnessesPolicy(effectivePool.pool);
  if (policy.mode === "invalid") {
    return {
      ok: false,
      code: "pool_allowed_harnesses_invalid",
      error: `Account pool "${effectivePool.pool.name}" has an invalid allowed harnesses setting (${policy.reason}). Nothing was started.`,
    };
  }
  if (policy.mode === "restricted" && !policy.harnesses.includes(harness)) {
    const label = harness === "arc" ? "Arc" : harnessDefinition(harness).displayName;
    return {
      ok: false,
      code: "pool_harness_not_allowed",
      error: `Account pool "${effectivePool.pool.name}" does not allow ${label} (allowed harnesses: ${policy.harnesses.join(", ")}). Nothing was started.`,
    };
  }
  return { ok: true };
}
