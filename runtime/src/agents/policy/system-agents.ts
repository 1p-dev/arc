import { isSeededHarnessAgentId } from "../agent-harness/seeded.js";

export const SYSTEM_AGENT_TAG = "System";
export const PASSTHROUGH_AGENT_ID = "passthrough";
export const ENGRAM_AGENT_ID = "engram";
/** The generic worker: what a coordinator assigns when no specialist fits. */
export const GENERIC_WORKER_AGENT_ID = "general";

/** Built-in agents whose reserved System tag is repaired on every boot. */
export const REQUIRED_SYSTEM_AGENT_IDS = [
  PASSTHROUGH_AGENT_ID,
  "flowdown-compiler",
  ENGRAM_AGENT_ID,
  "coordinator",
] as const;

export function isSystemAgentTag(tag: string): boolean {
  return tag.trim().toLocaleLowerCase() === SYSTEM_AGENT_TAG.toLocaleLowerCase();
}

export function isRequiredSystemAgentId(agentId: string): boolean {
  return REQUIRED_SYSTEM_AGENT_IDS.includes(agentId as (typeof REQUIRED_SYSTEM_AGENT_IDS)[number]);
}

/** What no system agent allows. */
export type SystemAgentAction = "delete" | "make_main";

/**
 * The refusal for `action` on a system agent, or null for any other agent.
 *
 * One owner for the code and the sentence, as `systemAgentDispatchBlock` is for
 * its own: `agent.delete`, `agents.delete`, the CLI's `agents delete`,
 * `agent_delete` and `site_admin` `update_agent` (the one writer that can set
 * `default`) all read it, so no door answers differently from the others.
 * A system agent is one `isRequiredSystemAgentId` names, the list its reserved
 * System tag is repaired from on every boot. The seeded harness agents,
 * `claude` and `codex` (`agent-harness/seeded.ts`), are refused the same way:
 * their ids are the harness chats people already have, which a delete would
 * put in the bin, and the main agent's turns are never a harness's.
 */
export function systemAgentRefusal(
  agentId: string,
  action: SystemAgentAction,
): { error: "protected_system_agent"; message: string } | null {
  if (isSeededHarnessAgentId(agentId)) {
    return {
      error: "protected_system_agent",
      message:
        action === "delete"
          ? `'${agentId}' is one of Arc's own harness agents: its harness chats are filed under it, so it cannot be deleted. Make another harness agent for different work.`
          : `'${agentId}' runs on a coding harness, so it cannot be made the main agent.`,
    };
  }
  if (!isRequiredSystemAgentId(agentId)) {
    return null;
  }
  const what = action === "delete" ? "deleted" : "made the main agent";
  return {
    error: "protected_system_agent",
    message: `'${agentId}' is a system agent. The platform relies on it, so it cannot be ${what}.`,
  };
}

/**
 * Why a system agent the roster lists cannot be given work, or null for any
 * other agent. One owner for the sentence: the roster's `notDispatchableReason`
 * (`agents_list`) and the team chat refusal both read it, so an agent the
 * roster shows is never refused elsewhere as unknown.
 */
export function systemAgentDispatchBlock(agentId: string): string | null {
  if (agentId === PASSTHROUGH_AGENT_ID) {
    return "Relay endpoint, not a teammate: no tools, no skills and no memory, so it cannot claim a task, report completion or reply. Reachable only as a model endpoint.";
  }
  if (agentId === ENGRAM_AGENT_ID) {
    return "Reserved memory-maintenance agent: its prompt and fixed tools are isolated from ordinary work and its target is supplied by the sleep run. It cannot take team or job work.";
  }
  return null;
}

/**
 * The scope segment the browser chat surface mints, and nothing else does.
 *
 * `agent:<id>:<scope>:<rest>` -- the scope says WHAT KIND of run this is, which
 * is the only thing that separates the passthrough agent's callers from one
 * another (see the `scope` routing dimension in agents/routing/providers.ts).
 * The UI mints `aa` for every chat a person starts; Fold's file summaries use
 * `openai`, the chat auto-titler `auto-title`, provider probes `test`, the
 * flowdown lint `prepared-task`, the file summariser `summarise-file` and the
 * flow runtime `flow-runtime`.
 */
export const PASSTHROUGH_OPERATOR_SCOPE = "aa";

/**
 * A passthrough session a person started and can see, as opposed to the
 * infrastructure that shares the agent.
 *
 * The agent id cannot answer this: one agent serves both. Retention and the
 * session-index feed both key on this predicate so the operator's own chats are
 * never reaped and always drive the sidebar, while everything else keeps the
 * behaviour it had (operator ruling, 2026-09-04).
 *
 * Exact about case and shape, like `isRequiredSystemAgentId` beside it: a key is
 * a key, not operator-typed text. A scope-less `agent:passthrough:<name>` has an
 * id in its tail rather than a scope and stays reapable.
 */
export function isOperatorPassthroughSessionKey(sessionKey: string): boolean {
  const parts = sessionKey.split(":");
  return (
    parts.length >= 4 &&
    parts[0] === "agent" &&
    parts[1] === PASSTHROUGH_AGENT_ID &&
    parts[2] === PASSTHROUGH_OPERATOR_SCOPE &&
    parts[3] !== ""
  );
}

/**
 * A passthrough session that is Player One's own infrastructure, not a chat
 * anyone had: Fold's file summaries (`openai`), the auto-titler, provider
 * probes, the file summariser, the flow runtime. Every passthrough session
 * that is not the operator's. Such a chat is never indexed for search.
 */
export function isInternalPassthroughSessionKey(sessionKey: string): boolean {
  return sessionKey.startsWith(`agent:${PASSTHROUGH_AGENT_ID}:`) && !isOperatorPassthroughSessionKey(sessionKey);
}
