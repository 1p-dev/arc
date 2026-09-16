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
   * array and cost the entire cache rather than nothing.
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
    kernel: Object.freeze(kernel) as readonly string[],
    deferred: Object.freeze(deferred) as readonly string[],
    enabled: true,
    fingerprint: params.fingerprint,
    origin: "derived",
  });
}
