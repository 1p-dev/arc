/**
 * The agent types an existing agent can be moved between, on its Tools page or
 * by approving a permission request, and how a sentence names each. A type is
 * an agent profile (`agents/agent-profiles/table.ts`); the others are given by
 * a tool group, a jail or a harness, never by this change.
 */

export const CHANGEABLE_AGENT_TYPES = ["worker", "coding"] as const;

export type ChangeableAgentType = (typeof CHANGEABLE_AGENT_TYPES)[number];

/** Each type as the end of "Helper is now ...". */
export const AGENT_TYPE_NOUNS: Readonly<Record<ChangeableAgentType, string>> = {
  worker: "a worker",
  coding: "a coding agent",
};

export function isChangeableAgentType(value: unknown): value is ChangeableAgentType {
  return typeof value === "string" && (CHANGEABLE_AGENT_TYPES as readonly string[]).includes(value);
}
