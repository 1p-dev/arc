/**
 * Tiered tool visibility: the decision logic, owned by the runtime.
 *
 * Extracted verbatim from the plugin's `resolveToolVisibility`
 * (plugin/src/tools-visibility.ts) as stage one of the tool-policy-ownership
 * plan: one owner for "can this agent call this tool on this turn". The
 * plugin still gathers the inputs it holds today (the effective prompt-config
 * tools, the stored-policy allowlist, the session's loaded tools, the tool
 * registry, speak-back mode) and defers the DECISION to this module through
 * `player-one/plugin-sdk/tool-policy`.
 *
 * Behavior is pinned by platform-tests/unit/tool-visibility-allow-order.test.ts (the
 * allow-list order is a prompt-prefix-cache contract; commit aa2199f3a1) and
 * by three-deciders.test.ts beside this file. Do not reorder anything here
 * without those tests in front of you.
 */

import { TOOLS_LOAD_NAME } from "../../../canon/tools-load-call.js";
import { isToolAllowedByPolicyName } from "../../tool-policy-match.js";
import { isOwnerOnlyToolName } from "./owner-only.js";
import { holdsTeammateSendInstead, TEAMMATE_TOOL_NAME } from "./teammate-tools.js";
import { isToolHardExcluded } from "./tool-hard-exclusions.js";

const OPERATOR_NOTIFY_TOOL_NAME = "operator_notify";

/**
 * The stored per-agent policy shape (`agents.list[i].tools`). ONE owner since
 * chunk 07 stage two: the reader (`allowlist.ts`) re-exports this type rather
 * than declaring a twin of it.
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
    Boolean(agentId) && !isSandbox && agentId !== "engram" && agentId !== "passthrough" && !policy?.deny?.includes("*")
  );
}

/**
 * operator_notify is the guaranteed one-way route to the operator: an agent
 * restricted to a public or support surface is exactly the agent that needs an
 * auditable way to raise impersonation or data-export requests (#339). An
 * exclusive `allow` must therefore not remove it, the same way it cannot
 * remove tools_load.
 *
 * The condition IS requiresToolLoader's: ordinary agent, not sandboxed, not
 * engram or passthrough, and no `deny: ["*"]`, which still yields a toolless
 * agent. A sandboxed agent does not have it at all, here or on the jail floor
 * (operator ruling, 2026-10-20): its turns are a public visitor's, and the
 * owner hears from it through `suggestion_record`. Expressed by delegation
 * rather than repetition so the two cannot drift apart; if they ever need to
 * differ, this is the seam to split.
 *
 * This is the layer that DECIDES. The runtime keeps the same rule in
 * requiredRuntimeToolNames (runtime/src/agents/required-runtime-tools.ts),
 * but that one protects a tool from the runtime's own policy filter and cannot
 * attach a tool this filter dropped -- which is why #339's first fix did not
 * hold. platform-tests/unit/required-runtime-tools-seam.test.ts fails if the two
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
 * operator explicitly opted it in. A policy that holds `teammate_send` in its
 * place (teammate-tools.ts) keeps that and nothing of teammate. */
export function requiresTeammateTool(agentId: string, isSandbox: boolean, policy: AgentToolPolicy | null): boolean {
  if (!requiresToolLoader(agentId, isSandbox, policy) || holdsTeammateSendInstead(policy)) {
    return false;
  }
  return !policy?.allow || policy.allow.includes(TEAMMATE_TOOL_NAME);
}

/**
 * The other half of that last sentence: for the policy that holds
 * `teammate_send` in teammate's place, the send-only form is what the floor
 * protects. The agent's own policy grants it by name, so nothing has to attach
 * it; what this decides is that the runtime's policy pipeline may not drop it
 * (required-runtime-tools.ts), or an instance's own allowlist that does not
 * name it would leave the agent with neither tool.
 */
