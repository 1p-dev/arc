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
import { jailCeiling } from "../../sandbox/jail-floor.js";
import { TOOL_NAME_SENTINEL_PREFIX } from "./tool-name-sentinels.js";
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
   * deny. Player One's baseTools intersection remains the backstop, so this
   * can never widen the jail.
   */
  sandboxFloor?: { persistedAllow: string[]; deny: string[] };
  /**
   * Present when this session is a conversation on a PUBLIC LINK
   * (`a2a/open/turn.ts`): the person typing is anybody on the internet. The
   * jailed kernel is then clamped to `OPEN_TURN_TOOLS`, plus the withheld
   * names when the publication's switch restores them.
   */
  openTurn?: { restoreWithheldTools: boolean };
  /**
   * Jailed agents only: true when this session is a CONNECTION chat another
   * Player One instance opened (`a2a/conversation/hosted-turn.ts`,
   * `a2aHostedChatOffersRemoteSend`). The names in
   * `CONNECTION_CHAT_ONLY_TOOLS` stay on the jailed kernel only then.
   */
  connectionChat?: boolean;
  /**
   * Subagent sessions only: the resolved subagent tool policy
   * (`resolveSubagentToolPolicyForSession`) serialized as plain arrays so
   * visibility and the deferred tool plan exclude tools construction strips.
   */
  subagentToolPolicy?: { allow?: string[]; deny?: string[] };
}

/**
 * What a turn on a public link may use: the read and search half of the jail
 * floor, and the owner's own `sandbox_` tools by their prefix.
 *
 * AN ALLOW-LIST, NOT A DENY-LIST. The floor is a list other people add to, so
 * a tool added to it later is ABSENT from a public link until somebody puts it
 * here on purpose. `open-turn-tools.test.ts` pins that this list and the one
 * below together are exactly `SANDBOX_BUILTINS`, so a floor addition reddens
 * that file and gets a decision rather than a default.
 */
export const OPEN_TURN_TOOLS: readonly string[] = [
  "read",
  "summarise_file",
  "oc_context_usage",
  "sandbox_search",
  "sandbox_skills_load",
  "sandbox_memory_search",
  "sandbox_search_get_file",
];

/**
 * On the floor and WITHHELD from a public link, each for its own reason
 * (`private-repo/1p/plans/a2a-agent-sharing/sections/08-open-publications.md`): `ui_show` has no
 * renderer on the other end, `suggestion_record` is the write half of a
 * read-back through the owner, `call_say` speaks on the owner's phone line,
 * and `todo` is out because it is not in. One per-publication switch restores
 * all four together. (`operator_notify`, `timer` and `onboarding_complete`
 * were on this list until the operator ruled them off the jail altogether,
 * 2026-10-20.)
 */
export const OPEN_TURN_WITHHELD_TOOLS: readonly string[] = ["todo", "ui_show", "suggestion_record", "call_say"];

/**
 * On the floor, and offered ONLY in a jailed agent's connection chat: the send
 * to the other side of that chat. Absent from its own chats, where there is no
 * other side, and from a public link, where its reply is what crosses and a
 * send would be recorded and never read. Named for the pin that keeps the
 * lists here equal to `SANDBOX_BUILTINS`.
 */
export const CONNECTION_CHAT_ONLY_TOOLS: readonly string[] = ["remote_send"];

/**
 * On the floor, and never on a public link, whatever the publication's switch
 * says: the operator's own settings. A visitor is never the operator, so there
 * is nothing to restore. Owner-only as well (`tools/policy/owner-only.ts`),
 * which keeps them off every other turn a stranger drives. Named for the pin
 * that keeps the lists here equal to `SANDBOX_BUILTINS`.
 */
export const OPERATOR_ONLY_FLOOR_TOOLS: readonly string[] = ["team_chat_display"];

/**
 * The allow list of an open turn whose agent has LEFT THE JAIL: one name that
 * is no tool's.
 *
 * NOT AN EMPTY LIST, and that is the trap this constant exists to name. At the
 * attempt site an EMPTY allow list means "no filter from the visibility
 * decider", so answering `[]` here would hand a stranger's turn every tool an
 * unjailed agent has. A list naming nothing real filters every tool out.
 */
