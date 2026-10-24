/**
 * Which operator package owns which tool name, and the roles its manifest
 * grants it to. Written once per name when an operator package's code
 * registers a tool (plugins/operator-extensions/tools.ts) and read by the
 * grant (operator-tool-grant.ts). A leaf, so the plugin loader can claim
 * names without pulling the policy readers into its graph.
 *
 * The first package to claim a name keeps it; packages load in id order, so
 * the outcome is the same on every boot. A name that turned out to be a core
 * tool's is refused for the life of the process: a later probe cannot claim it
 * back.
 *
 * On a `Symbol.for` slot: the plugin loader claims in one module graph and the
 * allowlist reader can run in another (allowlist.plugin-graph-singleton.test.ts).
 */

import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { normalizeToolName } from "../../tool-policy-shared.js";
import type { OperatorToolRole } from "./operator-tool-roles.js";

/**
 * An operator tool's name: lowercase ASCII letters, digits, underscores and
 * hyphens, starting with a letter, at most 64 characters, and already in the
 * form the policy layers compare (normalizeToolName lowercases, drops the
 * core's `oc_` prefix and maps aliases such as `bash` to `exec`). So no
 * spelling of a claimed name can match a different tool in a policy, and
 * nothing claimed can be a wildcard, a sentinel or a `group:` entry.
 */
const OPERATOR_TOOL_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

export function isOperatorToolName(name: string): boolean {
  return OPERATOR_TOOL_NAME.test(name) && normalizeToolName(name) === name;
}

export type OperatorToolClaim = {
  packageId: string;
  /** The roles the package's manifest names; null means every operator tool role. */
  roles: readonly OperatorToolRole[] | null;
};

export type ClaimResult =
  | { ok: true }
  | { ok: false; reason: "claimed"; claimedBy: string }
  | { ok: false; reason: "refused" }
  | { ok: false; reason: "name" };

const state = resolveGlobalSingleton<{ claims: Map<string, OperatorToolClaim>; refused: Set<string> }>(
  Symbol.for("player-one.tools.operator-tool-claims"),
  () => ({ claims: new Map(), refused: new Set() }),
);

/** Claim `name` for a package. A repeat by the same package is a no-op that succeeds. */
export function claimOperatorTool(name: string, claim: OperatorToolClaim): ClaimResult {
  if (!isOperatorToolName(name)) {
    return { ok: false, reason: "name" };
  }
  if (state.refused.has(name)) {
    return { ok: false, reason: "refused" };
  }
  const existing = state.claims.get(name);
  if (existing && existing.packageId !== claim.packageId) {
    return { ok: false, reason: "claimed", claimedBy: existing.packageId };
  }
  state.claims.set(name, { packageId: claim.packageId, roles: claim.roles ? [...claim.roles] : null });
  return { ok: true };
}

/** The claim on `name`, if an operator package holds it. */
export function operatorToolClaim(name: string): OperatorToolClaim | undefined {
  return state.claims.get(name);
}

/** Whether any operator package holds a claim, so an install without operator tools skips every check. */
export function hasOperatorToolClaims(): boolean {
  return state.claims.size > 0;
}

/** Every claimed name with its claim, sorted by name. */
export function listOperatorToolClaims(): Array<[string, OperatorToolClaim]> {
  return Array.from(state.claims.entries()).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Withdraw a claim because the name belongs to a core tool, and refuse it for
 * the rest of the process. Called where a run first builds a core tool under a
 * claimed name (plugins/operator-extensions/tool-names.ts), for a core name the
 * record-time check could not see.
 */
export function refuseOperatorToolName(name: string): void {
  state.claims.delete(name);
  state.refused.add(name);
}

/** Test seam: forget every claim and refusal. */
export function clearOperatorToolClaimsForTest(): void {
  state.claims.clear();
  state.refused.clear();
}
