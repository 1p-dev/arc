/**
 * Tiered tool visibility: the decision logic, owned by the gateway.
 *
 * Extracted verbatim from the plugin's `resolveToolVisibility`
 * (plugin/src/tools-visibility.ts) as stage one of the tool-policy-ownership
 * plan: one owner for "can this agent call this tool on this turn". The
 * plugin still gathers the inputs it holds today (the effective prompt-config
 * tools, the stored-policy allowlist, the session's loaded tools, the tool
 * registry, speak-back mode) and defers the DECISION to this module through
 * `easy/plugin-sdk/tool-policy`.
 *
 * Behavior is pinned by tests/unit/tool-visibility-allow-order.test.ts (the
 * allow-list order is a prompt-prefix-cache contract; commit aa2199f3a1) and
 * by three-deciders.test.ts beside this file. Do not reorder anything here
 * without those tests in front of you.
 */

import { isToolHardExcluded } from "./tool-hard-exclusions.js";

const TOOLS_LOAD_NAME = "tools_load";
const TEAMMATE_TOOL_NAME = "teammate";
const OPERATOR_NOTIFY_TOOL_NAME = "operator_notify";

/**
 * The stored per-agent policy shape (`agents.list[i].tools`). Structural twin
 * of the plugin's `AgentToolPolicy` (agent-tool-allowlist.ts) for the life of
 * the seam; the reader itself moves in chunk 07 stage two.
 */
export type AgentToolPolicy = {
  profile?: string;
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
};

/**
 * tools_load is the progressive-disclosure entry point. It can only load
 * tools that the stored policy permits, so it must remain visible even when a
 * legacy or user-authored ordinary-agent policy forgot to list the loader.
 */
export function requiresToolLoader(
  agentId: string,
  isSandbox: boolean,
  policy: AgentToolPolicy | null = null,
): boolean {
  return (
    Boolean(agentId) &&
    !isSandbox &&
    agentId !== "engram" &&
    agentId !== "passthrough" &&
    !policy?.deny?.includes("*")
  );
}

/**
 * operator_notify is the guaranteed one-way route to the operator: an agent
 * restricted to a public or support surface is exactly the agent that needs an
 * auditable way to raise impersonation or data-export requests (#339). An
 * exclusive `allow` must therefore not remove it, the same way it cannot
 * remove tools_load.
 *
 * The condition IS requiresToolLoader's: ordinary agent, not sandboxed (those
 * carry it on the jail floor instead), not engram or passthrough, and no
 * `deny: ["*"]`, which still yields a toolless agent. Expressed by delegation
 * rather than repetition so the two cannot drift apart; if they ever need to
 * differ, this is the seam to split.
 *
 * This is the layer that DECIDES. The gateway keeps the same rule in
 * requiredRuntimeToolNames (easyclaw/src/agents/required-runtime-tools.ts),
 * but that one protects a tool from the gateway's own policy filter and cannot
 * attach a tool this filter dropped -- which is why #339's first fix did not
 * hold. tests/unit/required-runtime-tools-seam.test.ts fails if the two
 * diverge; stage-one step 2 collapses them onto this module and retires it.
 */
export function requiresOperatorNotifyTool(
  agentId: string,
  isSandbox: boolean,
  policy: AgentToolPolicy | null = null,
): boolean {
  return requiresToolLoader(agentId, isSandbox, policy);
}

/** Profile-backed agents are trusted internal participants. An exclusive
 * allowlist denotes a public/support policy and keeps teammate out unless the
 * operator explicitly opted it in. */
export function requiresTeammateTool(
  agentId: string,
  isSandbox: boolean,
  policy: AgentToolPolicy | null,
): boolean {
  if (!requiresToolLoader(agentId, isSandbox, policy)) return false;
  return !policy?.allow || policy.allow.includes(TEAMMATE_TOOL_NAME);
}

export interface ResolvedToolVisibility {
  /** Full schema on the API tools field every turn. */
  forceLoaded: Array<{ name: string; description: string }>;
  /** Rendered as a one-line row in `## Available Tools`. */
  hinted: Array<{ name: string; description: string }>;
  /** Not in prompt; found via `tools_search`. */
  discoverable: Array<{ name: string; description: string }>;
}