export const OPEN_TURN_NOT_SANDBOXED_ALLOW: readonly string[] = [
  `${TOOL_NAME_SENTINEL_PREFIX}open:agent_not_sandboxed`,
];

/**
 * The allow list of a jailed turn the ceiling left with nothing: one name that
 * is no tool's, for the same reason as the constant above. An empty list at
 * the attempt site is "no filter", which for a jailed agent would be every
 * tool its construction built.
 */
export const JAILED_TURN_NOTHING_ALLOWED: readonly string[] = [
  `${TOOL_NAME_SENTINEL_PREFIX}jail:nothing_within_the_floor`,
];

/**
 * The allow list of a turn whose agent's jail status cannot be read (the
 * registry has no readable answer for it, `readAgentJailStatus` says
 * `unknown`): one name that is no tool's, so the turn is built with nothing
 * rather than with whatever an unjailed agent would have.
 */
export const JAIL_STATUS_UNREADABLE_ALLOW: readonly string[] = [`${TOOL_NAME_SENTINEL_PREFIX}jail:status_unreadable`];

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
  /** Keep owner-only names declared deferred (refused at call time) on inside non-owner turns. */
  declareOwnerOnlyDeferred?: boolean;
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
export function resolveTurnToolPlan(inputs: ToolVisibilityTurnInputs, options?: TurnToolUniverseOptions): RunToolPlan {
  return decideTurn(inputs, options).plan;
}

/**
 * The turn decided once. Both exported entry points read it, so the kernel the
 * allow list emits and the kernel the plan carries can never be two answers.
 */
