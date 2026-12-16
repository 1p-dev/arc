/**
 * The sandbox arm of the local resource principal, for the callers that are
 * genuinely jail-shaped.
 *
 * WHAT MOVED, AND WHY. This module used to own two things: a cache projecting
 * the sandbox flag off `agents.list`, and `isActiveSandboxMode`, the classifier
 * that reads one entry's `sandbox` block. The cache is gone -- it asked half of
 * a three-part question, and a resolver that asked only "is it jailed" read
 * `false` for an agent that runs on another instance and handed it the full
 * local surface. Both halves now come from one answer:
 * `canon/agent-local-resource-principal.ts` owns the fact and
 * `agents/policy/local-resource-principal.ts` is the one accessor. The
 * classifier moved to the canon beside the fact it feeds, and is re-exported
 * here so its nine entry-shaped readers, and the source-level guard that pins
 * them (`sandbox-classifier-one-owner.test.ts`), are untouched.
 *
 * `isAgentSandboxed` is gone rather than delegating. A caller deciding whether
 * to hand over a resource must see `none` as a case; leaving a boolean in place
 * is how it would go on not seeing it.
 */

import {
  invalidateAgentLocalResourcePrincipalCache,
  listAgentIdsWithPrincipal,
} from "../policy/local-resource-principal.js";

// The classifier lives in the canon now, beside the principal it feeds. Named
// re-export rather than `export *` so this module's surface stays readable.
export { isActiveSandboxMode, isEffectiveSandboxActive } from "../../canon/agent-local-resource-principal.js";

/** Snapshot of all sandboxed agent ids. */
export function listSandboxedAgents(): string[] {
  return listAgentIdsWithPrincipal("sandboxed");
}

/**
 * Force a cache drop. Correctness does not rest on it -- the key moves on its
 * own for every config change (see `configSourceCacheKey`) -- so this is for
 * tests that write a fixture and want the next read to be unambiguous.
 */
export function invalidateSandboxCache(): void {
  invalidateAgentLocalResourcePrincipalCache();
}