export function requiresTeammateSendTool(agentId: string, isSandbox: boolean, policy: AgentToolPolicy | null): boolean {
  return requiresToolLoader(agentId, isSandbox, policy) && holdsTeammateSendInstead(policy);
}

export interface ResolvedToolVisibility {
  /** Full schema on the API tools field every turn. */
  forceLoaded: Array<{ name: string; description: string }>;
  /** Rendered as a one-line row in `## Available Tools`. */
  hinted: Array<{ name: string; description: string }>;
  /** Not in prompt; found via `tools_search`. */
  discoverable: Array<{ name: string; description: string }>;
  /**
   * The deferred universe: declared on the API tools field from turn one with
   * `defer_loading: true`, and never edited again for the life of the session.
   *
   * Empty unless the turn's model carries the catalogue flag, so every other
   * model keeps today's two-tier wire shape exactly. It is NOT a prompt tier:
   * nothing renders it, and the system prompt has excluded session-loaded
   * tools since f9606b788. Its whole purpose is that the `tools` array stops
   * changing mid-session, because on Anthropic an edit to that array re-hashes
   * `system` and `messages` behind the tools breakpoint.
   *
   * Invariant means invariant: a tool the session has LOADED stays here and is
   * never promoted into `forceLoaded`. Promotion would reorder the array and
   * cost the whole prefix rather than the tail of it, which is the expense the
   * deferred universe exists to avoid.
   */
  deferred: Array<{ name: string; description: string }>;
  /**
   * What the SESSION has loaded, policy-filtered. Not a prompt tier and not a
   * rendering: the session owns this list, the turn's model does not.
   *
   * The session owns what is loaded; each request RENDERS that state for the
   * turn's model (a flagged row declares the loads as deferred stubs and
   * reveals them by `tool_reference`, every other row carries them in full in
   * the kernel); dispatch is derived from the session's state and never from
   * the rendering. This field is the state half, which is why it is reported
   * on both paths even though only one of them needs it to build a surface:
   * on the unflagged path these names are in `forceLoaded` as well, and on the
   * flagged path they are in `deferred`.
   *
   * Reading dispatch off the rendering instead is the 0.3.244 defect. A load
   * from an earlier turn is not in a flagged turn's kernel (it must not be, or
   * the `tools` array would change), so the run's dispatch allowlist lost it,
   * the progressive-disclosure guard rewrote the model's call into another
   * `tools_load`, and that load answered `alreadyPresent` for ever (chat
   * sd244jobs2: 30 no-ops, zero calls).
   *
   * Nothing is widened by it. On the flagged path the names are exactly those
   * the universe already declares, so the owner-only withholding and the
   * registry membership come from the same subtraction; the plan's two lists
   * and its fingerprint do not move because a session loaded something.
   */
  sessionLoaded: Array<{ name: string; description: string }>;
}