function decideTurn(
  inputs: ToolVisibilityTurnInputs,
  options: TurnToolUniverseOptions | undefined,
): { kernel: string[]; dispatchable: string[]; plan: RunToolPlan } {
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
    declareOwnerOnlyDeferred: options?.declareOwnerOnlyDeferred,
    subagentToolPolicy: inputs.subagentToolPolicy,
  });
  const forceLoadedNames = visibility.forceLoaded.map((tool) => tool.name);
  const sandboxFloor = inputs.isSandbox ? inputs.sandboxFloor : undefined;
  const jailedOrRoleKernel = sandboxFloor
    ? resolveJailedTurnAllowList(sandboxFloor, forceLoadedNames, inputs.connectionChat === true)
    : forceLoadedNames;
  // THE CEILING, on every jailed turn, with or without a readable persisted
  // floor. The persisted list, the global default and the prompt config are
  // all writable by something other than the floor's generator (a config
  // edited by hand, a stale list from before a ruling took a name off the
  // floor), and the jailed kernel above unions the persisted list back on, so
  // without this a name the floor no longer holds rode every jailed turn until
  // the boot sweep rewrote the config. `jailCeiling` is the invoke gate's own
  // ceiling, so what a turn is offered and what dispatch accepts are one
  // answer.
  const floorKernel = inputs.isSandbox ? clampToJailCeiling(jailedOrRoleKernel, inputs.agentId) : jailedOrRoleKernel;
  const kernel = inputs.openTurn
    ? resolveOpenTurnAllowList(inputs.openTurn, sandboxFloor ? floorKernel : null)
    : floorKernel;
  const deferred = visibility.deferred.map((tool) => tool.name);
  // ONE dispatch surface, on every model: what policy permits of the kernel
  // plus what the session has loaded. The rendering below decides how those
  // names reach the provider (full schemas in the kernel, or declared stubs
  // revealed by a `tool_reference`); it does not decide what may be called.
  // A jailed agent is the exception the design already names: its floor IS its
  // surface, so the clamp above is final and nothing is unioned back on, with
  // or without a readable persisted floor (a session's stale loads are not the
  // jail's to widen). An open turn is the same exception whether or not its
  // agent is still jailed: what it may dispatch is its clamped kernel and
  // nothing a session has loaded.
  const dispatchable =
    inputs.isSandbox || inputs.openTurn
      ? kernel
      : Array.from(new Set([...kernel, ...visibility.sessionLoaded.map((tool) => tool.name)]));
  // An open turn declares no universe either, jailed or not: a declared tool
  // is a tool a stranger's turn has been shown.
  if (deferred.length === 0 || inputs.openTurn) {
    return { kernel, dispatchable, plan: INERT_RUN_TOOL_PLAN };
  }
  return {
    kernel,
    dispatchable,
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
  const subagentParts = inputs.subagentToolPolicy
    ? [
        part("subagentAllow", inputs.subagentToolPolicy.allow?.toSorted() ?? []),
        part("subagentDeny", inputs.subagentToolPolicy.deny?.toSorted() ?? []),
      ]
    : [];
  return [
    `agent:${inputs.agentId}`,
    `owner:${options?.senderIsOwner === true || options?.declareOwnerOnlyDeferred === true}`,
    part("allow", inputs.allowlist === null ? ["*"] : inputs.allowlist.toSorted()),
    part("registry", inputs.registryToolNames.toSorted()),
    part("kernel", kernel),
    ...subagentParts,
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
export function resolveTurnAllowList(inputs: ToolVisibilityTurnInputs, options?: TurnToolUniverseOptions): string[] {
  return decideTurn(inputs, options).kernel;
}

/**
 * The turn's two tool facts in one call: what the request DECLARES in full (the
 * kernel, in allow-list order, which is the prefix-cache contract) and what the
 * run may DISPATCH (that kernel plus the session's loads, policy-filtered).
 *
 * They are two questions, and before 0.3.245 one answer served both. That works
 * only while a load joins the kernel. On a model with a declared deferred
 * universe it must not -- editing the `tools` array mid-session re-caches
 * everything behind it -- so the dispatch surface has to be derived from the
 * SESSION's state instead of from this turn's rendering of it. Same session,
 * same dispatch set, whichever model carries the turn; the rendering differs,
 * and swapping model families may cost cache but may never cost progressive
 * disclosure or dispatch.
 *
 * The attempt needs both and must not decide them twice, so it reads this
 * rather than calling `resolveTurnAllowList` and then asking a second question.
 */
export function resolveTurnToolDispatch(
  inputs: ToolVisibilityTurnInputs,
  options?: TurnToolUniverseOptions,
): { kernel: string[]; dispatchable: string[] } {
  const decided = decideTurn(inputs, options);
  return { kernel: decided.kernel, dispatchable: decided.dispatchable };
}

/**
 * The jailed kernel, clamped for a public link. `jailedKernel` is null when
 * the agent is no longer jailed, and that turn gets no tool at all.
 *
 * A clamp and never a source: a name is kept only if the jail already allowed
 * it, so this can narrow the jail and cannot widen it. The order is the jailed
 * kernel's own, which is the prompt-prefix-cache contract.
 */
function resolveOpenTurnAllowList(
  openTurn: NonNullable<ToolVisibilityTurnInputs["openTurn"]>,
  jailedKernel: string[] | null,
): string[] {
  if (!jailedKernel) {
    return [...OPEN_TURN_NOT_SANDBOXED_ALLOW];
  }
  const allowed = new Set([...OPEN_TURN_TOOLS, ...(openTurn.restoreWithheldTools ? OPEN_TURN_WITHHELD_TOOLS : [])]);
  const kernel = jailedKernel.filter((name) => allowed.has(name) || name.startsWith("sandbox_"));
  // A jail whose own list leaves an open turn nothing must not become "no
  // filter" either: the same empty-list trap, from the other side.
  return kernel.length > 0 ? kernel : [...OPEN_TURN_NOT_SANDBOXED_ALLOW];
}

/** A jailed kernel cut to the jail's ceiling, in its own order; never empty (see the constant). */
function clampToJailCeiling(kernel: readonly string[], agentId: string): string[] {
  const within = jailCeiling(agentId);
  const clamped = kernel.filter((name) => within(name));
  return clamped.length > 0 ? clamped : [...JAILED_TURN_NOTHING_ALLOWED];
}

function resolveJailedTurnAllowList(
  sandboxFloor: NonNullable<ToolVisibilityTurnInputs["sandboxFloor"]>,
  forceLoadedNames: string[],
  connectionChat: boolean,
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
  // The connection chat's send is on the floor for every jailed run, and on
  // the kernel only in a chat another instance opened.
  const sessionOnly = new Set(connectionChat ? [] : CONNECTION_CHAT_ONLY_TOOLS);
  return [...new Set([...kernel, ...persistedAllow])].filter((n) => !deny.has(n) && !sessionOnly.has(n));
}