/**
 * Everything the caller holds that the decision needs. The plugin's thin
 * wrapper gathers these per turn; nothing here touches disk or process state,
 * so the resolver stays a pure function the three consumers (load, advertise,
 * dispatch) can share.
 */
export interface ToolVisibilityInputs {
  agentId: string;
  isSandbox: boolean;
  /** The effective prompt-config tools (role defaults already applied). */
  effective: { forceLoaded: string[]; hinted: string[] };
  /** The stored-policy allowlist; null means an unmanaged agent (no ceiling). */
  allowlist: ReadonlySet<string> | null;
  /** The stored policy shape, for the required-tool predicates. */
  toolPolicy: AgentToolPolicy | null;
  /** The session's loaded tools (SessionEntry.loadedTools). */
  loadedTools: readonly string[];
  /** The tool registry listing, in registry order (sorted by name). */
  registryTools: ReadonlyArray<{ name: string; description: string }>;
  /** Mode-forced tools appended last (the speak-back tool on voice turns). */
  modeForcedTools: readonly string[];
}

/**
 * Resolve which tools go into each tier for a given agent and gathered inputs.
 *
 * Force-loaded comes from the effective config, with any per-session loads
 * appended. Hinted comes from the effective config. Discoverable is everything
 * else in the registry.
 *
 * Tool order matters for prompt-prefix caching across sessions. We emit
 * base tools (role default) first in their stable per-role order, then
 * session-loaded tools sorted alphabetically. The EasyClaw allow-list-
 * order patch (commit aa2199f3a1) preserves this order on the wire, so
 * positions 0..N-1 stay identical across every session of the agent.
 */
export function resolveToolVisibilityFromInputs(
  inputs: ToolVisibilityInputs,
): ResolvedToolVisibility {
  const { agentId, isSandbox, effective, allowlist, toolPolicy, registryTools } = inputs;
  // One owner for "no policy can grant this" -- tools_load reads the same
  // module, so the advertisement and the loader cannot tell different stories.
  const isHardExcludedVaultTool = (name: string) =>
    isToolHardExcluded(name, { agentId, isSandbox });
  const isRequiredRuntimeTool = (name: string) =>
    (name === TOOLS_LOAD_NAME && requiresToolLoader(agentId, isSandbox, toolPolicy)) ||
    (name === TEAMMATE_TOOL_NAME && requiresTeammateTool(agentId, isSandbox, toolPolicy)) ||
    (name === OPERATOR_NOTIFY_TOOL_NAME &&
      requiresOperatorNotifyTool(agentId, isSandbox, toolPolicy));
  const isAllowed = (name: string) =>
    !isHardExcludedVaultTool(name) &&
    (isRequiredRuntimeTool(name) || !allowlist || allowlist.has(name));
  const loaded = inputs.loadedTools.filter(isAllowed);

  // `"*"` sentinel is retained only as a defensive reader for stale configs.
  // New defaults do not use it: broad specialist surfaces are loaded through
  // named toolsets so the force-loaded role kernel stays small.
  let baseNames = effective.forceLoaded.filter(isAllowed);
  if (baseNames.includes("*")) {
    const explicit = baseNames.filter((n) => n !== "*");
    const explicitSet = new Set(explicit);
    const rest = registryTools
      .map((t) => t.name)
      .filter((n) => !explicitSet.has(n) && isAllowed(n));
    baseNames = [...explicit, ...rest];
  }
  const baseSet = new Set(baseNames);
  const loadedExtra = loaded.filter((n) => !baseSet.has(n)).sort();
  const forceLoadedNames = new Set<string>([
    ...baseNames,
    ...loadedExtra,
    ...inputs.modeForcedTools,
  ]);

  const hintedNames = new Set(
    effective.hinted.filter((n) => isAllowed(n) && !forceLoadedNames.has(n)),
  );

  const descriptions = new Map(registryTools.map((t) => [t.name, t.description]));
  const lookup = (name: string) => ({ name, description: descriptions.get(name) ?? "" });

  const forceLoaded = Array.from(forceLoadedNames).map(lookup);
  const hinted = Array.from(hintedNames).map(lookup);

  const used = new Set<string>([...forceLoadedNames, ...hintedNames]);
  const discoverable = registryTools
    .filter((t) => isAllowed(t.name) && !used.has(t.name))
    .map((t) => ({ name: t.name, description: t.description }));

  return { forceLoaded, hinted, discoverable };
}