/**
 * Everything the caller holds that the decision needs. The plugin's thin
 * wrapper gathers these per turn; nothing here touches disk, so the resolver
 * stays the shared function the three consumers (load, advertise, dispatch)
 * can call. The one process-state read is the owner-only name authority, and
 * only for the deferred universe: `ownerOnlyToolNames` overrides it, so a
 * caller that needs the result to depend on its inputs alone still can.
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
  /**
   * `compat.supportsDeferredToolUniverse` for the model carrying this turn.
   * The catalogue owns the switch, so a model without it falls back to
   * today's path and nothing here is inert-but-different.
   *
   * It is a property of the MODEL, not of the agent, so the gather cannot
   * supply it: the decide site (attempt.ts) is the first place that knows
   * which model the turn is going to.
   */
  supportsDeferredToolUniverse?: boolean;
  /**
   * Session owner authority, as `resolveSessionOwnerAuthority` settled it for
   * this run. A non-owner's universe withholds the owner-only names: declaring
   * a tool the session can never dispatch invites the load that refuses, and
   * before the 2026-06-30 fix that was an unescapable load/call/not-found loop.
   * Only the deferred universe reads it; the three tiers are unchanged, because
   * the owner-only strip they rely on happens at dispatch as it always has.
   */
  senderIsOwner?: boolean;
  /** Keep owner-only names in `deferred` (never `sessionLoaded`) on inside non-owner turns in an owner's own chat. */
  declareOwnerOnlyDeferred?: boolean;
  /**
   * The owner-only names, when the caller would rather pass them than have
   * this module read the name authority. `owner-only.ts` is that authority and
   * is consulted when this is absent; its learned half is process state taught
   * at dispatch and at the boot probe, so a caller that needs the universe to
   * depend on nothing but its inputs (a test, or a caller snapshotting the
   * registry for the session) passes the snapshot here.
   */
  ownerOnlyToolNames?: readonly string[];
  /**
   * Session-level subagent tool policy (`resolveSubagentToolPolicyForSession`).
   * Tools disallowed here are stripped at construction (`pi-tools.ts`), so
   * excluding them here keeps the kernel, deferred universe and session loads
   * aligned with what the run actually builds.
   */
  subagentToolPolicy?: { allow?: string[]; deny?: string[] };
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
 * session-loaded tools sorted alphabetically. The Player One allow-list-
 * order patch (commit aa2199f3a1) preserves this order on the wire, so
 * positions 0..N-1 stay identical across every session of the agent.
 *
 * On a model carrying `supportsDeferredToolUniverse` there is a fourth list
 * and one changed rule. The list is `deferred`: the agent's whole permitted
 * surface past the kernel, declared from turn one and invariant thereafter.
 * The rule is that session loads no longer join the kernel, because on that
 * path they were never absent from the request in the first place -- they are
 * declared deferred and a `tool_reference` on the load result reveals the
 * schema. They are reported separately, in `sessionLoaded`, because not being
 * in the kernel must not mean not being callable: that is the 0.3.244 loop. Every other model takes the branch it took yesterday, byte for byte:
 * `deferred` is empty and `forceLoaded` still grows with the session's loads.
 */
