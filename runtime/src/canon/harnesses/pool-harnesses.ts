/**
 * Canon fact: the harness ids an account pool's `allowedHarnesses` restriction may name (`"arc"` for native Arc, plus
 * every built-in `HarnessId`), and the single normalizer enforcing the rule (non-empty, known ids, deduplicated,
 * lower-cased; never interpreting an empty list as "all compatible").
 *
 * Read by `agents/routing/pools-store.ts`, `canon/permission-requests-pool-assign.ts`, and the `routing` tool.
 */

import { HARNESS_IDS } from "./types.js";

/** Native Arc execution id when narrowing a pool's allowed harnesses. */
export const POOL_NATIVE_HARNESS_ID = "arc";

/** Every valid harness id that may appear in a pool's `allowedHarnesses` restriction. */
export const POOL_HARNESS_IDS = [POOL_NATIVE_HARNESS_ID, ...HARNESS_IDS] as const;
export type PoolHarnessId = (typeof POOL_HARNESS_IDS)[number];

/** True when `value` is a canonical pool harness id (`"arc"` or a built-in `HarnessId`). */
export function isPoolHarnessId(value: unknown): value is PoolHarnessId {
  return typeof value === "string" && (POOL_HARNESS_IDS as readonly string[]).includes(value);
}

/**
 * Validate and normalize a non-empty list of permitted pool harness ids:
 * - Rejects non-arrays, empty lists (empty never means "all compatible"), non-strings, and unknown harness ids.
 * - Trims, lower-cases, and deduplicates while preserving first occurrence.
 */
export function normalizePoolAllowedHarnessesList(
  value: unknown,
): { ok: true; harnesses: PoolHarnessId[] } | { ok: false; reason: string } {
  if (!Array.isArray(value)) {
    return { ok: false, reason: "not a list (expected a non-empty array of harness ids or null)" };
  }
  if (value.length === 0) {
    return {
      ok: false,
      reason: "empty list is not allowed (pass null to allow all compatible harnesses)",
    };
  }
  const seen = new Set<PoolHarnessId>();
  const out: PoolHarnessId[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return { ok: false, reason: `every entry must be a harness id string (got ${String(entry)})` };
    }
    const normalized = entry.trim().toLowerCase();
    if (!isPoolHarnessId(normalized)) {
      return {
        ok: false,
        reason: `unknown harness id "${entry}" (expected one of ${POOL_HARNESS_IDS.join(", ")})`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return { ok: true, harnesses: out };
}
