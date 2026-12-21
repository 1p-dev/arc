/**
 * Pure leaf definitions for pool allowed-harness ids (`runtime/src/canon/harnesses/pool-harnesses.ts`).
 *
 * Kept import-free so display helpers (`accountPoolDisplay.ts`) can read `POOL_NATIVE_HARNESS_ID`
 * without pulling `@/gateway/accountPools` (and the gateway store) into a runtime import cycle.
 */

/** Native Arc execution id when narrowing a pool's allowed harnesses (`runtime/src/canon/harnesses/pool-harnesses.ts`). */
export const POOL_NATIVE_HARNESS_ID = "arc";

/** Built-in harness ids accepted by `pools.update` `allowedHarnesses` (`"arc"` plus built-in coding harnesses). */
export const POOL_HARNESS_IDS = [
  POOL_NATIVE_HARNESS_ID,
  "claude",
  "codex",
  "kimi",
  "opencode",
  "copilot",
  "antigravity",
] as const;

export type PoolHarnessId = (typeof POOL_HARNESS_IDS)[number];

export function isPoolHarnessId(value: unknown): value is PoolHarnessId {
  return typeof value === "string" && (POOL_HARNESS_IDS as readonly string[]).includes(value);
}
