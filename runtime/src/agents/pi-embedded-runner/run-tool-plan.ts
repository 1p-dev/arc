/**
 * The per-run tool plan: which tools ride as full schemas in the cached prefix
 * (the kernel) and which ride as declared-but-deferred entries behind the
 * breakpoint (the deferred universe).
 *
 * Why this exists. On Anthropic the request's `tools` array sits at the very
 * front of the cached prefix, so editing it mid-session is a `tools_changed`
 * divergence that re-caches `system` and `messages` behind it. Measured on a
 * 50k prefix on 2026-09-16, one mid-session `tools_load` cost $0.355 on Opus 5
 * and $0.213 on Sonnet 5. Declaring the whole permitted universe up front with
 * `defer_loading: true` removes it: the array never changes, and discovery
 * happens through the `tool_reference` blocks pi already emits from a
 * `tools_load` result. Step 1 measured the declared block as free per call
 * (identical `input_tokens` at 0, 20 and 226 deferred tools) beyond a flat 93
 * tokens paid once, at the session's first turn, for Anthropic's own
 * deferred-tools instruction.
 *
 * Why it is a leaf module with no imports. `proxy-stream-wrappers.ts` is
 * re-exported through `plugin-sdk/provider-stream.ts`, so anything it imports
 * is dragged into every plugin that loads the provider stream surface. This
 * file therefore holds types and pure functions only, and imports nothing, so
 * both the policy tree and the runner can depend on it without either pulling
 * the other into the plugin graph.
 *
 * Producer: the visibility layer (`agents/tools/policy/`), once per session.
 * Consumers: `createAnthropicCacheControlWrapper` (marks the payload) and
 * `live-tool-attach.ts` (knows a deferred tool is already declared).
 */

/** How a plan's tool names were ordered. Stable order is the whole point. */
export type RunToolPlanOrigin = "inert" | "derived";

export interface RunToolPlan {
  /**
   * Ordered kernel tool names: full schemas, in the cached prefix, every turn.
   * The cache breakpoint belongs on the LAST of these and nowhere else.
   */
  readonly kernel: readonly string[];
  /**
   * Ordered deferred tool names: declared in `tools` with `defer_loading: true`
   * and no `cache_control`. Invariant for the life of the session, including
   * across a `tools_load`: a loaded tool STAYS here and is surfaced by its
   * `tool_reference`, because promoting it into the kernel would reorder the
   * array and cost the entire cache rather than nothing. The one exception is
   * per run and lives on `heldAtRunStart`: a held tool nothing reveals.
   */
  readonly deferred: readonly string[];
  /**
   * Catalogue gate. False means today's behaviour, byte for byte: no entry is
   * marked, no order changes, nothing is declared that was not declared before.
   */
  readonly enabled: boolean;
  /**
   * Fingerprint of the inputs the plan was derived from (agent allowlist plus
   * registry). The plan is re-derived only when this changes, which costs one
   * accepted re-cache. Empty on an inert plan.
   */
  readonly fingerprint: string;
  readonly origin: RunToolPlanOrigin;
  /**
   * The tools the session already held when THIS run began (its row's
   * `loadedTools`). Set per run by `withSessionLoads`, never by derivation and
   * never in the fingerprint: the remembered plan is the session's, this is the
   * run's. The payload wrapper reads it to tell a load the transcript reveals
   * (a `tool_reference` on its `tools_load` result) from one nothing reveals,
   * such as a tool a delivery wrote to the row before the run.
   */
  readonly heldAtRunStart?: readonly string[];
}

/**
 * The plan every non-Anthropic, non-flagged and pre-derivation path uses.
 * Shared so no consumer has to branch on `undefined`, and so "no plan" and
 * "plan with the flag off" cannot drift apart.
 */
export const INERT_RUN_TOOL_PLAN: RunToolPlan = Object.freeze({
  kernel: Object.freeze([]) as readonly string[],
  deferred: Object.freeze([]) as readonly string[],
  enabled: false,
  fingerprint: "",
  origin: "inert",
});

/**
 * True when this plan should change what goes on the wire. A plan with the
 * flag on but nothing to defer is inactive: marking nothing is today's payload,
 * and an empty deferred block would still cost the flat 93-token instruction.
 */
export function isRunToolPlanActive(plan: RunToolPlan | undefined): boolean {
  return !!plan && plan.enabled && plan.deferred.length > 0;
}

/** Membership test for the deferred block, by tool name. */
export function isDeferredToolName(plan: RunToolPlan | undefined, name: string): boolean {
  if (!isRunToolPlanActive(plan)) {
    return false;
  }
  return (plan as RunToolPlan).deferred.includes(name);
}

/**
 * Build a plan from already-decided name lists.
 *
 * The caller owns the policy decision (allowlist intersect registry, minus the
 * kernel, hard exclusions and owner-only gating for non-owners). This function
 * owns only the shape and the two things that must never vary by caller: a
 * stable sort of the deferred block by name, and the removal of any name that
 * is already in the kernel, because a tool declared twice is a 400 from
 * Anthropic and a reordering hazard for us.
 */
