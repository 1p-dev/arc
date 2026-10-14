/**
 * Canon fact: WHAT executes an agent's turns, and whether that kind of agent is
 * a local resource principal.
 *
 * Three kinds today. `embedded` is Player One's own runtime. `acp` is an external ACP
 * harness driven by this instance. `a2a` is an agent imported from another Player One
 * instance over the A2A protocol: it is a dispatch identity and nothing else.
 *
 * The second half of the fact is the one that matters and the one that used to
 * live nowhere. An execution kind decides whether the agent may reach this
 * instance's memory, workspaces, tools and credentials. `embedded` and `acp`
 * run here under this instance's configuration, so they may. `a2a` runs on
 * somebody else's machine, so it may not -- not through a project it was
 * assigned to, not through a picker, not through a job record, and not because
 * a caller supplied its id. That denial is a property of the KIND, which is why
 * it is stated here once instead of being re-derived at each access boundary
 * (`workspaces/access.ts` and `knowledge/memory-system-access.ts` both import
 * it, and `agents/policy/imported-agents.ts` is the cached lookup over the
 * registration that answers "which ids are those").
 *
 * Execution kind is NOT the agent's role. A worker, a coordinator or main can
 * each be embedded; an imported agent has whatever role its host gave it and
 * none of this instance's. Registration and dispatch eligibility stay separate
 * claims: an `a2a` entry exists in the roster the moment it is registered, and
 * is dispatchable only while its grant says so (`a2a/service.ts`).
 *
 * The UI cannot import across the wire, so `ui/src/monitors/agents.ts` carries
 * the vocabulary and `agent-execution-kind.ui-parity.test.ts` fails when the
 * two drift.
 */

export const AGENT_EXECUTION_KINDS = ["embedded", "acp", "a2a"] as const;

export type AgentExecutionKind = (typeof AGENT_EXECUTION_KINDS)[number];

/** What an entry with no `runtime` block means. */
export const DEFAULT_AGENT_EXECUTION_KIND: AgentExecutionKind = "embedded";

export function isAgentExecutionKind(value: unknown): value is AgentExecutionKind {
  return typeof value === "string" && (AGENT_EXECUTION_KINDS as readonly string[]).includes(value);
}

/**
 * The kind an agent entry's `runtime` block declares.
 *
 * Absent means `embedded`, which is what every entry written before the block
 * existed means. A string this build does not recognise returns `null` rather
 * than a default: a newer config naming a kind we cannot reason about must not
 * be silently treated as the local one, because the local one is the permissive
 * answer everywhere this is asked.
 */
export function resolveAgentExecutionKind(runtime: { type?: unknown } | null | undefined): AgentExecutionKind | null {
  const raw = runtime?.type;
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_AGENT_EXECUTION_KIND;
  }
  return isAgentExecutionKind(raw) ? raw : null;
}

/**
 * A narrowing form of the resolver, for the readers that then reach into the
 * kind's own sub-object.
 *
 * Exists so no call site has to write the literal itself: a literal comparison
 * is how the vocabulary quietly grows a second owner. Note that an ABSENT
 * runtime block satisfies `"embedded"`, because that is what an absent block
 * means; the narrowing is exact for every explicit kind.
 */
export function hasAgentExecutionKind<K extends AgentExecutionKind, T extends { type?: unknown }>(
  runtime: T | null | undefined,
  kind: K,
): runtime is T & { type: K } {
  return resolveAgentExecutionKind(runtime) === kind;
}

/** True when the agent's turns execute on another instance. */
export function isRemoteAgentExecutionKind(kind: AgentExecutionKind): boolean {
  return kind === "a2a";
}

/**
 * True when an agent of this kind may hold this instance's memory, workspaces,
 * tools and credentials.
 */
export function executionKindGrantsLocalResourcePrincipal(kind: AgentExecutionKind): boolean {
  return !isRemoteAgentExecutionKind(kind);
}

/**
 * The same question asked of a raw `runtime` block, failing closed.
 *
 * An unrecognised kind denies. This is the direction the access boundaries call
 * it in, and a boundary that answers "allow" for a value it did not understand
 * is the defect this module exists to prevent.
 */
export function agentRuntimeGrantsLocalResourcePrincipal(runtime: { type?: unknown } | null | undefined): boolean {
  const kind = resolveAgentExecutionKind(runtime);
  return kind === null ? false : executionKindGrantsLocalResourcePrincipal(kind);
}