export function resolveToolVisibilityFromInputs(inputs: ToolVisibilityInputs): ResolvedToolVisibility {
  const { agentId, isSandbox, effective, allowlist, toolPolicy, registryTools } = inputs;
  // One owner for "no policy can grant this" -- tools_load reads the same
  // module, so the advertisement and the loader cannot tell different stories.
  const isHardExcludedVaultTool = (name: string) => isToolHardExcluded(name, { agentId, isSandbox });
  const isRequiredRuntimeTool = (name: string) =>
    (name === TOOLS_LOAD_NAME && requiresToolLoader(agentId, isSandbox, toolPolicy)) ||
    (name === TEAMMATE_TOOL_NAME && requiresTeammateTool(agentId, isSandbox, toolPolicy)) ||
    (name === OPERATOR_NOTIFY_TOOL_NAME && requiresOperatorNotifyTool(agentId, isSandbox, toolPolicy));
  const isSubagentAllowed = inputs.subagentToolPolicy
    ? (name: string) => isToolAllowedByPolicyName(name, inputs.subagentToolPolicy)
    : () => true;
  const isAllowed = (name: string) =>
    !isHardExcludedVaultTool(name) &&
    (isRequiredRuntimeTool(name) || ((!allowlist || allowlist.has(name)) && isSubagentAllowed(name)));
  const loaded = inputs.loadedTools.filter(isAllowed);

  // `"*"` sentinel is retained only as a defensive reader for stale configs.
  // New defaults do not use it: broad specialist surfaces are loaded through
  // named toolsets so the force-loaded role kernel stays small.
  let baseNames = effective.forceLoaded.filter(isAllowed);
  if (baseNames.includes("*")) {
    const explicit = baseNames.filter((n) => n !== "*");
    const explicitSet = new Set(explicit);
    const rest = registryTools.map((t) => t.name).filter((n) => !explicitSet.has(n) && isAllowed(n));
    baseNames = [...explicit, ...rest];
  }
  const baseSet = new Set(baseNames);
  // With a deferred universe the session's loads do NOT join the kernel: they
  // are already declared, and appending one would edit the tools array, which
  // is the whole cost this path exists to avoid. Without it, today's rule.
  const deferredUniverse = inputs.supportsDeferredToolUniverse === true && !isSandbox;
  const loadedExtra = deferredUniverse ? [] : loaded.filter((n) => !baseSet.has(n)).toSorted();
  const forceLoadedNames = new Set<string>([...baseNames, ...loadedExtra, ...inputs.modeForcedTools]);

  const hintedNames = new Set(effective.hinted.filter((n) => isAllowed(n) && !forceLoadedNames.has(n)));

  const descriptions = new Map(registryTools.map((t) => [t.name, t.description]));
  const lookup = (name: string) => ({ name, description: descriptions.get(name) ?? "" });

  const forceLoaded = Array.from(forceLoadedNames).map(lookup);
  const hinted = Array.from(hintedNames).map(lookup);

  const used = new Set<string>([...forceLoadedNames, ...hintedNames]);
  const discoverable = registryTools
    .filter((t) => isAllowed(t.name) && !used.has(t.name))
    .map((t) => ({ name: t.name, description: t.description }));

  // The deferred universe: the agent's permitted surface minus the kernel.
  // `isAllowed` is already allowlist-intersect-registry minus the hard
  // exclusions, so the remaining subtraction is the owner-only one. Sorted by
  // name and de-duplicated, so registry INSERTION order cannot reach the wire:
  // the kernel's order is a per-role contract, the universe's is the alphabet,
  // and neither may depend on which plugin registered first.
  const isOwnerOnly = inputs.ownerOnlyToolNames
    ? (name: string) => inputs.ownerOnlyToolNames!.includes(name)
    : isOwnerOnlyToolName;
  const deferredNames = deferredUniverse ? deferredUniverseNames(inputs, isAllowed, forceLoadedNames, isOwnerOnly) : [];
  const deferred = deferredNames.map(lookup);

  // The session's loads, as this turn's rendering can honour them. On the
  // flagged path that is their intersection with the declared universe, so the
  // one subtraction decides it: a name the universe withholds from a non-owner
  // is not in `deferredNames` and cannot be smuggled onto a surface by having
  // been loaded. On every other path it is the loads as they joined the kernel.
  // Sorted and de-duplicated either way, because nothing downstream may depend
  // on the order a session happened to load in.
  const deferredSet = new Set(deferredNames);
  const sessionLoaded = Array.from(
    new Set(
      deferredUniverse
        ? loaded.filter((name) => deferredSet.has(name) && (inputs.senderIsOwner === true || !isOwnerOnly(name)))
        : loaded,
    ),
  )
    .toSorted()
    .map(lookup);

  return { forceLoaded, hinted, discoverable, deferred, sessionLoaded };
}

/**
 * The names of the deferred universe, sorted and unique.
 *
 * Kept beside the resolver rather than inside it so the subtraction reads as
 * the list it is: allowlist intersect registry, minus the kernel, minus the
 * hard exclusions (through `isAllowed`), minus owner-only for a session that
 * is not the owner's.
 */
function deferredUniverseNames(
  inputs: ToolVisibilityInputs,
  isAllowed: (name: string) => boolean,
  kernel: ReadonlySet<string>,
  ownerOnly: (name: string) => boolean,
): string[] {
  const withheld = (name: string) =>
    inputs.senderIsOwner !== true && inputs.declareOwnerOnlyDeferred !== true && ownerOnly(name);
  const names = new Set<string>();
  for (const tool of inputs.registryTools) {
    if (!kernel.has(tool.name) && isAllowed(tool.name) && !withheld(tool.name)) {
      names.add(tool.name);
    }
  }
  return Array.from(names).toSorted();
}