export function createRunToolPlan(params: {
  kernel: readonly string[];
  deferred: readonly string[];
  enabled: boolean;
  fingerprint: string;
}): RunToolPlan {
  if (!params.enabled) {
    return INERT_RUN_TOOL_PLAN;
  }
  const kernel = [...params.kernel];
  const kernelSet = new Set(kernel);
  // Plain code-unit ordering, never `localeCompare`: the sort decides the byte
  // order of the request, so it must not depend on the host's locale.
  const deferred = [...new Set(params.deferred)]
    .filter((name) => !kernelSet.has(name))
    .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.freeze({
    kernel: Object.freeze(kernel),
    deferred: Object.freeze(deferred),
    enabled: true,
    fingerprint: params.fingerprint,
    origin: "derived",
  });
}

/**
 * This run's view of a session's plan: the same lists and fingerprint, plus
 * what the session already held at the start of the run.
 *
 * The remembered plan is handed back by identity for the life of its
 * fingerprint, so the loads ride on a copy and never on that object. An inert
 * plan, and a run that holds nothing, get the plan itself.
 */
export function withSessionLoads(plan: RunToolPlan, loaded: readonly string[]): RunToolPlan {
  if (!isRunToolPlanActive(plan) || loaded.length === 0) {
    return plan;
  }
  return Object.freeze({ ...plan, heldAtRunStart: Object.freeze([...new Set(loaded)]) });
}

/**
 * Reads a tool name off the wire back to the plan's own spelling.
 *
 * On a Claude subscription sign-in a tool can go out under a different casing
 * than the plan holds. pi sends a tool whose name is one of Claude Code's under
 * that tool's casing (`read` as `Read`; `toClaudeCodeName` in pi-ai's
 * `api/anthropic-messages.js`), and `guardSignInToolNames` sends `mcp_<rest>` as
 * `MCP_<rest>`. Both reach the `tools` array and the `tool_use` and
 * `tool_reference` blocks alike. The plan and the session's row keep the Player
 * One spelling, so a lookup by the wire name misses them. A renamed tool then
 * looked unplanned to the payload wrapper, which left it where pi put it, and pi
 * moves a tool from the immediate block to the deferred tail when a `tools_load`
 * names it: the array changed shape at the load and the prefix behind it was
 * written again.
 *
 * Both renames change case and nothing else, so a name that is not the plan's
 * own is looked up again by its lower-case form. `onWire` is every name the
 * request carries: a plan name that is itself on the wire was not renamed, so a
 * client tool that differs from it only in case stays what it is. Two plan names
 * that differ only in case are not expected; the first one wins. A name the plan
 * has no spelling for comes back unchanged.
 */
export function createPlanNameResolver(plan: RunToolPlan, onWire: ReadonlySet<string>): (wireName: string) => string {
  const own = new Set<string>([...plan.kernel, ...plan.deferred]);
  const byLowerCase = new Map<string, string>();
  for (const name of own) {
    const key = name.toLowerCase();
    if (!byLowerCase.has(key) && !onWire.has(name)) {
      byLowerCase.set(key, name);
    }
  }
  return (wireName) => (own.has(wireName) ? wireName : (byLowerCase.get(wireName.toLowerCase()) ?? wireName));
}

/**
 * What a request carried that the plan could not place: the tripwire for a tool
 * name the payload wrapper does not read.
 *
 * The 2026-11-12 defect (a renamed `Read` that the plan did not know as `read`)
 * ran silently from 16 September, because nothing compared the two sides. A
 * request that names plan tools nobody answers to, beside tools the plan does
 * not name, is that shape whatever the next rename is, so the wrapper reports it
 * once an attempt and the log carries it. It changes nothing on the wire.
 *
 * Two limits. A plan name the run has no definition for (which `attempt.ts`
 * already warns about) looks the same as a rename when a client tool is also on
 * the request, so that combination reports too. And a plan whose every deferred
 * name is renamed leaves the request with none of them, which is
 * indistinguishable from a call that does not use the plan, so it stays silent.
 */
export interface RunToolPlanDrift {
  /** Plan deferred names that no tool on the request answers to. */
  readonly unmatchedDeferred: readonly string[];
  /** Names on the request that the plan does not name, immediate or deferred. */
  readonly unplanned: readonly string[];
}

/** The `evt=` of the tripwire's line. Shipped, so it never changes: sweeps match it. */
export const RUN_TOOL_PLAN_DRIFT_EVENT = "tool-plan-unmatched";

const DRIFT_NAMES_SHOWN = 12;

function driftNames(names: readonly string[]): string {
  const shown = names.slice(0, DRIFT_NAMES_SHOWN).join(",");
  return names.length > DRIFT_NAMES_SHOWN ? `${shown},+${names.length - DRIFT_NAMES_SHOWN}` : shown;
}

/**
 * The tripwire's fields for the tagged logger: tool names and counts, with the
 * ids that `logs_query` joins on (`run`, `session`). Names are capped, and a
 * name is a tool's, never a message's.
 */
export function runToolPlanDriftFields(params: {
  runId: string;
  sessionKey: string | undefined;
  model: string;
  drift: RunToolPlanDrift;
}) {
  const { drift } = params;
  return {
    evt: RUN_TOOL_PLAN_DRIFT_EVENT,
    run: params.runId,
    session: params.sessionKey,
    model: params.model,
    unmatchedDeferred: drift.unmatchedDeferred.length,
    unplanned: drift.unplanned.length,
    unmatchedNames: driftNames(drift.unmatchedDeferred),
    unplannedNames: driftNames(drift.unplanned),
  };
}
