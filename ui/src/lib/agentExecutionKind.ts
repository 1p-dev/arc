/**
 * The agent execution-kind vocabulary, UI side.
 *
 * A copy, and a deliberate one: the owner is the runtime's
 * `runtime/src/canon/agent-execution-kind.ts`, and the UI cannot import across
 * the wire. `agent-execution-kind.ui-parity.test.ts` beside the canon module
 * fails when the two lists drift, so this file is never edited on its own.
 *
 * `a2a` marks an agent imported from a paired instance. It executes there, not
 * here, and it holds none of this instance's memory, workspaces, tools or
 * credentials. The UI uses that to badge the roster row; it is a display of a
 * decision the runtime already made, never the decision itself.
 */

export const AGENT_EXECUTION_KINDS = ["embedded", "acp", "a2a"] as const;

export type AgentExecutionKind = (typeof AGENT_EXECUTION_KINDS)[number];

export function isAgentExecutionKind(value: unknown): value is AgentExecutionKind {
  return (
    typeof value === "string" && (AGENT_EXECUTION_KINDS as readonly string[]).includes(value)
  );
}

/** True when the agent's turns run on another instance. */
export function isRemoteAgentExecutionKind(kind: AgentExecutionKind): boolean {
  return kind === "a2a";
}
