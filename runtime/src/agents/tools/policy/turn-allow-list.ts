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
 *
 * Since the deferred-tool-universe change this module also produces the run's
 * `RunToolPlan` (../../pi-embedded-runner/run-tool-plan.ts), the shape the
 * payload wrapper and live attach consume. On a model the catalogue has not
 * flagged the plan is inert and every output here is what it was: same names,
 * same order, same growth of the kernel as the session loads tools.
 */

import { createRunToolPlan, INERT_RUN_TOOL_PLAN, type RunToolPlan } from "../../pi-embedded-runner/run-tool-plan.js";
import { resolveToolVisibilityFromInputs, type AgentToolPolicy } from "./visibility.js";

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
 * What the turn's MODEL contributes to the decision, which the gather cannot:
 * the tools phase runs before a model is picked, so these arrive at the decide
 * site (attempt.ts) instead of on the gathered inputs.
 *
 * Absent is today's path exactly. There is no third state.
 */
export interface TurnToolUniverseOptions {
  /** `compat.supportsDeferredToolUniverse` for this turn's model. */
  supportsDeferredToolUniverse?: boolean;
  /** Session owner authority, as the run resolved it. Withholds owner-only names. */
  senderIsOwner?: boolean;
}

/**
 * Decide the turn's tool plan: the kernel the request declares in full, and
 * the deferred universe it declares with `defer_loading: true`.
 *
 * The plan is invariant for the session. A `tools_load` reveals a schema
 * through the `tool_reference` on its result and touches neither list, which
 * is the entire point: on Anthropic an edit to the `tools` array re-caches
 * everything behind it. An unflagged model, and a sandboxed agent (whose
 * surface is the jail floor, not a universe to declare), both get
 * `INERT_RUN_TOOL_PLAN`, so their wire shape is today's.
 *
 * `resolveTurnAllowList` is this plan's kernel. The deferred half never joins
 * the allow list, because that list is also the dispatch surface.
 */
export function resolveTurnToolPlan(
  inputs: ToolVisibilityTurnInputs,
  options?: TurnToolUniverseOptions,
): RunToolPlan {
  return decideTurn(inputs, options).plan;
}

/**
 * The turn decided once. Both exported entry points read it, so the kernel the
 * allow list emits and the kernel the plan carries can never be two answers.
 */
function decideTurn(
  inputs: ToolVisibilityTurnInputs,
  options: TurnToolUniverseOptions | undefined,
): { kernel: string[]; plan: RunToolPlan } {
  const visibility = resolveToolVisibilityFromInputs({
    agentId: inputs.agentId,
    isSandbox: inputs.isSandbox,
    effective: inputs.effective,
    allowlist: inputs.allowlist === null ? null : new Set(inputs.allowlist),
    toolPolicy: inputs.toolPolicy,
    loadedTools: inputs.loadedTools,
    registryTools: inputs.registryToolNames.map((name) => ({ name, description: "" })),
    modeForcedTools: inputs.modeForcedTools,
    supportsDeferredToolUniverse: options?.supportsDeferredToolUniverse,
    senderIsOwner: options?.senderIsOwner,
  });
  const forceLoadedNames = visibility.forceLoaded.map((tool) => tool.name);
  const kernel =
    !inputs.isSandbox || !inputs.sandboxFloor
      ? forceLoadedNames
      : resolveJailedTurnAllowList(inputs.sandboxFloor, forceLoadedNames);
  const deferred = visibility.deferred.map((tool) => tool.name);
  if (deferred.length === 0) {
    return { kernel, plan: INERT_RUN_TOOL_PLAN };
  }
  return {
    kernel,
    plan: createRunToolPlan({
      kernel,
      deferred,
      enabled: true,
      fingerprint: runToolPlanFingerprint(inputs, options, kernel),
    }),
  };
}

/**
 * What the plan was derived from, in one string: the agent, its allowlist and
 * the registry, plus the two facts that also decide the universe (the kernel
 * the allowlist and prompt config produced, and whether this is an owner's
 * session). A caller re-derives when this changes and not otherwise, which is
 * decision 3 of the plan: one accepted re-cache at a registry or allowlist
 * change, rather than a per-turn re-derivation that risks a bust on every
 * registry tick.
 *
 * Not a hash. It is compared, never inverted, and a plain string cannot
 * collide two different universes into one stale plan the way a short digest
 * can. Lengths are prefixed so no combination of names can forge another's
 * fingerprint by moving a separator.
 */
function runToolPlanFingerprint(
  inputs: ToolVisibilityTurnInputs,
  options: TurnToolUniverseOptions | undefined,
  kernel: readonly string[],
): string {
  const part = (label: string, values: readonly string[]) => `${label}:${values.length}:${values.join(",")}`;
  return [
    `agent:${inputs.agentId}`,
    `owner:${options?.senderIsOwner === true}`,
    part("allow", inputs.allowlist === null ? ["*"] : inputs.allowlist.toSorted()),
    part("registry", inputs.registryToolNames.toSorted()),
    part("kernel", kernel),
  ].join("|");
}

/**
 * Decide the ordered per-turn allow list. An EMPTY result means "no filter
 * from the visibility decider" (the former `return {}`), not "deny all":
 * engram and passthrough surfaces are clamped by their own runtime paths.
 *
 * This is the plan's KERNEL and nothing else, on every model. The allow list
 * decides what the attempt constructs and therefore what dispatch will accept,
 * and declaring the universe must widen what is DECLARED, never what is
 * dispatchable (design invariant 7): a deferred tool stays uncallable until a
 * `tools_load` or the autoload recovery emits its `tool_reference`. The
 * deferred definitions reach the request through live attach, which takes the
 * plan; they do not reach it through this list.
 *
 * On a flagged model the one difference is that the kernel stops growing: the
 * session's loads stay in the deferred block rather than being appended here,
 * because appending one would reorder the `tools` array and re-cache the
 * prefix. Every other model gets the list it got before, byte for byte.
 */
export function resolveTurnAllowList(
  inputs: ToolVisibilityTurnInputs,
  options?: TurnToolUniverseOptions,
): string[] {
  return decideTurn(inputs, options).kernel;
}

function resolveJailedTurnAllowList(
  sandboxFloor: NonNullable<ToolVisibilityTurnInputs["sandboxFloor"]>,
  forceLoadedNames: string[],
): string[] {
  // Jailed agents: advertise the actual jail allowlist, not a role kernel.
  // When the persisted jail allowlist is readable it is the authority: clamp
  // the kernel to it, keeping only the agent's own sandbox_ tools (dynamics
  // registered for this agent, which never appear in a persisted allowlist),
  // then union the persisted list back on. Stable order keeps the
  // prompt-prefix cache hot across sessions.
  const persistedAllow = sandboxFloor.persistedAllow;
  const persistedAllowSet = new Set(persistedAllow);
  const deny = new Set(sandboxFloor.deny);
  const kernel = forceLoadedNames.filter(
    (n) => persistedAllowSet.size === 0 || persistedAllowSet.has(n) || n.startsWith("sandbox_"),
  );
  return [...new Set([...kernel, ...persistedAllow])].filter((n) => !deny.has(n));
}
