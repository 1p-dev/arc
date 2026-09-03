/**
 * The per-turn API tools allow list: the ONE decider.
 *
 * Stage-one step 2 of the tool-policy-ownership plan. The plugin's
 * `before_prompt_build` "tools" phase used to compute this list itself
 * (now agents/prompt/builder-hook.ts); it only GATHERS the inputs it
 * still holds (prompt-config effective lists, the stored-policy allowlist,
 * session loaded tools, the tool registry names, speak-back mode, the
 * persisted jail floor) and hands them over as `toolVisibilityInputs` on the
 * hook result. The runtime calls this function to decide, at the same site
 * that applies the allow-order intersection (attempt.ts).
 *
 * Both branches are verbatim ports of the hook's former logic. The emitted
 * ORDER is the prompt-prefix-cache contract (commit aa2199f3a1), pinned by
 * platform-tests/unit/tool-visibility-allow-order.test.ts, the tools-phase parity
 * test, and the live capture recorded in the chunk 07 LOG. Do not reorder.
 */

import {
  resolveToolVisibilityFromInputs,
  type AgentToolPolicy,
} from "./visibility.js";

/**
 * Everything the decision needs, gathered by whoever holds the data. Arrays
 * (never Sets) so the payload survives hook-result merging and serialization.
 */
export interface ToolVisibilityTurnInputs {
  agentId: string;
  isSandbox: boolean;
  /** The effective prompt-config tools (role defaults already applied). */
  effective: { forceLoaded: string[]; hinted: string[] };
  /** The stored-policy allowlist; null means an unmanaged agent (no ceiling). */
  allowlist: string[] | null;
  /** The stored policy shape, for the required-tool floor predicates. */
  toolPolicy: AgentToolPolicy | null;
  /** The session's loaded tools (SessionEntry.loadedTools). */
  loadedTools: string[];
  /** Registry tool names, in registry order (sorted by name). */
  registryToolNames: string[];
  /** Mode-forced tools appended last (the speak-back tool on voice turns). */
  modeForcedTools: string[];
  /**
   * Sandboxed (jailed) agents only: the persisted jail allowlist and deny
   * list (agents.list[].tools.sandbox.tools, falling back to the global
   * default -- the caller resolves that fallback). When present, the jail
   * branch below applies: the persisted list is the authority, clamped to
   * keep the agent's own `sandbox_` dynamics, then unioned back on, minus
   * deny. Easy's baseTools intersection remains the backstop, so this
   * can never widen the jail.
   */
  sandboxFloor?: { persistedAllow: string[]; deny: string[] };
}

/**
 * Decide the ordered per-turn allow list. An EMPTY result means "no filter
 * from the visibility decider" (the former `return {}`), not "deny all":
 * engram and passthrough surfaces are clamped by their own runtime paths.
 */
export function resolveTurnAllowList(inputs: ToolVisibilityTurnInputs): string[] {
  const visibility = resolveToolVisibilityFromInputs({
    agentId: inputs.agentId,
    isSandbox: inputs.isSandbox,
    effective: inputs.effective,
    allowlist: inputs.allowlist === null ? null : new Set(inputs.allowlist),
    toolPolicy: inputs.toolPolicy,
    loadedTools: inputs.loadedTools,
    registryTools: inputs.registryToolNames.map((name) => ({ name, description: "" })),
    modeForcedTools: inputs.modeForcedTools,
  });
  const forceLoadedNames = visibility.forceLoaded.map((tool) => tool.name);
  if (!inputs.isSandbox || !inputs.sandboxFloor) {
    return forceLoadedNames;
  }
  // Jailed agents: advertise the actual jail allowlist, not a role kernel.
  // When the persisted jail allowlist is readable it is the authority: clamp
  // the kernel to it, keeping only the agent's own sandbox_ tools (dynamics
  // registered for this agent, which never appear in a persisted allowlist),
  // then union the persisted list back on. Stable order keeps the
  // prompt-prefix cache hot across sessions.
  const persistedAllow = inputs.sandboxFloor.persistedAllow;
  const persistedAllowSet = new Set(persistedAllow);
  const deny = new Set(inputs.sandboxFloor.deny);
  const kernel = forceLoadedNames.filter(
    (n) => persistedAllowSet.size === 0 || persistedAllowSet.has(n) || n.startsWith("sandbox_"),
  );
  return [...new Set([...kernel, ...persistedAllow])].filter((n) => !deny.has(n));
}
